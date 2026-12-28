/**
 * What a package from somebody else may ask for at most (#220). The formats themselves (manifest.ts, recipe.ts,
 * sitePack.ts, uiSlots.ts) say what a package looks like and set no ceiling: how much work a recipe does is up to whoever
 * wrote it, and one's own recipe may do as much as one likes. A stranger's runs with the same sign-ins, so it is held to
 * the numbers below, each with the reason a person reads when a package is refused. They are no settings on purpose:
 * whoever wants to lift one takes the package over as their own, which means that they have read it. How long a list a
 * person gives to a recipe is not among them: that is the person's own doing.
 *
 * One's own are the packages Waymark makes on this computer: saved step sequences, and what is in the folder
 * recipes/local (src/ecosystem/plaza/sources.ts).
 */
export interface ForeignLimit {
  most: number;
  /** What there are too many of, after the number. */
  of: string;
  /** Where in the manifest, by its dotted path. Lists count their entries; a number is compared as it is. */
  at: RegExp;
  why: string;
}

const MINUTE = 60_000;
/** A manifest as text. It bounds everything that has no line of its own below: steps, conditions, names, notes. */
export const MAX_MANIFEST_CHARS = 512 * 1024;
const LONG_MANIFEST = 'Waymark reads, hashes and shows every package on offer whenever the list is opened';

export const FOREIGN_LIMITS: readonly ForeignLimit[] = [
  { most: 40, of: 'permissions', at: /^permissions$/, why: 'you read each one before you allow it' },
  { most: 20, of: 'sites', at: /^(?:automation\.recipe|sitePack)\.origins$/, why: 'each is a site it may open with your sign-ins, and you read them before you allow them' },
  { most: 16, of: 'parts of a command', at: /^capability\.command$/, why: 'you read the whole command before you allow it to run' },
  { most: 50, of: 'files', at: /^files$/, why: 'every file is read and hashed whenever the list of packages is opened' },
  { most: 2 * MINUTE, of: 'milliseconds', at: /^capability\.timeoutMs$/, why: 'every action that uses the provider waits for it that long' },
  { most: 8, of: 'cards', at: /^ui$/, why: 'they share one page of the console with everything else' },
  { most: 12, of: 'fields', at: /^ui\.\d+\.form\.fields$/, why: 'a card has to fit on one page of the console' },
  { most: 200, of: 'steps', at: /^automation\.steps$/, why: 'they run one after another with your sign-ins, without a limit of time as the phases of a recipe have it' },
  { most: 20, of: 'phases', at: /^automation\.recipe\.phases$/, why: 'each may hold the profile for all of its time, and nobody else can use it meanwhile' },
  { most: 30 * MINUTE, of: 'milliseconds for one phase', at: /^automation\.recipe\.phases\.\d+\.budgetMs$/, why: 'it holds the profile for that long, and nobody else can use it meanwhile' },
  { most: 40, of: 'checks', at: /^automation\.recipe\.checks$/, why: 'each one that fails keeps a picture of the page' },
  { most: 20, of: 'rounds of a repeat', at: /^automation\.recipe\.phases\.\d+\.(?:.*\.)?(?<!\.expect\.)times$/, why: 'every round acts on the site again, with your sign-in' },
  { most: 2000, of: 'rows of a list', at: /^automation\.recipe\.phases\.\d+\.(?:.*\.)?max$/, why: 'they are all held in memory and kept with the run' },
  { most: 8, of: 'routes for one purpose', at: /^sitePack\.purposes\..+\.routes$/, why: 'when the site refuses one, the next is one more visit to it' }
];

/** Where a package brings a regular expression along. */
const PATTERN_AT = /^(?:automation\.recipe|sitePack)\.(?:.*\.)?(?:match|at|pattern|when\.[^.]+)$/;
/** More than once, and a number of times that is not fixed. */
const AGAIN = /^(?:[*+]|\{(?![01]\}|[01]?,1\})\d*,?\d*\})/, VARIES = /^(?:[*+]|\{(?![01]?,1\})\d*,\d*\})/;
const PATTERN_TOKEN = /\\.|\[(?:\\.|[^\]\\])*\]|[()]|[*+?]\??|\{\d*,?\d*\}\??|[^]/gu;
/**
 * Whether a repeat stands inside a repeat, as in `(a+)+$`. On a text that fits nearly, the ways to divide it between the
 * two double with each letter, and all of Waymark stands still until every one has been tried.
 */
export function repeatsWithinRepeat(pattern: string): boolean {
  // For each bracket that is open, whether something in it repeats; `before`: the same of the bracket that has just been closed.
  const open = [false];
  let before = false;
  for (const [token] of pattern.matchAll(PATTERN_TOKEN)) {
    if (before && AGAIN.test(token)) return true;
    if (token === '(') open.push(false);
    before = token === ')' && open.length > 1 ? open.pop()! : false;
    if (before || VARIES.test(token)) open[open.length - 1] = true;
  }
  return false;
}

const YOURS = 'A package of your own has no such limit: once you have read this one, a copy of it in the folder recipes/local counts as yours (docs/plaza.md).';
const size = (value: unknown): number | undefined => Array.isArray(value) ? value.length : typeof value === 'number' ? value : undefined;

/** What a package asks for beyond the limits, in words, with the reason of each. `manifest` has the shape of the format already. */
export function beyondForeignLimits(manifest: object): string[] {
  const found: string[] = [], chars = JSON.stringify(manifest).length;
  if (chars > MAX_MANIFEST_CHARS) return [`the manifest has ${chars} characters, and one from somebody else may have ${MAX_MANIFEST_CHARS}: ${LONG_MANIFEST}. ${YOURS}`];
  const look = (value: unknown, path: string): void => {
    const count = size(value), limit = count === undefined ? undefined : FOREIGN_LIMITS.find(({ at, most }) => count > most && at.test(path));
    if (limit) found.push(`${path}: ${count} ${limit.of}, and a package from somebody else may have ${limit.most}: ${limit.why}`);
    if (typeof value === 'string' && PATTERN_AT.test(path) && repeatsWithinRepeat(value)) found.push(`${path}: a repeat within a repeat, and the pattern of a package from somebody else may have none: on some texts it would take longer than anybody waits, and Waymark stands still meanwhile`);
    if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) look(inner, path ? `${path}.${key}` : key);
  };
  look(manifest, '');
  return found.length ? [`${found.join('; ')}. ${YOURS}`] : [];
}
