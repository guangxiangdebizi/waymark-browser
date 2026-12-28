import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { open, rm, writeFile } from 'node:fs/promises';
import { tmpdir, totalmem } from 'node:os';
import { join } from 'node:path';
import type { BrowserContext } from 'playwright-core';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { LaunchGate } from '../src/browser/engine/LaunchGate.js';
import { redactUploadError } from '../src/browser/media/Uploads.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import { runtimeBuildInfo } from '../src/core/buildInfo.js';
import { withCallSignal } from '../src/core/callSignal.js';
import { normalizeActValue } from '../src/mcp/normalize.js';
import { replaceProfiles } from '../src/profiles.js';
import type { AppConfig, PageSummary } from '../src/types.js';

const agent: Actor = { agent: 'codex', source: 'declared', session: 'reg-42-46', transport: 'mcp-http' };

function baseServerConfig(root: string, profiles?: AppConfig['profiles'], hygiene?: AppConfig['browser']['hygiene']): AppConfig {
  const settings = join(root, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    ...(profiles ? { profiles } : {}),
    uploads: { maxBytes: 512 * 1024 * 1024, allowedRoots: [root] }
  }));
  const form = join(root, 'form.json');
  writeFileSync(form, JSON.stringify({
    settingsFile: settings,
    ...(profiles ? { profiles } : {}),
    uploads: { maxBytes: 512 * 1024 * 1024, allowedRoots: [root] }
  }));
  const cfg = loadConfig('server', { form, local: join(root, 'absent.json'), quiet: true });
  if (profiles) replaceProfiles(cfg, profiles);
  cfg.browser = {
    ...cfg.browser, headless: true, userDataDir: join(root, 'profile'), settleMs: 30, restoreWorkspace: false,
    ambientMouse: { ...cfg.browser.ambientMouse, enabled: false },
    typing: { ...cfg.browser.typing, dwellMedianMs: 2, gapMedianMs: 2, typoChance: 0, thinkPauseChance: 0 },
    hygiene: { reconcileIntervalMs: 0, createGraceMs: 0, maxOrphansBeforeRecycle: 2, ...hygiene }
  };
  cfg.network = { ...cfg.network, checkEgress: false };
  cfg.audit = { ...cfg.audit, directory: join(root, 'audit'), captureScreenshots: false };
  cfg.uploads = { maxBytes: 512 * 1024 * 1024, allowedRoots: [root] };
  return cfg;
}

