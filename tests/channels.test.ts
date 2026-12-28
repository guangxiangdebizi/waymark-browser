import assert from 'node:assert/strict';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { memoryChannel } from '../examples/plugins/channel-memory.mjs';
import { asChannel } from '../src/capabilities/channelManifest.js';
import { CapabilityRegistry } from '../src/capabilities/CapabilityRegistry.js';
import { loadPlugins } from '../src/capabilities/plugins.js';
import { parseAddress } from '../src/channels/address.js';
import { Channels, channelsOf } from '../src/channels/Channels.js';
import { ChannelRegistry } from '../src/channels/ChannelRegistry.js';
import { place, type ChannelRequest } from '../src/channels/placement.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { browserChannel } from '../src/browser/browserChannel.js';
import { engineRegistry } from '../src/browser/engine/EngineProviderRegistry.js';
import type { ChannelManifest, ChannelProvider, ChannelState } from '../src/core/channel.js';
import type { AppConfig } from '../src/core/options.js';
import { scanSource } from '../scripts/check-arch-gates.mjs';
import { accessServer } from './fixtures/accessServer.js';
import { checkChannel } from './helpers/channelContract.js';

// #201: channels say what they can do; the placement decides which one serves a call, and why not another.

const memory = () => memoryChannel() as unknown as ChannelProvider & { unavailable?: { code: string; reason: string }; windows: Map<string, { saved: string[] }> };
const manifest = (id: string, more: Partial<ChannelManifest> = {}): ChannelManifest => ({
  id, version: '1.0.0', kind: 'channel', description: id, targets: ['window'], perceive: ['ax', 'pixels'], act: ['element', 'pointer', 'keys', 'text'],
  background: 'element-only', inputUnit: 'desktop-session', needs: [], dryRun: false, dataEgress: 'local-only', ...more
});
const browser = manifest('browser.cdp', { targets: ['page'], perceive: ['dom', 'pixels'], background: 'yes', inputUnit: 'tab', dryRun: true });
const desktop = manifest('desktop.native', { targets: ['page', 'window', 'app'] });
const on = (request: ChannelRequest, manifests: ChannelManifest[], states: Record<string, ChannelState> = {}) => place(request, manifests, id => states[id] ?? { ok: true });
const click = { act: ['element', 'pointer'] } as const;

test('a tab is served by the channel that works in the background and keeps the least busy', () => {
  assert.deepEqual(on({ target: { kind: 'page', id: 3 }, need: click }, [browser]), { ok: true, channel: 'browser.cdp', by: 'only', how: 'element', passed: [] });
  // Whatever the order they were registered in.
  for (const manifests of [[browser, desktop], [desktop, browser]]) {
    const placed = on({ target: { kind: 'page', id: 3 }, need: click }, manifests);
    assert.deepEqual([placed.ok && placed.channel, placed.ok && placed.by], ['browser.cdp', 'best']);
  }
  const window = on({ target: { kind: 'window', id: 12 }, need: { act: ['keys'] } }, [browser, desktop]);
  assert.deepEqual(window, { ok: true, channel: 'desktop.native', by: 'only', how: 'keys', passed: [{ channel: 'browser.cdp', reason: 'TARGET_NOT_SERVED', detail: 'serves page, not window' }] });
});

test('each refusal has a name', () => {
  const window = { kind: 'window', id: 12 } as const, page = { kind: 'page', id: 3 } as const;
  const refusal = (request: ChannelRequest, manifests: ChannelManifest[], states?: Record<string, ChannelState>) => {
    const placed = on(request, manifests, states);
    return placed.ok ? placed : [placed.reason, placed.code].filter(Boolean).join(' ');
  };
  assert.equal(refusal({ target: window, need: click }, [browser]), 'TARGET_NOT_SERVED');
  assert.equal(refusal({ target: window, need: { act: ['launch'] } }, [browser, desktop]), 'NEED_NOT_SERVED');
  assert.equal(refusal({ target: window, need: { see: ['dom'] } }, [desktop]), 'NEED_NOT_SERVED');
  assert.equal(refusal({ target: window, need: { act: ['keys'], background: true } }, [desktop]), 'FOREGROUND_NEEDED');
  assert.equal(refusal({ target: window, need: { ...click, dryRun: true } }, [desktop]), 'DRY_RUN_UNSUPPORTED');
  assert.equal(refusal({ target: window, need: click }, [desktop], { 'desktop.native': { ok: false, code: 'DESKTOP_LOCKED', reason: 'the screen is locked' } }), 'CHANNEL_UNAVAILABLE DESKTOP_LOCKED');
  assert.equal(refusal({ target: window, need: click, channel: 'android.adb' }, [browser, desktop]), 'CHANNEL_UNKNOWN');
  // The named channel is taken or refused; none is put in its place.
  assert.equal(refusal({ target: page, need: click, channel: 'desktop.native' }, [browser, desktop], { 'desktop.native': { ok: false, code: 'X', reason: 'y' } }), 'CHANNEL_UNAVAILABLE X');
});

