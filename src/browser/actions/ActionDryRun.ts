import type { Page } from 'playwright-core';
import type { GuideController } from '../guide/GuideController.js';
import type { ObservationTracker } from '../perception/ObservationTracker.js';
import type { ActOn } from '../session/actTypes.js';
import type { ActionSafetyGate } from './ActionSafetyGate.js';
import { documentIdOf } from './documentIdentity.js';
import type { LoopGuard } from './LoopGuard.js';

export interface DryRunDeps {
  observation: ObservationTracker;
  loopGuard: LoopGuard;
  safetyGate: ActionSafetyGate;
  guide: GuideController;
}

/**
 * Zero-side-effect dry-run preview: resolves target in IsolatedWorld, checks snapshot lock,
 * peeks LoopGuard, evaluates 4-tier ActionSafetyGate, and optionally flashes a guide preview box.
 * Never scrolls, mutates DOM, paces, writes audit/screenshots, engages inputShield, or advances counters.
 */
export async function executeDryRun(
  deps: DryRunDeps,
  page: Page,
  pageId: number,
  input: ActOn,
  meta: { sessionKey?: string; title?: string; echo: Record<string, unknown> }
): Promise<Record<string, unknown>> {
  deps.observation.checkExpectedSnapshot(meta.sessionKey, pageId, input.ifSnapshot, page.url());
  const { assessment, facts } = await deps.safetyGate.evaluate(page, input, { title: meta.title });
  const bucket = deps.loopGuard.bucketKey(meta.sessionKey, pageId);
  const sig = deps.loopGuard.signatureOf(input);
  const loopCheck = deps.loopGuard.peek(bucket, sig, await documentIdOf(page));
  const obs = deps.observation.get(pageId);

  let previewRendered = false;
  if (facts.found && facts.box && facts.box.width > 0 && facts.box.height > 0) {
    const color = assessment.verdict === 'deny' ? '#ef4444' : assessment.verdict === 'confirm' ? '#f59e0b' : '#22c55e';
    const preview = await deps.guide.annotate(page, pageId, {
      shape: 'box',
      box: facts.box,
      label: `DRY-RUN [${assessment.verdict.toUpperCase()}]: ${assessment.summary}`,
      color,
      ttlMs: 5000
    });
    previewRendered = preview.rendered;
  }

  return {
    ok: true,
    dryRun: true,
    ...(input.kind === 'click' ? { button: input.button ?? 'left' } : {}),
    ...meta.echo,
    wouldVerdict: assessment.verdict,
    assessment,
    target: {
      found: facts.found,
      ref: facts.ref,
      role: facts.role,
      name: facts.visibleText || facts.name || facts.ariaLabel,
      box: facts.box,
      occluded: facts.occluded,
      labelMismatch: facts.labelMismatch
    },
    loopCheck,
    observation: obs ? { rev: obs.rev, snapshotId: obs.snapshotId, documentId: obs.documentId, url: obs.url } : undefined,
    previewRendered
  };
}
