import { Test } from '@nestjs/testing';
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomInt, randomUUID } from 'node:crypto';
import { ConfigModule } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { TelegramModule } from '../telegram/telegram.module';
import { TelegramClient, TelegramError, TelegramOptions } from '../telegram/telegram.client';
import { TelegramInboxWorker } from '../telegram/telegram-inbox.worker';
import { ApprovalsService } from '../approvals/approvals.service';
import { Configuration, defaults } from './configuration';
import { CompatibleProvider } from './providers';
import { AssistantService } from './assistant.service';
import { Delivery } from './delivery';
import { DirectController } from './direct.controller';
import { SettingsController } from './settings.controller';
import { parseInterpretation } from './operations';

const url = process.env.ECO_TEST_DATABASE_URL;
const real = url ? describe : describe.skip;

real('Eco · webhook, conversación y contabilidad con PostgreSQL', () => {
  jest.setTimeout(60000);
  const initial = process.env;
  const origin = randomInt(10000000, 200000000);
  const chatId = -origin,
    telegramId = origin + 1,
    threadId = 7;
  const unlinkedId = telegramId + 12000000;
  const testChats = [chatId, telegramId, unlinkedId].map(BigInt);
  let message = origin + 1000,
    updateId = origin;
  let orgId: string, userId: string, accountId: string;
  let db: PrismaService, app: NestFastifyApplication;
  const sent = new Map<number, { chat: bigint; text: string; options: TelegramOptions }>();
  const bot = {
    send: jest.fn(async (chat: bigint, text: string, options: TelegramOptions = {}) => {
      sent.set(++message, { chat, text, options });
      return { message_id: message };
    }),
    edit: jest.fn(async (chat: bigint, id: number, text: string, options: TelegramOptions = {}) => {
      sent.set(id, { chat, text, options });
    }),
    download: jest.fn(async () => Buffer.from('OggS-test')),
    answerCallback: jest.fn(async () => undefined),
  };
  const transcribe = jest.fn();
  const interpret = jest.fn(async (_: unknown, text: string) => {
    const rows = [...text.matchAll(/(\d+) (gym|agua|comida|combustible)/g)].map((m) => ({
      target: 0,
      kind: 'EXPENSE',
      debtType: '',
      facts: [
        ['amount', m[1]],
        ['description', m[2]],
        ['category', m[2]],
        ['account', 'Caja'],
      ]
        .filter(([, v]) => text.includes(v))
        .map(([field, quote]) => ({ field, quote, ambiguous: false })),
    }));
    return { result: parseInterpretation({ intent: 'NEW', operations: rows }, text), input: 100, output: 100 };
  });
  async function start() {
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), PrismaModule, TelegramModule],
    })
      .overrideProvider(PrismaService)
      .useValue(db)
      .overrideProvider(TelegramClient)
      .useValue(bot)
      .overrideProvider(CompatibleProvider)
      .useValue({ transcribe, interpret })
      .compile();
    app = mod.createNestApplication<NestFastifyApplication>(new FastifyAdapter(), { logger: false });
    await app.init();
    await app.getHttpAdapter().getInstance().ready();
  }
  const base = {
    chat: { id: chatId, type: 'supergroup' as const, is_forum: true },
    message_thread_id: threadId,
    from: { id: telegramId },
    is_topic_message: true,
  };
  const audio = (reply?: number) => ({
    update_id: ++updateId,
    message: {
      ...base,
      message_id: ++message,
      voice: { file_id: 'voice', duration: 3 },
      ...(reply ? { reply_to_message: { message_id: reply } } : {}),
    },
  });
  async function post(payload: object) {
    const result = await app.inject({
      method: 'POST',
      url: '/telegram/webhook',
      headers: { 'x-telegram-bot-api-secret-token': 'webhook-test' },
      payload,
    });
    expect(result.statusCode).toBe(200);
  }
  async function flush() {
    const worker = app.get(TelegramInboxWorker);
    for (let i = 0; i < 5; i++) {
      await worker.tick();
      await worker.onModuleDestroy();
      const stuck = await db.telegramInbox.findMany({
        where: { chatId: { in: testChats }, state: { not: 'DONE' } },
      });
      if (!stuck.length) return;
      expect(stuck.some((r) => r.lastError)).toBe(false);
      await app.close();
      await start();
      return flushRemaining();
    }
  }
  async function flushRemaining() {
    const worker = app.get(TelegramInboxWorker);
    await worker.tick();
    await worker.onModuleDestroy();
    expect(
      await db.telegramInbox.count({
        where: { chatId: { in: testChats }, state: { not: 'DONE' } },
      }),
    ).toBe(0);
  }
  const click = async (id: number, label: string, replay?: string) => {
    const data =
      replay ??
      sent
        .get(id)
        ?.options.buttons?.flat()
        .find((btn) => btn.text.includes(label))?.callback_data;
    if (!data) throw new Error('Botón ausente ' + label + ' en ' + JSON.stringify(sent.get(id)));
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    await app.get(AssistantService).handleUpdate({
      update_id: ++updateId,
      callback_query: {
        id: String(updateId),
        data,
        from: { id: telegramId },
        message: { ...base, message_id: id },
      },
    });
    return data;
  };
  beforeAll(async () => {
    if (
      !url ||
      !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) ||
      !new URL(url).pathname.endsWith('_test')
    )
      throw new Error('BD local de prueba requerida');
    process.env = {
      ...initial,
      RATES_SYNC: 'off',
      TELEGRAM_WEBHOOK_SECRET: 'webhook-test',
      TELEGRAM_DATA_KEY: randomUUID(),
      TELEGRAM_BOT_TOKEN: '123456:qa',
      TELEGRAM_BOT_USERNAME: 'EcoTestBot',
      ASSISTANT_ENABLED: 'true',
      ASSISTANT_MODELS: JSON.stringify([
        { id: 'voice', model: 'a', stage: 'speech', url: 'http://localhost/a', secondMicros: 0 },
        { id: 'text', model: 'b', stage: 'interpret', url: 'http://localhost/b', inputMicros: 0, outputMicros: 0 },
      ]),
    };
    db = new PrismaService({ datasourceUrl: url });
    await db.$connect();
    await start();
    const user = await db.user.create({
      data: { name: 'Prueba', email: randomUUID() + '@example.invalid', telegramId },
    });
    userId = user.id;
    orgId = (
      await db.organization.create({
        data: {
          name: 'Prueba',
          slug: randomUUID(),
          telegramChatId: chatId,
          members: { create: { userId, role: 'OWNER', autoApprove: true } },
          assistantRoutes: {
            create: [
              { chatId, threadId, dedicated: true },
              { chatId, threadId: threadId + 1 },
            ],
          },
          assistantSettings: {
            create: {
              ...defaults,
              enabled: true,
              providers: { ...defaults.providers, speech: 'voice', interpret: 'text' },
            },
          },
          categories: { create: ['gym', 'agua', 'comida', 'combustible'].map((name) => ({ name })) },
        },
      })
    ).id;
    accountId = (await db.account.create({ data: { orgId, name: 'Caja', type: 'CASH', currency: 'MN' } })).id;
    const settings = await db.assistantSettings.findUniqueOrThrow({ where: { orgId } });
    const consentScope = await app.get(Configuration).consentScope(orgId, settings);
    await db.assistantPreference.create({ data: { orgId, userId, consentAt: new Date(), consentScope } });
  });
  afterAll(async () => {
    if (orgId) {
      await db.telegramInbox.deleteMany({ where: { chatId: { in: testChats } } });
      await db.telegramOutbox.deleteMany({ where: { orgId } });
      await db.organization.delete({ where: { id: orgId } });
    }
    if (userId) await db.user.delete({ where: { id: userId } });
    await app?.close();
    await db?.$disconnect();
    process.env = initial;
  });
  it('dos audios, webhook repetido, reinicio, corrección, lote, doble clic y revisión desde otro canal', async () => {
    transcribe
      .mockResolvedValueOnce('3000 gym y 700 agua Caja')
      .mockResolvedValueOnce('5000 combustible y 2500 comida Caja');
    const first = audio(),
      second = audio();
    await Promise.all([post(first), post(first), post(second)]);
    expect(transcribe).not.toHaveBeenCalled();
    await flush();
    expect(transcribe).toHaveBeenCalledTimes(2);
    const batches = await db.assistantBatch.findMany({
      where: { orgId },
      include: { drafts: true },
      orderBy: { createdAt: 'asc' },
    });
    expect(batches.map((b) => b.drafts.length)).toEqual([2, 2]);
    const id = batches[0].messageId!;
    expect(sent.get(id)?.text).toContain('3700.00');
    expect(sent.get(batches[1].messageId!)?.text).toContain('7500.00');
    await click(id, 'Editar 1');
    await click(id, 'Importe');
    transcribe.mockResolvedValueOnce('3100');
    const correction = audio(id);
    const previousCalls = transcribe.mock.calls.length;
    bot.edit.mockRejectedValueOnce(new TelegramError(503));
    await expect(app.get(AssistantService).handleUpdate(correction)).rejects.toThrow(TelegramError);
    await app.get(AssistantService).handleUpdate(correction);
    expect(transcribe).toHaveBeenCalledTimes(previousCalls + 1);
    expect(sent.get(id)?.text).toContain('Compara los importes');
    expect(sent.get(id)?.text).toContain('3100.00');
    await click(id, 'Aplicar corrección');
    await click(id, 'Enviar selección');
    expect(sent.get(id)?.text).toContain('Compara los importes');
    expect(await db.transaction.count({ where: { orgId } })).toBe(0);
    const submit = await click(id, 'Confirmar envío');
    await click(id, '', submit);
    const entries = await db.transaction.findMany({ where: { orgId }, orderBy: { amount: 'asc' } });
    expect(entries.map((e) => e.amount)).toEqual([70000, 310000]);
    expect(entries.every((e) => e.status === 'PENDING' && e.aiAssisted)).toBe(true);
    await app
      .get(ApprovalsService)
      .approve(orgId, { userId, role: 'OWNER' }, entries[0].id, undefined, entries[0].version);
    await app.get(Delivery).dispatch(orgId);
    expect(sent.get(id)?.text).toContain('Aprobada');
    expect(sent.get(id)?.text).toContain('Pendiente');
    const next = batches[1].messageId!;
    await click(next, '✓ 1');
    await click(next, 'Separar selección');
    await click(next, 'Agrupar');
    await click(next, 'op.');
    expect(await db.assistantDraft.count({ where: { batchId: batches[1].id, state: 'DRAFT' } })).toBe(2);
  });
  it('importa CSV solo cuando se indica, conserva traza y mantiene los borradores fuera del libro', async () => {
    const service = app.get(AssistantService);
    const data = Buffer.from('tipo;importe;concepto;cuenta;moneda;categoria\ngasto;11,25;agua;Caja;MN;agua');
    const input = {
      ...base,
      message_id: ++message,
      document: { file_id: 'doc', file_size: data.length, file_name: 'qa.csv' },
    };
    const before = bot.download.mock.calls.length;
    await service.handleUpdate({ update_id: ++updateId, message: input });
    expect(bot.download).toHaveBeenCalledTimes(before);
    bot.download.mockResolvedValueOnce(data);
    await service.handleUpdate({ update_id: ++updateId, message: { ...input, caption: '/importar' } });
    const file = await db.assistantInput.findUniqueOrThrow({
      where: { chatId_messageId: { chatId, messageId: input.message_id } },
      include: { drafts: true },
    });
    expect(file.documentRef).toMatch(/^csv:/);
    expect(file.drafts).toHaveLength(1);
    expect(file.drafts[0].entryId).toBeNull();
    expect(data.every((n) => n === 0)).toBe(true);
    expect(await db.transaction.count({ where: { orgId, amount: 1125 } })).toBe(0);
  });
  it('las respuestas a mensajes antiguos y las conversaciones ajenas no llegan al canal de gastos', async () => {
    const service = app.get(AssistantService);
    const calls = interpret.mock.calls.length;
    await expect(
      service.handleUpdate({
        update_id: ++updateId,
        message: { ...base, message_id: ++message, reply_to_message: { message_id: 1 }, text: '700 agua' },
      }),
    ).resolves.toBe(true);
    await service.handleUpdate({
      update_id: ++updateId,
      message: {
        ...base,
        message_thread_id: threadId + 1,
        message_id: ++message,
        text: '¿Vienes? El informe es confidencial',
      },
    });
    expect(interpret).toHaveBeenCalledTimes(calls);
  });
  it('conserva la invocación de /ia, reconoce órdenes y separa líneas sin capturar un gasto clásico', async () => {
    const before = await db.transaction.count({ where: { orgId } });
    for (const [text, count] of [
      ['/ia 650 gym Caja', 1],
      ['Registra 200 comida Caja', 1],
      ['3000 gym\n700 agua Caja', 2],
    ] as const) {
      const messageId = ++message;
      await post({ update_id: ++updateId, message: { ...base, message_id: messageId, text } });
      await flush();
      const input = await db.assistantInput.findUniqueOrThrow({
        where: { chatId_messageId: { chatId: BigInt(chatId), messageId } },
        include: { drafts: true },
      });
      expect(input.drafts).toHaveLength(count);
      expect(input.drafts.every((d) => d.entryId === null)).toBe(true);
      expect(interpret.mock.calls.at(-1)?.[1]).toBe(text.replace('/ia ', ''));
    }
    expect(await db.transaction.count({ where: { orgId } })).toBe(before);
    await expect(
      app.get(AssistantService).handleUpdate({
        update_id: ++updateId,
        message: { ...base, message_thread_id: threadId + 1, message_id: ++message, text: '700 agua' },
      }),
    ).resolves.toBe(false);
  });
  it('un audio anclado a la creación del tema es un lote independiente', async () => {
    transcribe.mockResolvedValueOnce('Registra 200 comida Caja. ¿Cuánto gasté en agua este mes?');
    const update = audio(threadId);
    await post(update);
    await flush();
    const input = await db.assistantInput.findUniqueOrThrow({
      where: { chatId_messageId: { chatId: BigInt(chatId), messageId: update.message.message_id } },
      include: { drafts: true },
    });
    expect(input.replyTo).toBeNull();
    expect(input.drafts).toHaveLength(1);
    expect(interpret.mock.calls.at(-1)?.[1]).toBe('Registra 200 comida Caja');
    expect([...sent.values()].filter((m) => m.chat === BigInt(telegramId)).at(-1)?.text).toMatch(/700[.,]00/);
  });
  it('descarta audios recibidos antes del consentimiento actual, sin iniciar la descarga', async () => {
    const previous = bot.download.mock.calls.length;
    const update = audio();
    await post(update);
    await db.telegramInbox.update({
      where: { updateId: BigInt(update.update_id) },
      data: { createdAt: new Date(0) },
    });
    await flush();
    expect(bot.download).toHaveBeenCalledTimes(previous);
    expect(await db.assistantInput.count({ where: { orgId, messageId: update.message.message_id } })).toBe(0);
  });
  it('una corrección ambigua permite elegir la operación, volver y revisar sin sustituir otra', async () => {
    const service = app.get(AssistantService);
    const first = audio();
    transcribe.mockResolvedValueOnce('1200 gym y 900 agua Caja');
    await service.handleUpdate(first);
    const batch = await db.assistantBatch.findFirstOrThrow({
      where: { orgId, drafts: { some: { input: { messageId: first.message.message_id } } } },
    });
    transcribe.mockResolvedValueOnce('eran 950');
    interpret.mockResolvedValueOnce({
      result: parseInterpretation(
        {
          intent: 'CHANGE',
          operations: [
            { kind: '', debtType: '', target: 0, facts: [{ field: 'amount', quote: '950', ambiguous: false }] },
          ],
        },
        'eran 950',
      ),
      input: 20,
      output: 20,
    });
    await service.handleUpdate(audio(batch.messageId!));
    const routeId = message;
    expect(sent.get(routeId)?.text).toContain('corrección');
    await click(routeId, 'Cancelar');
    await click(routeId, 'Volver a los lotes');
    await click(routeId, batch.id.slice(-5).toUpperCase());
    expect(sent.get(routeId)?.text).toContain('Qué operación');
    const choice = await click(routeId, '2. agua');
    expect(sent.get(batch.messageId!)?.text).toContain('950.00');
    await click(routeId, '', choice);
    await click(batch.messageId!, 'Aplicar corrección');
    expect(sent.get(batch.messageId!)?.text).toContain('2150.00');
    expect(await db.assistantDraft.count({ where: { batchId: batch.id, entryId: null } })).toBe(2);
  });
  it('en un tema compartido exige mención, comando propio o respuesta verificada antes de usar el modelo', async () => {
    const service = app.get(AssistantService);
    const shared = { ...base, message_thread_id: threadId + 1 };
    const update = (text: string, botId?: number) => ({
      update_id: ++updateId,
      message: {
        ...shared,
        message_id: ++message,
        text,
        ...(botId && {
          reply_to_message: { message_id: 8012, from: { id: botId, is_bot: true } },
        }),
      },
    });
    const calls = interpret.mock.calls.length;
    const downloads = bot.download.mock.calls.length;
    const ambient = audio();
    ambient.message.message_thread_id = threadId + 1;
    for (const input of [
      ambient,
      update('Registra 800 gym Caja'),
      update('/ia@OtroBot 900 agua Caja'),
      update('700 agua Caja', 123455),
      update('3000 gym y 400 agua'),
    ]) {
      await post(input);
      await flush();
      expect(await db.assistantInput.count({ where: { orgId, messageId: input.message.message_id } })).toBe(0);
    }
    expect(interpret).toHaveBeenCalledTimes(calls);
    expect(bot.download).toHaveBeenCalledTimes(downloads);
    for (const input of [
      update('@EcoTestBot 930 gym Caja'),
      update('/ia@EcoTestBot 930 gym Caja'),
      update('930 gym Caja', 123456),
    ]) {
      await service.handleUpdate(input);
      expect(interpret.mock.calls.at(-1)?.[1]).toBe('930 gym Caja');
    }
    expect(interpret).toHaveBeenCalledTimes(calls + 3);
    await service.handleUpdate({
      update_id: ++updateId,
      message: { ...base, message_id: ++message, text: '750 agua Caja' },
    });
    expect(interpret.mock.calls.at(-1)?.[1]).toBe('750 agua Caja');
    const excluded = await service.handleUpdate({
      update_id: ++updateId,
      message: { ...base, from: { id: telegramId + 9000 }, message_id: ++message, text: '750 agua Caja' },
    });
    expect(excluded).toBe(true);
    expect(interpret).toHaveBeenCalledTimes(calls + 4);
  });
  it('distingue vínculo, chat directo y consentimiento antes de pedir datos en privado', async () => {
    const send = async (text: string, sender = telegramId) => {
      const before = bot.send.mock.calls.length;
      await post({
        update_id: ++updateId,
        message: { chat: { id: sender, type: 'private' }, from: { id: sender }, message_id: ++message, text },
      });
      await flush();
      expect(bot.send).toHaveBeenCalledTimes(before + 1);
      const last = bot.send.mock.calls.at(-1)!;
      expect(last[0]).toBe(BigInt(sender));
      return last[1];
    };
    const access = app.get(DirectController);
    const { consentVersion } = await app.get(SettingsController).settings(orgId, userId);
    const before = interpret.mock.calls.length;
    const downloads = bot.download.mock.calls.length;
    const link = { where: { id: userId }, select: { telegramId: true } };
    expect(await send('/start', unlinkedId)).toContain('Vincula tu Telegram');
    for (const text of ['/start', '/balance', '700 agua']) {
      const notice = await send(text);
      expect(notice).toContain('ya está vinculado');
      expect(notice).toContain('Activar chat directo');
    }
    expect(await db.assistantRoute.count({ where: { privateUserId: userId } })).toBe(0);
    await access.change(orgId, userId, { enabled: true, consentVersion });
    try {
      expect(await send('/start')).toContain('chat directo está activo');
      await db.assistantPreference.updateMany({ where: { orgId, userId }, data: { consentScope: 'anterior' } });
      expect(await send('/start')).toContain('guarda tu consentimiento');
      expect(await send('700 agua')).toContain('guarda tu consentimiento');
      await db.assistantSettings.update({ where: { orgId }, data: { enabled: false } });
      expect(await send('/start')).toContain('Revisa si el asistente está habilitado');
    } finally {
      await db.assistantSettings.update({ where: { orgId }, data: { enabled: true } });
      await db.assistantPreference.updateMany({ where: { orgId, userId }, data: { consentScope: consentVersion } });
      await access.change(orgId, userId, { enabled: false, consentVersion });
    }
    expect(await db.user.findUniqueOrThrow(link)).toEqual({ telegramId: BigInt(telegramId) });
    expect(interpret).toHaveBeenCalledTimes(before);
    expect(bot.download).toHaveBeenCalledTimes(downloads);
  });
  it('el chat directo es personal y opcional. Consulta, audio y botones quedan en privado hasta crear PENDING', async () => {
    const chat = { id: telegramId, type: 'private' as const };
    const privateText = (text: string) => ({
      update_id: ++updateId,
      message: {
        chat,
        from: base.from,
        message_id: ++message,
        text,
      },
    });
    const settings = await db.assistantSettings.findUniqueOrThrow({ where: { orgId } });
    const consentVersion = await app.get(Configuration).consentScope(orgId, settings);
    const enable = { enabled: true, consentVersion };
    const prior = interpret.mock.calls.length;
    const direct = () => app.get(DirectController);
    const start = sent.size;
    const old = privateText('300 comida Caja');
    await post(privateText('450 gym Caja'));
    await flush();
    expect(interpret).toHaveBeenCalledTimes(prior);
    await expect(direct().change(orgId, userId, { ...enable, userId: 'otro' })).rejects.toThrow();
    await expect(direct().change(orgId, userId, { ...enable, consentVersion: 'caducado' })).rejects.toThrow();
    await expect(direct().change(orgId, userId, enable)).resolves.toEqual({ enabled: true });
    await direct().change(orgId, userId, enable);
    const client = await app.get(SettingsController).settings(orgId, userId);
    expect(client.personal.direct).toBe(true);
    expect(client.routes).toHaveLength(2);
    expect(client.routes.every((r) => BigInt(r.chatId) < 0n)).toBe(true);
    const actor = { chatId: BigInt(telegramId), telegramId: BigInt(telegramId), threadId: 0 };
    expect(await app.get(Configuration).access({ ...actor, telegramId: actor.telegramId + 1n })).toBeNull();
    expect(await app.get(Configuration).access({ ...actor, threadId: 2 })).toBeNull();
    await app.get(AssistantService).handleUpdate(old, new Date(0));
    const downloads = bot.download.mock.calls.length;
    await post({
      update_id: ++updateId,
      message: {
        chat,
        from: base.from,
        message_id: ++message,
        date: Math.floor(Date.now() / 1000) - 86400,
        voice: { file_id: 'anterior-a-la-activacion', duration: 2 },
      },
    });
    await flush();
    expect(bot.download).toHaveBeenCalledTimes(downloads);
    expect(interpret).toHaveBeenCalledTimes(prior);
    const before = bot.send.mock.calls.length;
    await post(privateText('¿Cuánto gasté en agua este mes?'));
    await flush();
    expect(bot.send).toHaveBeenCalledTimes(before + 1);
    expect(bot.send.mock.calls.at(-1)?.[1]).toMatch(/700[.,]00/);
    const reportId = message;
    const followUp = privateText('¿Y el mes pasado?');
    await post({ ...followUp, message: { ...followUp.message, reply_to_message: { message_id: reportId } } });
    await flush();
    expect(sent.get(message)?.text).toContain('Eco · Prueba');
    const unrelated = privateText('900 gym Caja');
    await post({ ...unrelated, message: { ...unrelated.message, reply_to_message: { message_id: reportId } } });
    await flush();
    expect(sent.get(message)?.text).toContain('No puedo asociar');
    expect(interpret).toHaveBeenCalledTimes(prior);
    await post(privateText('560 gym Caja'));
    await flush();
    expect(interpret.mock.calls.at(-1)?.[1]).toBe('560 gym Caja');
    transcribe.mockResolvedValueOnce('820 comida Caja');
    const voice = {
      update_id: ++updateId,
      message: {
        chat,
        from: base.from,
        message_id: ++message,
        voice: { file_id: 'nota', duration: 4 },
      },
    };
    await post(voice);
    await post(voice);
    await flush();
    const form = await db.assistantDraft.findFirstOrThrow({
      where: { input: { chatId: BigInt(telegramId), messageId: voice.message.message_id } },
      include: { batch: true },
    });
    const id = form.batch.messageId!;
    const press = async (title: string) => {
      const data = sent
        .get(id)
        ?.options.buttons?.flat()
        .find((b) => b.text.includes(title))?.callback_data;
      expect(data).toBeDefined();
      await post({
        update_id: ++updateId,
        callback_query: {
          id: String(updateId),
          data,
          from: base.from,
          message: { chat, message_id: id },
        },
      });
      await flush();
    };
    await press('Enviar selección');
    expect(await db.transaction.count({ where: { orgId, aiOperationId: form.id } })).toBe(0);
    await press('Confirmar envío');
    const entry = await db.transaction.findUniqueOrThrow({ where: { aiOperationId: form.id } });
    expect(entry).toMatchObject({ status: 'PENDING', aiAssisted: true, amount: 82000 });
    await app.get(Delivery).dispatch(orgId);
    expect([...sent.values()].slice(start).every((m) => m.chat === BigInt(telegramId))).toBe(true);
    await direct().change(orgId, userId, { enabled: false, consentVersion });
    expect(await app.get(Configuration).access(actor)).toBeNull();
    const calls = interpret.mock.calls.length;
    await post(privateText('700 agua'));
    await flush();
    expect(interpret).toHaveBeenCalledTimes(calls);
    expect(await db.transaction.findUnique({ where: { id: entry.id } })).toMatchObject({ status: 'PENDING' });
  });
  it('permite chat sin ningún grupo y evita cambiar de organización sin desactivarlo primero', async () => {
    const settings = app.get(SettingsController);
    const direct = app.get(DirectController);
    const other = await db.organization.create({
      data: {
        name: 'Solo privado',
        slug: randomUUID(),
        members: { create: { userId, role: 'OWNER' } },
        assistantSettings: {
          create: {
            ...defaults,
            enabled: true,
            providers: { ...defaults.providers, speech: 'voice', interpret: 'text' },
          },
        },
      },
    });
    try {
      const { routes, consentVersion } = await settings.settings(other.id, userId);
      expect(routes).toHaveLength(0);
      await settings.preferences(other.id, userId, { consent: true, compact: false, aliases: {}, consentVersion });
      await direct.change(other.id, userId, { enabled: true, consentVersion });
      const original = await settings.settings(orgId, userId);
      expect(original.personal.direct).toBe(false);
      const first = { enabled: true, consentVersion: original.consentVersion };
      await expect(direct.change(orgId, userId, first)).rejects.toThrow('Desactiva primero');
      const before = bot.send.mock.calls.length;
      await post({
        update_id: ++updateId,
        message: {
          chat: { id: telegramId, type: 'private' },
          from: base.from,
          message_id: ++message,
          text: '/balance',
        },
      });
      await flush();
      expect(bot.send).toHaveBeenCalledTimes(before + 1);
      expect(bot.send.mock.calls.at(-1)?.[1]).toContain('Eco · Solo privado');
      await direct.change(other.id, userId, { enabled: false, consentVersion });
      await direct.change(orgId, userId, first);
      expect((await settings.settings(orgId, userId)).personal.direct).toBe(true);
      await direct.change(orgId, userId, { ...first, enabled: false });
    } finally {
      await db.organization.delete({ where: { id: other.id } });
    }
  });
  it('audio mixto separa una consulta privada y un borrador. Revalida al revocar', async () => {
    transcribe.mockResolvedValueOnce('Registra 3000 gym Caja y dime cuánto gasté en agua este mes');
    const update = audio();
    await app.get(AssistantService).handleUpdate(update);
    const privates = [...sent.values()].filter((m) => m.chat === BigInt(telegramId));
    expect(privates.at(-1)?.text).toMatch(/700[.,]00/);
    expect(interpret.mock.calls.at(-1)?.[1]).toBe('Registra 3000 gym Caja');
    const form = await db.assistantDraft.findFirstOrThrow({
      where: { input: { chatId: BigInt(chatId), messageId: update.message.message_id } },
      include: { batch: true },
    });
    expect(form.entryId).toBeNull();
    const before = await db.transaction.count({ where: { orgId, accountId } });
    await db.assistantPreference.updateMany({ where: { orgId }, data: { consentAt: null } });
    await click(form.batch.messageId!, 'Enviar selección');
    expect(await db.transaction.count({ where: { orgId, accountId } })).toBe(before);
    expect(bot.answerCallback).toHaveBeenLastCalledWith(expect.any(String), expect.stringMatching(/consentimiento/));
  });
});
