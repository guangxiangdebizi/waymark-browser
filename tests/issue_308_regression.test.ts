import assert from 'node:assert/strict';
import test from 'node:test';
import { RTT_WINDOW_MS, SelfHealthMonitor } from '../src/browser/hygiene/SelfHealthMonitor.js';
import { HYGIENE_DEFAULTS } from '../src/core/hygieneOptions.js';

// #308: a refused tab takes no new measurement, so one slow answer of the browser went on refusing every new tab.
function monitor() {
  let now = 1_000_000;
  const health = new SelfHealthMonitor(HYGIENE_DEFAULTS, undefined, () => now);
  return { health, later: (ms: number) => { now += ms; }, opens: () => health.busyReason('open') };
}

test('#308: one slow answer refuses new tabs while it is news, and no longer', () => {
  const { health, later, opens } = monitor();
  health.recordCdpRtt(14_400);
  assert.equal(opens(), 'cdp_rtt', 'a slow browser is refused at once');
  later(RTT_WINDOW_MS);
  assert.equal(opens(), 'cdp_rtt');
  later(1);
  assert.equal(opens(), undefined, 'nobody has said since that it is slow');
  assert.equal(health.cdpRttP90Ms(), 0);
});

test('#308: a browser that goes on being slow goes on being refused; quick answers count from the first one after the slow ones', () => {
  const { health, later, opens } = monitor();
  for (let i = 0; i < 6; i++) { health.recordCdpRtt(5000); assert.equal(opens(), 'cdp_rtt'); later(15_000); }
  health.recordCdpRtt(8);
  assert.equal(opens(), 'cdp_rtt', 'two slow answers within the window outweigh one quick one');
  later(RTT_WINDOW_MS);
  health.recordCdpRtt(8);
  assert.equal(opens(), undefined);
});

test('#308: more samples than there is room for keep the newest', () => {
  const { health, later } = monitor();
  for (let i = 0; i < 128; i++) health.recordCdpRtt(3000);
  later(10);
  for (let i = 0; i < 128; i++) health.recordCdpRtt(4);
  assert.equal(health.cdpRttP90Ms(), 4);
});
