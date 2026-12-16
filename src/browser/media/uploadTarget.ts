import { setTimeout as sleep } from 'node:timers/promises';
import type { Frame, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { evalInIsolatedWorld, resolveIsolatedTarget, type TargetQuery } from '../perception/isolatedTarget.js';

export type ResolvedUploadTarget =
  | { kind: 'input'; frame: Frame; index: number; label: string }
  | { kind: 'click'; x: number; y: number; label: string };

interface FileInputHit {
  docIndex: number;
  label: string;
  exactHit: boolean;
}

function buildFileProbeExpression(query: TargetQuery): string {
  const qJson = JSON.stringify(query);
  return `(() => {
    const Q = ${qJson};
    const norm = s => String(s || '').replace(/\\s+/g, ' ').trim();
    const isVis = el => {
      if (!el || el.nodeType !== 1) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) <= 0.05) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const hasActiveHost = input => {
      if (input.disabled || input.getAttribute('aria-disabled') === 'true') return null;
      if (isVis(input)) return input;
      const lbl = (input.labels && input.labels[0]) || input.closest('label');
      if (lbl && isVis(lbl)) return lbl;
      let p = input.parentElement;
      for (let d = 0; p && p !== document.body && p !== document.documentElement && d < 5; d++) {
        if (p.hasAttribute('hidden') || p.getAttribute('aria-hidden') === 'true') return null;
        if (isVis(p)) return p;
        p = p.parentElement;
      }
      return null;
    };
    const allInputs = Array.from(document.querySelectorAll('input[type="file"]'));
    const wantedText = norm(Q.name || Q.text || '').toLowerCase();
    const wantedRole = Q.role ? String(Q.role).toLowerCase() : '';
    const hits = [];
    for (let docIndex = 0; docIndex < allInputs.length; docIndex++) {
      const el = allInputs[docIndex];
      const host = hasActiveHost(el);
      if (!host) continue;
      if (wantedRole && wantedRole !== 'file' && wantedRole !== 'input') {
        if (!el.closest('[role=' + JSON.stringify(wantedRole) + ']') && !(wantedRole === 'button' && el.closest('button'))) continue;
      }
      if (Q.selector) {
        let selOk = false;
        try { selOk = el.matches(Q.selector) || Boolean(el.closest(Q.selector)) || Array.from(el.labels || []).some(l => l.matches(Q.selector)); } catch { selOk = false; }
        if (!selOk) continue;
      }
      const strings = [
        el.getAttribute('aria-label'),
        el.getAttribute('title'),
        el.getAttribute('name'),
        ...(el.labels ? Array.from(el.labels).map(l => l.innerText || l.textContent) : []),
        el.closest('label')?.innerText,
        host.getAttribute('aria-label'),
        host.innerText || host.textContent
      ].map(norm).filter(Boolean);
      const label = strings[0] || '';
      let exactHit = !wantedText;
      if (wantedText) {
        exactHit = strings.some(s => s.toLowerCase() === wantedText);
        if (!exactHit && (Q.exact || !strings.some(s => s.toLowerCase().includes(wantedText)))) continue;
      }
      hits.push({ docIndex, label: label.slice(0, 120), exactHit });
    }
    const exacts = hits.filter(h => h.exactHit);
    return exacts.length ? exacts : hits;
  })()`;
}

async function probeOnce(page: Page, query: TargetQuery, timeoutMs: number): Promise<ResolvedUploadTarget> {
  const { result: fileHits, frame } = await evalInIsolatedWorld<FileInputHit[]>(page, query.frame, buildFileProbeExpression(query));
  if (fileHits.length > 0) {
    const index = query.nth ?? 0;
    if (query.nth === undefined && fileHits.length > 1) {
      throw new WaymarkError('AMBIGUOUS_TARGET', `Upload target matched ${fileHits.length} file inputs; pass nth (0-based) or a narrower selector/ref.`, {
        query,
        candidates: fileHits.slice(0, 5).map((m, i) => ({ nth: i, docIndex: m.docIndex, label: m.label }))
      });
    }
    if (index < 0 || index >= fileHits.length) {
      throw new WaymarkError('TARGET_NOT_FOUND', `Upload match index nth=${index} out of range (found ${fileHits.length}).`, { query, found: fileHits.length });
    }
    const picked = fileHits[index];
    return { kind: 'input', frame, index: picked.docIndex, label: picked.label };
  }
  const hit = await resolveIsolatedTarget(page, query, timeoutMs);
  return { kind: 'click', x: hit.x, y: hit.y, label: hit.label };
}

/**
 * Resolve an upload target query without mutating page DOM attributes (#45): prefers direct `<input type="file">`
 * inside active upload containers (including display:none styled inputs), and falls back to clickable upload triggers.
 */
export async function resolveUploadTarget(page: Page, query: TargetQuery, timeoutMs = 5000): Promise<ResolvedUploadTarget> {
  const budget = timeoutMs >= 400 ? Math.min(timeoutMs, 1200) : 0;
  const deadline = Date.now() + budget;
  for (;;) {
    try {
      return await probeOnce(page, query, timeoutMs);
    } catch (error) {
      if (!(error instanceof WaymarkError) || error.code !== 'TARGET_NOT_FOUND' || Date.now() >= deadline) throw error;
      await sleep(100);
    }
  }
}
