/**
 * Detects an intentional double-Escape tap (ignoring OS key auto-repeat) within a bounded window
 * so single Escape keeps its normal focus/modal semantics while double-Escape halts AI immediately.
 */
export class DoubleEscapeDetector {
  private lastAt = 0;

  constructor(private readonly windowMs = 350, private readonly now: () => number = () => Date.now()) {}

  handle(input: { type?: string; key?: string; isAutoRepeat?: boolean }): boolean {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return false;
    if (input.key !== 'Escape') {
      this.lastAt = 0;
      return false;
    }
    const ts = this.now();
    if (this.lastAt > 0 && ts - this.lastAt <= this.windowMs) {
      this.lastAt = 0;
      return true;
    }
    this.lastAt = ts;
    return false;
  }

  reset(): void {
    this.lastAt = 0;
  }
}
