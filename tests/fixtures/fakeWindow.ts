/** A window as Electron has it, as far as windowPresence.ts and sharedWindow.ts need one. */
export class FakeWindow {
  did: string[] = []; visible = false; minimized = false; full = false; maximized = false; destroyed = false;
  bounds = { x: 100, y: 100, width: 1440, height: 920 };
  private readonly heard: Array<{ event: string; run: () => void; once: boolean }> = [];
  private emit(event: string) { for (const item of [...this.heard]) if (item.event === event) { if (item.once) this.heard.splice(this.heard.indexOf(item), 1); item.run(); } }
  private act(name: string) { this.did.push(name); }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible && !this.minimized; }
  isMinimized() { return this.minimized; }
  isFullScreen() { return this.full; }
  isMaximized() { return this.maximized; }
  show() { this.visible = true; this.act('show'); }
  showInactive() { this.visible = true; this.act('showInactive'); }
  minimize() { this.visible = this.minimized = true; this.act('minimize'); }
  restore() { this.minimized = false; this.act('restore'); }
  focus() { this.act('focus'); }
  moveTop() { this.act('moveTop'); }
  maximize() { this.visible = this.maximized = true; this.act('maximize'); this.emit('maximize'); }
  unmaximize() { this.maximized = false; this.act('unmaximize'); this.emit('unmaximize'); }
  setBounds(bounds: typeof this.bounds) { this.bounds = { ...bounds }; this.act('setBounds'); this.emit('move'); }
  getNormalBounds() { return { ...this.bounds }; }
  getBounds() { return { ...this.bounds }; }
  on(event: string, run: () => void) { this.heard.push({ event, run, once: false }); }
  once(event: string, run: () => void) { this.heard.push({ event, run, once: true }); }
  setFullScreen(on: boolean) { this.full = on; this.emit(on ? 'enter-full-screen' : 'leave-full-screen'); }
  /** What offDesktop.ts does with it: it is there for Chromium, and Windows hides it. */
  readonly away = { put: () => { this.visible = this.minimized = false; this.act('put away'); }, release: () => { this.act('released'); } };
}
