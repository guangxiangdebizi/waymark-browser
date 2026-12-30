import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readRunRecord } from '../claims.js';
import { sha256 } from '../canonical.js';
import { ATTEMPT_ID, shardFile } from '../evidence.js';
import { JsonlAppender, ledgerPath, readRows } from '../ledger.js';
import { loadPlan } from '../plan.js';
import type { Evidence, PlanCell, VerdictRow } from '../types.js';
import { parseLock } from '../webarena/lock.js';
import { nltkTokenizer } from '../webarena/nltkBridge.js';
import type { EnvironmentRecord } from '../adapters/types.js';
import { fixtureReceiptObjects, verifyFixture, type FixtureExpected, type Judgement } from './fixture.js';
import type { VerifyReply, VerifyRequest } from './protocol.js';
import { evidenceOf, integrityChecks, loadRecord } from './record.js';
import { WebArenaJudge } from './webarena.js';

/**
 * Verifier process (review r6 §2.4, §5: two-phase evidence). Started by the executor (verifier/client.ts) with
 * --shard <dir>; reads one request per stdin line: an attempt id and the digest of its immutable attempt record,
 * nothing else (no file names). It reads that record itself (attempt_index/<id>.json in its shard), requires the
 * digest, re-hashes everything the record references, runs the integrity cross-checks (verifier/record.ts), and only
 * then judges the business outcome from the environment's record with its own expected states (read only here). The
 * verdict is bound to the record digest and appended to <shard>/verdicts.jsonl (fsynced). Asking again with the same
 * digest returns the same verdict only if every input still hashes the same; another digest for the same attempt, or
 * changed inputs, is an error: a verdict is never re-decided or overwritten.
 */

const here = dirname(fileURLToPath(import.meta.url));

/** Everything a verdict depends on, whichever benchmark it is for: one version for the verifier as a whole. */
const SOURCES = [
  ...['main.ts', 'fixture.ts', 'record.ts', 'fixture.expected.json', 'webarena.ts'].map(f => join(here, f)), join(here, '..', 'canonical.ts'), join(here, '..', 'evidence.ts'),
  ...['compile.ts', 'evidence.ts', 'helpers.ts', 'judge.ts', 'official.ts', 'pin.ts', 'postmill.ts', 'pyCompat.ts', 'rawManifest.ts', 'rules.ts', 'trace.ts'].map(f => join(here, '..', 'webarena', f))
];
export const VERIFIER_VERSION = `ablation-verifier@${sha256(SOURCES.map(file => readFileSync(file, 'utf8')).join('\0')).slice(0, 16)}`;

interface Judge {
  judge(evidence: Evidence, read: (rel: string) => Buffer | undefined): Judgement | Promise<Judgement>;
  taskVersion(taskId: string): string | undefined;
  receiptObjects(env: EnvironmentRecord): boolean;
}

/** What the process was started with besides the shard: where the judge's own material is on this machine. */
export interface VerifierPlaces { manifest?: string; nltkPython?: string; nltkData?: string }

const JUDGES: Record<string, (runDir: string, places: VerifierPlaces) => Judge> = {
  fixture: () => {
    const expected = JSON.parse(readFileSync(join(here, 'fixture.expected.json'), 'utf8')) as FixtureExpected;
    return { judge: evidence => verifyFixture(expected, evidence), taskVersion: taskId => expected.task_versions[taskId], receiptObjects: env => fixtureReceiptObjects(env.receipts) };
  },
  webarena: (runDir, places) => {
    if (!places.manifest) throw new Error('the verifier was started without --webarena-manifest');
    const { lock, sha256: lockSha256 } = parseLock(readFileSync(join(runDir, 'frozen', 'webarena.lock.json')));
    const settings = readRunRecord(runDir).invariant.settings as { sites?: { lock_sha256?: string } } | undefined;
    if (settings?.sites?.lock_sha256 !== lockSha256) throw new Error('the frozen site lock is not the one the run record names');
    const tokenizer = places.nltkPython ? nltkTokenizer(places.nltkPython, places.nltkData) : null;
    return new WebArenaJudge({ manifestPath: places.manifest, lock, lockSha256, tokenizer, tokenizerVersion: tokenizer ? `nltk ${tokenizer.version()}` : null });
  }
};

export class Verifier {
  private readonly cells: Map<string, PlanCell>;
  private readonly judges = new Map<string, Judge>();
  private readonly worker: number;
  private readonly runDir: string;

  constructor(readonly shard: string, private readonly places: VerifierPlaces = {}) {
    this.runDir = resolve(shard, '..', '..');
    this.worker = Number(/^w(\d+)$/.exec(basename(shard))?.[1] ?? NaN);
    if (!Number.isInteger(this.worker)) throw new Error(`${shard} is not a shard directory (w<i>)`);
    const { cells } = loadPlan(this.runDir);
    this.cells = new Map(cells.map(cell => [cell.key, cell]));
  }

  private read = (rel: string) => shardFile(this.shard, rel);

  private judgeOf(benchmark: string): Judge | undefined {
    const make = JUDGES[benchmark];
    if (make && !this.judges.has(benchmark)) this.judges.set(benchmark, make(this.runDir, this.places));
    return this.judges.get(benchmark);
  }

  /** Every byte a judgement depends on: the attempt's inputs, the run record and the plan (review r7 §2.2). */
  private inputsDigest(inputs: { inputs_sha256: string }): string {
    const bytes = (rel: string) => { try { return sha256(readFileSync(join(this.runDir, rel))); } catch { return '-'; } };
    return sha256([inputs.inputs_sha256, bytes('frozen/run.json'), bytes('plan.json'), bytes('plan.jsonl'), VERIFIER_VERSION].join('\n'));
  }

