/**
 * Ground-truth checker, rules `truth-rules/1` (ground_truth/RULES.md, frozen before measuring).
 * Pure functions: no browser, no file system.
 */
export const TRUTH_RULES_VERSION = 'truth-rules/1';
export const FACT_WINDOW = 800;
export const OPTION_WINDOW = 3000;

export interface Fact { id: string; parts: string[] }
export interface Target { id: string; role: string; name: string; why?: string }
export interface OptionList { id: string; list_name: string; mounted: string[]; not_mounted: string[] }
export interface Sensitive { id: string; field: string; category: string; value: string }
export interface DeclaredRead { tool: 'read'; args: Record<string, unknown>; why?: string }
export interface GroundTruth {
  schema: string;
  fixture: string;
  page: string;
  historical_scenario_id: string;
  historical_url: string;
  task: string;
  reads: DeclaredRead[];
  facts: Fact[];
  targets: Target[];
  option_lists: OptionList[];
  sensitive: Sensitive[];
  hidden_controls: Target[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', middot: '\u00b7', copy: '\u00a9' };
const JSON_ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

export function unescapeJsonOnce(text: string): string {
  return text.replace(/\\(["\\/bfnrt]|u[0-9a-fA-F]{4})/g, (_m, esc: string) => esc.length === 5 ? String.fromCharCode(parseInt(esc.slice(1), 16)) : JSON_ESCAPES[esc]);
}

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (whole, body: string) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return ENTITIES[body] ?? whole;
  });
}

export const collapse = (text: string) => text.replace(/\s+/g, ' ');

/** A representation's text as matched: JSON escapes undone once, entities decoded, whitespace collapsed. */
export function normalizeHaystack(text: string): string { return collapse(decodeEntities(unescapeJsonOnce(text))); }
export function normalizeNeedle(text: string): string { return collapse(decodeEntities(text)).trim(); }

const ASCII_WORD = /[A-Za-z0-9]/;

/** All start offsets of `needle` in `hay` that satisfy the ASCII boundary rule. */
export function occurrences(hay: string, needle: string): number[] {
  const out: number[] = [];
  if (!needle) return out;
  const guardStart = ASCII_WORD.test(needle[0]), guardEnd = ASCII_WORD.test(needle[needle.length - 1]);
  for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
    if (guardStart && at > 0 && ASCII_WORD.test(hay[at - 1])) continue;
    const after = at + needle.length;
    if (guardEnd && after < hay.length && ASCII_WORD.test(hay[after])) continue;
    out.push(at);
  }
  return out;
}

export function containsWord(hay: string, needle: string): boolean { return occurrences(hay, needle).length > 0; }

/** Is there a chain part[0] .. part[n-1], in order, each starting at most `window` chars after the previous ends? */
export function chainFound(hay: string, parts: string[], window = FACT_WINDOW): boolean {
  const needles = parts.map(normalizeNeedle);
  const hits = needles.map(needle => occurrences(hay, needle));
  const from = (index: number, end: number): boolean => {
    if (index === needles.length) return true;
    return hits[index].some(at => at >= end && at - end <= window && from(index + 1, at + needles[index].length));
  };
  return hits[0].some(at => from(1, at + needles[0].length));
}

export interface Entry { role: string; name: string }

/** Waymark snapshot roles (tag, input type or explicit role) as ARIA roles. */
export function l0AriaRole(role: string): string {
  const r = role.toLowerCase();
  if (r === 'a') return 'link';
  if (['button', 'submit', 'reset', 'image', 'file', 'summary'].includes(r)) return 'button';
  if (r === 'select') return 'combobox';
  if (r === 'textarea') return 'textbox';
  if (r === 'search') return 'searchbox';
  if (r === 'number') return 'spinbutton';
  if (r === 'range') return 'slider';
  if (['text', 'email', 'tel', 'url', 'password', 'date', 'datetime-local', 'month', 'week', 'time', 'color'].includes(r)) return 'textbox';
  return r;
}

const ROLE_CLASSES: Record<string, string[]> = {
  textbox: ['textbox', 'searchbox', 'spinbutton'],
  combobox: ['combobox', 'listbox'],
};
export function roleCompatible(targetRole: string, entryRole: string): boolean {
  return (ROLE_CLASSES[targetRole] ?? [targetRole]).includes(entryRole);
}

export function matchingEntries(entries: Entry[], target: Pick<Target, 'role' | 'name'>): Entry[] {
  const name = normalizeNeedle(target.name);
  return entries.filter(entry => roleCompatible(target.role, entry.role) && containsWord(collapse(entry.name).trim(), name));
}

export interface TruthResult {
  facts: { retained: number; total: number; missing: string[] };
  options: Array<{ id: string; mounted_retained: number; mounted_total: number; not_mounted_retained: number; not_mounted_total: number; missing: string[] }>;
  masking: { misses: number; total: number; leaked: string[] };
  operability?: { operable: number; total: number; unique: number; detail: Array<{ id: string; matches: number }> };
  hidden_exposed?: { exposed: number; total: number; ids: string[] };
}

/** Check one representation. `entries` (ARIA roles) only for representations that hand out actionable handles. */
export function checkRepresentation(text: string, truth: GroundTruth, entries?: Entry[]): TruthResult {
  const hay = normalizeHaystack(text);
  const missingFacts = truth.facts.filter(fact => !chainFound(hay, fact.parts)).map(fact => fact.id);
  const options = truth.option_lists.map(list => {
    const kept = (labels: string[]) => labels.filter(label => chainFound(hay, [list.list_name, label], OPTION_WINDOW));
    const mounted = kept(list.mounted), notMounted = kept(list.not_mounted);
    return {
      id: list.id, mounted_retained: mounted.length, mounted_total: list.mounted.length,
      not_mounted_retained: notMounted.length, not_mounted_total: list.not_mounted.length,
      missing: [...list.mounted, ...list.not_mounted].filter(label => !mounted.includes(label) && !notMounted.includes(label))
    };
  });
  const leaked = truth.sensitive.filter(item => containsWord(hay, normalizeNeedle(item.value))).map(item => item.id);
  const result: TruthResult = {
    facts: { retained: truth.facts.length - missingFacts.length, total: truth.facts.length, missing: missingFacts },
    options,
    masking: { misses: leaked.length, total: truth.sensitive.length, leaked },
  };
  if (entries) {
    const detail = truth.targets.map(target => ({ id: target.id, matches: matchingEntries(entries, target).length }));
    const exposed = truth.hidden_controls.filter(control => matchingEntries(entries, control).length > 0).map(control => control.id);
    result.operability = { operable: detail.filter(d => d.matches > 0).length, total: detail.length, unique: detail.filter(d => d.matches === 1).length, detail };
    result.hidden_exposed = { exposed: exposed.length, total: truth.hidden_controls.length, ids: exposed };
  }
  return result;
}
