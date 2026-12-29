/**
 * Names of files as people write them for a program: `*.xlsx`, `report-??.csv`, `*.{jpg,png}`, or several with commas or
 * semicolons between them. With `**` and a slash in front it looks into the folders below as well. Capital letters make
 * no difference, as on Windows and as for the names that cameras give. As in a shell, `*` leaves out names that begin
 * with a dot.
 */
export interface NamePattern { /** Some of it is about the folders below. */ deep: boolean; fits(name: string, below?: boolean): boolean }

/** The commas inside braces part nothing. */
const partsOf = (text: string): string[] => text.split(/[,;，；](?![^{}]*\})/).map(part => part.trim()).filter(Boolean);
const PART = /^(?:\*\*\/)?[^\\/:"<>|\p{Cc}{}]*(?:\{[^\\/:"<>|\p{Cc}{}]*\}[^\\/:"<>|\p{Cc}{}]*)*$/u, BELOW = '**/';

export function isPattern(text: string): boolean {
  const parts = partsOf(text);
  return parts.length > 0 && parts.every(part => part !== BELOW && PART.test(part));
}

function expressionOf(part: string): RegExp {
  let inside = false;
  const signs: Record<string, () => string> = { '*': () => '.*', '?': () => '.', '{': () => { inside = true; return '(?:'; }, '}': () => { inside = false; return ')'; }, ',': () => inside ? '|' : ',' };
  const text = part.replace(/\*+/g, '*').replace(/[*?{},]|[.+^$()|[\]]/g, sign => signs[sign]?.() ?? `\\${sign}`);
  return new RegExp(`^${/^[*?{]/.test(part) ? '(?!\\.)' : ''}${text}$`, 'isu');
}

export function patternOf(text = '*'): NamePattern {
  const parts = partsOf(text).map(part => ({ below: part.startsWith(BELOW), names: expressionOf(part.startsWith(BELOW) ? part.slice(BELOW.length) : part) }));
  return { deep: parts.some(({ below }) => below), fits: (name, below = false) => parts.some(part => (!below || part.below) && part.names.test(name)) };
}
