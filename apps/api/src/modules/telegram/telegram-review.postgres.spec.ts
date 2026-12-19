import { randomInt, randomUUID } from 'node:crypto';
import { computeAccountBalance } from '../../common/account-balance.util';
import { PrismaService } from '../../prisma/prisma.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { Configuration, Access } from '../assistant/configuration';
import { ReviewService } from '../assistant/review.service';
import { AuditService } from '../audit/audit.service';
import { TransactionsService } from '../transactions/transactions.service';
import { ValuationService } from '../valuation/valuation.service';
import { TelegramNotificationsService } from './telegram-notifications.service';
import { TelegramButton, TelegramClient, TelegramError, TelegramOptions } from './telegram.client';

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const env = process.env;
const orgId = randomUUID();
const authorId = randomUUID();
const reviewerId = randomUUID();
const authorTelegram = BigInt(randomInt(1_000_000, 10_000_000));
const reviewerTelegram = authorTelegram + 1n;
const chatId = -authorTelegram;
const threadId = 23;
const chat = { id: Number(chatId), type: 'supergroup' as const, is_forum: true };
const now = new Date();
let seq = 100;
type View = { text: string; buttons: TelegramButton[][] };
type Page = { batchMessageId: number; access: Access };

suite('Revisión de Aprobaciones por Telegram', () => {
  let db: PrismaService;
  let ledger: TransactionsService;
  let config: Configuration;
  let approvals: ApprovalsService;
  let review: ReviewService;
  let accountId: string;
  let author: Access;
  let reviewer: Access;
  const messages = new Map<number, View>();
  const client = {
    send: async (chat: bigint, text: string, options: TelegramOptions) => {
      expect(chat).toBe(chatId);
      expect(options.threadId).toBe(threadId);
      const message_id = ++seq;
      messages.set(message_id, { text, buttons: options.buttons ?? [] });
      return { message_id };
    },
    edit: async (chat: bigint, id: number, text: string, options?: TelegramOptions) => {
      expect(chat).toBe(chatId);
      messages.set(id, { text, buttons: options?.buttons ?? [] });
    },
    answerCallback: jest.fn(),
  } as unknown as TelegramClient;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/test|prueba/.test(parsed.pathname)) {
      throw new Error('Se requiere una base de pruebas local.');
    }
    process.env = {
      ...env, TELEGRAM_DATA_KEY: 'test'.repeat(8), TELEGRAM_BOT_TOKEN: 'testing',
      TELEGRAM_WEBHOOK_SECRET: 'inbox', ASSISTANT_ENABLED: 'true', ASSISTANT_MODELS: '[]',
    };
    db = new PrismaService({ datasourceUrl: url });
    config = new Configuration(db);
    const notifications = { notify: jest.fn(), notifyPending: jest.fn() } as unknown as TelegramNotificationsService;
    ledger = new TransactionsService(db, notifications, new AuditService(db), new ValuationService(db));
    approvals = new ApprovalsService(db, ledger, notifications);
    review = new ReviewService(db, config, approvals, client);
    await db.organization.create({ data: { id: orgId, name: 'Test', slug: randomUUID() } });
    accountId = (await db.account.create({ data: { orgId, name: 'Caja', currency: 'MN', type: 'CASH' } })).id;
    await db.assistantRoute.createMany({ data: [threadId, threadId + 1].map((t) => ({ chatId, orgId, threadId: t })) });
    const settings = await db.assistantSettings.create({ data: {
      orgId, enabled: true, providers: {}, allowedUsers: [], expiryHours: 2, retentionHours: 1,
      monthlyLimitMicros: 1000, dailyLimit: 50,
    } });
    const consentScope = await config.consentScope(orgId, settings);
    for (const [id, telegramId, role] of [[authorId, authorTelegram, 'ACCOUNTANT'], [reviewerId, reviewerTelegram, 'OWNER']] as const) {
      await db.user.create({ data: {
        id, telegramId, name: role, email: id + '@example.invalid',
        memberships: { create: { orgId, role, joinedAt: new Date(now.getTime() - 60000) } },
      } });
      await db.assistantPreference.create({ data: { orgId, userId: id, consentAt: now, consentScope } });
    }
    author = (await config.access({ chatId, threadId, telegramId: authorTelegram }))!;
    reviewer = (await config.access({ chatId, threadId, telegramId: reviewerTelegram }))!;
  }, 20_000);

  afterAll(async () => {
    process.env = env;
    if (!db) return;
    await db.telegramOutbox.deleteMany({ where: { orgId } });
    await db.organization.deleteMany({ where: { id: orgId } });
    await db.user.deleteMany({ where: { id: { in: [authorId, reviewerId] } } });
    await db.$disconnect();
  });

  const status = (id: string) => db.transaction.findUniqueOrThrow({ where: { id } });
  const balance = () => computeAccountBalance(db, accountId, orgId);
  const dto = (description: string) => ({ type: 'EXPENSE' as const, date: now.toISOString(), amount: 2300, description, accountId });
  async function proposal(description: string, topic = threadId) {
    const scope = { chatId, orgId, userId: authorId, threadId: topic, expiresAt: new Date(Date.now() + 3600_000) };
    const draft = await db.assistantDraft.create({ data: {
      batch: { create: scope }, input: { create: { ...scope, messageId: ++seq } },
      data: { fields: { currency: 'MN' } }, state: 'SENDING', position: 0,
    } });
    return ledger.create(orgId, authorId, dto(description), {
      source: 'telegram', aiOperationId: draft.id, telegramId: authorTelegram, consentScope: author.preference!.consentScope,
    });
  }

  async function open(access: Access, text: string): Promise<Page> {
    await review.handle(access, {
      update_id: ++seq, message: {
        message_id: ++seq, chat, message_thread_id: threadId, text, from: { id: Number(access.telegramId) },
      },
    });
    return { batchMessageId: seq, access };
  }
  const view = (page: Page) => messages.get(page.batchMessageId)!;
  const data = (page: Page, label: string) => {
    const button = view(page).buttons.flat().find((b) => b.text === label);
    if (!button) throw new Error(`No se encuentra «${label}» en ${JSON.stringify(view(page))}`);
    expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
    return button.callback_data;
  };
  const press = (page: Page, action: string, access = page.access) => review.handle(access, {
    update_id: ++seq, callback_query: {
      id: 'q' + seq, data: action, from: { id: Number(access.telegramId) },
      message: { message_id: page.batchMessageId, chat, message_thread_id: threadId },
    },
  });
  const tap = (page: Page, label: string) => press(page, data(page, label));
  const reply = (page: Page, text: string, access = page.access) => review.handle(access, {
    update_id: ++seq, message: {
      message_id: ++seq, chat, message_thread_id: threadId, reply_to_message: { message_id: page.batchMessageId },
      from: { id: Number(access.telegramId) }, text,
    },
  });

  it('aísla rutas y canales, revisa con correcciones literales y requiere confirmación manual', async () => {
    await proposal('otro tema', threadId + 1);
    await ledger.create(orgId, authorId, dto('gasto web'));
    const entry = await proposal('agua');
    const page = await open(reviewer, '/revisar');
    expect(view(page).text).toContain('agua');
    expect(view(page).text).not.toMatch(/otro tema|gasto web/);
    const openEntry = data(page, 'Ver 1');
    await press(page, openEntry, author);
    await press(page, openEntry.replace('view', 'confirm'));
    expect(view(page).text).toContain('agua');
    await press(page, openEntry);
    await tap(page, 'Corregir y aprobar');
    await reply(page, 'importe 1000', author);
    expect(view(page).text).not.toContain('Cambios propuestos');
    await reply(page, 'importe 1,250');
    expect(view(page).text).toContain('máximo de dos decimales');
    await reply(page, 'importe 45,50\nconcepto Agua mineral\ncuenta Caja');
    expect(view(page).text).toContain('45.50 MN');
    expect(await balance()).toBe(0);
    const confirm = data(page, 'Corregir y aprobar');
    await Promise.all([press(page, confirm), press(page, confirm)]);
    expect(await status(entry.id)).toMatchObject({ amount: 4550, status: 'APPROVED', version: 2, reviewedBy: reviewerId });
    expect(await balance()).toBe(-4550);
    expect(await db.auditLog.count({ where: { entityId: entry.id, action: 'APPROVE' } })).toBe(1);
  }, 20_000);

  it('pide corrección, edita, rechaza, reenvía y retira sin alterar el saldo', async () => {
    const before = await balance();
    const entry = await proposal('gym');
    const page = await open(reviewer, '/revisar');
    await tap(page, 'Ver 1');
    await tap(page, 'Pedir corrección');
    await reply(page, 'Falta el importe correcto');
    await tap(page, 'Pedir corrección');
    expect(await status(entry.id)).toMatchObject({ status: 'REJECTED', correctionRequested: true });
    const mine = await open(author, '/mias');
    await tap(mine, 'Ver 1');
    await tap(mine, 'Editar');
    await reply(mine, 'importe 25');
    await tap(mine, 'Guardar y enviar a revisión');
    expect(await status(entry.id)).toMatchObject({ status: 'PENDING', amount: 2500 });
    await review.refresh(orgId, entry.id);
    expect(view(page).text).toContain('25.00 MN');
    await tap(page, 'Ver 1');
    await tap(page, 'Rechazar');
    await reply(page, 'Sigue pendiente de revisión');
    await tap(page, 'Rechazar con motivo');
    await review.refresh(orgId, entry.id);
    expect(view(mine).text).toContain('Sigue pendiente');
    await tap(mine, 'Ver 1');
    await tap(mine, 'Reenviar');
    await tap(mine, 'Reenviar a revisión');
    expect(await status(entry.id)).toMatchObject({ status: 'PENDING', correctionRequested: false });
    await tap(mine, 'Ver 1');
    await tap(mine, 'Retirar');
    await tap(mine, 'Retirar solicitud');
    expect((await status(entry.id)).deletedAt).not.toBeNull();
    expect(await balance()).toBe(before);
  }, 20_000);

  it('una aprobación múltiple exige confirmación, revalida versiones y ofrece resultados individuales', async () => {
    const before = await balance();
    const first = await proposal('café');
    const second = await proposal('azúcar');
    const page = await open(reviewer, '/revisar');
    await tap(page, 'Seleccionar 1');
    await tap(page, 'Seleccionar 2');
    await tap(page, 'Revisar selección (2)');
    const confirm = data(page, 'Aprobar 2 solicitudes');
    await approvals.edit(orgId, { userId: authorId, role: 'ACCOUNTANT' }, first.id, { amount: 5500 }, first.version);
    expect(await balance()).toBe(before);
    await press(page, confirm);
    expect(view(page).text).toContain('Sin aprobar');
    expect(view(page).text).toContain('Aprobada');
    expect((await status(first.id)).status).toBe('PENDING');
    expect((await status(second.id)).status).toBe('APPROVED');
    expect(await balance()).toBe(before - second.amount);
    await tap(page, 'Ver 1');
    await tap(page, 'Aprobar');
    const old = data(page, 'Aprobar movimiento');
    await approvals.reject(orgId, { userId: reviewerId, role: 'OWNER' }, first.id, 'Otro cliente', 2);
    await review.refresh(orgId, first.id);
    await press(page, old);
    expect((await status(first.id)).status).toBe('REJECTED');
    expect(await balance()).toBe(before - second.amount);
  }, 20_000);

  async function restartAfterLostDelivery(page: Page) {
    await db.assistantBatch.update({
      where: { chatId_messageId: { chatId, messageId: page.batchMessageId } },
      data: { updatedAt: new Date(Date.now() - 180_000) },
    });
    review = new ReviewService(db, config, approvals, client);
    await review.recover();
  }

  it('tras un reinicio recupera la edición perdida y no ejecuta otra vez la aprobación', async () => {
    const before = await balance();
    const entry = await proposal('viaje');
    const page = await open(reviewer, '/revisar');
    await tap(page, 'Ver 1');
    await tap(page, 'Aprobar');
    const confirm = data(page, 'Aprobar movimiento');
    const edit = jest.spyOn(client, 'edit').mockRejectedValueOnce(new TelegramError(503));
    try {
      await expect(press(page, confirm)).rejects.toThrow(TelegramError);
    } finally {
      edit.mockRestore();
    }
    expect((await status(entry.id)).status).toBe('APPROVED');
    await restartAfterLostDelivery(page);
    expect(view(page).text).toContain('Movimiento aprobado');
    await press(page, confirm);
    expect(await balance()).toBe(before - entry.amount);
    expect(await db.auditLog.count({ where: { entityId: entry.id, action: 'APPROVE' } })).toBe(1);
  }, 20_000);

  it('una recuperación de pantalla sin webhook activo no aprueba si se interrumpió antes del commit', async () => {
    const entry = await proposal('mercado');
    const page = await open(reviewer, '/revisar');
    await tap(page, 'Ver 1');
    await tap(page, 'Aprobar');
    const confirm = data(page, 'Aprobar movimiento');
    const call = jest.spyOn(approvals, 'approve').mockRejectedValueOnce(new Error('offline'));
    try {
      await expect(press(page, confirm)).rejects.toThrow('offline');
    } finally {
      call.mockRestore();
    }
    await restartAfterLostDelivery(page);
    expect(view(page).text).toContain('se interrumpió');
    await press(page, confirm);
    expect((await status(entry.id)).status).toBe('PENDING');
    await approvals.reject(orgId, { userId: reviewerId, role: 'OWNER' }, entry.id, 'Prueba', 1);
  }, 20_000);

  it('no reactiva botones antiguos al renovar el consentimiento en la misma ruta', async () => {
    const entry = await proposal('autobús');
    const page = await open(reviewer, '/revisar');
    await tap(page, 'Ver 1');
    await tap(page, 'Aprobar');
    const confirm = data(page, 'Aprobar movimiento');
    const where = { orgId, userId: reviewerId };
    await db.assistantPreference.updateMany({ where, data: { consentAt: null } });
    await press(page, confirm);
    expect((await status(entry.id)).status).toBe('PENDING');
    await db.assistantPreference.updateMany({ where, data: { consentAt: new Date(now.getTime() + 1) } });
    reviewer = (await config.access({ chatId, threadId, telegramId: reviewerTelegram }))!;
    expect(reviewer.consent).toBe(true);
    await press(page, confirm, reviewer);
    expect((await status(entry.id)).status).toBe('PENDING');
  }, 20_000);

  it('el reingreso del autor con el mismo rol no habilita su pantalla anterior', async () => {
    await proposal('taxi');
    const page = await open(author, '/mias');
    await tap(page, 'Ver 1');
    await tap(page, 'Retirar');
    const confirm = data(page, 'Retirar solicitud');
    const membership = { orgId, userId: authorId };
    await db.orgMember.delete({ where: { userId_orgId: membership } });
    await db.orgMember.create({ data: { ...membership, role: 'ACCOUNTANT' } });
    const withdraw = jest.spyOn(approvals, 'withdraw');
    try {
      await press(page, confirm);
      expect(withdraw).not.toHaveBeenCalled();
    } finally {
      withdraw.mockRestore();
    }
  }, 20_000);
});
