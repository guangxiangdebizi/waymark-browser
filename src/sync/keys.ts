import { createHmac } from 'node:crypto';
import { promisify } from 'node:util';
import { deflateRaw, inflateRaw } from 'node:zlib';
import { type BackupKeys, type KdfRecord, newKdf, openEntry, passphraseKeysAside, sealEntry, signature, signatureMatches } from '../browser/backup/backupCrypto.js';

/**
 * How things are sealed before they leave this computer (#123): the keys, the derivation and the sealed form are those
 * of a portable backup (src/browser/backup/backupCrypto.ts), so there is one envelope to keep right. A storage holds a
 * key record for each salt that is in use: normally one, and two when two computers set up the same folder before
 * either had seen the other. Both open with the same passphrase, and both stay readable.
 */
export interface KeyRecord { formatVersion: 1; kdf: KdfRecord; /** How computers agree who has a profile open: `swap` where the storage swaps versions, else `claims`. */ protocol: 'swap' | 'claims'; signature?: string }
export type SyncKeys = Required<BackupKeys> & { id: string; protocol: KeyRecord['protocol'] };

const mac = (key: Buffer, text: string, data?: Buffer) => { const hmac = createHmac('sha256', key).update(text).update('\0'); if (data) hmac.update(data); return hmac.digest('hex'); };
/** From the salt, so that anyone who holds the record names it alike. */
const idOf = (kdf: KdfRecord): string => mac(Buffer.from(kdf.salt, 'base64'), 'waymark sync key').slice(0, 16);

export async function newKeyRecord(passphrase: string, protocol: KeyRecord['protocol']): Promise<{ record: KeyRecord; keys: SyncKeys }> {
  const kdf = newKdf(), keys = await passphraseKeysAside(passphrase, kdf);
  const record: KeyRecord = { formatVersion: 1, kdf, protocol };
  return { record: { ...record, signature: signature(keys.sign, record) }, keys: { ...keys, id: idOf(kdf), protocol } };
}

export const keyRecordId = (record: KeyRecord): string => idOf(record.kdf);

/** The keys of a record, or undefined when the passphrase is another one. Throws on a record that does not read. */
export async function openKeyRecord(passphrase: string, data: Buffer): Promise<SyncKeys | undefined> {
  const { signature: given, ...record } = JSON.parse(data.toString('utf8')) as KeyRecord;
  if (record.formatVersion !== 1) throw new Error(`This sync folder has format ${JSON.stringify(record.formatVersion)}; this Waymark reads format 1.`);
  const keys = await passphraseKeysAside(passphrase, record.kdf);
  return signatureMatches(keys.sign, record, given) ? { ...keys, id: idOf(record.kdf), protocol: record.protocol === 'swap' ? 'swap' : 'claims' } : undefined;
}

/** The folder of a profile in the storage. The provider sees no profile name. */
export const profileTag = (keys: SyncKeys, profile: string): string => mac(keys.sign, 'profile', Buffer.from(profile)).slice(0, 32);
/** What a piece of content is called: the same content gets the same name, and only a holder of the key can tell what it is. */
export const contentId = (keys: SyncKeys, data: Buffer): string => mac(keys.sign, 'content', data).slice(0, 40);
export const recordId = (keys: SyncKeys, text: string): string => mac(keys.sign, 'version', Buffer.from(text)).slice(0, 32);
/** To see later whether a setting changed, without keeping its value. */
export const fingerprint = (keys: SyncKeys, text: string): string => mac(keys.sign, 'setting', Buffer.from(text)).slice(0, 24);

// Compressing is most of the work and is done beside the event loop, so a profile that is sent does not hold a browser up.
const deflate = promisify<Buffer, { level: number }, Buffer>(deflateRaw), inflate = promisify<Buffer, { maxOutputLength: number }, Buffer>(inflateRaw);
/** Sealed bytes; `name` is authenticated with them, so nothing opens in another place than its own. */
export const sealObject = async (keys: SyncKeys, name: string, data: Buffer): Promise<Buffer> => sealEntry(keys.seal, name, await deflate(data, { level: 6 }));

/** Undefined when the bytes are incomplete, were changed, or belong elsewhere: nothing of them is used then. */
export async function openObject(keys: SyncKeys, name: string, sealed: Buffer, limit: number): Promise<Buffer | undefined> {
  if (sealed.length < 28) return undefined;
  try { return await inflate(openEntry(keys.seal, name, sealed), { maxOutputLength: limit }); } catch { return undefined; }
}

export function forgetKeys(keys: SyncKeys): void { keys.seal.fill(0); keys.sign.fill(0); }
