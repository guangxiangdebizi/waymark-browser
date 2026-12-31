import { executeContact } from '../input/TouchExecutor.js';
import { planTouchDrag } from '../../capabilities/providers/touchPlan.js';
import { layoutOf } from '../input/phone.js';
import { pageInput } from '../input/device.js';
import { activeScroll } from '../input/scroll.js';
import { buttonDown, buttonUp, press } from '../../capabilities/execution/CdpExecutor.js';
import type { ElementHandle, Frame, Page } from 'playwright-core';
import { currentActor } from '../../audit/Actor.js';
import { agentPresses } from '../../core/appAddress.js';
import { looksLikeCommit } from '../../capabilities/providers/Pacing.js';
import { abortableSleep, combineSignals } from '../../core/abortRegistry.js';
import { callSignal, withCallSignal } from '../../core/callSignal.js';
import { deadlineError, deadlinePassed, limitMs, untilDeadline, withDeadline } from '../../core/deadline.js';
import type { SignInOutcome } from '../login/SignInWatch.js';
import { usage, WaymarkError } from '../../errors.js';
import { primaryModifier } from '../../platform.js';
import { dispatchTargetedAct, hasTargetQuery } from '../actTargeting.js';
import type { AimSpec } from '../perception/aimPoint.js';
import { ACCESSIBLE_NAME_SOURCE } from '../perception/captureScript.js';
import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { fieldOfHandle } from '../perception/fieldKind.js';
import { mergeTargetQuery } from '../perception/isolatedTarget.js';
import { evalInRefWorld, REGISTRY_SOURCE } from '../perception/refWorld.js';
import { checkExpect, evaluateExpect, EXPECT_MS } from '../Expect.js';
import { dragTo, release } from '../HumanDrag.js';
import type { SharedAct } from '../session/sharedAccount.js';
import { inputTurn } from '../input/inputTurn.js';
import { watchWindows, type WindowWatch } from '../input/openedWindows.js';
import { passkeyNotice } from '../input/passkeys.js';
import type { ActionSafetyAssessment, ResolvedTargetFacts } from '../../core/safetyTypes.js';
import { normalizeGeometry, requireButton, wheelDelta } from './actArgs.js';
import type { AimedPoint } from './aimed.js';
import { comboboxSelect } from './comboboxSelect.js';
import { focusedNow, inspectEditableBeforeClick, prepareEditableSession, type CaretMode } from './editableTarget.js';
import { typeIntoFields } from './enterText.js';
import { clearOfKeyboard, keyboardFollowsFocus, keyboardNote } from '../input/phoneKeyboard.js';
import { canPressOpenPicker, executePressAction } from './pressAction.js';
import { fillField } from './fillField.js';
import { dropPointOf, lookAtRef, pointOfRef } from './refLook.js';
import { scrollPage } from './scrollAction.js';
import type { ActDialogs } from '../dialogs/DialogBroker.js';
import type { PickerWatch } from '../media/Uploads.js';
import { bounded, buildSafeTarget, checkRefs, message, required } from '../runtimeHelpers.js';
import type { ActionGuardBundle } from '../session/ActionGuardBundle.js';
import { briskInput, inputPlans } from '../session/inputPlan.js';
import { fastPace } from '../session/pauses.js';
import { executeDryRun } from './ActionDryRun.js';
import { withApprovedText, type GateCheckResult, type SharedCheck } from './ActionSafetyGate.js';
import { documentIdOf } from './documentIdentity.js';
import { computeEffectiveProgress } from './LoopGuard.js';
import { planInput } from './planInput.js';
import { NAVIGATION_MS, SetOff, settleInput } from './settle.js';
import { notSent, unanswered } from './unanswered.js';
import { concludeOutcome, OutcomeLog, outcomeLogs, unknownOnceSent, watchElement } from '../outcome/outcomeLog.js';
import { Answering, isNoAnswer, type Patience } from '../session/answering.js';
import { appLinksAsked, keepAppsClosed } from '../session/appLinks.js';
import { afterClick, DispatchLog, dispatchLogs, noteSending, noteSent } from '../session/dispatchLog.js';
import { meters, newMeter, type InputMeter } from '../session/inputMeter.js';
import type { PageDownloads } from '../session/PageDownloads.js';
import type { ActInput, ActOn, ResolvedPage, RuntimeState, ViewportPoint } from '../session/RuntimeState.js';

interface PreAction extends Pick<GateCheckResult, 'confirmedBy' | 'editedValue' | 'draftEdited'> {
  progressBefore?: Awaited<ReturnType<ActionGuardBundle['observation']['readProgressSnapshot']>>;
  /** What the gate assessed; absent for internal actors, which it does not govern. */
  facts?: ResolvedTargetFacts;
  assessment?: ActionSafetyAssessment;
  /** The person had the question whether a saved sign-in may be used for this click, and said yes. */
  signInAsked?: boolean;
}
/** What goes on after the input is out: a file picker that may still open, and what the page has asked for. */
interface Afterwards { sentAt: number; setOff?: SetOff; picker?: PickerWatch; dialogs?: ActDialogs; files?: ReturnType<PageDownloads['during']>; appsKept?: () => Promise<void>; appsBefore?: number }
/** How long after a click its file picker may open, or `browser.settleMs` where that is longer. */
const PICKER_MS = 220;
/** A page may be busy for this many times the limit of an action before nobody waits for it any more: a computer under load gets through its work late. */
const SILENT_TIMES = 3;
/** How long after one dialog another one still belongs to it. */
const NEXT_DIALOG_MS = 100;
/** What finding a tab that opened may take when the page itself says nothing. */
const OPENED_MS = 1000;
/** What an agent is told of a saved sign-in it used. */
const SIGN_IN_NOTES: Record<SignInOutcome, string> = {
  signed_in: 'Signed in with the saved sign-in.',
  needs_code: 'The saved sign-in was entered, and the site now asks for a code. That is for the person: use request_human_help.',
  refused: 'The site did not take the saved sign-in. It was tried once and is not tried again; ask the person to sign in here.',
  not_sent: 'The page has sent nothing yet: it wants something first, such as a box to be ticked. Look at the page (snapshot), do that, and click the button again; it signs in then.',
  unknown: 'The saved sign-in was entered, and the page does not show whether it worked. Look at the page; do not repeat it.'
};
interface OpenedTab { id: number; url: string; title: string }
/** One act from its turn to its reply. `entry`: what the ledger says of it, until it has been said. */
interface ActRun {
  resolved: ResolvedPage; pre: PreAction; watch: Answering; start: number; epoch: number; afterwards: Afterwards; known: Set<number>;
  before?: { url: string; title: string }; shownLines?: number; traceId?: string;
  entry?: Pick<Parameters<RuntimeState['audit']['record']>[0], 'target' | 'basisSnapshotId' | 'basisSnapshotHash' | 'capabilities'> & { detail: { pacedMs: number } };
}
interface Dispatched { button?: 'right'; fileChooserOpen?: true; multiple?: boolean; signIn?: { outcome: SignInOutcome; note: string }; scrolled?: { dx: number; dy: number }; position?: ViewportPoint }

