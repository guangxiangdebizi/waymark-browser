import assert from 'node:assert/strict';
import test from 'node:test';
import { startRejectingEndpoint } from '../webarena/rejecting.js';
import { DockerSitePool, FakeSitePool, webarenaSeed, type CommandRunner, type DockerSiteImage } from '../webarena/sitePool.js';
import { SITES } from '../webarena/rawManifest.js';

/**
 * Site pool (review r6 §5.1, §6.2): exclusive per-attempt copies, all-or-nothing for several sites, refusing endpoints
 * for sites not deployed, the locked revision, quarantine when a release cannot be proven. The Docker pool is driven
 * through a fake docker CLI here; nothing touches Docker.
 */

const owner = (attempt = 'a1') => ({ run_id: 'r', cell: 'c', attempt_id: attempt, worker: 0, session_id: 's', epoch: 1 });
const seed = webarenaSeed('399', 0, 0);

test('refusing endpoint: a real loopback server answers 503 and keeps method and path of every hit', async () => {
  const endpoint = await startRejectingEndpoint('gitlab');
  try {
    const response = await fetch(`${endpoint.origin}/byteblaze/project?token=secret`, { method: 'POST', body: 'x' });
    assert.equal(response.status, 503);
    assert.equal(response.headers.get('x-wm-missing-site'), 'gitlab');
    assert.deepEqual(endpoint.hits().map(h => [h.site, h.method, h.path]), [['gitlab', 'POST', '/byteblaze/project']], 'no query string, no body kept');
  } finally { await endpoint.close(); }
});

test('fake pool: exclusive lease, distinct refusing endpoints for the five other sites, missing-dependency hits recorded', async () => {
  const pool = new FakeSitePool('rev', { reddit: 'http://127.0.0.1:9999' });
  const lease = await pool.acquire(owner(), ['reddit'], 'rev', seed);
  const endpoints = lease.endpoints();
  assert.deepEqual(endpoints.reddit, { origin: 'http://127.0.0.1:9999', deployed: true });
  const refusing = SITES.filter(s => s !== 'reddit').map(s => endpoints[s]);
  assert.ok(refusing.every(e => !e.deployed));
  assert.equal(new Set(refusing.map(e => e.origin)).size, 5, 'each site its own refusing endpoint');
  assert.equal((await fetch(`${endpoints.shopping.origin}/checkout`)).status, 503);
  assert.deepEqual(lease.missingDependencyHits().map(h => `${h.site} ${h.path}`), ['shopping /checkout']);
  await assert.rejects(pool.acquire(owner('a2'), ['reddit'], 'rev', seed), /leased to another attempt/);
  assert.deepEqual(await lease.release(), { clean: true });
  assert.deepEqual(await lease.release(), { clean: true }, 'release is idempotent');
  await assert.rejects(fetch(`${endpoints.shopping.origin}/`), 'the refusing endpoints close with the lease');
  const again = await pool.acquire(owner('a2'), ['reddit'], 'rev', seed);
  assert.notEqual(again.replicas()[0].replica_id, lease.replicas()[0].replica_id, 'a new copy per attempt, never the old one');
  await again.release();
  assert.throws(() => webarenaSeed('399', 1, 0), /one initial state/);
});

test('fake pool: several sites all or nothing; a failed release quarantines the pool', async () => {
  const pool = new FakeSitePool('rev', { reddit: 'http://127.0.0.1:9999', gitlab: 'http://127.0.0.1:8023' }, { createFails: 'reddit' });
  await assert.rejects(pool.acquire(owner(), ['gitlab', 'reddit'], 'rev', seed), /everything created was removed/);
  assert.deepEqual(pool.log, ['create fake-gitlab-1 for ' + pool.log[0].split(' for ')[1], 'destroy fake-gitlab-1 of ' + pool.log[0].split(' for ')[1]]);
  assert.equal(pool.quarantined, null);
  const bad = new FakeSitePool('rev', { reddit: 'http://127.0.0.1:9999' }, { destroyFails: 'reddit' });
  const lease = await bad.acquire(owner(), ['reddit'], 'rev', seed);
  const released = await lease.release();
  assert.equal(released.clean, false);
  assert.match(bad.quarantined!, /cleanup failed/);
  await assert.rejects(bad.acquire(owner('a2'), ['reddit'], 'rev', seed), /quarantined/);
});

// ---------------------------------------------------------------------------------------------------------------

const IMAGE: DockerSiteImage = { image_id: `sha256:${'a'.repeat(64)}`, container_port: 80, ready_path: '/', ready_marker: 'Postmill' };
const CID = (n: number) => String(n).repeat(64).slice(0, 64);

