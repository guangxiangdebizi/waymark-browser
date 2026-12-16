import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { DEFAULT_IDENTITY_RULES, evaluateIdentity, identityKey } from '../src/browser/perception/identityRegistry.js';
import { classifyReadOutcome, EMPTY_PROBE } from '../src/browser/perception/readOutcome.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { AdaptiveSessionCadence, type SessionCadence } from '../src/capabilities/providers/SessionCadence.js';
import { fitsSlot } from '../src/capabilities/slots.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import type { AppConfig } from '../src/types.js';

// Issue #13: the typed read primitive and the session.cadence capability slot.

test('a verification return is not a new item, nor proof of usable content (#65)', () => {
  const base = 'https://example.test/item?id=73';
  const returned = base + '&js_challenge=1&solution=test&jsc_orig_r=xyz&__cf_chl_rt_tk=test';
  assert.equal(identityKey(returned)?.value, identityKey(base)?.value);
  assert.equal(evaluateIdentity(returned, returned.replace('solution=test', 'solution=next')).match, true);
  assert.equal(evaluateIdentity(base + '&solution=one', base + '&solution=two').match, false);
  const classify = (final: string, textLength: number) => classifyReadOutcome({
    final, dom: { ...EMPTY_PROBE, textLength }, identity: evaluateIdentity(base, final)
  }).outcome;
  assert.equal(classify(returned, 720), 'content');
  assert.equal(classify(returned.replace('id=73', 'id=91'), 720), 'identity_mismatch');
  assert.equal(classify('https://example.test/other?js_challenge=1', 41), 'challenge');
  assert.equal(classify('https://example.test/other?js_challenge=1', 720), 'identity_mismatch');
});

test('identity registry: declared rules name items; tracking parameters and hashes never do', () => {
  assert.ok(DEFAULT_IDENTITY_RULES.length >= 10 && DEFAULT_IDENTITY_RULES.every(rule => rule.id && rule.hostPattern));
  assert.equal(identityKey('https://x.com/someone/status/123?s=20')?.value, '123');
  assert.equal(identityKey('https://www.youtube.com/watch?v=abc123&t=42s')?.value, 'v=abc123');
  assert.equal(identityKey('https://mp.weixin.qq.com/s?__biz=MzA&mid=22&idx=1&sn=ff&chksm=zz&scene=21#rd')?.value, '__biz=MzA&mid=22&idx=1&sn=ff');
  assert.equal(identityKey('https://blog.example/p/one/?utm_source=x&ref=y&fbclid=z#top')?.value, 'blog.example/p/one');
  // Same item through tracking noise, a trailing slash, a slug extension or a mobile redirect on the same site.
  assert.equal(evaluateIdentity('https://x.com/a/status/9', 'https://mobile.x.com/a/status/9?ref_src=t').match, true);
  assert.equal(evaluateIdentity('https://news.example/post/77', 'https://news.example/post/77/the-title/').match, true);
  assert.equal(evaluateIdentity('https://news.example/item?id=5&utm_medium=feed', 'https://news.example/item?id=5').match, true);
  // A different item, the front page, a lost identity, or a canonical link that names another item.
  assert.equal(evaluateIdentity('https://x.com/a/status/9', 'https://x.com/a/status/10').match, false);
  assert.equal(evaluateIdentity('https://news.example/post/77', 'https://news.example/').match, false);
  assert.equal(evaluateIdentity('https://www.youtube.com/watch?v=abc', 'https://www.youtube.com/').match, false);
  assert.equal(evaluateIdentity('https://news.example/post/77', 'https://news.example/post/77', 'https://news.example/post/78').match, false);
  // A front-page request has no item to lose; a cross-site redirect (a link shortener) is not judged.
  assert.equal(evaluateIdentity('https://news.example/', 'https://news.example/login').match, true);
  assert.equal(evaluateIdentity('https://t.example/abc', 'https://elsewhere.test/article/1').match, true);
  // Custom rules come first.
  const custom = [{ id: 'shop.sku', hostPattern: 'shop.test', queryParams: ['sku'] }];
  assert.equal(evaluateIdentity('https://shop.test/view?sku=1&color=red', 'https://shop.test/view?sku=1&color=blue', null, custom).match, true);
  assert.equal(evaluateIdentity('https://shop.test/view?sku=1', 'https://shop.test/view?sku=2', null, custom).match, false);
});