const SLATE_AND_UPLOAD_HTML = `<!doctype html>
<html lang="zh"><meta charset="utf-8"><title>Regression #42-#46</title>
<style>
  .semi-upload { width: 280px; padding: 12px; border: 1px dashed #999; }
  .semi-upload-hidden-input { display: none; }
  .chip { display: inline-block; background: #eef; padding: 0 4px; margin: 0 2px; border-radius: 3px; }
  #slate { width: 220px; min-height: 110px; border: 1px solid #333; white-space: pre-wrap; padding: 6px; line-height: 1.5; }
</style>
<body>
  <div class="semi-upload">
    <div class="semi-upload-drag-area">点击上传文件或拖拽文件到这里</div>
    <input type="file" accept="video/mp4" class="semi-upload-hidden-input">
  </div>
  <button id="async-pick" onclick="setTimeout(() => document.getElementById('async-file').click(), 60)">Async Upload</button>
  <input type="file" id="async-file" hidden>
  <div id="picked">none</div>
  <input id="pre-in" aria-label="pre-input" value="prefix-">
  <textarea id="pre-ta">line1\nline2</textarea>
  <div id="slate" contenteditable="true" role="textbox" aria-label="正文编辑"><span data-slate-string="true"></span></div>
  <script>
    window.__mutations = 0;
    const obs = new MutationObserver(list => {
      for (const m of list) if (m.attributeName && m.attributeName.startsWith('data-wm')) window.__mutations++;
    });
    obs.observe(document.documentElement, { attributes: true, subtree: true });
    for (const inp of document.querySelectorAll('input[type="file"]')) {
      inp.addEventListener('change', () => {
        const f = inp.files[0];
        document.getElementById('picked').textContent = (inp.className || inp.id) + ':' + (f ? f.name + ':' + f.size : 'none');
      });
    }
    window.addEventListener('keydown', e => {
      const a = document.activeElement;
      if (e.key === '/' && (!a || a === document.body || a === document.documentElement)) {
        e.preventDefault();
        document.getElementById('pre-in').focus();
      }
    });
    const ed = document.getElementById('slate');
    let savedNode = ed.querySelector('[data-slate-string]');
    let savedOffset = 0;
    document.addEventListener('selectionchange', () => {
      const s = window.getSelection();
      if (!s || !s.rangeCount) return;
      const r = s.getRangeAt(0);
      if (ed.contains(r.startContainer)) { savedNode = r.startContainer; savedOffset = r.startOffset; }
    });
    const chipsAndSync = () => {
      for (const n of Array.from(ed.childNodes)) {
        if (n.nodeType === 3) {
          const sp = document.createElement('span');
          sp.dataset.slateString = 'true';
          sp.textContent = n.data;
          n.replaceWith(sp);
        }
      }
      ed.querySelectorAll('[data-slate-string]').forEach(sp => {
        const m = /^(.*?)(#[^\\s#]+)([\\s\\S]*)$/.exec(sp.textContent || '');
        if (m && m[3].startsWith(' ')) {
          const frag = document.createDocumentFragment();
          if (m[1]) { const b = document.createElement('span'); b.dataset.slateString = 'true'; b.textContent = m[1]; frag.append(b); }
          const chip = document.createElement('span'); chip.contentEditable = 'false'; chip.className = 'chip'; chip.textContent = m[2]; frag.append(chip);
          const after = document.createElement('span'); after.dataset.slateString = 'true'; after.textContent = m[3].slice(1) || '\\uFEFF'; frag.append(after);
          sp.replaceWith(frag);
          const sel = window.getSelection(); const nr = document.createRange();
          const t = after.firstChild; nr.setStart(t, after.textContent === '\\uFEFF' ? 0 : t.data.length); nr.collapse(true);
          sel.removeAllRanges(); sel.addRange(nr); savedNode = t; savedOffset = nr.startOffset;
        }
      });
    };
    ed.addEventListener('input', chipsAndSync);
    ed.addEventListener('beforeinput', e => {
      if (e.inputType === 'deleteContentBackward' && (window.getSelection()?.toString() === ed.innerText || window.getSelection()?.toString().includes('#'))) {
        e.preventDefault(); ed.innerHTML = '<span data-slate-string="true"></span>'; savedNode = ed.firstChild; savedOffset = 0;
      }
    });
    ed.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key === 'a') {
        e.preventDefault();
        const r = document.createRange(); r.selectNodeContents(ed);
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
      }
    });
    window.__lastRange = () => ({ tag: savedNode?.parentElement?.tagName, off: savedOffset });
  </script>
</body></html>`;

async function startFixture(): Promise<{ server: Server; url: string }> {
  const srv = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(SLATE_AND_UPLOAD_HTML); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  return { server: srv, url: `http://127.0.0.1:${(srv.address() as { port: number }).port}/` };
}

async function closeFixture(runtime: BrowserRuntime, server: Server, root: string) {
  try { await runtime.close(); }
  finally { server.close(); }
  // Windows can keep Chromium's profile lock briefly after the browser has exited.
  await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}

test('#63 stalled DOM reads release the tab and ignore late replies', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-reg63-'));
  const { server, url } = await startFixture();
  const config = baseServerConfig(root);
  config.browser.actionTimeoutMs = 350;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    const tab = await runtime.tabs('new', undefined, url) as PageSummary;
    const page = await runtime.getPage(tab.id);
    // Queue both DOM reads behind a real, finite main-thread stall.
    const stalled = page.evaluate(() => {
      const end = performance.now() + 2500;
      while (performance.now() < end) { /* simulate synchronous rendering */ }
    });
    const started = Date.now();
    await Promise.all((['text', 'html'] as const).map(format =>
      assert.rejects(runtime.read(tab.id, undefined, format), { code: 'TIMEOUT' })));
    assert.ok(Date.now() - started < 2000);
    assert.equal(runtime.busyCount(), 0);
    await stalled;
    assert.match((await runtime.read(tab.id)).text, /Async Upload/);
    assert.equal(runtime.busyCount(), 0);
  } finally { await closeFixture(runtime, server, root); }
});