/** The page says nothing more: it hangs, waits for its next document, or has crashed. */
const isOver = (error: unknown): error is WaymarkError => isNoAnswer(error) || error instanceof WaymarkError && error.data.crashed === true;

/** Typing speed "instant" asks for the text to be there at once: no trajectory, no waits beyond the page's own rendering. */
const wantsChanges = (input: ActInput) => input.changes ?? currentActor()?.replyChanges ?? true;
const isInstant = (input: ActOn) => input.speed === 'instant' && (input.kind === 'fill' || input.kind === 'type');

export class ActionRunner {
  constructor(private readonly s: RuntimeState, private readonly guards?: ActionGuardBundle) {}

  /** One action, inside the caller's deadline when there is one (#154): a call that runs out of time says what it had sent. */
  async act(input: ActInput): Promise<unknown> {
    const log = new DispatchLog(input.kind === 'click'), outcomes = new OutcomeLog();
    const run = () => dispatchLogs.run(log, () => outcomeLogs.run(outcomes, () => meters.run(newMeter(), () => this.actMetered(input))));
    try { return await withDeadline(input, () => untilDeadline(run, () => log.report())); }
    catch (error) { throw unknownOnceSent(error, log); }
    finally { void outcomes.dispose(); }
  }

  /** The action is out and its time is up: stop before anything else is read from the page. */
  private endAtDeadline(): void {
    if (deadlinePassed()) throw deadlineError(dispatchLogs.getStore()?.report());
  }

  /** What the reply may leave out is still progress to the loop guard, which then reads the controls' state instead. */
  private readProgress(page: Page, input: ActOn) {
    const frame = input.ref ? this.s.refFrames.get(input.page)?.get(input.ref) : mergeTargetQuery(input).frame;
    return this.guards!.observation.readProgressSnapshot(page, wantsChanges(input) ? undefined : { frame });
  }

  private meter(): InputMeter | undefined {
    const meter = meters.getStore();
    return meter ? { ...meter } : undefined;
  }

  private async actMetered(given: ActInput): Promise<unknown> {
    const raw = normalizeGeometry(given);
    checkRefs(raw);
    checkExpect(raw.expect);
    requireButton(raw, this.s.actor);
    const isGuide = raw.kind === 'guide';
    // Safety modes govern calls made for agents. Waymark's own validated flows (scheduler recipes, challenge solving)
    // run as internal actors and are not rewritten into dry runs, held for confirmation or halted as loops.
    const guarded = currentActor()?.transport !== 'internal';
    const isDryRun = Boolean(raw.dryRun) || (guarded && !isGuide && this.guards?.safetyGate.mode() === 'dry-run');
    const resolved = await this.s.ops.enter(raw.page, isGuide || isDryRun ? 'read' : 'write');
    const input: ActOn = { ...raw, page: resolved.id };
    const page = this.s.page(input.page);
    if (isGuide) return await this.runGuideAct(page, input, resolved);
    if (isDryRun && this.guards) {
      const title = await page.title().catch(() => '');
      return await executeDryRun(this.guards, page, input.page, input, { sessionKey: this.s.keyOf(currentActor()), title, echo: this.s.echo(resolved) });
    }
    let act: SharedAct | undefined, ran = false;
    const shared = guarded ? this.guards?.shared : undefined;
    const actor = currentActor(), before = new Answering(page, this.patience(input, callSignal()));
    const checks: SharedCheck | undefined = shared && {
      begin: async (assessment, facts) => {
        const prepared = await shared.begin(page, input, assessment, facts);
        // The guard can finish after the caller has already left and its cleanup has run.
        if (before.over) { await prepared?.end(false); before.check(); }
        act = prepared;
      },
      recheck: async () => await act?.recheck()
    };
    const pre = await before.within(async () => guarded ? await withCallSignal(before.signal, () => this.runPreActionGuards(page, input, checks)) : {})
      .catch(async error => { await act?.end(false); throw isOver(error) ? notSent(error, { dispatched: 'none' }) : error; }).finally(() => before.end());
    const abortReg = this.guards?.aborts.register({ pageId: input.page, taskId: actor?.taskId, callId: actor?.call });
    const watch = new Answering(page, this.patience(input, combineSignals(callSignal(), abortReg?.signal)));
    try {
      const plan = await watch.within(() => planInput(this.s, page, input.page, pre));
      const result = await inputPlans.run(plan, () => withCallSignal(watch.signal, () => this.executeCommittedAct(page, withApprovedText(input, pre.editedValue), resolved, pre, watch)));
      ran = true;
      return result;
    } finally { watch.end(); abortReg?.dispose(); await act?.end(ran); }
  }

