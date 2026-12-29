import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppConfig } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { CONTROL_ROLES, readDeclaredControls, type ControlCounts, type DeclaredControls } from '../src/browser/declaredControls.js';
import { removeDir } from './fixtures/removeDir.js';
import { pageCatalog } from '../src/i18n.js';

// What the takeover card shows (GET /api/challenges/:id/controls): the controls a page declares, as headless Chrome's
// accessibility tree reports them, the same way for the document and for frames of its own and of another site.
// Plain local forms only: no challenge broker runs here, so no job is created and nothing is clicked or typed.
// Run: npm run test:controls (Chrome found as for every headless test; set WAYMARK_CHROME if needed).
const serve = (route: (path: string, port: number) => string) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(route(new URL(req.url ?? '/', 'http://x').pathname, (server.address() as { port: number }).port));
  });
  return new Promise<{ server: Server; port: number }>(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as { port: number }).port })));
};
const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Form</title></head><body>${body}</body></html>`;
// The same plain controls everywhere: a volume range, a custom ARIA slider, a checkbox, a button and a text field.
const FORM = `<label>Volume <input type="range" min="0" max="10" value="3"></label>
  <div role="slider" tabindex="0" aria-valuenow="5" aria-valuemin="0" aria-valuemax="10" aria-label="Balance">|</div>
  <label><input type="checkbox"> Remember me</label> <button type="button">Save</button> <input type="text" aria-label="Your name">`;
const PIXEL = 'data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==';
let otherPort = 0;
const routes: Record<string, () => string> = {
  '/form': () => page(FORM),
  // Only frames: one of this site, one of another site (127.0.0.1 and localhost are different sites, so Chrome renders it
  // in a process of its own), and that one holds a frame of its own site again.
  '/framed': () => page(`<iframe src="/form" width="400" height="160"></iframe><iframe src="http://localhost:${otherPort}/form-nested" width="400" height="260"></iframe>`),
  // Nothing declared: a drawing surface, a picture, a frame holding only a canvas, and a clickable div without tabindex or role.
  '/pictures': () => page(`<canvas width="300" height="150"></canvas><img src="${PIXEL}" width="40" height="40" alt="">
    <div onclick="this.dataset.hit = 1" style="width:120px;height:40px;background:#ccc">drag here</div><iframe src="/canvas" width="320" height="170"></iframe>`),
  '/canvas': () => page('<canvas width="300" height="150"></canvas>'),
  // Focusable without a role, and controls a person cannot see or that are hidden from assistive technology.
  '/undeclared': () => page(`<div tabindex="0" style="width:80px;height:30px">tab stop</div>
    <div style="display:none"><input type="range"><button>Hidden</button></div><div aria-hidden="true"><input type="checkbox"></div>
    <input type="number" aria-label="Count"><select aria-label="Size"><option>S</option></select>`)
};
const site = await serve(path => routes[path]?.() ?? page('<p>plain</p>'));
const other = await serve(path => path === '/form-nested' ? page(`${FORM}<iframe src="/form" width="400" height="160"></iframe>`) : path === '/form' ? page(FORM) : page('<p>other</p>'));
otherPort = other.port;

const directory = mkdtempSync(join(tmpdir(), 'waymark-controls-e2e-'));
const config: AppConfig = {
  settingsFile: join(directory, 'settings.json'), server: { host: '127.0.0.1', port: 0 },
  browser: { executablePath: 'auto', userDataDir: join(directory, 'profile'), headless: true, settleMs: 50, readLimit: 10000, systemPasteSettleMs: 20, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: join(directory, 'audit'), captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', ocrPrewarm: 'off', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), createLocalCapabilities(config));
const SAME: ControlCounts['controls'] = { slider: 2, checkbox: 1, button: 1, textbox: 1 };

async function read(path: string) {
  const { id } = await runtime.tabs('new', undefined, `http://127.0.0.1:${site.port}${path}`) as { id: number };
  const tab = await runtime.getPage(id);
  // DOMContentLoaded can leave a nested frame on its initial empty document. These static fixtures load all frames eagerly.
  await tab.waitForLoadState('load');
  const before = await tab.evaluate(() => ({ html: document.documentElement.outerHTML, active: document.activeElement?.tagName, scroll: [scrollX, scrollY] }));
  const result = await readDeclaredControls(tab);
  // Passive: the document, focus and scroll position are as they were (no refs stamped, nothing focused or scrolled).
  assert.deepEqual(await tab.evaluate(() => ({ html: document.documentElement.outerHTML, active: document.activeElement?.tagName, scroll: [scrollX, scrollY] })), before, `${path}: reading changed the page`);
  assert.equal(result.available, true, `${path}: ${JSON.stringify(result)}`);
  // Counts only: no label, value, ref, selector, address or coordinate of the page reaches the result.
  const json = JSON.stringify(result);
  for (const leak of ['Volume', 'Balance', 'Remember', 'Save', 'Your name', 'drag here', 'tab stop', 'data-agent-ref', 'http']) assert.ok(!json.includes(leak), `${path}: result mentions ${leak}: ${json}`);
  const { main, subdocuments } = result as DeclaredControls;
  assert.deepEqual(Object.keys(result).sort(), ['available', 'main', 'readAt', 'subdocuments']);
  for (const scope of [main, subdocuments]) {
    for (const [key, value] of Object.entries(scope)) if (key !== 'controls') assert.equal(typeof value, 'number', `${path}: ${key}`);
    for (const [role, count] of Object.entries(scope.controls)) assert.ok((CONTROL_ROLES as readonly string[]).includes(role) && Number.isInteger(count), `${path}: ${role}`);
  }
  console.log(path, json);
  return result as DeclaredControls;
}

