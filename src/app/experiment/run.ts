import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { runtimeBuildInfo } from '../../core/buildInfo.js';
import { bend, keyTimes, ways, type ProbeEvent } from './detector.js';
import { removed, startInstance, type Instance } from './instance.js';
import { conditionsOf, schedule, settingsOf, type Matrix, type Run, type Skipped } from './matrix.js';
import { probeSite, type Received } from './site.js';
import { checkTarget, type Target } from './target.js';

export interface Outcome {
  challenge: boolean;
  /** Status codes of the site's answers and how often each came. */
  statuses: Record<string, number>;
  /** What refused requests said, from the network record; from the site itself where that is off. */
  refused: Array<{ url: string; status?: number; said?: string }>;
  signs?: string[];
  /** Who Waymark had the check left to. */
  check?: string;
  input?: { hash: string; events: number; points: number; bendPx: number; keyHeldMs: number; keySpreadMs: number };
  look?: Record<string, unknown>;
}
export interface ResultRow {
  v: 1; experiment: string; at: string; ms: number; order: number; repeat: number; seed: number;
  condition: string; changed: Record<string, string>; factors: Record<string, string>;
  release: string; engine?: string; exit: string; target: string; outcome?: Outcome; failed?: string;
}

export interface ExperimentOptions { matrix: Matrix & { target?: Target }; repeat: number; seed: number; file: string; /** How many Waymarks at once. */ parallel?: number; say?: (line: string) => void; only?: (run: Run) => boolean }

const TEXT = 'hello lab';
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** What was put into the page, without the time it took: the same seed has to give the same. */
export function inputSequence(events: ProbeEvent[]): unknown[] {
  return events.filter(([type]) => ['pointermove', 'pointerdown', 'pointerup', 'keydown', 'keyup'].includes(type))
    .map(([type, , a, b]) => type.startsWith('key') ? [type, a] : [type, Math.round(Number(a) * 10) / 10, Math.round(Number(b) * 10) / 10]);
}

function inputOf(events: ProbeEvent[]): Outcome['input'] {
  const sequence = inputSequence(events), { held } = keyTimes(events), long = ways(events).filter(points => points.length >= 3), mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / (list.length || 1), average = mean(held);
  return {
    hash: hash(sequence), events: events.length, points: events.filter(([type]) => type === 'pointermove').length, bendPx: Math.round(mean(long.map(bend)) * 10) / 10,
    keyHeldMs: Math.round(average * 10) / 10, keySpreadMs: Math.round(Math.sqrt(mean(held.map(ms => (ms - average) ** 2))) * 10) / 10
  };
}

/** A person's short visit: look, click into a field, type, tick a box, send. */
async function visitProbe(waymark: Instance, site: Awaited<ReturnType<typeof probeSite>>, run: string): Promise<{ seen: Received; check?: string }> {
  const { id } = await waymark.call('tabs', { action: 'new', url: `${site.url}/probe?run=${run}`, profile: 'lab' });
  const page = id as number, { refs } = await waymark.call('snapshot', { page }) as { refs: Record<string, { ref: string; role: string; name: string }> };
  const ref = (role: string) => Object.values(refs).find(item => item.role === role)?.ref ?? (() => { throw new Error(`The test page shows no ${role}: ${JSON.stringify(refs).slice(0, 300)}`); })();
  await waymark.call('act', { page, kind: 'type', ref: ref('text'), value: TEXT, changes: false });
  await waymark.call('act', { page, kind: 'click', ref: ref('checkbox'), changes: false });
  await waymark.call('act', { page, kind: 'click', ref: ref('button'), changes: false });
  let seen: Received | undefined;
  for (const until = Date.now() + 15_000; !(seen = site.visit(run)); await new Promise(done => setTimeout(done, 100))) if (Date.now() > until) throw new Error('The test page sent nothing within 15 s.');
  const wall = await waymark.call('navigate', { page, url: `${site.url}/wall?run=${run}-wall` }) as { challenge?: { status?: string } };
  return { seen, ...(wall.challenge?.status ? { check: wall.challenge.status } : {}) };
}

interface Requests { total: number; requests: Array<{ id: string; url: string; status?: number }> }
/** Status codes and what refused requests said, from the network record. */
async function recorded(waymark: Instance): Promise<Pick<Outcome, 'statuses' | 'refused'>> {
  const { requests = [] } = await waymark.api('/api/requests', { action: 'requests', profile: 'lab', limit: 500 }) as Partial<Requests>, statuses: Record<string, number> = {}, refused: Outcome['refused'] = [];
  for (const { id, url, status } of requests) {
    if (status !== undefined) statuses[status] = (statuses[status] ?? 0) + 1;
    if ((status ?? 0) < 400 || refused.length >= 10 || /favicon/.test(url)) continue;
    const { answer } = await waymark.api('/api/requests', { action: 'request', id }) as { answer?: { text?: string } };
    refused.push({ url: url.split('?')[0], status, ...(answer?.text ? { said: answer.text.slice(0, 500) } : {}) });
  }
  return { statuses, refused };
}

