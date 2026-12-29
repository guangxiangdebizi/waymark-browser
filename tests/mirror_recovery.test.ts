import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { MirrorRecovery } from '../src/app/mirrorRecovery.js';

const loss = { reason: 'crashed', exitCode: 2 } as const;
function fixture(reload = async (): Promise<void> => {}) {
  const events: string[] = [];
  const port = {
    live: true, loads: 0, retries: 0,
    current: () => port.live,
    reloadView: () => { port.loads++; return reload(); },
    offerRetry: () => { port.retries++; },
    record: (action: string) => { events.push(action); }
  };
  return { port, events, mirror: new MirrorRecovery(port) };
}

test('closing, replacing or quitting before the next turn cancels recovery', async () => {
  const { port, events, mirror } = fixture();
  mirror.gone({ reason: 'clean-exit', exitCode: 0 });
  assert.deepEqual(events, []);
  mirror.gone(loss);
  port.live = false;
  await tick();
  mirror.gone(loss);
  assert.deepEqual(events, ['mirror.renderer_gone']);
  assert.equal(port.loads, 0);
  assert.equal(port.retries, 0);
});

test('a second loss on one document waits for explicit retry, not a renderer loop', async () => {
  const { port, events, mirror } = fixture();
  assert.equal(mirror.retry(), false);
  mirror.gone(loss);
  assert.equal(mirror.retry(), true);
  await tick();
  assert.deepEqual(events, ['mirror.renderer_gone', 'mirror.reloaded']);
  assert.equal(mirror.retry(), false);
  mirror.gone(loss);
  mirror.gone(loss);
  await tick();
  assert.equal(port.loads, 1);
  assert.equal(port.retries, 1);
  assert.equal(mirror.retry(), true);
  await tick();
  assert.equal(port.loads, 2);
  mirror.navigated();
  mirror.gone(loss);
  await tick();
  assert.equal(port.loads, 3);
  assert.equal(mirror.retry(), false);
});

test('a superseded load cannot overwrite a newer failure or signal success', async () => {
  const loads: Array<() => void> = [];
  const { port, events, mirror } = fixture(() => new Promise<void>(done => { loads.push(done); }));
  mirror.gone(loss);
  await tick();
  mirror.gone(loss);
  assert.ok(mirror.retry());
  await tick();
  loads[0]();
  await tick();
  assert.equal(events.includes('mirror.reloaded'), false);
  port.live = false;
  loads[1]();
  await tick();
  assert.equal(events.includes('mirror.reloaded'), false);
  assert.equal(port.retries, 1);
});

test('load rejection offers a retry without forwarding reload to the website', async () => {
  let fails = true;
  const { events, mirror } = fixture(async () => { if (fails) throw new Error('offline'); });
  mirror.gone(loss);
  await tick();
  assert.equal(events.at(-1), 'mirror.retry_needed');
  fails = false;
  assert.ok(mirror.retry());
  await tick();
  assert.equal(events.at(-1), 'mirror.reloaded');
  assert.equal(mirror.retry(), false);
});

test('a new document can reconnect a disconnected display without repeating navigation', async () => {
  const { port, mirror } = fixture();
  mirror.gone(loss);
  await tick();
  mirror.gone(loss);
  assert.equal(port.retries, 1);
  mirror.navigated();
  await tick();
  assert.equal(port.loads, 2);
  assert.equal(mirror.retry(), false);
});
