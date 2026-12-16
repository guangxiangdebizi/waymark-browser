import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Page } from 'playwright-core';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { resolveActionTyping } from '../src/browser/actions/typingResolver.js';
import { BurstPasteKeyboard, HumanKeyboard } from '../src/browser/HumanKeyboard.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { planTypingSteps, resolveCadenceOptions, TYPING_TIER_PRESETS } from '../src/capabilities/providers/typingCadence.js';
import { fitsSlot } from '../src/capabilities/slots.js';
import { loadConfig } from '../src/config.js';
import type { TypingSpeedTier } from '../src/core/options.js';

// Issue #14: selectable human typing speed tiers, pluggable cadence model, and rich-text composer stability.

function mockPage() {
  const inserts: string[] = [];
  const keys: string[] = [];
  let text = '';
  const page = {
    keyboard: {
      down: async (key: string) => {
        keys.push(key);
        if (key === 'Backspace') text = text.slice(0, -1);
        else if (key === 'Enter' || key === 'Shift+Enter') text += '\n';
        else if (key.length === 1) text += key;
      },
      up: async () => undefined,
      press: async (key: string) => {
        keys.push(key);
        if (key === 'Enter' || key === 'Shift+Enter') text += '\n';
      },
      insertText: async (chunk: string) => { inserts.push(chunk); text += chunk; },
      type: async (value: string) => { text += value; }
    }
  } as unknown as Page;
  return { page, inserts, keys, text: () => text };
}

const SAMPLE_250 = 'First-principles ranking tests on X: every metric traces to an experiment log, negative-feedback weights dominate raw impressions, and fast burst cadence keeps natural inter-key variance without 120s waits or DraftJS prefix drops! #algotest';

test('speed tiers separate monotonically, keep non-zero inter-key variance, and fast/burst-paste finish ~250 chars rapidly', async () => {
  assert.ok(fitsSlot('keyboard', new BurstPasteKeyboard()));
  const expectedMs = (tier: TypingSpeedTier) => {
    const steps = planTypingSteps(SAMPLE_250, resolveCadenceOptions(undefined, tier));
    return steps.reduce((sum, step) => {
      if (step.kind === 'insert' || step.kind === 'newline') return sum + step.pauseMs;
      if (step.kind === 'typo') return sum + step.dwellMs * 3 + (step.backspaceGapMs ?? step.gapMs) * 2 + step.gapMs;
      return sum + step.dwellMs + step.gapMs;
    }, 0);
  };
  const totals = {
    slow: expectedMs('slow'),
    normal: expectedMs('normal'),
    fast: expectedMs('fast'),
    burst: expectedMs('burst-paste'),
    instant: expectedMs('instant')
  };
  assert.ok(totals.slow > totals.normal, `slow (${totals.slow}) > normal (${totals.normal})`);
  assert.ok(totals.normal > totals.fast, `normal (${totals.normal}) > fast (${totals.fast})`);
  assert.ok(totals.fast > totals.burst, `fast (${totals.fast}) > burst-paste (${totals.burst})`);
  assert.ok(totals.burst > totals.instant, `burst-paste (${totals.burst}) > instant (${totals.instant})`);

  // Fast tier keeps genuine log-normal inter-key variance (never constant sleep).
  const fastSteps = planTypingSteps(SAMPLE_250, TYPING_TIER_PRESETS.fast).filter(s => s.kind === 'key');
  const gaps = fastSteps.map(s => s.gapMs);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const variance = gaps.reduce((sum, g) => sum + (g - mean) ** 2, 0) / gaps.length;
  assert.ok(Math.sqrt(variance) > 2.5, `non-constant gap stddev ${Math.sqrt(variance).toFixed(2)} ms`);

  // Real wall-clock execution of ~250 chars in fast (< 14 s) and burst-paste (< 3.5 s).
  const fastRec = mockPage();
  const t0 = performance.now();
  await new HumanKeyboard().type(fastRec.page, SAMPLE_250, { speed: 'fast' });
  const fastElapsed = performance.now() - t0;
  assert.equal(fastRec.text(), SAMPLE_250);
  assert.ok(fastElapsed > 1500 && fastElapsed < 14000, `250-char fast elapsed ${Math.round(fastElapsed)} ms`);

  const burstRec = mockPage();
  const t1 = performance.now();
  await new BurstPasteKeyboard().type(burstRec.page, SAMPLE_250);
  const burstElapsed = performance.now() - t1;
  assert.equal(burstRec.text(), SAMPLE_250);
  assert.ok(burstRec.inserts.length >= 2, 'burst-paste commits natural chunks');
  assert.ok(burstRec.keys.length >= 4, 'burst-paste keystroke-types the tail');
  assert.ok(burstElapsed < 3500, `250-char burst-paste elapsed ${Math.round(burstElapsed)} ms`);
});

