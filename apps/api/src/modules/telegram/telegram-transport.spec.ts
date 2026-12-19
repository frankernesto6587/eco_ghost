import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { newTelegramToken, seal, sealInbox, tokenDigest, unseal } from './telegram-crypto';
import { TelegramInboxService } from './telegram-inbox.service';
import { parseTelegramUpdate, telegramReplyId, updateActor } from './telegram-update';
import { TelegramClient } from './telegram.client';

const original = process.env;
beforeEach(() => {
  process.env = { ...original, TELEGRAM_WEBHOOK_SECRET: 'qa-secret', TELEGRAM_DATA_KEY: 'ecoghost'.repeat(4) };
});
afterEach(() => { process.env = original; jest.restoreAllMocks(); });

const message = { message_id: 3, chat: { id: -10, type: 'supergroup' }, from: { id: 20 }, text: '3000 gym' };
const update = { update_id: 12, message };

describe('Webhook duradero', () => {
  it('se limita a encolar el sobre cifrado con identidad e idempotencia', async () => {
    const createMany = jest.fn();
    const inbox = new TelegramInboxService({ telegramInbox: { createMany } } as unknown as PrismaService);
    await inbox.enqueue(update);
    expect(createMany).toHaveBeenCalledWith({
      data: [{ chatId: -10n, threadId: 0, telegramId: 20n, updateId: 12n, payload: expect.any(String) }],
      skipDuplicates: true,
    });
    const payload: string = createMany.mock.calls[0][0].data[0].payload;
    expect(payload).not.toContain(message.text);
    expect(unseal(payload)).toEqual(update);
  });

  it('no confunde una respuesta normal con un tema y valida la autoría de callbacks', () => {
    const reply = { ...message, reply_to_message: { message_id: 2 }, message_thread_id: 2 };
    const normal = parseTelegramUpdate({ ...update, message: reply });
    expect(updateActor(normal!).threadId).toBe(0);
    expect(reply.message_thread_id).toBe(2);
    const query = { message: { ...message, is_topic_message: true, message_thread_id: 7 }, id: 'q', data: 'a:edit' };
    expect(parseTelegramUpdate({ update_id: 3, callback_query: query })).toBeNull();
    const callback = parseTelegramUpdate({ update_id: 3, callback_query: { ...query, from: { id: 32 } } });
    expect(updateActor(callback!)).toEqual({ telegramId: 32n, threadId: 7, chatId: -10n });
  });

  it('distingue la raíz de un tema de una respuesta real al formulario, sin mutar el audio', () => {
    const forum = {
      chat: { id: -100, type: 'supergroup' as const, is_forum: true }, from: { id: 1 },
      is_topic_message: true, message_id: 20, message_thread_id: 6, voice: { file_id: 'voice' },
      reply_to_message: { message_id: 6, forum_topic_created: { name: 'Gastos' } },
    };
    const root = parseTelegramUpdate({ update_id: 5, message: forum });
    expect(root?.message?.reply_to_message).toBeUndefined();
    expect(telegramReplyId(forum)).toBeUndefined();
    expect(forum.reply_to_message.message_id).toBe(6);
    expect(updateActor(root!)).toEqual({ chatId: -100n, telegramId: 1n, threadId: 6 });
    expect(parseTelegramUpdate({ update_id: 6, message: {
      ...forum, reply_to_message: { message_id: 6 },
    } })?.message?.reply_to_message).toBeUndefined();
    const answer = parseTelegramUpdate({ update_id: 7, message: {
      ...forum, reply_to_message: { message_id: 12, message_thread_id: 6, from: { id: 2, is_bot: true } },
    } });
    expect(telegramReplyId(answer?.message)).toBe(12);
    for (const overrides of [
      { message_thread_id: undefined }, { reply_to_message: { message_id: 13, message_thread_id: 7 } },
      { reply_to_message: { message_id: 13, chat: { id: -500 } } }, { text: '/clasico 100 agua' },
    ]) expect(parseTelegramUpdate({ update_id: 8, message: { ...forum, ...overrides } })).toBeNull();
  });

  it('se descartan remitentes anónimos, bots, adjuntos inválidos e identificadores no seguros', () => {
    for (const overrides of [
      { from: undefined }, { sender_chat: { id: 99 } }, { from: { id: 45, is_bot: true } },
      { message_id: -2 }, { voice: { file_id: 2 } }, { from: { id: Number.MAX_SAFE_INTEGER + 1 } },
    ]) expect(parseTelegramUpdate({ ...update, message: { ...message, ...overrides } })).toBeNull();
  });

  it('encola fotos y documentos de Telegram y descarta archivos ambiguos', () => {
    const photo = [{ file_id: 'photo', file_size: 4200, width: 640, height: 480 }];
    const document = { file_id: 'receipt', file_name: 'recibo.pdf', file_size: 1200, mime_type: 'application/pdf' };
    const file = (input: unknown) => parseTelegramUpdate({ ...update, message: { ...message, text: undefined, ...(input as object) } });
    expect(file({ photo })).not.toBeNull();
    expect(file({ document })).not.toBeNull();
    expect(file({ document, photo })).toBeNull();
    expect(file({ document: { ...document, file_size: -1 } })).toBeNull();
    expect(file({ photo: [{ file_id: '' }] })).toBeNull();
  });

  it('la clave explícita protege transcripciones y detecta alteraciones', () => {
    const encoded = seal('texto');
    expect(unseal(encoded)).toBe('texto');
    expect(seal('texto')).not.toBe(encoded);
    expect(() => unseal(encoded + 'aa')).toThrow();
    delete process.env.TELEGRAM_DATA_KEY;
    expect(() => seal('texto')).toThrow();
    expect(() => unseal(encoded)).toThrow();
    expect(unseal(sealInbox('clásico'))).toBe('clásico');
  });

  it('usa códigos efímeros distintos de la huella que se almacena', () => {
    const { code, digest, expiresAt } = newTelegramToken();
    expect(code).toMatch(/^[\w-]{32}$/);
    expect(newTelegramToken().code).not.toEqual(code);
    expect(digest).toEqual(tokenDigest(code));
    expect(digest).not.toEqual(code);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('Cliente Telegram', () => {
  const client = new TelegramClient(new ConfigService({ TELEGRAM_BOT_TOKEN: 'private' }));

  it('envía al tema correcto, ignora vistas previas e impone los 64 bytes del callback', async () => {
    const fetch = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ ok: true, result: { message_id: 19 } }));
    await client.send(-10n, 'nombre *sin formato*', { threadId: 7, replyTo: 13 });
    expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toEqual({
      chat_id: '-10', text: 'nombre *sin formato*', message_thread_id: 7,
      link_preview_options: { is_disabled: true }, reply_parameters: { message_id: 13, allow_sending_without_reply: true },
    });
    expect(() => client.send(-10n, 'x', { buttons: [[{ text: 'x', callback_data: '€'.repeat(22) }]] })).toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('respeta errores de espera y no propaga credenciales de transporte', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({
      ok: false, error_code: 429, description: 'private', parameters: { retry_after: 11 },
    }, { status: 429 })).mockRejectedValueOnce(new Error('private'));
    await expect(client.send(1, 'x')).rejects.toMatchObject({ retryAfter: 11, retryable: true });
    await expect(client.send(1, 'x')).rejects.toThrow('Telegram request failed (503)');
  });

  it('limita el audio anunciado y los bytes reales del flujo sin descargar de otros hosts', async () => {
    const file = (file_path: string, file_size?: number) => Response.json({ ok: true, result: { file_path, file_size } });
    const fetch = jest.spyOn(global, 'fetch')
      .mockResolvedValueOnce(file('voice/track.oga', 20))
      .mockResolvedValueOnce(file('https://other.invalid/file.oga'))
      .mockResolvedValueOnce(file('voice/track.oga'))
      .mockResolvedValueOnce(new Response('123456'))
      .mockResolvedValueOnce(file('voice/track.oga'))
      .mockResolvedValueOnce(new Response('12345'));
    await expect(client.download('id', 5)).rejects.toMatchObject({ code: 413 });
    await expect(client.download('id', 5)).rejects.toMatchObject({ code: 400 });
    await expect(client.download('id', 5)).rejects.toMatchObject({ code: 413 });
    await expect(client.download('id', 5)).resolves.toEqual(Buffer.from('12345'));
    expect(fetch).toHaveBeenCalledTimes(6);
    for (const [url, init] of fetch.mock.calls) {
      expect(new URL(String(url)).hostname).toBe('api.telegram.org');
      expect(init?.redirect).toBe('error');
    }
  });
});