try {
  // The document declares a native range and an ARIA slider: both are "slider", as the browser says. A volume control
  // is a slider control; nothing here says anything about a slider challenge.
  const form = await read('/form');
  assert.deepEqual(form.main.controls, SAME);
  assert.equal(form.main.focusableWithoutRole, 0);
  assert.deepEqual([form.subdocuments.found, form.subdocuments.read, form.subdocuments.unreadable], [0, 0, 0]);

  // The same controls in frames are read by the same standard: same-site frame, other-site frame (own process), and
  // a frame inside that one. The document itself declares nothing.
  const framed = await read('/framed');
  assert.deepEqual(framed.main.controls, {});
  assert.deepEqual([framed.subdocuments.found, framed.subdocuments.read, framed.subdocuments.unreadable], [3, 3, 0]);
  assert.deepEqual(framed.subdocuments.controls, { slider: 6, checkbox: 3, button: 3, textbox: 3 });

  // Pictures and a click handler declare nothing: reported as canvas/img, never as a control or a kind of challenge.
  const pictures = await read('/pictures');
  assert.deepEqual(pictures.main.controls, {});
  assert.deepEqual([pictures.main.canvas, pictures.main.images, pictures.main.focusableWithoutRole], [1, 1, 0]);
  assert.deepEqual([pictures.subdocuments.found, pictures.subdocuments.read, pictures.subdocuments.canvas, pictures.subdocuments.images], [1, 1, 1, 0]);
  assert.deepEqual(pictures.subdocuments.controls, {});

  // A tab stop without a role is counted as such; hidden and aria-hidden controls are not in the tree; number and select
  // are reported under the browser's names (spinbutton, combobox).
  const undeclared = await read('/undeclared');
  assert.deepEqual(undeclared.main.controls, { spinbutton: 1, combobox: 1 });
  assert.equal(undeclared.main.focusableWithoutRole, 1);

  // A closed tab is reported as unavailable, not as a page without controls.
  const { id } = await runtime.tabs('new', undefined, `http://127.0.0.1:${site.port}/form`) as { id: number };
  const closing = await runtime.getPage(id);
  await runtime.tabs('close', id);
  assert.deepEqual({ ...(await readDeclaredControls(closing)), readAt: '' }, { available: false, readAt: '', reason: 'page_closed' });
  // The challenge card in the side panel's "needs you" section (src/app/shell/renderer.js, in the shell's own page) with
  // the preload bridge stubbed: it shows these counts only while the job is held by a person, and a read that fails
  // changes the text, never the buttons.
  const job = { id: 'j1', pageId: 1, origin: 'https://shop.example', kind: 'slider', status: 'human_takeover', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ocrAttempts: 1, aiAttempts: 2, checkpointUrl: '', detail: 'Automation paused for human takeover' };
  const ui = async (lang: string, controls: unknown, status = 'human_takeover') => {
    const { id: tabId } = await runtime.tabs('new', undefined, 'about:blank') as { id: number };
    const shellPage = await runtime.getPage(tabId);
    // A script string: functions handed to addInitScript would carry tsx's helpers into the page.
    await shellPage.addInitScript(`(() => {
      const job = ${JSON.stringify({ ...job, status })}, controls = ${JSON.stringify(controls)}, calls = [];
      const none = () => () => undefined;
      // The app's preload hands the shell its catalog; this page has no preload.
      window.WaymarkCatalog = ${JSON.stringify(pageCatalog(lang))};
      window.controlCalls = calls;
      window.agentShell = {
        info: async () => ({ mcp: 'http://127.0.0.1:1/mcp', api: '', home: '', platform: 'linux', version: '0' }),
        getPanel: async () => true, setPanel: async () => true, list: async () => [], onTabs: none, onPanel: none, onCommand: none,
        focusOrigin: async () => true, copy: async () => undefined, openWindow: async () => true, apiPost: async () => ({}),
        apiGet: async path => {
          if (path === '/api/status') return { session: 's', paused: false, busy: 0, tabs: 1, challenges: [job], sequence: 1, agentSequence: 1, todayActions: 0, activeAgents: [] };
          if (path.endsWith('/controls')) { calls.push(path); if (controls === 'fail') throw new Error('HTTP 500'); return controls; }
          return [];
        }
      };
    })()`);
    await shellPage.goto(new URL(`../src/app/shell/index.html?lang=${lang}`, import.meta.url).href);
    await shellPage.waitForTimeout(600);
    const card = await shellPage.locator('#p-needs .challenge').innerText();
    const calls = await shellPage.evaluate(() => (window as unknown as { controlCalls: string[] }).controlCalls);
    const buttons = (await shellPage.locator('#p-needs .challenge button').allInnerTexts()).map(text => text.trim());
    await runtime.tabs('close', tabId);
    return { card, calls, buttons };
  };
  const shown = await ui('zh-CN', { ...pictures, main: form.main });
  assert.deepEqual(shown.calls, ['/api/challenges/j1/controls']);
  assert.match(shown.card, /页面声明的控件/);
  assert.match(shown.card, /主文档：slider 2 · checkbox 1 · button 1 · textbox 1/);
  assert.match(shown.card, /子文档（已读取 1\/1）：无声明控件；无控件语义：canvas 1/);
  assert.match(shown.card, /只列出浏览器提供的控件类别，不判断验证类型。/);
  assert.ok(shown.buttons.includes('我已完成验证'), shown.buttons.join('|'));
  const english = await ui('en', framed);
  assert.match(english.card, /Main document: no declared controls/);
  assert.match(english.card, /Frames \(3 of 3 read\): slider 6 · checkbox 3 · button 3 · textbox 3/);
  const failed = await ui('zh-CN', 'fail');
  assert.match(failed.card, /暂时无法读取控件信息/);
  assert.ok(failed.buttons.includes('我已完成验证'), 'the takeover can still be completed');
  for (const status of ['ai_recovery_required', 'human_required']) {
    const waiting = await ui('zh-CN', form, status);
    assert.deepEqual(waiting.calls, [], `${status}: nothing read before a person takes over`);
    assert.doesNotMatch(waiting.card, /页面声明的控件/);
  }
  console.log('DECLARED CONTROLS E2E PASS: document and frames (same site, other site, nested) read alike; range = ARIA slider = "slider"; canvas/img/click handlers not guessed; hidden controls not listed; passive and counts only; takeover card shows them only during a takeover');
} finally {
  await runtime.close();
  site.server.close();
  other.server.close();
  removeDir(directory);
}
