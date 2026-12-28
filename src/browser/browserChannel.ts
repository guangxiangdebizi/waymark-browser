import type { ChannelPart, ChannelProvider, ChannelState } from '../core/channel.js';
import type { BrowserRuntime } from './BrowserRuntime.js';
import type { PageRef } from './PageRef.js';
import type { SnapshotOptions } from './perception/RuntimePerception.js';
import type { ActInput } from './session/actTypes.js';
import { engineRegistry } from './engine/EngineProviderRegistry.js';

/** The tabs of the browsers that Waymark drives, as a channel (#201): what the runtime does, under one description. */
export function browserChannel(runtime: BrowserRuntime): ChannelProvider {
  return {
    supervises: true,
    manifest: {
      id: 'browser.cdp', version: '1.0.0', kind: 'channel',
      description: 'Tabs of the browsers Waymark drives, each profile with a device of its own.',
      targets: ['page'], perceive: ['dom', 'pixels'], act: ['element', 'pointer', 'keys', 'text'],
      background: 'yes', inputUnit: 'tab', needs: ['an installed browser'], dryRun: true, dataEgress: 'local-only'
    },
    state: (): ChannelState => {
      const { ok, state, reason } = runtime.readiness();
      return ok ? { ok } : { ok, code: 'BROWSER_DEGRADED', reason: `the browser is ${state}${reason ? ` (${reason})` : ''}` };
    },
    snapshot: ({ target, input }) => runtime.snapshot(target.id as PageRef | undefined, input as SnapshotOptions),
    screenshot: ({ target, input }) => runtime.screenshot(target.id as PageRef | undefined, input) as Promise<object>,
    act: ({ target, input }) => runtime.act({ ...input, page: target.id } as ActInput) as Promise<object>,
    // The engines (#99) are one level under this channel, and the last report of them is shown without waiting.
    parts: (): ChannelPart[] => {
      const seen = new Map(engineRegistry.cachedReport(runtime.getConfig().browser.executablePath)?.map(row => [row.id, row]));
      return engineRegistry.list().filter(({ channel }) => channel === 'browser.cdp').map(({ id, label }) => {
        const { executablePath, version, freshness } = seen.get(id) ?? {};
        return { id, label, installed: Boolean(executablePath ?? engineRegistry.detect(id)), ...(version ? { version } : {}), ...(freshness ? { freshness } : {}) };
      });
    }
  };
}
