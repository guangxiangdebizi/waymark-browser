import { cardName } from '../../core/gpuFamilies.js';
import { hostMatches } from '../../profiles.js';
import { entropy, piecesOf, type Piece } from './decode.js';
import { isRefused } from './query.js';
import { readBody } from './read.js';
import { hasBody, type ExchangeRow, type NetRow, type ReadsRow, type ShownDevice, type VisitRow } from './rows.js';

/** A value of this device and the ways a site may write it. */
interface Known { what: string; is(piece: Piece): boolean }

const words = (text: string) => text.toLowerCase();
/** What to look for, from what the visit was shown. Numbers alone prove nothing, so they count together or under a name that says what they are. */
export function knownValues(device: ShownDevice = {}): Known[] {
  const known: Known[] = [], add = (what: string, ...forms: Array<string | undefined>) => {
    const list = forms.filter((form): form is string => Boolean(form) && form!.length >= 4).map(words);
    if (list.length) known.push({ what, is: piece => { const text = words(piece.text); return list.some(form => text.includes(form)); } });
  };
  add('userAgent', device.userAgent);
  // "ANGLE (NVIDIA, NVIDIA GeForce RTX 5070 (0x00002C02) Direct3D11 …)": the model in the middle is what sites keep.
  add('graphics card', device.gpu, cardName(device.gpu));
  add('time zone', device.timezone);
  add('exit address', device.ip);
  add('languages', device.languages?.join(','), device.languages && JSON.stringify(device.languages));
  const [, width, height] = /^(\d+)x(\d+)/.exec(device.screen ?? '') ?? [];
  if (width) known.push({ what: 'screen', is: ({ text, path }) => new RegExp(`(?<!\\d)${width}\\D{1,3}${height}(?!\\d)`).test(text) || text === width && /width|\bsw\b|screen|(?:^|\.)w$/i.test(path) });
  if (device.cores) known.push({ what: 'cores', is: ({ text, path }) => text === String(device.cores) && /concurren|cores?\b|cpu/i.test(path) });
  if (device.memoryGb) known.push({ what: 'memory', is: ({ text, path }) => text === String(device.memoryGb) && /memory|\bram\b/i.test(path) });
  return known;
}

export interface Match { what: string; to: string; in: string; through?: string[]; times: number }
export interface Receiver { to: string; times: number; sentBytes: number; form: 'readable' | 'unreadable' | 'mixed' | 'none'; fields?: string[]; by?: string[] }
export interface SiteReport {
  site: string; visits: number; requests: number; receivers: Receiver[];
  refused: Array<{ to: string; status?: number; error?: string; times: number; answer?: string }>;
  /** Values of this device that were found in what was sent. */
  shown: Match[];
  /** What scripts read, where the reads of the profile were recorded. */
  reads?: Array<{ by: string; read: Record<string, number>; listens?: string[] }>;
  notes: string[];
}

/** `host/path` without what changes from call to call. */
export function endpoint(url: string): string {
  try {
    const { host, pathname } = new URL(url);
    return host + pathname.split('/').map(part => /^\d+$/.test(part) || /^[0-9a-f-]{16,}$/i.test(part) || /^\*\*\*/.test(part) ? ':id' : part).join('/');
  } catch { return url.slice(0, 100); }
}
const group = <T>(list: T[], by: (item: T) => string): Map<string, T[]> => { const all = new Map<string, T[]>(); for (const item of list) { const key = by(item), same = all.get(key); if (same) same.push(item); else all.set(key, [item]); } return all; };
/** `a.3.b` and `a.4.b` are one field. */
const fieldName = (path: string) => path.replace(/(^|\.)\d+(?=\.|$)/g, '$1*');

interface Read { row: ExchangeRow; pieces: Piece[]; bytes?: Buffer }
async function read(root: string, row: ExchangeRow): Promise<Read> {
  const bytes = hasBody(row.body) ? await readBody(root, row.body) : undefined;
  return { row, bytes, pieces: bytes ? piecesOf(bytes) : [] };
}

