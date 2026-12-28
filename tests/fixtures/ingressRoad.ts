import { mkdtemp, rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProbeGate } from '../../src/browser/network/healthJobs.js';
import type { Core } from '../../src/browser/network/mihomo.js';
import { RoadRuntime } from '../../src/browser/network/roadRuntime.js';
import { ownLine, RoadPlan } from '../../src/browser/network/roads.js';
import { networkSettings } from '../../src/core/networkSettings.js';
import { fakeCore } from './ingress.js';

function planFor(settings: object) {
  return new RoadPlan(networkSettings(settings), { interfaces: ['fixture'], physical: 'fixture' }, {}, new ProbeGate(), () => false);
}

/** The only listening sockets are on loopback. No subscription, adapter probe, DNS or target dial. */
export async function localRoad(profiles: string[] = ['one'], settings: object = {}, prepare?: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'wm-ingress-'));
  const clients = new Set<Socket>();
  const listeners = await Promise.all(profiles.map(() => fakeCore())), plan = planFor(settings);
  await plan.allocate(profiles.map((profile, i) => ({ profile, port: listeners[i].port })));
  await prepare?.(root);
  const road = new RoadRuntime(root, () => ({ core: listeners as unknown as Core, plan, node: ownLine }),
    () => undefined, undefined, 'Asia/Shanghai');
  await road.usage.ready;
  const ports = await Promise.all(profiles.map(profile => road.ingress.browser(profile)));
  return {
    root, clients, ports, road, core: listeners[0], cores: listeners,
    async close() {
      for (const socket of clients) socket.destroy();
      await road.ingress.close();
      await Promise.all(listeners.map(listener => listener.close()));
      plan.dispose();
      await road.usage.flush();
      await rm(root, { recursive: true, force: true });
    }
  };
}
export type LocalRoad = Awaited<ReturnType<typeof localRoad>>;
