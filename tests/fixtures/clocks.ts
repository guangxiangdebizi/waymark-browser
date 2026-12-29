import type { TestContext } from 'node:test';
import { host } from '../../src/platform.js';

/** Time that goes by, and a clock that somebody sets, are two things. A test has both in hand here. */
export function clocks(t: TestContext) {
  const now = Date.now, uptime = host.uptimeMs;
  let passed = 0, set = 0;
  t.mock.method(Date, 'now', () => now() + passed + set);
  t.mock.method(host, 'uptimeMs', () => uptime() + passed);
  return { pass: (ms: number) => { passed += ms; }, set: (ms: number) => { set += ms; } };
}
