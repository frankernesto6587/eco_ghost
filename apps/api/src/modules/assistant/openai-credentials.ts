import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const FORMAT = 'v1.';
const unavailable = () => new Error('Credencial de OpenAI no disponible');

function masterKey(): Buffer {
  const encoded = process.env.ASSISTANT_CREDENTIAL_KEY;
  // Buffer.from acepta espacios, otros alfabetos y relleno no canónico.
  if (!encoded || encoded.length !== 44) throw unavailable();
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) {
    key.fill(0);
    throw unavailable();
  }
  return key;
}

export function credentialReady(): boolean {
  try {
    masterKey().fill(0);
    return true;
  } catch {
    return false;
  }
}

export function isProjectKey(value: unknown): value is string {
  return typeof value === 'string' && /^sk-(?:proj|svcacct)-[A-Za-z0-9_-]{20,500}$/.test(value);
}

function context(orgId: string, version: string) {
  if (!orgId || !version) throw unavailable();
  return Buffer.from(JSON.stringify(['eco:credential:v1', orgId, 'openai', version]));
}

export function encryptCredential(orgId: string, version: string, key: string): string {
  if (!isProjectKey(key)) throw unavailable();
  const master = masterKey();
  try {
    const nonce = randomBytes(NONCE_BYTES);
    const cipher = createCipheriv('aes-256-gcm', master, nonce, { authTagLength: TAG_BYTES });
    cipher.setAAD(context(orgId, version));
    const data = Buffer.concat([cipher.update(key, 'utf8'), cipher.final()]);
    return FORMAT + Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64url');
  } catch {
    throw unavailable();
  } finally {
    master.fill(0);
  }
}

export function decryptCredential(orgId: string, version: string, ciphertext: string): string {
  const master = masterKey();
  let clear: Buffer | undefined;
  try {
    if (ciphertext.length > 1024 || !ciphertext.startsWith(FORMAT)) throw unavailable();
    const encoded = ciphertext.slice(FORMAT.length);
    const data = Buffer.from(encoded, 'base64url');
    const offset = NONCE_BYTES + TAG_BYTES;
    if (data.length <= offset || data.toString('base64url') !== encoded) throw unavailable();
    const decipher = createDecipheriv('aes-256-gcm', master, data.subarray(0, NONCE_BYTES), {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(context(orgId, version));
    decipher.setAuthTag(data.subarray(NONCE_BYTES, offset));
    clear = decipher.update(data.subarray(offset));
    decipher.final();
    const key = clear.toString('utf8');
    if (!isProjectKey(key)) throw unavailable();
    return key;
  } catch {
    throw unavailable();
  } finally {
    clear?.fill(0);
    master.fill(0);
  }
}