function receiver(to: string, sent: Read[]): Receiver {
  const bodies = sent.filter(item => item.row.body?.size), open = bodies.filter(item => item.pieces.some(piece => piece.path)), closed = bodies.filter(item => item.bytes && !item.pieces.length || unreadable(item));
  const fields = [...new Set(open.flatMap(item => item.pieces.map(piece => fieldName(piece.path))).filter(Boolean))], by = [...new Set(sent.map(item => item.row.by).filter((script): script is string => Boolean(script)))];
  return {
    to, times: sent.length, sentBytes: bodies.reduce((sum, item) => sum + item.row.body!.size, 0),
    form: !bodies.length ? 'none' : closed.length === bodies.length ? 'unreadable' : closed.length ? 'mixed' : 'readable',
    ...(fields.length ? { fields: fields.slice(0, 60) } : {}), ...(by.length ? { by: by.slice(0, 5) } : {})
  };
}
/** Ciphertext written as text is one long value of random letters. */
function unreadable({ pieces, bytes }: Read): boolean {
  if (!bytes || bytes.length < 64) return false;
  const largest = pieces.reduce((max, piece) => piece.text.length > max.length ? piece.text : max, '');
  return pieces.length > 0 && largest.length > bytes.length * 0.8 && !/\s/.test(largest) && entropy(Buffer.from(largest)) > 5;
}

function matches(sent: Read[], known: Known[]): Match[] {
  const found = new Map<string, Match>();
  const look = (what: string, to: string, where: string, through: string[]) => {
    const key = [what, to, where, through].join('\n'), same = found.get(key);
    if (same) same.times++; else found.set(key, { what, to, in: where, ...(through.length ? { through } : {}), times: 1 });
  };
  for (const { row, pieces } of sent) {
    const to = endpoint(row.url);
    const address = piecesOf(row.url.split('?')[1] ?? '');
    for (const { what, is } of known) {
      for (const piece of pieces) if (is(piece)) look(what, to, piece.path ? `body ${fieldName(piece.path)}` : 'body', piece.through);
      for (const piece of address) if (is(piece)) look(what, to, `address ${piece.path}`, piece.through);
      // Every request has the User-Agent and the languages in its headers; that is no news.
      for (const [name, value] of Object.entries(row.sent ?? {})) if (!/^(?:user-agent|accept-language|referer)$/i.test(name) && is({ path: name, text: value, through: [] })) look(what, to, `header ${name}`, []);
    }
  }
  return [...found.values()].sort((a, b) => b.times - a.times);
}

function readsOf(rows: ReadsRow[]): SiteReport['reads'] {
  const scripts = new Map<string, { read: Record<string, number>; listens: Set<string> }>();
  for (const { reads } of rows) for (const { what, by, n } of reads) {
    const script = scripts.get(by) ?? { read: {}, listens: new Set<string>() };
    if (what.startsWith('listen ')) script.listens.add(what.slice(7)); else script.read[what] = (script.read[what] ?? 0) + n;
    scripts.set(by, script);
  }
  return [...scripts].map(([by, { read, listens }]) => ({ by: by || '(inline or unknown)', read: Object.fromEntries(Object.entries(read).sort((a, b) => b[1] - a[1])), ...(listens.size ? { listens: [...listens].sort() } : {}) }))
    .sort((a, b) => Object.keys(b.read).length - Object.keys(a.read).length).slice(0, 20);
}

