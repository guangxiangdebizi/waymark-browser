import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { AppConfig, PageSummary, RefInfo, SnapshotResult } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { runAs, type Actor } from '../src/audit/Actor.js';

// What an agent is told after acting, against real Chrome and local fixtures (issue #6, items 1-3):
// tabs an action opened, `type` with nothing editable focused, field values in snapshots and changes (never secrets),
// and names for icon buttons and image links, with inferred names marked as such.
const fixtures: Record<string, string> = { '/basic': 'basic.html', '/tabs': 'feedback-tabs.html', '/form': 'feedback-form.html', '/icons': 'feedback-icons.html' };
const fixture = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://fixture');
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (url.pathname === '/landing') return res.end(`<!doctype html><title>Landing ${url.searchParams.get('from')}</title><h1>Landing</h1><p>q=${url.searchParams.get('q') ?? ''}</p>`);
  if (url.pathname === '/frame') return res.end('<!doctype html><title>Frame</title><input id="inner-input" aria-label="Inside frame">');
  const file = fixtures[url.pathname];
  if (!file) { res.statusCode = 404; return res.end('not found'); }
  res.end(readFileSync(resolve('tests/fixtures', file)));
});
await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r));
const address = fixture.address();
if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
const base = `http://127.0.0.1:${address.port}`;
const directory = mkdtempSync(join(tmpdir(), 'waymark-feedback-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'),
  server: { host: '127.0.0.1', port: 0 },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 20, readLimit: 10000, systemPasteSettleMs: 20, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', keyboard: 'action.keyboard.fast', pacing: 'action.pacing.off', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const agent: Actor = { agent: 'claude-code', source: 'declared', session: 'feedback-e2e', window: 'cc #1', transport: 'mcp-http' };
const as = <T>(work: () => Promise<T>) => runAs(agent, work);

type ActResult = { ok: boolean; changes?: { added?: string[]; changed?: string[]; snapshot?: string }; opened?: Array<{ id: number; url: string; title: string }>; note?: string };
const act = (input: Parameters<BrowserRuntime['act']>[0]) => as(() => runtime.act(input)) as Promise<ActResult>;
/** The ref Waymark stamped on the element a CSS selector finds (after a snapshot). */
async function ref(pageId: number, selector: string): Promise<string> {
  const value = await (await runtime.getPage(pageId)).evaluate(s => document.querySelector(s)?.getAttribute('data-agent-ref') ?? '', selector);
  assert.ok(value, `no ref on ${selector}`);
  return value;
}
const changedLine = (result: ActResult, refId: string) => result.changes?.changed?.find(line => line.startsWith(`[ref=${refId}] `)) ?? '';
const lineOf = (snapshot: SnapshotResult, refId: string) => snapshot.text.split('\n').find(line => line.startsWith(`[ref=${refId}] `)) ?? '';
const tabs = async () => await runtime.tabs('list') as PageSummary[];

try {
  await runtime.launch();

  // 1. Tabs opened by an action are reported, and the acting agent is recorded as their opener.
  const home = await as(() => runtime.tabs('new', undefined, `${base}/tabs`)) as { id: number };
  await runtime.snapshot(home.id);
  const blank = await act({ page: home.id, kind: 'click', ref: await ref(home.id, 'a[target="_blank"]') });
  assert.equal(blank.ok, true);
  assert.equal(blank.opened?.length, 1, JSON.stringify(blank));
  const fromLink = blank.opened![0];
  assert.notEqual(fromLink.id, home.id);
  assert.equal(fromLink.url, `${base}/landing?from=blank`);
  assert.equal(fromLink.title, 'Landing blank');
  assert.match(blank.note ?? '', new RegExp(`opened tab ${fromLink.id}\\b`));
  const listed = (await tabs()).find(tab => tab.id === fromLink.id);
  assert.deepEqual(listed?.openedBy, { agent: 'claude-code', session: 'feedback-e2e', window: 'cc #1' });
  assert.equal(runtime.openerOf(fromLink.id)?.agent, 'claude-code');
  const ledgerOpen = runtime.audit.list(50, event => event.action === 'tabs.new' && event.pageId === fromLink.id)[0];
  assert.ok(ledgerOpen, 'tab opened by an action is in the ledger');
  assert.equal(ledgerOpen.actor?.agent, 'claude-code');
  assert.deepEqual(ledgerOpen.target, { from: home.id, via: 'click', ref: await ref(home.id, 'a[target="_blank"]') });
  // The opened tab is usable straight away.
  assert.match((await runtime.read(fromLink.id)).text, /Landing/);

  const scripted = await act({ page: home.id, kind: 'click', ref: await ref(home.id, 'button[onclick^="window.open"]') });
  assert.equal(scripted.opened?.length, 1, JSON.stringify(scripted));
  assert.equal(scripted.opened![0].url, `${base}/landing?from=script`);

  await act({ page: home.id, kind: 'type', ref: await ref(home.id, 'input[name="q"]'), value: 'abc' });
  const pressed = await act({ page: home.id, kind: 'press', key: 'Enter' });
  assert.equal(pressed.opened?.length, 1, JSON.stringify(pressed));
  assert.equal(pressed.opened![0].url, `${base}/landing?from=form&q=abc`);
  assert.equal(pressed.opened![0].title, 'Landing form');
  assert.equal(runtime.openerOf(pressed.opened![0].id)?.agent, 'claude-code');

  // Ordinary steps report no tabs: no `opened`, no `note`.
  const before = (await tabs()).length;
  for (const step of [
    async () => act({ page: home.id, kind: 'click', ref: await ref(home.id, 'a[href="#here"]') }),
    async () => act({ page: home.id, kind: 'click', ref: await ref(home.id, 'button:not([onclick^="window.open"])') }),
    async () => act({ page: home.id, kind: 'type', ref: await ref(home.id, '#note'), value: 'plain' }),
    () => act({ page: home.id, kind: 'press', key: 'Tab' }),
    () => act({ page: home.id, kind: 'scroll', direction: 'down', amount: 1 })
  ]) {
    const result = await step();
    assert.equal('opened' in result, false, JSON.stringify(result));
    assert.equal('note' in result, false, JSON.stringify(result));
  }
  assert.equal((await tabs()).length, before);
  // Another agent opening a tab while this step runs: the tab is theirs, not reported as opened by this step.
  const codex: Actor = { agent: 'codex', source: 'declared', session: 'other', transport: 'mcp-http' };
  const [counted, theirs] = await Promise.all([
    act({ page: home.id, kind: 'click', ref: await ref(home.id, 'button:not([onclick^="window.open"])') }),
    new Promise(r => setTimeout(r, 30)).then(() => runAs(codex, () => runtime.tabs('new', undefined, `${base}/landing?from=codex`))) as Promise<{ id: number }>
  ]);
  assert.equal('opened' in counted, false, JSON.stringify(counted));
  assert.equal((await tabs()).find(tab => tab.id === theirs.id)?.openedBy?.agent, 'codex');
  console.log(`tabs: _blank link, window.open and a form submitted with press each reported their new tab; ordinary steps reported none`);

  // 2a. Field values in snapshots: ordinary values readable (long ones cut), secrets never.
  const form = await as(() => runtime.tabs('new', undefined, `${base}/form`)) as { id: number };
  const formPage = await runtime.getPage(form.id);
  await formPage.setInputFiles('#f9', { name: 'secret-scan.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4') });
  let snap = await runtime.snapshot(form.id);
  assert.match(lineOf(snap, await ref(form.id, '#name')), /text "Customer name" filled value="Tom"$/);
  assert.match(lineOf(snap, await ref(form.id, '#promo')), / filled value="SPRING-10"$/);
  assert.match(lineOf(snap, await ref(form.id, '#email')), / filled value="tom@example.test"$/);
  assert.match(lineOf(snap, await ref(form.id, '#locked')), / filled value="fixed"$/);
  assert.match(lineOf(snap, await ref(form.id, '#city')), / empty$/);
  const secrets = ['pw-plain-1', 'cardnum-plain-4111', 'csc-plain-737', 'otp-plain-9921', 'newpw-plain', 'curpw-plain', 'cardname-plain-4242', 'vcode-plain-5521', 'secret-scan'];
  for (const id of ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9']) assert.match(lineOf(snap, await ref(form.id, `#${id}`)), / filled \(value hidden\)$/, id);
  assert.match(lineOf(snap, await ref(form.id, '#f10')), / empty$/);
  for (const secret of secrets) assert.equal(JSON.stringify(snap).includes(secret), false, `${secret} shown in a snapshot`);

  // 2b. Changes after an action show the entered value, so the agent can check it without submitting.
  const typed = await act({ page: form.id, kind: 'type', ref: await ref(form.id, '#city'), value: '李雷' });
  assert.ok(changedLine(typed, await ref(form.id, '#city')).endsWith(' filled value="李雷"'), JSON.stringify(typed.changes));
  const long = 'Please deliver to the back door; the front gate is locked after six in the evening. Thanks!';
  assert.ok(long.length > 60);
  const filled = await act({ page: form.id, kind: 'fill', fields: [{ ref: await ref(form.id, '#comment'), value: long }, { ref: await ref(form.id, '#name'), value: 'Jerry' }] });
  const commentLine = changedLine(filled, await ref(form.id, '#comment'));
  assert.ok(commentLine.endsWith(` filled value=${JSON.stringify(long.slice(0, 60) + '…')} (${long.length} chars)`), commentLine);
  assert.equal(commentLine.includes(long.slice(60)), false);
  assert.ok(filled.changes?.changed?.some(line => line.endsWith('filled value="Jerry"')), JSON.stringify(filled.changes));
  // A secret field going from empty to filled is reported as filled, without the value.
  const expiry = await act({ page: form.id, kind: 'type', ref: await ref(form.id, '#f10'), value: '12/30' });
  assert.ok(changedLine(expiry, await ref(form.id, '#f10')).endsWith(' filled (value hidden)'), JSON.stringify(expiry.changes));
  const secretFill = await act({ page: form.id, kind: 'fill', fields: [{ ref: await ref(form.id, '#f1'), value: 'pw-typed-2' }, { ref: await ref(form.id, '#f4'), value: 'otp-typed-3' }] });
  for (const result of [expiry, secretFill]) for (const secret of ['12/30', 'pw-typed-2', 'otp-typed-3', ...secrets]) assert.equal(JSON.stringify(result).includes(secret), false, `${secret} shown in changes`);
  console.log('values: ordinary fields show their value (cut at 60 characters) in snapshots and changes; password, card, one-time-code and file fields show only "filled"');

  // 2c. `type` without a ref needs an editable field in focus; nothing is typed otherwise.
  const city = () => formPage.inputValue('#city');
  const refusals: Array<[string, () => Promise<unknown>, RegExp]> = [
    ['a button', async () => act({ page: form.id, kind: 'click', ref: await ref(form.id, '#plain') }), /^Nothing to type into: focus is on button "Plain button" \[ref=e\d+\]/],
    ['nothing', () => formPage.evaluate('document.activeElement.blur()'), /^Nothing to type into: nothing has focus\./],
    ['a read-only field', () => formPage.focus('#locked'), /^Nothing to type into: focus is on read-only text "Locked" \[ref=e\d+\]/],
    ['a checkbox', () => formPage.focus('#agree'), /^Nothing to type into: focus is on checkbox "Agree to terms" \[ref=e\d+\]/]
  ];
  for (const [what, focus, expected] of refusals) {
    await focus();
    await assert.rejects(() => act({ page: form.id, kind: 'type', value: 'stray' }), (error: Error) => {
      assert.match(error.message, expected, what);
      assert.match(error.message, /--ref eN/);
      assert.match(error.message, /press/);
      return true;
    });
    const failed = runtime.audit.list(5, event => event.action === 'type' && event.status === 'failure')[0];
    assert.match(failed?.error ?? '', /^Nothing to type into/, `ledger records the refusal (${what})`);
  }
  assert.equal(await city(), '李雷');
  assert.equal(await formPage.evaluate(() => document.body.innerText.includes('stray')), false);
  for (const id of ['locked', 'name', 'comment']) assert.equal((await formPage.inputValue(`#${id}`)).includes('stray'), false);

  // Editable focus keeps working: a text field, contenteditable, same-origin, design-mode and other-origin iframes.
  await act({ page: form.id, kind: 'click', ref: await ref(form.id, '#city') });
  await formPage.evaluate(() => { const el = document.querySelector('#city') as HTMLInputElement; el.setSelectionRange(el.value.length, el.value.length); });
  const caret = await act({ page: form.id, kind: 'type', value: ' Jr' });
  assert.equal(caret.ok, true);
  assert.equal(await city(), '李雷 Jr');
  assert.ok(caret.changes?.changed?.some(line => line.endsWith('filled value="李雷 Jr"')), JSON.stringify(caret.changes));
  await act({ page: form.id, kind: 'click', ref: await ref(form.id, '#editor') });
  await act({ page: form.id, kind: 'type', value: 'rich text' });
  assert.equal(await formPage.textContent('#editor'), 'rich text');
  await formPage.frameLocator('#inner').locator('#inner-input').focus();
  await act({ page: form.id, kind: 'type', value: 'framed' });
  assert.equal(await formPage.frameLocator('#inner').locator('#inner-input').inputValue(), 'framed');
  await formPage.frameLocator('#rich').locator('body').click();
  await act({ page: form.id, kind: 'type', value: ' more' });
  assert.match(await formPage.frameLocator('#rich').locator('body').innerText(), /more/);
  const remote = formPage.frames().find(frame => frame.url().startsWith(`http://localhost:${address.port}/frame`));
  assert.ok(remote, 'other-origin frame loaded');
  await remote.focus('#inner-input');
  await act({ page: form.id, kind: 'type', value: 'remote' });
  assert.equal(await remote.inputValue('#inner-input'), 'remote');
  console.log('type: refused for a button, nothing focused, a read-only field and a checkbox; works at the caret of fields, contenteditable and iframes');

  // What the ledger keeps: no values at all, ordinary or secret (snapshots on disk keep filled/empty only).
  await runtime.audit.flush();
  const stored = [readFileSync(join(config.audit.directory, 'events.jsonl'), 'utf8'), ...readdirSync(join(config.audit.directory, 'snapshots')).map(file => readFileSync(join(config.audit.directory, 'snapshots', file), 'utf8'))].join('\n');
  for (const value of ['SPRING-10', 'tom@example.test', '李雷', 'Jerry', long.slice(0, 30), 'rich text', ...secrets, '12/30', 'pw-typed-2', 'otp-typed-3']) assert.equal(stored.includes(value), false, `${value} written to the audit directory`);
  assert.match(stored, /text \\"Customer name\\" filled/);

  // 3. Names for icon buttons and image links; real accessible names stay as they are, inferred ones are marked.
  const icons = await as(() => runtime.tabs('new', undefined, `${base}/icons`)) as { id: number };
  snap = await runtime.snapshot(icons.id);
  const named = async (selector: string): Promise<RefInfo> => snap.refs[await ref(icons.id, selector)];
  const expected: Array<[string, string, boolean]> = [
    ['#aria', 'Close dialog', false],
    ['#labelled', 'Profile page', false],
    ['#titled', 'Settings', false],
    ['#alt', 'Search', false],
    ['#altlink', '鸿蒙高校创新赛', false],
    ['#svgtitle', 'Home', false],
    ['#texted', 'Save draft', false],
    ['#use', '(icon: login)', true],
    ['#cls', '(icon: write)', true],
    ['#fa', '(icon: bell)', true],
    ['#rolebtn', '(icon: share)', true],
    ['#tip', '(tooltip: Download report)', true],
    ['#imglink', '(link: /activity/spring-sale?ref=home)', true],
    ['#imgbtn', '(image: upload-cloud)', true],
    ['#decorative', '(link: other.example/news/today)', true],
    ['#tokenlink', '(link: /reset?user=7&token=***)', true]
  ];
  for (const [selector, name, inferred] of expected) {
    const info = await named(selector);
    assert.equal(info?.name, name, selector);
    assert.equal(Boolean(info.nameInferred), inferred, `${selector} inferred`);
    assert.ok(lineOf(snap, info.ref).includes(` ${JSON.stringify(name)}`), lineOf(snap, info.ref));
  }
  assert.equal(snap.text.split('\n').filter(line => line.startsWith('[ref=') && line.includes(' ""')).length, 0, `unnamed elements left:\n${snap.text}`);
  assert.equal(JSON.stringify(snap).includes('tok-plain-77'), false, 'link token shown in a name');
  console.log(`names: ${expected.filter(e => !e[2]).length} accessible names kept, ${expected.filter(e => e[2]).length} inferred names marked "(kind: ...)"; no unnamed controls`);

  // Existing fixture: names and the password field are unchanged.
  const basic = await runtime.tabs('new', undefined, `${base}/basic`) as { id: number };
  const basicSnap = await runtime.snapshot(basic.id);
  assert.ok(Object.values(basicSnap.refs).some(r => r.role === 'button' && r.name === 'Run search' && !r.nameInferred));
  assert.ok(Object.values(basicSnap.refs).some(r => r.name === 'Search value'));
  assert.equal(basicSnap.text.includes('do-not-record-this'), false);
  console.log('AGENT FEEDBACK E2E PASS: opened tabs + type focus guard + field values without secrets + icon and image names');
} finally {
  await runtime.close();
  await new Promise<void>(r => fixture.close(() => r()));
  rmSync(directory, { recursive: true, force: true });
}
