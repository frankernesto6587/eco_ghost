interface Sender {
  id: number;
  is_bot?: boolean;
}

export interface TelegramEntity {
  type: string;
  offset: number;
  length: number;
  user?: Sender;
}

interface Chat {
  id: number;
  type: 'group' | 'supergroup' | 'private';
  is_forum?: boolean;
}

interface MessageRef {
  message_id: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  chat: Chat;
  date?: number;
  reply_to_message?: {
    message_id: number;
    from?: Sender;
    sender_chat?: unknown;
    text?: string;
    chat?: Chat;
    message_thread_id?: number;
    forum_topic_created?: unknown;
  };
}

export interface TelegramFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_name?: string;
  mime_type?: string;
  width?: number;
  height?: number;
}

interface TelegramAudio extends TelegramFile {
  duration?: number;
}

export interface TelegramMessage extends MessageRef {
  from: Sender;
  sender_chat?: unknown;
  text?: string;
  entities?: TelegramEntity[];
  caption?: string;
  caption_entities?: TelegramEntity[];
  voice?: TelegramAudio;
  audio?: TelegramAudio;
  photo?: TelegramFile[];
  document?: TelegramFile;
}

export interface TelegramCallback {
  id: string;
  from: Sender;
  message: MessageRef;
  data: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallback;
  my_chat_member?: { chat: Chat; from: Sender; new_chat_member: { status: string } };
}

const positiveId = (id: number) => Number.isSafeInteger(id) && id > 0;
const messageId = (id: number) => positiveId(id) && id <= 2147483647;
const group = (chat?: Chat) =>
  chat && ['group', 'supergroup'].includes(chat.type) && Number.isSafeInteger(chat.id) && chat.id < 0;

/** Telegram incluye el mensaje de creación del tema como respuesta implícita.
 * Una respuesta real, aunque sea al primer formulario, conserva su referencia. */
export function telegramReplyId(ref?: MessageRef): number | undefined {
  const reply = ref?.reply_to_message;
  if (!ref || !reply) return;
  if (ref.message_thread_id === reply.message_id && (ref.is_topic_message || ref.chat.is_forum) &&
      (reply.forum_topic_created || (!reply.text && !reply.from?.is_bot))) return;
  return reply.message_id;
}

function normalized<T extends MessageRef>(ref: T): T {
  if (!ref.reply_to_message) return ref;
  const copy = { ...ref };
  if (!telegramReplyId(ref)) delete copy.reply_to_message;
  // El identificador de una cadena de respuestas normal no es un tema de foro.
  if (!ref.is_topic_message && !ref.chat.is_forum) delete copy.message_thread_id;
  return copy;
}

// Los índices de Telegram y de String.slice se expresan en unidades UTF-16.
function validEntities(text?: string, entities?: TelegramEntity[]) {
  if (entities === undefined) return true;
  if (!Array.isArray(entities) || text === undefined) return false;
  return entities.every((e) =>
    e && typeof e.type === 'string' && e.type.length > 0 &&
    Number.isSafeInteger(e.offset) && e.offset >= 0 && positiveId(e.length) &&
    e.offset + e.length <= text.length &&
    (e.type !== 'text_mention' || (e.user && positiveId(e.user.id))),
  );
}

function validFile(file: TelegramFile) {
  return !!file && typeof file.file_id === 'string' && !!file.file_id && file.file_id.length <= 1024 &&
    (file.file_size === undefined || positiveId(file.file_size)) &&
    (file.file_unique_id === undefined || typeof file.file_unique_id === 'string') &&
    (file.file_name === undefined || (typeof file.file_name === 'string' && file.file_name.length <= 512 && !/[\x00-\x1f]/.test(file.file_name))) &&
    (file.mime_type === undefined || (typeof file.mime_type === 'string' && file.mime_type.length <= 150)) &&
    (file.width === undefined || positiveId(file.width)) && (file.height === undefined || positiveId(file.height));
}

