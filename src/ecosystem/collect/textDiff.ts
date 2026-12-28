/**
 * What changed in the text of a page (#330), line by line, as Waymark reads it: Markdown, with `#` before headings. The
 * time since something was written moves by itself and is no change. A number that is another one each time is found out by
 * looking (countersIn), as nobody can tell a count of readers from a limit that was lowered by the words beside it.
 */
export interface TextChange { /** The heading it stands under. */ where: string; before: string; after: string }

const MOVES = [
  // 3 小时前, 3 時間前, 3시간 전. Another word right behind it makes it a rule and no time: 入住 1 天前取消.
  /(?<!\d)\d{1,4}\s*(?:秒|分钟|分鐘|分|小时|小時|時間|天|日|周|週|週間|个月|個月|か月|ヶ月|年)前(?:(?=更新|发布|發布|发表|發表|回复|回覆|编辑|編輯|来自|來自|投稿)|(?!\p{Script=Han}))/gu,
  /(?<!\d)\d{1,4}\s*(?:초|분|시간|일|주|개월|년)\s*전(?!\p{L})/gu,
  /(?<![\p{L}\d])(?:\d{1,4}|an?)\s*(?:seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?)\s+ago(?!\p{L})/giu,
  /(?<!\p{L})(?:vor|il y a|hace|há|hà)\s+(?:\d{1,4}|einer?|einem|une?|una?|uma?)\s+(?:Sekunden?|Minuten?|Stunden?|Tag(?:en)?|Wochen?|Monat(?:en)?|Jahr(?:en)?|secondes?|minutes?|heures?|jours?|semaines?|mois|ans?|segundos?|minutos?|horas?|d[ií]as?|semanas?|mes(?:es)?|años?|anos?|mês)(?!\p{L})/giu,
  /(?<!\p{L})(?:刚刚|剛剛|たった今|방금|just now|gerade eben|à l['’]instant|ahora mismo|agora mesmo)(?!\p{L})/giu
];
const still = (line: string) => /\d|刚|剛|今|방|now|eben|instant|ago|vor|hace/iu.test(line) ? MOVES.reduce((text, moving) => text.replace(moving, '~'), line) : line;
/** Without the numbers of a list, which all change with one item more, and without lines that say nothing, such as the rule of a table. */
const linesOf = (text: string) => text.split('\n').map(line => line.replace(/\s+/g, ' ').trim().replace(/^(?:[-*+]|\d+\.) (?=\S)/, '')).filter(line => /[\p{L}\p{N}]/u.test(line));
const numberless = (line: string) => still(line).replace(/\d[\d.,:]*/g, '#');
/** So many looks have to show another number each before it is taken for a counter. A version or a price does not move that often. */
export const COUNTER_LOOKS = 4;
/** The lines that are the same but for their numbers at each of these looks, and had others each time. None where a line is there twice. */
export function countersIn(looks: readonly string[]): Set<string> {
  if (looks.length < COUNTER_LOOKS) return new Set();
  const seen = looks.map(text => {
    const lines = new Map<string, string | undefined>();
    for (const line of linesOf(text)) { const key = numberless(line); if (key.includes('#')) lines.set(key, lines.has(key) ? undefined : line); }
    return lines;
  });
  return new Set([...seen[0].keys()].filter(key => { const said = seen.map(lines => lines.get(key)); return said.every(Boolean) && new Set(said).size === said.length; }));
}
const levelOf = (line: string) => /^(#{1,6})\s/.exec(line)?.[1].length ?? 0;
const plain = (line: string) => line.replace(/^#{1,6}\s+/, '').replace(/[*_`]+/g, '').trim();
const wordy = (text: string) => plain(text).toLowerCase().replace(/\s+/g, '');

/** From the line that has this heading to the next heading of its rank; undefined where no line has it. */
function sectionOf(lines: string[], heading: string): string[] | undefined {
  const wanted = wordy(heading);
  if (!wanted) return undefined;
  // A navigation link or table of contents often repeats the heading before the section itself.
  let at = -1, best = 0;
  for (const [index, line] of lines.entries()) {
    const name = wordy(line);
    if (!name.includes(wanted)) continue;
    const rank = (levelOf(line) ? 2 : 0) + (name === wanted ? 2 : 1);
    if (rank > best) { at = index; best = rank; }
    if (best === 4) break;
  }
  if (at < 0) return undefined;
  const level = levelOf(lines[at]) || 6, end = lines.findIndex((line, i) => i > at && levelOf(line) > 0 && levelOf(line) <= level);
  return lines.slice(at, end < 0 ? undefined : end);
}
/** The part of a text under a heading: how the page writes that heading, and what stands there. */
export function partOf(text: string, heading: string): { heading: string; text: string } | undefined {
  const lines = sectionOf(linesOf(text), heading);
  return lines && { heading: plain(lines[0]), text: lines.map(plain).join('\n') };
}

/** Beyond this the lines are only looked for on the other side, wherever they stand there. */
const MOST_CELLS = 25_000_000;
/** The lines both have, in order, as pairs of places. */
function common(a: string[], b: string[]): Array<[number, number]> {
  let from = 0, endA = a.length, endB = b.length;
  while (from < endA && from < endB && a[from] === b[from]) from++;
  while (endA > from && endB > from && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const pairs: Array<[number, number]> = Array.from({ length: from }, (_, i) => [i, i]), rows = endA - from, columns = endB - from;
  if (rows && columns && rows * columns <= MOST_CELLS) {
    const lengths = Array.from({ length: rows + 1 }, () => new Uint16Array(columns + 1));
    for (let i = rows - 1; i >= 0; i--) for (let j = columns - 1; j >= 0; j--) lengths[i][j] = a[from + i] === b[from + j] ? lengths[i + 1][j + 1] + 1 : Math.max(lengths[i + 1][j], lengths[i][j + 1]);
    for (let i = 0, j = 0; i < rows && j < columns;) {
      if (a[from + i] === b[from + j]) { pairs.push([from + i, from + j]); i++; j++; } else if (lengths[i + 1][j] >= lengths[i][j + 1]) i++; else j++;
    }
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) pairs.push([i, j]);
  return pairs;
}

const pieces = (text: string): ReadonlySet<string> => new Set(text.toLowerCase().match(/[\p{Script=Han}]|[\p{L}\p{N}]+/gu) ?? []);
function alike(one: ReadonlySet<string>, two: ReadonlySet<string>): number {
  const [few, many] = one.size <= two.size ? [one, two] : [two, one];
  let both = 0;
  for (const piece of few) if (many.has(piece)) both++;
  return both / Math.max(1, few.size);
}

/** Only where two long lines differ, with a few words before. */
const LEAD = 12;
function focus(before: string, after: string): [string, string] {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  const from = start > LEAD * 2 ? start - LEAD : 0;
  return [`${from ? '…' : ''}${before.slice(from)}`, `${from ? '…' : ''}${after.slice(from)}`];
}

/** Beyond this a text was written anew, and nobody asks which of its lines came from which. */
const MOST_PAIRS = 40_000;
/** Lines that went and lines that came at one place: those that say nearly the same are one change. */
function paired(gone: string[], came: string[]): Array<[string, string]> {
  if (gone.length * came.length > MOST_PAIRS) return [...gone.map((line): [string, string] => [line, '']), ...came.map((line): [string, string] => ['', line])];
  const left = came.map(line => ({ line, has: pieces(line) })), changes: Array<[string, string]> = [];
  for (const line of gone) {
    const has = pieces(line), at = gone.length === 1 && left.length === 1 ? 0 : left.findIndex(other => alike(has, other.has) >= 0.5);
    changes.push(at < 0 ? [line, ''] : focus(line, left.splice(at, 1)[0].line));
  }
  return [...changes, ...left.map(({ line }): [string, string] => ['', line])];
}

/** `heading`: only what stands under it, where both have it. `counters`: lines whose numbers are no news (countersIn). */
export function diffText(before: string, after: string, heading?: string, counters: ReadonlySet<string> = new Set()): TextChange[] {
  const same = (line: string) => { const key = counters.size ? numberless(line) : ''; return counters.has(key) ? key : still(line); };
  const [a, b] = [linesOf(before), linesOf(after)], parts = heading ? [sectionOf(a, heading), sectionOf(b, heading)] : [], [was, now] = parts[0] && parts[1] ? parts as [string[], string[]] : [a, b];
  const pairs = common(was.map(same), now.map(same)), changes: TextChange[] = [];
  const [inNow, inWas] = pairs.length ? [] : [new Set(now.map(same)), new Set(was.map(same))];
  let i = 0, j = 0, head = '';
  for (const [nextI, nextJ] of [...pairs, [was.length, now.length] as [number, number]]) {
    head = now.slice(j, nextJ).findLast(line => levelOf(line) > 0) ?? head;
    const where = plain(head);
    // Lines without a common one between them: a text that was made anew, or one too long to go through. What moved is no change.
    const gone = was.slice(i, nextI).filter(line => !inNow?.has(same(line))), came = now.slice(j, nextJ).filter(line => !inWas?.has(same(line)));
    for (const [old, fresh] of paired(gone.map(plain), came.map(plain))) if (old !== fresh) changes.push({ where, before: old, after: fresh });
    if (nextJ < now.length && levelOf(now[nextJ]) > 0) head = now[nextJ];
    [i, j] = [nextI + 1, nextJ + 1];
  }
  return changes;
}
