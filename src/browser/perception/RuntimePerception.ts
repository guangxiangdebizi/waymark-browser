import type { PasskeyNotice } from '../input/passkeys.js';
import { phoneNote } from '../input/phone.js';
import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { callSignal } from '../../core/callSignal.js';
import { wholeMs, type WholeStops } from '../../core/readTypes.js';
import { timerMs } from '../../core/deadline.js';
import { throwIfUserAborted } from '../../core/abortRegistry.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { ChallengeSummary, RefInfo, SnapshotResult } from '../../core/options.js';
import { usage, WaymarkError } from '../../errors.js';
import { imageSize } from '../media/imageSize.js';
import { savePagePdf, type PdfOptions } from '../media/Pdf.js';
import { saveText, type SavedText } from '../media/savedText.js';
import { captureToolScreenshot } from '../media/screenshots.js';
import { assertPageScriptsAllowed } from '../pageScripts.js';
import type { PageFrom, PageRef } from '../PageRef.js';
import { bounded, contentHash, domRead, grepMatcher, linkLabel, literalPatternNote, message, readNote, snapshotNote, withoutHash } from '../runtimeHelpers.js';
import type { Captured, CapturedItem } from './captureScript.js';
import { noteClickListeners } from './clickListeners.js';
import { childFrames, framesNote, frameTexts, joinTexts, PAGE_TEXT_SCRIPT, type FrameText } from './shownFrames.js';
import { inParts, placeResult, resultTooLarge, runHeld, shapeEvaluateResult, type Evaluated, type EvaluateOptions, tellOfPress } from './evaluateResult.js';
import { keepNumber, keptNumber } from './refRegistry.js';
import { captureInRefWorld, refLocator } from './refWorld.js';
import { matchingLines } from './searchLines.js';
import { classifyScript, pressesInPage } from './scriptClass.js';
import { fullText, markFresh, partsOf, restOf, storedText, viewOf, type LeftOut, type SnapshotParts, type ViewLimits } from './snapshotView.js';
import { buildIncrementalSnapshotReply, compareSnapshotLines, type SnapshotLines } from './snapshotDiff.js';
import { markdownScript } from './pageMarkdown.js';
import { partlyNote, wholeText, type WholeText } from './wholeText.js';
import type { WalkEnd, WalkLimits } from './walkThrough.js';
import { NO_TEXT } from './readOutcome.js';
import { planInput } from '../actions/planInput.js';
import { inputPlans } from '../session/inputPlan.js';
import { safePageTitle } from '../session/ReadinessWaiter.js';
import type { ActionGuardBundle } from '../session/ActionGuardBundle.js';
import { looking } from '../session/looking.js';
import { pageAnswers } from '../session/unresponsive.js';
import type { ActOn, FrameInfo, RuntimeState } from '../session/RuntimeState.js';
import type { IdleNotice } from '../IdleController.js';

/** What an act says besides the snapshot of the page it led to: where it was, what became of it. */
const AROUND_CHANGES = 4000;
/** What a page script gets when the caller names no time. */
const SCRIPT_MS = 10_000;
/** `asked`: what the caller gave the script, which is what an error names. `left`: what remains once the page has answered. */
interface ScriptTime { asked: number; left: number }
/** How much of a text that went to a file the reply shows, when the caller sets no limit. */
const SAVED_PREVIEW = 1000;

/** `whole`: true, or the ref or selector of what is to be gone through to its end (#269). */
export interface ReadOptions extends WholeStops { offset?: number; grep?: string; ifNoneMatch?: string; save?: boolean; whole?: true | string; bare?: boolean }
/** `search`: only what is said of its frames matters to the caller, who looks for something in it. */
export interface SnapshotOptions extends ViewLimits { since?: string; rest?: string; budget?: number; search?: true }
export type SnapshotReply = SnapshotResult & { page: number; pageFrom?: PageFrom; note?: string; challenge?: ChallengeSummary; passkey?: PasskeyNotice['passkey']; unchanged?: boolean; basisSnapshotId?: string; added?: string[]; changed?: string[]; removed?: string[]; removedLines?: string[]; leftOut?: LeftOut };

function checkLimits({ scope, maxElements }: SnapshotOptions): void {
  if (scope !== undefined && scope !== 'all' && scope !== 'viewport') throw usage('scope is "all" (default) or "viewport".', { scope: 'viewport' });
  if (maxElements !== undefined && !(Number.isInteger(maxElements) && maxElements >= 1)) throw usage('maxElements is a whole number from 1 on.', { maxElements: 40 });
}

/** The view a call asked for: its text, its refs, and what it leaves out. */
function limited(saved: SnapshotResult, parts: SnapshotParts, { scope, maxElements, budget, from }: ViewLimits & { budget?: number; from?: number }) {
  if (!from && scope !== 'viewport' && maxElements === undefined && budget === undefined) return { text: saved.text, refs: saved.refs };
  const { text, refs, left } = viewOf(saved.id, parts, { scope, maxElements, budget, from });
  if (!left && !from) return { text: saved.text, refs: saved.refs };
  return { text, refs: Object.fromEntries(Object.entries(saved.refs).filter(([ref]) => refs.has(ref))), ...(left ? { leftOut: left } : {}) };
}

