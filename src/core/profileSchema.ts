import { z } from 'zod';
import { parseDeviceText } from './deviceOptions.js';
import { BROWSER_MODES, type ProfileOptions } from './options.js';

/**
 * Every setting a profile has, in one table (#114, #117). What a field is decides, from here alone:
 * - `apply`: how a change reaches a running profile. `live` changes no browser; `relaunch` closes its idle browser so the
 *   next tab starts with it (a profile with open tabs waits); `restart` waits for the next start.
 * - `configure`: whether `profiles configure`, PATCH /api/profiles/:name and the console may change it while it runs.
 * - `clearable`: an empty value goes back to the shared setting.
 * - `sensitivity`: `secret` may hold a password (it is sealed on disk by src/core/secrets and never exported); `local`
 *   names something of this machine (a folder) that means nothing on another one.
 * - `exportable`: `yes`, `no`, or `redacted` (exported without its secret part).
 *
 * The profile store, the live update, the settings reload, export, import, duplicate and templates all read this table,
 * and tests/contract_profile_ssot.test.ts carries every field through all of them. A new profile setting is one line
 * here; the compiler refuses a ProfileOptions key without one.
 */
export type FieldApply = 'live' | 'relaunch' | 'restart';
export type FieldSensitivity = 'public' | 'local' | 'secret';
export interface ProfileField {
  apply: FieldApply;
  configure: boolean;
  clearable: boolean;
  sensitivity: FieldSensitivity;
  exportable: 'yes' | 'no' | 'redacted';
  /** The shape the settings file keeps; the meaning of the value is checked by profileSettings (src/profiles.ts). */
  stored: z.ZodType;
  /** The value from the text a command line or form gives, where it is not the text itself. */
  fromText?: (text: string) => unknown;
  /** The value a copy (duplicate, template) takes; undefined leaves it out. */
  forCopy?: (value: unknown) => unknown;
}

const text = (max: number) => z.string().max(max);
const object = z.record(z.string(), z.unknown());
const field = (apply: FieldApply, stored: z.ZodType, more: Partial<Omit<ProfileField, 'apply' | 'stored'>> = {}): ProfileField =>
  ({ apply, stored, configure: false, clearable: false, sensitivity: 'public', exportable: 'yes', ...more });
const setting = { configure: true, clearable: true } as const;
const list = (text: string) => text.split(/[,\n]/).map(item => item.trim()).filter(Boolean);
/** A copy draws its own device: the same seed would show two accounts as one machine. */
const ownDevice = (value: unknown) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const { seed: _seed, ...rest } = value as Record<string, unknown>;
  return rest;
};

export const PROFILE_FIELDS = {
  label: field('live', text(64), { configure: true }),
  color: field('live', text(7), { configure: true }),
  typing: field('live', z.union([text(32), object]), { configure: true }),
  proxy: field('relaunch', text(512), { ...setting, sensitivity: 'secret', exportable: 'redacted' }),
  directHosts: field('relaunch', z.array(text(253)), { ...setting, fromText: list }),
  geo: field('relaunch', text(32), setting),
  engine: field('relaunch', text(16), setting),
  browserMode: field('relaunch', z.enum(BROWSER_MODES), { ...setting, sensitivity: 'local', exportable: 'no' }),
  persona: field('relaunch', text(8), setting),
  languages: field('relaunch', z.array(text(35)).max(10), { ...setting, fromText: list }),
  device: field('relaunch', object, { ...setting, fromText: parseDeviceText, forCopy: ownDevice }),
  extensions: field('relaunch', z.array(text(32)).max(32), { ...setting, fromText: list }),
  cookies: field('relaunch', object),
  isolation: field('relaunch', object),
  rotateEgressOnDegraded: field('relaunch', z.boolean()),
  personaOs: field('relaunch', z.enum(['windows', 'macos', 'linux'])),
  allowCrossOs: field('relaunch', z.boolean()),
  userDataDir: field('restart', text(1024), { sensitivity: 'local', exportable: 'no', forCopy: () => undefined })
} as const satisfies Record<keyof Required<ProfileOptions>, ProfileField>;