test('identity registry: a declared case-insensitive community name matches across case; posts and paths stay exact (#54)', () => {
  const requested = 'https://www.reddit.com/r/indiegaming/';
  const challenge = '?__cf_chl_rt_tk=redacted&__cf_chl_f_tk=redacted';
  // The field replay matrix, as the final URL and as the canonical link.
  for (const [url, match] of [
    [`https://www.reddit.com/r/indiegaming/${challenge}`, true],
    ['https://www.reddit.com/r/IndieGaming/', true],
    [`https://www.reddit.com/r/IndieGaming/${challenge}`, true],
    ['https://old.reddit.com/r/INDIEGAMING', true],
    ['https://www.reddit.com/r/IndieGaming/new/', true],
    [`https://www.reddit.com/r/other/${challenge}`, false]
  ] as const) {
    assert.equal(evaluateIdentity(requested, url).match, match, `final ${url}`);
    assert.equal(evaluateIdentity(requested, requested, url).match, match, `canonical ${url}`);
  }
  assert.equal(identityKey('https://www.reddit.com/r/IndieGaming/')?.rule, 'reddit.community');
  assert.equal(identityKey('https://www.reddit.com/r/IndieGaming/')?.value, 'indiegaming');
  const other = evaluateIdentity(requested, 'https://www.reddit.com/r/Other/');
  assert.equal(other.rule, 'reddit.community');
  assert.match(other.reason ?? '', /different item \(other\)/);
  // A community is not one of its posts; post ids are exact; a post matches across the community name's case.
  assert.equal(evaluateIdentity(requested, 'https://www.reddit.com/r/indiegaming/comments/abc123/title/').match, false);
  assert.equal(evaluateIdentity('https://www.reddit.com/r/indiegaming/comments/abc123/', 'https://www.reddit.com/r/IndieGaming/comments/abc123/title/').match, true);
  assert.equal(evaluateIdentity('https://www.reddit.com/r/indiegaming/comments/abc123/', 'https://www.reddit.com/r/indiegaming/comments/abc124/').match, false);
  // Rules without the declaration and the fallback keep their case.
  assert.equal(evaluateIdentity('https://www.youtube.com/watch?v=AbC', 'https://www.youtube.com/watch?v=abc').match, false);
  assert.equal(evaluateIdentity('https://news.example/Post/77', 'https://news.example/post/77').match, false);
  assert.equal(evaluateIdentity('https://www.reddit.com/r/indiegaming/wiki/Rules', 'https://www.reddit.com/r/indiegaming/wiki/rules').match, false);
  // The declaration is data: a custom rule can use it for query parameters too.
  const custom = [{ id: 'shop.sku', hostPattern: 'shop.test', queryParams: ['sku'], caseInsensitive: true }];
  assert.equal(evaluateIdentity('https://shop.test/view?sku=AB1', 'https://shop.test/view?sku=ab1', null, custom).match, true);
  assert.equal(evaluateIdentity('https://shop.test/view?sku=AB1', 'https://shop.test/view?sku=ab2', null, custom).match, false);
  // An active challenge on the community page is still the challenge outcome, before any identity judgement.
  const identity = evaluateIdentity(requested, `https://www.reddit.com/r/IndieGaming/${challenge}`);
  const dom = { ...EMPTY_PROBE, textLength: 1467, paragraphTextLength: 1200, structuralUnavailable: { ...EMPTY_PROBE.structuralUnavailable, paragraphCount: 4 } };
  assert.equal(classifyReadOutcome({ final: `https://www.reddit.com/r/IndieGaming/${challenge}`, identity, dom }).outcome, 'content');
  assert.equal(classifyReadOutcome({ final: `https://www.reddit.com/r/IndieGaming/${challenge}`, identity, dom, challenge: { kind: 'turnstile', status: 'ai_recovery_required' } }).outcome, 'challenge');
});

