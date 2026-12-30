import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { DeclarativeScriptStore } from '../src/browser/DeclarativeScripts.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { parseManifest, requiredPermissions } from '../src/core/plaza/manifest.js';
import { PlazaRegistry } from '../src/ecosystem/plaza/registry.js';
import { plazaOf } from '../src/ecosystem/plaza/service.js';
import { folderPackages, savedScriptPackage, workflowPackages } from '../src/ecosystem/plaza/sources.js';
import { readWorkflow } from '../src/ecosystem/workflowManifests.js';
import { createMcpServer } from '../src/mcp/server.js';
import { mountPlaza } from '../src/web/plazaRoutes.js';

// #125: one package format, registry and trust model for automations, capability providers and site packs.

const person = { person: true, label: 'console' }, agent = { person: false, label: 'mcp' };

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-plaza-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }));
  const source = join(dir, 'source');
  mkdirSync(source);
  const put = (folder: string, files: Record<string, unknown>) => {
    mkdirSync(join(source, folder), { recursive: true });
    for (const [name, value] of Object.entries(files)) writeFileSync(join(source, folder, name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  const pacing = (version: string, ms: number, permissions: string[] = []) => put('pacer', {
    'waymark-package.json': { kind: 'capability', id: 'pacing.steady', version, description: 'Waits a fixed time.', permissions, files: ['pacer.mjs'], capability: { slot: 'pacing', provider: 'action.pacing.steady', dataEgress: 'local-only', module: 'pacer.mjs' } },
    'pacer.mjs': `export default { manifest: { id: 'action.pacing.steady', version: '${version}' }, delay: () => ${ms} };\n`
  });
  const reader = (version: string, urls: string[]) => put('reader', {
    'waymark-package.json': { kind: 'automation', id: 'news.reader', version, description: 'Reads the front pages.', automation: { format: 'workflow', steps: urls.map(url => ({ kind: 'navigate', url })), effects: 'read' }, permissions: urls.map(url => `origin:${new URL(url).origin}`) }
  });
  const registry = new PlazaRegistry(join(dir, 'records', 'plaza'), () => folderPackages(source).packages);
  return { dir, source, put, pacing, reader, registry };
}

test('an automation and a capability provider go through the same install, grant, update with diff and rollback', t => {
  const { pacing, reader, registry } = lab(t);
  pacing('1.0.0', 300); reader('1.0.0', ['https://news.example/']);
  const [provider, automation] = ['pacing.steady', 'news.reader'].map(id => registry.search().find(item => item.manifest.id === id)!);
  assert.deepEqual(provider.permissions, ['code', 'slot:pacing']);
  assert.deepEqual(automation.permissions, ['origin:https://news.example', 'read']);

  assert.throws(() => registry.install('news.reader', { grant: ['read'] }, person), /needs origin:https:\/\/news.example, which was not granted. Nothing was installed/);
  assert.throws(() => registry.install('pacing.steady', { grant: provider.permissions }, person), /runs code. Review it, then trust its hash/);
  assert.throws(() => registry.install('news.reader', { grant: automation.permissions }, agent), /Only a person/);
  registry.install('pacing.steady', { grant: provider.permissions, trust: provider.hash }, person);
  registry.install('news.reader', { grant: automation.permissions }, person);
  assert.deepEqual(registry.installed().map(entry => [entry.id, entry.version]).sort(), [['news.reader', '1.0.0'], ['pacing.steady', '1.0.0']]);

  pacing('1.1.0', 500, ['egress:remote']); reader('1.1.0', ['https://news.example/', 'https://other.example/']);
  for (const id of ['pacing.steady', 'news.reader']) assert.equal(registry.search().find(item => item.manifest.id === id)!.update, true, id);
  const codeDiff = registry.diff('pacing.steady');
  assert.deepEqual([codeDiff.from, codeDiff.to, codeDiff.addedPermissions, codeDiff.files, codeDiff.codeChanged], ['1.0.0', '1.1.0', ['egress:remote'], ['pacer.mjs'], true]);
  assert.ok(codeDiff.changed.includes('permissions'));
  const stepDiff = registry.diff('news.reader');
  assert.deepEqual([stepDiff.addedPermissions, stepDiff.changed.sort()], [['origin:https://other.example'], ['automation.steps', 'permissions']]);

  const next = registry.search().find(item => item.manifest.id === 'pacing.steady')!;
  assert.throws(() => registry.install('pacing.steady', { grant: next.permissions, trust: provider.hash }, person), /trust its hash/, 'the old trust does not cover new code');
  registry.install('pacing.steady', { grant: next.permissions, trust: next.hash }, person);
  registry.install('news.reader', { grant: registry.search().find(item => item.manifest.id === 'news.reader')!.permissions }, person);
  assert.equal(registry.entry('pacing.steady')!.previous!.version, '1.0.0');

  for (const id of ['pacing.steady', 'news.reader']) {
    const back = registry.rollback(id, person);
    assert.equal(back.version, '1.0.0', id);
    assert.equal(registry.load(id).manifest.version, '1.0.0');
  }
  assert.match(registry.load('pacing.steady').files['pacer.mjs'].toString(), /=> 300/);
  assert.equal(registry.rollback('pacing.steady', person).version, '1.1.0', 'rolling back again goes forward');
  assert.throws(() => registry.rollback('news.reader', agent), /Only a person/);
});

test('#94 a recipe in a shared folder has the same hash on another computer, however the folder came there', t => {
  const here = lab(t), there = lab(t);
  here.reader('1.0.0', ['https://news.example/']);
  const manifest = JSON.parse(readFileSync(join(here.source, 'reader/waymark-package.json'), 'utf8')) as Record<string, unknown>;
  // Git writes other line ends on Windows, and an editor may sort the fields or put a mark before the first one.
  there.put('reader', { 'waymark-package.json': '\uFEFF' + JSON.stringify(Object.fromEntries(Object.entries(manifest).reverse()), null, 4).replaceAll('\n', '\r\n') });
  const [one, other] = [here, there].map(({ registry }) => registry.search().find(item => item.manifest.id === 'news.reader')!);
  assert.equal(other.hash, one.hash);
  there.registry.install('news.reader', { grant: other.permissions }, person);
  assert.equal(there.registry.installed()[0].hash, one.hash);
});

test('one changed byte of trusted code blocks it until a person trusts it again', t => {
  const { pacing, registry } = lab(t);
  pacing('1.0.0', 300);
  const offered = registry.search()[0];
  const entry = registry.install('pacing.steady', { grant: offered.permissions, trust: offered.hash }, person);
  const copy = join(registry.root, 'packages', 'pacing.steady', entry.copy, 'pacer.mjs');
  writeFileSync(copy, readFileSync(copy, 'utf8').replace('300', '301'));
  let changed = '';
  assert.throws(() => registry.load('pacing.steady'), (error: Error & { data?: { reason?: string; sha256?: string } }) => {
    changed = error.data!.sha256!;
    return error.data!.reason === 'CODE_NOT_TRUSTED' && /changed after it was trusted.*It was not run/.test(error.message);
  });
  assert.throws(() => registry.trust('pacing.steady', changed, agent), /Only a person/);
  assert.throws(() => registry.trust('pacing.steady', offered.hash, person), /not .*Nothing was trusted/);
  registry.trust('pacing.steady', changed, person);
  assert.match(registry.load('pacing.steady').files['pacer.mjs'].toString(), /=> 301/);
});

test('saved scripts, schedule recipes and example workflows import as packages without edits', t => {
  const { dir } = lab(t);
  const { packages, skipped } = workflowPackages(['examples/workflows']);
  assert.deepEqual(skipped, []);
  assert.deepEqual(packages.map(item => item.manifest.id).sort(), ['workflow.account-health-probe', 'workflow.dual-track-collector']);
  for (const item of packages) {
    const original = readWorkflow(item.source.where);
    assert.deepEqual(item.manifest.automation!.steps, original.manifest.steps ?? []);
    assert.deepEqual([item.manifest.automation!.tracks, item.manifest.automation!.guardrails], [original.manifest.tracks, original.manifest.guardrails]);
    if (original.module) assert.deepEqual(Object.values(item.files)[0], original.module.code, 'the module is carried byte for byte');
  }
  assert.ok(requiredPermissions(packages.find(item => item.manifest.id === 'workflow.dual-track-collector')!.manifest).includes('code'));

  const store = new DeclarativeScriptStore(join(dir, 'audit'));
  const recipe = store.save({ name: 'Daily_front', steps: [{ kind: 'navigate', url: 'https://news.example/' }, { kind: 'read' }, { kind: 'scroll', direction: 'down' }] as never });
  const writer = store.save({ name: 'reply', steps: [{ kind: 'navigate', url: 'https://forum.example/t/1' }, { kind: 'fill', text: 'Reply', value: 'Thanks' }] as never });
  const read = savedScriptPackage(recipe as never, 'saved:Daily_front'), write = savedScriptPackage(writer as never, 'saved:reply');
  assert.deepEqual(read.manifest.automation!.steps, recipe.steps);
  assert.deepEqual([read.manifest.id, read.manifest.automation!.effects, requiredPermissions(read.manifest)], ['script.daily_front', 'read', ['origin:https://news.example', 'read']]);
  assert.deepEqual([write.manifest.automation!.effects, requiredPermissions(write.manifest)], ['write', ['origin:https://forum.example', 'read', 'write']]);
  assert.throws(() => parseManifest({ kind: 'automation', id: 'x', version: '1', description: 'd', automation: { format: 'batch' } }, 'bad'), /version is major.minor.patch/);
  assert.throws(() => parseManifest({ kind: 'site-pack', id: 'x', version: '1.0.0', description: 'd', capability: { slot: 'pointer', provider: 'p', dataEgress: 'local-only', module: 'a.mjs' } }, 'bad'), /needs its "sitePack" section/);
  assert.throws(() => parseManifest({ kind: 'automation', id: 'x', version: '1.0.0', description: 'd', files: ['../escape.mjs'], automation: { format: 'batch' } }, 'bad'), /inside its folder/);
});

function runtimeLab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-plaza-rt-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const folder = join(dir, 'packages');
  mkdirSync(folder);
  config.ecosystem = { plazaFolders: [folder] };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  return { dir, folder, config, runtime, challenges, plaza: plazaOf(runtime, challenges) };
}

test('an install an agent asks for over MCP waits until a person approves it', async t => {
  const { runtime, challenges, plaza } = runtimeLab(t);
  const server = createMcpServer(runtime, challenges, { toolProfile: { profile: 'full' } } as never);
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const call = async (args: Record<string, unknown>) => {
    const text = (await client.callTool({ name: 'plugins', arguments: args }) as { content: Array<{ text: string }> }).content[0].text;
    // Package descriptions are text Waymark did not write, so the answer comes marked as untrusted content.
    return JSON.parse(text.replace(/^\[UNTRUSTED_PAGE_CONTENT[^\n]*\n/, '').replace(/\n\[END_UNTRUSTED_PAGE_CONTENT[\s\S]*$/, ''));
  };
  const found = await call({ action: 'plaza_search', name: 'pacing' });
  assert.ok(found.packages.some((item: { id: string }) => item.id === 'pacing.fixed'), 'the example providers are on offer');
  const proposed = await call({ action: 'plaza_propose', name: 'pacing.fixed' });
  assert.equal(proposed.pending, true);
  assert.deepEqual(proposed.request.permissions, ['code', 'slot:pacing']);
  assert.deepEqual(plaza.registry.installed(), []);
  assert.equal((await call({ action: 'plaza_propose', name: 'pacing.fixed' })).request.id, proposed.request.id, 'asking twice is one request');

  const app = express();
  app.use(express.json());
  let principal: { kind: 'local' | 'token'; scopes: never[]; profiles: '*'; name?: string } = { kind: 'token', name: 'agent', scopes: [], profiles: '*' };
  mountPlaza(app, { runtime, challenges, principalOf: () => principal as never });
  const http = app.listen(0, '127.0.0.1');
  await new Promise(resolve => http.once('listening', resolve));
  t.after(() => http.close());
  const post = (path: string) => fetch(`http://127.0.0.1:${(http.address() as { port: number }).port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const refused = await post(`/api/plaza/requests/${proposed.request.id}/approve`);
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /Only a person/);
  assert.deepEqual(plaza.registry.installed(), []);
  principal = { kind: 'local', scopes: [], profiles: '*' };
  const approved = await post(`/api/plaza/requests/${proposed.request.id}/approve`);
  assert.equal(approved.status, 200);
  assert.equal(plaza.registry.entry('pacing.fixed')!.version, '1.0.0');
  assert.equal(plaza.registry.requests()[0].status, 'approved');
});

test('a plaza automation runs through the one runner with its guardrails', async t => {
  const { folder, runtime, challenges, plaza } = runtimeLab(t);
  mkdirSync(join(folder, 'writer'));
  writeFileSync(join(folder, 'writer', 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'forum.reply', version: '1.0.0', description: 'Writes on the read track.', automation: { format: 'workflow', steps: [{ kind: 'navigate', url: 'https://forum.example/' }, { kind: 'act', actKind: 'click', selector: '#send' }] } }));
  writeFileSync(join(folder, 'waymark-package.json'), JSON.stringify({ kind: 'automation', id: 'news.daily', version: '1.0.0', description: 'Daily read.', automation: { format: 'batch', steps: [{ kind: 'navigate', url: 'https://news.example/' }, { kind: 'read' }] } }));
  for (const id of ['forum.reply', 'news.daily']) plaza.registry.install(id, { grant: plaza.registry.search().find(item => item.manifest.id === id)!.permissions }, person);
  await assert.rejects(plaza.runAutomation('forum.reply', { dryRun: true }), /mutating action "click" on read track/);
  const run = await plaza.runAutomation('news.daily', { dryRun: true }) as { ok: boolean; traces: Array<{ track: string; profile: string; status: string }> };
  assert.deepEqual([run.ok, run.traces[0].track, run.traces[0].profile, run.traces[0].status], [true, 'read', 'anon_pool', 'dry_run']);
  // An agent runs an installed automation over MCP with plugins.run, through the same runner.
  const server = createMcpServer(runtime, challenges, { toolProfile: { profile: 'full' } } as never);
  const client = new Client({ name: 'test', version: '1' });
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const text = (await client.callTool({ name: 'plugins', arguments: { action: 'run', name: 'news.daily', dryRun: true } }) as { content: Array<{ text: string }> }).content[0].text;
  const overMcp = JSON.parse(text.replace(/^\[UNTRUSTED_PAGE_CONTENT[^\n]*\n/, '').replace(/\n\[END_UNTRUSTED_PAGE_CONTENT[\s\S]*$/, ''));
  assert.deepEqual([overMcp.ok, overMcp.id, overMcp.traces[0].status], [true, 'news.daily', 'dry_run']);
  await assert.rejects(async () => { const r = await client.callTool({ name: 'plugins', arguments: { action: 'run', name: 'forum.reply', dryRun: true } }) as { isError?: boolean; content: Array<{ text: string }> }; if (r.isError) throw new Error(r.content[0].text); }, /mutating action \\"click\\" on read track/);
});
