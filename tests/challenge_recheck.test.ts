import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AppConfig, ChallengeJob } from '../src/types.js';
import { ChallengeBroker, challengePage, challengeSummary, probeKey, titleNamesChallenge, worthChecking, type PageFacts } from '../src/challenge/ChallengeBroker.js';
import { readNote, snapshotNote } from '../src/browser/BrowserRuntime.js';

const facts = (over: Partial<PageFacts> = {}): PageFacts => ({ title: '', length: 0, textSignal: false, field: false, widget: false, knownFrame: false, frames: 0, ...over });

test('a page that is a challenge counts; a page that only mentions one does not', () => {
  // Baidu's 安全验证 page: the title is the challenge's name, little text (or none yet: rendered later).
  assert.equal(challengePage(facts({ title: '百度安全验证', length: 0 })), true);
  assert.equal(challengePage(facts({ title: '百度安全验证', length: 60, textSignal: true })), true);
  assert.equal(challengePage(facts({ title: '安全验证 - 豆瓣', length: 3000 })), true, 'a named challenge page may carry help and footer text');
  assert.equal(challengePage(facts({ title: 'Just a moment...', length: 300, textSignal: true })), true, 'a short page with the words');
  assert.equal(challengePage(facts({ title: '打印机吧', length: 20000, textSignal: true, widget: true })), true, 'a visible widget over a long page');
  const candidate = facts({ title: 'Login', length: 20000, knownFrame: true });
  assert.equal(worthChecking(candidate), true, 'inspect visible provider frames');
  assert.equal(challengePage(candidate), false, 'a URL is a candidate, not a verdict');
  // Articles and help pages that talk about 验证码 or CAPTCHAs.
  assert.equal(challengePage(facts({ title: '收到验证码短信别慌：五条防骗建议', length: 2400, textSignal: true })), false);
  assert.equal(challengePage(facts({ title: 'How CAPTCHA works - Wikipedia', length: 40000, textSignal: true })), false);
  assert.equal(challengePage(facts({ title: '打印机吧', length: 8000, textSignal: true })), false);
  assert.equal(challengePage(facts({ title: '安全验证', length: 9000 })), false, 'a long page needs more than its title');
  assert.equal(challengePage(facts({ title: '打印机吧', length: 0, frames: 2 })), false, 'an empty page is not a challenge by itself');
});

test('titles: the challenge name with a site name, not a headline that contains the word', () => {
  for (const title of ['百度安全验证', '安全验证', '人机验证 | 知乎', 'Security check', 'CAPTCHA', '验证码']) assert.equal(titleNamesChallenge(title), true, title);
  for (const title of ['收到验证码短信别慌：五条防骗建议', 'How CAPTCHA works - Wikipedia', '打印机吧', '']) assert.equal(titleNamesChallenge(title), false, title);
});

test('the cheap look: what is worth a full detect, and what counts as a change', () => {
  assert.equal(worthChecking(facts({ title: '打印机吧', length: 5000 })), false);
  assert.equal(worthChecking(facts({ title: '百度安全验证', length: 5000 })), true);
  assert.equal(worthChecking(facts({ textSignal: true, length: 5000 })), true);
  assert.equal(worthChecking(facts({ field: true, length: 5000 })), true);
  assert.equal(worthChecking(facts({ length: 0, frames: 1 })), true, 'an empty document with a frame');
  assert.equal(worthChecking(facts({ length: 5000, frames: 3 })), true, 'a frame is asked whatever stands around it (#437)');
  const url = 'https://tieba.baidu.com/f?kw=x';
  assert.equal(probeKey(url, facts({ title: 'a', length: 100 })), probeKey(url, facts({ title: 'a', length: 120 })), 'small text changes (a clock) are not a change');
  assert.notEqual(probeKey(url, facts({ title: 'a', length: 100 })), probeKey(url, facts({ title: '百度安全验证', length: 100 })));
  assert.notEqual(probeKey(url, facts({ length: 100 })), probeKey(url, facts({ length: 100, textSignal: true })));
  assert.notEqual(probeKey(url, facts({ length: 100 })), probeKey(url + '&pn=2', facts({ length: 100 })));
});

