import { isDeepStrictEqual } from 'node:util';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { copiedOptions, exportableOptions, LIVE_FIELDS, parseProfileOptions, PROFILE_FIELDS, withoutLogin } from '../../core/profileSchema.js';
import type { ProfileStore } from '../../core/profileStore.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { revealProfileOptions, sealProfileOptions } from '../../core/secrets/settingsSecrets.js';
import { usage } from '../../errors.js';
import { DEFAULT_PROFILE, isProfileName, type ProfileOptions } from '../../profiles.js';
import { clearFolder, profileStoreOf, record, writeProfileEntry } from './ProfileLifecycle.js';
import { checkAssignable } from '../extensions/ExtensionStore.js';
import { hasActiveTabs } from './ProfileSettingsFile.js';
import type { RuntimeState } from './RuntimeState.js';
import { syncSettings } from './SettingsSync.js';

/**
 * Groups, templates, export and import of profiles (#114). An export has no secret in it: a proxy keeps its address and
 * loses its user name and password, and a folder of this machine stays out (src/core/profileSchema.ts decides which).
 * An import is idempotent: a row with an external id lands on the profile that has it, a row without one on the
 * profile of its name, and the same rows twice change nothing the second time. Each row is its own step: a row that
 * fails leaves the others as they are.
 */
export const EXPORT_FORMAT = 1;

export interface ExportedProfile { name: string; externalId?: string; group?: string; options: ProfileOptions; omitted?: string[] }
export interface ProfileExport { formatVersion: 1; version: string; exportedAt: string; profiles: ExportedProfile[]; groups: string[]; templates: Array<{ name: string; options: ProfileOptions }> }

const reveal = (s: RuntimeState, options: ProfileOptions, where: string) => revealProfileOptions(() => secretsOf(s.config), options, where);
const groupName = (value: unknown, where: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 64 || /[\x00-\x1f]/.test(value)) throw usage(`${where}: a group is a name of up to 64 characters ("" for none).`);
  return value.trim();
};

// ----- groups -----
export function groupsOf(s: RuntimeState) { return { groups: profileStoreOf(s.config).groups() }; }

export function setGroup(s: RuntimeState, profile: string, group: unknown) {
  if (profile === DEFAULT_PROFILE || !Object.hasOwn(s.config.profiles ?? {}, profile)) throw usage(`Unknown profile ${profile}.`);
  const name = groupName(group, 'group') ?? '';
  const store = profileStoreOf(s.config), before = store.get(profile)?.group ?? '';
  store.update(profile, { group: name });
  record(s, 'group', { profile, group: name, before });
  return { profile, group: name || null, before };
}

/** A new name for a group, or "" to remove it; its profiles stay, in no group. */
export function changeGroup(s: RuntimeState, group: string, to: unknown) {
  const store = profileStoreOf(s.config), next = groupName(to, 'to');
  if (!next) return { group, removed: store.removeGroup(group) };
  if (!store.renameGroup(group, next)) throw usage(`There is no group ${JSON.stringify(group)}.`);
  return { group: next, renamedFrom: group };
}

// ----- templates -----
export function templatesOf(s: RuntimeState) {
  return { templates: profileStoreOf(s.config).templates().map(item => ({ name: item.name, settings: Object.keys(item.options), createdAt: item.createdAt })) };
}

/** What a profile is set to, kept under a name to make new profiles from; its folder and device seed stay out. */
export function saveTemplate(s: RuntimeState, name: unknown, profile: string) {
  if (!isProfileName(name)) throw usage('A template name is 1-32 lowercase letters, digits, "-" or "_".');
  if (profile !== DEFAULT_PROFILE && !Object.hasOwn(s.config.profiles ?? {}, profile)) throw usage(`Unknown profile ${profile}.`);
  const options = copiedOptions(profile === DEFAULT_PROFILE ? {} : s.config.profiles![profile]);
  profileStoreOf(s.config).saveTemplate(name, sealProfileOptions(secretsOf(s.config), options));
  return { template: name, from: profile, settings: Object.keys(options) };
}

export function removeTemplate(s: RuntimeState, name: string) {
  if (!profileStoreOf(s.config).removeTemplate(name)) throw usage(`There is no template ${JSON.stringify(name)}.`);
  return { template: name, removed: true };
}

// ----- export -----
/** All profiles, or those of these names. One that is gone is left out, so whoever asked compares the names. */
export async function exportProfiles(s: RuntimeState, only?: readonly string[]): Promise<ProfileExport> {
  await syncSettings(s);
  const store = profileStoreOf(s.config), chosen = Object.entries(s.config.profiles ?? {}).filter(([name]) => !only || only.includes(name));
  for (const [profile] of chosen) record(s, 'export', { profile });
  const profiles = chosen.map(([name, options]): ExportedProfile => {
    const meta = store.get(name), { options: shown, omitted } = exportableOptions(options);
    return { name, ...(meta?.externalId ? { externalId: meta.externalId } : {}), ...(meta?.group ? { group: meta.group } : {}), options: shown, ...(omitted.length ? { omitted } : {}) };
  });
  const templates = store.templates().map(item => ({ name: item.name, options: exportableOptions(reveal(s, item.options, `templates.${item.name}`)).options }));
  return { formatVersion: EXPORT_FORMAT, version: runtimeBuildInfo().version, exportedAt: new Date().toISOString(), profiles,
    groups: only ? [...new Set(profiles.flatMap(({ group }) => group ? [group] : []))] : store.groups().map(group => group.name), templates: only ? [] : templates };
}

// ----- import -----
export interface ImportRow { name?: unknown; externalId?: unknown; group?: unknown; options?: unknown }
export interface ImportResult { created: string[]; updated: string[]; unchanged: string[]; failed: Array<{ row: number; name?: string; error: string }>; templates: number }

