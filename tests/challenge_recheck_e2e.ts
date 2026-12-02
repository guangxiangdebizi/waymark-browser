import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { AppConfig, ChallengeJob, ChallengeSummary } from '../src/types.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';

// Issue #11: a verification page that a script draws after the page settled (same address) is found by the agent's
// next read, snapshot or act. Issue #12: an open job is checked again when the page changes (signals gone, still
// there, another origin), and a document emptied into a frame still gives the agent something to read and act on.
// Local fixtures only; no Python needed (every challenge here is "interactive").
let cleared = false;
const serve = (route: (path: string) => string) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(route(new URL(req.url ?? '/', 'http://x').pathname));
  });
  return new Promise<{ server: Server; base: string }>(resolve => server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture port unavailable');
    resolve({ server, base: `http://127.0.0.1:${address.port}` });
  }));
};
const file = (name: string) => readFileSync(`tests/fixtures/${name}`, 'utf8');
const stuck = () => cleared
  ? '<!doctype html><html><head><meta charset="utf-8"><title>搜索结果</title></head><body><h1>搜索结果</h1><p>打印机</p></body></html>'
  : '<!doctype html><html><head><meta charset="utf-8"><title>安全验证</title></head><body><p>请完成安全验证后继续访问</p><button>开始验证</button></body></html>';
const main = await serve(path => path === '/late' ? file('challenge-late.html') : path === '/emptied' ? file('challenge-emptied.html') : path === '/article' ? file('article-captcha.html') : path === '/stuck' ? stuck() : '<!doctype html><title>Plain</title><p>plain page</p>');
const other = await serve(path => path === '/frame' ? file('challenge-frame.html') : '<!doctype html><html><head><meta charset="utf-8"><title>Other site</title></head><body><p>another site</p></body></html>');
// Waymark's own pages (cockpit) talk about CAPTCHAs; one served on the configured port must never count.
const cockpit = await serve(() => file('challenge-late.html').replace('|| 1500', '|| 100'));
const cockpitPort = Number(new URL(cockpit.base).port);

const config: AppConfig = {
  settingsFile: './data/recheck-e2e-settings.json', server: { host: '127.0.0.1', port: cockpitPort },
  browser: { executablePath: 'auto', userDataDir: './data/recheck-e2e-profile', headless: true, settleMs: 50, readLimit: 10000, systemPasteSettleMs: 20, ambientMouse: { enabled: false, minPauseMs: 1000, maxPauseMs: 2000, marginPx: 40 }, mouse: { minSteps: 1, maxSteps: 2, minDelayMs: 1, maxDelayMs: 2 } },
  capabilities: { pointer: 'action.pointer.bezier', challengeOcr: 'challenge.ocr.ddddocr', clipboard: 'action.clipboard.virtual' },
  audit: { directory: './data/recheck-e2e-audit', captureScreenshots: false },
  challenge: { pythonCommand: './.missing/python.exe', pythonFallback: '__missing_python__', ocrPrewarm: 'off', timeoutMs: 1000, maxImageBytes: 1000000, maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true }
};
const capabilities = createLocalCapabilities(config);
const audit = new AuditLog(config.audit.directory);
const runtime = new BrowserRuntime(config, audit, capabilities);
const challenges = new ChallengeBroker(runtime, config, capabilities);
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const jobsOf = (tab: number) => challenges.list().filter(job => job.pageId === tab);
const tab = async () => (await runtime.tabs('new', undefined, 'about:blank') as { id: number }).id;
const checks = () => audit.list(500).filter(event => event.action === 'challenge.still_present').length;