test('a job summary says what to do next', () => {
  const job: ChallengeJob = { id: 'j1', pageId: 1, origin: 'https://a.example', kind: 'interactive', status: 'ai_recovery_required', createdAt: 't', updatedAt: 't', ocrAttempts: 0, aiAttempts: 0, checkpointUrl: 'https://a.example/', detail: 'd' };
  const summary = challengeSummary(job);
  assert.deepEqual(Object.keys(summary).sort(), ['detail', 'id', 'kind', 'next', 'origin', 'status', 'updatedAt']);
  assert.match(summary.next, /snapshot/);
  assert.match(summary.next, /"action": "ai_resolved", "id": "j1"/);
  assert.match(summary.next, /ai_failed/);
  assert.match(summary.next, /"action": "human_start", "id": "j1"/);
  assert.match(summary.next, /person complete it in the Waymark window, then verify the business result/);
  assert.match(summary.next, /"kind": "drag"/, 'sliders and puzzle pieces are dragged with act (#18)');
  assert.match(challengeSummary({ ...job, status: 'human_required' }).next, /person/);
  assert.match(challengeSummary({ ...job, status: 'ocr_running' }).next, /wait/);
  assert.match(challengeSummary({ ...job, status: 'resolved_unverified' }).next, /check that the page/);
});

test('empty documents get a note instead of an empty result', () => {
  assert.equal(snapshotNote(new Map([['e1', { ref: 'e1', role: 'button', name: 'Go', snapshotId: 's' }]]), 0), undefined);
  assert.match(snapshotNote(new Map([['e4', { ref: 'e4', role: 'button', name: 'Go', snapshotId: 's', frame: 1 }]]), 1) ?? '', /inside its frames/);
  assert.match(snapshotNote(new Map(), 2) ?? '', /2 frames have no interactive elements/);
  assert.match(snapshotNote(new Map(), 0) ?? '', /no frames.*wait/);
  assert.match(readNote([{ frame: 1, url: 'https://c.example/f', text: '请完成安全验证' }]), /text of its frame/);
  assert.match(readNote([{ frame: 1, url: 'https://c.example/f', text: '' }]), /its 1 frame have no text/);
  assert.match(readNote([]), /empty.*no frames/);
});

// A broker over a fake page: what the page shows is set by the test; counts how often each script runs.
function harness(start: { url: string; facts: PageFacts; widget?: unknown }) {
  const state = { ...start, factsRuns: 0, detectRuns: 0 };
  let allowed: (pageId: number, asking?: boolean) => void = () => undefined;
  const frame = { evaluate: async (script: string) => { if (!script.includes('knownFrame')) throw new Error('unexpected frame script'); state.factsRuns++; return state.facts; } };
  const page = {
    url: () => state.url,
    mainFrame: () => frame,
    frames: () => [frame],
    isClosed: () => false,
    waitForLoadState: async () => undefined,
    evaluate: async (script: string) => { if (!script.includes('data-agent-challenge-')) throw new Error('unexpected page script'); state.detectRuns++; return state.widget ?? null; }
  };
  const events: Array<{ action: string; detail?: unknown }> = [];
  const runtime = {
    setAutomationGuard: (guard: typeof allowed) => { allowed = guard; }, setSettledHook: () => undefined, setRecheckHook: () => undefined, setChallengeCloseHook: () => undefined,
    getPage: async () => page, lastSuccessfulActionId: (pageId: number) => `last act on ${pageId}`,
    audit: { record: (event: { action: string; detail?: unknown }) => { events.push(event); return event; } }
  };
  const config = { server: { host: '127.0.0.1', port: 9510 }, capabilities: { challengeOcr: 'challenge.ocr.ddddocr' }, challenge: { maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true } } as unknown as AppConfig;
  const broker = new ChallengeBroker(runtime as never, config, { get: () => ({}) } as never);
  return { broker, state, events, page, frame, allowed: (pageId: number, asking?: boolean) => allowed(pageId, asking) };
}

test('#346: an act on a page that waits for a person is refused and recorded; the pointer that only asks leaves nothing', async () => {
  const { broker, events, allowed } = harness({ url: 'https://shop.example/', facts: facts({ title: '百度安全验证', length: 80, textSignal: true }) });
  allowed(1);
  await broker.onSettled(1);
  broker.transition(broker.list()[0], 'human_required', 'Slider needs a person');
  const blocked = () => events.filter(event => event.action === 'challenge.automation_blocked').length;
  for (let i = 0; i < 50; i++) assert.throws(() => allowed(1, true), /paused for human challenge recovery/);
  assert.equal(blocked(), 0, 'asked every other second for as long as nobody comes');
  assert.throws(() => allowed(1), /automated writes are blocked/);
  assert.equal(blocked(), 1);
});

