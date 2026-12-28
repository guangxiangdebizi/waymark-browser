import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../config.js';
import { ShardLedger } from '../ledger.js';
import { ProviderMeter } from '../meter.js';
import { loadPriceTable } from '../prices.js';
import { GatewayProvider, type GatewayAuditRecord } from '../providers/gateway.js';
import { loadGatewayConfig, type GatewayConfig } from './config.js';

/**
 * Gateway field probe (review r6 §8 G4: "另做固定前缀的基准请求和重复请求，独立标记、不进任务分母"). Question: which usage
 * fields does this gateway route return, under which names, and does a repeated fixed prefix hit the cache? It sends
 * one fixed-prefix request and the same request again, through the same provider, meter and field record as a run,
 * into its own probe directory (never a run's ledger, never a task denominator). No tool is executed. A cache miss on
 * the repeat is not a missing field.
 *
 *   npx tsx benchmarks/ablation/gateway/probe.ts --config-env WM_GATEWAY_CONFIG --out <probe dir> [--prices <table>]
 *
 * Only on the gateway machine, after authorization (the config's authorization record) — it spends money.
 * Review r8 §4.1 (首次失败后仍会进入第二次): the probe stops at the first failure (the repeat is not sent) and the
 * command exits non-zero unless both requests succeeded; the summary says which one stopped it.
 */

const PREFIX = 'You are a test harness. This fixed prefix is repeated verbatim to observe prompt caching. '.repeat(40);

export async function probeGateway(config: GatewayConfig, outDir: string, options: { env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; pricesPath?: string; now?: () => Date } = {}) {
  mkdirSync(outDir, { recursive: true });
  const audits: GatewayAuditRecord[] = [];
  const provider = new GatewayProvider(config, { env: options.env, fetchImpl: options.fetchImpl, audit: r => { audits.push(r); appendFileSync(join(outDir, 'usage_map.jsonl'), JSON.stringify(r) + '\n'); } });
  const table = loadPriceTable(options.pricesPath ?? join(repoRoot, 'benchmarks', 'ablation', 'prices', '2026-12-20.json')).table;
  const meter = new ProviderMeter(new ShardLedger(join(outDir, 'probe')), { table }, options.now);
  const request = { system: PREFIX, transcript: [{ role: 'user' as const, content: 'Reply with the single word: ok' }], tools: [], sampling: { maxOutputTokens: 16 } };
  const results: Array<{ label: string; outcome: string; error: string | null }> = [];
  const labels = ['fixed-prefix', 'fixed-prefix-repeat'];
  for (const label of labels) {
    try { await meter.send(provider, request, { attempt_id: `probe-${label}`, cell: 'probe (not a task cell)', turn: 1, retry: 0, parent: null }); results.push({ label, outcome: 'ok', error: null }); }
    catch (err) { results.push({ label, outcome: 'failed', error: (err as Error).message }); break; }
  }
  const complete = results.length === labels.length && results.every(r => r.outcome === 'ok');
  const summary = {
    schema: 'wm-gateway-probe/1', route_id: config.route_id, mapping_version: config.mapping_version, complete,
    stopped_at: complete ? null : results.find(r => r.outcome !== 'ok')?.label ?? null, results,
    fields: audits.map(a => ({ http_status: a.http_status, model_reported: a.model_reported, model_drift: a.model_drift, ids_present: Object.fromEntries(Object.entries(a.ids).map(([k, v]) => [k, v !== null])), fields: a.fields.map(f => `${f.official_path ?? '-'} <- ${f.gateway_path ?? '-'} : ${f.provenance}/${f.validity}${f.priceable ? ' priceable' : ''}`) }))
  };
  writeFileSync(join(outDir, 'probe-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  return summary;
}

/** 0 only when both probe requests succeeded (review r8 §4.1: a summary on disk is not a pass). */
export const probeExitCode = (summary: { complete: boolean }) => (summary.complete ? 0 : 1);

if (process.argv[1] && /probe\.ts$/.test(process.argv[1])) {
  const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : undefined; };
  const out = arg('out');
  if (!out) { console.error('usage: --config-env <VAR> | --config-file <abs path>, --out <dir> [--prices <table>]'); process.exitCode = 2; }
  else {
    const config = loadGatewayConfig({ config_env: arg('config-env'), config_file: arg('config-file') }, repoRoot);
    if (config.transport !== 'https') throw new Error('the probe is for the real https route; the loopback stub is tested offline');
    probeGateway(config, out, { pricesPath: arg('prices') }).then(s => { console.log(JSON.stringify(s, null, 2)); process.exitCode = probeExitCode(s); }, err => { console.error((err as Error).message); process.exitCode = 1; });
  }
}