  async judge(attemptId: string, indexSha: string): Promise<VerdictRow> {
    const inputs = loadRecord(this.read, attemptId, indexSha), cell = this.cells.get(inputs.index.started.cell), judge = cell ? this.judgeOf(cell.coords.benchmark) : undefined;
    const run = readRunRecord(this.runDir);
    const checks = integrityChecks(inputs, { runId: run.run_id, worker: this.worker, workers: run.sharding.workers, cell, taskVersion: cell ? judge?.taskVersion(cell.coords.task_id) : undefined, receiptObjects: env => judge?.receiptObjects(env) ?? false });
    const broken = checks.filter(c => !c.passed).map(c => c.id);
    const ended = inputs.index.ended;
    const protocol = ended?.outcome === 'done' && ended.done_status === 'completed' ? 'completed' as const : 'not_completed' as const;
    const base = { verdict_id: randomUUID(), attempt_id: attemptId, cell: inputs.index.started.cell, at: new Date().toISOString(), verifier_version: VERIFIER_VERSION, index_sha256: indexSha, inputs_sha256: this.inputsDigest(inputs), official: null, conflict: null };
    const notJudgeable = (reason: string, flags: { integrity?: boolean; infrastructure?: boolean }): VerdictRow => ({ ...base, verifiable: false, success: false, business: 'not_judgeable', protocol, integrity: Boolean(flags.integrity), infrastructure: Boolean(flags.infrastructure), reason, checks });
    if (broken.length) return notJudgeable(`the evidence does not hold together: ${broken.join(', ')}`, { integrity: true });
    if (!ended) return notJudgeable(`attempt quarantined: ${inputs.index.quarantined?.reason ?? 'outcome unknown'}`, { infrastructure: true });
    if (ended.outcome === 'harness_error') return notJudgeable(`infrastructure failure, not a model failure: ${ended.error ?? 'harness error'}`, { infrastructure: true });
    const evidence = evidenceOf(inputs);
    if (!evidence) return notJudgeable('attempt left no environment record', { infrastructure: true });
    if (!judge) return notJudgeable(`no verifier for benchmark ${evidence.benchmark}`, { integrity: true });
    const result = await judge.judge(evidence, this.read);
    return { ...base, ...result, checks: [...checks, ...result.checks], integrity: false, infrastructure: false };
  }

  /**
   * A stored verdict answers again only for the same record digest, and only if every input the first judgement read
   * (record, declaration, environment record and journal range, execution ranges, run record, plan) still hashes the
   * same (review r7 §2.2: the re-ask reads the same dependencies as the first judgement).
   */
  same(row: VerdictRow, attemptId: string, indexSha: string): void {
    if (row.index_sha256 !== indexSha || row.verifier_version !== VERIFIER_VERSION) throw new Error(`a verdict for ${attemptId} exists for another attempt record or verifier version; it is not re-decided`);
    const inputs = loadRecord(this.read, attemptId, indexSha);
    if (inputs.changed.length) throw new Error(`the inputs of ${attemptId} changed after its verdict (${inputs.changed.join('; ')}); the verdict is not repeated or replaced`);
    if (row.inputs_sha256 !== this.inputsDigest(inputs)) throw new Error(`the inputs of ${attemptId} (run record, plan or a file the verdict read) changed after its verdict; the verdict is not repeated or replaced`);
  }
}

async function main(): Promise<void> {
  const named = (flag: string) => { const at = process.argv.indexOf(flag); return at < 0 ? undefined : process.argv[at + 1]; };
  if (!named('--shard')) throw new Error('usage: verifier/main.ts --shard <dir> [--webarena-manifest <file>] [--nltk-python <exe>] [--nltk-data <dir>]');
  const shard = resolve(named('--shard')!);
  const verifier = new Verifier(shard, { manifest: named('--webarena-manifest'), nltkPython: named('--nltk-python'), nltkData: named('--nltk-data') });
  const known = new Map(readRows<VerdictRow>(ledgerPath(shard, 'verdicts')).rows.map(row => [row.attempt_id, row]));
  const writer = new JsonlAppender(ledgerPath(shard, 'verdicts'));
  const reply = (r: VerifyReply) => process.stdout.write(JSON.stringify(r) + '\n');
  process.stdout.write(JSON.stringify({ hello: VERIFIER_VERSION }) + '\n');
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let req: VerifyRequest;
    try { req = JSON.parse(line) as VerifyRequest; } catch { continue; }
    try {
      if (Object.keys(req).sort().join() !== 'attempt_id,id,index_sha256' || typeof req.attempt_id !== 'string' || !ATTEMPT_ID.test(req.attempt_id) || !/^[0-9a-f]{64}$/.test(String(req.index_sha256))) throw new Error('a request names one attempt (attempt_id, a UUID) and the digest of its record (index_sha256), nothing else');
      let row = known.get(req.attempt_id);
      if (row) verifier.same(row, req.attempt_id, req.index_sha256);
      else { row = await verifier.judge(req.attempt_id, req.index_sha256); writer.append(row, true); known.set(req.attempt_id, row); }
      reply({ id: req.id, verdict_id: row.verdict_id, success: row.success, verifiable: row.verifiable, business: row.business, protocol: row.protocol, integrity: row.integrity, infrastructure: row.infrastructure });
    } catch (err) {
      reply({ id: req.id, verdict_id: '', success: false, verifiable: false, business: 'not_judgeable', protocol: 'not_completed', error: (err as Error).message });
    }
  }
  writer.close();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => { process.stderr.write(`${(err as Error).stack ?? err}\n`); process.exit(1); });
}
