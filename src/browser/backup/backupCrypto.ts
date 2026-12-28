import { createCipheriv, createDecipheriv, createHmac, hkdfSync, pbkdf2, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

/**
 * The keys of a backup (#116). A portable backup's secrets are sealed with a key made from a passphrase: PBKDF2 with
 * HMAC-SHA-256 and 600,000 iterations, the work factor the OWASP Password Storage Cheat Sheet gives for it, and a
 * random salt. One derivation gives two keys: one seals each secret (AES-256-GCM), the other signs the list of what
 * the backup holds, so a changed or added entry and a wrong passphrase are both found before anything is written.
 * A backup for this machine is signed with a key derived from the secret store's own key instead; no key is ever in it.
 */
export const KDF = { name: 'pbkdf2-sha256', iterations: 600_000 } as const;
export const MIN_PASSPHRASE = 12;

export interface BackupKeys { seal?: Buffer; sign: Buffer }
export interface KdfRecord { name: typeof KDF.name; iterations: number; salt: string }

type Derivation = [passphrase: string, salt: Buffer, iterations: number, bytes: number, digest: string];
function derivation(passphrase: string, kdf: KdfRecord): Derivation {
  if (kdf.name !== KDF.name || !Number.isInteger(kdf.iterations) || kdf.iterations < 310_000 || kdf.iterations > 10_000_000) throw new Error('The archive names a key derivation this Waymark does not accept.');
  return [passphrase.normalize('NFC'), Buffer.from(kdf.salt, 'base64'), kdf.iterations, 64, 'sha256'];
}
const split = (bytes: Buffer): Required<BackupKeys> => ({ seal: bytes.subarray(0, 32), sign: bytes.subarray(32) });

export const passphraseKeys = (passphrase: string, kdf: KdfRecord): Required<BackupKeys> => split(pbkdf2Sync(...derivation(passphrase, kdf)));
/** The same beside the event loop, for a Waymark that runs: half a second of work must not hold its browsers up. */
export const passphraseKeysAside = async (passphrase: string, kdf: KdfRecord): Promise<Required<BackupKeys>> => split(await promisify(pbkdf2)(...derivation(passphrase, kdf)));

export const newKdf = (): KdfRecord => ({ name: KDF.name, iterations: KDF.iterations, salt: randomBytes(16).toString('base64') });

/** A key to sign a backup for this machine with, from the key of the secret store; the store's key itself stays where it is. */
export const machineSignKey = (storeKey: Buffer): Buffer => Buffer.from(hkdfSync('sha256', storeKey, Buffer.alloc(0), 'waymark backup manifest', 32));

export function signature(key: Buffer, manifest: object): string {
  return createHmac('sha256', key).update(JSON.stringify(manifest)).digest('base64');
}

export function signatureMatches(key: Buffer, manifest: object, given: unknown): boolean {
  if (typeof given !== 'string') return false;
  const expected = Buffer.from(signature(key, manifest), 'base64'), actual = Buffer.from(given, 'base64');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** iv (12) | tag (16) | ciphertext; the entry's name is bound in, so a secret cannot be moved to another place. */
export function sealEntry(key: Buffer, name: string, plain: Buffer): Buffer {
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(name));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function openEntry(key: Buffer, name: string, sealed: Buffer): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
  decipher.setAAD(Buffer.from(name));
  decipher.setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}
