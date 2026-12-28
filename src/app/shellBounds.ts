/**
 * Desktop shell view-bounds state machine (issue #93):
 * Win32/Chromium drops setBounds() calls made while a WebContentsView is hidden, so hidden tabs are only marked stale
 * during layout() and unconditionally receive fresh bounds immediately after setVisible(true) in activate().
 */

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BoundedView {
  setBounds(bounds: RectBounds): void;
  setVisible(visible: boolean): void;
}

export class ShellBoundsController {
  readonly staleBounds = new Set<number>();

  layoutViews(
    views: Iterable<[number, BoundedView]>,
    activeId: number,
    overlayOpen: boolean,
    isWindowed: (id: number) => boolean,
    boundsFor: (id: number) => RectBounds
  ): void {
    for (const [id, view] of views) {
      if (isWindowed(id)) continue;
      if (id === activeId && !overlayOpen) {
        view.setBounds(boundsFor(id));
        this.staleBounds.delete(id);
      } else {
        this.staleBounds.add(id);
      }
    }
  }

  /** Show the view first, then apply bounds unconditionally so the native surface adopts the latest insets/size. */
  activateView(id: number, view: BoundedView, overlayOpen: boolean, boundsFor: (id: number) => RectBounds): boolean {
    if (!overlayOpen) {
      view.setVisible(true);
      view.setBounds(boundsFor(id));
      this.staleBounds.delete(id);
      return true;
    }
    view.setVisible(false);
    this.staleBounds.add(id);
    return false;
  }

  markStale(id: number): void { this.staleBounds.add(id); }
  delete(id: number): void { this.staleBounds.delete(id); }
}
