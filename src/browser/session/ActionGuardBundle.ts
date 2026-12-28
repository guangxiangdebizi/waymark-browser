import type { Page } from 'playwright-core';
import { AbortRegistry, type ControlCause } from '../../core/abortRegistry.js';
import type { GuideOverlayPort } from '../../core/guideTypes.js';
import type { RiskDiscriminator } from '../../core/options.js';
import { DEFAULT_SAFETY, type ActionSafetyPolicy, type ConfirmPort, type SafetyOptions } from '../../core/safetyTypes.js';
import { redactUrl, type AuditLog } from '../../audit/AuditLog.js';
import { ActionSafetyGate, type SafetyGateDeps } from '../actions/ActionSafetyGate.js';
import { LoopGuard } from '../actions/LoopGuard.js';
import { GuideController } from '../guide/GuideController.js';
import { ObservationTracker } from '../perception/ObservationTracker.js';
import { SharedAccount } from './sharedAccount.js';

export interface GuardBundleDeps extends Pick<SafetyGateDeps, 'siteEvidence' | 'onSiteRiskHalt'> {
  audit?: AuditLog;
  state: ConstructorParameters<typeof SharedAccount>[0] & { signIns?: { offered(page: Page, ref?: string): boolean }; asking?: Map<number, number> };
  getSafetyConfig: () => SafetyOptions | undefined;
  getSafetyPolicy: () => ActionSafetyPolicy;
  getRiskDiscriminator?: () => RiskDiscriminator | undefined;
}

/** What a person interrupts; engine shards get the same (#175: with the cause, which a call that is refused later names). */
export interface CancelScope { pageId?: number; taskId?: string; all?: boolean; reason: string; by?: ControlCause }

/**
 * Cohesive sibling collaborator mounted on BrowserRuntime so RuntimeState stays under the 600-line ceiling.
 */
export class ActionGuardBundle {
  readonly aborts = new AbortRegistry();
  readonly observation = new ObservationTracker();
  readonly loopGuard: LoopGuard;
  readonly safetyGate: ActionSafetyGate;
  readonly guide: GuideController;
  /** What tasks with the same account hold and changed (#187). */
  readonly shared: SharedAccount;
  private confirmPort?: ConfirmPort;
  /** A place of its own where the person can answer (the pill of the desktop window), beside those the confirm port has. */
  confirmSurface?: ConfirmPort;
  /** That surface can be seen from now on (app/safetySurface.ts). */
  surfaceShown?: () => void;
  private guidePort?: GuideOverlayPort;
  private cancelShardHook?: (scope: CancelScope) => void;

  constructor(private readonly deps: GuardBundleDeps) {
    const resolvedConfig = (): Required<SafetyOptions> => ({ ...DEFAULT_SAFETY, ...(this.deps.getSafetyConfig() ?? {}) });
    this.loopGuard = new LoopGuard(resolvedConfig);
    this.safetyGate = new ActionSafetyGate({
      getSafetyConfig: resolvedConfig,
      getPolicy: () => this.deps.getSafetyPolicy(),
      getRiskDiscriminator: () => this.deps.getRiskDiscriminator?.(),
      observation: this.observation,
      getConfirmPort: () => this.confirmPort,
      isProtectedLoginRef: (page, ref) => deps.state.signIns?.offered(page, ref) ?? false,
      siteEvidence: deps.siteEvidence,
      onSiteRiskHalt: deps.onSiteRiskHalt,
      aborts: this.aborts,
      asking: id => {
        const { asking } = deps.state;
        if (!asking) return () => undefined;
        asking.set(id, (asking.get(id) ?? 0) + 1);
        return () => { const left = asking.get(id)! - 1; if (left > 0) asking.set(id, left); else asking.delete(id); };
      },
      onConfirm: ({ pageId, url, ...detail }) => deps.audit?.record({ pageId, action: 'safety.confirm', status: detail.decision === 'allow' ? 'success' : 'info', durationMs: detail.waitedMs, detail: { url: redactUrl(url), ...detail } })
    });
    this.guide = new GuideController(() => this.guidePort);
    this.shared = new SharedAccount(deps.state, (pageId, ref) => this.observation.frameOf(pageId, ref));
  }

  setConfirmPort(port?: ConfirmPort): void {
    this.confirmPort = port;
  }

  setGuidePort(port?: GuideOverlayPort): void {
    this.guidePort = port;
  }

  setShardCancelHook(hook?: (scope: CancelScope) => void): void {
    this.cancelShardHook = hook;
  }

  interruptPage(pageId: number, reason = 'Operator took over page.', by: ControlCause = 'tab_takeover'): number {
    this.loopGuard.resetPage(pageId);
    const local = this.aborts.abortPage(pageId, reason, by);
    this.cancelShardHook?.({ pageId, reason, by });
    return local;
  }

  interruptTask(taskId: string, reason = 'Operator stopped or took over task.', by: ControlCause = 'task_takeover'): number {
    const local = this.aborts.abortTask(taskId, reason, by);
    this.cancelShardHook?.({ taskId, reason, by });
    return local;
  }

  interruptAll(reason = 'Operator paused or interrupted all AI actions.', by: ControlCause = 'emergency_stop'): number {
    const local = this.aborts.abortAll(reason, by);
    this.cancelShardHook?.({ all: true, reason, by });
    return local;
  }

  forgetPage(pageId: number): void {
    this.aborts.forgetPage(pageId);
    this.observation.forgetPage(pageId);
    this.loopGuard.resetPage(pageId);
    this.guide.forgetPage(pageId);
  }

  status(sessionKey?: string, pageId?: number): {
    mode: string;
    confirmAvailable: boolean;
    loopStreak: number;
    activeInFlight: number;
  } {
    return {
      mode: this.safetyGate.mode(),
      confirmAvailable: this.safetyGate.confirmAvailable(),
      loopStreak: pageId !== undefined ? this.loopGuard.streakOf(this.loopGuard.bucketKey(sessionKey, pageId)) : 0,
      activeInFlight: this.aborts.activeCount()
    };
  }
}
