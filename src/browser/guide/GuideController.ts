import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';
import type { GuideAnnotation, GuideOverlayPort, GuideShapeKind } from '../../core/guideTypes.js';
import type { TargetBox } from '../../core/safetyTypes.js';
import { evalInIsolatedWorld } from '../perception/isolatedTarget.js';

const MAX_ANNOTATIONS_PER_PAGE = 16;
const DEFAULT_TTL_MS = 20_000;

/**
 * Manages non-mutating visual guide annotations per page.
 * Tier-1: Desktop Electron transparent click-through overlay (0 DOM mutations, excluded from screenshots).
 * Tier-2: Explicit opt-in closed ShadowRoot fallback on headless/external engines (auto-hidden during screenshots).
 */
export class GuideController {
  private boards = new Map<number, GuideAnnotation[]>();
  private fallbackPages = new WeakSet<Page>();

  constructor(private readonly getPort: () => GuideOverlayPort | undefined) {}

  list(pageId: number): GuideAnnotation[] {
    const now = Date.now();
    const current = (this.boards.get(pageId) ?? []).filter(a => !a.expiresAt || a.expiresAt > now);
    this.boards.set(pageId, current);
    return current;
  }

  async annotate(
    page: Page,
    pageId: number,
    spec: { shape: GuideShapeKind; box?: TargetBox; from?: { x: number; y: number }; to?: { x: number; y: number }; label?: string; color?: string; ttlMs?: number }
  ): Promise<{ rendered: boolean; surface: 'desktop-overlay' | 'shadow-fallback' | 'metadata-only'; count: number; annotation?: GuideAnnotation }> {
    if (spec.shape === 'clear') {
      await this.clear(page, pageId);
      return { rendered: true, surface: this.getPort() ? 'desktop-overlay' : 'shadow-fallback', count: 0 };
    }
    const existing = this.list(pageId);
    const annotation: GuideAnnotation = {
      id: randomUUID().slice(0, 8),
      pageId,
      shape: spec.shape,
      box: spec.box,
      from: spec.from,
      to: spec.to,
      label: spec.label ? spec.label.slice(0, 120) : undefined,
      color: spec.color ?? '#0ea5e9',
      createdAt: new Date().toISOString(),
      expiresAt: Date.now() + Math.max(1000, Math.min(120_000, spec.ttlMs ?? DEFAULT_TTL_MS))
    };
    const next = [...existing.slice(-(MAX_ANNOTATIONS_PER_PAGE - 1)), annotation];
    this.boards.set(pageId, next);

    const port = this.getPort();
    if (port) {
      const rendered = await port.render(pageId, next);
      if (rendered) return { rendered: true, surface: 'desktop-overlay', count: next.length, annotation };
    }
    const rendered = await this.renderShadowFallback(page, next);
    return { rendered, surface: rendered ? 'shadow-fallback' : 'metadata-only', count: next.length, annotation };
  }

  async clear(page: Page | undefined, pageId: number): Promise<void> {
    this.boards.delete(pageId);
    await this.getPort()?.clear(pageId);
    if (page && !page.isClosed() && this.fallbackPages.has(page)) {
      await removeFallbackHost(page);
      this.fallbackPages.delete(page);
    }
  }

  forgetPage(pageId: number): void {
    if (this.boards.delete(pageId)) void this.getPort()?.clear(pageId);
  }

  /** Hide any shadow-fallback guide/pointer elements before taking a screenshot and restore afterward. */
  async withFallbackHidden<T>(page: Page, work: () => Promise<T>): Promise<T> {
    if (page.isClosed()) return work();
    await toggleInternalHosts(page, true);
    try { return await work(); }
    finally { await toggleInternalHosts(page, false); }
  }

  private async renderShadowFallback(page: Page, annotations: GuideAnnotation[]): Promise<boolean> {
    if (page.isClosed()) return false;
    try {
      await evalInIsolatedWorld(page, undefined, buildShadowRenderExpr(annotations));
      this.fallbackPages.add(page);
      return true;
    } catch {
      return false;
    }
  }
}

async function removeFallbackHost(page: Page): Promise<void> {
  await evalInIsolatedWorld(page, undefined, `(() => { const h = document.getElementById('waymark-guide-host'); if (h) h.remove(); })()`).catch(() => undefined);
}

async function toggleInternalHosts(page: Page, hidden: boolean): Promise<void> {
  const vis = hidden ? 'hidden' : 'visible';
  await evalInIsolatedWorld(
    page,
    undefined,
    `(() => {
      for (const id of ['waymark-guide-host', 'waymark-agent-pointer']) {
        const el = document.getElementById(id);
        if (el) el.style.visibility = '${vis}';
      }
    })()`
  ).catch(() => undefined);
}

function buildShadowRenderExpr(annotations: GuideAnnotation[]): string {
  const json = JSON.stringify(annotations);
  return `(() => {
    if (!document.body) return false;
    let host = document.getElementById('waymark-guide-host');
    if (!host) {
      host = document.createElement('div');
      host.id = 'waymark-guide-host';
      host.setAttribute('data-waymark-internal', 'guide');
      host.setAttribute('aria-hidden', 'true');
      host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
      document.body.appendChild(host);
    }
    const root = host.shadowRoot || host.attachShadow({ mode: 'open' });
    root.innerHTML = '';
    const items = ${json};
    for (const a of items) {
      const c = a.color || '#0ea5e9';
      if (a.box) {
        const el = document.createElement('div');
        el.style.cssText = 'position:fixed;box-sizing:border-box;pointer-events:none;border:2px solid ' + c + ';background:rgba(14,165,233,0.12);border-radius:' + (a.shape === 'ring' ? '999px' : '6px') + ';left:' + a.box.x + 'px;top:' + a.box.y + 'px;width:' + Math.max(8, a.box.width) + 'px;height:' + Math.max(8, a.box.height) + 'px;';
        root.appendChild(el);
      }
      if (a.label) {
        const tag = document.createElement('div');
        const lx = a.box ? a.box.x : (a.to ? a.to.x : 16);
        const ly = a.box ? Math.max(6, a.box.y - 28) : (a.to ? a.to.y : 16);
        tag.textContent = a.label;
        tag.style.cssText = 'position:fixed;pointer-events:none;font:600 12px/1.3 -apple-system,Segoe UI,sans-serif;background:#0f172a;color:#f8fafc;border:1px solid ' + c + ';border-radius:6px;padding:3px 8px;left:' + lx + 'px;top:' + ly + 'px;max-width:260px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-shadow:0 4px 12px rgba(0,0,0,0.35);';
        root.appendChild(tag);
      }
    }
    return true;
  })()`;
}