  /**
   * How long an act waits for its page (#284). The next document has the time of any action, before the input and after it:
   * a slow site mostly begins within it, and one reply is worth more than two calls. With a check it has the time in which
   * a page usually begins, and that of the check, because the caller has said how long it wants to wait.
   */
  private patience(input: ActOn, signal?: AbortSignal): Patience {
    const began = Date.now(), log = dispatchLogs.getStore(), usual = this.s.timeout();
    const sent = input.expect ? NAVIGATION_MS + (input.expect.timeoutMs ?? EXPECT_MS) : usual;
    return { signal, silentMs: SILENT_TIMES * usual, frames: () => this.framesOf(input), documentBy: since => log?.started ? since + sent : Math.max(began, since) + usual };
  }

  /** Where the act takes place, when that is not the page itself. */
  private framesOf(input: ActOn): Array<number | Frame> {
    const { frame } = mergeTargetQuery(input), known = this.s.refFrames.get(input.page), refs = [input.ref, typeof input.to === 'string' ? input.to : undefined, ...(input.fields ?? []).map(field => field.ref)];
    return [...new Set([frame, ...refs.map(ref => ref ? known?.get(ref) : undefined)])].filter(item => item !== undefined);
  }

  private async runGuideAct(page: Page, input: ActOn, resolved: { id: number; from: any; note?: string }) {
    if (!this.guards) return { ok: true, ...this.s.echo(resolved), rendered: false };
    const shape = input.shape ?? (input.value === '' && !input.ref && !hasTargetQuery(input) ? 'clear' : 'box');
    if (shape === 'clear') {
      await this.guards.guide.clear(page, input.page);
      return { ok: true, ...this.s.echo(resolved), kind: 'guide', shape: 'clear', count: 0 };
    }
    const facts = await this.guards.observation.probeTargetFacts(page, input);
    const out = await this.guards.guide.annotate(page, input.page, {
      shape, box: facts.box, from: input.from, to: typeof input.to === 'object' ? input.to : undefined, label: input.value, color: input.color
    });
    return { ok: true, ...this.s.echo(resolved), kind: 'guide', shape, targetFound: facts.found, ...out };
  }

  private async runPreActionGuards(page: Page, input: ActOn, shared?: SharedCheck): Promise<PreAction> {
    if (!this.guards) return {};
    const actor = currentActor();
    const sk = this.s.keyOf(actor);
    this.guards.observation.checkExpectedSnapshot(sk, input.page, input.ifSnapshot, page.url());
    const { loopGuard } = this.guards, bucket = loopGuard.bucketKey(sk, input.page);
    const loopWarn = loopGuard.checkBefore(bucket, input, input.page, loopGuard.streakOf(bucket) ? await documentIdOf(page) : undefined);
    if (loopWarn.warning && actor?.warnings) actor.warnings.push(loopWarn.warning);
    const title = await page.title().catch(() => '');
    const gate = await this.guards.safetyGate.enforceBeforeAction(page, input.page, input, { title, signal: callSignal(), shared });
    const question = input.kind === 'click' && input.button !== 'right' ? this.s.signIns.question(page, input.ref) : undefined;
    if (question && !gate.confirmedBy) gate.confirmedBy = await this.guards.safetyGate.askSignIn(input.page, question, gate.facts, callSignal());
    const progressBefore = this.guards.safetyGate.mode() === 'off' ? undefined : await this.readProgress(page, input);
    return { confirmedBy: gate.confirmedBy, signInAsked: Boolean(question), editedValue: gate.editedValue, draftEdited: gate.draftEdited, progressBefore, facts: gate.facts, assessment: gate.assessment };
  }

  private async executeCommittedAct(page: Page, asked: ActOn, resolved: ResolvedPage, pre: PreAction, watch: Answering): Promise<unknown> {
    const input: ActOn = (fastPace() || briskInput()) && asked.speed === undefined && !asked.typing ? { ...asked, speed: 'instant' } : asked;
    this.s.agentPage = input.page;
    await this.s.claim(input.page);
    const run: ActRun = { resolved, pre, watch, start: Date.now(), epoch: this.s.disconnects, afterwards: { sentAt: 0 }, known: new Set() };
    try { return await watch.within(() => this.perform(page, input, run)); }
    catch (error) {
      if (error !== watch.over?.error) throw error;
      return await this.nobodyWaits(page, input, run, error);
    }
    // Also when something of it still hangs: the tab is free for the next call.
    finally { const { picker, setOff, dialogs, appsKept } = run.afterwards; picker?.stop(true); setOff?.stop(); dialogs?.stop(); void appsKept?.(); this.s.release(input.page, run.shownLines); }
  }

  /** The page says nothing more, or the call is over, and the act may still hang somewhere. What is known of it is told now (#284). */
  private async nobodyWaits(page: Page, input: ActOn, { resolved, epoch, start, before, afterwards, known, entry, traceId }: ActRun, lost: unknown): Promise<unknown> {
    const report = dispatchLogs.getStore()!.report(), error = this.s.unlessDisconnected(lost, epoch, input.page);
    const answered = report.dispatched === 'all' && isNoAnswer(error), after = { url: page.url(), title: before?.title ?? '' };
    const event = entry && this.s.audit.record({ pageId: input.page, action: input.kind, ...entry, before, durationMs: Date.now() - start, detail: { ...entry.detail, input: this.meter(), ...report, ...(isNoAnswer(error) ? { noAnswer: true, waitingFor: error.data.waitingFor } : {}) }, ...(answered ? { after, status: 'success' } : { status: 'failure', error: message(error) }) });
    if (!answered) {
      // The caller's own deadline says it itself, with what it cut short.
      if (error instanceof WaymarkError && !error.data.deadline) Object.assign(error.data, report);
      throw isOver(error) ? notSent(error, report) : error;
    }
    const opened = await bounded(this.openedTabs(input, page, known), OPENED_MS).catch(() => []);
    return { ok: true, ...unanswered(error, report, input.expect && { waitedMs: Date.now() - (afterwards.sentAt || start), context: after }), ...this.s.echo(resolved), traceId: event?.id ?? traceId, before, after, ...(opened.length ? { opened } : {}), ...dialogsHandled(afterwards) };
  }