const VIEW_ONLY = 'This is the part in view, not the whole page: something your last action opened is above the page, and it would have closed. Close it first for a picture of everything.';

/** Without a setting: pages built by scripts mostly show their first text within two or three seconds. */
const FIRST_TEXT_MS = 5000;

export class RuntimePerception {
  constructor(private readonly s: RuntimeState, private readonly guards?: ActionGuardBundle) {}

  async pageState(page: Page): Promise<{ url: string; title: string }> {
    const id = this.s.ids.get(page);
    const title = await safePageTitle(page, id === undefined ? '' : this.s.titles.get(id) ?? '');
    if (id) this.s.titles.set(id, title);
    return { url: page.url(), title };
  }

  markNavigated(pageId: number, url: string): void {
    const tab = this.s.tabOwnership.get(pageId);
    if (tab?.error && !url.startsWith('chrome-error:')) { delete tab.error; this.s.onTaskTabChange?.(pageId, 'updated'); }
    const before = new Set([...this.s.seenRefs.get(pageId) ?? [], ...this.s.refs.get(pageId)?.keys() ?? []]);
    this.s.navigations.set(pageId, { at: new Date().toISOString(), url: redactUrl(url), before });
    this.s.seenRefs.set(pageId, new Set());
    this.s.captureUrls.set(pageId, url);
    this.guards?.observation.recordNavigation(pageId, url);
    void this.guards?.guide.clear(this.s.pages.get(pageId), pageId);
  }

  noteRefs(pageId: number, url: string, refs: Iterable<string>): void {
    const previous = this.s.captureUrls.get(pageId);
    if (previous !== undefined && withoutHash(previous) !== withoutHash(url)) this.markNavigated(pageId, url);
    this.s.captureUrls.set(pageId, url);
    const seen = this.s.seenRefs.get(pageId) ?? new Set<string>();
    for (const ref of refs) { seen.delete(ref); seen.add(ref); }
    while (seen.size > 20_000) seen.delete(seen.values().next().value!);
    this.s.seenRefs.set(pageId, seen);
  }

  staleRef(pageId: number, ref: string, gone = false): WaymarkError {
    const known = this.s.refs.get(pageId), navigation = this.s.navigations.get(pageId);
    const elsewhere = [...this.s.refs].find(([id, map]) => id !== pageId && map.has(ref) && this.s.alive(id))?.[0];
    let reason: 'navigated' | 'removed' | 'other-page' | 'no-snapshot' | 'unknown', why: string;
    const extra: Record<string, unknown> = {};
    if (gone) {
      const now = this.s.pages.get(pageId)?.url() ?? '', then = this.s.captureUrls.get(pageId);
      reason = then && now && withoutHash(then) !== withoutHash(now) ? 'navigated' : 'removed';
      if (reason === 'navigated') extra.navigatedTo = redactUrl(now);
      why = reason === 'navigated' ? `page ${pageId} has moved on to ${redactUrl(now)}, so the element is gone` : `that element is no longer on page ${pageId} (the page removed or re-rendered it)`;
    } else if (navigation?.before.has(ref) && !known?.has(ref)) {
      reason = 'navigated'; Object.assign(extra, { navigatedTo: navigation.url, at: navigation.at });
      why = `page ${pageId} navigated to ${navigation.url} after that ref was handed out, and navigation retires refs`;
    } else if (this.s.seenRefs.get(pageId)?.has(ref)) { reason = 'removed'; why = `that element is no longer on page ${pageId}`; }
    else if (elsewhere !== undefined) { reason = 'other-page'; extra.otherPage = elsewhere; why = `${ref} is a ref of page ${elsewhere}, not page ${pageId}; pass page ${elsewhere}`; }
    else if (!known) { reason = 'no-snapshot'; why = `page ${pageId} has not been snapshotted since it last loaded`; }
    else { reason = 'unknown'; why = `page ${pageId} has no element with that ref`; }
    return new WaymarkError('STALE_REF', `Stale or unknown ref ${ref}: ${why}; take a fresh snapshot`, { ref, page: pageId, reason, ...extra });
  }

  locator(pageId: number, ref: string) {
    const info = this.s.refs.get(pageId)?.get(ref);
    if (!info) throw this.staleRef(pageId, ref);
    const frame = this.s.refFrames.get(pageId)?.get(ref);
    if (frame?.isDetached()) throw this.staleRef(pageId, ref, true);
    return refLocator(frame ?? this.s.page(pageId), ref);
  }

  async liveLocator(pageId: number, ref: string) {
    const locator = this.locator(pageId, ref);
    if (await locator.count() === 0) {
      const back = await locator.waitFor({ state: 'attached', timeout: 400 }).then(() => true, () => false);
      if (!back) throw this.staleRef(pageId, ref, true);
    }
    return locator;
  }

