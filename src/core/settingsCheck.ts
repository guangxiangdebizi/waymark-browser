import type { AppConfig, SettingProblem } from './options.js';
import { RUNTIME_ONLY_SETTINGS, RUNTIME_SETTINGS, SETTING_VALUES, SETTINGS_SCHEMA, type SettingSpec } from './settingsSchema.js';

/** `config`: config/*.json, config/local.json and WAYMARK_CONFIG; `settings`: settingsFile, applied last. */
type SettingsLayerKind = 'config' | 'settings';

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
/** `$schema`, `//` and `_note` are how JSON files carry remarks. */
const remark = (key: string) => key === '$schema' || /^(?:\/\/|_(?!_))/.test(key);
const plain = (key: string) => key.replace(/[-_\s]/g, '').toLowerCase();
const covers = (list: readonly string[], path: string) => list.some(item => path === item || path.startsWith(`${item}.`));

interface Known { path: string; key: string; group: boolean }
/** Every path of the schema; `<name>` stands for a name of the owner's choice. Lists are left out: a key cannot move into one. */
function knownPaths(spec: SettingSpec, path = ''): Known[] {
  if (typeof spec === 'string' || 'list' in spec) return [];
  if ('map' in spec) return knownPaths(spec.map, `${path}.<name>`);
  return Object.entries(spec.fields).flatMap(([key, child]) => {
    const at = path ? `${path}.${key}` : key;
    return [{ path: at, key, group: typeof child !== 'string' }, ...knownPaths(child, at)];
  });
}
let known: Known[] | undefined;

/** Single-character edits, a swap of neighbours counting as one; gives up above `limit`. */
function edits(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let before: number[] = [], last = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    before = last;
    last = row;
  }
  return last[b.length];
}
const distance = (a: string, b: string) => { const limit = a.length < 4 ? 0 : a.length < 8 ? 1 : 2; const found = edits(plain(a), plain(b), limit); return found <= limit ? found : undefined; };

/** Where the key belongs: a sibling one typo away, else the same key elsewhere, else a typo of one elsewhere. */
function suggest(parent: string, shown: string, key: string, siblings: string[], value: unknown): string[] {
  const near = siblings.map(name => ({ name, off: distance(key, name) })).filter(item => item.off !== undefined).sort((a, b) => a.off! - b.off!)[0];
  if (near) return [shown ? `${shown}.${near.name}` : near.name];
  const segments = parent.split('.');
  const shared = (path: string) => { const other = path.split('.'); let count = 0; while (count < segments.length && segments[count] && segments[count] === other[count]) count++; return count; };
  const ranked = known!.map(item => ({ ...item, off: distance(key, item.key) })).filter(item => item.off !== undefined)
    .map(item => ({ path: item.path, rank: item.off! * 100 + (item.group === record(value) ? 0 : 20) - shared(item.path) * 5 + item.path.split('.').length })).sort((a, b) => a.rank - b.rank);
  return ranked.filter(item => item.rank === ranked[0].rank).slice(0, 3).map(item => item.path);
}

/** The keys of one file that no setting has, or that this file cannot set. */
export function checkSettings(file: string, raw: unknown, kind: SettingsLayerKind): SettingProblem[] {
  const problems: SettingProblem[] = [];
  known ??= knownPaths(SETTINGS_SCHEMA);
  const elsewhere = (path: string) => kind === 'settings' ? !covers(RUNTIME_SETTINGS, path) : covers(RUNTIME_ONLY_SETTINGS, path);
  const walk = (value: unknown, spec: SettingSpec, path: string, shown: string): void => {
    if (typeof spec === 'string') {
      const wrong = Object.hasOwn(SETTING_VALUES, path) ? SETTING_VALUES[path](value) : undefined;
      if (wrong) problems.push({ file, path: shown, message: `${file}: ${wrong}` });
      return;
    }
    if ('list' in spec) { (Array.isArray(value) ? value : [value]).forEach((item, i) => walk(item, spec.list, path, Array.isArray(value) ? `${shown}[${i}]` : shown)); return; }
    if (!record(value)) return;
    if ('map' in spec) { for (const [name, item] of Object.entries(value)) walk(item, spec.map, `${path}.<name>`, `${shown}.${name}`); return; }
    for (const [key, item] of Object.entries(value)) {
      if (remark(key)) continue;
      const at = path ? `${path}.${key}` : key, where = shown ? `${shown}.${key}` : key;
      const child = Object.hasOwn(spec.fields, key) ? spec.fields[key] : undefined;
      if (!child) {
        // "browser.hygiene": {…} is one key with a dot in it, not a place.
        const dotted = key.includes('.') && known!.some(item => item.path === at);
        const suggestions = dotted ? [at] : suggest(path, shown, key, Object.keys(spec.fields), item);
        const hint = dotted ? ` Write it as nested objects: {"${key.split('.').join('": {"')}": …${'}'.repeat(key.split('.').length)}` : suggestions.length ? ` Did you mean ${suggestions.map(name => `"${name}"`).join(' or ')}?` : '';
        problems.push({ file, path: where, message: `${file}: "${where}" is not a setting here.${hint}`, ...(suggestions.length ? { suggestions } : {}) });
      } else if (elsewhere(at) && !(kind === 'settings' && RUNTIME_SETTINGS.some(item => item.startsWith(`${at}.`)))) {
        problems.push({ file, path: where, message: kind === 'settings'
          ? `${file}: "${where}" is not read from the runtime settings file. Set it in config/local.json or the file WAYMARK_CONFIG names.`
          : `${file}: "${where}" is only read from the runtime settings file (settingsFile). Move it there.` });
      } else walk(item, child, at, where);
    }
  };
  walk(raw, SETTINGS_SCHEMA, '', '');
  return problems;
}

/** Note what a file holds now, in place of what it held when it was last read. */
export function noteSettingProblems(config: Pick<AppConfig, 'configProvenance'>, file: string, found: SettingProblem[]): void {
  const provenance = config.configProvenance;
  if (!provenance) return;
  const problems = [...(provenance.problems ?? []).filter(item => item.file !== file), ...found];
  if (problems.length) provenance.problems = problems; else delete provenance.problems;
}
