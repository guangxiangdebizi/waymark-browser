import { buttonUp, buttonDown, press } from '../capabilities/execution/CdpExecutor.js';
import { captureShown, SHOT_MS } from '../browser/media/screenshots.js';
import type { Frame, Locator, Page } from 'playwright-core';
import type { AppConfig, ChallengeJob } from '../core/options.js';
import type { CapabilityRegistry } from '../capabilities/CapabilityRegistry.js';
import type { PointerActor } from '../capabilities/providers/InputActor.js';
import { dragTo, nudge, release } from '../browser/HumanDrag.js';
import { clickControl } from '../browser/input/TouchExecutor.js';
import { hasVision, type ChallengeVision, type Region } from '../capabilities/providers/DdddOcrWorker.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { Detection } from './widgetDetector.js';
import { visibleSurface } from './surface.js';

type Box = { x: number; y: number; width: number; height: number };
const b64 = (buffer: Buffer) => buffer.toString('base64');
const pngWidth = (png: Buffer) => png.readUInt32BE(16);
const sleep = (page: Page, min: number, max: number) => page.waitForTimeout(min + Math.random() * (max - min));
const mark = (name: string) => `[data-agent-challenge-${name}]`;

export interface SolverHost {
  runtime: BrowserRuntime;
  config: AppConfig;
  capabilities: CapabilityRegistry;
  frames: Map<string, Frame>;
  transition(job: ChallengeJob, status: ChallengeJob['status'], detail: string): void;
  requireAi(job: ChallengeJob, detail: string): ChallengeJob;
  detectSafely(page: Page, options?: { frames?: boolean }): Promise<Detection | null | undefined>;
}

function visionOf(host: SolverHost): ChallengeVision | undefined {
  const provider = host.capabilities.get(host.config.capabilities.challengeOcr);
  return hasVision(provider) ? provider : undefined;
}

function pointerOf(host: SolverHost): PointerActor {
  return host.capabilities.get(host.config.capabilities.pointer) as unknown as PointerActor;
}

function observed(host: SolverHost, job: ChallengeJob, detail: Record<string, unknown>): void {
  host.runtime.audit.record({ pageId: job.pageId, action: 'challenge.input', status: 'info', detail: { jobId: job.id, kind: job.kind, ...detail } });
}

function scopeOf(host: SolverHost, job: ChallengeJob, page: Page): Page | Frame {
  const frame = host.frames.get(job.id);
  if (!frame) return page;
  if (frame.isDetached()) throw new Error('The challenge frame went away');
  return frame;
}

async function boxOf(page: Page | Frame, name: string): Promise<Box | null> {
  const locator = page.locator(mark(name)).first();
  if (!await locator.count()) return null;
  const box = await locator.boundingBox();
  return box && box.width > 2 && box.height > 2 ? box : null;
}

async function viewportBox(scope: Page | Frame, script: string): Promise<Box | null> {
  const box = await scope.evaluate(script) as Box | null;
  if (!box || !('parentFrame' in scope) || !scope.parentFrame()) return box;
  const element = await scope.frameElement();
  try {
    const outer = await element.boundingBox();
    if (!outer) return null;
    const inset = await element.evaluate(el => {
      const style = getComputedStyle(el as Element);
      return { x: parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft), y: parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) };
    });
    return { ...box, x: box.x + outer.x + inset.x, y: box.y + outer.y + inset.y };
  } finally { await element.dispose().catch(() => undefined); }
}

async function sampleIfAnimated(host: SolverHost, page: Page, image: ReturnType<Page['locator']>, first: Buffer): Promise<Buffer[]> {
  await page.waitForTimeout(150);
  const second = await captureShown(image, undefined, SHOT_MS).catch(() => first);
  if (second.equals(first)) return [first];
  const frames = [first, second];
  const until = Date.now() + (host.config.challenge.sampleMs ?? 4000) / 2;
  while (Date.now() < until && frames.length < 40) {
    await page.waitForTimeout(host.config.challenge.frameIntervalMs ?? 100);
    frames.push(await captureShown(image, undefined, SHOT_MS));
  }
  return frames;
}

