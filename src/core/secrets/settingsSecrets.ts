import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { applyEdits, modify } from 'jsonc-parser';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { unavailable } from './SecretCipher.js';
import type { SecretStore } from './SecretStore.js';

/**
 * Secrets inside the settings files (#113). The settings stay a readable JSON file; a secret in them is replaced by a
 * reference, `{secret:login-3f9a…}`, and its value is in the sealed file `secrets/settings.enc`. A secret typed into
 * the file by hand is sealed at the next start.
 */
export const settingsSecretsFile = (store: SecretStore) => join(store.root, 'settings.enc');

type Json = Record<string, unknown> | unknown[];
type Path = Array<string | number>;
interface Position {
  /** Where in the settings; `*` is every key or index. */
  at: readonly string[];
  name: string;
  /** The part of the value that is secret, if it has one. */
  secret(value: string): { start: number; end: number } | undefined;
}

/** `user:password`, or a token alone, between `//` and the last `@` before the path. */
const LOGIN = /^\s*[a-z][a-z0-9+.-]*:\/\/([^/?#]*)@/i;
const login = (value: string) => {
  const match = LOGIN.exec(value);
  return match ? { start: match[0].length - 1 - match[1].length, end: match[0].length - 1 } : undefined;
};
/** A subscription address is the key to the account: whoever has it has the nodes. */
const whole = (value: string) => ({ start: 0, end: value.length });

/** Every place in the settings that may hold a secret. A new kind of secret setting is one more line here. */
export const SETTINGS_SECRETS: readonly Position[] = [
  { at: ['profiles', '*', 'proxy'], name: 'login', secret: login },
  { at: ['proxy', 'default'], name: 'login', secret: login },
  { at: ['proxy', 'rules', '*', 'server'], name: 'login', secret: login },
  { at: ['network', 'subscriptions', '*'], name: 'feed', secret: whole },
  { at: ['network', 'nodes', '*'], name: 'node', secret: whole },
  // Whoever has the address of a bot can write in its group.
  { at: ['notifications', 'channels', '*', 'url'], name: 'webhook', secret: whole },
  { at: ['notifications', 'channels', '*', 'secret'], name: 'signing', secret: whole }
];
const REFERENCE = /\{secret:([a-z]+-[0-9a-f]{16})\}/g;

interface Found { path: Path; value: string; position: Position; parent: Json; key: string | number }

function* find(settings: unknown): Generator<Found> {
  for (const position of SETTINGS_SECRETS) yield* descend(settings, position, 0, []);
}

function* descend(node: unknown, position: Position, depth: number, path: Path): Generator<Found> {
  if (!node || typeof node !== 'object') return;
  const parent = node as Json;
  const step = position.at[depth];
  const keys = step !== '*' ? (Object.hasOwn(parent, step) ? [step] : []) : Array.isArray(parent) ? parent.keys() : Object.keys(parent);
  for (const key of keys) {
    const child = (parent as Record<string | number, unknown>)[key];
    if (depth + 1 < position.at.length) yield* descend(child, position, depth + 1, [...path, key]);
    else if (typeof child === 'string') yield { path: [...path, key], value: child, position, parent, key };
  }
}

/** The secret as it stands in the settings; undefined for none, or for one that is a reference already. */
function plain({ value, position }: Found): string | undefined {
  const span = position.secret(value);
  const secret = span && value.slice(span.start, span.end);
  return secret && !secret.match(REFERENCE) ? secret : undefined;
}

export const plaintextSecrets = (settings: unknown): string[] => [...find(settings)].flatMap(found => plain(found) ?? []);

const readValues = (store: SecretStore): Record<string, string> => {
  const content = store.read(settingsSecretsFile(store), 'settings');
  return content === undefined ? {} : (JSON.parse(content) as { values: Record<string, string> }).values;
};

/** Seals the plain secrets of `settings` and returns what to write in their places. The values are on disk before that. */
function references(store: SecretStore, settings: unknown): Array<Found & { next: string }> {
  const open = [...find(settings)].filter(found => plain(found) !== undefined);
  if (!open.length) return [];
  return store.exclusive(() => {
    const values = readValues(store);
    const known = new Map(Object.entries(values).map(([id, value]) => [value, id]));
    const size = known.size;
    const result = open.map(found => {
      const { start, end } = found.position.secret(found.value)!;
      const secret = found.value.slice(start, end);
      const id = known.get(secret) ?? `${found.position.name}-${randomBytes(8).toString('hex')}`;
      known.set(secret, id);
      return { ...found, next: `${found.value.slice(0, start)}{secret:${id}}${found.value.slice(end)}` };
    });
    if (known.size !== size) {
      const next = Object.fromEntries([...known].map(([value, id]) => [id, value]));
      store.write(settingsSecretsFile(store), 'settings', JSON.stringify({ values: { ...values, ...next } }));
      const kept = readValues(store);
      if (Object.entries(next).some(([id, value]) => kept[id] !== value)) throw unavailable('The sealed settings could not be read back.');
    }
    return result;
  });
}

/** Replaces references by their values, in place. A reference without a value stops the start: the proxy would be wrong. */
export function revealSettings<T>(store: () => SecretStore, settings: T, file: string): T {
  let values: Record<string, string> | undefined;
  for (const { value, path, parent, key } of find(settings)) {
    if (!value.match(REFERENCE)) continue;
    const known = values ??= readValues(store());
    (parent as Record<string | number, unknown>)[key] = value.replace(REFERENCE, (_whole, id: string) => {
      if (known[id] === undefined) throw unavailable(`${file}: ${path.join('.')} refers to the stored secret ${id}, which is not in ${settingsSecretsFile(store())}. Enter it again. See docs/secret-store.md.`, { file, setting: path.join('.') });
      return known[id];
    });
  }
  return settings;
}

/** Seals what a settings file holds in plain text; everything else in the file stays as it was written. */
export function sealSettingsFile(store: SecretStore, file: string): number {
  const content = readFileSync(file, 'utf8');
  const mark = content.startsWith('\uFEFF') ? '\uFEFF' : '';
  let text = content.slice(mark.length);
  const found = references(store, JSON.parse(text));
  for (const { path, next } of found) text = applyEdits(text, modify(text, path, next, {}));
  if (found.length) atomicWriteFileSync(file, mark + text);
  return found.length;
}

/** Writes changed settings without putting a secret in the file. */
export function saveSettings(store: SecretStore, file: string, settings: object): void {
  const copy = structuredClone(settings);
  try { for (const { parent, key, next } of references(store, copy)) (parent as Record<string | number, unknown>)[key] = next; }
  catch (error) {
    // Without a key store a password that is in the file already may stay there, so other settings can still be saved.
    // A new one is refused.
    let present: string[] = [];
    try { present = plaintextSecrets(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))); } catch { /* no file: nothing is present */ }
    if (plaintextSecrets(copy).some(secret => !present.includes(secret))) throw error;
  }
  atomicWriteFileSync(file, JSON.stringify(copy, null, 2));
}

/**
 * One profile's settings with each secret sealed, for a store other than the settings file (the profile store's trash
 * and templates, #114). The same references as in the file, so a password typed once is kept once.
 */
export function sealProfileOptions<T extends object>(store: SecretStore, options: T): T {
  const copy = { profiles: { profile: structuredClone(options) } };
  for (const { parent, key, next } of references(store, copy)) (parent as Record<string | number, unknown>)[key] = next;
  return copy.profiles.profile;
}

/** The reverse of sealProfileOptions: references replaced by their values. */
export function revealProfileOptions<T extends object>(store: () => SecretStore, options: T, where: string): T {
  return revealSettings(store, { profiles: { profile: structuredClone(options) } }, where).profiles.profile;
}
