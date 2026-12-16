import type { Page } from 'playwright-core';

export interface AgentPointerPosition {
  pageId: number;
  x: number;
  y: number;
  purpose: 'click' | 'hover' | 'ambient';
  updatedAt: string;
}

/**
 * Event-driven, zero-polling Agent pointer indicator.
 * Tracks latest coordinates in memory at zero CPU cost and, when enabled,
 * moves a fixed GPU-composited overlay dot via one-shot CSS transform transitions.
 */
export class AgentPointerOverlay {
  private positions = new Map<number, AgentPointerPosition>();
  private latest?: AgentPointerPosition;

  getState(pageId?: number): AgentPointerPosition | undefined {
    return pageId !== undefined ? this.positions.get(pageId) : this.latest;
  }

  forgetPage(pageId: number): void {
    this.positions.delete(pageId);
    if (this.latest?.pageId === pageId) this.latest = undefined;
  }

  async update(
    page: Page,
    pageId: number | undefined,
    x: number,
    y: number,
    purpose: 'click' | 'hover' | 'ambient',
    showInPage: boolean
  ): Promise<void> {
    const pos: AgentPointerPosition = {
      pageId: pageId ?? 0,
      x: Math.round(x),
      y: Math.round(y),
      purpose,
      updatedAt: new Date().toISOString()
    };
    if (pageId !== undefined) this.positions.set(pageId, pos);
    this.latest = pos;
    if (!showInPage || page.isClosed()) return;
    await page.evaluate(`(() => {
      if (!document.body) return;
      let dot = document.getElementById('waymark-agent-pointer');
      if (!dot) {
        dot = document.createElement('div');
        dot.id = 'waymark-agent-pointer';
        dot.setAttribute('aria-hidden', 'true');
        dot.style.cssText = 'position:fixed;left:0;top:0;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:50%;pointer-events:none;z-index:2147483647;background:rgba(79,70,229,0.75);box-shadow:0 0 0 3px rgba(255,255,255,0.85);transition:transform 90ms linear,opacity 220ms ease;opacity:0;';
        document.body.appendChild(dot);
      }
      dot.style.opacity = ${purpose === 'ambient' ? '0.45' : '0.92'};
      dot.style.transform = 'translate3d(${pos.x}px, ${pos.y}px, 0)';
    })()`).catch(() => undefined);
  }
}
