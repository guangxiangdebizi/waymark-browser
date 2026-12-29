import { setTimeout as sleep } from 'node:timers/promises';
import type { ElementHandle, Frame, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { checkCover } from '../perception/aimPoint.js';
import { DEEP_DOM_SOURCE, DEEP_TEXT_SOURCE } from '../perception/deepDom.js';
import { evalInIsolatedWorld, resolveIsolatedTarget, type TargetQuery } from '../perception/isolatedTarget.js';
import { UPLOAD_SLOT_SOURCE } from '../perception/uploadSlots.js';
import { VISIBLE_SOURCE } from '../perception/visibility.js';
import { acceptScore } from './fileTypes.js';

export type ResolvedUploadTarget =
  | { kind: 'input'; frame: Frame; index: number; label: string }
  | { kind: 'click'; x: number; y: number; label: string };

interface FileInputHit {
  /** Place among all file inputs of the document, open shadow roots included (FILE_INPUTS_SOURCE). */
  docIndex: number;
  label: string;
  /** What tells it from the other inputs of the same upload box, see uploadMarks. */
  mark?: string;
  accept: string;
  exactHit: boolean;
}

const FILE_INPUTS_SOURCE = `deepAll(document, el => el.matches('input[type="file" i]'))`;

function buildFileProbeExpression(query: TargetQuery): string {
  return `(() => {
    const Q = ${JSON.stringify(query)};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    ${DEEP_DOM_SOURCE}
    ${DEEP_TEXT_SOURCE}
    ${VISIBLE_SOURCE}
    ${UPLOAD_SLOT_SOURCE}
    const allInputs = ${FILE_INPUTS_SOURCE}, marks = uploadMarks(allInputs);
    const wantedText = norm(Q.name || Q.text || '').toLowerCase();
    const wantedRole = Q.role ? String(Q.role).toLowerCase() : '';
    const hits = [];
    for (let docIndex = 0; docIndex < allInputs.length; docIndex++) {
      const el = allInputs[docIndex];
      const host = uploadHostOf(el);
      if (!host) continue;
      if (wantedRole && wantedRole !== 'file' && wantedRole !== 'input') {
        if (!closestDeep(el, '[role=' + JSON.stringify(wantedRole) + ']') && !(wantedRole === 'button' && closestDeep(el, 'button'))) continue;
      }
      if (Q.selector) {
        let selOk = false;
        try { selOk = Boolean(closestDeep(el, Q.selector)) || Array.from(el.labels || []).some(l => l.matches(Q.selector)); } catch { selOk = false; }
        if (!selOk) continue;
      }
      const strings = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('name'),
        ...(el.labels ? Array.from(el.labels).map(l => deepText(l) || l.textContent) : []),
        el.closest('label')?.innerText,
        host.getAttribute('aria-label'),
        deepText(host) || host.textContent
      ].map(norm).filter(Boolean);
      const label = strings[0] || '';
      let exactHit = !wantedText;
      if (wantedText) {
        exactHit = strings.some(s => s.toLowerCase() === wantedText);
        if (!exactHit && (Q.exact || !strings.some(s => s.toLowerCase().includes(wantedText)))) continue;
      }
      hits.push({ docIndex, label: label.slice(0, 120), mark: marks.get(el), accept: el.getAttribute('accept') || '', exactHit });
    }
    const exacts = hits.filter(h => h.exactHit);
    return exacts.length ? exacts : hits;
  })()`;
}

/** The file input at `index` of a frame, by the order the probe counted in. */
export async function fileInputAt(frame: Frame, index: number): Promise<ElementHandle<HTMLInputElement>> {
  const handle = await frame.evaluateHandle(`(() => {${DEEP_DOM_SOURCE} return ${FILE_INPUTS_SOURCE}[${index}]; })()`);
  const element = handle.asElement();
  if (!element) throw new WaymarkError('TARGET_NOT_FOUND', 'The file input went away before the files were set. Take a new snapshot.');
  return element as ElementHandle<HTMLInputElement>;
}

async function probeOnce(page: Page, query: TargetQuery, files: string[], timeoutMs: number): Promise<ResolvedUploadTarget> {
  const { result: fileHits, frame } = await evalInIsolatedWorld<FileInputHit[]>(page, query.frame, buildFileProbeExpression(query));
  if (fileHits.length > 0) {
    // Of several inputs, the one whose accept suits the files is meant (#71); nth counts over all of them.
    const scores = fileHits.map(hit => acceptScore(hit.accept, files)), best = Math.max(...scores) as 0 | 1 | 2;
    const index = query.nth ?? scores.indexOf(best), tied = scores.filter(score => score === best).length;
    if (query.nth === undefined && tied > 1) {
      throw new WaymarkError('AMBIGUOUS_TARGET', `Upload target matched ${tied} file inputs that suit the files equally; pass nth (0-based) or a narrower selector/ref.`, {
        query,
        candidates: fileHits.map((hit, nth) => ({ nth, docIndex: hit.docIndex, label: hit.label, ...(hit.mark ? { mark: hit.mark } : {}), ...(hit.accept ? { accept: hit.accept } : {}) })).filter((_hit, nth) => scores[nth] === best).slice(0, 5)
      });
    }
    if (index < 0 || index >= fileHits.length) {
      throw new WaymarkError('TARGET_NOT_FOUND', `Upload match index nth=${index} out of range (found ${fileHits.length}).`, { query, found: fileHits.length });
    }
    const picked = fileHits[index];
    return { kind: 'input', frame, index: picked.docIndex, label: picked.label };
  }
  const hit = await resolveIsolatedTarget(page, query, timeoutMs);
  checkCover(hit.aim);
  return { kind: 'click', x: hit.x, y: hit.y, label: hit.label };
}

/**
 * Resolve an upload target query without mutating page DOM attributes (#45): prefers direct `<input type="file">`
 * inside active upload containers (including display:none styled inputs), and falls back to clickable upload triggers.
 * `files` are the names of the files to upload, which decide between inputs that accept different types.
 */
export async function resolveUploadTarget(page: Page, query: TargetQuery, files: string[], timeoutMs = 5000): Promise<ResolvedUploadTarget> {
  const budget = timeoutMs >= 400 ? Math.min(timeoutMs, 1200) : 0;
  const deadline = Date.now() + budget;
  for (;;) {
    try {
      return await probeOnce(page, query, files, timeoutMs);
    } catch (error) {
      if (!(error instanceof WaymarkError) || error.code !== 'TARGET_NOT_FOUND' || Date.now() >= deadline) throw error;
      await sleep(100);
    }
  }
}
