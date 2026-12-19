import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type TelegramButton = { text: string; callback_data: string };
export interface TelegramOptions {
  threadId?: number | null;
  replyTo?: number;
  buttons?: TelegramButton[][];
  markdown?: boolean;
}

type Chat = bigint | number;
type TelegramResponse<T> = {
  ok: boolean;
  result: T;
  error_code?: number;
  description?: string;
  parameters?: { retry_after?: number };
};
export class TelegramError extends Error {
  constructor(readonly code: number, readonly retryAfter = 0) {
    super('Telegram request failed (' + code + ')');
  }
  get retryable() {
    return this.code === 429 || this.code >= 500;
  }
}

const MAX_FILE = 20 * 1024 * 1024;
const ORIGIN = 'https://api.telegram.org';

@Injectable()
export class TelegramClient {
  constructor(private readonly config: ConfigService) {}

  private token() {
    const token = this.config.get<string>('TELEGRAM_BOT_TOKEN');
    if (!token) throw new TelegramError(401);
    return token;
  }

  private async call<T>(method: string, payload: object): Promise<T> {
    try {
      const response = await fetch(`${ORIGIN}/bot${this.token()}/${method}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
      const body = (await response.json()) as TelegramResponse<T>;
      if (response.ok && body.ok === true) return body.result;
      // Una edición ya aplicada es un éxito al recuperar un trabajo tras una caída.
      if (method === 'editMessageText' && body.description?.includes('message is not modified')) {
        return body.result;
      }
      throw new TelegramError(body.error_code ?? response.status, body.parameters?.retry_after);
    } catch (err) {
      // Excepciones del cliente HTTP pueden contener el token en la URL.
      if (err instanceof TelegramError) throw err;
      throw new TelegramError(503);
    }
  }

  private message(chatId: Chat, text: string, options: TelegramOptions) {
    if (options.buttons?.flat().some((b) => !b.callback_data || Buffer.byteLength(b.callback_data) > 64)) {
      throw new TelegramError(400);
    }
    return {
      chat_id: String(chatId), text,
      parse_mode: options.markdown ? 'Markdown' : undefined,
      link_preview_options: { is_disabled: true },
      reply_markup: options.buttons ? { inline_keyboard: options.buttons } : undefined,
    };
  }

  send(chatId: Chat, text: string, options: TelegramOptions = {}) {
    return this.call<{ message_id: number }>('sendMessage', {
      ...this.message(chatId, text, options),
      message_thread_id: options.threadId || undefined,
      reply_parameters: options.replyTo ? { message_id: options.replyTo, allow_sending_without_reply: true } : undefined,
    });
  }

  async edit(chatId: Chat, messageId: number, text: string, options: TelegramOptions = {}) {
    await this.call('editMessageText', {
      ...this.message(chatId, text, { buttons: [], ...options }), message_id: messageId,
    });
  }

  async delete(chatId: Chat, messageId: number) {
    await this.call('deleteMessage', { chat_id: String(chatId), message_id: messageId });
  }

  async answerCallback(id: string, text?: string) {
    // El acuse efímero puede caducar mientras la actualización espera en la cola.
    await this.call('answerCallbackQuery', { callback_query_id: id, text: text?.slice(0, 200) })
      .catch(() => undefined);
  }

  async isAdmin(chatId: Chat, userId: Chat) {
    const member = await this.call<{ status: string }>('getChatMember', {
      chat_id: String(chatId), user_id: Number(userId),
    });
    return ['creator', 'administrator'].includes(member.status);
  }

  async download(fileId: string, maxBytes = MAX_FILE): Promise<Buffer> {
    if (!fileId || !Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new TelegramError(400);
    const limit = Math.min(maxBytes, MAX_FILE);
    const file = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if ((file.file_size ?? 0) > limit) throw new TelegramError(413);
    if (!file.file_path || !/^[\w-]+(?:\/[\w-]+)*\.[\w]+$/.test(file.file_path)) throw new TelegramError(400);
    try {
      const response = await fetch(`${ORIGIN}/file/bot${this.token()}/${file.file_path}`, {
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok || !response.body) throw new TelegramError(response.status);
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let size = 0;
      try {
        if (Number(response.headers.get('content-length')) > limit) throw new TelegramError(413);
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > limit) throw new TelegramError(413);
          chunks.push(Buffer.from(value));
        }
        if (!size) throw new TelegramError(400);
        return Buffer.concat(chunks, size);
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    } catch (err) {
      if (err instanceof TelegramError) throw err;
      throw new TelegramError(503);
    }
  }
}
