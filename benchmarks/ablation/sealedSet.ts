/**
 * The one sealed set (review r7 §2.2, §5 row 2): which files a run's evidence is made of, and what protects each. The
 * snapshot (dataset.ts) reads exactly these paths, the shard seal (ledger.sealShard) covers every shard log and every
 * effect record, and verify-ledger checks both against the same lists. Nothing that counts lies beside the run.
 *
 * - Shard logs (append-only JSONL): sealed by prefix (bytes and SHA-256) in seals.jsonl at the end of every session;
 *   the environment journal, the gateway field record and the list of tasks that cannot run here are shard logs like
 *   the ledger files.
 * - Effect records (authority.ts: registration, go marker, fate; created once): listed with their SHA-256 in the seal
 *   that first saw them (seal trees), so a fate added or changed after a seal is found.
 * - Attempt records, declarations and environment records (created once): bound by digest in the attempt record.
 * - Session logs (manifests, seals) and run files (plan, run record, frozen prices, the frozen site lock, locks with their handover records,
 *   claims, controls and their seals).
 */

export const SHARD_LOGS = ['attempts', 'requests', 'actions', 'observations', 'resources', 'verdicts', 'env/journal', 'gateway/usage_map', 'dependencies'] as const;
export type ShardLog = typeof SHARD_LOGS[number];

/** Where a shard's effect records live, relative to the shard directory. */
export const EFFECTS_DIR = 'authority';
export const EFFECT_FILE = /^[0-9a-f]{40}\.(op|go|fate)\.json$/;

const SHARD_LOG_FILE = new RegExp(`^shards/w\\d+/(${[...SHARD_LOGS, 'manifests', 'seals'].map(f => f.replace('/', '\\/')).join('|')})\\.jsonl$`);
const RUN_FILES = ['plan.json', 'plan.jsonl', 'frozen/run.json', 'frozen/prices.json', 'frozen/webarena.lock.json', 'controls.jsonl', 'controls.seals.jsonl'];

/** True for a path (relative to the run directory, forward slashes) that belongs to the run's evidence. */
export function isRunInput(rel: string): boolean {
  return RUN_FILES.includes(rel)
    || /^locks\/w\d+\/epoch-\d{6}\.(json|released|handover\.json)$/.test(rel)
    || /^claims\/[0-9a-f]{40}\.json$/.test(rel)
    || SHARD_LOG_FILE.test(rel)
    || /^shards\/w\d+\/(attempt_index|evidence|env)\/[^/]+\.json$/.test(rel)
    || new RegExp(`^shards/w\\d+/${EFFECTS_DIR}/`).test(rel) && EFFECT_FILE.test(rel.split('/').at(-1)!);
}
