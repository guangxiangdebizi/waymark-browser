import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { clash, poolLab, waitFor, type Config } from './fixtures/poolLab.js';

const loopback = '127.0.0.1';
/** Programs with ports of this computer. Each notes who asks it for what. */
function programs(t: TestContext) {
  const open = new Set<http.Server>(), heard: string[] = [];
  const end = async () => { await Promise.all([...open].map(server => { open.delete(server); const closed = new Promise(resolve => server.close(resolve)); server.closeAllConnections(); return closed; })); };
  t.after(end);
  const start = (name: string, port: number) => new Promise<void>((resolve, reject) => {
    const server = http.createServer((req, res) => { heard.push(`${name} ${req.url}`); res.end(name); });
    server.once('error', reject).listen(port, loopback, () => { open.add(server); resolve(); });
  });
  return { heard, start, end };
}
const ask = (port: number) => new Promise<string>((resolve, reject) => {
  http.get({ host: loopback, port, path: 'http://site.test/account', agent: false }, res => { let body = ''; res.setEncoding('utf8').on('data', part => { body += part; }).on('end', () => resolve(body)); }).on('error', reject);
});

for (const which of ['the control port', 'the port of a profile'] as const) test(`a core that died comes back although another program has ${which} by then`, async t => {
  const { heard, start, end } = programs(t);
  let ports: { control: number; profile: number } | undefined;
  const lab = await poolLab({ nodes: [clash('alpha|one.example')], checkEgress: false }, [['a', 'alpha']], {
    web: {}, times: { retryMs: 20 },
    // The real core never answers without its control port, and says nothing where it cannot have another one.
    started: async ({ port, listenerPorts: [first] = [] }) => {
      await start('core', port);
      await start('core', first).catch(() => undefined);
      ports = { control: port, profile: first };
    }
  });
  t.after(() => lab.done());
  const door = await lab.pool.endpoint('a');
  assert.equal(await ask(door), 'core');
  heard.length = 0;

  await end();
  await start('stranger', which === 'the control port' ? ports!.control : ports!.profile);
  lab.crash();
  await waitFor(() => lab.starts() > 1 && lab.at('a') === 'alpha' && lab.pool.serves('a'), 'the core runs again and the profile is on its node');
  assert.equal(await ask(door), 'core');
  assert.deepEqual(heard, ['core http://site.test/account'], 'nothing of the profile reached the other program');
  assert.equal(lab.pool.portOf('a'), door, 'its browser goes on with the port it was started with');
});

test('no two doors of the core get one port, whatever the system offers', async t => {
  // A port that was looked up and closed again is free to the system, which may offer it again. Here it always does, once.
  const closed: number[] = [], again = new Set<number>();
  let fresh = 41_000;
  const offer = () => { const port = closed.shift(); if (port === undefined) return fresh++; again.add(port); return port; };
  t.mock.method(net, 'createServer', () => {
    const port = offer();
    return { once() {}, listen: (_port: number, _host: string, done: () => void) => done(), address: () => ({ port }), close: (done: () => void) => { if (!again.has(port)) closed.push(port); done(); } };
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const adapters = { interfaces: ['wifi', 'cable'], physical: 'wifi', system: 'wifi', virtual: false };
  const rules = [{ when: { domainSuffix: ['bank.test'] }, underlay: 'interface:cable' }];
  const lab = await poolLab({ nodes: [clash('alpha|one.example', 'beta|two.example')], rules, checkEgress: false }, [['a', 'alpha'], ['b', 'beta']], { web: {}, adapters: async () => adapters });
  t.after(() => lab.done());
  await lab.pool.endpoint('a');
  const taken = lab.config().listeners!.map(({ port }) => port);
  assert.ok(taken.length >= 4, 'each profile has a door for each road');
  assert.equal(new Set(taken).size, taken.length, taken.join(' '));
});

test('a profile that comes while the core starts does not keep it from starting', async t => {
  const missing: number[] = [];
  const lab = await poolLab({ nodes: [clash('alpha|one.example')], checkEgress: false }, [['a', 'alpha']], {
    web: {},
    started: async ({ file, listenerPorts = [] }) => {
      const { listeners = [] } = JSON.parse(await readFile(file, 'utf8')) as Config;
      missing.push(...listenerPorts.filter(port => !listeners.some(item => item.port === port)));
    }
  });
  t.after(() => lab.done());
  const opened = lab.pool.endpoint('a'), others: Array<Promise<unknown>> = [];
  for (let next = 0; !lab.starts(); next++) {
    lab.pool.setRoute(`p${next}`, 'alpha');
    others.push(lab.pool.endpoint(`p${next}`).catch(() => undefined));
    await sleep(0);
  }
  await opened;
  await Promise.all(others);
  assert.deepEqual(missing, [], 'it is not waited for at a port nobody told it');
});