/** Rows from an export document, or rows given directly (a batch upsert). */
function rowsOf(input: unknown): { rows: ImportRow[]; templates: Array<{ name?: unknown; options?: unknown }> } {
  if (Array.isArray(input)) return { rows: input as ImportRow[], templates: [] };
  const doc = input as Partial<ProfileExport> | undefined;
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.profiles)) throw usage('Expected an export document ({"formatVersion": 1, "profiles": [...]}) or a list of rows ({"name", "externalId", "group", "options"}).');
  if (doc.formatVersion !== EXPORT_FORMAT) throw usage(`This export has formatVersion ${JSON.stringify(doc.formatVersion)}; this Waymark reads formatVersion ${EXPORT_FORMAT}. Nothing was imported.`);
  if (doc.profiles.length > 1000) throw usage('An import holds up to 1000 profiles. Split it.');
  return { rows: doc.profiles as ImportRow[], templates: Array.isArray(doc.templates) ? doc.templates : [] };
}

/** What a row sets: its settings over what is local to this machine, a proxy login kept where the row has the same address without it. */
function nextOptions(existing: ProfileOptions | undefined, incoming: ProfileOptions): ProfileOptions {
  const local = Object.fromEntries(Object.entries(existing ?? {}).filter(([key]) => (PROFILE_FIELDS as Record<string, { exportable: string }>)[key]?.exportable === 'no'));
  const next: ProfileOptions = { ...local, ...incoming };
  if (existing?.proxy && next.proxy && withoutLogin(existing.proxy) === next.proxy) next.proxy = existing.proxy;
  return next;
}

async function importRow(s: RuntimeState, store: ProfileStore, row: ImportRow, at: number): Promise<'created' | 'updated' | 'unchanged'> {
  if (!row || typeof row !== 'object') throw usage(`profiles[${at}]: expected {"name", "externalId", "group", "options"}`);
  const externalId = row.externalId === undefined ? undefined : String(row.externalId).slice(0, 200);
  const target = externalId ? store.byExternalId(externalId)?.name : undefined;
  const name = target ?? row.name;
  if (!isProfileName(name) || name === DEFAULT_PROFILE) throw usage(`profiles[${at}]: a profile name is 1-32 lowercase letters, digits, "-" or "_" (not "default").`);
  const incoming = parseProfileOptions(row.options ?? {}, `profiles[${at}].options`);
  if (incoming.browserMode !== undefined) throw usage('Browser mode is local. Choose it in settings after importing.');
  if (!Object.hasOwn(s.config.profiles ?? {}, name)) await clearFolder(s, store, name, incoming);
  // Nothing waits from here on: what is checked is what is written.
  if (s.updatingProfiles?.has(name) || s.openingProfiles?.has(name)) throw usage(`profiles[${at}]: profile ${name} is busy. Nothing changed; retry when idle.`);
  if (store.trashedProfile(name)) throw usage(`profiles[${at}]: profile ${name} is in the trash; restore or purge it first.`);
  const existing = s.config.profiles?.[name], next = nextOptions(existing, incoming);
  const group = groupName(row.group, `profiles[${at}].group`), meta = store.get(name);
  const sameMeta = (group === undefined || (meta?.group ?? '') === group) && (externalId === undefined || meta?.externalId === externalId);
  if (existing && isDeepStrictEqual(existing, next) && sameMeta) return 'unchanged';
  if (!isDeepStrictEqual(existing?.extensions, next.extensions) && next.extensions?.length) checkAssignable(s.config, next.extensions);
  const keys = Object.keys({ ...existing, ...next }).filter(key => !isDeepStrictEqual((existing as Record<string, unknown> | undefined)?.[key], (next as Record<string, unknown>)[key]));
  if (existing && keys.some(key => !LIVE_FIELDS.has(key)) && hasActiveTabs(s, name)) throw usage(`profiles[${at}]: profile ${name} has open tabs; close them to change ${keys.join(', ')}.`);
  store.transaction(() => {
    store.register(name);
    store.update(name, { ...(group !== undefined ? { group } : {}), ...(externalId !== undefined ? { externalId } : {}) });
    if (!existing || !isDeepStrictEqual(existing, next)) writeProfileEntry(s, name, next);
  });
  return existing ? 'updated' : 'created';
}

export async function importProfiles(s: RuntimeState, input: unknown): Promise<ImportResult> {
  s.assertNotPaused?.();
  if (s.shards?.isEnabled()) throw usage('Import sharded profiles at restart.');
  await syncSettings(s);
  const { rows, templates } = rowsOf(input);
  const store = profileStoreOf(s.config);
  const result: ImportResult = { created: [], updated: [], unchanged: [], failed: [], templates: 0 };
  for (const [at, row] of rows.entries()) {
    try { result[await importRow(s, store, row, at)].push(String(store.byExternalId(String(row.externalId ?? ''))?.name ?? row.name)); }
    catch (error) { result.failed.push({ row: at, ...(typeof row?.name === 'string' ? { name: row.name } : {}), error: error instanceof Error ? error.message : String(error) }); }
  }
  for (const item of templates) {
    try {
      if (!isProfileName(item?.name)) continue;
      store.saveTemplate(item.name, sealProfileOptions(secretsOf(s.config), parseProfileOptions(item.options ?? {}, `templates.${item.name}`)));
      result.templates++;
    } catch (error) { result.failed.push({ row: -1, name: `template ${String(item?.name)}`, error: error instanceof Error ? error.message : String(error) }); }
  }
  s.audit?.record({ action: 'profile.import', status: result.failed.length ? 'warning' : 'success', detail: { created: result.created.length, updated: result.updated.length, failed: result.failed.length } });
  return result;
}
