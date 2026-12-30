import { appAddress } from '../core/appAddress.js';

/** One instance per tab. Permission callbacks alone do not identify who initiated a navigation. */
export class ExternalNavigation {
  private lastInput = -Infinity;
  private pending?: { url: string; expires: number };

  constructor(private readonly now = () => performance.now()) {}

  /** `agent`: the press is not a person's. It starts no program, and what a person pressed before it does not count for it (#497). */
  input(type: string, agent = false): void {
    if (/^(mouseUp|keyDown|rawKeyDown|touchEnd|gestureTap)$/.test(type)) this.lastInput = agent ? -Infinity : this.now();
  }

  navigation(url: string, direct: boolean): void {
    const target = appAddress(url);
    const expires = (direct ? this.now() : this.lastInput) + 5000;
    this.pending = target && this.now() < expires ? { url: target, expires } : undefined;
  }

  consume(url: string, handlerName: (url: string) => string): boolean {
    const permit = this.pending;
    if (!permit || permit.url !== appAddress(url)) return false;
    this.pending = undefined;
    if (this.now() >= permit.expires) return false;
    try { return Boolean(handlerName(url)); } catch { return false; }
  }
}
