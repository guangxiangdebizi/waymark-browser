import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import { AuditLog } from '../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../../src/capabilities/local.js';
import { loadConfig } from '../../src/config.js';
import { removeDir } from './removeDir.js';

/** One event as the page got it. `at`: the id of its target. Only what a page can go wrong by is kept (#207). */
export interface SeenEvent {
  type: string; at: string; trusted: boolean; pointer?: string; button?: number; buttons?: number; detail?: number; x?: number; y?: number; inside?: boolean;
  key?: string; code?: string; keyCode?: number; location?: number; mods?: string; composing?: boolean; data?: string | null; inputType?: string; value?: string;
}

/** A page of our own that writes down every input event, and has the controls that depend on them being right. */
export const PROBE_PAGE = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Input probe</title>
<style>body{margin:0;height:2400px;font:16px sans-serif}:is(input,textarea,button,#pad,#menu,#editor):not([hidden]){display:block;width:240px;height:44px;margin:6px;box-sizing:border-box}#pad{touch-action:none;background:#dde}#menu{height:auto}</style>
<input id="field" aria-label="Field"><textarea id="area" aria-label="Area"></textarea><div id="editor" contenteditable role="textbox" aria-label="Editor"></div>
<button id="save">Save</button><button id="more">More</button><div id="menu" hidden>Menu</div><button id="pick">Choose file</button><input id="file" type="file" hidden>
<div id="pad">Pad</div><output id="keys"></output>
<input id="search" aria-label="Search"><output id="hint"></output><div id="model" contenteditable role="textbox" aria-label="Model">old text</div><textarea id="code" aria-label="Code">old code</textarea>
<script>
  window.seen = [];
  const names = ['pointerdown','pointermove','pointerup','pointercancel','mousedown','mousemove','mouseup','click','dblclick','contextmenu','wheel','touchstart','touchmove','touchend','touchcancel','keydown','keypress','keyup','beforeinput','input','compositionstart','compositionend'];
  for (const name of names) addEventListener(name, e => {
    const box = e.target.getBoundingClientRect ? e.target.getBoundingClientRect() : undefined, one = { type: name, at: e.target.id || e.target.nodeName, trusted: e.isTrusted };
    if (e.pointerType !== undefined) one.pointer = e.pointerType;
    if (e instanceof MouseEvent) Object.assign(one, { button: e.button, buttons: e.buttons, detail: e.detail, x: e.clientX, y: e.clientY, inside: box && e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom });
    if (e instanceof KeyboardEvent) Object.assign(one, { key: e.key, code: e.code, keyCode: e.keyCode, location: e.location, composing: e.isComposing });
    if (e instanceof KeyboardEvent || e instanceof MouseEvent) one.mods = ['ctrl','meta','alt','shift'].filter(key => e[key + 'Key']).join('+');
    if (e instanceof InputEvent) Object.assign(one, { data: e.data, inputType: e.inputType, composing: e.isComposing, value: e.target.value });
    seen.push(one);
  }, { capture: true, passive: true });
  /** A menu as many sites have it: open on press, closed by a press elsewhere. */
  more.addEventListener('pointerdown', () => { menu.hidden = !menu.hidden; });
  document.addEventListener('pointerdown', e => { if (e.target !== more && !menu.contains(e.target)) menu.hidden = true; });
  pick.addEventListener('click', () => file.click());
  /** Suggestions as many search boxes make them: when a key is let go. */
  search.addEventListener('keyup', () => { hint.textContent = 'for ' + search.value; });
  /** An editor with a text of its own (Slate, Lexical): it takes what beforeinput says, and draws the page from that. */
  let text = model.textContent;
  model.addEventListener('beforeinput', e => {
    e.preventDefault();
    const all = getSelection().toString().length >= text.length;
    if (e.inputType === 'insertText') text = (all ? '' : text) + e.data;
    else if (e.inputType.startsWith('delete')) text = all ? '' : text.slice(0, -1);
    model.textContent = text;
    getSelection().selectAllChildren(model); getSelection().collapseToEnd();
  });
  /** A code editor (Monaco, CodeMirror 5): the field is only where keys arrive, the selection is the editor's own, by the system the browser says it runs on. */
  const mac = /Mac/.test(navigator.platform);
  let lines = code.value, all = false;
  code.addEventListener('keydown', e => {
    const letter = e.key.toLowerCase(), main = mac ? e.metaKey : e.ctrlKey;
    if (letter === 'a' && main) { all = true; e.preventDefault(); }
    else if (letter === 'a' && e.ctrlKey) { all = false; e.preventDefault(); } // on a Mac: to the start of the line
    else if (e.key === 'Backspace') { lines = all ? '' : lines.slice(0, -1); all = false; e.preventDefault(); }
    else return;
    code.value = lines;
  });
  code.addEventListener('beforeinput', e => { e.preventDefault(); if (e.data) { lines = (all ? '' : lines) + e.data; all = false; code.value = lines; } });
</script>`;

/** A real Chrome on the probe page, with a profile that is this computer, one that says it is a Mac, and a phone. */
export async function probeRuntime(change: (config: ReturnType<typeof loadConfig>) => void = () => undefined) {
  const root = mkdtempSync(join(tmpdir(), 'wm-probe-'));
  const site = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(PROBE_PAGE); }).listen(0, '127.0.0.1');
  await once(site, 'listening');
  const config = { ...loadConfig('server', { quiet: true }) };
  config.profiles = { computer: { cookies: { anonymous: true } }, mac: { cookies: { anonymous: true }, personaOs: 'macos', allowCrossOs: true, persona: 'on' }, phone: { cookies: { anonymous: true }, device: { form: 'phone', model: 'Pixel 7' } } } as never;
  config.browser = { ...config.browser, headless: true, userDataDir: join(root, 'user'), profilesRoot: join(root, 'profiles'), restoreWorkspace: false, showAgentPointer: false };
  config.browser.ambientMouse = { ...config.browser.ambientMouse, enabled: false };
  config.network = { ...config.network, checkEgress: false } as never;
  config.audit = { ...config.audit, directory: join(root, 'audit') };
  config.uploads = { maxBytes: 1024, allowedRoots: [root] };
  change(config);
  const capabilities = await createCapabilities(config), runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const open = async (profile: 'computer' | 'phone' | 'mac') => {
    const { id } = await runtime.tabs('new', undefined, `http://127.0.0.1:${(site.address() as AddressInfo).port}/`, { profile }) as { id: number };
    const page = await runtime.getPage(id);
    /** What the page got since the last time. */
    const events = async () => await page.evaluate('seen.splice(0)') as SeenEvent[];
    return { id, page, events };
  };
  return {
    root, runtime, open,
    async close() {
      await runtime.close();
      site.closeAllConnections();
      site.close();
      try { removeDir(root); } catch { /* a helper of the closed browser can hold a file */ }
    }
  };
}
export type Probe = Awaited<ReturnType<typeof probeRuntime>>;
export type ProbeTab = { id: number; page: Page; events: () => Promise<SeenEvent[]> };