export type ProfileFieldName = keyof typeof PROFILE_FIELDS;
const entries = Object.entries(PROFILE_FIELDS) as Array<[ProfileFieldName, ProfileField]>;
const where = (test: (spec: ProfileField) => boolean): ProfileFieldName[] => entries.filter(([, spec]) => test(spec)).map(([name]) => name);

export const PROFILE_FIELD_NAMES: readonly ProfileFieldName[] = entries.map(([name]) => name);
/** What `profiles configure` changes. */
export const CONFIGURABLE_FIELDS: readonly ProfileFieldName[] = where(spec => spec.configure);
/** Of those, what an empty value takes back to the shared setting. */
export const CLEARABLE_FIELDS: ReadonlySet<string> = new Set(where(spec => spec.clearable));
/** A change of these closes the profile's idle browser. */
export const RELAUNCH_FIELDS: readonly ProfileFieldName[] = where(spec => spec.apply === 'relaunch');
/** A change of these reaches a profile with open tabs at once. */
export const LIVE_FIELDS: ReadonlySet<string> = new Set(where(spec => spec.apply === 'live'));
export const RESTART_FIELDS: ReadonlySet<string> = new Set(where(spec => spec.apply === 'restart'));
export const SECRET_FIELDS: readonly ProfileFieldName[] = where(spec => spec.sensitivity === 'secret');

/** `scheme://user:password@host` without the part before `@`; anything else as it is. */
export function withoutLogin(value: string): string {
  return value.replace(/^(\s*[a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1');
}

/** Keys that are not profile settings; a settings file written by a later release may have some. */
export function unknownFields(options: object): string[] {
  return Object.keys(options).filter(key => !Object.hasOwn(PROFILE_FIELDS, key));
}

/**
 * A profile's settings as they may leave this machine: what is `no` is left out, what is `redacted` loses its secret
 * part. `omitted` names what was taken out, so an import can say what to set again.
 */
export function exportableOptions(options: ProfileOptions): { options: ProfileOptions; omitted: string[] } {
  const result: Record<string, unknown> = {}, omitted: string[] = [];
  for (const [name, value] of Object.entries(options)) {
    const spec = (PROFILE_FIELDS as Record<string, ProfileField>)[name];
    if (!spec || value === undefined) continue;
    if (spec.exportable === 'no') { omitted.push(name); continue; }
    if (spec.exportable === 'redacted' && typeof value === 'string') {
      const plain = withoutLogin(value);
      if (plain !== value) omitted.push(`${name} login`);
      result[name] = plain;
      continue;
    }
    result[name] = structuredClone(value);
  }
  return { options: result as ProfileOptions, omitted };
}

/** Checks the shape of each field and drops nothing silently: an unknown key or a wrong shape names itself. */
export function parseProfileOptions(value: unknown, where: string): ProfileOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: expected an object of profile settings`);
  const unknown = unknownFields(value);
  if (unknown.length) throw new Error(`${where}: ${unknown.join(', ')} ${unknown.length > 1 ? 'are' : 'is'} not a profile setting. Settings: ${PROFILE_FIELD_NAMES.join(', ')}`);
  for (const [name, item] of Object.entries(value)) {
    if (item === undefined) continue;
    const parsed = (PROFILE_FIELDS as Record<string, ProfileField>)[name].stored.safeParse(item);
    if (!parsed.success) throw new Error(`${where}.${name}: ${parsed.error.issues[0]?.message ?? 'not a valid value'}`);
  }
  return structuredClone(value) as ProfileOptions;
}

/** A profile's settings for another profile: what belongs to the profile itself (its folder, its device seed) stays behind. */
export function copiedOptions(options: ProfileOptions): ProfileOptions {
  const result: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(options)) {
    const spec = (PROFILE_FIELDS as Record<string, ProfileField>)[name];
    const copy = spec?.forCopy ? spec.forCopy(structuredClone(value)) : structuredClone(value);
    if (copy !== undefined) result[name] = copy;
  }
  return result as ProfileOptions;
}

/** A configure value as the settings file keeps it: text where a field takes a list or a device is read as one. */
export function configuredValue(name: string, value: unknown): unknown {
  const spec = (PROFILE_FIELDS as Record<string, ProfileField>)[name];
  return typeof value === 'string' && spec?.fromText && value !== '' ? spec.fromText(value) : value;
}
