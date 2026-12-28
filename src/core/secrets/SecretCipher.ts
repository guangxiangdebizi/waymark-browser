import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { WaymarkError } from '../../errors.js';

/**
 * The sealed form of everything Waymark stores that signs somebody in (#113): AES-256-GCM under a key the operating
 * system keeps. `wmenc:v1:<key id>:<base64url of nonce, ciphertext and tag>`. The kind of secret is authenticated with
 * it, so a sealed cookie snapshot cannot be put in the place of a proxy password.
 */
const PREFIX = 'wmenc:v1:';
const ENVELOPE = /^wmenc:v1:([0-9a-f]{16}):([A-Za-z0-9_-]{38,})\s*$/;
const NONCE = 12;
const TAG = 16;
export const KEY_BYTES = 32;

export type SecretKind = 'settings' | 'pool-nodes' | 'session-cookies' | 'login-vault' | 'sync';

/** Nothing is read or written in plain text instead: the caller stops, or goes on without storing anything. */
export function unavailable(message: string, data: Record<string, unknown> = {}): WaymarkError {
  return new WaymarkError('SECRET_STORE_UNAVAILABLE', message, data);
}

export const newKey = (): Buffer => randomBytes(KEY_BYTES);

/** A key's id is computed from the key, so a key store that answers with another key is noticed at once. */
export const keyId = (key: Buffer): string => createHmac('sha256', key).update('waymark key id').digest('hex').slice(0, 16);

const context = (id: string, kind: SecretKind) => Buffer.from(`${PREFIX}${id}:${kind}`);

export function seal(key: Buffer, kind: SecretKind, text: string): string {
  const id = keyId(key);
  const nonce = randomBytes(NONCE);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG }).setAAD(context(id, kind));
  return `${PREFIX}${id}:${Buffer.concat([nonce, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url')}`;
}

/** The id of the key that seals `text`; undefined when it is not sealed by Waymark. */
export const sealedBy = (text: string): string | undefined => ENVELOPE.exec(text)?.[1];
export const looksSealed = (text: string): boolean => text.startsWith(PREFIX);

export function unseal(key: Buffer, kind: SecretKind, sealed: string): string {
  const match = ENVELOPE.exec(sealed);
  if (!match || match[1] !== keyId(key)) throw unavailable('A stored secret is not sealed with this key.');
  const bytes = Buffer.from(match[2], 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE), { authTagLength: TAG }).setAAD(context(match[1], kind));
  decipher.setAuthTag(bytes.subarray(-TAG));
  try { return Buffer.concat([decipher.update(bytes.subarray(NONCE, -TAG)), decipher.final()]).toString('utf8'); }
  catch { throw unavailable(`A stored secret (${kind}) is damaged or was changed.`); }
}