test('precedence chain (action > siteRules > profile > global) and external JSONL keyboard cadence plugin with crash fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-kbd-plugin-'));
  try {
    const config = loadConfig('server', { quiet: true });
    config.browser.typing = {
      tier: 'slow',
      siteRules: [{ site: 'x.com', speed: 'fast', typing: { punctuationPauseMultiplier: 2.4 } }]
    };
    config.profiles = {
      us2: { typing: 'normal' },
      custom: { typing: { tier: 'burst-paste', tailChars: [8, 10] } }
    };

    assert.equal(resolveActionTyping(config, 'default', 'https://example.org').effectiveTier, 'slow');
    assert.equal(resolveActionTyping(config, 'us2', 'https://example.org').effectiveTier, 'normal');
    assert.equal(resolveActionTyping(config, 'custom', 'https://example.org').effectiveTier, 'burst-paste');
    const onX = resolveActionTyping(config, 'us2', 'https://x.com/compose/post');
    assert.equal(onX.effectiveTier, 'fast');
    assert.equal(onX.typing?.punctuationPauseMultiplier, 2.4);
    assert.equal(resolveActionTyping(config, 'us2', 'https://x.com/compose/post', 'instant').effectiveTier, 'instant');

    // External JSONL process keyboard plugin + broken plugin fallback.
    const script = join(dir, 'cadence_plugin.mjs');
    writeFileSync(script, [
      'import { createInterface } from "node:readline";',
      'const rl = createInterface({ input: process.stdin });',
      'rl.on("line", line => {',
      '  const msg = JSON.parse(line);',
      '  if (msg.request?.text === "CRASH") process.exit(1);',
      '  const steps = [...msg.request.text].map(ch => ({ kind: "key", char: ch, dwellMs: 5, gapMs: 4 }));',
      '  process.stdout.write(JSON.stringify({ id: msg.id, steps }) + "\\n");',
      '});'
    ].join('\n'));

    config.capabilities.plugins = [{ id: 'action.keyboard.ext', kind: 'keyboard', command: [process.execPath, script], timeoutMs: 1500 }];
    config.capabilities.keyboard = 'action.keyboard.ext';
    const registry = await createCapabilities(config);
    const ext = registry.get('action.keyboard.ext') as unknown as HumanKeyboard;
    try {
      const okRec = mockPage();
      await ext.type(okRec.page, 'Custom cadence!');
      assert.equal(okRec.text(), 'Custom cadence!');

      // Crash triggers clean fallback to HumanKeyboard without throwing or dropping characters.
      const fallbackRec = mockPage();
      await ext.type(fallbackRec.page, 'CRASH', { speed: 'instant' });
      assert.equal(fallbackRec.text(), 'CRASH');
    } finally {
      await registry.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4-post rich-text DraftJS-style composer thread: async mount, mid-stream blur, ARIA hashtag listbox before newline, zero prefix drops', { timeout: 90000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-draftjs-thread-'));
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Thread Composer</title></head><body>
    <div id="thread">
      <div class="composer-card" id="card-0" data-idx="0" style="padding:16px;border:1px solid #ccc;margin:8px;min-height:48px">Post 1 placeholder</div>
      <div class="composer-card" id="card-1" data-idx="1" style="padding:16px;border:1px solid #ccc;margin:8px;min-height:48px">Post 2 placeholder</div>
      <div class="composer-card" id="card-2" data-idx="2" style="padding:16px;border:1px solid #ccc;margin:8px;min-height:48px">Post 3 placeholder</div>
      <div class="composer-card" id="card-3" data-idx="3" style="padding:16px;border:1px solid #ccc;margin:8px;min-height:48px">Post 4 placeholder</div>
    </div>
    <ul id="typeahead" role="listbox" style="display:none;width:180px;height:40px"><li id="opt-1" role="option">#AUTOCOMPLETED_WRONG</li></ul>
    <script>
      window.__bodyKeyLeaks = 0;
      window.__attrMutations = 0;
      new MutationObserver(list => {
        for (const m of list) if (m.type === 'attributes' && String(m.attributeName).startsWith('data-agent-')) window.__attrMutations++;
      }).observe(document.documentElement, { attributes: true, subtree: true });

      document.addEventListener('keydown', e => {
        if (document.activeElement === document.body && e.key.length === 1) window.__bodyKeyLeaks++;
      });

      const listbox = document.getElementById('typeahead');
      let openEditor = null;
      function closeAutocomplete() {
        listbox.style.display = 'none';
        if (openEditor) { openEditor.removeAttribute('aria-expanded'); openEditor.removeAttribute('aria-activedescendant'); }
      }

      document.querySelectorAll('.composer-card').forEach(card => {
        card.addEventListener('click', () => {
          if (card.querySelector('[contenteditable="true"]')) return;
          // Simulate React/DraftJS async 20ms expansion replacing placeholder with live contenteditable editor.
          setTimeout(() => {
            card.textContent = '';
            const ed = document.createElement('div');
            ed.id = 'tweetTextarea_' + card.dataset.idx;
            ed.setAttribute('contenteditable', 'true');
            ed.setAttribute('role', 'textbox');
            ed.setAttribute('aria-multiline', 'true');
            ed.setAttribute('aria-controls', 'typeahead');
            ed.style.minHeight = '60px';
            ed.style.whiteSpace = 'pre-wrap';
            card.appendChild(ed);
            ed.focus();

            ed.addEventListener('input', () => {
              const txt = ed.innerText || '';
              if (/ #[A-Za-z0-9_]+$/.test(' ' + txt)) {
                openEditor = ed;
                listbox.style.display = 'block';
                ed.setAttribute('aria-expanded', 'true');
                ed.setAttribute('aria-activedescendant', 'opt-1');
              } else {
                closeAutocomplete();
              }
            });

            ed.addEventListener('keydown', ev => {
              if (ev.key === 'Enter' && !ev.shiftKey && ed.getAttribute('aria-activedescendant')) {
                ev.preventDefault();
                ed.innerText = (ed.innerText || '') + '_AUTOCOMPLETED_WRONG';
                closeAutocomplete();
              } else if (ev.key === 'Enter') {
                closeAutocomplete();
              }
            });
          }, 20);
        });
      });

      // Simulate periodic background draft autosave transiently blurring the active editor every 220 ms.
      setInterval(() => {
        const a = document.activeElement;
        if (a && a.isContentEditable) a.blur();
      }, 220);
    </script>
  </body></html>`;

  const srv = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;

  const config = loadConfig('server', { quiet: true });
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), settleMs: 40, restoreWorkspace: false, showAgentPointer: false });
  config.browser.ambientMouse.enabled = false;
  config.capabilities.pacing = 'action.pacing.off';
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });

  const posts = [
    '1/4 Measured 208 creator feeds (N=107,469 posts) with our local agent harness @dach_lab: negative-feedback weights (-74x report, -32x block) dominate raw click rate. #recsys\nEvery number maps to commit 03ed2fe (p50=42ms, p90=80ms).',
    '2/4 Why naive crawlers collapse at 40 tabs: one dead upstream proxy stalls every login identity, and Windows MoveFileEx throws EPERM when a reader holds state open. #systems\nFix: per-egress circuit breaker + POSIX displacement.',
    '3/4 Rich-text composer check ("DraftJS"): symbols (@, :, ?, ()), CJK (第一性原理验证) and emoji 🧪 must survive async autosave blurs without dropping a single prefix character! #browser\nLine two lands cleanly without listbox hijack.',
    '4/4 Full 4-post thread (~980 chars) finishes in seconds instead of 10.5 minutes: natural burst cadence on fast tier, hybrid chunk+tail on burst-paste, and pluggable JSONL cadence models. #waymark\nReproducible logs attached.'
  ];

  const audit = new AuditLog(config.audit.directory);
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, audit, capabilities);
  try {
    for (const tier of ['fast', 'burst-paste'] as const) {
      const tab = await runtime.tabs('new', undefined, base) as { id: number };
      const started = Date.now();
      for (let i = 0; i < posts.length; i++) {
        await runtime.act({ page: tab.id, kind: 'type', selector: `#card-${i}`, value: posts[i], speed: tier });
      }
      const elapsedMs = Date.now() - started;
      const page = await runtime.getPage(tab.id);
      const result = await page.evaluate(() => ({
        texts: [0, 1, 2, 3].map(i => (document.getElementById(`tweetTextarea_${i}`)?.innerText ?? '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').replace(/\n$/, (s) => s)),
        leaks: (window as any).__bodyKeyLeaks,
        attrMutations: (window as any).__attrMutations
      }));
      for (let i = 0; i < posts.length; i++) {
        const actual = result.texts[i].endsWith('\n') && !posts[i].endsWith('\n') ? result.texts[i].slice(0, -1) : result.texts[i];
        assert.equal(actual, posts[i], `tier=${tier} post ${i} exact text_ok`);
      }
      assert.equal(result.leaks, 0, `tier=${tier} zero leaked keys to document.body`);
      assert.equal(result.attrMutations, 0, `tier=${tier} zero data-agent-* DOM mutations`);
      assert.ok(elapsedMs < 60000, `4-post thread (${tier}) finished in ${elapsedMs} ms`);
      await runtime.tabs('close', tab.id);
    }
  } finally {
    await runtime.close();
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