async function engineOf(waymark: Instance): Promise<string | undefined> {
  const events = await waymark.call('audit', { action: 'list', limit: 200 }).catch(() => []) as Array<{ detail?: Record<string, any> }>;
  for (const { detail } of events) if (typeof detail?.engineChrome === 'string') return `${detail.engine ?? ''} ${detail.engineChrome}`.trim();
  return undefined;
}

async function visitTarget(waymark: Instance, target: Target): Promise<Outcome> {
  const { id } = await waymark.call('tabs', { action: 'new', url: target.url, profile: 'lab', keepOnError: true });
  await waymark.call('wait', { page: id, ms: 6000 });
  const read = await waymark.call('read', { page: id, limit: 500 }) as { challenge?: { status?: string } };
  return { ...await recorded(waymark), challenge: Boolean(read.challenge), ...(read.challenge?.status ? { check: read.challenge.status } : {}) };
}

async function once(run: Run, options: ExperimentOptions, site: Awaited<ReturnType<typeof probeSite>>, started: string): Promise<ResultRow> {
  const { matrix } = options, { condition } = run, { factors } = condition, begin = Date.now(), name = `${run.order}`;
  const { release, ...switches } = factors;
  const row: ResultRow = {
    v: 1, experiment: `${matrix.name}-${started}`, at: new Date(begin).toISOString(), ms: 0, order: run.order, repeat: run.repeat, seed: run.seed, condition: condition.label, changed: condition.changed, factors,
    release: release === 'this' ? runtimeBuildInfo().version : release, exit: matrix.target ? 'direct' : 'none, this computer only', target: matrix.target?.url ?? 'test site'
  };
  let waymark: Instance | undefined;
  try {
    waymark = await startInstance(settingsOf(factors), { factors: switches, seed: run.seed, ...(matrix.recordings ? { recordings: matrix.recordings } : {}) }, matrix.releases?.[release]);
    if (matrix.target) row.outcome = await visitTarget(waymark, matrix.target);
    else {
      const { seen, check } = await visitProbe(waymark, site, name), { verdict, look } = seen, traffic = factors.record === 'on' ? await recorded(waymark) : undefined;
      row.outcome = {
        challenge: verdict.challenge, signs: verdict.signs, statuses: seen.statuses, refused: traffic?.refused ?? (verdict.status === 403 ? [{ url: `${site.url}/verify`, status: 403 }] : []), ...(check ? { check } : {}),
        input: inputOf(seen.events), look: { ...look, focused: seen.focused, visible: seen.visible, header: { userAgent: seen.headers['user-agent'], language: seen.headers['accept-language'], hints: seen.headers['sec-ch-ua'] } }
      };
    }
    row.engine = await engineOf(waymark);
  } catch (error) { row.failed = (error instanceof Error ? error.message : String(error)).slice(0, 800); }
  finally { await waymark?.close(); row.ms = Date.now() - begin; }
  return row;
}

/** Runs a matrix, each run in a Waymark of its own, and appends a line for each run. Whatever ends it, the lines so far are there. */
export async function runExperiment(options: ExperimentOptions): Promise<{ rows: ResultRow[]; skipped: Skipped[] }> {
  const { matrix, repeat, seed, file, say = () => undefined } = options, { conditions, skipped } = conditionsOf(matrix), runs = schedule(conditions, repeat, seed).filter(options.only ?? (() => true));
  if (matrix.target) checkTarget(matrix.target, runs.length);
  say(`${matrix.name}: ${conditions.length} conditions, ${repeat} rounds, ${runs.length} runs, seed ${seed}`);
  for (const { factor, value, why } of skipped) say(`  not run: ${factor}=${value} (${why})`);
  mkdirSync(dirname(file), { recursive: true });
  const site = await probeSite(matrix.detector), started = new Date().toISOString().slice(0, 19).replaceAll(':', ''), rows: ResultRow[] = [];
  try {
    const next = runs.values();
    await Promise.all(Array.from({ length: Math.max(1, options.parallel ?? 1) }, async () => { for (const run of next) {
      const row = await once(run, options, site, started);
      rows.push(row);
      appendFileSync(file, JSON.stringify(row) + '\n');
      say(`${rows.length}/${runs.length} ${row.condition}: ${row.failed ? `failed: ${row.failed.slice(0, 160)}` : `${row.outcome!.challenge ? 'check' : 'no check'}${row.outcome!.signs?.length ? ` (${row.outcome!.signs.join(', ')})` : ''}`} ${Math.round(row.ms / 1000)} s`);
    } }));
  } finally {
    await site.close();
    for (const folder of await removed()) say(`Still held by Windows, remove it later: ${folder}`);
  }
  return { rows, skipped };
}