  /** The act itself. Wherever it goes on after nobody waits any more, `watch.check()` ends it before it writes anything down. */
  private async perform(page: Page, input: ActOn, run: ActRun): Promise<unknown> {
    const { pre, watch, epoch } = run;
    await this.s.recheckHook(input.page);
    this.s.writeGuard(input.page);
    this.s.assertAllowed(input.page);
    const before = run.before = await this.s.ops.pageState(page), previous = this.s.refs.get(input.page), baseline = this.s.lastCapture.get(input.page);
    const basis = this.s.ops.basisFor(input), info = input.ref ? previous?.get(input.ref) : undefined, commit = looksLikeCommit(info?.role, info?.name);
    const pacedMs = input.kind === 'copy' ? 0 : await this.s.pace({ pageId: input.page, kind: input.kind, commit: commit || inputPlans.getStore()?.pace === 'careful' });
    this.s.writeGuard(input.page);
    await this.s.captureDone(page);
    watch.check();
    this.s.startWork(input.page);
    const confirmed = pre.confirmedBy ? { confirmedBy: pre.confirmedBy } : {};
    const entry = run.entry = { target: buildSafeTarget(input, pre.facts), basisSnapshotId: basis?.snapshotId, basisSnapshotHash: basis?.hash, capabilities: [...this.actionCapabilities(input), this.s.pacing.manifest], detail: { pacedMs } };
    this.s.audit.record({ pageId: input.page, action: input.kind, ...entry, before, status: 'started', detail: { pacedMs, inputTier: inputPlans.getStore()?.tier, ...confirmed } });
    run.start = Date.now();
    try {
      const { dispatched, opened, position } = await this.sendAndSettle(page, input, run);
      const progressAfter = this.guards && pre.progressBefore ? this.readProgress(page, input) : undefined;
      const after = await this.s.ops.pageState(page);
      watch.check();
      if (input.kind === 'paste') { const meter = meters.getStore(); if (meter) meter.pastes++; }
      const event = this.s.audit.record({ pageId: input.page, action: input.kind, ...entry, before, after, durationMs: Date.now() - run.start, status: 'success', detail: { pacedMs, input: this.meter(), ...gestureDetail(page, input), ...confirmed, ...(opened.length ? { opened: opened.map(tab => tab.id) } : {}) } });
      run.entry = undefined;
      run.traceId = event.id;
      await this.s.capturePage(page, event);
      this.s.ops.persistWorkspace();
      const changes = (input.kind === 'copy' || !wantsChanges(input) || (!input.ref && (hasTargetQuery(input) || !baseline))) ? undefined : await this.s.ops.changes(input.page, page, previous, baseline, before.url).catch(() => undefined);
      run.shownLines = changes?.snapshot ? changes.snapshot.split('\n').length : (changes?.added?.length ?? 0) + (changes?.changed?.length ?? 0);
      const progress = await progressAfter;
      watch.check();
      const visible = this.recordLoopProgress(input, pre.progressBefore, progress, opened.length, Boolean(dispatched.scrolled?.dx || dispatched.scrolled?.dy || changes && (changes.navigated || changes.added?.length || changes.changed?.length || changes.removed?.length)), position);
      if (after.url !== before.url) { if (commit || input.kind === 'press' || info?.role === 'submit') this.s.pinnedPages.set(input.page, 'shows the result of a submission'); else this.s.pinnedPages.delete(input.page); }
      return { ok: true, ...await this.concluded(page, input, run, { dispatched, opened, moved: after.url !== before.url || visible, changes }), traceId: event.id, before, after, changes, ...await passkeyNotice(this.s, input.page), challenge: await this.challengeAfter(input.page, watch) };
    } catch (rawErr) {
      if (watch.over) throw rawErr;
      const error = this.s.unlessDisconnected(rawErr, epoch, input.page);
      const failed = this.s.audit.record({ pageId: input.page, action: input.kind, ...entry, before, durationMs: Date.now() - run.start, status: 'failure', error: message(error), detail: { pacedMs, input: this.meter(), ...(deadlinePassed() ? dispatchLogs.getStore()?.report() : {}) } });
      // Its picture is kept, but a caller whose time is up does not wait for it.
      const picture = rawErr === error ? this.s.capturePage(page, failed) : undefined;
      if (!deadlinePassed()) await picture;
      throw error;
    }
  }