  basisFor(input: ActOn): { snapshotId: string; hash?: string } | undefined {
    const ref = input.ref ?? input.fields?.[0]?.ref;
    if (!ref) return undefined;
    const info = this.s.refs.get(input.page)?.get(ref);
    if (!info) throw this.staleRef(input.page, ref);
    return { snapshotId: info.snapshotId, hash: this.s.snapshotHashes.get(info.snapshotId) };
  }

  async screenshot(pageRef: PageRef | undefined, options: { fullPage?: boolean; format?: 'png' | 'jpeg'; inline?: boolean; maxWidth?: number } = {}): Promise<unknown> {
    if (options.maxWidth !== undefined && !(Number.isInteger(options.maxWidth) && options.maxWidth >= 100)) throw usage('maxWidth must be a whole number of pixels from 100 on', { maxWidth: 1200 });
    const target = await this.s.ops.enter(pageRef, 'read'), pageId = target.id, page = this.s.page(pageId);
    return looking(this.s, pageId, async () => {
      const type = options.format === 'jpeg' ? 'jpeg' : 'png';
      const offscreen = this.s.fittedPages.has(page) && !this.s.externalEngines.has(page);
      const fullPage = Boolean(options.fullPage) && !await this.wouldClose(pageId, page);
      const { bytes, scaled } = await captureToolScreenshot(page, { fullPage, type, maxWidth: options.maxWidth, offscreen }, this.s.captureOpts(page));
      if (!bytes) throw new Error('The browser returned no screenshot. Try snapshot or read for this tab.');
      const size = imageSize(bytes), state = await this.pageState(page);
      if (state.url && !state.url.startsWith('about:blank')) this.s.lastShotUrl.set(pageId, state.url);
      const event = this.s.audit.record({ pageId, action: 'screenshot', before: state, after: state, status: 'success', detail: { bytes: bytes.length, fullPage, format: type, ...(size ? { width: size.width, height: size.height } : {}), ...(options.maxWidth ? { maxWidth: options.maxWidth, scaled } : {}) } });
      const file = this.s.audit.saveScreenshot(event.id, bytes, type === 'jpeg' ? 'jpg' : 'png');
      if (file) { this.s.audit.attachScreenshot(event, file); if (event.actor?.taskId) this.s.tasks?.addThumbnail(event.actor.taskId, file); }
      return { pageId, ...this.s.echo(target), ...state, traceId: event.id, file, path: file ? this.s.audit.screenshotPath(file) : undefined, bytes: bytes.length, format: type, ...(size ?? {}), ...(options.fullPage && !fullPage ? { note: VIEW_ONLY } : scaled === false ? { note: 'This browser could not capture at a smaller scale; the image is full size.' } : {}), ...(options.inline ? { base64: bytes.toString('base64') } : {}) };
    });
  }

  /** A picture of a whole long page is taken by making the window as large for a moment, and a menu closes when that happens. */
  private async wouldClose(pageId: number, page: Page): Promise<boolean> {
    if (this.s.opened.unseen(pageId) && this.s.lastCapture.has(pageId)) await this.capture(pageId, page).catch(() => undefined);
    return await this.s.opened.onShow(pageId, page, this.s.refFrames.get(pageId), true);
  }

  async evaluate(pageRef: PageRef | undefined, expression: string, options: EvaluateOptions = {}): Promise<unknown> {
    assertPageScriptsAllowed(this.s.config);
    if (!expression.trim()) throw usage('evaluate needs an expression, e.g. document.title or (() => [...document.links].length)()', { expression: 'document.title' });
    const target = await this.s.ops.enter(pageRef, 'write'), pageId = target.id, page = this.s.page(pageId);
    const asked = timerMs(Math.max(100, Math.floor(options.timeoutMs ?? SCRIPT_MS))), time: ScriptTime = { asked, left: await pageAnswers(this.s, pageId, page, asked) };
    if (this.guards && currentActor()?.transport !== 'internal') {
      const gate = await this.guards.safetyGate.enforceBeforeAction(page, pageId, { page: pageId, kind: 'evaluate' as any, value: expression.slice(0, 200) }, { signal: callSignal() });
      // A page script can change anything, so dry-run reports the verdict instead of running it.
      if (this.guards.safetyGate.mode() === 'dry-run') return { pageId, ...this.s.echo(target), ...this.guards.safetyGate.preview('evaluate', gate.assessment) };
    }
    return looking(this.s, pageId, async look => {
      const start = Date.now(), script = { scriptLength: expression.length, scriptHash: contentHash(expression), scriptClass: classifyScript(expression) };
      let auditRecorded = false;
      try {
        throwIfUserAborted(callSignal());
        await this.s.signIns.beforeScript(page);
        this.s.writeGuard(pageId); this.s.assertAllowed(pageId);
        this.s.acted.add(pageId);
        this.s.opened.acted(pageId);
        if (pressesInPage(expression)) await this.scriptWithin(page, tellOfPress(page), time);
        const { resultLength, reply, tooLarge } = inParts(options) ? await this.heldResult(page, pageId, expression, options, time) : await this.plainResult(page, expression, options, time);
        const state = await this.pageState(page);
        look.shownLines = tooLarge || 'file' in reply ? 1 : Math.ceil(resultLength / 120);
        if (tooLarge) {
          this.s.audit.record({ pageId, action: 'evaluate', before: state, after: state, durationMs: Date.now() - start, status: 'failure', error: tooLarge.note, detail: { ...script, resultLength, truncated: true, limit: tooLarge.limit } });
          auditRecorded = true;
          throw resultTooLarge(pageId, tooLarge);
        }
        this.s.audit.record({ pageId, action: 'evaluate', before: state, after: state, durationMs: Date.now() - start, status: 'success', detail: { ...script, resultLength, truncated: false, ...('file' in reply ? { savedTo: reply.file.id } : {}) } });
        return { pageId, ...this.s.echo(target), ...state, ...reply, ...this.s.idleNotice(pageId) };
      } catch (error) {
        if (!auditRecorded) this.s.audit.record({ pageId, action: 'evaluate', durationMs: Date.now() - start, status: 'failure', error: message(error), detail: script });
        throw error;
      }
    }, { patient: true });
  }