export function parseTelegramUpdate(input: unknown): TelegramUpdate | null {
  if (!input || typeof input !== 'object') return null;
  const update = input as TelegramUpdate;
  if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) return null;
  const { message, callback_query: callback, my_chat_member: member } = update;
  if ([message, callback, member].filter(Boolean).length !== 1) return null;
  if (member) {
    return group(member.chat) && positiveId(member.from?.id) &&
      ['left', 'kicked'].includes(member.new_chat_member?.status) ? update : null;
  }
  const from = callback?.from ?? message?.from;
  if (!from || !positiveId(from.id) || from.is_bot || message?.sender_chat) return null;
  const ref = callback?.message ?? message;
  if (!ref || !messageId(ref.message_id)) return null;
  const privateChat = ref.chat?.type === 'private' && ref.chat.id === from.id;
  if (!group(ref.chat) && !privateChat) return null;
  if (privateChat && (ref.message_thread_id !== undefined || ref.is_topic_message || ref.chat.is_forum)) return null;
  if (ref.date !== undefined && (!positiveId(ref.date) || ref.date > 8640000000000)) return null;
  if (ref.chat.is_forum !== undefined && typeof ref.chat.is_forum !== 'boolean') return null;
  if (ref.is_topic_message !== undefined && typeof ref.is_topic_message !== 'boolean') return null;
  if (ref.is_topic_message && ref.message_thread_id === undefined) return null;
  if (ref.message_thread_id !== undefined && !messageId(ref.message_thread_id)) return null;
  const reply = ref.reply_to_message;
  if (reply && (!messageId(reply.message_id) || (reply.chat && reply.chat.id !== ref.chat.id))) return null;
  if (privateChat && (reply?.message_thread_id !== undefined || (reply?.chat && reply.chat.type !== 'private'))) return null;
  if (reply?.from && (!positiveId(reply.from.id) ||
      (reply.from.is_bot !== undefined && typeof reply.from.is_bot !== 'boolean'))) return null;
  if (reply?.message_thread_id !== undefined && (ref.is_topic_message || ref.chat.is_forum) &&
      reply.message_thread_id !== ref.message_thread_id) return null;
  if (reply?.forum_topic_created && reply.message_id !== ref.message_thread_id) return null;
  if (callback) {
    if (typeof callback.id !== 'string' || !callback.id || callback.id.length > 1024 ||
        typeof callback.data !== 'string' || !callback.data || Buffer.byteLength(callback.data) > 64) return null;
    if (privateChat && (!callback.data.startsWith('a:') || callback.data.length <= 2)) return null;
    return { update_id: update.update_id, callback_query: { ...callback, message: normalized(callback.message) } };
  } else if (message) {
    if (message.text !== undefined && typeof message.text !== 'string') return null;
    if (message.caption !== undefined && typeof message.caption !== 'string') return null;
    if (!validEntities(message.text, message.entities) || !validEntities(message.caption, message.caption_entities)) return null;
    if ([message.voice, message.audio, message.document, message.photo].filter(Boolean).length > 1) return null;
    if (message.text && (message.voice || message.audio || message.document || message.photo || message.caption)) return null;
    if (message.photo && (!Array.isArray(message.photo) || !message.photo.length || message.photo.length > 20 || !message.photo.every(validFile))) return null;
    if (message.document && !validFile(message.document)) return null;
    const file = message.voice ?? message.audio;
    if (file && (!validFile(file) || (file.duration !== undefined && (!Number.isSafeInteger(file.duration) || file.duration < 0)))) return null;
    if (!message.text && !file && !message.document && !message.photo) return null;
    return { update_id: update.update_id, message: normalized(message) };
  }
  return null;
}

export function updateActor(update: TelegramUpdate) {
  const message = update.callback_query?.message ?? update.message;
  return {
    chatId: BigInt((message ?? update.my_chat_member!).chat.id),
    telegramId: BigInt((update.callback_query ?? update.message ?? update.my_chat_member!).from.id),
    threadId: message?.message_thread_id ?? 0,
  };
}