try {
  await runtime.launch();

  // #11: nothing at settle; 1.5 s later the title and widget text arrive on the same address.
  const late = await tab();
  const landed = await runtime.navigateAction(late, 'url', `${main.base}/late`) as { challenge: ChallengeJob | null };
  assert.equal(landed.challenge, null);
  assert.equal(jobsOf(late).length, 0);
  const early = await runtime.read(late);
  assert.equal(early.challenge, undefined, 'an ordinary page carries no challenge');
  await wait(1700);
  const read = await runtime.read(late);
  assert.match(read.text, /请向右滑动完成拼图/);
  const summary = read.challenge as ChallengeSummary;
  assert.ok(summary, 'read reports the challenge drawn after settling');
  assert.equal(summary.kind, 'interactive');
  assert.equal(summary.status, 'ai_recovery_required');
  assert.match(summary.next, /ai_resolved/);
  assert.equal(jobsOf(late).length, 1);
  assert.equal(jobsOf(late)[0].id, summary.id);
  // An unchanged page is not checked again in full: the next read and snapshot cost one small evaluate.
  const before = checks();
  const again = await runtime.read(late);
  const snap = await runtime.snapshot(late);
  assert.equal(again.challenge?.id, summary.id);
  assert.equal(snap.challenge?.id, summary.id);
  assert.equal(checks(), before, 'no full detect for an unchanged page');
  assert.equal(jobsOf(late).length, 1);
  console.log('#11 read/snapshot: late verification found, summary attached, unchanged page not re-detected');

  // #11 act: the agent saw an ordinary page, the verification arrives, the agent acts: found before the step.
  const acting = await tab();
  await runtime.navigateAction(acting, 'url', `${main.base}/late?delay=600`);
  const plain = await runtime.snapshot(acting);
  assert.equal(plain.challenge, undefined);
  const more = Object.values(plain.refs).find(ref => ref.name === '加载更多');
  assert.ok(more);
  await wait(900);
  const acted = await runtime.act({ page: acting, kind: 'click', ref: more.ref }) as { challenge: ChallengeJob | null };
  const found = audit.list(500).filter(event => event.pageId === acting);
  const detectedAt = found.findIndex(event => event.action === 'challenge.detected');
  const clickedAt = found.findIndex(event => event.action === 'click' && event.status === 'started');
  assert.ok(detectedAt >= 0 && clickedAt >= 0 && detectedAt > clickedAt, 'detected before the click started (ledger lists newest first)');
  assert.equal(acted.challenge?.status, 'ai_recovery_required');
  assert.equal(jobsOf(acting).length, 1);
  console.log('#11 act: verification drawn after the last snapshot is registered before the step');

  // No false positive: an article about 验证码 (also after it changes), and Waymark's own pages.
  const article = await tab();
  await runtime.navigateAction(article, 'url', `${main.base}/article`);
  await wait(400);
  const articleRead = await runtime.read(article);
  assert.match(articleRead.text, /安全验证怎么办/);
  assert.equal(articleRead.challenge, undefined);
  assert.equal((await runtime.snapshot(article)).challenge, undefined);
  assert.equal(jobsOf(article).length, 0, 'an article that mentions 验证码 is not a challenge');
  const own = await tab();
  await runtime.navigateAction(own, 'url', `${cockpit.base}/`);
  await wait(300);
  assert.equal((await runtime.read(own)).challenge, undefined);
  assert.equal(jobsOf(own).length, 0, 'cockpit pages are skipped');
  console.log('no false positives: article about 验证码, cockpit page');

  // #12: detected, then the document empties into a cross-origin frame. read and snapshot still show the challenge.
  const emptied = await tab();
  const start = await runtime.navigateAction(emptied, 'url', `${main.base}/emptied?frame=${encodeURIComponent(`${other.base}/frame`)}`) as { challenge: ChallengeJob | null };
  assert.equal(start.challenge?.status, 'ai_recovery_required');
  const job = jobsOf(emptied)[0];
  const firstUpdate = job.updatedAt;
  await wait(900);
  const inFrame = await runtime.read(emptied);
  assert.equal(inFrame.title, '');
  assert.match(inFrame.text, /\[frame 1: http:\/\/127\.0\.0\.1:\d+\/frame\]/);
  assert.match(inFrame.text, /我不是机器人/);
  assert.match(inFrame.note ?? '', /no text; this is the text of its frame/);
  assert.equal(inFrame.frames?.length, 1);
  assert.equal(inFrame.challenge?.id, job.id, 'the open job is reported with the read');
  assert.equal(inFrame.challenge?.status, 'ai_recovery_required', 'the challenge in the frame keeps the job open');
  assert.notEqual(jobsOf(emptied)[0].updatedAt, firstUpdate, 'the job was checked against the changed page');
  const frameSnap = await runtime.snapshot(emptied);
  const button = Object.values(frameSnap.refs).find(ref => ref.name === '我不是机器人');
  assert.ok(button, `frame button listed: ${frameSnap.text}`);
  assert.equal(button.frame, 1);
  assert.match(frameSnap.text, /Frame 1: http:\/\/127\.0\.0\.1:\d+\/frame/);
  assert.match(frameSnap.note ?? '', /inside its frames/);
  assert.equal(frameSnap.challenge?.id, job.id);
  // The AI recovery loop: act on the frame's element; the signals go and the job closes by itself.
  const solved = await runtime.act({ page: emptied, kind: 'click', ref: button.ref }) as { challenge: ChallengeJob | null };
  assert.equal(solved.challenge?.id, job.id);
  assert.equal(solved.challenge?.status, 'resolved_unverified');
  assert.match(solved.challenge?.detail ?? '', /no longer on the page/);
  const results = await runtime.read(emptied);
  assert.match(results.text, /共 120 条结果/);
  assert.equal(results.challenge, undefined);
  console.log('#12 empty document: frame text and frame refs reach the agent; acting in the frame closes the job');

  // #12: navigating again re-evaluates the open job: still there -> same job, newer; gone -> resolved_unverified.
  const again12 = await tab();
  await runtime.navigateAction(again12, 'url', `${main.base}/stuck`);
  const open = jobsOf(again12)[0];
  assert.equal(open.status, 'ai_recovery_required');
  const created = open.updatedAt;
  await wait(20);
  const still = await runtime.navigateAction(again12, 'url', `${main.base}/stuck`) as { challenge: ChallengeJob | null };
  assert.equal(still.challenge?.id, open.id);
  assert.equal(jobsOf(again12).length, 1, 'no second job for the same challenge');
  assert.ok(open.updatedAt > created, 'still present: updatedAt moves on');
  assert.equal(open.checkpointUrl, `${main.base}/stuck`);
  cleared = true;
  const gone = await runtime.navigateAction(again12, 'url', `${main.base}/stuck`) as { challenge: ChallengeJob | null };
  assert.equal(gone.challenge?.id, open.id);
  assert.equal(open.status, 'resolved_unverified');
  assert.match(open.detail, /signals are no longer on the page/);
  cleared = false;
  // Another origin: the old job is closed and never stands in front of the new site.
  await runtime.navigateAction(again12, 'url', `${main.base}/stuck`);
  const third = jobsOf(again12).find(item => item.status === 'ai_recovery_required');
  assert.ok(third && third.id !== open.id);
  const away = await runtime.navigateAction(again12, 'url', `${other.base}/plain`) as { challenge: ChallengeJob | null };
  assert.equal(third.status, 'resolved_unverified');
  assert.match(third.detail, /left http:\/\/127\.0\.0\.1:\d+/);
  assert.equal(away.challenge?.id, third.id);
  const there = await runtime.read(again12);
  assert.match(there.text, /another site/);
  assert.equal(there.challenge, undefined);
  console.log('#12 re-navigation: still present keeps the job, signals gone resolves it, another origin closes it');
  console.log('CHALLENGE RECHECK E2E PASS');
} finally {
  await runtime.close();
  for (const { server } of [main, other, cockpit]) await new Promise<void>(resolve => server.close(() => resolve()));
}
