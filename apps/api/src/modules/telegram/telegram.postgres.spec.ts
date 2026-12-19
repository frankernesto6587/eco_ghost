import { randomInt, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { computeAccountBalance } from '../../common/account-balance.util';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { OrganizationsService } from '../organizations/organizations.service';
import { TransactionsService } from '../transactions/transactions.service';
import { UsersService } from '../users/users.service';
import { ValuationService } from '../valuation/valuation.service';
import { TelegramAccessService } from './telegram-access.service';
import { TelegramExpensesService } from './telegram-expenses.service';
import { TelegramInboxService } from './telegram-inbox.service';
import { TelegramInboxWorker } from './telegram-inbox.worker';
import { TelegramNotificationsService } from './telegram-notifications.service';
import { TelegramOptions, TelegramClient, TelegramError } from './telegram.client';
import { TelegramService } from './telegram.service';
import { TelegramUpdate } from './telegram-update';

// Ninguna prueba del bot clásico inicializa proveedores de IA ni sale a Telegram.
jest.mock('../assistant/assistant.service', () => ({ AssistantService: class {} }), { virtual: true });

const url = process.env.ECO_TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const env = process.env;

suite('Telegram clásico y buzón en PostgreSQL', () => {
  const schema = 'tg_qa_' + randomUUID().replace(/-/g, '');
  const identifier = Prisma.raw('"' + schema + '"');
  let db: PrismaService;
  let queue: PrismaService;
  let schemaCreated = false;
  const telegramId = randomInt(100_000, 1_000_000_000);
  const chatId = -telegramId;
  const actor = { telegramId: BigInt(telegramId), chatId: BigInt(chatId), threadId: 42 };
  const userId = randomUUID();
  const orgId = randomUUID();
  const group = { id: chatId, type: 'supergroup' as const, is_forum: true };
  const msg = { message_id: 44, chat: group, message_thread_id: 42, from: { id: telegramId } };
  const service = {
    isAdmin: jest.fn().mockResolvedValue(true), send: jest.fn().mockResolvedValue({ message_id: 81 }),
    edit: jest.fn(), answerCallback: jest.fn(), delete: jest.fn().mockResolvedValue(undefined),
  };
  const client = service as unknown as TelegramClient;
  let access: TelegramAccessService;
  let classic: TelegramService;
  let orgs: OrganizationsService;
  let users: UsersService;
  let inbox: TelegramInboxService;

  beforeAll(async () => {
    const parsed = new URL(url!);
    if (!['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) || !/test|prueba/.test(parsed.pathname)) {
      throw new Error('Se requiere una base local de pruebas.');
    }
    process.env = { ...env, TELEGRAM_WEBHOOK_SECRET: 'test', TELEGRAM_DATA_KEY: 'test'.repeat(8) };
    db = new PrismaService({ datasourceUrl: url });
    // Esta cola solo recibe mensajes ficticios, aunque haya otros workers probándose a la vez.
    await db.$executeRaw`CREATE SCHEMA ${identifier}`;
    schemaCreated = true;
    await db.$executeRaw`CREATE TABLE ${identifier}.telegram_inbox (LIKE public.telegram_inbox INCLUDING ALL)`;
    parsed.searchParams.set('schema', schema);
    queue = new PrismaService({ datasourceUrl: parsed.href });
    inbox = new TelegramInboxService(queue);
    const notifications = new TelegramNotificationsService(db, client);
    access = new TelegramAccessService(db, client);
    orgs = new OrganizationsService(db, notifications);
    users = new UsersService(db);
    const tx = new TransactionsService(db, notifications, new AuditService(db), new ValuationService(db));
    classic = new TelegramService(db, client, access, new TelegramExpensesService(db, client, access, tx));
    await db.organization.create({ data: { id: orgId, name: 'Prueba', slug: randomUUID() } });
    await db.user.create({ data: {
      id: userId, email: userId + '@example.invalid', name: 'Prueba',
      memberships: { create: { orgId, role: 'OWNER' } },
    } });
  }, 20_000);

  afterAll(async () => {
    process.env = env;
    await queue?.$disconnect();
    if (schemaCreated) {
      await db.$executeRaw`DROP TABLE IF EXISTS ${identifier}.telegram_inbox`;
      await db.$executeRaw`DROP SCHEMA ${identifier}`;
      await db.telegramExpenseDraft.deleteMany({ where: { orgId } });
      await db.telegramPairingToken.deleteMany({ where: { orgId } });
      await db.organization.deleteMany({ where: { id: orgId } });
      await db.user.deleteMany({ where: { id: userId } });
    }
    await db?.$disconnect();
  });

  it('vincula en privado, comprueba propietario y administrador del grupo, limita al tema y conserva el canal clásico', async () => {
    const leaked = await users.generateTelegramLinkToken(userId);
    await classic.handleUpdate({ update_id: 1, message: { ...msg, text: leaked.code } });
    expect(await access.linkPrivate(actor.telegramId + 1n, leaked.code)).toBe(false);
    const privateCode = await users.generateTelegramLinkToken(userId);
    expect(await db.telegramLinkToken.count({ where: { userId, code: privateCode.code } })).toBe(0);
    expect((await users.getTelegramStatus(userId)).linked).toBe(false);
    await classic.handleUpdate({ update_id: 2, message: {
      message_id: msg.message_id, from: msg.from, chat: { id: telegramId, type: 'private' }, text: '/start ' + privateCode.code,
    } });
    expect((await users.getTelegramStatus(userId)).linked).toBe(true);
    expect(await access.linkPrivate(actor.telegramId + 1n, privateCode.code)).toBe(false);
    const pairing = await orgs.generateTelegramPairing(orgId, userId);
    service.isAdmin.mockResolvedValueOnce(false);
    expect(await access.connect(actor, pairing.code)).toBe(false);
    expect(await access.connect({ ...actor, telegramId: actor.telegramId + 1n }, pairing.code)).toBe(false);
    expect(await access.connect(actor, pairing.code)).toBe(true);
    expect(await access.connect(actor, pairing.code)).toBe(false);
    expect(await access.authorize({ ...actor, threadId: 0 })).toBeNull();
    expect(await access.authorize(actor)).toMatchObject({ userId, orgId, role: 'OWNER' });
    const second = { ...actor, chatId: actor.chatId - 1n };
    expect(await access.connect(second, (await orgs.generateTelegramPairing(orgId, userId)).code)).toBe(true);
    expect(await access.disconnect(await access.authorize(second).then((v) => v!))).toBe(true);
    expect(await access.authorize(second)).toBeNull();
    const account = await db.account.create({ data: { name: 'Caja', currency: 'MN', type: 'CASH', orgId } });
    await db.organization.update({ where: { id: orgId }, data: { defaultAccountId: account.id } });
    const parent = await db.category.create({ data: { name: 'Servicios', orgId } });
    await db.category.create({ data: { name: 'Agua', orgId, parentId: parent.id } });
    await db.category.create({ data: { name: 'Cobro', orgId, kind: 'INCOME' } });
    const expense = { update_id: 3, message: { ...msg, text: '/clasico 700 agua' } };
    await classic.handleUpdate(expense);
    await classic.handleUpdate(expense);
    const buttons = (mock: jest.Mock, index: number) => (mock.mock.calls.at(-1)![index] as TelegramOptions).buttons!;
    const press = (data: string, id: number) => classic.handleUpdate({
      update_id: id, callback_query: { data, from: msg.from, id: String(id), message: { ...msg, message_id: 81 } },
    });
    await press(buttons(service.send, 2)[0][0].callback_data, 4);
    expect(buttons(service.edit, 3)[0].map((b) => b.text)).toEqual(['Servicios →']);
    await press(buttons(service.edit, 3)[0][0].callback_data, 5);
    const save = buttons(service.edit, 3)[0][0].callback_data;
    const where = { userId_orgId: { userId, orgId } };
    await db.orgMember.update({ where, data: { role: 'VIEWER' } });
    await press(save, 6);
    expect(await db.transaction.count({ where: { orgId } })).toBe(0);
    await db.orgMember.update({ where, data: { role: 'OWNER' } });
    await Promise.all([press(save, 7), press(save, 8)]);
    expect(await db.transaction.count({ where: { orgId } })).toBe(1);
    expect(await db.transaction.findFirst({ where: { orgId } })).toMatchObject({
      amount: 70000, status: 'APPROVED', source: 'telegram', aiAssisted: false,
    });
    expect(await computeAccountBalance(db, account.id, orgId)).toBe(-70000);
    await orgs.disconnectTelegram(orgId);
    expect(await access.authorize(actor)).toBeNull();
    expect(await db.assistantRoute.count({ where: { orgId } })).toBe(0);
    expect(await db.telegramExpenseDraft.count({ where: { orgId } })).toBe(0);
  }, 20_000);

  it('deduplica webhooks y recupera trabajos con lease vencido sin adelantar respuestas del mismo actor', async () => {
    const audio = (id: number, sender = telegramId) => ({
      update_id: id, message: {
        ...msg, from: { id: sender }, message_id: id, voice: { file_id: 'file-' + id },
        is_topic_message: true, reply_to_message: { message_id: 42, forum_topic_created: { name: 'Eco' } },
      },
    });
    await Promise.all([audio(102), audio(101), audio(101), audio(103, telegramId + 1)].map((u) => inbox.enqueue(u)));
    expect(await queue.telegramInbox.count()).toBe(3);
    const handled: number[] = [];
    const handler = { handleUpdate: async (u: TelegramUpdate) => {
      expect(u.message?.reply_to_message).toBeUndefined();
      expect(u.message?.message_thread_id).toBe(42);
      handled.push(u.update_id);
      if (u.update_id === 101 && handled.filter((id) => id === 101).length === 1) throw new TelegramError(429, 15);
      return true;
    } };
    const run = async () => {
      const worker = new TelegramInboxWorker(queue, handler as unknown as ConstructorParameters<typeof TelegramInboxWorker>[1], classic);
      await worker.tick();
      await worker.onModuleDestroy();
    };
    await Promise.all([run(), run()]);
    expect(handled.sort()).toEqual([101, 103]);
    const first = { updateId: 101n };
    expect(await queue.telegramInbox.findUnique({ where: first })).toMatchObject({ state: 'QUEUED', attempts: 1 });
    expect(await queue.telegramInbox.findUnique({ where: { updateId: 103n } })).toMatchObject({ state: 'DONE', payload: {} });
    await run();
    expect(handled).toHaveLength(2);
    await queue.telegramInbox.update({
      where: first, data: { state: 'PROCESSING', leaseId: 'stale', leaseUntil: new Date(0) },
    });
    await run();
    await run();
    expect(handled).toEqual([101, 103, 101, 102]);
    expect(await queue.telegramInbox.count({ where: { state: 'DONE' } })).toBe(3);
  }, 20_000);
});