export async function runOcrAttempt(host: SolverHost, job: ChallengeJob): Promise<ChallengeJob> {
  job.ocrAttempts += 1;
  host.transition(job, 'ocr_running', 'Local ddddocr attempt started');
  try {
    const page = await host.runtime.getPage(job.pageId);
    const scope = scopeOf(host, job, page);
    const image = scope.locator('[data-agent-challenge-image]').first();
    const input = scope.locator('[data-agent-challenge-input]').first();
    if (!await image.count() || !await input.count()) return host.requireAi(job, 'Challenge elements changed before OCR');
    if (!await onShow(image)) return await gaveUp(host, job, page, 'The picture of the check is no longer on show');
    const bytes = await captureShown(image, undefined, SHOT_MS);
    const frames = await sampleIfAnimated(host, page, image, bytes);
    const provider = visionOf(host);
    const result = frames.length > 1 && provider
      ? await provider.vision('classify_frames', { frames: frames.map(b64) })
      : await host.capabilities.invoke<Buffer, { text: string }>(host.config.capabilities.challengeOcr, bytes);
    if (frames.length > 1) observed(host, job, { frames: frames.length, keyframes: (result as { keyframes?: number }).keyframes, method: provider ? 'merged-frames' : 'first-frame' });
    const answer = result.text.replace(/\s+/g, '').trim();
    if (!answer) return host.requireAi(job, 'OCR returned an empty answer');
    // Reading took a while, and the page went on meanwhile.
    if (!await onShow(input)) return await gaveUp(host, job, page, 'The field for the answer is no longer on show');
    await input.fill(answer, { timeout: SHOT_MS });
    host.runtime.audit.record({ pageId: job.pageId, action: 'challenge.ocr_filled', status: 'info', detail: { jobId: job.id, answerLength: answer.length }, capabilities: [host.capabilities.get(host.config.capabilities.challengeOcr).manifest] });
    if (!host.config.challenge.autoSubmit) return host.requireAi(job, 'OCR answer filled; automatic submit disabled');
    const submit = scope.locator('[data-agent-challenge-submit]').first();
    if (await submit.count()) await clickControl(submit, { timeout: SHOT_MS });
    else { await input.focus({ timeout: SHOT_MS }); await press(page, 'Enter'); }
    await page.waitForTimeout(host.config.browser.settleMs);
    const remaining = await host.detectSafely(page, { frames: scope !== page });
    if (!remaining) host.transition(job, 'resolved_unverified', 'Challenge disappeared after OCR; verify the business result');
    else host.requireAi(job, 'Challenge remains after the single OCR attempt');
    return job;
  } catch (error) {
    return host.requireAi(job, `OCR unavailable or failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Asked at once, by the rule the check was found with: waiting for an element the page has put away holds up the act. */
async function onShow(element: Locator): Promise<boolean> {
  return await element.count() > 0 && await element.evaluate(visibleSurface, undefined, { timeout: SHOT_MS }).catch(() => false);
}

/** An attempt that lost its elements: only a check that is still on the page is work for somebody. */
async function gaveUp(host: SolverHost, job: ChallengeJob, page: Page, why: string): Promise<ChallengeJob> {
  if (await host.detectSafely(page, { frames: host.frames.has(job.id) }) === null) host.transition(job, 'resolved_unverified', `${why}, and nothing else on the page asks for one; verify the business result`);
  else host.requireAi(job, why);
  return job;
}

export async function runLocalAttempt(host: SolverHost, job: ChallengeJob, solve: () => Promise<string | null>): Promise<ChallengeJob> {
  if (!host.config.challenge.autoSubmit) return host.requireAi(job, 'Automatic solving disabled');
  const provider = visionOf(host);
  if (!provider) return host.requireAi(job, `The ${host.config.capabilities.challengeOcr} provider reads text only`);
  job.ocrAttempts += 1;
  void provider.vision('prepare', { kind: job.kind }).catch(() => undefined);
  host.transition(job, 'ocr_running', `Local ddddocr ${job.kind === 'slider' ? 'slider' : 'ordered-click'} attempt started`);
  const page = await host.runtime.getPage(job.pageId);
  try {
    const failure = await solve();
    if (failure) return host.requireAi(job, failure);
    await page.waitForTimeout(Math.max(host.config.browser.settleMs, 600));
    const remaining = await host.detectSafely(page, { frames: host.frames.has(job.id) });
    if (!remaining) host.transition(job, 'resolved_unverified', `Challenge disappeared after OCR ${job.kind === 'slider' ? 'slider drag' : 'ordered clicks'}; verify the business result`);
    else host.requireAi(job, `Challenge remains after the local ${job.kind === 'slider' ? 'slider' : 'ordered-click'} attempt`);
    return job;
  } catch (error) {
    await buttonUp(page).catch(() => undefined);
    return host.requireAi(job, `Local ${job.kind} attempt failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** The document and the open shadow roots in it, for the scripts below. */
const ROOTS = `const roots = [document]; for (const root of roots) for (const el of root.querySelectorAll('*')) if (el.shadowRoot) roots.push(el.shadowRoot);`;

/** The picture and the piece on it, once more: they may come only when the pointer is at the handle. */
async function markSlider(page: Page | Frame): Promise<void> {
  await page.evaluate(`(() => {
    ${ROOTS}
    const handle = roots.map(root => root.querySelector('[data-agent-challenge-handle]')).find(Boolean);
    if (!handle) return;
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 2 && r.height > 2 && s.visibility !== 'hidden' && s.display !== 'none' && Number(s.opacity) > 0.05; };
    const pictures = box => [...box.querySelectorAll('*')].filter(el => (el.matches('img,canvas') || getComputedStyle(el).backgroundImage.includes('url(')) && visible(el)).map(el => ({ el, r: el.getBoundingClientRect() }));
    const above = el => el.parentElement || el.getRootNode().host;
    for (let box = above(handle), i = 0; box && i < 6; i++, box = above(box)) {
      const found = pictures(box), pics = found.filter(p => p.r.width >= 120 && p.r.height >= 50 && !p.el.contains(handle));
      if (!pics.length) continue;
      pics.sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
      roots.flatMap(root => [...root.querySelectorAll('[data-agent-challenge-bg],[data-agent-challenge-piece]')]).forEach(el => { el.removeAttribute('data-agent-challenge-bg'); el.removeAttribute('data-agent-challenge-piece'); });
      const bg = pics[0];
      bg.el.setAttribute('data-agent-challenge-bg', '1');
      const piece = found.find(p => p.el !== bg.el && p.r.width < bg.r.width * 0.45 && p.r.height < bg.r.height && p.r.top < bg.r.bottom && p.r.bottom > bg.r.top && p.r.left >= bg.r.left - 4);
      if (piece) piece.el.setAttribute('data-agent-challenge-piece', '1');
      return;
    }
  })()`);
}

export async function solveSliderChallenge(host: SolverHost, job: ChallengeJob): Promise<string | null> {
  const page = await host.runtime.getPage(job.pageId);
  const scope = scopeOf(host, job, page);
  const vision = visionOf(host)!;
  const pointer = pointerOf(host);
  await scope.locator(mark('handle')).first().scrollIntoViewIfNeeded().catch(() => undefined);
  const handle = await boxOf(scope, 'handle');
  if (!handle) return 'Slider handle disappeared';
  const idleBg = await boxOf(scope, 'bg');
  const idleFrame = idleBg ? await captureShown(page, idleBg) : null;
  const grip = { x: handle.x + handle.width * (0.35 + Math.random() * 0.3), y: handle.y + handle.height * (0.35 + Math.random() * 0.3) };
  await pointer.move({ page, x: grip.x, y: grip.y }, 'click');
  await sleep(page, 220, 420);
  await markSlider(scope);
  const bg = await boxOf(scope, 'bg');
  if (!bg) return 'No slider image appeared on hover';
  const hoverFrame = await captureShown(page, bg);
  await buttonDown(page);
  await sleep(page, 260, 420);
  const scale = bg.width / pngWidth(hoverFrame);
  const plausible = (r: Region) => r.h > bg.height / scale * 0.12 && r.h < bg.height / scale * 0.9 && r.w > bg.width / scale * 0.06 && r.w < bg.width / scale * 0.45;
  let held: Buffer[] = [], found: Array<Region & { area: number }> = [], regions: Region[] = [], rounds = 0;
  while (rounds < 3 && !regions.length) {
    if (rounds++) await page.waitForTimeout(250);
    held = [];
    for (let i = 0; i < 3; i++) { held.push(await captureShown(page, bg)); await page.waitForTimeout(90); }
    found = (await vision.vision('reveal', { before: b64(hoverFrame), frames: held.map(b64) })).regions;
    regions = found.filter(plausible);
  }
  let revealedBy = 'press';
  if (!regions.length && idleFrame && idleBg && idleBg.width === bg.width && idleBg.height === bg.height) {
    found = (await vision.vision('reveal', { before: b64(idleFrame), frames: held.map(b64) })).regions;
    regions = found.filter(plausible);
    revealedBy = 'hover';
  }
  const pieceBox = await boxOf(scope, 'piece');
  let pieceX: number | undefined, gapX: number | undefined;
  if (regions.length >= 2) {
    const sorted = [...regions].sort((a, b) => a.x - b.x);
    const piece = sorted[0];
    const gap = sorted.slice(1).sort((a, b) => Math.abs(a.w - piece.w) + Math.abs(a.h - piece.h) - (Math.abs(b.w - piece.w) + Math.abs(b.h - piece.h)))[0];
    pieceX = piece.x * scale; gapX = gap.x * scale;
  } else if (regions.length === 1) {
    gapX = regions[0].x * scale;
    pieceX = pieceBox ? pieceBox.x - bg.x : Math.max(0, handle.x - bg.x);
  } else if (pieceBox) {
    revealedBy = 'none';
    const piece = await captureShown(scope.locator(mark('piece')).first());
    const background = await captureShown(page, bg);
    // The gap was there from the start, and so is the piece: it lies on the picture that is searched.
    const rest = { x: Math.round((pieceBox.x - bg.x) / scale), y: Math.round((pieceBox.y - bg.y) / scale), w: Math.round(pieceBox.width / scale), h: Math.round(pieceBox.height / scale) };
    const { box } = await vision.vision('slide_match', { piece: b64(piece), background: b64(background), rest });
    if (box) { gapX = box.x * scale; pieceX = pieceBox.x - bg.x; }
  }
  observed(host, job, { frames: rounds * held.length + 1 + (idleFrame ? 1 : 0), rounds, revealedBy, regions: regions.length, changed: found.map(r => `${r.w}x${r.h}`), piece: pieceBox ? 'element' : 'drawn' });
  if (pieceX === undefined || gapX === undefined) { await release(page); return 'Could not locate the slider gap, before or while holding the handle'; }
  let at = await dragTo(page, grip, { x: grip.x + (gapX - pieceX), y: grip.y });
  if (pieceBox) {
    const now = await boxOf(scope, 'piece');
    const off = now ? gapX - (now.x - bg.x) : 0;
    if (Math.abs(off) > 1.5 && Math.abs(off) < bg.width / 3) at = await nudge(page, at, off);
  }
  await release(page);
  pointer.place?.(page, at);
  return null;
}

export async function solveClicksChallenge(host: SolverHost, job: ChallengeJob, detection: Detection): Promise<string | null> {
  const page = await host.runtime.getPage(job.pageId);
  const scope = scopeOf(host, job, page);
  const vision = visionOf(host)!;
  await scope.locator(mark('canvas')).first().scrollIntoViewIfNeeded().catch(() => undefined);
  const canvas = await boxOf(scope, 'canvas');
  if (!canvas) return 'Click challenge image disappeared';
  const prompt = await boxOf(scope, 'prompt');
  const area = [canvas, ...(prompt ? [prompt] : [])];
  const left = Math.max(0, Math.min(...area.map(b => b.x))), top = Math.max(0, Math.min(...area.map(b => b.y)));
  const clip = { x: left, y: top, width: Math.max(...area.map(b => b.x + b.width)) - left, height: Math.max(...area.map(b => b.y + b.height)) - top };
  const frames: Buffer[] = [], times: number[] = [], start = Date.now(), interval = host.config.challenge.frameIntervalMs ?? 100;
  while (Date.now() - start < (host.config.challenge.sampleMs ?? 4000) && frames.length < 60) {
    frames.push(await captureShown(page, clip)); times.push(Date.now() - start);
    if (Date.now() - start > 1500 && frames.every(f => f.equals(frames[0]))) break;
    await page.waitForTimeout(interval);
  }
  const scale = clip.width / pngWidth(frames[0]);
  const rel = (b: Box): Region => ({ x: Math.round((b.x - clip.x) / scale), y: Math.round((b.y - clip.y) / scale), w: Math.round(b.width / scale), h: Math.round(b.height / scale) });
  const unique = frames.filter((f, i) => !i || !f.equals(frames[i - 1]));
  const kept = frames.map((f, i) => ({ f, t: times[i] })).filter((_, i) => !i || !frames[i].equals(frames[i - 1]) || i === frames.length - 1);
  const said = await viewportBox(scope, `(() => {
    ${ROOTS}
    const prompt = roots.map(root => root.querySelector('[data-agent-challenge-prompt]')).find(Boolean);
    if (!prompt) return null;
    const walker = document.createTreeWalker(prompt, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if ((walker.currentNode.textContent || '').trim()) {
      const range = document.createRange(); range.selectNodeContents(walker.currentNode);
      const r = range.getBoundingClientRect(); if (r.width > 2) return { x: r.x, y: r.y, width: r.width, height: r.height };
    }
    return null;
  })()`);
  const plan = await vision.vision('click_plan', { frames: kept.map(k => b64(k.f)), times: kept.map(k => k.t), canvas: rel(canvas), prompt: prompt ? rel(prompt) : undefined, exclude: said ? rel(said) : undefined, tokens: detection.tokens });
  observed(host, job, { frames: frames.length, keyframes: unique.length, method: plan.method, items: plan.items, textMatched: plan.textMatched, candidates: plan.candidates, cycled: plan.cycled });
  if (!plan.points.length) return `Ordered-click plan failed: ${plan.reason ?? 'no targets'}`;
  const pointer = pointerOf(host);
  for (const point of plan.points) {
    await sleep(page, 280, 720);
    await pointer.invoke({ page, x: clip.x + point.x * scale + (Math.random() - 0.5) * 4, y: clip.y + point.y * scale + (Math.random() - 0.5) * 4 });
  }
  const confirm = await boxOf(scope, 'confirm');
  if (confirm) {
    await sleep(page, 350, 700);
    await pointer.invoke({ page, x: confirm.x + confirm.width * (0.3 + Math.random() * 0.4), y: confirm.y + confirm.height * (0.3 + Math.random() * 0.4) });
  }
  return null;
}
