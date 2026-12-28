import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerPath, readRows, type ShardLedger } from './ledger.js';
import type { Ref } from './adapters/types.js';
import type { AttemptCounts, AttemptOutcome, AttemptTimings, BusinessOutcome, ProtocolOutcome, VerdictRow } from './types.js';

/**
 * Attempt and cell lifecycle rows (attempts.jsonl) and the state rebuilt from them on every start, which is what makes
 * resume exact: a sealed cell is never claimed again, an attempt that started and never ended is quarantined, an
 * attempt that ended without a verdict is verified (not re-run).
 */

export interface AttemptStarted { type: 'attempt_started'; attempt_id: string; cell: string; worker: number; n: number; at: string; executor: string; session_id: string; run_id: string; epoch: number }
export interface AttemptEnded {
  type: 'attempt_ended'; attempt_id: string; cell: string; at: string; outcome: AttemptOutcome; stop_reason: string; done_status: string | null;
  /** The executor's declaration (evidence/<attempt_id>.json) and the environment's record, by reference. */
  evidence: { file: string; sha256: string; bytes: number } | null; env_record: Ref | null; counts: AttemptCounts | null; timings: AttemptTimings; setup_ms: number; error: string | null;
  /** Review r7 §2.2: whether the executor confirmed its cleanup (every page of the attempt closed); absent before 2d. */
  cleanup?: { clean: boolean; reason: string | null };
}
export interface AttemptQuarantined { type: 'attempt_quarantined'; attempt_id: string; cell: string; at: string; reason: string; counted_as: 'failure' }
/** The attempt's immutable record (evidence.ts) was committed with this digest. */
export interface AttemptIndexed { type: 'attempt_indexed'; attempt_id: string; cell: string; at: string; index: string; index_sha256: string }
export interface CellSealed { type: 'cell_sealed'; cell: string; attempt_id: string; verdict_id: string; index_sha256: string; success: boolean; verifiable: boolean; business: BusinessOutcome; protocol: ProtocolOutcome; attempts: number; at: string }
export type AttemptRow = AttemptStarted | AttemptEnded | AttemptQuarantined | AttemptIndexed | CellSealed;

/** order: position of the start row in attempts.jsonl (attempts of a shard run one after another). */
export interface AttemptState { started: AttemptStarted; order: number; ended?: AttemptEnded; quarantined?: AttemptQuarantined; indexed?: AttemptIndexed; verdict?: VerdictRow }
export interface CellState { cell: string; attempts: AttemptState[]; sealed?: CellSealed }

export function loadCellStates(ledger: ShardLedger): Map<string, CellState> {
  const cells = new Map<string, CellState>(), byAttempt = new Map<string, AttemptState>();
  const cellOf = (key: string) => { let state = cells.get(key); if (!state) { state = { cell: key, attempts: [] }; cells.set(key, state); } return state; };
  for (const row of ledger.read<AttemptRow>('attempts').rows) {
    if (row.type === 'attempt_started') { const state: AttemptState = { started: row, order: byAttempt.size }; byAttempt.set(row.attempt_id, state); cellOf(row.cell).attempts.push(state); }
    else if (row.type === 'attempt_ended') { const state = byAttempt.get(row.attempt_id); if (state) state.ended = row; }
    else if (row.type === 'attempt_quarantined') { const state = byAttempt.get(row.attempt_id); if (state) state.quarantined = row; }
    else if (row.type === 'attempt_indexed') { const state = byAttempt.get(row.attempt_id); if (state) state.indexed = row; }
    else if (row.type === 'cell_sealed') cellOf(row.cell).sealed = row;
  }
  for (const verdict of ledger.read<VerdictRow>('verdicts').rows) { const state = byAttempt.get(verdict.attempt_id); if (state && !state.verdict) state.verdict = verdict; }
  return cells;
}

export function sealedCells(states: Map<string, CellState>): Set<string> {
  return new Set([...states.values()].filter(state => state.sealed).map(state => state.cell));
}

/** Cell -> shards that sealed it, over every shard of the run. */
export function sealedAnywhere(runDir: string): Map<string, string[]> {
  const out = new Map<string, string[]>(), shards = join(runDir, 'shards');
  for (const name of existsSync(shards) ? readdirSync(shards).sort() : []) {
    for (const row of readRows<{ type: string; cell: string }>(ledgerPath(join(shards, name), 'attempts')).rows) {
      if (row.type === 'cell_sealed') out.set(row.cell, [...(out.get(row.cell) ?? []), name]);
    }
  }
  return out;
}
