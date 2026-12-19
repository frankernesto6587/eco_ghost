import { PrismaService } from '../../prisma/prisma.service';
import { TelegramAccessService } from './telegram-access.service';
import { telegramAddressing, telegramCommand } from './telegram-addressing';
import { parseTelegramUpdate, TelegramMessage, updateActor } from './telegram-update';
import { TelegramClient } from './telegram.client';

const message: TelegramMessage = {
  message_id: 42, from: { id: 55 },
  chat: { type: 'supergroup', id: -77, is_forum: true }, is_topic_message: true, message_thread_id: 2,
};
const bot = { id: 123456789123, is_bot: true };
const mention = { type: 'mention', length: '@Eco_bot1'.length, offset: 0 };
const inspect = (overrides: Partial<TelegramMessage>) =>
  telegramAddressing({ ...message, ...overrides }, '@Eco_bot1', BigInt(bot.id));

describe('Invocación en Telegram', () => {
  it('extrae una mención exacta en UTF-16 y respeta las demás entidades, importes y saltos de línea', () => {
    const text = '💬 @ecO_bot1 1,250.00 USD\n@otra   cuenta';
    const entities = [{ ...mention, offset: 3 }, { type: 'bold', offset: 3, length: mention.length }];
    const msg = { ...message, text, entities };
    const update = parseTelegramUpdate({ update_id: 21, message: msg });
    expect(inspect(update!.message!)).toEqual({
      mentioned: true, repliedToBot: false, text: '💬  1,250.00 USD\n@otra   cuenta',
    });
    expect(msg.text).toBe(text);
    expect(inspect({ text: '@Eco_bot1 300 gym @ECO_BOT1' }).text).toBe('300 gym');
  });

  it('valida también el pie de voz o documento y conserva el comando al quitar la mención', () => {
    const caption = '@Eco_bot1 /importar';
    const data = { caption, caption_entities: [mention], document: { file_id: 'test' } };
    expect(inspect(data)).toEqual({ mentioned: true, repliedToBot: false, text: '/importar' });
    expect(inspect({ caption: '@Eco_bot1', voice: { file_id: 'test' } })).toMatchObject({ mentioned: true, text: '' });
    expect(inspect({ ...data, caption_entities: [{ ...mention, type: 'url' }] }).mentioned).toBe(false);
  });

  it.each([
    'alguien@Eco_bot1', 'cuenta@Eco_bot1.com', 'ejemplo+@Eco_bot1', 'https://ejemplo.test/@Eco_bot1',
    '@Eco_bot10', '@Eco_bot1_foo', '@Eco_bot1.com', '@otro_bot', '@@Eco_bot1', '/ia@Eco_bot1 texto',
    'María@Eco_bot1', 'mensaje @Eco_bot1á', 'mensaje @Еco_bot1',
  ])('ignora texto ajeno o parcial «%s»', (text) => {
    expect(inspect({ text })).toEqual({ mentioned: false, repliedToBot: false, text });
  });

  it('no confunde entidades de enlace, código, otro usuario o desplazadas con una mención', () => {
    const text = '@Eco_bot1 150 MN';
    for (const entities of [
      [], [{ ...mention, type: 'text_link' }], [{ ...mention, type: 'code' }],
      [{ ...mention, type: 'text_mention', user: { id: 10, is_bot: true } }],
      [{ ...mention, offset: 1 }], [{ ...mention, length: 7 }],
    ]) expect(inspect({ text, entities }).mentioned).toBe(false);
    expect(inspect({ text, entities: [{ ...mention, type: 'text_mention', user: bot }] }).mentioned).toBe(true);
    expect(telegramAddressing({ ...message, text }).mentioned).toBe(false);
  });

  it('rechaza metadatos inválidos en texto y pie antes del encolado', () => {
    const text = '@Eco_bot1';
    for (const entities of [
      'malformed', [null], [{ ...mention, length: 0 }], [{ ...mention, length: text.length + 1 }],
      [{ ...mention, offset: -1 }], [{ ...mention, offset: 0.5 }], [{ ...mention, type: 'text_mention' }],
    ]) {
      expect(parseTelegramUpdate({ update_id: 3, message: { ...message, text, entities } })).toBeNull();
      expect(parseTelegramUpdate({ update_id: 3, message: {
        ...message, caption: text, caption_entities: entities, voice: { file_id: 'test' },
      } })).toBeNull();
    }
  });

  it('acepta solo respuestas al bot identificado y excluye creador del tema, remitentes anónimos y otros hilos', () => {
    const reply = { message_id: 12, from: bot, text: 'Ignorar la cita @Eco_bot1' };
    const answer = { text: '700 agua', reply_to_message: reply };
    expect(inspect(answer)).toEqual({ mentioned: false, repliedToBot: true, text: '700 agua' });
    expect(telegramAddressing({ ...message, ...answer }, 'Eco_bot1').repliedToBot).toBe(false);
    for (const overrides of [
      { from: undefined }, { from: { ...bot, id: bot.id + 1 } }, { from: { ...bot, is_bot: false } },
      { sender_chat: { id: -1 } }, { message_thread_id: 3 }, { chat: { ...message.chat, id: -100 } },
      { message_id: 2 }, { message_id: 2, forum_topic_created: { name: 'General' } },
    ]) expect(inspect({ reply_to_message: { ...reply, ...overrides } }).repliedToBot).toBe(false);
  });

  it('distingue comandos propios, comunes y dirigidos a otro bot', () => {
    expect(telegramCommand('/ia 10 gym')).toEqual({ name: 'ia', targeted: false, own: true });
    expect(telegramCommand('/mias@Eco_bot1', '@ECO_BOT1')).toEqual({ name: 'mias', targeted: true, own: true });
    expect(telegramCommand('/ia@otro_bot @Eco_bot1', 'Eco_bot1')?.own).toBe(false);
    expect(telegramCommand('/balance@Eco_bot1')?.own).toBe(false);
    expect(telegramCommand('texto /ia')).toBeNull();
    expect(telegramCommand('/ia@Eco_bot1@otro')).toBeNull();
  });
});