test('outcome rules: protocol facts and structure only, in the issue #13 order', () => {
  const match = { match: true };
  const dom = (over: Partial<typeof EMPTY_PROBE> = {}) => ({ ...EMPTY_PROBE, textLength: 3000, paragraphTextLength: 2800, ...over, structuralAuth: { ...EMPTY_PROBE.structuralAuth, ...over.structuralAuth }, structuralUnavailable: { ...EMPTY_PROBE.structuralUnavailable, paragraphCount: 8, ...over.structuralUnavailable } });
  const outcome = (signals: Partial<Parameters<typeof classifyReadOutcome>[0]>) => classifyReadOutcome({ final: 'https://a.test/x', identity: match, dom: dom(), ...signals }).outcome;
  assert.equal(outcome({ final: 'chrome-error://chromewebdata/' }), 'network');
  assert.equal(outcome({ navFailure: { layer: 'connect', netError: 'ERR_CONNECTION_REFUSED', retryable: true, egressSuspect: true } }), 'network');
  assert.equal(outcome({ navFailure: { layer: 'page', netError: 'ERR_TIMED_OUT', retryable: true, egressSuspect: false } }), 'content', 'a slow page that did load is content');
  assert.equal(outcome({ httpStatus: 503, dom: dom({ textLength: 40, paragraphTextLength: 0, structuralUnavailable: { paragraphCount: 0 } as never }) }), 'network');
  assert.equal(outcome({ challenge: { kind: 'slider', status: 'ai_recovery_required' } }), 'challenge');
  assert.equal(outcome({ challenge: { kind: 'slider', status: 'resolved_unverified' } }), 'content', 'a resolved challenge no longer blocks');
  assert.equal(outcome({ risk: { state: 'captcha' }, dom: dom({ textLength: 300 }) }), 'challenge');
  assert.equal(outcome({ risk: { state: 'captcha' } }), 'content', 'a full article that mentions CAPTCHAs is not a block page');
  assert.equal(outcome({ httpStatus: 401 }), 'login_wall');
  assert.equal(outcome({ dom: dom({ paragraphTextLength: 30, structuralAuth: { hasPasswordInput: true } as never }) }), 'login_wall');
  assert.equal(outcome({ dom: dom({ structuralAuth: { hasPasswordInput: true } as never }) }), 'content', 'an article with a sign-in box in its header');
  assert.equal(outcome({ httpStatus: 410 }), 'unavailable');
  assert.equal(outcome({ dom: dom({ textLength: 30, paragraphTextLength: 0, structuralUnavailable: { semanticGoneAttr: true, paragraphCount: 0 } as never }) }), 'unavailable');
  assert.equal(outcome({ identity: { match: false, reason: 'x' } }), 'identity_mismatch');
  assert.equal(outcome({ dom: dom({ textLength: 6, paragraphTextLength: 0, imageCount: 4, structuralUnavailable: { paragraphCount: 0 } as never }) }), 'media_only');
  assert.equal(outcome({ dom: dom({ textLength: 0, paragraphTextLength: 0, structuralUnavailable: { paragraphCount: 0 } as never }) }), 'empty');
});

test('the read classifier and navigation modules hold no site names: sites live only in the identity registry', () => {
  for (const file of ['src/browser/perception/readOutcome.ts', 'src/browser/perception/TypedRead.ts', 'src/browser/network/navError.ts', 'src/browser/network/navTracker.ts', 'src/capabilities/providers/SessionCadence.ts']) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /['"`][^'"`\n]*\b[a-z0-9-]+\.(?:com|cn|net|org|io|me|tv|be)\b[^'"`\n]*['"`]/i, `${file} names a site`);
  }
});

