import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { randomInt, randomUUID } from 'node:crypto';
import { Role } from '@prisma/client';
import { computeAccountBalance } from '../../common/account-balance.util';
import { dayKey } from '../../common/date-range.util';
import { TelegramOrigin } from '../../common/approval-policy';
import { COUNTED, flowWhere } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { AccountsService } from '../accounts/accounts.service';
import { Access, Configuration, defaults } from '../assistant/configuration';
import { InspectionService } from '../assistant/inspection/inspection.service';
import { SettingsController } from '../assistant/settings.controller';
import { AuditService } from '../audit/audit.service';
import { DebtsService } from '../debts/debts.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { TransactionsService } from '../transactions/transactions.service';
import { ValuationService } from '../valuation/valuation.service';
import { ApprovalsService } from './approvals.service';

// Requiere una base efímera con las migraciones aplicadas. No usar DATABASE_URL por omisión.
const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('Aprobaciones sobre PostgreSQL', () => {
  let db: PrismaService;
  let approvals: ApprovalsService;
  let entries: TransactionsService;
  let debts: DebtsService;
  let valuation: ValuationService;
  const notifications = { notify: jest.fn(), notifyPending: jest.fn() } as unknown as TelegramNotificationsService;
  const date = '2024-01-15';
  const expiry = () => new Date(Date.now() + 3600_000);
  let orgId: string;
  let userId: string;
  let telegramId: bigint;
  let chatId: bigint;
  let accountId: string;
  let usd: string;
  let bank: string;
  let users: string[];

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/test|prueba/.test(parsed.pathname)) {
      throw new Error('Usa una base PostgreSQL local de pruebas para ECO_TEST_DATABASE_URL');
    }
    db = new PrismaService({ datasourceUrl: url });
    await db.$connect();
    valuation = new ValuationService(db);
    entries = new TransactionsService(db, notifications, new AuditService(db), valuation);
    debts = new DebtsService(db, notifications);
    approvals = new ApprovalsService(db, entries, notifications);
  });
  afterAll(async () => db?.$disconnect());

  async function member(role: Role) {
    const telegramId = BigInt(randomInt(100_000, 2_000_000_000));
    const user = await db.user.create({ data: {
      name: 'QA', email: randomUUID() + '@example.invalid', telegramId,
      memberships: { create: { orgId, role, autoApprove: true, autoApproveLimits: { MN: 1_000_000 } } },
    } });
    users.push(user.id);
    await db.assistantPreference.create({ data: { orgId, userId: user.id, consentAt: new Date(), consentScope: 'qa' } });
    return { userId: user.id, role, telegramId };
  }

  beforeEach(async () => {
    users = [];
    const org = await db.organization.create({ data: { name: 'QA IA', slug: randomUUID() } });
    orgId = org.id;
    ({ userId, telegramId } = await member('OWNER'));
    chatId = -telegramId;
    const account = (currency: string, type: 'CASH' | 'BANK' = 'CASH') =>
      db.account.create({ data: { orgId, name: randomUUID(), type, currency } });
    [accountId, usd, bank] = await Promise.all([account('MN'), account('USD'), account('MN', 'BANK')]).then((rows) => rows.map((a) => a.id));
    await db.category.create({ data: { name: 'Préstamos', orgId, kind: 'BOTH' } });
    await db.assistantRoute.create({ data: { orgId, chatId, threadId: 42 } });
    await db.assistantSettings.create({ data: {
      orgId, enabled: true, allowedUsers: [], providers: {}, monthlyLimitMicros: 100, dailyLimit: 100, expiryHours: 24, retentionHours: 24,
    } });
    jest.clearAllMocks();
  });
  afterEach(async () => {
    if (!orgId) return;
    await db.telegramOutbox.deleteMany({ where: { orgId } });
    await db.telegramExpenseDraft.deleteMany({ where: { orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: { in: users } } });
  });

  const owner = () => ({ userId, telegramId, role: Role.OWNER });
  const dto = () => ({ accountId, date, amount: 6000, description: 'Agua', type: 'EXPENSE' as const });
  const balance = () => computeAccountBalance(db, accountId, orgId);

  async function origin(
    author: { userId: string; telegramId: bigint } = owner(), state = 'SENDING',
    fields: Record<string, string> = { currency: 'MN' },
    route = { chatId, threadId: 42 },
  ): Promise<TelegramOrigin> {
    const common = { orgId, userId: author.userId, ...route, expiresAt: expiry() };
    const draft = await db.assistantDraft.create({ data: {
      position: 0, data: { fields }, state,
      batch: { create: common },
      input: { create: { ...common, messageId: randomInt(1, 1_000_000) } },
    } });
    return { source: 'telegram', aiOperationId: draft.id, telegramId: author.telegramId, consentScope: 'qa' };
  }

  it.each([Role.OWNER, Role.ADMIN, Role.ACCOUNTANT])('exige aprobación manual a %s con autoaprobación', async (role) => {
    const author = role === 'OWNER' ? owner() : await member(role);
    const source = await origin(author);
    const tx = await entries.create(orgId, author.userId, dto(), source);
    expect(tx).toMatchObject({ status: 'PENDING', source: 'telegram', aiAssisted: true, version: 1, reviewedBy: null });
    expect(await balance()).toBe(0);
    expect(await db.transaction.count({ where: flowWhere({ orgId }) })).toBe(0);
    expect(await db.assistantDraft.findUnique({ where: { id: source.aiOperationId } }))
      .toMatchObject({ state: 'SUBMITTED', entryId: tx.id });
    await expect(entries.create(orgId, author.userId, dto(), source)).rejects.toBeInstanceOf(ConflictException);
    await expect(entries.update(orgId, tx.id, userId, { amount: 1 })).rejects.toBeInstanceOf(ConflictException);
    await approvals.reject(orgId, owner(), tx.id, 'Otro importe', 1, true);
    await approvals.edit(orgId, author, tx.id, { amount: 3000 }, 2);
    await approvals.reject(orgId, owner(), tx.id, 'Revisa el recibo', 3);
    await expect(approvals.resubmit(orgId, author, tx.id, 4)).resolves.toMatchObject({ status: 'PENDING', version: 5 });
    expect(await balance()).toBe(0);
    expect(await db.telegramOutbox.count({ where: { orgId } })).toBe(5);
    const race = await Promise.allSettled([
      approvals.approve(orgId, owner(), tx.id, undefined, 5),
      approvals.approve(orgId, owner(), tx.id, undefined, 5),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await balance()).toBe(-3000);
    expect(await db.auditLog.count({ where: { orgId, action: 'APPROVE' } })).toBe(1);
    expect(await db.telegramOutbox.count({ where: { orgId } })).toBe(6);
  });

  it('aísla la bandeja de un chat directo incluso del revisor y no avisa al grupo', async () => {
    const admin = await member('ADMIN');
    const direct = { chatId: telegramId, threadId: 0 };
    await db.assistantRoute.create({ data: { ...direct, orgId, privateUserId: userId } });
    const foreign = await origin(admin, 'SENDING', undefined, direct);
    await expect(entries.create(orgId, admin.userId, dto(), foreign)).rejects.toBeInstanceOf(ConflictException);
    const source = await origin(owner(), 'SENDING', undefined, direct);
    const tx = await entries.create(orgId, userId, dto(), source);
    expect(tx.status).toBe('PENDING');
    await expect(approvals.approve(orgId, { ...admin, ...direct, consentScope: 'qa' }, tx.id, undefined, 1))
      .rejects.toBeInstanceOf(ForbiddenException);
    await approvals.reject(orgId, admin, tx.id, 'Revisa el pago', 1);
    await approvals.resubmit(orgId, { ...owner(), ...direct, consentScope: 'qa' }, tx.id, 2);
    await approvals.approve(orgId, admin, tx.id, undefined, 3);
    expect(await balance()).toBe(-6000);
    expect(await db.telegramOutbox.count({ where: { orgId, entryId: tx.id } })).toBe(4);
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(notifications.notifyPending).not.toHaveBeenCalled();
  });

  it.each(['RECEIVABLE', 'PAYABLE'] as const)('protege deuda %s de chat directo y pagos web aun al desconectar', async (type) => {
    const direct = { chatId: telegramId, threadId: 0 };
    const route = await db.assistantRoute.create({ data: { ...direct, orgId, privateUserId: userId } });
    const source = await origin(owner(), 'SENDING', undefined, direct);
    const debt = await debts.create(orgId, userId, {
      accountId, date, type, totalAmount: 10000, description: 'Motivo privado', personName: 'Persona privada',
    }, source);
    await approvals.approve(orgId, owner(), debt.entryId, undefined, 1);
    // La privacidad no depende de que siga activa la ruta ni del rol de quien registra un pago.
    await db.assistantRoute.delete({ where: { id: route.id } });
    const author = await member('ACCOUNTANT');
    await db.orgMember.update({
      where: { userId_orgId: { userId: author.userId, orgId } }, data: { autoApprove: false },
    });
    const payment = await debts.addPayment(orgId, author.userId, debt.id, { accountId, date, amount: 1800 });
    expect(payment).toMatchObject({ status: 'PENDING', aiAssisted: false });
    expect(payment.description).toContain('Motivo privado');
    await approvals.reject(orgId, owner(), payment.id, 'Motivo de rechazo privado', 1);
    await approvals.resubmit(orgId, author, payment.id, 2);
    await approvals.approve(orgId, owner(), payment.id, { amount: 1500 }, 3);
    expect(await db.notification.count({ where: { orgId, userId: author.userId } })).toBe(2);
    const other = await entries.create(orgId, userId, {
      accountId, date, amount: 2000, debtId: debt.id, description: 'Otro pago',
      type: type === 'RECEIVABLE' ? 'INCOME' : 'EXPENSE',
    });
    expect(other.status).toBe('APPROVED');
    const cash = await debts.addPayment(orgId, userId, debt.id, { accountId, date, amount: 500 });
    expect(cash.status).toBe('APPROVED');
    expect((await db.debt.findUniqueOrThrow({ where: { id: debt.id } })).paidAmount).toBe(4000);
    await entries.remove(orgId, payment.id, userId, 'Motivo de eliminación privado');
    await debts.remove(orgId, debt.id);
    expect(await balance()).toBe(0);
    expect(notifications.notify).not.toHaveBeenCalled();
    expect(notifications.notifyPending).not.toHaveBeenCalled();
  });

  it.each(['group', 'web'])('mantiene los avisos de pagos tradicionales para una deuda de origen %s', async (channel) => {
    const debt = await debts.create(orgId, userId, {
      accountId, date, type: 'RECEIVABLE', totalAmount: 10000, description: 'Préstamo', personName: 'QA',
    }, channel === 'group' ? await origin() : undefined);
    if (channel === 'group') await approvals.approve(orgId, owner(), debt.entryId, undefined, 1);
    const author = await member('ACCOUNTANT');
    await db.orgMember.update({
      where: { userId_orgId: { userId: author.userId, orgId } }, data: { autoApprove: false },
    });
    jest.clearAllMocks();
    const pending = await debts.addPayment(orgId, author.userId, debt.id, { accountId, date, amount: 300 });
    expect(notifications.notifyPending).toHaveBeenCalledTimes(1);
    await approvals.reject(orgId, owner(), pending.id, 'Devolver a revisión', 1);
    expect(notifications.notify).toHaveBeenCalledWith(orgId, expect.stringContaining('Rechazado'));
    const payment = await debts.addPayment(orgId, userId, debt.id, { accountId, date, amount: 500 });
    expect(notifications.notify).toHaveBeenCalledWith(orgId, expect.stringContaining('Pago registrado'));
    await entries.remove(orgId, payment.id, userId, 'Corregir fecha');
    expect(notifications.notify).toHaveBeenCalledWith(orgId, expect.stringContaining('Transaccion eliminada'));
    await debts.remove(orgId, debt.id);
    expect(notifications.notify).toHaveBeenCalledWith(orgId, expect.stringContaining('Deuda eliminada'));
  });

  it('evita duplicar la misma confirmación y exige un revisor distinto cuando hay dos', async () => {
    const admin = await member('ADMIN');
    const source = await origin();
    const attempts = await Promise.allSettled([1, 2].map(() => entries.create(orgId, userId, dto(), source)));
    expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const { id } = await db.transaction.findFirstOrThrow({ where: { orgId } });
    await expect(approvals.approve(orgId, owner(), id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(approvals.approve(orgId, admin, id, { amount: 5000 }, 1)).resolves.toMatchObject({ status: 'APPROVED' });
    expect(await balance()).toBe(-5000);
  });

  it('no acepta borradores de otro usuario, ruta revocada ni permisos caducados', async () => {
    const admin = await member('ADMIN');
    const src = await origin();
    await expect(entries.create(orgId, admin.userId, dto(), { ...src, telegramId: admin.telegramId }))
      .rejects.toBeInstanceOf(ConflictException);
    const tx = await entries.create(orgId, userId, dto(), src);
    const pending = await approvals.list(orgId, owner(), { scope: 'review' });
    expect(pending.data[0]).toMatchObject({ canApprove: false, aiAssisted: true, version: 1 });
    await db.orgMember.update({
      where: { userId_orgId: { userId: admin.userId, orgId } }, data: { role: 'ACCOUNTANT' },
    });
    await expect(approvals.approve(orgId, admin, tx.id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(approvals.withdraw(orgId, admin, tx.id, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await db.assistantSettings.update({ where: { orgId }, data: { allowedUsers: [admin.userId] } });
    await expect(entries.create(orgId, userId, dto(), await origin())).rejects.toBeInstanceOf(ConflictException);
    await db.assistantRoute.deleteMany({ where: { orgId } });
    await expect(entries.create(orgId, admin.userId, dto(), await origin(admin))).rejects.toBeInstanceOf(ConflictException);
    await db.user.update({ where: { id: userId }, data: { telegramId: null } });
    await expect(approvals.withdraw(orgId, owner(), tx.id, 1)).rejects.toBeInstanceOf(ForbiddenException);
    expect(await balance()).toBe(0);
  });

  it('impide retirar y aprobar un mismo par a la vez, sin restauraciones fuera de Aprobaciones', async () => {
    const tx = await entries.create(orgId, userId, { ...dto(), type: 'TRANSFER', toAccountId: bank }, await origin());
    await expect(entries.bulkUpdate(orgId, userId, 'OWNER', { ids: [tx.id], accountId: bank }))
      .rejects.toBeInstanceOf(ConflictException);
    const outcomes = await Promise.allSettled([
      approvals.withdraw(orgId, owner(), tx.id, 1),
      approvals.approve(orgId, owner(), tx.linkedTransactionId!, undefined, 1),
    ]);
    expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rows = await db.transaction.findMany({ where: { orgId } });
    expect(rows[0].status).toBe(rows[1].status);
    expect(rows[0].deletedAt).toEqual(rows[1].deletedAt);
    if (rows[0].deletedAt) {
      await expect(entries.restore(orgId, tx.id, userId)).rejects.toBeInstanceOf(ConflictException);
      expect(await balance()).toBe(0);
    } else {
      expect(await balance()).toBe(-6000);
    }
  });

  it('vuelve a comprobar el tema, la ruta y el consentimiento antes de revisar por Telegram', async () => {
    const source = await origin();
    await expect(entries.create(orgId, userId, dto(), { ...source, consentScope: 'anterior' })).rejects.toBeInstanceOf(ConflictException);
    const tx = await entries.create(orgId, userId, dto(), source);
    const actor = { ...owner(), chatId, threadId: 42, consentScope: 'qa' };
    await expect(approvals.approve(orgId, { ...actor, threadId: 8 }, tx.id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(approvals.approve(orgId, { ...actor, consentScope: 'anterior' }, tx.id, undefined, 1)).rejects.toBeInstanceOf(ForbiddenException);
    await expect(approvals.approve(orgId, actor, tx.id, undefined, 1)).resolves.toMatchObject({ status: 'APPROVED' });
  });

  it('vincula el consentimiento a los modelos y rutas reales, con revocación y auditoría', async () => {
    const original = process.env;
    process.env = {
      ...original, ASSISTANT_ENABLED: 'true', TELEGRAM_DATA_KEY: 'x'.repeat(32), TELEGRAM_BOT_TOKEN: 'qa',
      ASSISTANT_MODELS: JSON.stringify([
        { id: 'speech', stage: 'speech', model: 'voz', url: 'https://voz.example.invalid/v1', secondMicros: 0 },
        { id: 'text', stage: 'interpret', model: 'texto', url: 'https://texto.example.invalid/v1', inputMicros: 1, outputMicros: 2 },
      ]),
    };
    try {
      const configuration = new Configuration(db);
      const controller = new SettingsController(configuration);
      await db.organization.update({ where: { id: orgId }, data: { telegramChatId: chatId } });
      await controller.configure(orgId, userId, {
        ...defaults, enabled: true, providers: { ...defaults.providers, speech: 'speech', interpret: 'text' },
      });
      const { consentVersion, routes } = await controller.settings(orgId, userId);
      const agree = (version: string) => controller.preferences(orgId, userId, {
        consent: true, aliases: { gym: 'Gimnasio' }, compact: false, consentVersion: version,
      });
      await agree(consentVersion);
      const direct = await db.assistantRoute.create({ data: { orgId, chatId: telegramId, privateUserId: userId } });
      expect(await controller.settings(orgId, userId)).toMatchObject({
        routes, consentVersion, personal: { direct: true, directRouteId: direct.id, consent: true },
      });
      await expect(controller.revoke(orgId, userId, direct.id)).rejects.toBeInstanceOf(NotFoundException);
      await expect(controller.setDedicated(orgId, userId, direct.id, { dedicated: true })).rejects.toBeInstanceOf(NotFoundException);
      const dedicated = () => controller.setDedicated(orgId, userId, routes[0].id, { dedicated: true });
      await Promise.all([dedicated(), dedicated()]);
      expect(await db.auditLog.count({ where: { orgId, action: 'ASSISTANT_ROUTE_MODE' } })).toBe(1);
      expect((await configuration.access({ chatId, threadId: 42, telegramId }))?.consent).toBe(false);
      await expect(agree(consentVersion)).rejects.toBeInstanceOf(ConflictException);
      await agree((await controller.settings(orgId, userId)).consentVersion);
      await dedicated();
      expect(await configuration.access({ chatId, threadId: 42, telegramId })).toMatchObject({ consent: true, dedicated: true });
      await controller.revoke(orgId, userId, routes[0].id);
      const updated = await controller.settings(orgId, userId);
      expect(updated.personal).toMatchObject({ consent: false, aliases: { gym: 'Gimnasio' } });
      expect(updated.routes).toEqual([]);
      expect((await db.organization.findUniqueOrThrow({ where: { id: orgId } })).telegramChatId).toBeNull();
      await agree(updated.consentVersion);
      expect(await configuration.access({ chatId: telegramId, threadId: 0, telegramId })).toMatchObject({ consent: true, userId });
      expect(await db.auditLog.count({ where: { orgId } })).toBe(6);
    } finally {
      process.env = original;
    }
  });

  it('transferencias y cambios conservan las dos piernas, sin contabilizar pares a medias', async () => {
    const transfer = await entries.create(orgId, userId, { ...dto(), type: 'TRANSFER', toAccountId: bank }, await origin());
    const source = await origin(owner(), 'SENDING', { currency: 'MN', toCurrency: 'USD' });
    const exchange = await entries.create(orgId, userId, { ...dto(), type: 'EXCHANGE', toAccountId: usd, toAmount: 10 }, source);
    expect(await db.transaction.count({ where: { orgId, aiAssisted: true, status: 'PENDING' } })).toBe(4);
    expect(await db.transaction.count({ where: { orgId, aiOperationId: { not: null } } })).toBe(2);
    expect(await balance()).toBe(0);
    const result = await approvals.batchApprove(orgId, owner(), { confirmed: true,
      items: [{ id: transfer.id, version: 1 }, { id: exchange.id, version: 9 }],
    });
    expect(result.results.map((r) => r.ok)).toEqual([true, false]);
    expect(await db.transaction.count({ where: { orgId, ...COUNTED } })).toBe(2);
    await approvals.approve(orgId, owner(), exchange.linkedTransactionId!, { toAmount: 15 }, 1);
    expect(await balance()).toBe(-12000);
    expect(await computeAccountBalance(db, bank, orgId)).toBe(6000);
    expect(await computeAccountBalance(db, usd, orgId)).toBe(15);
  });

  it('descarta el envío si la moneda confirmada cambió o falta en el origen o el destino de un cambio', async () => {
    const accounts = new AccountsService(db, notifications);
    const source = await origin();
    const pair = await origin(owner(), 'SENDING', { currency: 'MN', toCurrency: 'USD' });
    const exchange = { ...dto(), type: 'EXCHANGE' as const, toAccountId: usd, toAmount: 10 };
    await expect(entries.create(orgId, userId, dto(), await origin(owner(), 'SENDING', {}))).rejects.toThrow('moneda');
    await expect(entries.create(orgId, userId, exchange, await origin())).rejects.toThrow('moneda');
    await accounts.update(orgId, usd, { currency: 'EUR' });
    await expect(entries.create(orgId, userId, exchange, pair)).rejects.toThrow('moneda');
    await accounts.update(orgId, accountId, { currency: 'USD' });
    await expect(entries.create(orgId, userId, dto(), source)).rejects.toThrow('moneda');
    await expect(debts.create(orgId, userId, {
      accountId, date, type: 'PAYABLE', totalAmount: 500, description: 'Préstamo', personName: 'QA',
    }, await origin())).rejects.toThrow('moneda');
    expect(await db.transaction.count({ where: { orgId } })).toBe(0);
    expect(await db.debt.count({ where: { orgId } })).toBe(0);
    expect(await db.telegramOutbox.count({ where: { orgId } })).toBe(0);
  });

  it('serializa el cambio de moneda con el primer movimiento y respeta también los pendientes', async () => {
    const accounts = new AccountsService(db, notifications);
    const source = await origin();
    const [submission, change] = await Promise.allSettled([
      entries.create(orgId, userId, dto(), source),
      accounts.update(orgId, accountId, { currency: 'USD' }),
    ]);
    expect([submission, change].filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const currency = submission.status === 'fulfilled' ? 'MN' : 'USD';
    expect((await db.account.findUniqueOrThrow({ where: { id: accountId } })).currency).toBe(currency);
    expect(await db.transaction.count({ where: { orgId, status: 'PENDING' } })).toBe(currency === 'MN' ? 1 : 0);
    if (submission.status === 'rejected') {
      expect(submission.reason).toBeInstanceOf(ConflictException);
      await entries.create(orgId, userId, dto(), await origin(owner(), 'SENDING', { currency }));
    } else if (change.status === 'rejected') expect(change.reason).toBeInstanceOf(ConflictException);
    await expect(accounts.update(orgId, accountId, { currency: 'EUR' })).rejects.toBeInstanceOf(ConflictException);
    await expect(accounts.update(orgId, accountId, { name: 'Caja', currency })).resolves.toMatchObject({ name: 'Caja', currency });
    expect(await balance()).toBe(0);
  });

  it.each(['RECEIVABLE', 'PAYABLE'] as const)('serializa pagos de una deuda %s y revalida el reenvío', async (type) => {
    const debt = await debts.create(orgId, userId, { accountId, date, type, totalAmount: 10000, description: 'Préstamo', personName: 'QA' }, await origin());
    expect(debt.approvalStatus).toBe('PENDING');
    const pay = { accountId, date, amount: 6000 };
    await expect(debts.addPayment(orgId, userId, debt.id, pay, await origin())).rejects.toBeInstanceOf(BadRequestException);
    expect(await balance()).toBe(0);
    await approvals.approve(orgId, owner(), debt.entryId, undefined, 1);
    const payments = await Promise.all([origin(), origin()]);
    const race = await Promise.allSettled(payments.map((src) => debts.addPayment(orgId, userId, debt.id, pay, src)));
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const first = await db.transaction.findFirstOrThrow({ where: { orgId, status: 'PENDING' } });
    expect((await db.debt.findUniqueOrThrow({ where: { id: debt.id } })).paidAmount).toBe(0);
    const viewer = await member('VIEWER');
    const visible = await debts.findOne(orgId, debt.id, viewer);
    expect(visible.transactions.map((t) => t.id)).toEqual([debt.entryId]);
    await approvals.reject(orgId, owner(), first.id, 'Cuenta errónea', 1);
    const second = await debts.addPayment(orgId, userId, debt.id, pay, await origin());
    await expect(approvals.resubmit(orgId, owner(), first.id, 2)).rejects.toBeInstanceOf(BadRequestException);
    await approvals.approve(orgId, owner(), second.id, undefined, 1);
    expect((await db.debt.findUniqueOrThrow({ where: { id: debt.id } })).paidAmount).toBe(6000);
    expect(await balance()).toBe(type === 'RECEIVABLE' ? -4000 : 4000);
  });

  it('no crea categorías, no acepta formularios sin confirmar ni referencias ajenas', async () => {
    await expect(entries.create(orgId, userId, dto(), await origin(owner(), 'DRAFT'))).rejects.toBeInstanceOf(ConflictException);
    await expect(entries.validateDraft(orgId, { ...dto(), accountId: randomUUID() })).rejects.toBeInstanceOf(BadRequestException);
    await db.category.deleteMany({ where: { orgId } });
    await expect(debts.create(orgId, userId, {
      accountId, date, type: 'PAYABLE', totalAmount: 500, description: 'Préstamo', personName: 'QA',
    }, await origin())).rejects.toBeInstanceOf(BadRequestException);
    expect(await db.category.count({ where: { orgId } })).toBe(0);
    expect(await db.transaction.count({ where: { orgId } })).toBe(0);
  });

  it('el revisor de otra organización no puede acceder, aunque también sea OWNER', async () => {
    const other = await db.organization.create({ data: {
      name: 'Otra QA', slug: randomUUID(), members: { create: { userId, role: 'OWNER' } },
    } });
    try {
      const tx = await entries.create(orgId, userId, dto(), await origin());
      await expect(approvals.approve(other.id, owner(), tx.id, undefined, 1)).rejects.toThrow('Solicitud no encontrada');
      await expect(entries.validateDraft(other.id, dto())).rejects.toBeInstanceOf(BadRequestException);
      expect((await approvals.list(other.id, owner(), { scope: 'review' })).data).toEqual([]);
    } finally {
      await db.organization.delete({ where: { id: other.id } });
    }
  });

  it('pagina solicitudes simultáneas sin saltos aunque se retire el movimiento del cursor', async () => {
    const createdAt = new Date();
    await db.transaction.createMany({ data: Array.from({ length: 202 }, (_, n) => ({
      description: 'QA ' + n, type: 'EXPENSE' as const, amount: 100, date: createdAt, createdAt, accountId,
      createdBy: userId, orgId, status: 'PENDING' as const,
    })) });
    const first = await approvals.list(orgId, owner(), { scope: 'mine' });
    expect(first.data.length).toBe(200);
    expect(first.nextCursor).toBe(first.data[199].id);
    await approvals.withdraw(orgId, owner(), first.nextCursor!, 1);
    const next = await approvals.list(orgId, owner(), { scope: 'mine', cursor: first.nextCursor! });
    expect(next.data).toHaveLength(2);
    expect(next.nextCursor).toBeNull();
    expect(new Set([...first.data, ...next.data].map((t) => t.id)).size).toBe(202);
  });

  it('concilia sin tocar el libro, separando pendientes, duplicados, auditoría y último conteo', async () => {
    await db.account.update({ where: { id: accountId }, data: { name: 'Efectivo MN' } });
    const today = dayKey(new Date());
    const yesterday = new Date(Date.now() - 86400000);
    const real = { ...dto(), date: today, amount: 100000 };
    await entries.create(orgId, userId, { ...real, description: 'Saldo', type: 'INCOME', amount: 2000000 });
    await db.cashCount.create({ data: {
      accountId, orgId, denominations: {}, countedTotal: 2000000, systemBalance: 2000000, difference: 0, date: yesterday,
    } });
    const gym = await entries.create(orgId, userId, { ...real, description: 'Gimnasio' });
    await entries.update(orgId, gym.id, userId, { description: 'Gym' });
    await entries.create(orgId, userId, { ...real, description: 'Gimnasio' });
    await entries.create(orgId, userId, { ...real, amount: 200000 }, await origin());
    await entries.create(orgId, userId, { ...real, amount: 500000 }, await origin());
    const cfg = new Configuration(db);
    const actor = { ...owner(), orgId, consent: true, threadId: 42, chatId } as Access;
    jest.spyOn(cfg, 'recheck').mockResolvedValue(actor);
    const service = new InspectionService(cfg);
    const before = await balance();
    const text = await service.inspect(actor, 'Me faltan 7000 pesos en efectivo. Revisa si tengo gastos duplicados');
    expect(text).toContain('Último conteo');
    expect(text).toContain('18000.00 MN');
    expect(text).toContain('11000.00 MN');
    expect(text).toContain('Físico menos registrado · -7000.00 MN');
    expect(text).toContain('si ya ocurrió el pendiente');
    expect(text).toContain('Posible duplicado');
    expect(text).toContain('Editado');
    expect(await service.matches(actor, accountId, 100000, 'Gym', today, 'EXPENSE')).toHaveLength(2);
    expect(await service.alerts(actor, yesterday)).toContain('Posible duplicado');
    expect(await balance()).toBe(before);
  });

  it('la huella FIFO no varía con pendientes y el cierre es excluyente con nuevas altas', async () => {
    await db.organization.update({ where: { id: orgId }, data: { valuationEnabled: true, reportCurrency: 'MN' } });
    await valuation.ensureFresh(orgId);
    const before = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    const tx = await entries.create(orgId, userId, dto(), await origin());
    await valuation.ensureFresh(orgId);
    const after = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    expect(after.valuationFingerprint).toBe(before.valuationFingerprint);
    expect(after.valuedAt).toEqual(before.valuedAt);
    await expect(valuation.closeMonth(orgId, userId, '2024-01')).rejects.toBeInstanceOf(ConflictException);
    await approvals.withdraw(orgId, owner(), tx.id, 1);
    const src = await origin();
    const race = await Promise.allSettled([
      entries.create(orgId, userId, dto(), src),
      valuation.closeMonth(orgId, userId, '2024-01'),
    ]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('mantiene el canal clásico de Telegram y la web con su política habitual', async () => {
    const category = await db.category.findFirstOrThrow({ where: { orgId } });
    const draft = await db.telegramExpenseDraft.create({ data: {
      orgId, userId, chatId, threadId: 42, messageId: 3, accountId, categoryId: category.id, description: 'Agua',
      amount: 6000, currency: 'MN', accountName: 'Efectivo', state: 'SAVING', telegramId, expiresAt: expiry(),
    } });
    const telegram = await entries.create(orgId, userId, { ...dto(), date: draft.createdAt.toISOString(), categoryId: category.id },
      { source: 'telegram', telegramId, telegramExpenseId: draft.id });
    expect(telegram).toMatchObject({ status: 'APPROVED', source: 'telegram', aiAssisted: false });
    expect(await entries.create(orgId, userId, dto())).toMatchObject({ status: 'APPROVED', aiAssisted: false });
    expect(await balance()).toBe(-12000);
    expect(await db.telegramOutbox.count({ where: { orgId } })).toBe(0);
  });
});
