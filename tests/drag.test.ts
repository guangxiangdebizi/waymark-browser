import test from 'node:test';
import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import type { AppConfig } from '../src/types.js';
import { checkRefs, type ActInput } from '../src/browser/BrowserRuntime.js';
import { dragTo } from '../src/browser/HumanDrag.js';
import { ChallengeBroker, challengeFrameUrl, tencentDragTemplate, type PageFacts } from '../src/challenge/ChallengeBroker.js';
import { WaymarkError } from '../src/errors.js';

const usageOf = (input: Partial<ActInput>): string | undefined => {
  try { checkRefs({ kind: 'drag', ...input } as ActInput); return undefined; }
  catch (error) { assert.ok(error instanceof WaymarkError && error.code === 'USAGE', String(error)); return error.message; }
};

test('drag takes one start and one end', () => {
  // The three forms of issue #18: ref to ref, ref and an offset, two points.
  assert.equal(usageOf({ ref: 'e7', to: 'e9' }), undefined);
  assert.equal(usageOf({ ref: 'e7', dx: 182 }), undefined);
  assert.equal(usageOf({ ref: 'e7', dx: -40, dy: 12 }), undefined);
  assert.equal(usageOf({ ref: 'e7', to: { x: 300, y: 340 } }), undefined);
  assert.equal(usageOf({ from: { x: 120, y: 340 }, to: { x: 300, y: 340 } }), undefined);
  assert.equal(usageOf({ from: { x: 120, y: 340 }, dy: 80 }), undefined);
  assert.match(usageOf({ to: 'e9' }) ?? '', /where to press/);
  assert.match(usageOf({ ref: 'e7', from: { x: 1, y: 1 }, dx: 5 }) ?? '', /not both/);
  assert.match(usageOf({ ref: 'e7' }) ?? '', /where to let go/);
  assert.match(usageOf({ ref: 'e7', to: 'e9', dx: 4 }) ?? '', /not both/);
  assert.match(usageOf({ ref: 'e7', dx: 0, dy: 0 }) ?? '', /both 0/);
  assert.match(usageOf({ ref: 'e7', dx: Number.NaN }) ?? '', /dx must be/);
  assert.match(usageOf({ ref: 'e7', dy: 20000 }) ?? '', /dy must be/);
  assert.match(usageOf({ ref: 'e7', to: 'handle' }) ?? '', /Invalid ref "handle"/);
  assert.match(usageOf({ ref: 'e7', to: { x: -1, y: 4 } }) ?? '', /to must be a point/);
  assert.match(usageOf({ from: { x: 4 } as never, dx: 3 }) ?? '', /from must be a point/);
  assert.match(usageOf({ ref: 'e7', to: 12 as never }) ?? '', /to must be a point/);
  // Other kinds ignore drag's fields, as before.
  checkRefs({ kind: 'click', ref: 'e2', to: 'nonsense', dx: Number.NaN } as ActInput);
});

/** A page whose mouse only records where it went. */
function fakePage() {
  const moves: Array<{ x: number; y: number }> = [];
  const page = { mouse: { move: async (x: number, y: number) => { moves.push({ x, y }); } }, waitForTimeout: async () => undefined };
  return { page: page as unknown as Page, moves };
}

test('a drag ends where it was sent, in any direction, after passing it a little', async () => {
  for (const [from, to] of [[{ x: 100, y: 200 }, { x: 290, y: 200 }], [{ x: 300, y: 100 }, { x: 300, y: 260 }], [{ x: 400, y: 400 }, { x: 250, y: 300 }]] as const) {
    const { page, moves } = fakePage();
    const at = await dragTo(page, from, to);
    assert.ok(Math.hypot(at.x - to.x, at.y - to.y) < 0.01, `ends at the target: ${JSON.stringify(at)}`);
    assert.ok(moves.length >= 12, 'many small moves, not a jump');
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    const along = (p: { x: number; y: number }) => ((p.x - from.x) * (to.x - from.x) + (p.y - from.y) * (to.y - from.y)) / length;
    const across = (p: { x: number; y: number }) => Math.abs(((p.x - from.x) * (to.y - from.y) - (p.y - from.y) * (to.x - from.x)) / length);
    // Past the target along the drag's own direction, never sideways by more than the wobble.
    assert.ok(Math.max(...moves.map(along)) > length + 1, 'overshoots along the path');
    assert.ok(Math.max(...moves.map(across)) <= 2.6, 'wobbles across the path by at most 2.5 px');
  }
});

