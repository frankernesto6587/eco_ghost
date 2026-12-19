import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export function telegramDataKeyReady(): boolean {
  return Buffer.byteLength(process.env.TELEGRAM_DATA_KEY?.trim() ?? '') >= 32;
}

type KeyName = 'data' | 'inbox';
function key(name: KeyName) {
  const secret = name === 'data' ? process.env.TELEGRAM_DATA_KEY?.trim() : process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || (name === 'data' && !telegramDataKeyReady())) throw new Error('Telegram data key unavailable');
  return Buffer.from(hkdfSync('sha256', secret, 'ecoghost:v1', 'telegram:' + name, 32));
}

function encrypt(value: unknown, name: KeyName): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(name), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return ['v1', name, iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
}

export function seal(value: unknown): string {
  return encrypt(value, 'data');
}

// Solo el inbox del bot clásico puede usar el secreto del webhook durante la transición.
export function sealInbox(value: unknown): string {
  return encrypt(value, telegramDataKeyReady() ? 'data' : 'inbox');
}

export function unseal(value: string): unknown {
  const [version, name, nonce, tag, data, excess] = value.split('.');
  if (version !== 'v1' || (name !== 'data' && name !== 'inbox') || !data || excess !== undefined) {
    throw new Error('Invalid Telegram envelope');
  }
  const cipher = createDecipheriv('aes-256-gcm', key(name), Buffer.from(nonce, 'base64url'));
  cipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(data, 'base64url')), cipher.final()]).toString('utf8'));
}

export function tokenDigest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

export function signedButton(context: string, body: string) {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret) throw new Error('Missing webhook secret');
  const signature = createHmac('sha256', secret).update(context + ':' + body).digest('base64url').slice(0, 16);
  return body + ':' + signature;
}

export function verifiedButton(context: string, data: string) {
  const body = data.slice(0, data.lastIndexOf(':'));
  const expected = Buffer.from(signedButton(context, body));
  const supplied = Buffer.from(data);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? body : null;
}

export function newTelegramToken() {
  const code = randomBytes(24).toString('base64url');
  return { code, digest: tokenDigest(code), expiresAt: new Date(Date.now() + 10 * 60 * 1000) };
}