  private async plainResult(page: Page, expression: string, options: EvaluateOptions, time: ScriptTime): Promise<Evaluated> {
    return shapeEvaluateResult(await this.scriptWithin(page, page.evaluate(expression), time), options.maxChars ?? this.s.config.browser.readLimit);
  }

  /** A result of any size: measured in the page, then fetched in parts, into the reply or into a file (evaluateResult.ts). */
  private async heldResult(page: Page, pageId: number, expression: string, options: EvaluateOptions, time: ScriptTime): Promise<Evaluated> {
    const held = await this.scriptWithin(page, runHeld(page, expression), time), { resultLength, raw } = held;
    try {
      const place = await placeResult(resultLength, options);
      if (place.to === 'nowhere') return { resultLength, reply: {}, tooLarge: place.reply };
      if (place.to === 'reply') return { resultLength, reply: { result: await held.value() } };
      const file = await saveText(this.s, pageId, { name: `evaluate.${raw ? 'txt' : 'json'}`, contentType: raw ? 'text/plain; charset=utf-8' : 'application/json', source: 'evaluate', bytes: await held.bytes(), parts: held.parts() });
      return { resultLength, reply: { file, resultLength, ...(place.note ? { note: place.note } : {}) } };
    } finally { void held.drop(); }
  }

  private async scriptWithin<T>(page: Page, running: Promise<T>, { asked, left }: ScriptTime): Promise<T> {
    return await bounded(running, left, () => {
      void this.s.externalEngines.answers(page);
      return new Error(`The page script did not finish within ${asked} ms; it may still be running in the page.`);
    });
  }

  async snapshot(pageRef: PageRef | undefined, options: SnapshotOptions = {}): Promise<SnapshotReply> {
    checkLimits(options);
    const target = await this.s.ops.enter(pageRef, 'read'), pageId = target.id;
    this.s.agentPage = pageId;
    if (options.rest) return { ...this.restOfSnapshot(pageId, options.rest, options), ...this.s.echo(target) };
    const page = this.s.page(pageId);
    return looking(this.s, pageId, async look => {
      const { saved, refs, parts, storedText, frames, note: unasked } = await this.capture(pageId, page, undefined, !options.since);
      const session = this.s.keyOf(currentActor()) ?? 'unidentified';
      const diff = this.s.perceptionCache.diffSnapshot(session, pageId, saved, this.s.lastCapture.get(pageId)!, options.since);
      if (diff.mode === 'full' && diff.fresh) markFresh(parts, diff.fresh);
      this.s.perceptionCache.keepParts(session, pageId, saved, parts);
      // A difference is what changed, wherever it is; the limits are for the whole list.
      const view = diff.mode === 'full' ? limited(saved, parts, options) : undefined;
      look.shownLines = view?.leftOut ? view.leftOut.listed : diff.linesShown;
      this.s.fresh.delete(pageId);
      const event = this.s.audit.record({ pageId, action: 'snapshot', target: { snapshotId: saved.id, refCount: refs.size }, basisSnapshotId: saved.id, basisSnapshotHash: saved.hash, before: { url: saved.url, title: saved.title }, after: { url: saved.url, title: saved.title }, status: 'success', detail: { textLength: saved.text.length, lines: diff.fullLines, contentHash: contentHash(storedText), ...(view?.leftOut ? { listed: view.leftOut.listed, shownLength: view.text.length } : {}), ...(options.since ? { since: options.since, unchanged: diff.mode === 'unchanged', savedChars: diff.savedChars } : {}) } });
      if (saved.url && !saved.url.startsWith('about:blank') && this.s.lastShotUrl.get(pageId) !== saved.url) void this.s.capturePage(page, event);
      const echo = this.s.echo(target);
      const note = [echo.note, ...options.search ? [] : [phoneNote(page), snapshotNote(refs, page.frames().length - 1)], unasked].filter(Boolean).join(' ');
      return buildIncrementalSnapshotReply({ ...saved, ...view }, diff, { since: options.since, echo, note, unasked, framesCount: page.frames().length - 1, frames, idle: this.s.idleNotice(pageId) }) as SnapshotReply;
    });
  }