/** A fake docker CLI: records every argv; answers run with a container id and inspect with what the test says. */
function fakeDocker(opts: { inspect?: (id: string, lease: string) => Record<string, unknown>; fail?: (argv: string[]) => boolean } = {}) {
  const calls: string[][] = [];
  let n = 0;
  const labels = new Map<string, string>();
  const runner: CommandRunner = async argv => {
    calls.push(argv);
    if (opts.fail?.(argv)) return { code: 1, stdout: '', stderr: 'simulated failure' };
    const cmd = argv[2];
    if (cmd === 'run') { const id = CID(++n); labels.set(id, argv[argv.indexOf('--label') + 1].split('=')[1]); return { code: 0, stdout: `${id}\n`, stderr: '' }; }
    if (cmd === 'inspect') {
      const id = argv.at(-1)!;
      const info = opts.inspect?.(id, labels.get(id)!) ?? { Id: id, Image: IMAGE.image_id, Config: { Labels: { 'wm146.lease': labels.get(id) } }, Mounts: [{ Type: 'volume', Name: 'f'.repeat(64) }] };
      return { code: 0, stdout: JSON.stringify(info), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  return { runner, calls };
}

test('docker pool: run from the locked image id on a loopback port with owner labels, readiness, stop + rm -v of the same id', async () => {
  const docker = fakeDocker();
  let probes = 0;
  const pool = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner: docker.runner, probe: async () => ({ ready: ++probes >= 3, detail: 'starting' }), allocatePort: async () => 47_001, sleep: async () => undefined });
  const lease = await pool.acquire(owner(), ['reddit'], 'rev', seed);
  assert.equal(probes, 3, 'a running container is not a ready site: probed until ready');
  const run = docker.calls.find(a => a[2] === 'run')!;
  assert.deepEqual(run.slice(0, 4), ['--context', 'desktop-linux', 'run', '--pull=never']);
  assert.ok(run.includes('127.0.0.1:47001:80'), 'published on loopback only');
  assert.equal(run.at(-1), IMAGE.image_id, 'started from the image id, not a tag');
  assert.ok(run.includes(`wm146.lease=${lease.lease_id}`) && run.includes('wm146.attempt=a1'));
  assert.equal(lease.endpoints().reddit.origin, 'http://127.0.0.1:47001');
  assert.deepEqual(await lease.release(), { clean: true });
  const tail = docker.calls.slice(-3).map(a => a.slice(2).join(' '));
  assert.deepEqual(tail, [`inspect --type container --format {{json .}} ${CID(1)}`, `stop ${CID(1)}`, `rm -v ${CID(1)}`]);
  assert.ok(!docker.calls.some(a => a.includes('prune') || a.includes('restart')), 'no bulk prune, no restart');
});

test('docker pool: wrong revision, a tag instead of an id, a foreign label at release, a named volume, a never-ready site', async () => {
  const docker = fakeDocker();
  const pool = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner: docker.runner, probe: async () => ({ ready: true, detail: '' }), allocatePort: async () => 47_002 });
  await assert.rejects(pool.acquire(owner(), ['reddit'], 'rev-2', seed), /not rev-2/);
  assert.equal(docker.calls.length, 0, 'nothing created for a wrong revision');
  assert.throws(() => new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: { ...IMAGE, image_id: 'postmill-populated-exposed-withimg:latest' } }, runner: docker.runner, probe: async () => ({ ready: true, detail: '' }) }), /full sha256 image id/);

  let swapped = false;
  const relabel = fakeDocker({ inspect: (id, lease) => ({ Id: id, Image: IMAGE.image_id, Config: { Labels: { 'wm146.lease': swapped ? 'someone-else' : lease } }, Mounts: [] }) });
  const pool2 = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner: relabel.runner, probe: async () => ({ ready: true, detail: '' }), allocatePort: async () => 47_003 });
  const lease = await pool2.acquire(owner(), ['reddit'], 'rev', seed);
  swapped = true;
  const released = await lease.release();
  assert.equal(released.clean, false);
  assert.match(pool2.quarantined!, /not labelled for lease/);
  assert.ok(!relabel.calls.some(a => a[2] === 'stop'), 'a container that is not provably ours is never stopped or removed');
  await assert.rejects(pool2.acquire(owner('a2'), ['reddit'], 'rev', seed), /quarantined/);

  const named = fakeDocker({ inspect: (id, lease) => ({ Id: id, Image: IMAGE.image_id, Config: { Labels: { 'wm146.lease': lease } }, Mounts: [{ Type: 'bind', Source: 'E:/data' }] }) });
  const pool3 = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner: named.runner, probe: async () => ({ ready: true, detail: '' }), allocatePort: async () => 47_004 });
  await assert.rejects(pool3.acquire(owner(), ['reddit'], 'rev', seed), /named volume or bind mount/);
  assert.match(pool3.quarantined ?? '', /could not remove/, 'it could not prove ownership of what it started either: quarantined');

  const slow = fakeDocker();
  const pool4 = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner: slow.runner, probe: async () => ({ ready: false, detail: 'HTTP 502' }), readiness: { interval_ms: 2000, timeout_ms: 6000 }, allocatePort: async () => 47_005, sleep: async () => undefined });
  await assert.rejects(pool4.acquire(owner(), ['reddit'], 'rev', seed), /not ready after 6000 ms.*HTTP 502/);
  assert.deepEqual(slow.calls.slice(-2).map(a => a[2]), ['stop', 'rm'], 'a site that never got ready is removed');
  assert.equal(pool4.quarantined, null);
});
