import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { randomInt, randomUUID } from 'node:crypto';
import { Role } from '@prisma/client';
import { computeAccountBalance } from '../../common/account-balance.util';
import { dayKey } from '../../common/date-range.util';
import { TelegramOrigin } from '../../common/approval-policy';
import { Actor, COUNTED, flowWhere } from '../../common/tx-filters';
import { PrismaService } from '../../prisma/prisma.service';
import { AccountsService } from '../accounts/accounts.service';
import { Access, Configuration, defaults } from '../assistant/configuration';
import { InspectionService } from '../assistant/inspection/inspection.service';
import { SettingsController } from '../assistant/settings.controller';
import { AuditService } from '../audit/audit.service';
import { DashboardController } from '../dashboard/dashboard.controller';
import { DashboardService } from '../dashboard/dashboard.service';
import { DebtsService } from '../debts/debts.service';
import { TelegramNotificationsService } from '../telegram/telegram-notifications.service';
import { TransactionsController } from '../transactions/transactions.controller';
import { TransactionsService } from '../transactions/transactions.service';
import { ValuationService } from '../valuation/valuation.service';
import { ApprovalsService } from './approvals.service';
import { ApprovalsController } from './approvals.controller';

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

  describe('Operaciones web guardadas voluntariamente en Aprobaciones', () => {
    const principal = (): Actor => ({ userId, role: Role.OWNER });
    const webAdmin = async (): Promise<Actor> => ({ userId: (await member('ADMIN')).userId, role: Role.ADMIN });
    const row = (id: string) => db.transaction.findUniqueOrThrow({ where: { id } });
    const inbox = (actor: Actor) => approvals.list(orgId, actor, { scope: 'review' });
    const changeRole = (author: Actor, role: Role) => db.orgMember.update({
      where: { userId_orgId: { orgId, userId: author.userId } }, data: { role },
    });
    const expectSilent = () => {
      expect(notifications.notifyPending).not.toHaveBeenCalled();
      expect(notifications.notify).not.toHaveBeenCalled();
    };

    it('acepta solo la opción booleana de alta por HTTP y conserva la política habitual al omitirla o desactivarla', async () => {
      const module = await Test.createTestingModule({
        controllers: [TransactionsController, ApprovalsController],
        providers: [
          { provide: PrismaService, useValue: db }, { provide: TransactionsService, useValue: entries },
          { provide: ApprovalsService, useValue: approvals },
        ],
      }).compile();
      const adapter = new FastifyAdapter();
      const admin = await webAdmin();
      let session = (await member('VIEWER')).userId;
      adapter.getInstance().addHook('onRequest', async req => { Object.assign(req, { user: { id: session } }); });
      const app = module.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
      app.useGlobalPipes(new ValidationPipe({
        transform: true, transformOptions: { enableImplicitConversion: true }, whitelist: true, forbidNonWhitelisted: true,
      }));
      const headers = { 'x-organization-id': orgId };
      const create = (extra: object) => app.inject({ method: 'POST', url: '/transactions', headers, payload: { ...dto(), ...extra } });
      try {
        await app.init();
        await adapter.getInstance().ready();
        expect((await create({ deferApproval: true })).statusCode).toBe(403);
        session = (await member('ACCOUNTANT')).userId;
        expect((await create({ deferApproval: true })).statusCode).toBe(403);
        session = admin.userId;
        for (const invalid of [
          { status: 'PENDING' }, { manualPending: true }, { deferApproval: true, status: 'APPROVED' },
          { deferApproval: 'true' }, { deferApproval: 'false' }, { deferApproval: 1 }, { deferApproval: null },
        ]) {
          expect((await create(invalid)).statusCode).toBe(400);
        }
        expect(await db.transaction.count({ where: { orgId } })).toBe(0);
        const sent = await create({ deferApproval: true });
        expect(sent.statusCode).toBe(201);
        expect(sent.json()).toMatchObject({ status: 'PENDING', manualPending: true, aiAssisted: false });
        const { id, version } = sent.json<{ id: string; version: number }>();
        const approve = () => app.inject({ method: 'POST', url: '/approvals/' + id + '/approve', headers, payload: { version } });
        session = userId;
        expect((await approve()).statusCode).toBe(403);
        session = admin.userId;
        expect((await app.inject({
          method: 'PATCH', url: '/approvals/' + id, headers, payload: { version, deferApproval: false },
        })).statusCode).toBe(400);
        expect(await balance()).toBe(0);
        expectSilent();
        expect((await approve()).statusCode).toBe(201);
        expect(await row(id)).toMatchObject({ status: 'APPROVED', manualPending: false, reviewedBy: session });
        for (const ordinary of [{}, { deferApproval: false }]) {
          expect((await create(ordinary)).json()).toMatchObject({ status: 'APPROVED', manualPending: false });
        }
        expect(await balance()).toBe(-18000);
      } finally {
        await app.close();
      }
    });

    it.each(['INCOME', 'EXPENSE'] as const)('editar un %s provisional conserva saldo, versión revisada y valoración hasta aprobar', async type => {
      const admin = await webAdmin();
      const author = type === 'INCOME' ? principal() : admin;
      const other = type === 'INCOME' ? admin : principal();
      await db.organization.update({ where: { id: orgId }, data: { valuationEnabled: true, reportCurrency: 'MN' } });
      const fifo = async () => {
        await valuation.ensureFresh(orgId);
        return db.organization.findUniqueOrThrow({
          where: { id: orgId }, select: { valuationFingerprint: true, valuedAt: true },
        });
      };
      const before = await fifo();
      const tx = await entries.create(orgId, author.userId, { ...dto(), type }, undefined, true);
      expect(tx).toMatchObject({
        status: 'PENDING', manualPending: true, aiAssisted: false, createdBy: author.userId,
        reviewedBy: null, reviewedAt: null, submittedAt: expect.any(Date),
      });
      const { id, version } = tx;
      expect(await inbox(author)).toMatchObject({ data: [{ id, canApprove: true, manualPending: true }] });
      expect(await inbox(other)).toMatchObject({ data: [{ id, canApprove: false, canDismiss: false }] });
      await expect(approvals.edit(orgId, author, id, { amount: 1 })).rejects.toBeInstanceOf(ConflictException);
      await expect(approvals.withdraw(orgId, author, id)).rejects.toBeInstanceOf(ConflictException);
      await expect(approvals.approve(orgId, author, id)).rejects.toBeInstanceOf(ConflictException);
      await expect(approvals.approve(orgId, other, id, { amount: 1 }, version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.edit(orgId, other, id, { amount: 1 }, version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.withdraw(orgId, other, id, version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.reject(orgId, other, id, 'Fue un error', version)).rejects.toBeInstanceOf(ForbiddenException);
      const edited = await approvals.edit(orgId, author, id, { amount: 4510, description: 'Importe definitivo' }, version);
      expect(edited).toMatchObject({ status: 'PENDING', manualPending: true, version: version + 1, from: { amount: 4510 } });
      await expect(approvals.approve(orgId, author, id, undefined, version)).rejects.toBeInstanceOf(ConflictException);
      expect(await balance()).toBe(0);
      expect(await db.transaction.count({ where: flowWhere({ orgId }) })).toBe(0);
      expect(await fifo()).toEqual(before);
      expectSilent();
      const race = await Promise.allSettled([1, 2].map(() => approvals.approve(orgId, author, id, undefined, edited.version)));
      expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1);
      expect(await row(id)).toMatchObject({ status: 'APPROVED', manualPending: false, reviewedBy: author.userId, amount: 4510 });
      expect(await balance()).toBe(type === 'INCOME' ? 4510 : -4510);
      expect(await db.auditLog.count({ where: { orgId, entityId: id, action: 'APPROVE' } })).toBe(1);
    });

    it.each(['EXCHANGE', 'TRANSFER'] as const)('un %s mantiene las dos piernas pendientes y comprueba la autoría por elemento del lote', async type => {
      const author = await webAdmin();
      const exchange = type === 'EXCHANGE';
      const toAccountId = exchange ? usd : bank;
      const tx = await entries.create(orgId, author.userId, {
        ...dto(), type, toAccountId, ...(exchange && { toAmount: 15 }),
      }, undefined, true);
      const incoming = tx.linkedTransactionId!;
      expect(await row(incoming)).toMatchObject({ manualPending: true, status: 'PENDING', version: tx.version });
      await expect(approvals.approve(orgId, principal(), incoming, undefined, tx.version)).rejects.toBeInstanceOf(ForbiddenException);
      const edited = await approvals.edit(orgId, author, tx.id, { amount: 8000, ...(exchange && { toAmount: 20 }) }, tx.version);
      expect(await row(incoming)).toMatchObject({ status: 'PENDING', amount: exchange ? 20 : 8000, version: edited.version });
      expect((await inbox(author)).data).toHaveLength(1);
      const theirs = await entries.create(orgId, userId, dto(), undefined, true);
      expect(await balance()).toBe(0);
      expect(await computeAccountBalance(db, toAccountId, orgId)).toBe(0);
      expectSilent();
      const result = await approvals.batchApprove(orgId, author, {
        confirmed: true, items: [{ id: theirs.id, version: theirs.version }, { id: tx.id, version: edited.version }],
      });
      expect(result.results).toMatchObject([{ id: theirs.id, ok: false }, { id: tx.id, ok: true }]);
      expect(await row(theirs.id)).toMatchObject({ manualPending: true, status: 'PENDING' });
      for (const id of [tx.id, incoming]) {
        expect(await row(id)).toMatchObject({
          manualPending: false, status: 'APPROVED', reviewedBy: author.userId, version: edited.version + 1,
        });
      }
      expect(await balance()).toBe(-8000);
      expect(await computeAccountBalance(db, toAccountId, orgId)).toBe(exchange ? 20 : 8000);
    });

    it('impide editar, borrar y restaurar por fuera de Aprobaciones y libera el cierre al retirar', async () => {
      const author = await webAdmin();
      const tx = await entries.create(orgId, author.userId, dto(), undefined, true);
      const { id, version } = tx;
      await expect(entries.update(orgId, id, author.userId, { amount: 1 })).rejects.toBeInstanceOf(ConflictException);
      await expect(entries.remove(orgId, id, userId, 'Borrar pendiente')).rejects.toBeInstanceOf(ConflictException);
      await expect(entries.bulkUpdate(orgId, userId, 'OWNER', { ids: [id], accountId: bank })).rejects.toBeInstanceOf(ConflictException);
      await expect(entries.bulkDelete(orgId, userId, { ids: [id], reason: 'Quitar' })).rejects.toBeInstanceOf(ConflictException);
      await expect(valuation.closeMonth(orgId, userId, '2024-01')).rejects.toBeInstanceOf(ConflictException);
      await approvals.withdraw(orgId, author, id, version);
      await expect(entries.restore(orgId, id, author.userId)).rejects.toBeInstanceOf(ConflictException);
      expect(await row(id)).toMatchObject({ deletedAt: expect.any(Date), manualPending: true, amount: 6000 });
      expect((await inbox(author)).data).toEqual([]);
      expect(await balance()).toBe(0);
      expectSilent();
      await expect(valuation.closeMonth(orgId, userId, '2024-01')).resolves.toMatchObject({ closedThrough: '2024-01' });
    });

    it.each(['ACCOUNTANT', 'VIEWER', 'baja'] as const)('tras pasar el autor a %s solo cabe descartar con motivo, y se revalida al decidir', async state => {
      const author = await webAdmin();
      const reviewer = await webAdmin();
      const { id, version } = await entries.create(orgId, author.userId, dto(), undefined, true);
      const where = { userId_orgId: { userId: author.userId, orgId } };
      const revoke = () => state === 'baja' ? db.orgMember.delete({ where }) : changeRole(author, state);
      const reinstate = () => state === 'baja'
        ? db.orgMember.create({ data: { userId: author.userId, orgId, role: 'ADMIN' } })
        : changeRole(author, 'ADMIN');
      await revoke();
      expect(await inbox(reviewer)).toMatchObject({ data: [{ id, canApprove: false, canDismiss: true }] });
      await expect(approvals.approve(orgId, author, id, undefined, version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.approve(orgId, reviewer, id, undefined, version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.reject(orgId, reviewer, id, '  ', version)).rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.reject(orgId, reviewer, id, 'Corregir importe', version, true)).rejects.toBeInstanceOf(ForbiddenException);
      await reinstate();
      await expect(approvals.reject(orgId, reviewer, id, 'Permiso recuperado', version)).rejects.toBeInstanceOf(ForbiddenException);
      await revoke();
      const rejected = await approvals.reject(orgId, reviewer, id, 'El autor perdió el permiso', version);
      expect(rejected).toMatchObject({ status: 'REJECTED', manualPending: true, reviewer: { id: reviewer.userId } });
      await expect(approvals.resubmit(orgId, author, id, rejected.version)).rejects.toBeInstanceOf(ForbiddenException);
      await reinstate();
      const resent = await approvals.resubmit(orgId, author, id, rejected.version);
      expect(resent).toMatchObject({ status: 'PENDING', manualPending: true, canApprove: true });
      expectSilent();
      expect(await balance()).toBe(0);
      await approvals.approve(orgId, author, id, undefined, resent.version);
      expect(await balance()).toBe(-6000);
    });

    it('no acepta el modo provisional para pagos de deuda, entradas del bot o contadores con autoaprobación', async () => {
      const accountant = await member('ACCOUNTANT');
      await expect(entries.create(orgId, accountant.userId, dto(), undefined, true)).rejects.toBeInstanceOf(ForbiddenException);
      const source = await origin();
      await expect(entries.create(orgId, userId, dto(), source, true)).rejects.toBeInstanceOf(BadRequestException);
      expect((await db.assistantDraft.findUniqueOrThrow({ where: { id: source.aiOperationId } })).state).toBe('SENDING');
      const debt = await debts.create(orgId, userId, {
        type: 'PAYABLE', accountId, date, totalAmount: 10000, personName: 'QA', description: 'Préstamo',
      });
      await expect(entries.create(orgId, userId, { ...dto(), debtId: debt.id }, undefined, true))
        .rejects.toBeInstanceOf(BadRequestException);
      expect(await db.transaction.count({ where: { orgId } })).toBe(1);
      expect(await balance()).toBe(10000);
    });
  });

  describe('Correcciones web de movimientos aprobados', () => {
    const principal = (): Actor => ({ userId, role: Role.OWNER });
    const webMember = async (role: Role): Promise<Actor> => ({ userId: (await member(role)).userId, role });
    const inbox = (actor: Actor, scope: 'mine' | 'review' = 'review') =>
      approvals.list(orgId, actor, { scope, includeCorrections: true });
    const original = (id: string) => db.transaction.findUniqueOrThrow({ where: { id } });
    const correction = (id: string) => db.transactionCorrection.findUniqueOrThrow({ where: { id } });

    it('recorre el flujo HTTP con permisos reales, contadores compatibles y aprobación explícita', async () => {
      const module = await Test.createTestingModule({
        controllers: [ApprovalsController, DashboardController],
        providers: [
          { provide: ApprovalsService, useValue: approvals }, { provide: PrismaService, useValue: db },
          { provide: DashboardService, useValue: new DashboardService(db, valuation) },
        ],
      }).compile();
      const adapter = new FastifyAdapter();
      let session = (await member('ACCOUNTANT')).userId;
      adapter.getInstance().addHook('onRequest', async req => { Object.assign(req, { user: { id: session } }); });
      const app = module.createNestApplication<NestFastifyApplication>(adapter, { logger: false });
      app.useGlobalPipes(new ValidationPipe({
        transform: true, transformOptions: { enableImplicitConversion: true }, whitelist: true, forbidNonWhitelisted: true,
      }));
      const headers = { 'x-organization-id': orgId };
      const post = (url: string, payload: object) => app.inject({ method: 'POST', url, headers, payload });
      const get = (url: string) => app.inject({ method: 'GET', url, headers });
      try {
        await app.init();
        await adapter.getInstance().ready();
        const instant = '2024-01-16T02:35:00.000Z';
        const tx = await entries.create(orgId, userId, { ...dto(), date: instant });
        const calendarDate = dayKey(tx.date);
        expect((await entries.findAll(orgId, { view: 'entries' }, principal())).data)
          .toMatchObject([{ id: tx.id, calendarDate }]);
        const send = () => post('/approvals/' + tx.id + '/corrections', {
          version: tx.version, edits: { amount: 4130, date: calendarDate },
        });
        expect((await send()).statusCode).toBe(403);
        session = userId;
        const sent = await send();
        expect(sent.statusCode).toBe(201);
        const { id, version } = sent.json<{ id: string; version: number }>();
        expect((await get('/approvals?includeCorrections=true')).json()).toMatchObject({
          data: [{ id, version, calendarDate, status: 'PENDING', from: { amount: 4130 },
            correction: { original: { calendarDate, from: { amount: 6000 } } } }],
        });
        expect((await get('/approvals/counts')).json()).toMatchObject({ toReview: 0 });
        expect((await get('/approvals/counts?includeCorrections=true')).json()).toMatchObject({ toReview: 1 });
        expect((await get('/dashboard/overview?view=entries&includeCorrections=true')).json())
          .toMatchObject({ pending: { toReview: 1 }, recentTransactions: [{ id: tx.id, calendarDate, amount: 6000 }] });
        const decide = '/approvals/corrections/' + id + '/approve';
        expect((await post(decide, { version, edits: { amount: 100 } })).statusCode).toBe(400);
        expect((await post('/approvals/batch-approve', { items: [{ id, version }], confirmed: true })).json())
          .toMatchObject({ results: [{ id, ok: false }] });
        expect(await balance()).toBe(-6000);
        expect((await post(decide, { version })).statusCode).toBe(201);
        expect((await post(decide, { version })).statusCode).toBe(409);
        expect(await balance()).toBe(-4130);
        expect((await original(tx.id)).date.toISOString()).toBe(instant);
        expect((await get('/approvals/counts?includeCorrections=true')).json()).toMatchObject({ toReview: 0 });
      } finally {
        await app.close();
      }
    });

    it('separa el pendiente de la operación, su saldo y su valoración FIFO incluso al rechazarlo', async () => {
      const admin = await webMember('ADMIN');
      await db.organization.update({ where: { id: orgId }, data: { valuationEnabled: true, reportCurrency: 'MN' } });
      const tx = await entries.create(orgId, userId, dto());
      const ledger = async () => {
        await valuation.ensureFresh(orgId);
        return {
          rows: await db.transaction.findMany({ where: { orgId } }), balance: await balance(),
          fifo: await db.organization.findUniqueOrThrow({
            where: { id: orgId }, select: { valuationFingerprint: true, valuedAt: true },
          }),
        };
      };
      const before = await ledger();
      expect(before).toMatchObject({ rows: [{ status: 'APPROVED', amount: 6000 }], balance: -6000 });
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 4500 }, tx.version);
      expect(p.id).not.toBe(tx.id);
      expect(p).toMatchObject({
        kind: 'EXPENSE', status: 'PENDING', author: { id: userId }, canApprove: false, from: { amount: 4500 },
        correction: { transactionId: tx.id, baseVersion: tx.version, stale: false, original: {
          description: 'Agua', from: { accountId, amount: 6000, currency: 'MN' },
        } },
      });
      expect(await ledger()).toEqual(before);
      expect(await inbox(principal(), 'mine')).toMatchObject({
        data: [{ id: p.id }], counts: { mine: { pending: 1, rejected: 0 } },
      });
      expect(await inbox(admin)).toMatchObject({
        data: [{ id: p.id, canApprove: true }], counts: { toReview: 1, mine: { pending: 0 } },
      });
      expect((await inbox(admin, 'mine')).data).toEqual([]);
      expect((await approvals.list(orgId, admin, { scope: 'review' })).data).toEqual([]);
      expect((await approvals.counts(orgId, admin)).toReview).toBe(0);
      expect((await approvals.counts(orgId, admin, true)).toReview).toBe(1);
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.withdrawCorrection(orgId, admin, p.id, p.version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.rejectCorrection(orgId, admin, p.id, ' ', p.version)).rejects.toBeInstanceOf(BadRequestException);
      await approvals.rejectCorrection(orgId, admin, p.id, 'Importe correcto en el recibo', p.version);
      expect(await correction(p.id)).toMatchObject({
        status: 'REJECTED', transactionId: tx.id, reviewedBy: admin.userId, rejectionReason: 'Importe correcto en el recibo',
      });
      expect(await ledger()).toEqual(before);
      expect(await inbox(admin)).toMatchObject({ data: [], counts: { toReview: 0 } });
      expect(await inbox(principal(), 'mine')).toMatchObject({ counts: { mine: { pending: 0 } } });
      expect(await db.notification.count({ where: { orgId, userId } })).toBe(1);
    });

    it('el autor de la propuesta puede diferir del original y una doble aprobación se aplica una sola vez', async () => {
      const admin = await webMember('ADMIN');
      const tx = await entries.create(orgId, userId, { ...dto(), type: 'INCOME' });
      const category = await db.category.findFirstOrThrow({ where: { orgId } });
      const edits = {
        accountId: bank, categoryId: category.id, date: '2024-02-02', amount: 3000,
        description: 'Devolución', notes: 'Comprobante revisado',
      };
      const p = await approvals.proposeCorrection(orgId, admin, tx.id, edits, tx.version);
      expect(p).toMatchObject({
        status: 'PENDING', kind: 'INCOME', author: { id: admin.userId }, description: edits.description, notes: edits.notes,
        from: { accountId: bank, amount: 3000 }, category: { id: category.id },
        correction: { original: { description: tx.description, category: null, notes: null } },
      });
      expect(await balance()).toBe(6000);
      await expect(approvals.approveCorrection(orgId, admin, p.id, p.version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version + 1)).rejects.toBeInstanceOf(ConflictException);
      const race = await Promise.allSettled([1, 2].map(() => approvals.approveCorrection(orgId, principal(), p.id, p.version)));
      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(race.find((r) => r.status === 'rejected')).toMatchObject({ reason: expect.any(ConflictException) });
      expect(await correction(p.id)).toMatchObject({
        status: 'APPROVED', createdBy: admin.userId, reviewedBy: userId, version: p.version + 1,
      });
      expect(await db.auditLog.findMany({ where: { orgId, entityId: tx.id, action: 'APPROVE_CORRECTION' } }))
        .toMatchObject([{
          userId, metadata: { correctionId: p.id, baseVersion: tx.version },
          changes: { before: { accountId, amount: 6000 }, after: { accountId: bank, amount: 3000 } },
        }]);
      const after = await original(tx.id);
      expect(after).toMatchObject({
        status: 'APPROVED', version: tx.version + 1, createdBy: userId, accountId: bank, categoryId: category.id,
        amount: 3000, description: edits.description, notes: edits.notes,
      });
      expect(dayKey(after.date)).toBe(edits.date);
      expect(await db.transaction.count({ where: { orgId } })).toBe(1);
      expect(await balance()).toBe(0);
      expect(await computeAccountBalance(db, bank, orgId)).toBe(3000);
      expect(await db.notification.count({ where: { orgId, userId: admin.userId } })).toBe(1);
      expect((await inbox(principal())).data).toEqual([]);
    });

    it('admite una sola propuesta simultánea, retiro y aprobación manual del revisor único', async () => {
      const tx = await entries.create(orgId, userId, dto());
      const propose = (amount: number) => approvals.proposeCorrection(orgId, principal(), tx.id, { amount }, tx.version);
      const race = await Promise.allSettled([propose(4000), propose(3000)]);
      expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(race.find((r) => r.status === 'rejected')).toMatchObject({ reason: expect.any(ConflictException) });
      const pending = await inbox(principal());
      expect(pending.data).toHaveLength(1);
      const [p] = pending.data;
      expect(p).toMatchObject({ status: 'PENDING', canApprove: true });
      await expect(approvals.withdrawCorrection(orgId, principal(), p.id, p.version + 1)).rejects.toBeInstanceOf(ConflictException);
      await approvals.withdrawCorrection(orgId, principal(), p.id, p.version);
      expect((await correction(p.id)).withdrawnAt).toBeInstanceOf(Date);
      expect((await inbox(principal(), 'mine')).data).toEqual([]);
      expect(await balance()).toBe(-6000);
      const next = await propose(5000);
      expect(next.id).not.toBe(p.id);
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version)).rejects.toBeInstanceOf(ConflictException);
      expect(await balance()).toBe(-6000);
      await approvals.approveCorrection(orgId, principal(), next.id, next.version);
      expect(await balance()).toBe(-5000);
    });

    it('exige una versión aprobada y preserva la trazabilidad de la solicitud privada de IA', async () => {
      const direct = { chatId: telegramId, threadId: 0 };
      await db.assistantRoute.create({ data: { ...direct, orgId, privateUserId: userId } });
      const source = await origin(owner(), 'SENDING', undefined, direct);
      const tx = await entries.create(orgId, userId, dto(), source);
      const propose = (version: number) => approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 4000 }, version);
      await expect(propose(tx.version)).rejects.toBeInstanceOf(ConflictException);
      const approved = await approvals.approve(orgId, principal(), tx.id, { amount: 5000 }, tx.version);
      await expect(propose(tx.version)).rejects.toBeInstanceOf(ConflictException);
      const p = await propose(approved.version);
      const sent = () => db.telegramOutbox.count({ where: { orgId, entryId: tx.id } });
      expect(await sent()).toBe(2);
      expect(await balance()).toBe(-5000);
      await approvals.approveCorrection(orgId, principal(), p.id, p.version);
      expect(await original(tx.id)).toMatchObject({
        status: 'APPROVED', amount: 4000, aiAssisted: true, source: 'telegram', aiOperationId: source.aiOperationId,
        originalSnapshot: { amount: 6000 }, version: approved.version + 1,
      });
      expect(await sent()).toBe(3);
      expect(notifications.notify).not.toHaveBeenCalled();
      expect(notifications.notifyPending).not.toHaveBeenCalled();
    });

    it('rechaza DTO inválidos, versiones omitidas y decisiones fuera de la web en la capa de negocio', async () => {
      const tx = await entries.create(orgId, userId, dto());
      const edits = { amount: 4500 };
      const invalid = { ...edits, type: 'INCOME' as const };
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { date, notes: '' }, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { date: tx.date.toISOString() }, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, invalid, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 0.5 }, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { toAmount: 1 }, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      // Invocación de un cliente sin tipado que no pasó por el controlador HTTP.
      await expect(Reflect.apply(approvals.proposeCorrection, approvals, [orgId, principal(), tx.id, edits]))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.proposeCorrection(orgId, owner(), tx.id, edits, tx.version)).rejects.toBeInstanceOf(ForbiddenException);
      expect(await db.transactionCorrection.count({ where: { orgId } })).toBe(0);
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, edits, tx.version);
      await expect(Reflect.apply(approvals.approveCorrection, approvals, [orgId, principal(), p.id]))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(Reflect.apply(approvals.rejectCorrection, approvals, [orgId, principal(), p.id, 'Revisar']))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(Reflect.apply(approvals.withdrawCorrection, approvals, [orgId, principal(), p.id]))
        .rejects.toBeInstanceOf(BadRequestException);
      await expect(approvals.approveCorrection(orgId, owner(), p.id, p.version)).rejects.toBeInstanceOf(ForbiddenException);
      expect((await inbox(owner())).data).toEqual([]);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await balance()).toBe(-6000);
    });

    it.each(['archivada', 'con otra moneda'])('impide aplicar una corrección si la nueva cuenta queda %s', async (state) => {
      const tx = await entries.create(orgId, userId, dto());
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { accountId: bank }, tx.version);
      const accounts = new AccountsService(db, notifications);
      if (state === 'archivada') await accounts.remove(orgId, bank);
      else await accounts.update(orgId, bank, { currency: 'USD' });
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version))
        .rejects.toBeInstanceOf(state === 'archivada' ? BadRequestException : ConflictException);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await original(tx.id)).toMatchObject({ accountId, version: tx.version });
      expect(await balance()).toBe(-6000);
      expect(await computeAccountBalance(db, bank, orgId)).toBe(0);
    });

    it.each(['review', 'mine'] as const)('pagina %s tras retirar la corrección que servía de cursor entre altas', async (scope) => {
      const tx = await entries.create(orgId, userId, dto());
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 4500 }, tx.version);
      const { createdAt } = await correction(p.id);
      const direction = scope === 'review' ? 1 : -1;
      await db.transaction.createMany({ data: Array.from({ length: 201 }, (_, n) => ({
        orgId, accountId, createdBy: userId, description: 'Alta ' + n, type: 'EXPENSE' as const,
        status: 'PENDING' as const, amount: 100, date: createdAt,
        createdAt: new Date(+createdAt + direction * (n < 199 ? -1000 : 1000)),
      })) });
      const first = await inbox(principal(), scope);
      expect(first.data).toHaveLength(200);
      expect(first.nextCursor).toBe(p.id);
      expect(first.counts).toMatchObject({ toReview: 202, mine: { pending: 202 } });
      await approvals.withdrawCorrection(orgId, principal(), p.id, p.version);
      const second = await approvals.list(orgId, principal(), { scope, includeCorrections: true, cursor: p.id });
      expect(second.data).toHaveLength(2);
      expect(second.nextCursor).toBeNull();
      expect(second.counts).toMatchObject({ toReview: 201, mine: { pending: 201 } });
      expect(new Set([...first.data, ...second.data].map((t) => t.id)).size).toBe(202);
    });

    it.each([Role.ACCOUNTANT, Role.VIEWER])('comprueba el rol vigente al bajar a un administrador a %s', async (role) => {
      const admin = await webMember('ADMIN');
      const tx = await entries.create(orgId, userId, dto());
      await db.orgMember.update({ where: { userId_orgId: { userId: admin.userId, orgId } }, data: { role } });
      await expect(approvals.proposeCorrection(orgId, admin, tx.id, { amount: 1 }, tx.version))
        .rejects.toBeInstanceOf(ForbiddenException);
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 4500 }, tx.version);
      await expect(inbox(admin)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.approveCorrection(orgId, admin, p.id, p.version)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(approvals.rejectCorrection(orgId, admin, p.id, 'Rechazo', p.version)).rejects.toBeInstanceOf(ForbiddenException);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await balance()).toBe(-6000);
    });

    it('aísla correcciones y cuentas entre organizaciones del mismo propietario', async () => {
      const other = await db.organization.create({ data: {
        name: 'Otra QA', slug: randomUUID(), members: { create: { userId, role: 'OWNER' } },
      } });
      try {
        const foreign = await db.account.create({ data: { orgId: other.id, name: 'Otra', type: 'CASH', currency: 'MN' } });
        const tx = await entries.create(orgId, userId, dto());
        await expect(approvals.proposeCorrection(other.id, principal(), tx.id, { amount: 1 }, tx.version))
          .rejects.toBeInstanceOf(NotFoundException);
        await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { accountId: foreign.id }, tx.version))
          .rejects.toBeInstanceOf(BadRequestException);
        const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 1 }, tx.version);
        expect((await approvals.list(other.id, principal(), { scope: 'review', includeCorrections: true })).data).toEqual([]);
        await expect(approvals.approveCorrection(other.id, principal(), p.id, p.version)).rejects.toBeInstanceOf(NotFoundException);
        await expect(approvals.withdrawCorrection(other.id, principal(), p.id, p.version)).rejects.toBeInstanceOf(NotFoundException);
        expect((await correction(p.id)).status).toBe('PENDING');
        expect(await balance()).toBe(-6000);
      } finally {
        await db.organization.delete({ where: { id: other.id } });
      }
    });

    it.each(['TRANSFER', 'EXCHANGE'] as const)('corrige un par %s de forma atómica desde la pierna que recibe', async (type) => {
      const exchange = type === 'EXCHANGE';
      const toAccountId = exchange ? usd : bank;
      const tx = await entries.create(orgId, userId, { ...dto(), type, toAccountId, ...(exchange && { toAmount: 15 }) });
      const propose = (id: string) => approvals.proposeCorrection(orgId, principal(), id,
        { amount: 8000, ...(exchange && { toAmount: 20 }) }, tx.version);
      await expect(approvals.proposeCorrection(orgId, principal(), tx.id, { toAccountId: exchange ? bank : usd }, tx.version))
        .rejects.toBeInstanceOf(BadRequestException);
      const p = await propose(tx.linkedTransactionId!);
      expect(p).toMatchObject({
        kind: type, from: { accountId, amount: 8000 }, to: { accountId: toAccountId, amount: exchange ? 20 : 8000 },
        correction: { transactionId: tx.id, original: { from: { amount: 6000 }, to: { amount: exchange ? 15 : 6000 } } },
      });
      await expect(propose(tx.id)).rejects.toBeInstanceOf(ConflictException);
      expect((await inbox(principal())).counts.toReview).toBe(1);
      expect(await balance()).toBe(-6000);
      expect(await computeAccountBalance(db, toAccountId, orgId)).toBe(exchange ? 15 : 6000);
      await approvals.approveCorrection(orgId, principal(), p.id, p.version);
      expect(await db.transaction.count({ where: { orgId } })).toBe(2);
      expect(await original(tx.id)).toMatchObject({ status: 'APPROVED', linkedTransactionId: tx.linkedTransactionId, version: tx.version + 1 });
      expect(await original(tx.linkedTransactionId!)).toMatchObject({ status: 'APPROVED', version: tx.version + 1 });
      expect(await balance()).toBe(-8000);
      expect(await computeAccountBalance(db, toAccountId, orgId)).toBe(exchange ? 20 : 8000);
    });

    it('no sustituye los dólares revisados por euros aunque el cambio siga teniendo dos monedas distintas', async () => {
      const tx = await entries.create(orgId, userId, { ...dto(), type: 'EXCHANGE', toAccountId: usd, toAmount: 15 });
      const target = await db.account.create({ data: { orgId, type: 'BANK', name: 'Destino', currency: 'USD' } });
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { toAccountId: target.id }, tx.version);
      expect(p.to).toMatchObject({ accountId: target.id, currency: 'USD', amount: 15 });
      await new AccountsService(db, notifications).update(orgId, target.id, { currency: 'EUR' });
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version)).rejects.toBeInstanceOf(ConflictException);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await original(tx.linkedTransactionId!)).toMatchObject({ accountId: usd, version: tx.version });
      expect(await computeAccountBalance(db, target.id, orgId)).toBe(0);
      expect(await balance()).toBe(-6000);
      expect(await computeAccountBalance(db, usd, orgId)).toBe(15);
    });

    it('al corregir el principal de una deuda respeta los abonos y recalcula el estado solo al aprobar', async () => {
      const debt = await debts.create(orgId, userId, {
        accountId, date, type: 'PAYABLE', totalAmount: 10000, description: 'Préstamo', personName: 'QA',
      });
      await debts.addPayment(orgId, userId, debt.id, { accountId, date, amount: 3000 });
      const tx = await original(debt.entryId);
      const current = () => db.debt.findUniqueOrThrow({ where: { id: debt.id } });
      const propose = (amount: number) => approvals.proposeCorrection(orgId, principal(), tx.id, { amount }, tx.version);
      await expect(propose(2000)).rejects.toBeInstanceOf(BadRequestException);
      const p = await propose(3000);
      expect(p).toMatchObject({ kind: 'DEBT_CREATE', debt: { id: debt.id }, status: 'PENDING' });
      expect(await current()).toMatchObject({ totalAmount: 10000, paidAmount: 3000, status: 'PARTIAL', approvalStatus: 'APPROVED' });
      expect(await balance()).toBe(7000);
      await approvals.approveCorrection(orgId, principal(), p.id, p.version);
      expect(await current()).toMatchObject({ totalAmount: 3000, paidAmount: 3000, status: 'PAID', approvalStatus: 'APPROVED' });
      expect(await balance()).toBe(0);
    });

    it.each(['RECEIVABLE', 'PAYABLE'] as const)('revalida capacidad al corregir un pago %s con otro pago pendiente', async (type) => {
      const debt = await debts.create(orgId, userId, { accountId, date, type, totalAmount: 10000, description: 'Préstamo', personName: 'QA' });
      const payment = await debts.addPayment(orgId, userId, debt.id, { accountId, date, amount: 2000 });
      const paid = async () => (await db.debt.findUniqueOrThrow({ where: { id: debt.id } })).paidAmount;
      const p = await approvals.proposeCorrection(orgId, principal(), payment.id, { amount: 7000 }, payment.version);
      expect(p).toMatchObject({ kind: 'DEBT_PAYMENT', status: 'PENDING' });
      const accountant = await webMember('ACCOUNTANT');
      await db.orgMember.update({
        where: { userId_orgId: { orgId, userId: accountant.userId } }, data: { autoApprove: false },
      });
      const other = await debts.addPayment(orgId, accountant.userId, debt.id, { accountId, date, amount: 4000 });
      expect(other.status).toBe('PENDING');
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version)).rejects.toBeInstanceOf(BadRequestException);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await paid()).toBe(2000);
      expect(await balance()).toBe(type === 'RECEIVABLE' ? -8000 : 8000);
      await approvals.withdraw(orgId, accountant, other.id, other.version);
      await approvals.approveCorrection(orgId, principal(), p.id, p.version);
      expect(await paid()).toBe(7000);
      expect(await balance()).toBe(type === 'RECEIVABLE' ? -3000 : 3000);
      expect(await db.transaction.count({ where: flowWhere({ orgId }) })).toBe(0);
    });

    it.each(['edición', 'eliminación'])('marca obsoleta la propuesta tras una %s del original en otra sesión', async (action) => {
      const tx = await entries.create(orgId, userId, dto());
      const p = await approvals.proposeCorrection(orgId, principal(), tx.id, { amount: 4500 }, tx.version);
      if (action === 'edición') await entries.update(orgId, tx.id, userId, { amount: 2500 });
      else await entries.remove(orgId, tx.id, userId, 'Comprobante anulado');
      expect((await inbox(principal())).data).toMatchObject([{
        id: p.id, canApprove: false, correction: { stale: true, original: { from: { amount: 6000 } } },
      }]);
      await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version))
        .rejects.toBeInstanceOf(action === 'edición' ? ConflictException : NotFoundException);
      expect((await correction(p.id)).status).toBe('PENDING');
      expect(await balance()).toBe(action === 'edición' ? -2500 : 0);
      expect(await db.transaction.count({ where: { orgId } })).toBe(1);
    });

    it.each([['2024-01-15', '2024-02-15'], ['2024-02-15', '2024-01-15']])(
      'protege ambos períodos al mover la fecha de %s a %s', async (from, to) => {
        const tx = await entries.create(orgId, userId, { ...dto(), date: from });
        const propose = () => approvals.proposeCorrection(orgId, principal(), tx.id, { date: to }, tx.version);
        const p = await propose();
        await valuation.closeMonth(orgId, userId, '2024-01');
        await expect(approvals.approveCorrection(orgId, principal(), p.id, p.version)).rejects.toBeInstanceOf(ConflictException);
        await approvals.withdrawCorrection(orgId, principal(), p.id, p.version);
        await expect(propose()).rejects.toBeInstanceOf(ConflictException);
        expect(dayKey((await original(tx.id)).date)).toBe(from);
        expect(await balance()).toBe(-6000);
      },
    );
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