test('#42 server-mode chromium + persona:auto applies Persona identity and survives Stage 2 park/unpark', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-reg42-'));
  const { server, url } = await startFixture();
  const config = baseServerConfig(root, { p1: { engine: 'chromium', persona: 'auto', geo: 'US' } });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    await runtime.launch();
    const tab = await runAs(agent, () => runtime.tabs('new', undefined, url, { profile: 'p1' })) as PageSummary;
    const profiles = await runtime.profiles('p1') as any[];
    assert.equal(profiles[0].identity.applied, true);
    assert.equal(profiles[0].identity.mode, 'persona');
    assert.equal(profiles[0].personaValid, true);
    const page = await runtime.getPage(tab.id);
    assert.equal(await page.evaluate(() => navigator.webdriver), false);
    const tz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    assert.match(tz, /^America\//);
    const s = (runtime as unknown as { s: any }).s;
    const ctx = await s.profileContexts.get('p1') as BrowserContext;
    const stray = await ctx.newPage();
    s.ops.unregister(s.ids.get(stray), null); s.ids.delete(stray);
    const stray2 = await ctx.newPage();
    s.ops.unregister(s.ids.get(stray2), null); s.ids.delete(stray2);
    assert.equal((await runtime.reconcile('on-demand')).recycled, 'p1');
    const reread = await runAs(agent, () => runtime.read(tab.id)) as { page: number };
    assert.equal(reread.page, tab.id);
  } finally { await closeFixture(runtime, server, root); }
});

test('#43 LaunchGate bounds 12 concurrent launches and concurrent cold profiles boot without ENGINE_BUSY or CDP timeout', { timeout: 90000 }, async () => {
  const gate = new LaunchGate(() => 3);
  let peak = 0;
  await Promise.all(Array.from({ length: 12 }, async (_, i) => {
    await gate.run(async () => { peak = Math.max(peak, gate.inFlight); await new Promise(r => setTimeout(r, 15 + (i % 3) * 5)); });
  }));
  assert.equal(peak, 3);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(() => withCallSignal(ac.signal, () => gate.run(async () => 1)), (err: any) => err.code === 'ENGINE_BUSY' && err.data?.reason === 'caller_gone');

  const root = mkdtempSync(join(tmpdir(), 'wm-reg43-'));
  const { server, url } = await startFixture();
  const count = totalmem() < 6 * 1024 ** 3 ? 3 : 12;
  const names = Array.from({ length: count }, (_, i) => `c${i + 1}`);
  const config = baseServerConfig(root, Object.fromEntries(names.map(n => [n, { engine: 'chromium', persona: 'off' }])), { maxConcurrentLaunches: count <= 3 ? 2 : 3, maxConcurrentNavigations: count <= 3 ? 2 : 4, navQueueTimeoutMs: 25000 });
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    const opened = await Promise.all(names.map(profile => runAs(agent, () => runtime.tabs('new', undefined, url, { profile })) as Promise<PageSummary>));
    assert.equal(opened.length, count);
    assert.ok(opened.every(t => t.id > 0));
  } finally { await closeFixture(runtime, server, root); }
});

test('#44 runtimeBuildInfo, 264 MiB zero-copy upload, and redacted upload error diagnostics', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-reg44-'));
  const { server, url } = await startFixture();
  const info = runtimeBuildInfo();
  assert.equal(info.version, JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  assert.equal(info.pid, process.pid);
  assert.ok(info.appDir.length > 0);
  const red = redactUploadError(`Failed on ${join(root, 'secret-dir', 'vid.mp4')}: disk error`, [join(root, 'secret-dir', 'vid.mp4')]);
  assert.ok(!red.includes(root) && red.includes('<file>') && red.includes('disk error'));

  const big = join(root, 'big-264mb.mp4');
  const fh = await open(big, 'w');
  await fh.truncate(264 * 1024 * 1024);
  await fh.close();
  const config = baseServerConfig(root);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    const tab = await runAs(agent, () => runtime.tabs('new', undefined, url)) as PageSummary;
    const t0 = performance.now();
    await runAs(agent, () => runtime.upload(tab.id, undefined, [big], { selector: '.semi-upload-hidden-input' }));
    assert.ok(performance.now() - t0 < 5000);
    const page = await runtime.getPage(tab.id);
    assert.match(await page.textContent('#picked') ?? '', /big-264mb\.mp4:276824064/);
  } finally { await closeFixture(runtime, server, root); }
});

