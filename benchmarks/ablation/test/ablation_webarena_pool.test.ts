import assert from 'node:assert/strict';
import test from 'node:test';
import { startRejectingEndpoint } from '../webarena/rejecting.js';
import { DockerSitePool, FakeSitePool, webarenaSeed, type CommandRunner, type DockerSiteImage } from '../webarena/sitePool.js';
import { SITES } from '../webarena/rawManifest.js';
import { SITE_SPECS } from '../webarena/sites.js';
import { poolFor } from '../webarena/lock.js';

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

test('docker pool: an engine that stumbles on removal is asked again; a container that is gone counts as removed; one that stays quarantines', async () => {
  const options = (runner: CommandRunner) => ({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner, probe: async () => ({ ready: true, detail: '' }), allocatePort: async () => 47_006, sleep: async () => undefined });
  const there = (runner: CommandRunner): CommandRunner => async argv => (argv[2] === 'ps' ? { code: 0, stdout: CID(1), stderr: '' } : await runner(argv));
  let failures = 2;
  const twice = fakeDocker({ fail: argv => argv[2] === 'rm' && failures-- > 0 });
  assert.deepEqual(await (await new DockerSitePool(options(there(twice.runner))).acquire(owner(), ['reddit'], 'rev', seed)).release(), { clean: true });
  assert.equal(twice.calls.filter(a => a[2] === 'rm').length, 3);
  const lost = fakeDocker({ fail: argv => argv[2] === 'rm' });
  assert.deepEqual(await (await new DockerSitePool(options(lost.runner)).acquire(owner(), ['reddit'], 'rev', seed)).release(), { clean: true }, 'the engine lists no such container any more');
  const stays = fakeDocker({ fail: argv => argv[2] === 'rm' }), pool = new DockerSitePool(options(there(stays.runner)));
  assert.equal((await (await pool.acquire(owner(), ['reddit'], 'rev', seed)).release()).clean, false);
  assert.match(pool.quarantined!, /docker rm exited 1/);
});

test('docker pool: the end state is copied from the stopped container only, never from a volume; both are removed by label', async () => {
  const image = `sha256:${'b'.repeat(64)}`, id = 'pl-00000000-0000-4000-8000-000000000001';
  const engine = (mounts: object[]) => {
    const docker = fakeDocker({ inspect: (cid, lease) => ({ Id: cid, Image: cid === CID(2) ? image : IMAGE.image_id, Config: { Labels: { 'wm146.lease': lease } }, Mounts: mounts }) });
    const runner: CommandRunner = async argv => {
      const out = await docker.runner(argv);
      if (argv[2] === 'commit') return { code: 0, stdout: image, stderr: '' };
      if (argv.slice(2, 4).join(' ') === 'image inspect') return { code: 0, stdout: JSON.stringify({ 'wm146.lease': id }), stderr: '' };
      return out;
    };
    return { docker, pool: new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { reddit: IMAGE }, runner, probe: async () => ({ ready: true, detail: '' }), allocatePort: async () => 47_007, sleep: async () => undefined }) };
  };
  const { docker, pool } = engine([]), lease = await pool.acquire(owner(), ['reddit'], 'rev', seed, { lease_id: id });
  const frozen = await lease.freeze();
  assert.deepEqual(frozen.replicas().map(r => [r.site, r.replica_id, r.image_id]), [['reddit', CID(2), image]]);
  assert.deepEqual(docker.calls.map(a => a[2]).slice(-5), ['inspect', 'stop', 'commit', 'run', 'inspect'], 'stopped, so the database closed its files, then copied');
  assert.ok(docker.calls.find(a => a[2] === 'commit')!.includes(`LABEL wm146.lease=${id}`));
  assert.deepEqual(await lease.release(), { clean: true });
  assert.deepEqual(docker.calls.filter(a => a[2] === 'rm').map(a => a.at(-1)).sort(), [CID(1), CID(2)]);
  assert.deepEqual(docker.calls.filter(a => a[2] === 'image' && a[3] === 'rm').map(a => a.at(-1)), [image], 'the copy\'s image goes too, never the locked one');

  const held = await engine([{ Type: 'volume', Name: 'f'.repeat(64) }]).pool.acquire(owner(), ['reddit'], 'rev', seed, { lease_id: id });
  await assert.rejects(held.freeze(), /keeps data in a volume; a commit would not copy it/);
  await held.release();
  assert.equal(await pool.reclaim('wm146'), '"wm146" is not a pool lease id', 'only a whole lease id is searched for');
});

test('every deployable site starts from its table entry: port, command, mount and address settings of the official instructions', async () => {
  const site = (name: 'gitlab' | 'wikipedia' | 'shopping_admin') => {
    const calls: string[][] = [], runner: CommandRunner = async argv => {
      calls.push(argv);
      if (argv[2] === 'run') return { code: 0, stdout: CID(3), stderr: '' };
      if (argv[2] === 'inspect') return { code: 0, stdout: JSON.stringify({ Id: CID(3), Image: IMAGE.image_id, Config: { Labels: { 'wm146.lease': 'pl-x' } }, Mounts: SITE_SPECS[name].data_mount ? [{ Type: 'bind', Destination: '/data', RW: false }] : [] }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const spec = SITE_SPECS[name];
    const pool = new DockerSitePool({ context: 'desktop-linux', revision: 'rev', images: { [name]: { image_id: IMAGE.image_id, container_port: spec.container_port, ready_path: spec.ready.path, ready_marker: spec.ready.marker, command: spec.command, configure: spec.configure, ...(spec.data_mount ? { read_only_mount: { source: 'E:/webarena/wiki', target: spec.data_mount.target } } : {}) } }, runner, probe: async (_o, _i, host) => ({ ready: host === 'shop.example:7770', detail: String(host) }), allocatePort: async () => 47_008, sleep: async () => undefined });
    return { calls, open: () => pool.acquire(owner(), [name], 'rev', seed, { lease_id: 'pl-x', public_origins: { [name]: 'http://shop.example:7770' } }) };
  };
  const gitlab = site('gitlab'); await (await gitlab.open()).release();
  const run = gitlab.calls.find(a => a[2] === 'run')!;
  assert.deepEqual([run.includes('127.0.0.1:47008:8023'), run.slice(-2)], [true, [IMAGE.image_id, '/opt/gitlab/embedded/bin/runsvdir-start']]);
  assert.deepEqual(gitlab.calls.filter(a => a[2] === 'exec').map(a => a.slice(4)[0]), ['sed', 'gitlab-ctl']);
  assert.ok(gitlab.calls.find(a => a.includes('sed'))!.some(x => x.includes("external_url 'http://shop.example:7770'")), 'the copy is told its public address');
  const wiki = site('wikipedia'); await (await wiki.open()).release();
  assert.ok(wiki.calls.find(a => a[2] === 'run')!.includes('type=bind,source=E:/webarena/wiki,target=/data,readonly'));
  const admin = site('shopping_admin'); await (await admin.open()).release();
  assert.deepEqual(admin.calls.filter(a => a[2] === 'exec').length, SITE_SPECS.shopping_admin.configure.length);
  assert.throws(() => poolFor({ map: { image_id: 'x', source: '', archive_sha256: null, data_path: null } }, { command: ['docker'], context: 'desktop-linux' }), /full sha256 image id/);
});