  /** The next part of a snapshot that was given out in part. It is read from what was kept, so nothing has moved in between. */
  private restOfSnapshot(pageId: number, handle: string, options: SnapshotOptions): SnapshotReply {
    const asked = restOf(handle);
    if (!asked) throw usage(`rest is the handle a snapshot gives when it leaves something out, not ${JSON.stringify(handle)}.`, { rest: '6f1c...@40' });
    const kept = this.s.perceptionCache.partsOf(this.s.keyOf(currentActor()) ?? 'unidentified', pageId, asked.id), now = this.s.pages.get(pageId)?.url() ?? '';
    if (!kept || withoutHash(kept.saved.url) !== withoutHash(now)) throw new WaymarkError('SNAPSHOT_STALE', kept ? `Page ${pageId} has moved on since that snapshot; take a new one.` : `That snapshot of page ${pageId} is not kept any more; take a new one.`, { page: pageId, expected: asked.id });
    const { id, url, title, hash } = kept.saved, view = limited(kept.saved, kept.parts, { ...options, scope: asked.scope, from: asked.from });
    this.s.audit.record({ pageId, action: 'snapshot', target: { snapshotId: id }, basisSnapshotId: id, basisSnapshotHash: hash, after: { url, title }, status: 'success', detail: { rest: asked.from, shownLength: view.text.length } });
    return { ...kept.saved, ...view, pageId, page: pageId };
  }

  async grepSource(pageRef: PageRef | undefined, over: 'ax' | 'content') {
    if (over === 'ax') return await this.snapshot(pageRef, { search: true });
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    return looking(this.s, target.id, async () => {
      const [state, { text, unasked }] = await Promise.all([this.pageState(page), this.visibleText(target.id, page)]), partly = await partlyNote(this.s, target.id, page), echo = this.s.echo(target), note = [echo.note, unasked, partly].filter(Boolean).join(' ');
      return { ...echo, ...(note ? { note } : {}), ...state, text };
    });
  }

  async diff(pageRef: PageRef | undefined) {
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    return looking(this.s, target.id, async () => {
      const previous = this.s.lastCapture.get(target.id);
      const { saved, note: unasked } = await this.capture(target.id, page);
      const delta = previous ? compareSnapshotLines(previous, this.s.lastCapture.get(target.id)!) : undefined;
      const place = { url: saved.url, title: saved.title };
      const detail = delta ? { added: delta.added.length, removed: delta.removed.length, changed: delta.changed.length } : { baseline: false };
      this.s.audit.record({ action: 'diff', pageId: target.id, status: 'success', after: place, detail });
      const echo = this.s.echo(target), note = [echo.note, delta ? '' : 'No previous snapshot for this tab.', unasked].filter(Boolean).join(' ');
      return { ...echo, ...place, snapshotId: saved.id, baseline: !!delta, ...(delta ?? { snapshot: saved.text }), ...(note ? { note } : {}) };
    });
  }

  async pdf(pageRef: PageRef | undefined, options: PdfOptions) {
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    return looking(this.s, target.id, async () => {
      // The window prints its own tabs. One of another browser is printed by that browser (#90).
      const print = this.s.externalEngines.has(page) ? undefined : this.s.driver?.printPdf, targetId = print ? await this.s.targetIdOf(page) : undefined;
      const file = await savePagePdf(page, this.s.downloads.directory, options, print && targetId ? () => print(targetId, options) : undefined);
      const after = await this.pageState(page);
      this.s.audit.record({ action: 'pdf', pageId: target.id, status: 'success', after, detail: { bytes: file.bytes } });
      return { ...this.s.echo(target), ...after, ...file };
    });
  }