test('#45 styled hidden file input in snapshot, targeted upload, and batch async chooser continuity', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-reg45-'));
  const { server, url } = await startFixture();
  const sample = join(root, 'clip.mp4');
  await writeFile(sample, 'video-bytes');
  const config = baseServerConfig(root);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    const tab = await runAs(agent, () => runtime.tabs('new', undefined, url)) as PageSummary;
    const snap = await runtime.snapshot(tab.id);
    const fileRef = Object.values(snap.refs).find(r => r.role === 'file' && r.name.includes('点击上传文件'))?.ref;
    assert.ok(fileRef, snap.text);
    assert.match(snap.text, /accept="video\/mp4"/);
    await assert.rejects(() => runtime.act({ page: tab.id, kind: 'click', ref: fileRef }), (e: any) => e.code === 'USAGE' && /upload/.test(e.message));
    await runAs(agent, () => runtime.upload(tab.id, undefined, [sample], { text: '点击上传文件' }));
    const page = await runtime.getPage(tab.id);
    assert.match(await page.textContent('#picked') ?? '', /semi-upload-hidden-input:clip\.mp4:11/);
    assert.equal(await page.evaluate(() => (window as any).__mutations), 0);
    await runAs(agent, () => runtime.upload(tab.id, undefined, [sample], { target: { selector: '.semi-upload-hidden-input' } }));
    const batch = await runAs(agent, () => runtime.batch({
      page: tab.id, steps: [{ kind: 'click', selector: '#async-pick' }, { kind: 'upload', files: [sample] }]
    }));
    assert.equal(batch.ok, true);
    assert.equal(batch.steps[0].fileChooserOpen, true);
    assert.match(await page.textContent('#picked') ?? '', /async-file:clip\.mp4:11/);
    assert.ok(runtime.audit.list(10, e => e.action === 'upload' && Boolean(e.target)).length >= 2);
  } finally { await closeFixture(runtime, server, root); }
});

test('#46 multi-line contenteditable deep-leaf caret, prefilled inputs, and press fixes', { timeout: 60000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'wm-reg46-'));
  const { server, url } = await startFixture();
  const config = baseServerConfig(root);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createLocalCapabilities(config));
  try {
    const tab = await runAs(agent, () => runtime.tabs('new', undefined, url)) as PageSummary;
    const snap = await runtime.snapshot(tab.id);
    const editorRef = Object.values(snap.refs).find(r => r.name === '正文编辑')!.ref;
    const inRef = Object.values(snap.refs).find(r => r.name === 'pre-input')!.ref;
    assert.deepEqual(normalizeActValue({ kind: 'type', ref: editorRef, text: '！' }), { value: '！', text: undefined });
    const chunks = [
      '第一行先写很长一段测试正文用来触发自动换行显示，看看第二行第三行会不会居中点击插入到正文中间：',
      '#上海 ', '#探店 ', '#美食 ', '真不错'
    ];
    for (const value of chunks) await runAs(agent, () => runtime.act({ page: tab.id, kind: 'type', ref: editorRef, value, speed: 'fast' }));
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'type', ref: editorRef, value: '！', speed: 'fast' }));
    const page = await runtime.getPage(tab.id);
    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'type', ref: editorRef, value: 'END', speed: 'fast' }));
    const clean = (await page.locator('#slate').innerText()).replace(/\uFEFF/g, '');
    assert.ok(clean.endsWith('#上海#探店#美食真不错！END'), `got: ${JSON.stringify(clean)}`);
    assert.equal(await page.locator('#slate .chip').count(), 3);

    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'type', ref: inRef, value: 'suffix', speed: 'fast' }));
    assert.equal(await page.inputValue('#pre-in'), 'prefix-suffix');
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'type', ref: inRef, caret: 'start', value: '0-', speed: 'fast' }));
    assert.equal(await page.inputValue('#pre-in'), '0-prefix-suffix');

    await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
    await assert.rejects(() => runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', key: '#' })), (e: any) => e.code === 'USAGE');
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', key: '/' }));
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'pre-in');
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', ref: editorRef, key: '#' }));
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', key: '买' }));
    assert.ok((await page.locator('#slate').innerText()).replace(/\uFEFF/g, '').endsWith('#买'));
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', ref: editorRef, key: 'Control+A' }));
    await runAs(agent, () => runtime.act({ page: tab.id, kind: 'press', key: 'Backspace' }));
    assert.equal((await page.locator('#slate').innerText()).replace(/\uFEFF/g, '').trim(), '');
  } finally { await closeFixture(runtime, server, root); }
});