test('session.cadence: a slot of its own; one profile slowing down leaves the others untouched, and it recovers', () => {
  const cadence = new AdaptiveSessionCadence({ pagesPerHourBudget: 100, tempo: 1, challengePenalty: 0.35, recoveryStep: 0.1 }, () => 0.5);
  assert.ok(fitsSlot('session.cadence', cadence) && !fitsSlot('policy.browser', cadence) && !fitsSlot('pacing', cadence));
  for (let i = 0; i < 3; i++) {
    cadence.recordOutcome({ profile: 'profileA', outcome: 'challenge' });
    cadence.recordOutcome({ profile: 'profileB', outcome: 'content' });
  }
  const a = cadence.planCadence({ profile: 'profileA', textLength: 4000, outcome: 'content' });
  const b = cadence.planCadence({ profile: 'profileB', textLength: 4000, outcome: 'content' });
  assert.ok(a.speedFactor < 1 && a.speedFactor >= 0.2, String(a.speedFactor));
  assert.equal(a.speedFactor, 0.27, '1 * 0.65^3, rounded');
  assert.equal(b.speedFactor, 1);
  assert.equal(b.effectivePagesPerHour, 100);
  assert.ok(a.effectivePagesPerHour < b.effectivePagesPerHour);
  assert.ok(a.dwellMs > b.dwellMs && a.nextDelayMs > b.nextDelayMs, 'a slowed profile dwells longer and waits longer');
  assert.ok(b.nextDelayMs >= 3_600_000 / 100, 'the pages-per-hour budget bounds the gap');
  for (let i = 0; i < 10; i++) cadence.recordOutcome({ profile: 'profileA', outcome: 'content' });
  assert.equal(cadence.profileState('profileA')?.speedFactor, 1, 'clean reads let profileA recover');
  assert.equal(cadence.profileState('profileB')?.speedFactor, 1);
  assert.throws(() => new AdaptiveSessionCadence({ challengePenalty: 1 }), /challengePenalty/);
});