test('recheck: a changed page with a signal gets a job; an unchanged page costs one small evaluate', async () => {
  const { broker, state } = harness({ url: 'https://tieba.baidu.com/f?kw=x', facts: facts({ title: '打印机吧', length: 3000 }) });
  assert.equal(await broker.onSettled(1), null, 'nothing at settle');
  assert.equal(await broker.recheck(1), undefined);
  assert.equal(state.detectRuns, 1, 'unchanged and no signal: no full detect');
  state.facts = facts({ title: '百度安全验证', length: 80, textSignal: true });
  const summary = await broker.recheck(1);
  assert.equal(summary?.kind, 'interactive');
  assert.equal(summary?.status, 'ai_recovery_required');
  assert.equal(state.detectRuns, 2);
  assert.equal((await broker.recheck(1))?.id, summary?.id, 'an open job is reported on every read');
  assert.equal(state.detectRuns, 2, 'and not detected again while the page is unchanged');
  assert.equal(broker.list().length, 1);
  assert.equal(broker.list()[0].checkpointActionId, 'last act on 1', 'of this page, not the last act of anybody');
});

test('recheck: an article that changes is looked at, and still not a challenge', async () => {
  const { broker, state } = harness({ url: 'https://news.example/a', facts: facts({ title: '收到验证码短信别慌：五条防骗建议', length: 2400, textSignal: true }) });
  assert.equal(await broker.onSettled(1), null);
  state.facts = { ...state.facts, length: 2600 };
  assert.equal(await broker.recheck(1), undefined);
  assert.equal(state.detectRuns, 2);
  assert.equal(broker.list().length, 0);
});

test('recheck skips the cockpit pages', async () => {
  const { broker, state } = harness({ url: 'http://127.0.0.1:9510/challenges', facts: facts({ title: 'Challenges', length: 200, textSignal: true }) });
  assert.equal(await broker.recheck(1), undefined);
  assert.equal(await broker.onSettled(1), null);
  assert.equal(state.detectRuns, 0);
  assert.equal(broker.list().length, 0);
});

test('an open job meets its page again: still there, gone, or another origin', async () => {
  const challengeFacts = facts({ title: '安全验证', length: 60, textSignal: true });
  const { broker, state, events } = harness({ url: 'https://search.example/?s=x', facts: challengeFacts });
  const job = await broker.onSettled(1);
  assert.equal(job?.status, 'ai_recovery_required');
  const createdAt = job!.updatedAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  state.url = 'https://search.example/?s=x&retry=1';
  assert.equal(await broker.onSettled(1), job, 'still there: the same job');
  assert.ok(job!.updatedAt > createdAt);
  assert.equal(job!.checkpointUrl, 'https://search.example/?s=x&retry=1');
  assert.equal(job!.status, 'ai_recovery_required');
  assert.ok(events.some(event => event.action === 'challenge.still_present'));
  state.facts = facts({ title: '搜索结果', length: 4000 });
  assert.equal(await broker.onSettled(1), job);
  assert.equal(job!.status, 'resolved_unverified');
  assert.match(job!.detail, /signals are no longer on the page/);
  // A new challenge on the same origin is a new job; leaving the origin closes it and the next site is looked at afresh.
  state.facts = challengeFacts;
  const next = await broker.onSettled(1);
  assert.ok(next && next.id !== job!.id);
  state.url = 'https://other.example/';
  state.facts = facts({ title: 'Other', length: 500 });
  assert.equal(await broker.onSettled(1), next, 'the closed job is what the caller is told about');
  assert.equal(next!.status, 'resolved_unverified');
  assert.match(next!.detail, /left https:\/\/search\.example/);
  state.url = 'https://third.example/';
  state.facts = challengeFacts;
  const third = await broker.onSettled(1);
  assert.equal(third?.origin, 'https://third.example');
  assert.equal(third?.status, 'ai_recovery_required');
});

