import { TelegramEntity, TelegramMessage, telegramReplyId } from './telegram-update';

function botName(username?: string) {
  const name = username?.trim().replace(/^@/, '');
  return name && /^[a-zA-Z0-9_]{1,32}$/.test(name) ? name.toLowerCase() : undefined;
}

/** El enrutador decide qué comandos admite. Un destinatario explícito exige
 * conocer el usuario de este bot, aunque el texto incluya otras menciones. */
export function telegramCommand(text: string, username?: string) {
  const command = /^\s*\/(\w{1,32})(?:@(\w{1,32}))?(?=\s|$)/.exec(text);
  if (!command) return null;
  const recipient = command[2]?.toLowerCase();
  return {
    name: command[1].toLowerCase(),
    targeted: !!recipient,
    own: !recipient || recipient === botName(username),
  };
}

function replyToBot(msg: TelegramMessage, botId?: bigint) {
  const reply = msg.reply_to_message;
  if (!reply || !telegramReplyId(msg) || !botId || botId <= 0n || reply.sender_chat ||
      reply.forum_topic_created || reply.from?.is_bot !== true ||
      !Number.isSafeInteger(reply.from.id) || BigInt(reply.from.id) !== botId) return false;
  if (reply.chat && reply.chat.id !== msg.chat.id) return false;
  if (msg.chat.is_forum || msg.is_topic_message) {
    if (reply.message_id === msg.message_thread_id) return false;
    if (reply.message_thread_id !== undefined && reply.message_thread_id !== msg.message_thread_id) return false;
  }
  return true;
}

// El campo entities es autoritativo si está presente. Un enlace o bloque de
// código que solo muestra el nombre del bot no es una invocación.
function isMention(entities: TelegramEntity[] | undefined, start: number, length: number, botId?: bigint) {
  if (entities === undefined) return true;
  if (!Array.isArray(entities)) return false;
  return entities.some((e) =>
    e?.offset === start && e.length === length &&
    (e.type === 'mention' || (e.type === 'text_mention' && e.user?.is_bot === true &&
      Number.isSafeInteger(e.user.id) && BigInt(e.user.id) === botId)),
  );
}

/** Solo el mensaje actual puede invocar a Eco. Nunca se interpreta el contenido
 * citado, ni se confunde el sufijo de un comando o un correo con una mención. */
export function telegramAddressing(msg: TelegramMessage, username?: string, botId?: bigint) {
  const content = msg.text ?? msg.caption ?? '';
  const entities = msg.text === undefined ? msg.caption_entities : msg.entities;
  const name = botName(username);
  const repliedToBot = replyToBot(msg, botId);
  let mentioned = false;
  const token = /(?<![\p{L}\p{N}\p{M}._+%@/=:-])@[A-Za-z0-9_]{1,32}(?![\p{L}\p{N}\p{M}_@/-]|\.[\p{L}\p{N}])/gu;
  const text = name ? content.replace(token, (match: string, offset: number) => {
    if (match.slice(1).toLowerCase() !== name || !isMention(entities, offset, match.length, botId)) return match;
    mentioned = true;
    return '';
  }) : content;
  return { mentioned, repliedToBot, text: text.trim() };
}
