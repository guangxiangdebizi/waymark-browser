import { randomUUID } from 'node:crypto';
import type { Frame, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { redactUrl } from '../../audit/AuditLog.js';
import type { ChallengeSummary, RefInfo, SnapshotResult } from '../../core/options.js';
import { usage, WaymarkError } from '../../errors.js';
import { annotateLogin } from '../login/ProtectedClick.js';
import { imageSize } from '../media/imageSize.js';
import { savePagePdf, type PdfOptions } from '../media/Pdf.js';
import { captureToolScreenshot } from '../media/screenshots.js';
import { assertPageScriptsAllowed } from '../pageScripts.js';
import type { PageFrom, PageRef } from '../PageRef.js';
import { bounded, contentHash, domRead, grepMatcher, linkLabel, message, readNote, refNumber, snapshotNote, withoutHash } from '../runtimeHelpers.js';
import { captureScript, type Captured } from './captureScript.js';
import { shapeEvaluateResult } from './evaluateResult.js';
import { buildIncrementalSnapshotReply, compareSnapshotLines, type SnapshotLines } from './snapshotDiff.js';
import { safePageTitle } from '../session/ReadinessWaiter.js';
import type { ActOn, FrameInfo, RuntimeState } from '../session/RuntimeState.js';
import type { IdleNotice } from '../IdleController.js';

export class RuntimePerception {
  constructor(private readonly s: RuntimeState) {}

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
    return (frame ?? this.s.page(pageId)).locator(`[data-agent-ref="${ref}"]`);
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
    if (options.maxWidth !== undefined && !(Number.isInteger(options.maxWidth) && options.maxWidth >= 100 && options.maxWidth <= 10000)) throw usage('maxWidth must be a whole number of pixels between 100 and 10000', { maxWidth: 1200 });
    const target = await this.s.ops.enter(pageRef, 'read'), pageId = target.id, page = this.s.page(pageId);
    await this.s.claim(pageId);
    try {
      const type = options.format === 'jpeg' ? 'jpeg' : 'png';
      const offscreen = this.s.fittedPages.has(page) && !this.s.externalEngines.has(page);
      const { bytes, scaled } = await captureToolScreenshot(page, { fullPage: Boolean(options.fullPage), type, maxWidth: options.maxWidth, offscreen }, this.s.captureOpts(page));
      if (!bytes) throw new Error('The browser returned no screenshot. Try snapshot or read for this tab.');
      const size = imageSize(bytes), state = await this.pageState(page);
      if (state.url && !state.url.startsWith('about:blank')) this.s.lastShotUrl.set(pageId, state.url);
      const event = this.s.audit.record({ pageId, action: 'screenshot', before: state, after: state, status: 'success', detail: { bytes: bytes.length, fullPage: Boolean(options.fullPage), format: type, ...(size ? { width: size.width, height: size.height } : {}), ...(options.maxWidth ? { maxWidth: options.maxWidth, scaled } : {}) } });
      const file = this.s.audit.saveScreenshot(event.id, bytes, type === 'jpeg' ? 'jpg' : 'png');
      if (file) { this.s.audit.attachScreenshot(event, file); if (event.actor?.taskId) this.s.tasks?.addThumbnail(event.actor.taskId, file); }
      return { pageId, ...this.s.echo(target), ...state, traceId: event.id, file, path: file ? this.s.audit.screenshotPath(file) : undefined, bytes: bytes.length, format: type, ...(size ?? {}), ...(scaled === false ? { note: 'This browser could not capture at a smaller scale; the image is full size.' } : {}), ...(options.inline ? { base64: bytes.toString('base64') } : {}) };
    } finally { this.s.release(pageId); }
  }

  async evaluate(pageRef: PageRef | undefined, expression: string, options: { timeoutMs?: number; maxChars?: number } = {}): Promise<unknown> {
    assertPageScriptsAllowed(this.s.config);
    if (!expression.trim()) throw usage('evaluate needs an expression, e.g. document.title or (() => [...document.links].length)()', { expression: 'document.title' });
    const timeout = Math.max(100, Math.min(30000, Math.floor(options.timeoutMs ?? 10000)));
    const target = await this.s.ops.enter(pageRef, 'write'), pageId = target.id, page = this.s.page(pageId);
    await this.s.claim(pageId);
    const start = Date.now(), script = { scriptLength: expression.length, scriptHash: contentHash(expression) };
    let shownLines: number | undefined;
    try {
      let timer: NodeJS.Timeout | undefined;
      const value = await Promise.race([page.evaluate(expression), new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error(`The page script did not finish within ${timeout} ms; it may still be running in the page.`)), timeout); })]).finally(() => clearTimeout(timer));
      const { resultLength, truncated, reply } = shapeEvaluateResult(value, options.maxChars ?? this.s.config.browser.readLimit);
      const state = await this.pageState(page);
      this.s.audit.record({ pageId, action: 'evaluate', before: state, after: state, durationMs: Date.now() - start, status: 'success', detail: { ...script, resultLength, truncated } });
      shownLines = truncated ? 1 : Math.ceil(resultLength / 120);
      return { pageId, ...this.s.echo(target), ...state, ...reply, ...this.s.idleNotice(pageId) };
    } catch (error) {
      this.s.audit.record({ pageId, action: 'evaluate', durationMs: Date.now() - start, status: 'failure', error: message(error), detail: script });
      throw error;
    } finally { this.s.release(pageId, shownLines); }
  }

  async snapshot(pageRef: PageRef | undefined, options: { mode?: 'full' | 'interactive'; depth?: number; since?: string } = {}): Promise<SnapshotResult & { page: number; pageFrom?: PageFrom; note?: string; challenge?: ChallengeSummary; unchanged?: boolean; basisSnapshotId?: string; added?: string[]; changed?: string[]; removed?: string[]; removedLines?: string[] }> {
    const target = await this.s.ops.enter(pageRef, 'read'), pageId = target.id;
    this.s.agentPage = pageId;
    const page = this.s.page(pageId);
    await this.s.claim(pageId);
    let shownLines: number | undefined;
    try {
      const challenge = await this.s.recheckHook(pageId);
      const { saved, refs, storedText, frames } = await this.capture(pageId, page);
      const diff = this.s.perceptionCache.diffSnapshot(this.s.keyOf(currentActor()) ?? 'unidentified', pageId, saved, this.s.lastCapture.get(pageId)!, options.since);
      shownLines = diff.linesShown;
      this.s.fresh.delete(pageId);
      const event = this.s.audit.record({ pageId, action: 'snapshot', target: { snapshotId: saved.id, refCount: refs.size }, basisSnapshotId: saved.id, basisSnapshotHash: saved.hash, before: { url: saved.url, title: saved.title }, after: { url: saved.url, title: saved.title }, status: 'success', detail: { textLength: saved.text.length, lines: saved.text.split('\n').length, contentHash: contentHash(storedText), ...(options.since ? { since: options.since, unchanged: diff.mode === 'unchanged', savedChars: diff.savedChars } : {}) } });
      if (saved.url && !saved.url.startsWith('about:blank') && this.s.lastShotUrl.get(pageId) !== saved.url) void this.s.capturePage(page, event);
      const ignored = [...(options.mode === 'full' ? ['mode "full"'] : []), ...(options.depth !== undefined ? ['depth'] : [])];
      const echo = this.s.echo(target);
      const note = [echo.note, ignored.length ? `${ignored.join(' and ')} ${ignored.length > 1 ? 'are' : 'is'} not supported: a snapshot always lists every visible interactive element and the h1-h3 headings. Use read for page text.` : undefined, snapshotNote(refs, page.frames().length - 1)].filter(Boolean).join(' ');
      return buildIncrementalSnapshotReply(saved, diff, { since: options.since, echo, note, framesCount: page.frames().length - 1, frames, idle: this.s.idleNotice(pageId), challenge }) as SnapshotResult & { page: number; pageFrom?: PageFrom; note?: string; challenge?: ChallengeSummary; unchanged?: boolean; basisSnapshotId?: string; added?: string[]; changed?: string[]; removed?: string[]; removedLines?: string[] };
    } finally { this.s.release(pageId, shownLines); }
  }

  async grepSource(pageRef: PageRef | undefined, over: 'ax' | 'content') {
    if (over === 'ax') return await this.snapshot(pageRef);
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    await this.s.claim(target.id);
    try {
      const challenge = await this.s.recheckHook(target.id);
      return { ...this.s.echo(target), ...await this.pageState(page), text: (await this.visibleText(page)).text, challenge };
    } finally { this.s.release(target.id); }
  }

  async diff(pageRef: PageRef | undefined) {
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    await this.s.claim(target.id);
    try {
      const challenge = await this.s.recheckHook(target.id), previous = this.s.lastCapture.get(target.id);
      const { saved } = await this.capture(target.id, page);
      const delta = previous ? compareSnapshotLines(previous, this.s.lastCapture.get(target.id)!) : undefined;
      const place = { url: saved.url, title: saved.title };
      const detail = delta ? { added: delta.added.length, removed: delta.removed.length, changed: delta.changed.length } : { baseline: false };
      this.s.audit.record({ action: 'diff', pageId: target.id, status: 'success', after: place, detail });
      return { ...this.s.echo(target), ...place, snapshotId: saved.id, baseline: !!delta, challenge, ...(delta ?? { snapshot: saved.text, note: 'No previous snapshot for this tab.' }) };
    } finally { this.s.release(target.id); }
  }

  async pdf(pageRef: PageRef | undefined, options: PdfOptions) {
    const target = await this.s.ops.enter(pageRef, 'read'), page = this.s.page(target.id);
    await this.s.claim(target.id);
    try {
      const print = this.s.driver?.printPdf, targetId = print ? await this.s.targetIdOf(page) : undefined;
      const file = await savePagePdf(page, this.s.downloads.directory, options, print && targetId ? () => print(targetId, options) : undefined);
      const after = await this.pageState(page);
      this.s.audit.record({ action: 'pdf', pageId: target.id, status: 'success', after, detail: { bytes: file.bytes } });
      return { ...this.s.echo(target), ...after, ...file };
    } finally { this.s.release(target.id); }
  }

  async capture(pageId: number, page: Page, unchangedFrom?: Map<string, RefInfo>): Promise<{ saved: SnapshotResult; refs: Map<string, RefInfo>; storedText: string; frames: FrameInfo[] }> {
    const data = await domRead(page.evaluate(captureScript(this.s.frameSeq.get(pageId) ?? 0)), this.s.timeout()) as Captured;
    if (this.s.driver?.login) await annotateLogin(this.s, page, data);
    const inFrames: Array<Captured & { frame: Frame; info: FrameInfo }> = [], frameOf = new Map<string, Frame>();
    if (!data.items.length || this.s.challengeOpen(pageId)) {
      let seq = Math.max(this.s.frameSeq.get(pageId) ?? 0, ...data.items.map(item => refNumber(item.ref)));
      const frames = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()).slice(0, 10);
      for (const [index, frame] of frames.entries()) {
        const got = await bounded(frame.evaluate(captureScript(seq)) as Promise<Captured>, 3000).catch(() => undefined);
        if (!got) continue;
        seq = Math.max(seq, ...got.items.map(item => refNumber(item.ref)));
        for (const item of got.items) frameOf.set(item.ref, frame);
        inFrames.push({ ...got, frame, info: { frame: index + 1, url: redactUrl(frame.url()), name: frame.name(), refs: got.items.length } });
      }
      this.s.frameSeq.set(pageId, seq);
    }
    this.s.refFrames.set(pageId, frameOf);
    const id = randomUUID(), url = page.url(), title = await safePageTitle(page, this.s.titles.get(pageId) ?? '');
    this.s.titles.set(pageId, title);
    const refs = new Map<string, RefInfo>(), storedLines = new Map<string, string>();
    const header = [`Page: ${title}`, `URL: ${url}`, `Snapshot: ${id}`, '', ...data.headings, ''], lines = [...header], kept = [...header];
    const groups: Array<{ items: Captured['items']; frame?: FrameInfo; base: string; heading: string[] }> = [
      { items: data.items, base: url, heading: [] },
      ...inFrames.map(got => ({ items: got.items, frame: got.info, base: got.frame.url(), heading: ['', `Frame ${got.info.frame}: ${got.info.url}${got.info.name ? ` (name ${JSON.stringify(got.info.name)})` : ''}`, ...got.headings] }))
    ];
    for (const group of groups) {
      lines.push(...group.heading); kept.push(...group.heading);
      for (const item of group.items) {
        const name = item.link ? `(link: ${linkLabel(item.link, group.base)})` : item.name;
        const start = `[ref=${item.ref}] ${item.role} ${JSON.stringify(name)}`, line = start + item.state;
        const seen = unchangedFrom?.get(item.ref);
        refs.set(item.ref, { ref: item.ref, role: item.role, name, ...(item.inferred || item.link ? { nameInferred: true } : {}), ...(group.frame ? { frame: group.frame.frame } : {}), snapshotId: seen && seen.line === line ? seen.snapshotId : id, line });
        storedLines.set(item.ref, start + item.stored); lines.push(line); kept.push(start + item.stored);
      }
    }
    if (this.s.pages.get(pageId) !== page || page.isClosed()) throw this.s.ops.missingPage(pageId);
    const previous = this.s.refs.get(pageId);
    this.s.refs.set(pageId, refs);
    this.noteRefs(pageId, url, refs.keys());
    const persisted = this.s.audit.saveSnapshot({ id, pageId, url, title, text: kept.join('\n'), refs: Object.fromEntries([...refs].map(([ref, info]) => [ref, { ...info, line: storedLines.get(ref) }])) });
    this.s.snapshotHashes.set(id, persisted.hash);
    const live = new Set([...refs.values()].map(info => info.snapshotId));
    if (!live.has(id)) this.s.snapshotHashes.delete(id);
    for (const info of previous?.values() ?? []) if (!live.has(info.snapshotId)) this.s.snapshotHashes.delete(info.snapshotId);
    const text = lines.join('\n');
    this.s.lastCapture.set(pageId, { text, document: data.document });
    return { saved: { ...persisted, text, refs: Object.fromEntries(refs) }, refs, storedText: persisted.text, frames: inFrames.map(got => got.info) };
  }

  async changes(pageId: number, page: Page, previous: Map<string, RefInfo> | undefined, baseline: SnapshotLines | undefined, beforeUrl: string) {
    const navigated = page.url() !== beforeUrl;
    const { saved, refs } = await this.capture(pageId, page, navigated ? undefined : previous);
    const full = () => { for (const info of refs.values()) info.snapshotId = saved.id; return saved.text; };
    const actual = this.s.lastCapture.get(pageId)!;
    if (!baseline || !previous || navigated || baseline.document !== actual.document) {
      this.s.fresh.delete(pageId);
      return { navigated: navigated || !!baseline && baseline.document !== actual.document, snapshot: full() };
    }
    const appeared = [...refs.values()].filter(r => !previous.has(r.ref));
    this.s.fresh.set(pageId, appeared.slice(0, 20).map(r => r.ref));
    const delta = compareSnapshotLines(baseline, actual);
    if (delta.added.length > 80) return { snapshotId: saved.id, note: `${delta.added.length} lines appeared; full snapshot follows`, snapshot: full() };
    return { snapshotId: saved.id, added: delta.added, changed: delta.changed, removed: delta.removed.flatMap(line => /^\[ref=(e\d+)\]/.exec(line)?.[1] ?? []), removedLines: delta.removed };
  }

  private async frameTexts(page: Page): Promise<Array<{ frame: number; url: string; name: string; text: string }>> {
    const frames = page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()).slice(0, 10);
    return await Promise.all(frames.map(async (frame, index) => ({
      frame: index + 1, url: redactUrl(frame.url()), name: frame.name(),
      text: await bounded(frame.evaluate('document.body?.innerText ?? ""') as Promise<string>, 2000).catch(() => '')
    })));
  }

  private async visibleText(page: Page) {
    let text = await domRead(page.evaluate('document.body?.innerText ?? ""'), this.s.timeout()) as string;
    const frames = !text.trim() ? await this.frameTexts(page) : undefined;
    if (frames?.some(frame => frame.text.trim())) text = frames.filter(frame => frame.text.trim()).map(frame => `[frame ${frame.frame}: ${frame.url}]\n${frame.text}`).join('\n\n');
    return { text, frames };
  }

  async read(pageRef: PageRef | undefined, limit?: number, format: 'text' | 'markdown' | 'html' = 'text', options: { offset?: number; grep?: string; ifNoneMatch?: string } = {}): Promise<{ pageId: number; page: number; pageFrom?: PageFrom; note?: string; url: string; title: string; text: string; hash: string; unchanged: boolean; format?: 'text'; sourceLength: number; totalLength: number; truncated: boolean; offset?: number; nextOffset?: number; matches?: number; idle?: IdleNotice; frames?: Array<{ frame: number; url: string; name: string; textLength: number }>; challenge?: ChallengeSummary }> {
    const offset = Math.max(0, Math.floor(options.offset ?? 0)), match = options.grep ? grepMatcher(options.grep) : undefined;
    const target = await this.s.ops.enter(pageRef, 'read'), pageId = target.id, page = this.s.page(pageId);
    await this.s.claim(pageId);
    let shownLines: number | undefined;
    try {
      const challenge = await this.s.recheckHook(pageId);
      const { text, frames } = format === 'html' ? { text: await domRead(page.evaluate('document.documentElement?.outerHTML ?? ""'), this.s.timeout()) as string, frames: undefined } : await this.visibleText(page);
      const title = await safePageTitle(page, this.s.titles.get(pageId) ?? '');
      this.s.titles.set(pageId, title);
      let source = text, matches: number | undefined;
      if (match) {
        const lines = text.split(/\r?\n/).map((line, index) => ({ line, number: index + 1 })).filter(({ line }) => line.trim() && match(line));
        matches = lines.length;
        source = lines.map(({ line, number }) => `${number}: ${line.length > 500 ? line.slice(0, 500) + '…' : line}`).join('\n');
      }
      const end = offset + (limit ?? this.s.config.browser.readLimit), clipped = source.slice(offset, end), truncated = end < source.length;
      const checked = this.s.perceptionCache.checkRead(this.s.keyOf(currentActor()) ?? 'unidentified', pageId, `${page.url()}|${format}|${offset}|${limit ?? ''}|${options.grep ?? ''}`, clipped, options.ifNoneMatch);
      const readEvent = this.s.audit.record({ pageId, action: 'read', before: { url: page.url(), title }, after: { url: page.url(), title }, status: 'success', detail: { format: format === 'markdown' ? 'text' : format, ...(format === 'markdown' ? { requested: 'markdown' } : {}), textLength: clipped.length, sourceLength: text.length, totalLength: source.length, truncated, hash: checked.hash, unchanged: checked.unchanged, ...(checked.savedChars ? { savedChars: checked.savedChars } : {}), ...(offset ? { offset } : {}), ...(match ? { grep: true, matches } : {}) } });
      if (page.url() && !page.url().startsWith('about:blank') && this.s.lastShotUrl.get(pageId) !== page.url()) void this.s.capturePage(page, readEvent);
      shownLines = checked.unchanged ? 1 : Math.ceil(clipped.length / 120);
      const echo = this.s.echo(target), markdown = format === 'markdown' ? { format: 'text' as const } : {};
      const note = [echo.note, format === 'markdown' ? 'markdown is not implemented yet; this is the plain visible text.' : undefined, frames ? readNote(frames) : undefined].filter(Boolean).join(' ');
      const frameList = frames?.length ? { frames: frames.map(({ text: inner, ...frame }) => ({ ...frame, textLength: inner.length })) } : {};
      return { pageId, ...echo, ...markdown, ...(note ? { note } : {}), url: page.url(), title, text: checked.text, hash: checked.hash, unchanged: checked.unchanged, sourceLength: text.length, totalLength: source.length, truncated, ...(offset ? { offset } : {}), ...(truncated ? { nextOffset: end } : {}), ...(match ? { matches } : {}), ...frameList, ...this.s.idleNotice(pageId), ...(challenge ? { challenge } : {}) };
    } finally { this.s.release(pageId, shownLines); }
  }
}
