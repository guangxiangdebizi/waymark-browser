import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import type { ClipboardCapability } from '../src/capabilities/ClipboardProvider.js';
import { loadConfig } from '../src/config.js';
import { removeDir } from './fixtures/removeDir.js';
import { tellOfPress } from '../src/browser/perception/evaluateResult.js';

// Editors as sites build them. Each keeps its text in blocks with a trailing <br> and a zero-width character, so the
// DOM text never equals or ends with what was pasted. They differ in how they take a paste:
//   claims  - preventDefault, then render (Draft.js, ProseMirror)
//   sync    - renders at once and does not call preventDefault
//   async   - renders 60 ms later and does not call preventDefault
//   native  - has no paste handler; tidies what the browser inserted
//   hint    - its paste handler only removes the placeholder: the text still has to be inserted
// sync and async refuse the browser's own insertion in beforeinput, as controlled editors do, and accept typed text.
const EDITORS = `
function editor(el, how) {
  let model = '';
  const render = () => { el.innerHTML = model.split('\\n').map(line => '<div data-block><span></span><br data-text="true"></div>').join(''); model.split('\\n').forEach((line, i) => { el.children[i].firstChild.textContent = line + '\\u200b'; }); };
  if (how === 'native') { el.addEventListener('input', () => { if (!el.querySelector('br[data-text]')) { const end = document.createElement('div'); end.innerHTML = '\\u200b<br data-text="true">'; el.append(end); } }); return; }
  if (how === 'hint') { el.innerHTML = '<span contenteditable="false">Write here</span>'; el.addEventListener('paste', () => { el.className = 'used'; el.querySelector('span')?.remove(); }); return; }
  render();
  el.addEventListener('paste', event => {
    const take = text => { model += text; render(); };
    const text = event.clipboardData.getData('text/plain');
    if (how === 'claims') event.preventDefault();
    if (how === 'async') setTimeout(take, 60, text); else take(text);
  });
  el.addEventListener('beforeinput', event => {
    event.preventDefault();
    if (event.inputType === 'insertText') { model += event.data; render(); }
  });
}`;
const COUNT = "window.pastes = 0; addEventListener('paste', () => { pastes++; }, true);";
const box = (name: string) => `<div id="${name}" aria-label="${name}" role="textbox" contenteditable="true" style="min-height:30px;border:1px solid"></div>`;
const PAGE = `<!doctype html><title>Editors</title><body>
<input id="input" aria-label="input"><textarea id="textarea" aria-label="textarea" rows="3"></textarea>
${['plain', 'claims', 'sync', 'async', 'native', 'hint'].map(box).join('')}
<div id="host"></div><x-field id="wrapped" role="textbox" aria-label="wrapped" tabindex="0"></x-field><iframe src="/frame" width="400" height="60"></iframe>
<script>${COUNT}${EDITORS}
for (const how of ['claims', 'sync', 'async', 'native', 'hint']) editor(document.getElementById(how), how);
const inner = document.createElement('div');
document.getElementById('host').attachShadow({ mode: 'open' }).append(inner);
inner.attachShadow({ mode: 'open' }).innerHTML = '<input id="shadow-input" aria-label="shadow-input"><textarea id="shadow-textarea" aria-label="shadow-textarea"></textarea><div id="shadow-async" aria-label="shadow-async" role="textbox" contenteditable="true" style="min-height:30px"></div>';
document.getElementById('wrapped').attachShadow({ mode: 'open', delegatesFocus: true }).innerHTML = '<input id="wrapped-input">';
editor(inner.shadowRoot.getElementById('shadow-async'), 'async');
</script></body>`;

const SINGLE = 'pasted-secret-7351 one line';
const MULTI = 'pasted-secret-7351 first\nsecond line\n\nlast line';
const FIELDS = ['input', 'textarea', 'plain', 'claims', 'sync', 'async', 'native', 'hint', 'shadow-input', 'shadow-textarea', 'shadow-async', 'framed'];
/** What a person sees, whatever blocks and invisible characters the editor adds. */
const visible = (text: string) => text.replace(/[\s\u200b]/g, '');