test('a person holding the page, or a local attempt running, is left alone', async () => {
  const { broker, state } = harness({ url: 'https://search.example/', facts: facts({ title: '安全验证', length: 60, textSignal: true }) });
  const job = await broker.onSettled(1);
  await broker.command('human_start', job!.id);
  state.facts = facts({ title: 'Results', length: 4000 });
  const runs = state.detectRuns;
  assert.equal(await broker.onSettled(1), job);
  assert.equal((await broker.recheck(1))?.status, 'human_takeover');
  assert.equal(job!.status, 'human_takeover');
  assert.equal(state.detectRuns, runs, 'no detect while a person holds the page');
});

test('a page first seen with only its title is tried locally once its widget has rendered', async () => {
  const { broker, state, events } = harness({ url: 'https://tieba.baidu.com/f?kw=x', facts: facts({ title: '百度安全验证', length: 0 }) });
  const job = await broker.onSettled(1);
  assert.equal(job?.kind, 'interactive');
  state.facts = facts({ title: '百度安全验证', length: 80, textSignal: true });
  state.widget = { kind: 'slider', hasImage: true, hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' };
  await broker.recheck(1);
  assert.equal(job!.kind, 'slider');
  assert.ok(events.some(event => event.action === 'challenge.reclassified'));
  // The fake OCR provider has no vision: the local attempt hands the job back to the AI, with the reason.
  assert.equal(job!.status, 'ai_recovery_required');
  assert.match(job!.detail, /reads text only/);
});

test('a challenge inside a frame of an emptied document keeps the job open', async () => {
  const { broker, state, page, frame } = harness({ url: 'https://search.example/', facts: facts({ title: '安全验证', length: 60, textSignal: true }) });
  const job = await broker.onSettled(1);
  // The document empties into a frame of another origin, which is read in its own context.
  // The frame answers the cheap look with its facts; it has no widget Waymark works locally (the widget script finds none).
  const inner = {
    url: () => 'https://verify.vendor.example/frame', isDetached: () => false, parentFrame: () => frame,
    frameElement: async () => ({ evaluate: async () => true, dispose: async () => {} }),
    evaluate: async (script: string) => script.includes('knownFrame') ? facts({ title: '验证', length: 40, textSignal: true }) : null
  };
  page.frames = () => [frame, inner];
  state.facts = facts({ title: '', length: 0, frames: 1 });
  const summary = await broker.recheck(1);
  assert.equal(summary?.id, job!.id);
  assert.equal(job!.status, 'ai_recovery_required');
  const frameOwner = inner.frameElement;
  inner.frameElement = async () => { throw new Error('frame changed while resolving its owner'); };
  state.facts = facts({ title: '', length: 64, frames: 1 });
  assert.equal((await broker.recheck(1))?.status, 'ai_recovery_required');
  inner.frameElement = frameOwner;
  // Solved inside the frame: the frame now shows results, and the job closes.
  inner.evaluate = async (script: string) => script.includes('knownFrame') ? facts({ title: 'Results', length: 3000 }) : null;
  // The outer probe key has not changed since the interrupted read; the frame still needs a retry.
  state.facts = facts({ title: '', length: 70, frames: 1 });
  assert.equal((await broker.recheck(1))?.status, 'resolved_unverified');
  assert.equal(job!.status, 'resolved_unverified');
});

test('a person hands the tab back and the challenge is still there: the next look says so (#150)', async () => {
  const { broker, state } = harness({ url: 'https://shop.example/pay', facts: facts({ title: 'Security check', length: 80, textSignal: true }) });
  const help = new EventEmitter();
  Object.assign(broker.runtime, { humanHelp: Object.assign(help, { request: () => undefined, byChallenge: () => undefined, finish: () => undefined }), tabOwnership: new Map() });
  broker.bindHumanHelp();
  const job = await broker.onSettled(1);
  await broker.command('human_start', job!.id);
  help.emit('change', { challengeId: job!.id, status: 'resolved' });
  assert.equal(broker.get(job!.id).status, 'resolved_unverified');
  // Nothing on the page has changed.
  const again = await broker.recheck(1);
  assert.equal(again?.status, 'ai_recovery_required');
  assert.notEqual(again?.id, job!.id);
  await broker.command('human_start', again!.id);
  state.facts = facts({ title: 'Pay', length: 900 });
  help.emit('change', { challengeId: again!.id, status: 'resolved' });
  assert.equal(await broker.recheck(1), undefined, 'a page without a challenge is left alone');
});
