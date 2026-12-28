import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { Express, Response } from 'express';
import { createSseHub } from '../src/tasks/sseHub.js';

test('no idle task lookup, hooks get original objects, one frame serves all connected clients', () => {
  let lookups = 0, encodes = 0;
  const body = { toJSON() { encodes++; return { count: 8 }; } };
  const build = () => { lookups++; return body; };
  const local: unknown[] = [];
  const desktop = createSseHub({ event: ev => local.push(ev.data) });
  desktop.emitLazy('task', build);
  assert.equal(local[0], body);
  assert.equal(lookups, 1);
  assert.equal(encodes, 0);

  const hub = createSseHub({});
  hub.emit('task', body);
  hub.emitLazy('task', build);
  assert.equal(lookups, 1);
  assert.equal(encodes, 0);
  let attach!: (req: unknown, res: Response) => void;
  hub.attachRoute({ get: (_: string, handler: typeof attach) => { attach = handler; } } as Express, () => ({}));
  const frames: string[] = [];
  const clients = [1, 2].map(() => {
    const client = Object.assign(new EventEmitter(), {
      set() { return this; }, flushHeaders() {}, write(frame: string) { frames.push(frame); return true; }
    });
    attach(undefined, client as unknown as Response);
    return client;
  });
  assert.ok(frames.every(frame => frame.startsWith('event: ready')));
  hub.emitLazy('task', build);
  assert.deepEqual(frames.slice(2), Array(2).fill('event: task\ndata: {"count":8}\n\n'));
  for (const client of clients) client.emit('close');
  hub.emitLazy('task', build);
  assert.equal(lookups, 2);
  assert.equal(encodes, 1);
});

test('a slow client stops receiving events and heartbeats as soon as its stream ends', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const hub = createSseHub({});
  let attach!: (req: unknown, res: Response) => void;
  hub.attachRoute({ get: (_: string, handler: typeof attach) => { attach = handler; } } as Express, () => ({}));
  const client = () => {
    const stream = Object.assign(new EventEmitter(), {
      frames: [] as string[], writableLength: 0, ends: 0,
      set() { return this; }, flushHeaders() {},
      write(frame: string) { this.frames.push(frame); return !this.writableLength; },
      end() { this.ends++; } // close comes later, once the outstanding writes have drained
    });
    attach(undefined, stream as unknown as Response);
    return stream;
  };
  const slow = client(), fast = client();
  slow.writableLength = 300 * 1024;
  hub.emit('task', {});
  hub.emit('summary', {});
  t.mock.timers.tick(15_000);
  assert.equal(slow.ends, 1);
  assert.equal(slow.frames.length, 2, 'only the greeting and the task');
  assert.equal(fast.frames.length, 4, 'the other tab also gets the summary and heartbeat');
  fast.emit('close');
  hub.emitLazy('task', () => assert.fail('no subscribers remain'));
  slow.emit('close');
});