for (const provider of ['virtual', 'system'] as const) {
  test(`#73: ${provider} clipboard inserts pasted text exactly once in every kind of field`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'wm-73-'));
    const server = createServer((req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(req.url === '/frame' ? `<!doctype html><input id="framed" aria-label="framed"><script>${COUNT}</script>` : PAGE);
    });
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
    const config = loadConfig('server', { quiet: true });
    Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20, systemPasteSettleMs: 150 });
    config.browser.ambientMouse.enabled = false;
    config.settingsFile = join(dir, 'settings.json');
    config.audit.directory = join(dir, 'audit');
    config.audit.captureScreenshots = false;
    config.challenge.ocrPrewarm = 'off';
    config.capabilities.pacing = 'action.pacing.off';
    const capabilities = await createCapabilities(config);
    const audit = new AuditLog(config.audit.directory);
    const runtime = new BrowserRuntime(config, audit, capabilities);
    try {
      runtime.setClipboardProvider(`action.clipboard.${provider}`);
      const helper = await runtime.getPage((await runtime.tabs('new', undefined, url) as { id: number }).id);
      // The OS clipboard layer is stubbed: the text goes into headless Chrome's own in-process clipboard, which Ctrl+V
      // reads, so the user's clipboard is neither read nor written.
      const system = capabilities.get('action.clipboard.system') as unknown as ClipboardCapability;
      system.write = async text => {
        // A page copies only shortly after a press.
        await tellOfPress(helper);
        assert.ok(await helper.evaluate(value => {
          document.addEventListener('copy', event => { event.clipboardData!.setData('text/plain', value); event.preventDefault(); }, { once: true });
          return document.execCommand('copy');
        }, text), 'the stub could not fill the browser clipboard');
      };
      const { id } = await runtime.tabs('new', undefined, url) as { id: number };
      const page = await runtime.getPage(id);
      const fieldOf = (field: string) => (field === 'framed' ? page.frameLocator('iframe') : page).locator(`#${field}`);
      const contentOf = (field: string) => fieldOf(field).evaluate(el => 'value' in el ? String(el.value) : el.textContent ?? '');
      for (const [kind, text] of [['single line', SINGLE], ['multi-line', MULTI]] as const) for (const field of FIELDS) {
        await t.test(`${field}, ${kind}`, async () => {
          await page.goto(url);
          const { refs } = await runtime.snapshot(id);
          const ref = Object.values(refs).find(item => item.name === field)?.ref;
          assert.ok(ref, `${field} has a ref, also in shadow roots and frames`);
          await runtime.act({ page: id, kind: 'paste', ref, value: text });
          await page.waitForTimeout(150); // anything inserted late would show here
          const content = await contentOf(field);
          assert.equal(visible(content), visible(text));
          if (field.endsWith('textarea')) assert.equal(content, text);
          const pastes = await Promise.all(page.frames().map(frame => frame.evaluate(() => (window as unknown as { pastes: number }).pastes)));
          assert.equal(pastes.reduce((sum, count) => sum + count), 1, 'the page sees one paste event');
        });
      }
      await t.test('act paste through a custom element whose input is in its shadow root', async () => {
        await page.goto(url);
        const { refs } = await runtime.snapshot(id);
        await runtime.act({ page: id, kind: 'paste', ref: Object.values(refs).find(item => item.name === 'wrapped')!.ref, value: SINGLE });
        await page.waitForTimeout(150);
        assert.equal(await contentOf('wrapped-input'), SINGLE);
      });
      await t.test('act paste with a selector', async () => {
        await page.goto(url);
        await runtime.act({ page: id, kind: 'paste', selector: '#claims', value: MULTI });
        await page.waitForTimeout(150);
        assert.equal(visible(await contentOf('claims')), visible(MULTI));
      });
      await t.test('pasting the same text over the selected text leaves it once', async () => {
        await page.goto(url);
        await page.evaluate(value => {
          const el = document.querySelector('textarea')!;
          el.value = value;
          el.addEventListener('focus', () => setTimeout(() => el.select()));
          el.addEventListener('mouseup', () => setTimeout(() => el.select()));
        }, SINGLE);
        const { refs } = await runtime.snapshot(id);
        await runtime.act({ page: id, kind: 'paste', ref: Object.values(refs).find(item => item.name === 'textarea')!.ref, value: SINGLE });
        assert.equal(await contentOf('textarea'), SINGLE);
      });
      await audit.flush();
      for (const entry of readdirSync(config.audit.directory, { recursive: true, withFileTypes: true })) {
        if (entry.isFile()) assert.ok(!readFileSync(join(entry.parentPath, entry.name)).includes('pasted-secret'), `${entry.name} holds the pasted text`);
      }
    } finally {
      await runtime.close();
      server.close();
      try { removeDir(dir); } catch { /* Windows may still hold the closed browser's files */ }
    }
  });
}