test('runtime.read maps six local fixtures to their outcomes, records them in the ledger, and paces per profile', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-read-'));
  const slider = readFileSync('tests/fixtures/challenge-slider.html', 'utf8');
  const para = (n: number) => Array.from({ length: n }, (_, i) => `<p>Paragraph ${i + 1} of a long article about rivers, bridges and the towns that grew beside them over many years.</p>`).join('');
  const image = (i: number) => `<img alt="photo ${i}" width="320" height="240" src="data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='320' height='240'><rect width='320' height='240' fill='#${i}a${i}'/></svg>`)}">`;
  const site = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://local').pathname;
    const send = (status: number, html: string, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end(html); };
    if (path === '/article/1') send(200, `<!doctype html><title>Rivers</title><article><h1>Rivers</h1>${para(6)}</article>`);
    else if (path === '/article/2') send(410, '<!doctype html><title>Gone</title><div data-status="deleted"><p>This article was removed.</p></div>');
    else if (path === '/post/101') send(302, '', { location: '/post/202' });
    else if (path === '/post/202') send(200, `<!doctype html><title>Another post</title><article><h1>Post 202</h1>${para(4)}</article>`);
    else if (path === '/members/7') send(200, '<!doctype html><title>Members</title><main><h1>Members only</h1><form action="/login" method="post"><input type="email" name="email"><input type="password" name="password"><button>Sign in</button></form><p>Sign in to continue.</p></main>');
    else if (path === '/gallery/3') send(200, `<!doctype html><title>Album</title><div>${image(1)}${image(2)}${image(3)}</div><span>Album</span>`);
    else if (path === '/challenge') send(200, slider);
    else send(404, '<!doctype html><title>Not found</title><p>no such page</p>');
  });
  await new Promise<void>(resolve => site.listen(0, '127.0.0.1', () => resolve()));
  const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const loaded = loadConfig('server', { quiet: true });
  const config = { ...loaded, browser: { ...loaded.browser, ambientMouse: { ...loaded.browser.ambientMouse, enabled: false } }, audit: { ...loaded.audit }, challenge: { ...loaded.challenge, ocrPrewarm: 'off', maxOcrAttempts: 0 } } as AppConfig;
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), settleMs: 60, restoreWorkspace: false, showAgentPointer: false });
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  const capabilities = await createCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const broker = new ChallengeBroker(runtime, config, capabilities);
  const agent: Actor = { agent: 'reader', session: 'read-1', source: 'declared', transport: 'mcp-http', isolation: 'shared-stateless' };
  try {
    await runAs(agent, async () => {
      const first = await runtime.read(undefined, undefined, 'text', { url: `${base}/article/1`, newTab: true });
      const page = first.pageId;
      assert.equal(first.outcome, 'content');
      for (const key of ['pageId', 'page', 'url', 'title', 'text', 'hash', 'unchanged', 'sourceLength', 'totalLength', 'truncated']) assert.ok(key in first, `read keeps ${key}`);
      assert.equal(first.requested, `${base}/article/1`);
      assert.equal(first.final, `${base}/article/1`);
      assert.ok((first.evidence.contentScore as { quality: number }).quality > 0.5);
      assert.ok(first.cadence && first.cadence.dwellMs > 0 && first.cadence.phase === 'dwell');
      const expectations: Array<[string, string]> = [
        ['/article/2', 'unavailable'], ['/post/101', 'identity_mismatch'], ['/members/7', 'login_wall'], ['/gallery/3', 'media_only'], ['/challenge', 'challenge']
      ];
      for (const [path, expected] of expectations) {
        const result = await runtime.read(page, undefined, 'text', { url: base + path });
        assert.equal(result.outcome, expected, `${path}: ${JSON.stringify(result.evidence)}`);
        if (expected === 'identity_mismatch') assert.equal(result.final, `${base}/post/202`);
        if (expected === 'media_only') assert.equal(result.images.length, 3);
        if (expected === 'challenge') assert.ok(result.challengeKind, 'challengeKind is set');
      }
      const closed = createServer();
      await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', () => resolve()));
      const freePort = (closed.address() as { port: number }).port;
      await new Promise(resolve => closed.close(resolve));
      const refused = await runtime.read(page, undefined, 'text', { url: `http://127.0.0.1:${freePort}/never` });
      assert.equal(refused.outcome, 'network');
      assert.equal((refused.evidence.navFailure as { layer?: string }).layer, 'connect');
      // The tab was driven elsewhere after its navigation: what that navigation asked for no longer applies.
      await runtime.navigateAction(page, 'url', `${base}/article/1`);
      await runtime.act({ page, kind: 'scroll', direction: 'down' });
      assert.equal((await runtime.read(page)).outcome, 'content');
    });
    const outcomes = runtime.audit.list(50, e => e.action === 'read.outcome')
      .reduce<Record<string, number>>((acc, e) => { const k = String((e.detail as { outcome?: string })?.outcome ?? ''); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
    assert.deepEqual(outcomes, { content: 2, unavailable: 1, identity_mismatch: 1, login_wall: 1, media_only: 1, challenge: 1, network: 1 });
    const cadence = runtime.slotProvider<SessionCadence>('session.cadence');
    assert.ok(runtime.slots()['session.cadence'].providers.some(item => item.id === 'session.cadence.adaptive'));
    const state = cadence.profileState?.('default');
    assert.ok(state && state.speedFactor < 1, 'the challenge and the login wall slowed this profile');
  } finally {
    await runtime.close();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
});