test('frame addresses: challenge providers, and Tencent\'s drag_ele template', () => {
  assert.equal(tencentDragTemplate('https://captcha.gtimg.com/static/template/drag_ele.ef7c7a08.html'), true);
  assert.equal(tencentDragTemplate('https://t.captcha.gtimg.com/static/template/drag_ele.html?aid=1'), true);
  assert.equal(tencentDragTemplate('https://captcha.gtimg.com/static/template/slide.html'), false);
  assert.equal(tencentDragTemplate('https://evil.example/captcha.gtimg.com/drag_ele.html'), false, 'the host decides, not the path');
  assert.equal(tencentDragTemplate('not a url'), false);
  for (const url of ['https://www.google.com/recaptcha/api2/anchor', 'https://newassets.hcaptcha.com/x', 'https://challenges.cloudflare.com/turnstile/v0', 'https://captcha.gtimg.com/x']) assert.equal(challengeFrameUrl(url), true, url);
  assert.equal(challengeFrameUrl('https://ads.example/frame'), false);
});

const facts = (over: Partial<PageFacts> = {}): PageFacts => ({ title: '', length: 0, textSignal: false, field: false, widget: false, knownFrame: false, frames: 0, ...over });

/** A page emptied into a frame of a challenge provider; the frame's widget script answers what the test says. */
function framed(frameUrl: string, widget: unknown, textSignal = false) {
  const scripts: string[] = [];
  const main = { evaluate: async () => facts({ length: 0, frames: 1 }) };
  const inner = {
    url: () => frameUrl, isDetached: () => false, parentFrame: () => main,
    frameElement: async () => ({ evaluate: async () => true, dispose: async () => {} }),
    evaluate: async (script: string) => { scripts.push(script); return script.includes('knownFrame') ? facts({ length: 30, textSignal }) : widget; }
  };
  const page = { url: () => 'https://search.smzdm.com/?c=faxian&s=x', mainFrame: () => main, frames: () => [main, inner], isClosed: () => false, waitForLoadState: async () => undefined, evaluate: async () => null };
  const runtime = {
    setAutomationGuard: () => undefined, setSettledHook: () => undefined, setRecheckHook: () => undefined, setChallengeCloseHook: () => undefined,
    getPage: async () => page, lastSuccessfulActionId: () => 'a1', audit: { record: (event: unknown) => event }
  };
  const config = { server: { host: '127.0.0.1', port: 9510 }, capabilities: { challengeOcr: 'challenge.ocr.ddddocr' }, challenge: { maxOcrAttempts: 1, maxAiAttempts: 2, autoSubmit: true } } as unknown as AppConfig;
  return { broker: new ChallengeBroker(runtime as never, config, { get: () => ({}) } as never), scripts };
}

test('a slider inside a captcha frame is a slider, and is tried locally (#18)', async () => {
  const { broker, scripts } = framed('https://captcha.example/static/slide.html', { kind: 'slider', hasImage: true, hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' });
  const job = await broker.onSettled(1);
  assert.equal(job?.kind, 'slider');
  assert.match(job!.detail, /reads text only/, 'the local attempt ran (the fake provider has no vision) and handed the job to the AI');
  assert.ok(scripts.some(script => script.includes('"inside":true')), 'a provider\'s frame counts as a widget without challenge words');
});

test('a visible frame URL without a widget or other signals does not create a job', async () => {
  const { broker } = framed('https://captcha.example/static/other.html', null);
  assert.equal(await broker.onSettled(1), null);
});

test('a visible frame with challenge text but an unknown widget stays interactive', async () => {
  const { broker } = framed('https://captcha.example/static/other.html', null, true);
  const job = await broker.onSettled(1);
  assert.equal(job?.kind, 'interactive');
  assert.equal(job?.status, 'ai_recovery_required');
});

test('Tencent\'s drag_ele template goes to the AI with act drag, no local attempt (#18)', async () => {
  const { broker, scripts } = framed('https://captcha.gtimg.com/static/template/drag_ele.ef7c7a08.html', { kind: 'slider', hasImage: true, hasInput: false, hasSubmit: false, detail: 'Slider challenge detected' });
  const job = await broker.onSettled(1);
  assert.equal(job?.kind, 'slider');
  assert.equal(job?.status, 'ai_recovery_required');
  assert.equal(job?.ocrAttempts, 0);
  assert.match(job!.detail, /drag_ele/);
  assert.match(job!.detail, /"kind": "drag"/);
  assert.ok(scripts.some(script => script.includes('"inside":true')), 'its grip is still marked, so a snapshot lists it');
});
