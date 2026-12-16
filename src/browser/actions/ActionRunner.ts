import type { Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { looksLikeCommit } from '../../capabilities/providers/Pacing.js';
import { callSignal } from '../../core/callSignal.js';
import { protectedClick } from '../login/ProtectedClick.js';
import { usage } from '../../errors.js';
import { primaryModifier } from '../../platform.js';
import { dispatchTargetedAct, hasTargetQuery } from '../actTargeting.js';
import { mergeTargetQuery } from '../perception/isolatedTarget.js';
import { evaluateExpect } from '../Expect.js';
import { dragTo, release } from '../HumanDrag.js';
import { usesClipboard } from '../InputMutex.js';
import { comboboxSelect } from './comboboxSelect.js';
import { inspectEditableBeforeClick, prepareEditableSession, type CaretMode } from './editableTarget.js';
import { executePressAction } from './pressAction.js';
import { buildSafeTarget, checkRefs, message, required, settleAfterAct } from '../runtimeHelpers.js';
import { meters, newMeter, type ActInput, type ActOn, type InputMeter, type RuntimeState, type ViewportPoint } from '../session/RuntimeState.js';

export class ActionRunner {
  constructor(private readonly s: RuntimeState) {}

  async act(input: ActInput): Promise<unknown> {
    return await meters.run(newMeter(), () => this.actMetered(input));
  }

  private meter(): InputMeter | undefined {
    const meter = meters.getStore();
    return meter ? { ...meter } : undefined;
  }

  private async actMetered(raw: ActInput): Promise<unknown> {
    checkRefs(raw);
    const resolved = await this.s.ops.enter(raw.page, 'write');
    const input: ActOn = { ...raw, page: resolved.id };
    this.s.agentPage = input.page;
    const page = this.s.page(input.page);
    await this.s.claim(input.page);
    const epoch = this.s.disconnects;
    let shownLines: number | undefined;
    try {
      await this.s.recheckHook(input.page);
      this.s.writeGuard(input.page);
      this.s.assertAllowed(input.page);
      const before = await this.s.ops.pageState(page), previous = this.s.refs.get(input.page), baseline = this.s.lastCapture.get(input.page);
      const basis = this.s.ops.basisFor(input), target = buildSafeTarget(input), capabilities = this.actionCapabilities(input);
      const info = input.ref ? previous?.get(input.ref) : undefined, commit = looksLikeCommit(info?.role, info?.name);
      const pacedMs = input.kind === 'copy' ? 0 : await this.s.pace({ pageId: input.page, kind: input.kind, commit });
      this.s.writeGuard(input.page);
      await this.s.captureDone(page);
      this.s.startWork(input.page);
      let known = new Set<number>();
      this.s.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.s.pacing.manifest], before, status: 'started', detail: { pacedMs } });
      const start = Date.now();
      try {
        // Desktop shell tabs take CDP input without OS focus: one lane per tab. Focus-taking pages and the clipboard share one (#5, #21).
        const ownTab = Boolean(this.s.driver) && !this.s.externalEngines.has(page);
        const lane = { ownTab, shared: !ownTab || usesClipboard(input) };
        const fileChooser = await this.s.inputLanes.run(input.page, lane, async () => {
          // The wait for the lane can be long: the user may have taken the tab, and other tabs opened meanwhile.
          this.s.writeGuard(input.page);
          known = new Set(this.s.pages.keys());
          // bringToFront would pull the user's keyboard into an agent tab (#21).
          if (!ownTab) await page.bringToFront().catch(() => undefined);
          return await this.dispatchAct(page, input);
        }, { signal: callSignal() });
        const readyState = await page.evaluate('document.readyState').catch(() => null);
        if (readyState === 'loading') await page.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => undefined);
        await settleAfterAct(page, input.kind, before.url, this.s.config.browser.settleMs);
        const opened = await this.openedTabs(input, page, known);
        if (opened.length) {
          const actor = currentActor();
          const key = this.s.keyOf(actor);
          if (key) this.s.lastOpened.set(key, opened[0].id);
        }
        const after = await this.s.ops.pageState(page);
        if (input.kind === 'paste') { const meter = meters.getStore(); if (meter) meter.pastes++; }
        const event = this.s.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.s.pacing.manifest], before, after, durationMs: Date.now() - start, status: 'success', detail: { pacedMs, input: this.meter(), ...(opened.length ? { opened: opened.map(tab => tab.id) } : {}) } });
        await this.s.capturePage(page, event);
        this.s.ops.persistWorkspace();
        const changes = (input.kind === 'copy' || (!input.ref && (hasTargetQuery(input) || !baseline))) ? undefined : await this.s.ops.changes(input.page, page, previous, baseline, before.url).catch(() => undefined);
        shownLines = changes?.snapshot ? changes.snapshot.split('\n').length : (changes?.added?.length ?? 0) + (changes?.changed?.length ?? 0);
        if (after.url !== before.url) {
          if (commit || input.kind === 'press' || info?.role === 'submit') this.s.pinnedPages.set(input.page, 'shows the result of a submission');
          else this.s.pinnedPages.delete(input.page);
        }
        const report = opened.length ? { opened, note: `This action opened ${opened.length === 1 ? 'tab' : 'tabs'} ${opened.map(tab => tab.id).join(', ')}; changes describe page ${input.page}. To continue in the new tab, use page ${opened[0].id}.` } : {};
        const expect = input.expect ? await evaluateExpect(page, input.expect, opened.length) : undefined;
        return { ok: true, ...this.s.echo(resolved), traceId: event.id, before, after, changes, ...report, ...fileChooser, ...this.s.idleNotice(input.page), ...(expect ? { expect } : {}), challenge: await this.s.settledHook(input.page) };
      } catch (rawErr) {
        const error = this.s.unlessDisconnected(rawErr, epoch, input.page);
        const failed = this.s.audit.record({ pageId: input.page, action: input.kind, target, basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...capabilities, this.s.pacing.manifest], before, durationMs: Date.now() - start, status: 'failure', error: message(error), detail: { pacedMs, input: this.meter() } });
        if (rawErr === error) await this.s.capturePage(page, failed);
        throw error;
      }
    } finally { this.s.release(input.page, shownLines); }
  }

  private async dispatchAct(page: Page, input: ActOn) {
    let fileChooser: { fileChooserOpen: true; multiple: boolean } | undefined;
    const withPicker = async (invoke: () => Promise<unknown>) => {
      const settleMs = this.s.config.browser.settleMs;
      const { chooser } = await this.s.uploads.intercept(page, this.s.uploadOwner(), async () => { await invoke(); await page.waitForTimeout(settleMs); }, Math.max(0, 220 - settleMs));
      if (chooser) fileChooser = { fileChooserOpen: true, multiple: chooser.isMultiple() };
    };
    if (input.kind === 'press') {
      const key = required(input.key, 'key');
      const locator = input.ref ? await this.s.ops.liveLocator(input.page, input.ref) : undefined;
      const targetQuery = !input.ref && hasTargetQuery(input) ? mergeTargetQuery(input) : undefined;
      await withPicker(() => executePressAction(page, key, {
        locator, targetQuery, caret: input.caret, timeoutMs: this.s.timeout(),
        assertTypingTarget: p => this.assertTypingTarget(p),
        countKeystroke: () => { const m = meters.getStore(); if (m) m.keystrokes += 1; }
      }));
    } else if (!input.ref && hasTargetQuery(input)) {
      await withPicker(() => dispatchTargetedAct(page, input, {
        timeoutMs: this.s.timeout(), pointerInvoke: arg => this.s.pointerInvoke(arg), pointerMove: (arg, p) => this.s.pointerMove(arg, p),
        typeText: (p, t, ctx) => this.s.typeText(p, t, ctx),
        noteRepaired: () => { const m = meters.getStore(); if (m) m.repaired = true; },
        writeClipboard: t => this.s.clipboard.write(t), readClipboard: () => this.s.clipboard.read()
      }));
    } else if (input.kind === 'click' || input.kind === 'hover') {
      const point = await this.pointOf(input.page, required(input.ref, 'ref'));
      if (input.kind === 'click' && await protectedClick(page, input.ref!, this.s.keyOf(currentActor()), () => {
        this.s.writeGuard(input.page);
        this.s.assertAllowed(input.page);
        if (this.s.pages.get(input.page) !== page) throw new Error('Login target changed');
      }, callSignal())) return { protectedLogin: 'submitted' as const };
      if (input.kind === 'click') await withPicker(() => this.s.pointerInvoke({ page, x: point.x, y: point.y }));
      else await this.s.pointerMove({ page, x: point.x, y: point.y }, 'hover');
    } else if (input.kind === 'fill') {
      if (!input.fields?.length) throw new Error('fields is required for fill: [{ ref, value }]');
      for (const [index, field] of input.fields.entries()) {
        if (index > 0) await this.s.pace({ pageId: input.page, kind: 'field', commit: false, index });
        this.s.writeGuard(input.page);
        await this.fillField(input.page, page, field.ref, field.value, input);
      }
    } else if (input.kind === 'select') {
      await this.choose(input.page, page, required(input.ref, 'ref'), required(input.value, 'value'));
    } else if (input.kind === 'type') {
      const value = required(input.value, 'value'), kind = input.ref ? await this.kindOf(input.page, input.ref) : undefined;
      if (input.ref && kind && (kind.tag === 'SELECT' || ['checkbox', 'radio', 'date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(kind.type))) await this.fillField(input.page, page, input.ref, value, input);
      else await this.typeIntoTarget(input.page, page, input.ref, value, false, input);
    } else if (input.kind === 'paste') {
      await this.focusText(input.page, page, required(input.ref, 'ref'), false);
      await this.s.clipboard.invoke({ page, text: input.value ?? await this.s.clipboard.read() });
    } else if (input.kind === 'copy') {
      const locator = await this.s.ops.liveLocator(input.page, required(input.ref, 'ref'));
      await this.s.clipboard.write(await locator.inputValue().catch(async () => await locator.textContent() ?? ''));
    } else if (input.kind === 'scroll') {
      const amount = (input.amount ?? 3) * 160, delta = input.direction === 'up' || input.direction === 'left' ? -amount : amount;
      await page.mouse.wheel(input.direction === 'left' || input.direction === 'right' ? delta : 0, input.direction === 'left' || input.direction === 'right' ? 0 : delta);
    } else if (input.kind === 'drag') await this.drag(input.page, page, input);
    if (input.kind !== 'click' && input.kind !== 'press') await page.waitForTimeout(this.s.config.browser.settleMs);
    return fileChooser;
  }

  private async openedTabs(input: ActOn, source: Page, known: Set<number>): Promise<Array<{ id: number; url: string; title: string }>> {
    const unclaimed = () => [...this.s.pages].filter(([id, page]) => !known.has(id) && !this.s.reportedTabs.has(id) && !page.isClosed());
    if (!unclaimed().length) return [];
    for (const deadline = Date.now() + 3000; this.s.creatingTabs > 0 && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 25));
    const fresh = unclaimed();
    if (!fresh.length) return [];
    const actor = currentActor();
    const found = await Promise.all(fresh.map(async ([id, page]) => {
      const opener = await page.opener().catch(() => null);
      if (opener && opener !== source) return undefined;
      if (this.s.canClaimPopup && !await this.s.canClaimPopup(page, source).catch(() => false)) return undefined;
      if (this.s.reportedTabs.has(id)) return undefined;
      this.s.reportedTabs.add(id);
      if (!page.url() || page.url() === 'about:blank') await page.waitForURL(url => url.href !== 'about:blank', { timeout: 2000, waitUntil: 'commit' }).catch(() => undefined);
      await page.waitForLoadState('domcontentloaded', { timeout: this.s.timeout() }).catch(() => undefined);
      if (page.isClosed() || this.s.pages.get(id) !== page) return undefined;
      if (this.s.config.browser.automationViewport) await page.setViewportSize(this.s.config.browser.automationViewport).catch(() => undefined);
      const title = await page.title().catch(() => '');
      this.s.titles.set(id, title);
      return { id, page, url: page.url(), title };
    }));
    const opened: Array<{ id: number; url: string; title: string }> = [];
    for (const tab of found) {
      if (!tab) continue;
      if (actor && !this.s.openers.has(tab.id)) this.s.ownTab(tab.id, actor);
      this.s.audit.record({ pageId: tab.id, action: 'tabs.new', target: { from: input.page, via: input.kind, ...(input.ref ? { ref: input.ref } : {}) }, after: { url: tab.url, title: tab.title }, status: 'success' });
      try { await this.s.tabOpenedHook?.(tab.id, actor, tab.page); } catch { /* badge only */ }
      opened.push({ id: tab.id, url: tab.url, title: tab.title });
    }
    return opened.sort((a, b) => a.id - b.id);
  }

  private async assertTypingTarget(page: Page): Promise<void> {
    const focus = await page.evaluate(`(() => {
      let doc = document, el = doc.activeElement;
      for (let depth = 0; depth < 10; depth++) {
        while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
        if (!el || (el.tagName !== 'IFRAME' && el.tagName !== 'FRAME')) break;
        let inner = null; try { inner = el.contentDocument; } catch { inner = null; }
        if (!inner) return { ok: true };
        doc = inner; el = inner.activeElement;
      }
      if (doc.designMode === 'on' || (el && el.isContentEditable)) return { ok: true };
      if (!el || el === doc.body || el === doc.documentElement) return { ok: false };
      const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || el.type || '').toLowerCase(), role = (el.getAttribute('role') || '').toLowerCase();
      const textual = tag === 'textarea' || (tag === 'input' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'hidden'].includes(type));
      const readOnly = Boolean(el.readOnly || el.disabled || el.getAttribute('aria-readonly') === 'true' || el.getAttribute('aria-disabled') === 'true');
      if ((textual || ['textbox', 'searchbox', 'combobox'].includes(role)) && !readOnly) return { ok: true };
      const wrap = el.closest && el.closest('label');
      const name = (el.getAttribute('aria-label') || (el.labels && el.labels[0] && el.labels[0].innerText) || (wrap && wrap.innerText) || el.getAttribute('title') || el.getAttribute('placeholder') || (textual ? '' : el.innerText) || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
      const ref = el.getAttribute('data-agent-ref');
      return { ok: false, what: (readOnly ? 'read-only ' : '') + (role || (tag === 'input' ? type || 'text' : tag)) + ' ' + JSON.stringify(name) + (ref ? ' [ref=' + ref + ']' : '') };
    })()`) as { ok: boolean; what?: string };
    if (focus.ok) return;
    throw new Error(`Nothing to type into: ${focus.what ? `focus is on ${focus.what}` : 'nothing has focus'}. To enter text into a field, pass its ref (act kind "type" with ref; CLI: waymark type PAGE TEXT --ref eN), or click the field first; to send keys such as Enter or Tab, use press.`);
  }

  private async pointOf(pageId: number, ref: string): Promise<{ x: number; y: number }> {
    const locator = await this.s.ops.liveLocator(pageId, ref);
    await locator.scrollIntoViewIfNeeded({ timeout: this.s.timeout() }).catch(() => undefined);
    const box = await locator.boundingBox({ timeout: this.s.timeout() });
    if (!box) {
      const isFile = await locator.evaluate(el => el instanceof HTMLInputElement && el.type === 'file').catch(() => false);
      if (isFile) throw usage(`Target ${ref} is a hidden file input; select files directly with upload {"ref": "${ref}", "files": ["/path/to/file"]} (CLI: waymark upload --ref ${ref} FILE).`, { ref, files: ['/path/to/file'] });
      throw new Error(`Target ${ref} is not visible; take a snapshot to see what is on screen`);
    }
    return { x: box.x + box.width * (0.3 + Math.random() * 0.4), y: box.y + box.height * (0.3 + Math.random() * 0.4) };
  }

  private async drag(pageId: number, page: Page, input: ActOn): Promise<void> {
    const start = input.ref ? await this.pointOf(pageId, input.ref) : input.from!;
    const end = typeof input.to === 'string' ? await this.dropPoint(pageId, input.to) : input.to ?? { x: start.x + (input.dx ?? 0), y: start.y + (input.dy ?? 0) };
    const view = await page.evaluate('({ width: window.innerWidth, height: window.innerHeight })') as { width: number; height: number };
    const outside = (pt: ViewportPoint) => pt.x < 0 || pt.y < 0 || pt.x > view.width || pt.y > view.height;
    const where = (pt: ViewportPoint) => `(${Math.round(pt.x)}, ${Math.round(pt.y)})`;
    if (outside(start)) throw usage(`The drag would start at ${where(start)}, outside the visible ${view.width}x${view.height} viewport. Points are CSS pixels from the viewport's top left corner; take a screenshot or a snapshot to find the element.`, { kind: 'drag', ref: 'e12', dx: 180 });
    if (outside(end)) throw usage(`The drag would end at ${where(end)}, outside the visible ${view.width}x${view.height} viewport${typeof input.to === 'string' ? ` (${input.to} is off screen)` : ''}. A drag cannot scroll while it holds: scroll so both ends are visible, or drag in shorter steps.`, { kind: 'drag', ref: 'e12', dx: 180 });
    await this.s.pointerMove({ page, x: start.x, y: start.y }, 'click');
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await page.mouse.down();
    try {
      await page.waitForTimeout(90 + Math.random() * 140);
      const at = await dragTo(page, start, end);
      await release(page);
      this.s.actor.place?.(page, at);
    } catch (error) { await page.mouse.up().catch(() => undefined); throw error; }
  }

  private async dropPoint(pageId: number, ref: string): Promise<ViewportPoint> {
    const box = await (await this.s.ops.liveLocator(pageId, ref)).boundingBox({ timeout: this.s.timeout() });
    if (!box) throw new Error(`Drop target ${ref} is not visible; take a snapshot to see what is on screen`);
    return { x: box.x + box.width * (0.4 + Math.random() * 0.2), y: box.y + box.height * (0.4 + Math.random() * 0.2) };
  }

  private async kindOf(pageId: number, ref: string): Promise<{ tag: string; type: string; role: string; checked: boolean }> {
    return await (await this.s.ops.liveLocator(pageId, ref)).evaluate(el => ({
      tag: el.tagName, type: (el as HTMLInputElement).type ?? '', role: el.getAttribute('role') ?? '', checked: Boolean((el as HTMLInputElement).checked)
    }), undefined, { timeout: this.s.timeout() });
  }

  private async focusText(pageId: number, page: Page, ref: string, clear: boolean): Promise<void> {
    const point = await this.pointOf(pageId, ref);
    await this.s.pointerInvoke({ page, x: point.x, y: point.y });
    if (clear) { await page.keyboard.press(`${primaryModifier()}+A`); await page.keyboard.press('Backspace'); }
  }

  private async typeIntoTarget(pageId: number, page: Page, ref: string | undefined, value: string, clear: boolean, input: Pick<ActOn, 'speed' | 'typing' | 'caret'>): Promise<void> {
    let point: { x: number; y: number } | undefined;
    const caret: CaretMode = input.caret ?? 'end';
    const locator = ref ? await this.s.ops.liveLocator(pageId, ref) : undefined;
    if (ref) {
      const check = await inspectEditableBeforeClick(locator!, caret, clear, this.s.timeout()).catch(() => ({ alreadyFocused: false, visible: false, clickPoint: undefined }));
      if (!check.visible) {
        point = await this.pointOf(pageId, ref);
        await this.s.pointerInvoke({ page, x: point.x, y: point.y });
      } else if (!check.alreadyFocused || clear) {
        point = check.clickPoint ?? await this.pointOf(pageId, ref);
        await this.s.pointerInvoke({ page, x: point.x, y: point.y });
      }
    } else {
      await this.assertTypingTarget(page);
    }
    const session = await prepareEditableSession(page, { locator, point, clear, caret, timeoutMs: this.s.timeout() });
    try {
      await this.s.typeText(page, value, {
        speed: input.speed, typing: input.typing,
        isContentEditable: session.isContentEditable,
        ensureFocus: () => session.ensureFocus(),
        newlineKey: () => session.newlineKey()
      });
      const check = await session.reconcile(value);
      if (check.repaired) { const m = meters.getStore(); if (m) m.repaired = true; }
    } finally {
      await session.dispose();
    }
  }

  private async fillField(pageId: number, page: Page, ref: string, value: string, input: Pick<ActOn, 'speed' | 'typing'> = {}): Promise<void> {
    const kind = await this.kindOf(pageId, ref);
    if (kind.tag === 'SELECT' || kind.role === 'combobox' && kind.tag !== 'INPUT') return await this.choose(pageId, page, ref, value);
    if (kind.type === 'checkbox' || kind.type === 'radio' || kind.role === 'checkbox' || kind.role === 'radio' || kind.role === 'switch') {
      const want = kind.type === 'radio' || kind.role === 'radio' ? true : !/^(false|0|no|off|unchecked|)$/i.test(value.trim());
      if (want !== kind.checked) { const point = await this.pointOf(pageId, ref); await this.s.pointerInvoke({ page, x: point.x, y: point.y }); }
      return;
    }
    if (['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range'].includes(kind.type)) {
      const point = await this.pointOf(pageId, ref);
      await this.s.pointerMove({ page, x: point.x, y: point.y });
      await this.s.ops.locator(pageId, ref).fill(value, { timeout: this.s.timeout() });
      return;
    }
    if (kind.type === 'file') throw new Error('File inputs need an upload action; fill cannot set files');
    await this.typeIntoTarget(pageId, page, ref, value, true, input);
  }

  private async choose(pageId: number, page: Page, ref: string, value: string): Promise<void> {
    await comboboxSelect(page, await this.s.ops.liveLocator(pageId, ref), value, {
      timeoutMs: this.s.timeout(), pointerInvoke: arg => this.s.pointerInvoke(arg), typeText: (p, t) => this.s.typeText(p, t)
    });
  }

  private actionCapabilities(input: ActOn): Array<{ id: string; version: string }> {
    if (input.kind === 'click' || input.kind === 'hover' || input.kind === 'select' || input.kind === 'drag') return [this.s.actor.manifest];
    if (input.kind === 'fill' || input.kind === 'type') return [this.s.actor.manifest, this.s.keyboardFor(this.s.page(input.page)).manifest];
    if (input.kind === 'paste' || input.kind === 'copy') return [this.s.clipboard.manifest];
    return [];
  }
}