  /** The input goes out when its turn has come, and the page gets the time to show what it makes of it. */
  private async sendAndSettle(page: Page, input: ActOn, run: ActRun): Promise<{ dispatched: Dispatched; opened: OpenedTab[]; position?: ViewportPoint }> {
    const { watch, afterwards } = run;
    let windows: WindowWatch | undefined;
    if (!['hover', 'scroll', 'copy'].includes(input.kind)) this.s.acted.add(input.page);
    if (!['scroll', 'copy'].includes(input.kind)) this.s.opened.acted(input.page);
    const { position, ...dispatched } = await inputTurn(this.s, page, input, takeFocus => watch.within(async () => {
      this.s.writeGuard(input.page);
      windows = await watchWindows(page, input.kind);
      run.known = new Set(this.s.pages.keys());
      await takeFocus();
      watch.check();
      afterwards.setOff = new SetOff(page);
      afterwards.files = this.s.pageDownloads.during(input.page);
      if (currentActor()?.transport !== 'internal') afterwards.dialogs = this.s.dialogs.during(input.page, input.onDialog && { answer: input.onDialog, text: input.promptText });
      if (input.kind === 'click' || input.kind === 'press' && canPressOpenPicker(input.key ?? '')) afterwards.appsKept = await keepAppsClosed(page, [page.mainFrame(), ...this.framesOf(input).filter(frame => typeof frame === 'object')]);
      afterwards.appsBefore = appLinksAsked(page);
      watch.check();
      const release = agentPresses(this.s.shellIds.get(input.page));
      try { return await this.dispatchAct(page, input, run.pre, afterwards); } finally { release(); }
    }));
    noteSent();
    afterwards.sentAt = Date.now();
    this.endAtDeadline();
    if (input.kind !== 'copy') {
      await this.settle(page, input, run.before!.url, afterwards);
      // The page that is still shown is of no use for a reply, and would not answer.
      if (await watch.document()) await this.settle(page, input, run.before!.url, afterwards);
    }
    await afterwards.appsKept?.();
    this.endAtDeadline();
    await windows?.arrived(() => this.s.pages.values(), async (tab, onlyNew) => {
      const id = this.s.ids.get(tab);
      if (onlyNew && id !== undefined && run.known.has(id)) return undefined;
      return this.s.targetIdOf(tab);
    }, this.s.windowTabs);
    const opened = await this.openedTabs(input, page, run.known);
    await afterwards.files?.settled();
    return { dispatched, opened, position };
  }

  /** What became of the input, and everything the page did beside it. */
  private async concluded(page: Page, input: ActOn, { pre, resolved, afterwards, watch, known }: ActRun, { dispatched, opened, moved, changes }: { dispatched: Dispatched; opened: OpenedTab[]; moved: boolean; changes?: { navigated?: unknown } }): Promise<object> {
    const expect = input.expect ? await evaluateExpect(page, input.expect, async () => opened.push(...await this.openedTabs(input, page, known))) : undefined;
    if (expect && !expect.passed) { this.endAtDeadline(); watch.endWaiting(); watch.check(); }
    const report = opened.length ? { opened, note: `This action opened ${opened.length === 1 ? 'tab' : 'tabs'} ${opened.map(tab => tab.id).join(', ')}${changes ? `; changes describe page ${input.page}` : ''}. To continue in the new tab, use page ${opened[0].id}.` } : {};
    Object.assign(dispatched, await this.pickerOf(afterwards));
    const told = this.s.idleNotice(input.page);
    const changed = moved || opened.length > 0 || Boolean(afterwards.files?.any() || told.fileWindow || appLinksAsked(page) > (afterwards.appsBefore ?? Infinity) || dispatched.fileChooserOpen || dispatched.signIn || changes?.navigated);
    const outcome = input.kind === 'copy' ? {} : concludeOutcome(await outcomeLogs.getStore()?.results(isInstant(input) ? 0 : undefined) ?? [], { changed, expect });
    return { ...outcome, ...this.s.echo(resolved), ...report, ...dispatched, ...keyboardNote(page), ...dialogsHandled(afterwards), ...told, ...(pre.confirmedBy ? { confirmedBy: pre.confirmedBy } : {}), ...(pre.draftEdited || pre.editedValue !== undefined ? { editedByUser: true } : {}), ...(expect ? { expect } : {}) };
  }

  /** A solver that starts for a call nobody waits for would work on a page somebody else has by then. */
  private async challengeAfter(pageId: number, watch: Answering): Promise<unknown> { watch.check(); return await this.s.settledHook(pageId); }

  /** The one wait after the input. A dialog nobody had reckoned with ends it: what was asked for has become something else. */
  private async settle(page: Page, input: ActOn, beforeUrl: string, { sentAt, setOff, dialogs }: Afterwards): Promise<void> {
    const rest = settleInput(page, input.kind, beforeUrl, setOff, { settleMs: this.s.config.browser.settleMs, since: sentAt, instant: isInstant(input), brisk: briskInput() });
    const dialog = await Promise.race([rest.then(() => undefined), ...(dialogs ? [dialogs.unexpected] : [])]);
    if (!dialog || !dialogs) return await keyboardFollowsFocus(page, 'settled');
    // A page that says something often asks something right after it, and that is what the caller has to know.
    for (let known = 0; known < dialogs.tell().length;) { known = dialogs.tell().length; await new Promise(resolve => setTimeout(resolve, limitMs(NEXT_DIALOG_MS))); }
    const all = dialogs.tell().map(({ type, message, answer }) => ({ type, message, answer })), asked = all.some(({ type }) => type !== 'alert');
    const said = all.map(({ type, message, answer }) => `${type} ${JSON.stringify(message)} (${type === 'alert' ? 'acknowledged' : answer})`).join(', then ');
    throw new WaymarkError('UNEXPECTED_DIALOG', `The input was sent, and the page asked something: ${said}. The page goes on. Look at the page (snapshot) before you go on${asked ? '; to give another answer, repeat the action with onDialog: "accept"' : ''}.`, {
      page: input.page, dialog: all.find(({ type }) => type !== 'alert') ?? all[0], ...(all.length > 1 ? { dialogs: all } : {}), dispatched: 'all', outcome: 'observed'
    });
  }

  /** The file picker the input opened. A late one gets its time here, after everything else that had to be done anyway; one later still is told of in the next reply. */
  private async pickerOf({ sentAt, picker }: Afterwards): Promise<Pick<Dispatched, 'fileChooserOpen' | 'multiple'>> {
    const chooser = await picker?.chooser(limitMs(Math.max(0, Math.max(PICKER_MS, this.s.config.browser.settleMs) - (Date.now() - sentAt))));
    return chooser ? { fileChooserOpen: true, multiple: chooser.isMultiple() } : {};
  }

