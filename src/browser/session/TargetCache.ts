import type { Page } from 'playwright-core';

export class TargetCache {
  private readonly ids = new WeakMap<Page, Promise<string | undefined>>();

  constructor(private readonly observe: (ms: number) => void) {}

  get(page: Page): Promise<string | undefined> {
    const known = this.ids.get(page);
    if (known) return known;
    const result = this.lookup(page).catch(() => { this.ids.delete(page); return undefined; });
    this.ids.set(page, result);
    return result;
  }

  private async lookup(page: Page) {
    const cdp = await page.context().newCDPSession(page);
    const sent = performance.now();
    try {
      const info = await cdp.send('Target.getTargetInfo');
      this.observe(performance.now() - sent);
      return info.targetInfo.targetId;
    } finally { await cdp.detach().catch(() => undefined); }
  }
}