test('a control in a page is never told what to do by a channel without the document (#207)', () => {
  const page = { kind: 'page', id: 3 } as const;
  const element = on({ target: page, need: { act: ['element'] }, channel: 'desktop.native' }, [browser, desktop]);
  assert.equal(!element.ok && element.reason, 'WEB_CONTENT_BY_ACCESSIBILITY');
  // It may point at it, as a hand does; and its own windows it may tell.
  const pointed = on({ target: page, need: click, channel: 'desktop.native' }, [browser, desktop]);
  assert.equal(pointed.ok && pointed.how, 'pointer');
  const own = on({ target: { kind: 'window', id: 1 }, need: click }, [browser, desktop]);
  assert.equal(own.ok && own.how, 'element');
});

test('background work leaves only the ways that need no front window', () => {
  const told = on({ target: { kind: 'window', id: 1 }, need: { ...click, background: true } }, [desktop]);
  assert.equal(told.ok && told.how, 'element');
  const quiet = manifest('other.quiet', { background: 'yes', dataEgress: 'remote' });
  const chosen = on({ target: { kind: 'window', id: 1 }, need: { act: ['pointer'], background: true } }, [desktop, quiet]);
  assert.deepEqual([chosen.ok && chosen.channel, chosen.passed.map(({ reason }) => reason)], ['other.quiet', ['FOREGROUND_NEEDED']]);
});

test('only channels that could do it are asked about their state, and one that fails to answer is not used', async () => {
  const registry = new ChannelRegistry(), asked: string[] = [];
  const add = (about: ChannelManifest, state: () => ChannelState) => registry.register({ manifest: about, state: () => { asked.push(about.id); return state(); }, snapshot: async () => ({}), screenshot: async () => ({}), act: async () => ({}) });
  add(browser, () => ({ ok: true }));
  assert.equal(registry.forTabs?.manifest.id, 'browser.cdp');
  add(desktop, () => { throw new Error('no answer'); });
  assert.equal(registry.forTabs, undefined, 'two channels for tabs leave a choice');
  const placed = await registry.place({ target: { kind: 'window', id: 1 }, need: click });
  assert.deepEqual(asked, ['desktop.native']);
  assert.deepEqual([placed.ok, !placed.ok && placed.code], [false, 'STATE_UNKNOWN']);
  assert.throws(() => add(browser, () => ({ ok: true })), /browser\.cdp already/);
});

test('a manifest is checked once, with everything that is wrong named', () => {
  const channel = memory();
  assert.equal(asChannel(channel), channel);
  assert.throws(() => asChannel({ ...channel, manifest: { ...channel.manifest, id: 'desktop', background: 'sometimes' } }), /id: a channel id is lower case with a dot.*background/s);
  assert.throws(() => asChannel({ ...channel, manifest: { ...channel.manifest, perceive: ['ax', 'pixels'] } }), /example\.memory lacks screenshot/);
  assert.throws(() => asChannel({ ...channel, manifest: { ...channel.manifest, perceive: [], act: [] } }), /anything it can do/);
});

test('an address is never a word of page, a url fragment or a web address', () => {
  assert.deepEqual(parseAddress('desktop.native:window/12'), { channel: 'desktop.native', target: { kind: 'window', id: '12' } });
  for (const other of [3, '3', undefined, 'current', 'opened', 'active', 'url:example.com/window/1', 'example.com:8080/window/1', 'https://example.com:80/page/1', 'desktop:window/1']) assert.equal(parseAddress(other), undefined, String(other));
});