  private recordLoopProgress(input: ActOn, before: PreAction['progressBefore'], after: PreAction['progressBefore'], openedCount: number, hasSnapshotDelta: boolean, position?: ViewportPoint): boolean {
    if (!this.guards || !before || !after) return hasSnapshotDelta;
    const progressed = computeEffectiveProgress(before, after, { openedCount, hasSnapshotDelta });
    const actor = currentActor();
    const bucket = this.guards.loopGuard.bucketKey(this.s.keyOf(actor), input.page);
    const outcome = this.guards.loopGuard.recordOutcome(bucket, input, progressed, `${after.url}|${after.scrollY}|${after.textHash}${position ? `|${Math.round(position.x)},${Math.round(position.y)}` : ''}`, after.docId || undefined);
    if (outcome.warning && actor?.warnings) actor.warnings.push(outcome.warning);
    // The click itself moves the focus to a button, so that is progress for the loop guard and no sign of an effect.
    return computeEffectiveProgress({ ...before, textHash: before.contentHash }, { ...after, textHash: after.contentHash }, { openedCount, hasSnapshotDelta });
  }

  private async dispatchAct(page: Page, input: ActOn, { facts: assessed, signInAsked = false }: PreAction, afterwards: Afterwards): Promise<Dispatched> {
    let result: Dispatched = {};
    // While this listens the browser hands a file picker over instead of showing it, so only actions that can open one
    // are wrapped. It goes on listening while the page settles, for a late one.
    const withPicker = async (invoke: () => Promise<unknown>, wait = true) => {
      const picker = this.s.uploads.watchPicker(page, this.s.uploadOwner());
      if (wait) afterwards.picker = picker;
      try { if (wait) await picker.ready; await invoke(); } finally { if (!wait) picker.stop(); }
    };
    const query = !input.ref && hasTargetQuery(input) ? mergeTargetQuery(input) : undefined;
    // The secondary button opens a menu, not a file picker, and never submits a sign-in Waymark guards.
    const secondary = input.kind === 'click' && input.button === 'right';
    const recheck = async () => { if (assessed && this.guards && (input.at || input.offset)) await this.guards.safetyGate.recheckPoint(page, input, assessed); };
    if (input.kind === 'press') {
      const key = required(input.key, 'key');
      const locator = input.ref ? await this.s.ops.liveLocator(input.page, input.ref) : undefined;
      await withPicker(() => executePressAction(page, key, {
        locator, targetQuery: query, caret: input.caret, timeoutMs: this.s.timeout(),
        assertTypingTarget: p => this.assertTypingTarget(p),
        countKeystroke: () => { const m = meters.getStore(); if (m) m.keystrokes += 1; }
      }), canPressOpenPicker(key));
    } else if (input.kind === 'scroll') {
      const locator = input.ref ? await this.s.ops.liveLocator(input.page, input.ref) : undefined;
      result = await scrollPage(page, wheelDelta(input), { locator, query, pointer: pageInput(page) === 'touch' ? undefined : this.s.actor.position?.(page), model: activeScroll(this.s) }, this.s.timeout(), pt => this.s.pointerMove({ page, ...pt }, 'hover'));
    } else if (query) {
      const act = () => dispatchTargetedAct(page, input as Parameters<typeof dispatchTargetedAct>[1], {
        timeoutMs: this.s.timeout(), pointerInvoke: arg => this.s.pointerInvoke(arg), pointerMove: (arg, p) => this.s.pointerMove(arg, p),
        typeText: (p, t, ctx) => this.s.typeText(p, t, ctx),
        noteRepaired: () => { const m = meters.getStore(); if (m) m.repaired = true; },
        writeClipboard: t => this.s.clipboard.write(t), readClipboard: () => this.s.clipboard.read(),
        beforePointer: recheck
      });
      await (input.kind === 'click' ? withPicker(act, !secondary) : act());
    } else if (input.kind === 'click' || input.kind === 'hover') {
      const point: AimedPoint = input.at ? await clearOfKeyboard(page, async () => input.at!) : await this.pointOf(input.page, required(input.ref, 'ref'), { offset: input.offset });
      await recheck();
      const signIn = input.kind === 'click' && !secondary && input.ref ? await this.signIn(input.page, page, input.ref, signInAsked) : undefined;
      if (signIn) return { signIn: { outcome: signIn, note: SIGN_IN_NOTES[signIn] } };
      if (input.kind === 'click') await withPicker(() => this.s.pointerInvoke({ page, ...point, ...(secondary ? { button: input.button } : {}) }), !secondary);
      else await this.s.pointerMove({ page, ...point }, 'hover');
    } else if (input.kind === 'fill') {
      if (!input.fields?.length) throw new Error('fields is required for fill: [{ ref, value }]');
      const meter = meters.getStore();
      if (meter) meter.toType = input.fields.reduce((sum, field) => sum + [...field.value].length, 0);
      for (const [index, field] of input.fields.entries()) {
        if (index > 0) await this.s.pace({ pageId: input.page, kind: 'field', commit: false, index });
        await afterClick();
        this.s.writeGuard(input.page);
        await this.enterValue(input.page, page, field.ref, field.value, true, input);
        const log = dispatchLogs.getStore();
        if (log) log.fields++;
      }
    } else if (input.kind === 'select') {
      await this.choose(input.page, page, required(input.ref, 'ref'), required(input.value, 'value'));
    } else if (input.kind === 'type') {
      const value = required(input.value, 'value');
      if (input.ref) await this.enterValue(input.page, page, input.ref, value, false, input);
      else await this.typeIntoTarget(input.page, page, undefined, value, false, input);
    } else if (input.kind === 'paste') {
      await this.pasteInto(input.page, page, required(input.ref, 'ref'), async () => await this.s.clipboard.invoke({ page, text: input.value ?? await this.s.clipboard.read() }));
    } else if (input.kind === 'copy') {
      const locator = await this.s.ops.liveLocator(input.page, required(input.ref, 'ref'));
      await this.s.clipboard.write(await locator.inputValue().catch(async () => await locator.textContent() ?? ''));
    } else if (input.kind === 'drag') await this.drag(input.page, page, input);
    noteSent();
    return secondary ? { ...result, button: 'right' } : result;
  }