  /** `fresh`: the caller gets to see all of it, and goes by it from now on. */
  async capture(pageId: number, page: Page, unchangedFrom?: Map<string, RefInfo>, fresh = false): Promise<{ saved: SnapshotResult; refs: Map<string, RefInfo>; parts: SnapshotParts; storedText: string; frames: FrameInfo[]; note?: string }> {
    if (!this.s.refNumbers.has(pageId)) this.s.refNumbers.raise(pageId, await bounded(keptNumber(page), 1000).catch(() => 0));
    const visible = await childFrames(page, this.s.challengeOpen(pageId));
    await noteClickListeners(page, visible.list.map(({ at }) => at));
    const data = await domRead(this.s.refNumbers.hand(pageId, after => captureInRefWorld(page, after, undefined, this.s.timeout() + 500, fresh)), this.s.timeout());
    await this.s.signIns.annotate(pageId, page, data);
    await this.s.signIns.hideItems(page, data.items);
    const inFrames: Array<Captured & { frame: Frame; info: FrameInfo & { dialog?: boolean } }> = [], frameOf = new Map<string, Frame>();
    // A page without controls of its own may keep them where nothing is laid out yet, so all its frames count.
    const { list, silent, left } = data.items.length ? visible : await childFrames(page, true);
    for (const { frame, at, clip, dialog } of list) {
      const got = await bounded(this.s.refNumbers.hand(pageId, after => captureInRefWorld(at, after, clip, 3500, fresh)), 3000).catch(() => undefined);
      if (!got) { if (!at.isDetached()) silent.push(frame); continue; }
      for (const item of got.items) frameOf.set(item.ref, at);
      inFrames.push({ ...got, frame: at, info: { frame, url: redactUrl(at.url()), name: at.name(), refs: got.items.length, dialog } });
    }
    void keepNumber(page, Math.max(data.seq, ...inFrames.map(got => got.seq)));
    const id = randomUUID(), url = page.url(), title = data.title;
    const refs = new Map<string, RefInfo>(), storedLines = new Map<string, string>();
    const groups = [{ data, base: url }, ...inFrames.map(got => ({ data: got, base: got.frame.url(), frame: got.info }))].map(({ data: from, base, frame }: { data: Captured; base: string; frame?: FrameInfo & { dialog?: boolean } }) => ({
      data: from, frame, describe: (item: CapturedItem) => {
        const name = item.link ? `(link: ${linkLabel(item.link, base)})` : item.name;
        const start = `[ref=${item.ref}] ${item.role} ${JSON.stringify(name)}`, line = start + item.state, seen = unchangedFrom?.get(item.ref);
        refs.set(item.ref, { ref: item.ref, role: item.role, name, ...(item.inferred || item.link ? { nameInferred: true } : {}), ...(frame ? { frame: frame.frame } : {}), snapshotId: seen && seen.line === line ? seen.snapshotId : id, line });
        storedLines.set(item.ref, start + item.stored);
        return { line, stored: start + item.stored };
      }
    }));
    const parts = partsOf({ title, url, id }, groups), note = framesNote(silent, left);
    if (this.s.pages.get(pageId) !== page || page.isClosed()) throw this.s.ops.missingPage(pageId);
    this.s.titles.set(pageId, title);
    const previous = this.s.refs.get(pageId), framesBefore = this.s.refFrames.get(pageId), before = this.s.lastCapture.get(pageId), same = before?.document === data.document && withoutHash(this.s.captureUrls.get(pageId) ?? '') === withoutHash(url);
    // The refs of a frame that said nothing go on: nobody knows that their elements are gone.
    const known = new Map(refs);
    for (const [ref, info] of previous ?? []) if (info.frame !== undefined && silent.includes(info.frame) && framesBefore?.get(ref)?.isDetached() === false) { known.set(ref, info); frameOf.set(ref, framesBefore.get(ref)!); }
    this.s.refFrames.set(pageId, frameOf);
    this.s.refs.set(pageId, known);
    this.s.opened.seen(pageId, refs, !before || !previous ? 'nothing' : same ? 'same-page' : 'other-page', previous);
    this.noteRefs(pageId, url, refs.keys());
    const persisted = this.s.audit.saveSnapshot({ id, pageId, url, title, text: storedText(parts), refs: Object.fromEntries([...refs].map(([ref, info]) => [ref, { ...info, line: storedLines.get(ref) }])) });
    this.s.snapshotHashes.set(id, persisted.hash);
    const live = new Set([...known.values()].map(info => info.snapshotId));
    if (!live.has(id)) this.s.snapshotHashes.delete(id);
    for (const info of previous?.values() ?? []) if (!live.has(info.snapshotId)) this.s.snapshotHashes.delete(info.snapshotId);
    const text = fullText(parts);
    this.s.lastCapture.set(pageId, { text, document: data.document, silent });
    this.guards?.observation.recordSnapshot(this.s.keyOf(currentActor()), pageId, { snapshotId: id, documentId: data.document, url, hash: persisted.hash, refs });
    return { saved: { ...persisted, text, refs: Object.fromEntries(refs) }, refs, parts, storedText: persisted.text, frames: inFrames.map(({ info: { dialog: _dialog, ...info } }) => info), ...(note ? { note } : {}) };
  }

  async changes(pageId: number, page: Page, previous: Map<string, RefInfo> | undefined, baseline: SnapshotLines | undefined, beforeUrl: string) {
    const navigated = page.url() !== beforeUrl;
    const { saved, refs, parts, note: unasked } = await this.capture(pageId, page, navigated ? undefined : previous), room = currentActor()?.replyBudget;
    const said = (note = '') => { const all = [note, unasked].filter(Boolean).join(' '); return all ? { note: all } : {}; };
    const full = () => {
      for (const info of refs.values()) info.snapshotId = saved.id;
      this.s.perceptionCache.keepParts(this.s.keyOf(currentActor()) ?? 'unidentified', pageId, saved, parts);
      const { text, leftOut } = limited(saved, parts, { budget: room === undefined ? undefined : Math.max(1000, room - AROUND_CHANGES) });
      return { snapshot: text, ...(leftOut ? { leftOut } : {}) };
    };
    const actual = this.s.lastCapture.get(pageId)!;
    if (!baseline || !previous || navigated || baseline.document !== actual.document) {
      this.s.fresh.delete(pageId);
      return { navigated: navigated || !!baseline && baseline.document !== actual.document, ...said(), ...full() };
    }
    const appeared = [...refs.values()].filter(r => !previous.has(r.ref));
    this.s.fresh.set(pageId, appeared.slice(0, 20).map(r => r.ref));
    const delta = compareSnapshotLines(baseline, actual);
    if (delta.added.length > 80) return { snapshotId: saved.id, ...said(`${delta.added.length} lines appeared; full snapshot follows`), ...full() };
    return { snapshotId: saved.id, ...said(), added: delta.added, changed: delta.changed, removed: delta.removed.flatMap(line => /^\[ref=(e\d+)\]/.exec(line)?.[1] ?? []), removedLines: delta.removed };
  }

