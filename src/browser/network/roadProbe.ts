import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import type { NetworkOptions } from '../../core/networkSettings.js';
import type { Adapters } from '../../core/platform/HostPlatform.js';
import type { ProbeGate } from './healthJobs.js';
import { atomicWrite, loopbackPorts, type LaunchCore } from './mihomo.js';
import { coreConfig, tell } from './poolConfig.js';
import { firstProxy, roadsFor } from './roads.js';
import type { PoolNode } from './subscriptions.js';

/** A candidate never replaces live policy. No other profile or selector shares this core. */
export async function roadProbe(root: string, launch: LaunchCore, signal: AbortSignal, config: NetworkOptions,
  adapters: Adapters, nodes: PoolNode[], gate: ProbeGate, url = 'https://cp.cloudflare.com/generate_204') {
  const asked = new Set(config.rules?.flatMap(r => [r.underlay, ...r.fallback ?? []]));
  if (!asked.size) asked.add(config.underlay ?? 'system');
  const roads = roadsFor({ ...config, rules: config.rules?.map(r => ({ ...r, enabled: true })) }, adapters).filter(r => asked.has(r.underlay));
  const [control] = await loopbackPorts(1), secret = randomBytes(24).toString('hex');
  const dir = await mkdtemp(join(root, 'run-')), file = join(dir, 'config.yaml'), release = ownLoopbackPort(control);
  const frame = coreConfig({ control, secret, listeners: [], survey: [] });
  try {
    await atomicWrite(file, frame.bare());
    const core = await launch({ cwd: dir, file, port: control, secret, crashed: () => {}, signal });
    try {
      const query = new URLSearchParams({ url, expected: '204', timeout: '4000' });
      const results = roads.map((r, index) => {
        const name = 'probe-' + index, info = { road: r.underlay, adapter: r.adapter };
        const proxy = r.firstHop ? firstProxy(r, config, nodes) :
          { type: 'direct', ...(r.underlay === 'system' ? {} : { 'interface-name': r.adapter }) };
        return { name, info, r, proxy };
      });
      const entries = results.flatMap(({ proxy, name, r }) => proxy && !r.unavailable ? [{ ...proxy, name }] : []);
      const payload = JSON.stringify({ ...JSON.parse(frame.bare()), proxies: entries });
      const applied = await tell(core, payload, entries.length);
      const checks = await Promise.all(results.map(({ info, name, r, proxy }) => gate.run(async () => {
        if (!applied.taken || r.unavailable || !proxy) return { ...info, ok: false, why: r.firstHop ? 'rule-hop' : 'rule-road' };
        const res = await core.request('/proxies/' + name + '/delay?' + query).catch(() => undefined);
        const ms = res?.ok ? (await res.json() as { delay?: number }).delay : undefined;
        return typeof ms === 'number' ? { ...info, ok: true, ms } : { ...info, ok: false, why: r.firstHop ? 'rule-hop' : 'unreachable' };
      })));
      return { roads: [...checks, ...(asked.has('block') ? [{ road: 'block', ok: true }] : [])] };
    } finally { await core.stop(); }
  } finally { release(); await rm(dir, { recursive: true, force: true }); }
}