  /** A click on the button of a sign-in form whose account is saved: types it as a person would, then clicks. */
  private async signIn(pageId: number, page: Page, ref: string, asked: boolean): Promise<SignInOutcome | undefined> {
    const guard = () => {
      this.s.writeGuard(pageId);
      this.s.assertAllowed(pageId);
      if (this.s.pages.get(pageId) !== page) throw this.s.ops.missingPage(pageId);
    };
    // What was typed is checked by how the site answers; the checks of ordinary fields would repeat the values.
    return await outcomeLogs.run(new OutcomeLog(), () => this.s.signIns.use(pageId, page, ref, {
      guard,
      type: (field, text) => this.typeIntoTarget(pageId, page, field, text, true, { secret: true }),
      click: async button => { const point = await this.pointOf(pageId, button); await noteSending(); await this.s.pointerInvoke({ page, ...point }); },
      enter: async () => { await noteSending(); await press(page, 'Enter'); },
      look: async () => { await this.s.ops.capture(pageId, page); }
    }, asked));
  }

  private async openedTabs(input: ActOn, source: Page, known: Set<number>): Promise<OpenedTab[]> {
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
      if (!layoutOf(page) && this.s.config.browser.automationViewport) await page.setViewportSize(this.s.config.browser.automationViewport).catch(() => undefined);
      const title = await page.title().catch(() => '');
      this.s.titles.set(id, title);
      return { id, page, url: page.url(), title };
    }));
    const opened: OpenedTab[] = [];
    for (const tab of found) {
      if (!tab) continue;
      if (actor && !this.s.openers.has(tab.id)) this.s.ownTab(tab.id, actor);
      this.s.audit.record({ pageId: tab.id, action: 'tabs.new', target: { from: input.page, via: input.kind, ...(input.ref ? { ref: input.ref } : {}) }, after: { url: tab.url, title: tab.title }, status: 'success' });
      try { await this.s.tabOpenedHook?.(tab.id, actor, tab.page); } catch { /* badge only */ }
      opened.push({ id: tab.id, url: tab.url, title: tab.title });
    }
    opened.sort((a, b) => a.id - b.id);
    const key = this.s.keyOf(actor);
    if (key && opened.length) this.s.lastOpened.set(key, opened[0].id);
    return opened;
  }

  private async assertTypingTarget(page: Page): Promise<void> {
    const focus = await evalInRefWorld<{ ok: boolean; what?: string }>(page, `(() => {${REGISTRY_SOURCE}${DEEP_DOM_SOURCE}${ACCESSIBLE_NAME_SOURCE}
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
      const ref = registry.of.get(el);
      return { ok: false, what: (readOnly ? 'read-only ' : '') + (role || (tag === 'input' ? type || 'text' : tag)) + ' ' + JSON.stringify(nameOf(el).slice(0, 60)) + (ref ? ' [ref=' + ref + ']' : '') };
    })()`);
    if (focus.ok) return;
    throw new Error(`Nothing to type into: ${focus.what ? `focus is on ${focus.what}` : 'nothing has focus'}. To enter text into a field, pass its ref (act kind "type" with ref; CLI: waymark type PAGE TEXT --ref eN), or click the field first; to send keys such as Enter or Tab, use press.`);
  }

  /** `at`: a point of the element's own document to take if it hits the element. */
  private pointOf(pageId: number, ref: string, at?: Pick<AimSpec, 'offset' | 'at'>): Promise<AimedPoint> { return clearOfKeyboard(this.s.page(pageId), () => pointOfRef(this.s, pageId, ref, at)); }

  private async drag(pageId: number, page: Page, input: ActOn): Promise<void> {
    let start: AimedPoint = input.ref ? await this.pointOf(pageId, input.ref) : input.from!;
    const endFrom = async ({ x, y }: ViewportPoint) => typeof input.to === 'string' ? await dropPointOf(this.s, pageId, input.to) : input.to ?? { x: x + (input.dx ?? 0), y: y + (input.dy ?? 0) };
    let end = await endFrom(start);
    const view = await page.evaluate('({ width: window.innerWidth, height: window.innerHeight })') as { width: number; height: number };
    const outside = (pt: ViewportPoint) => pt.x < 0 || pt.y < 0 || pt.x > view.width || pt.y > view.height;
    const where = (pt: ViewportPoint) => `(${Math.round(pt.x)}, ${Math.round(pt.y)})`;
    if (outside(start)) throw usage(`The drag would start at ${where(start)}, outside the visible ${view.width}x${view.height} viewport. Points are CSS pixels from the viewport's top left corner; take a screenshot or a snapshot to find the element.`, { kind: 'drag', ref: 'e12', dx: 180 });
    if (outside(end)) throw usage(`The drag would end at ${where(end)}, outside the visible ${view.width}x${view.height} viewport${typeof input.to === 'string' ? ` (${input.to} is off screen)` : ''}. A drag cannot scroll while it holds: scroll so both ends are visible, or drag in shorter steps.`, { kind: 'drag', ref: 'e12', dx: 180 });
    if (pageInput(page) === 'touch') { await noteSending(); return executeContact(page, planTouchDrag(start, end)); }
    await this.s.pointerMove({ page, ...start }, 'click');
    // The page can have moved while the pointer was on its way, and the pointer went after what it is to take hold of.
    if (input.ref) { start = this.s.actor.position?.(page) ?? start; end = await endFrom(start); }
    const meter = meters.getStore();
    if (meter) meter.pointerPaths++;
    await noteSending();
    await buttonDown(page);
    try {
      const sig = callSignal();
      await abortableSleep(90 + Math.random() * 140, sig);
      const at = await dragTo(page, start, end, { signal: sig });
      await release(page, sig);
      this.s.actor.place?.(page, at);
    } catch (error) { await buttonUp(page).catch(() => undefined); throw error; }
  }

  /** A click on the element, and the text goes in where that has put the caret, if it has put it into the element at all. */
  private async pasteInto(pageId: number, page: Page, ref: string, paste: () => Promise<void>): Promise<void> {
    const frame = this.s.refFrames.get(pageId)?.get(ref), to = await this.pointOf(pageId, ref), before = await focusedNow(frame ?? page);
    await this.s.pointerInvoke({ page, ...to });
    const session = await prepareEditableSession(page, { locator: await this.s.ops.liveLocator(pageId, ref), frame, point: to.own, before, clear: false, caret: 'keep', timeoutMs: this.s.timeout() });
    try { await noteSending(); await paste(); } finally { await session.dispose(); }
  }

  private async typeIntoTarget(pageId: number, page: Page, ref: string | undefined, value: string, clear: boolean, input: Pick<ActOn, 'speed' | 'typing' | 'caret'> & { secret?: true }): Promise<void> {
    let point: ViewportPoint | undefined, before: Awaited<ReturnType<typeof focusedNow>>;
    const instant = input.speed === 'instant';
    const caret: CaretMode = input.caret ?? 'end';
    const locator = ref ? await this.s.ops.liveLocator(pageId, ref) : undefined, frame = ref ? this.s.refFrames.get(pageId)?.get(ref) : undefined;
    if (ref) {
      const check = await inspectEditableBeforeClick(locator!, caret, clear, this.s.timeout()).catch(() => undefined);
      if (!check?.visible || !check.alreadyFocused || clear) {
        // Where the text ends, or wherever else the field can be hit: a bar that stays at the top may lie over it there.
        const to = await this.pointOf(pageId, ref, { at: check?.at });
        before = await focusedNow(frame ?? page);
        await this.s.pointerInvoke({ page, ...to, instant });
        point = to.own;
      }
    } else {
      await this.assertTypingTarget(page);
    }
    const session = await prepareEditableSession(page, { locator, frame, point, before, clear, caret, timeoutMs: this.s.timeout() });
    try {
      const check = await typeIntoFields(page, session, value, this.s.timeout(), (text, field) => this.s.typeText(page, text, { speed: input.speed, typing: input.typing, ...field, ...(input.secret ? { secret: input.secret } : {}) }));
      if (check.repaired) { const m = meters.getStore(); if (m) m.repaired = true; }
    } finally {
      await session.dispose();
    }
  }

  /** Whatever the kind of the field, see fillField.ts. A query goes there from actTargeting.ts. */
  private async enterValue(pageId: number, page: Page, ref: string, value: string, clear: boolean, input: Pick<ActOn, 'speed' | 'typing' | 'caret'>): Promise<void> {
    const { field } = await lookAtRef(this.s, pageId, ref);
    await fillField(page, { facts: field, point: () => this.pointOf(pageId, ref), control: async () => await fieldOfHandle(await this.handleOf(pageId, ref)), enterText: () => this.typeIntoTarget(pageId, page, ref, value, clear, input) }, value, clear, {
      timeoutMs: this.s.timeout(), pointerInvoke: arg => this.s.pointerInvoke(arg), pointerMove: arg => this.s.pointerMove(arg), typeText: (p, t) => this.s.typeText(p, t)
    });
  }

  /** A ref is one node, so its handle says as much as a locator, which looks the node up again for every question. */
  private async handleOf(pageId: number, ref: string): Promise<ElementHandle<Element>> {
    const own = await (await this.s.ops.liveLocator(pageId, ref)).elementHandle({ timeout: this.s.timeout() });
    if (!own) throw this.s.ops.staleRef(pageId, ref, true);
    return own as ElementHandle<Element>;
  }

  private async choose(pageId: number, page: Page, ref: string, value: string): Promise<void> {
    const control = await this.handleOf(pageId, ref);
    try {
      await watchElement(control, await comboboxSelect(page, control, value, {
        timeoutMs: this.s.timeout(), pointerInvoke: arg => this.s.pointerInvoke(arg), typeText: (p, t) => this.s.typeText(p, t)
      }));
    } finally { await control.dispose().catch(() => undefined); }
  }

  private actionCapabilities(input: ActOn): Array<{ id: string; version: string }> {
    if (['click', 'hover', 'select', 'drag'].includes(input.kind) || input.kind === 'scroll' && (input.ref || hasTargetQuery(input))) return [this.s.actor.manifest];
    if (input.kind === 'fill' || input.kind === 'type') return [this.s.actor.manifest, this.s.keyboardFor(this.s.page(input.page)).manifest];
    if (input.kind === 'paste' || input.kind === 'copy') return [this.s.clipboard.manifest];
    return [];
  }
}

function dialogsHandled({ dialogs }: Afterwards) {
  const seen = dialogs?.tell();
  return seen?.length ? { dialogsHandled: seen } : {};
}

function gestureDetail(page: Page, input: ActOn) {
  if (pageInput(page) !== 'touch') return {};
  const gesture = input.kind === 'click' ? (input.button === 'right' ? 'long-press' : 'tap')
    : input.kind === 'scroll' ? 'swipe' : input.kind;
  return {gesture, device:layoutOf(page)};
}