test('the channel in memory keeps the contract', async () => {
  await checkChannel(memory(), {
    target: { kind: 'window', id: 'notes' },
    act: text => ({ kind: 'fill', fields: [{ ref: /(e\d+)\] textbox/.exec(text)![1], value: 'Milk' }] }), after: /textbox "Note" filled/
  });
});

test('the engines of the browser hang under its channel, in the one registry there is (#99)', () => {
  const channel = browserChannel({ getConfig: () => ({ browser: {} }) } as unknown as BrowserRuntime);
  assert.deepEqual(channel.parts!().map(({ id }) => id), engineRegistry.list().map(({ id }) => id));
  assert.ok(channel.parts!().every(part => typeof part.installed === 'boolean' && !('executablePath' in part)));
});

test('a call on a tab leaves nothing to decide: nothing is asked, placed, written or changed on the way', async () => {
  const calls: unknown[] = [], ledger: unknown[] = [];
  const runtime = { act: async (input: unknown) => { calls.push(input); return { ok: true }; }, snapshot: async (...args: unknown[]) => { calls.push(args); return { text: '' }; }, audit: { record: (event: unknown) => ledger.push(event) }, readiness: () => { throw new Error('asked for its state'); } } as unknown as BrowserRuntime;
  const channels = new Channels(runtime), actor = { agent: 'a', source: 'system', transport: 'internal' } as Actor;
  channels.registry.place = () => { throw new Error('placed'); };
  await runAs(actor, async () => {
    await channels.act(3, { kind: 'click', ref: 'e1' });
    await channels.act(undefined, { kind: 'press', key: 'Enter' });
    await channels.snapshot('url:shop', { since: 'last' });
  });
  assert.deepEqual(calls, [{ kind: 'click', ref: 'e1', page: 3 }, { kind: 'press', key: 'Enter', page: undefined }, ['url:shop', { since: 'last' }]]);
  assert.deepEqual(ledger, []);
  assert.equal(actor.channel, 'browser.cdp', 'every entry of the call says where it happened');
});

test('a plugin module brings a channel without a change of the core', async () => {
  const registry = new CapabilityRegistry(), config = { browser: {}, capabilities: { plugins: [{ module: './examples/plugins/channel-memory.mjs' }] } } as unknown as AppConfig;
  assert.deepEqual(await loadPlugins(config, registry, undefined as never), ['example.memory']);
  assert.deepEqual(registry.channels.map(({ manifest: { id } }) => id), ['example.memory']);
  assert.deepEqual(registry.list(), [], 'it fills no slot');
});

type Result = { content: Array<{ text: string }>; isError?: boolean };
const valueOf = ({ content: [{ text }] }: Result) => JSON.parse(text.startsWith('[UNTRUSTED') ? text.slice(text.indexOf('\n') + 1, text.lastIndexOf('\n[END_')) : text);