/** The visits to a site and all they caused, third parties included. */
export function visitsTo(rows: NetRow[], site: string): NetRow[] {
  const pattern = site.toLowerCase().replace(/^https?:\/\//, '').split('/')[0].replace(/:\d+$/, '');
  const at = new Set(rows.filter((row): row is VisitRow => row.k === 'v' && matchesSite(row.url, pattern)).map(row => row.id));
  return rows.filter(row => row.visit !== undefined && at.has(row.visit));
}
function matchesSite(url: string, pattern: string): boolean { try { const host = new URL(url).hostname; return hostMatches(pattern, host) || host.endsWith(`.${pattern}`); } catch { return false; } }

/** What a site was sent and what it asked of the browser, from the rows of its visits. */
export async function siteReport(root: string, site: string, rows: NetRow[]): Promise<SiteReport> {
  const exchanges = rows.filter((row): row is ExchangeRow => row.k === 'x'), visits = rows.filter((row): row is VisitRow => row.k === 'v');
  const dynamic = exchanges.filter(row => row.body || row.sent), sent: Read[] = [];
  for (const row of dynamic) sent.push(await read(root, row));
  const receivers = [...group(sent.filter(item => item.row.method !== 'GET' || item.row.type === 'WebSocket'), item => endpoint(item.row.url))].map(([to, list]) => receiver(to, list)).sort((a, b) => b.sentBytes - a.sentBytes);
  const devices = new Map(visits.map(visit => [JSON.stringify(visit.device ?? {}), visit.device ?? {}]));
  const shown = [...devices.values()].flatMap(device => matches(sent.filter(item => JSON.stringify(visits.find(visit => visit.id === item.row.visit)?.device ?? {}) === JSON.stringify(device)), knownValues(device)));
  const refused = await Promise.all([...group(exchanges.filter(isRefused), row => `${endpoint(row.url)} ${row.status ?? row.error}`)].slice(0, 30).map(async ([, list]) => {
    const first = list.find(row => hasBody(row.answer)), said = first && hasBody(first.answer) && first.answer.text ? (await readBody(root, first.answer))?.toString('utf8') : undefined;
    return { to: endpoint(list[0].url), ...(list[0].status !== undefined ? { status: list[0].status } : {}), ...(list[0].error ? { error: list[0].error } : {}), times: list.length, ...(said ? { answer: said.slice(0, 300) } : {}) };
  }));
  const reads = readsOf(rows.filter((row): row is ReadsRow => row.k === 'r'));
  const closed = receivers.filter(item => item.form === 'unreadable' || item.form === 'mixed');
  return {
    site, visits: visits.length, requests: exchanges.length, receivers: receivers.slice(0, 40), refused, shown: shown.slice(0, 80), ...(reads?.length ? { reads } : {}),
    notes: [
      ...(closed.length ? [`${closed.length} of ${receivers.length} addresses got data that cannot be read (${closed.slice(0, 3).map(item => item.to).join(', ')}). What is in it cannot be told from the traffic.`] : []),
      ...(!reads?.length ? ['What scripts read from the browser was not recorded for these visits. It can be, in an anonymous profile: audit {action: "keep", profile, reads: true}, then open the page again.'] : []),
      'Not visible from here: the TLS and HTTP/2 fingerprint, the reputation of the exit address, and what the site knows from before.'
    ]
  };
}

/** What two sets of visits differ in. One visit against another is no rule: the counts are part of the answer. */
export async function compareVisits(root: string, a: NetRow[], b: NetRow[]) {
  const [one, two] = await Promise.all([siteReport(root, 'a', a), siteReport(root, 'b', b)]);
  const statuses = (rows: NetRow[]) => { const all = new Map<string, Set<string>>(); for (const row of rows) if (row.k === 'x') { const to = endpoint(row.url), set = all.get(to) ?? new Set(); set.add(String(row.status ?? row.error ?? 'open')); all.set(to, set); } return all; };
  const sa = statuses(a), sb = statuses(b), say = (set?: Set<string>) => set ? [...set].sort().join(',') : 'not called';
  const fields = (report: SiteReport) => new Set(report.receivers.flatMap(item => (item.fields ?? []).map(field => `${item.to} ${field}`)));
  const fa = fields(one), fb = fields(two), readBy = (report: SiteReport) => new Set((report.reads ?? []).flatMap(item => Object.keys(item.read)));
  const ra = readBy(one), rb = readBy(two), only = (x: Set<string>, y: Set<string>) => [...x].filter(item => !y.has(item)).slice(0, 60);
  return {
    visits: { a: one.visits, b: two.visits },
    answers: [...new Set([...sa.keys(), ...sb.keys()])].filter(to => say(sa.get(to)) !== say(sb.get(to))).map(to => ({ to, a: say(sa.get(to)), b: say(sb.get(to)) })).slice(0, 60),
    fieldsOnlyIn: { a: only(fa, fb), b: only(fb, fa) }, ...(ra.size || rb.size ? { readsOnlyIn: { a: only(ra, rb), b: only(rb, ra) } } : {}),
    note: one.visits < 3 || two.visits < 3 ? 'With fewer than three visits on a side, a difference may be chance.' : undefined
  };
}