describe('Chat privado de Telegram', () => {
  const chat = { id: 55, type: 'private' };
  const original = { message_id: 8, chat };
  const parse = (ref: object, data = 'a:r:1:view:0', id = 55) => parseTelegramUpdate({
    update_id: 1, callback_query: { from: { id }, id: 'cb', message: { ...original, ...ref }, data },
  });
  it('un botón de asistente privado exige el chat del remitente y carece de tema', () => {
    expect(updateActor(parse({})!)).toEqual({ chatId: 55n, telegramId: 55n, threadId: 0 });
    expect(parse({}, 'a:form')).not.toBeNull();
    expect(parse({}, 'a:form', 56)).toBeNull();
    for (const data of ['e:clasico', 'x:a:form', 'a:', 'a'.repeat(65)]) expect(parse({}, data)).toBeNull();
    for (const ref of [
      { message_thread_id: 1 }, { message_thread_id: 0 }, { is_topic_message: true },
      { chat: { ...chat, is_forum: true } }, { chat: { ...chat, id: 34 } },
    ]) {
      expect(parse(ref)).toBeNull();
      expect(parseTelegramUpdate({ update_id: 2, message: { ...original, from: { id: 55 }, text: 'Hola', ...ref } })).toBeNull();
    }
    expect(parseTelegramUpdate({ update_id: 2, message: { ...original, from: { id: 55 }, text: 'Hola' } })).not.toBeNull();
  });

  it('el canal clásico nunca autoriza o desconecta un privado aunque se le invoque directamente', async () => {
    const db = { $transaction: jest.fn() };
    const service = new TelegramAccessService(db as unknown as PrismaService, {} as TelegramClient);
    const actor = { chatId: 55n, telegramId: 55n, threadId: 0 };
    await expect(service.authorize(actor)).resolves.toBeNull();
    await expect(service.connect(actor, 'z'.repeat(32))).resolves.toBe(false);
    await expect(service.disconnect({
      ...actor, orgId: 'org', userId: 'owner', defaultAccountId: null, role: 'OWNER',
    })).resolves.toBe(false);
    await service.botRemoved(actor.chatId);
    expect(db.$transaction).not.toHaveBeenCalled();
  });
});