test('an agent finds the second channel, works in it with the tools it has, and the ledger says why it went there', async () => {
  const s = await accessServer(), channel = memory(), client = new Client({ name: 'codex', version: '1' });
  s.runtime.capabilities.channels.push(channel);
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${s.base}/mcp?profile=core`)));
    const call = async (name: string, args: Record<string, unknown>) => { const result = await client.callTool({ name, arguments: args }) as Result; return { error: Boolean(result.isError), value: valueOf(result), text: result.content[0].text }; };
    const { tools } = await client.listTools();
    assert.match(tools.find(({ name }) => name === 'discover')!.description!, /outside tabs \(example\.memory\)/);

    const found = await call('discover', { query: 'channels' });
    assert.match(found.text, /^\[UNTRUSTED/, 'the titles of windows are data');
    const [tabs, windows] = found.value.channels;
    assert.deepEqual([tabs.id, tabs.available, tabs.page], ['browser.cdp', true, 'a tab id, as always']);
    assert.ok(tabs.runsOn.some((part: { id: string }) => part.id === 'chrome'));
    assert.deepEqual([windows.id, windows.page, windows.open[0]], ['example.memory', 'example.memory:window/<id>', { page: 'example.memory:window/notes', title: 'Notes' }]);

    const page = windows.open[0].page as string;
    const seen = await call('snapshot', { page });
    const ref = /(e\d+)\] textbox/.exec(seen.value.text)![1], save = /(e\d+)\] button/.exec(seen.value.text)![1];
    assert.equal((await call('act', { page, kind: 'fill', fields: { [ref]: 'Milk, private' } })).value.channel, 'example.memory');
    assert.equal((await call('act', { page, kind: 'click', ref: save })).error, false);
    assert.deepEqual(channel.windows.get('notes')!.saved, ['Milk, private']);

    const refused = async (tool: string, args: Record<string, unknown>) => { const { error, value } = await call(tool, { page, ...args }); assert.equal(error, true); return [value.code, value.reason, value.state].filter(Boolean).join(' '); };
    assert.equal(await refused('screenshot', {}), 'NO_CHANNEL NEED_NOT_SERVED');
    assert.equal(await refused('act', { kind: 'press', key: 'Enter' }), 'NO_CHANNEL NEED_NOT_SERVED');
    assert.equal(await refused('act', { kind: 'click', ref: 'e99' }), 'STALE_REF');
    assert.equal(await refused('act', { kind: 'click', ref: save, expect: { text: 'x' } }), 'USAGE');
    assert.equal(await refused('act', { kind: 'click', selector: 'button' }), 'USAGE');
    assert.equal(await refused('read', {}), 'USAGE');
    assert.equal(await refused('act', { page: 'nothing.here:window/1', kind: 'click', ref: save }), 'NO_CHANNEL CHANNEL_UNKNOWN');
    channel.unavailable = { code: 'DESKTOP_LOCKED', reason: 'the screen is locked' };
    assert.equal(await refused('act', { kind: 'click', ref: save }), 'NO_CHANNEL CHANNEL_UNAVAILABLE DESKTOP_LOCKED');
    assert.deepEqual((await call('discover', { query: '通道' })).value.channels[1].code, 'DESKTOP_LOCKED');
    channel.unavailable = undefined;
    s.runtime.setPaused(true);
    assert.equal(await refused('act', { kind: 'click', ref: save }), 'PAUSED');
    s.runtime.setPaused(false);
    s.runtime.setSafetyConfig({ ...s.runtime.getConfig().safety, mode: 'dry-run' } as never);
    await call('act', { page, kind: 'fill', fields: { [ref]: 'not written' } });
    assert.match((await call('snapshot', { page })).value.text, /textbox "Note" empty/, 'the owner asked for dry runs, and this is one');

    const events = s.audit.all(), placed = events.filter(event => event.action === 'channel.placed').map(event => event.detail as Record<string, unknown>);
    assert.deepEqual([placed[1].channel, placed[1].by, placed[1].how, placed[1].verb], ['example.memory', 'named', 'element', 'act']);
    assert.ok(placed.some(({ reason }) => reason === 'CHANNEL_UNKNOWN'));
    const steps = events.filter(event => event.action === 'fill' && event.status === 'success');
    assert.deepEqual(steps[0].target, { channel: 'example.memory', kind: 'window', id: 'notes' });
    assert.equal(steps[0].actor?.channel, 'example.memory');
    assert.doesNotMatch(JSON.stringify(events), /Milk/, 'what was typed is not kept');
  } finally { await client.close(); await s.close(); }
});

test('a token for some profiles does not reach past the tabs, nor see what is open there', async () => {
  const s = await accessServer({ access: 'token' });
  s.runtime.capabilities.channels.push(memory());
  try {
    const made = await s.send('/api/tokens', { token: s.master(), body: { scopes: ['read', 'act'], profiles: ['work'] } });
    const { error, value } = await s.call(made.body.token, 'act', { page: 'example.memory:window/notes', kind: 'click', ref: 'e2' });
    assert.deepEqual([error, value.code], [true, 'ACCESS_DENIED']);
    const listed = await channelsOf(s.runtime).report(false) as Array<{ open?: unknown }>;
    assert.ok(listed.every(item => item.open === undefined));
  } finally { await s.close(); }
});

test('gate: the contract between channels holds types only', () => {
  const rules = (path: string, text: string) => scanSource(path, text).map(({ rule }) => rule);
  assert.deepEqual(rules('src/core/channel.ts', "import type { A } from './a.js';\nexport interface B { a: A }\nexport type C = B;"), []);
  for (const code of ['export const ids = [];', "import { a } from './a.js';", 'export function f() {}', 'export enum E { A }']) assert.deepEqual(rules('src/core/channel.ts', code), ['types-only'], code);
  assert.deepEqual(rules('src/core/other.ts', 'export const ids = [];'), []);
});
