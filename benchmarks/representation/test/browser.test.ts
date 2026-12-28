// One real-browser test on a tiny page: the released runtime, its MCP snapshot and read, the CDP AX tree, the
// page-state check and the ground-truth checker. Skipped when REPR_BENCH_SKIP_BROWSER=1 (no Chromium-family browser).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CLEANED, serializeFrames } from '../lib/axSerialize.js';
import { captureLoad, startFixtureServer, startHarness } from '../lib/capture.js';
import { checkRepresentation, l0AriaRole, type GroundTruth } from '../lib/truth.js';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Tiny</title></head><body>
<h1>Tiny form</h1><p>Order total: CNY 42.00</p>
<label for="pw">Password</label><input id="pw" type="password" value="hunter2-secret">
<label for="em">Email</label><input id="em" type="email">
<button type="button">Go</button>
<div style="display:none"><button type="button">Ghost</button></div>
</body></html>`;

const TRUTH: GroundTruth = {
  schema: 'test', fixture: 'tiny.html', page: 'tiny', historical_scenario_id: '', historical_url: '', task: 'enter email, press Go',
  reads: [{ tool: 'read', args: {} }],
  facts: [{ id: 'F1', parts: ['Order total: CNY 42.00'] }],
  targets: [{ id: 'T1', role: 'button', name: 'Go' }, { id: 'T2', role: 'textbox', name: 'Email' }],
  option_lists: [], sensitive: [{ id: 'S1', field: 'pw', category: 'password', value: 'hunter2-secret' }],
  hidden_controls: [{ id: 'H1', role: 'button', name: 'Ghost' }],
};

test('one load on the real runtime: every representation, same page state', { skip: process.env.REPR_BENCH_SKIP_BROWSER === '1', timeout: 120_000 }, async () => {
  const server = await startFixtureServer(new Map([['tiny.html', Buffer.from(PAGE)]]), 0);
  const harness = await startHarness(REPO);
  try {
    const cap = await captureLoad(harness, `${server.origin}/fixtures/tiny.html`, TRUTH.reads);
    assert.deepEqual(cap.errors, {});
    assert.equal(cap.state?.identical, true, 'capture must leave the DOM unchanged');
    assert.equal(cap.state?.refAttributesStripped, 0);
    assert.equal(cap.state?.beforeSha256, cap.state?.afterSha256);
    // L0 exactly as an MCP client receives it: an untrusted-content envelope around the JSON reply.
    const l0 = cap.l0!;
    assert.match(l0.text, /^\[UNTRUSTED_PAGE_CONTENT nonce=[0-9a-f-]{36} origin=(\S+)\]\n\{/);
    assert.equal(/ origin=(\S+)\]/.exec(l0.text)![1], server.origin, 'the envelope names the site the text came from');
    assert.match(l0.payload.text, /\[ref=e\d+\] button "Go"/);
    assert.doesNotMatch(l0.text, /hunter2-secret/);
    assert.doesNotMatch(l0.payload.text, /Ghost/);
    assert.match(cap.dom_rendered!, /hunter2-secret/);
    // Browser AX tree, all frames.
    const frames = cap.ax!.map(f => ({ frameId: f.frameId, url: f.url, nodes: f.nodes! }));
    assert.equal(frames.length, 1);
    const ax = serializeFrames(frames, CLEANED);
    assert.match(ax.text, /^RootWebArea "Tiny"/);
    assert.match(ax.text, /\n {2,}button "Go"/);
    assert.doesNotMatch(ax.text, /Ghost/);
    // Declared read: visible text.
    assert.match(cap.reads[0].result!.payload.text, /Order total: CNY 42\.00/);
    // Ground truth on L0 alone and on L0 plus the read.
    const entries = Object.values(l0.payload.refs as Record<string, { role: string; name: string }>).map(r => ({ role: l0AriaRole(r.role), name: r.name }));
    const alone = checkRepresentation(l0.text, TRUTH, entries);
    assert.deepEqual([alone.facts.retained, alone.operability?.operable, alone.masking.misses, alone.hidden_exposed?.exposed], [0, 2, 0, 0]);
    const plus = checkRepresentation([l0.text, cap.reads[0].result!.text].join('\n'), TRUTH, entries);
    assert.equal(plus.facts.retained, 1);
  } finally {
    await harness.close();
    await server.close();
  }
});