  private async wentThrough(pageId: number, page: Page, whole: true | string, stops: WholeStops): Promise<{ text?: WholeText; note?: string; report: { whole: boolean; stopped?: WalkEnd; scrolls: number } }> {
    let ran = false;
    const text = await this.walking(pageId, page, stops, limits => { ran = true; return wholeText(this.s, pageId, page, { in: whole, ...limits }); });
    if (text) return { text, note: text.note, report: { whole: text.whole, stopped: text.stopped, scrolls: text.scrolls } };
    // Nothing scrolls there, so what is in view is all there is.
    return ran ? { report: { whole: true, stopped: 'end', scrolls: 0 } } : { note: 'The safety mode is dry-run, so the page was not scrolled: this is what is in view.', report: { whole: false, scrolls: 0 } };
  }

  /** The page's own text. From when it came a page has browser.firstTextMs to show some (#379); one that has been there longer is what it is. */
  private async ownText(page: Page, script: string): Promise<string> {
    const came = this.s.loadedAt.get(page), until = came === undefined || /^about:/.test(page.url()) ? 0 : came + (this.s.config.browser.firstTextMs ?? FIRST_TEXT_MS);
    for (;;) {
      const own = await domRead(page.evaluate(script), this.s.timeout()) as string;
      const signs = own.trim().length;
      if (signs >= NO_TEXT || Date.now() >= until) return own;
      const [loading, scripted] = await bounded(page.evaluate<[boolean, boolean]>('[document.readyState !== "complete", document.scripts.length > 0]'), 1000).catch(() => [false, false]);
      // The name of an app stands there before its scripts have drawn the rest. A page without any that says only "OK" says that.
      if (!loading && (signs && !scripted || (await frameTexts((await childFrames(page, false)).list, script)).some(frame => frame.text.trim()))) return own;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  }

  /** The text a person can reach; with `whole`, that of one document as it was gathered while it scrolled. */
  private async visibleText(pageId: number, page: Page, whole?: WholeText, script = PAGE_TEXT_SCRIPT, bare = false): Promise<{ text: string; frames: FrameText[]; note?: string; unasked?: string }> {
    const own = whole && !whole.frame ? whole.text : await this.ownText(page, script), empty = !own.trim();
    if (bare && !empty) return { text: own, frames: [] };
    // What a frame says that nobody sees is not the page, also where the page itself says nothing. A challenge may be drawn there.
    const { list, silent, left } = await childFrames(page, empty && this.s.challengeOpen(pageId)), asked = await frameTexts(list, script);
    const texts = asked.map(frame => whole?.frame === frame.frame ? { ...frame, text: whole.text } : frame), quiet = asked.filter(frame => frame.silent).map(({ frame }) => frame);
    const frames = texts.filter(frame => frame.text.trim() || empty && !quiet.includes(frame.frame)).map(({ silent: _silent, ...frame }) => frame), unasked = framesNote([...silent, ...quiet], left);
    return { text: joinTexts(own, frames), frames, unasked, note: [empty && !unasked || frames.length ? readNote(frames, own) : '', unasked].filter(Boolean).join(' ') };
  }

  /**
   * Goes through what scrolls on a page, as careful with the site as an action there would be. undefined: the safety mode
   * is dry-run, in which nothing on a page is moved.
   */
  async walking<T>(pageId: number, page: Page, request: WholeStops, work: (limits: WalkLimits) => Promise<T>): Promise<T | undefined> {
    const { scrolls, timeoutMs } = request;
    if (scrolls !== undefined && !(Number.isInteger(scrolls) && scrolls >= 1)) throw usage('scrolls is how often a page may be scrolled, a whole number from 1 on.', { whole: true, scrolls: 20 });
    if (timeoutMs !== undefined && !(Number.isFinite(timeoutMs) && timeoutMs > 0)) throw usage('timeoutMs is how long to go on, in milliseconds.', { whole: true, timeoutMs: 300_000 });
    if (this.guards && currentActor()?.transport !== 'internal') {
      await this.guards.safetyGate.enforceBeforeAction(page, pageId, { page: pageId, kind: 'scroll' }, { signal: callSignal() });
      if (this.guards.safetyGate.mode() === 'dry-run') return undefined;
    }
    const plan = await planInput(this.s, page, pageId);
    return await inputPlans.run(plan, () => work({ ...(scrolls ? { scrolls } : {}), endsAt: Date.now() + wholeMs(request) }));
  }

  async read(pageRef: PageRef | undefined, limit?: number, format: 'text' | 'markdown' | 'html' = 'text', options: ReadOptions = {}): Promise<{ pageId: number; page: number; pageFrom?: PageFrom; note?: string; url: string; title: string; text: string; hash: string; unchanged: boolean; format?: 'text' | 'markdown'; sourceLength: number; totalLength: number; truncated: boolean; offset?: number; nextOffset?: number; matches?: number; idle?: IdleNotice; frames?: Array<{ frame: number; url: string; name: string; textLength: number }>; challenge?: ChallengeSummary; file?: SavedText; whole?: boolean; stopped?: WalkEnd; scrolls?: number }> {
    const { whole } = options, offset = Math.max(0, Math.floor(options.offset ?? 0)), match = options.grep ? grepMatcher(options.grep) : undefined, marked = format === 'markdown' && !whole;
    if (whole && format === 'html') throw usage('whole gathers text; the HTML of a page is only what is in it now.', { whole: true });
    const target = await this.s.ops.enter(pageRef, whole ? 'write' : 'read'), pageId = target.id, page = this.s.page(pageId);
    return looking(this.s, pageId, async look => {
      const gone = whole ? await this.wentThrough(pageId, page, whole, options) : undefined;
      const [{ text, frames, note: aboutFrames }, title] = await Promise.all([
        format === 'html' ? domRead(page.evaluate<string>('document.documentElement?.outerHTML ?? ""'), this.s.timeout()).then(text => ({ text, frames: undefined, note: undefined })) : this.visibleText(pageId, page, gone?.text, marked ? markdownScript(Boolean(options.bare)) : undefined, options.bare),
        safePageTitle(page, this.s.titles.get(pageId) ?? '')
      ]);
      // Asked once the text is there, which may have been waited for: before that nothing scrolls and nothing is left out.
      const partly = whole || format === 'html' ? undefined : await partlyNote(this.s, pageId, page);
      this.s.titles.set(pageId, title);
      let source = await this.s.signIns.hide(page, text), matches: number | undefined;
      if (match) ({ text: source, matches } = matchingLines(source, match));
      const file = options.save ? await saveText(this.s, pageId, { name: `page.${format === 'html' ? 'html' : marked ? 'md' : 'txt'}`, contentType: `text/${format === 'html' || marked ? format : 'plain'}; charset=utf-8`, source: 'read', bytes: Buffer.byteLength(source), parts: [source] }) : undefined;
      const end = offset + (limit ?? (file ? SAVED_PREVIEW : whole ? Infinity : this.s.config.browser.readLimit)), clipped = source.slice(offset, end), truncated = end < source.length;
      const checked = this.s.perceptionCache.checkRead(this.s.keyOf(currentActor()) ?? 'unidentified', pageId, `${page.url()}|${format}|${offset}|${limit ?? ''}|${options.grep ?? ''}${whole ? `|whole ${whole}` : ''}`, clipped, options.ifNoneMatch);
      const readEvent = this.s.audit.record({ pageId, action: 'read', before: { url: page.url(), title }, after: { url: page.url(), title }, status: 'success', detail: { format: format === 'markdown' && whole ? 'text' : format, textLength: clipped.length, sourceLength: text.length, totalLength: source.length, truncated, hash: checked.hash, unchanged: checked.unchanged, ...(checked.savedChars ? { savedChars: checked.savedChars } : {}), ...(offset ? { offset } : {}), ...(match ? { grep: true, matches } : {}), ...(file ? { savedTo: file.id } : {}), ...gone?.report } });
      if (page.url() && !page.url().startsWith('about:blank') && this.s.lastShotUrl.get(pageId) !== page.url()) void this.s.capturePage(page, readEvent);
      look.shownLines = checked.unchanged ? 1 : Math.ceil(clipped.length / 120);
      const echo = this.s.echo(target), markdown = format === 'markdown' ? { format: marked ? 'markdown' as const : 'text' as const } : {};
      const literal = matches === 0 ? literalPatternNote(options.grep!) : undefined;
      const note = [echo.note, literal, format === 'markdown' && whole ? 'whole gathers plain text, without Markdown.' : undefined, aboutFrames, gone?.note, partly].filter(Boolean).join(' ');
      const frameList = frames?.length ? { frames: frames.map(({ text: inner, ...frame }) => ({ ...frame, textLength: inner.length })) } : {};
      return { pageId, ...echo, ...markdown, ...(note ? { note } : {}), url: page.url(), title, text: checked.text, hash: checked.hash, unchanged: checked.unchanged, sourceLength: text.length, totalLength: source.length, truncated, ...(offset ? { offset } : {}), ...(truncated ? { nextOffset: end } : {}), ...(match ? { matches } : {}), ...(file ? { file } : {}), ...gone?.report, ...frameList, ...this.s.idleNotice(pageId) };
    });
  }
}
