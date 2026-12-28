import { pageInput } from './input/device.js';
import { deliverScroll } from './input/scroll.js';
import type { ScrollModel } from '../capabilities/providers/scrollPlan.js';
import type { Page } from 'playwright-core';
import type { AuditLog } from '../audit/AuditLog.js';
import { liveConsole } from './idle/liveConsole.js';
import { isProtectedSite } from '../core/idleSettings.js';
import type { CapabilityManifest, IdleOptions, IdlePlanner, IdleScene, IdleStep, PointerActor, Rect } from '../core/options.js';
import { DEEP_DOM_SOURCE } from './perception/deepDom.js';
import { evalInRefWorld, LIVE_REFS_SOURCE, REGISTRY_SOURCE } from './perception/refWorld.js';
export type { IdleOptions, IdlePlanner, IdleScene, IdleStep, Rect };

/**
 * What an idle planner sees while the agent is thinking. Like pointer models, planners never receive the page:
 * Waymark describes it (safe spots, text, new elements, links that can be visited and come back from), runs the
 * steps through its own input pipeline, checks each one again before running it, and undoes them before the agent's
 * next call.
 */
/** What the runtime tells the controller about a page. */
export interface IdleHost {
  target(): { id: number; page: Page } | undefined;
  busy(pageId: number): boolean;
  guard(pageId: number): void;
  actor(): PointerActor;
  scroll?(): ScrollModel | undefined;
  planner(): IdlePlanner;
  sinceAgentMs(pageId: number): number;
  /** Refs the agent was shown as new in its last result. */
  fresh(pageId: number): string[];
  /** The page must not be left: it shows a form result, the agent is waiting on it, or an earlier return failed. */
  pinned(pageId: number): string | undefined;
  /** The agent has changed something in the document on show, which a visit might not bring back. */
  acted(pageId: number): boolean;
  /** What the agent's last actions opened above the page is still there, or nobody has looked yet. */
  open?(pageId: number, page: Page): Promise<boolean>;
  /** An idle visit could not bring the page back intact; never visit from this origin again in this session. */
  unrestorable(pageId: number, origin: string, reason: string): void;
  /** Refs of the main document, which must still resolve after a visit that returns to the same document. */
  refs(pageId: number): string[];
}

/** After this the tick is told to stop (abort) and undo; it is never abandoned while it may still change the page. */
const TICK_LIMIT_MS = 20000;
const STEP_LIMIT_MS = 2000;
export const IDLE_ACTION_BUDGET_MS = { move: 2000, pause: 3000, scroll: 3000, click: 2000, visit: 10000 } as const;
const MAX_STEPS = 16;
const VISIT_EVERY_MS = 45000;

/** Pages that are part of a flow (checkout, applications, sign-in, appointments) are never left by idle behaviour. */
const SENSITIVE = /checkout|payment|\/pay\b|billing|\/order|\/cart|basket|visa|consular|ceac|\/apply|application|appointment|booking|reserv|\/login|signin|sign-in|sign_in|\/auth|oauth|sso|password|verify|captcha|bank|transfer|exam|survey|\/submit|wizard|\/step/i;
/**
 * Is (x, y) page background, safe for an idle click? The point and every layer under it must be free of anything that
 * reacts: interactive elements and ARIA widgets, a pointer cursor, navigation attributes, and card-like boxes, because
 * SPA cards open on a click anywhere inside them through listeners the DOM does not show (issue #8: search result cards).
 * A box smaller than half the view that holds a link, button or image counts as a card. Plain text and empty areas of
 * the page itself pass. Exported (as page source) so a real-browser test checks the same rule.
 */
export const SAFE_POINT = `((x, y) => {
  const INTERACTIVE = 'a,button,input,textarea,select,option,label,summary,details,video,audio,iframe,canvas,embed,object,[onclick],[onmousedown],[onmouseup],[tabindex],[contenteditable]:not([contenteditable="false" i]),[draggable="true"]';
  const STRUCTURAL = ['main', 'region', 'document', 'presentation', 'none', 'contentinfo', 'complementary', 'generic', 'paragraph', 'heading', 'separator'];
  const NAVIGATES = ['href', 'data-href', 'data-url', 'data-link', 'data-route', 'data-jump', 'data-target', 'data-src'];
  const CARD_CLASS = /card|cover|thumb|note|feed|tile|item|goods|product|poster|banner|swiper|slide|avatar|video/i;
  const width = window.innerWidth, height = window.innerHeight;
  const stack = document.elementsFromPoint(x, y);
  const top = stack[0];
  if (!top) return false;
  if (/^(img|picture|video|canvas|svg|path|use|image)$/i.test(top.tagName)) return false;
  for (const layer of stack) {
    if (layer === document.body || layer === document.documentElement) break;
    for (let el = layer; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.matches(INTERACTIVE)) return false;
      const role = el.getAttribute('role');
      if (role && !STRUCTURAL.includes(role)) return false;
      if (NAVIGATES.some(name => el.hasAttribute(name))) return false;
      const style = getComputedStyle(el);
      if (style.cursor === 'pointer') return false;
      if (CARD_CLASS.test(el.getAttribute('class') || '')) return false;
      const r = el.getBoundingClientRect();
      if ((style.position === 'fixed' || style.position === 'absolute') && r.width * r.height > width * height * 0.6) return false;
      if (r.width * r.height < width * height * 0.5 && el.querySelector('a[href],button,img,picture,video,[role="link"],[role="button"]')) return false;
    }
  }
  return getComputedStyle(top).cursor !== 'pointer';
})`;

const RISKY_LINK = /logout|log out|sign ?out|delete|remove|cancel|unsubscribe|buy|order|pay|checkout|cart|submit|confirm|apply|download|退出|注销|删除|移除|取消|退订|购买|支付|下单|提交|确认|申请|下载/i;

export class IdleController {
  private timer?: NodeJS.Timeout;
  private enabled = false;
  /** The running tick, undo included. Cleared only once it has really finished, never by a timer. */
  private current?: Promise<void>;
  private abort?: AbortController;
  private lastVisit = new Map<number, number>();
  private moving = false;
  /** Pages an idle visit could not bring back as the agent left them; reported with the agent's next result. */
  private notices = new Map<number, IdleNotice>();

  constructor(private options: IdleOptions, private host: IdleHost, private audit: AuditLog) {}

  start(): void { if (!this.enabled) { this.enabled = true; this.schedule(); } }
  stop(): void { this.enabled = false; if (this.timer) clearTimeout(this.timer); this.timer = undefined; this.abort?.abort('stop'); }
  state(): { enabled: boolean; moving: boolean } { return { enabled: this.enabled, moving: this.moving }; }
  /** What idle behaviour left different on a page since the agent last saw it (once; undefined when nothing). */
  takeNotice(pageId: number): IdleNotice | undefined { const notice = this.notices.get(pageId); this.notices.delete(pageId); return notice; }

  /**
   * The agent is about to act: stop whatever idle behaviour is running and wait until it has finished undoing itself.
   * There is no cap here: every step of a tick is bounded (STEP_LIMIT_MS), so the wait always ends, and returning early
   * would let the undo run beside the agent's own step and overwrite it (issue #8).
   */
  async yield(): Promise<void> {
    this.abort?.abort('yield');
    while (this.current) await this.current;
  }

  private schedule(): void {
    if (!this.enabled) return;
    const pause = integer(this.options.minPauseMs, this.options.maxPauseMs);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const abort = this.abort = new AbortController();
      // The watchdog only tells the tick to stop: the tick still undoes what it did, and the next one waits for that.
      const watchdog = setTimeout(() => abort.abort('watchdog'), TICK_LIMIT_MS);
      watchdog.unref?.();
      const run: Promise<void> = this.tick(abort).catch(() => undefined).finally(() => {
        clearTimeout(watchdog);
        if (this.current === run) this.current = undefined;
        if (this.abort === abort) this.abort = undefined;
        this.schedule();
      });
      this.current = run;
    }, pause);
    // Idle behaviour never keeps the process alive on its own.
    this.timer.unref?.();
  }

  private async tick(abort: AbortController): Promise<void> {
    const signal = abort.signal;
    const target = this.host.target();
    if (signal.aborted || !target || target.page.isClosed() || this.host.busy(target.id) || !/^(https?|file):/.test(target.page.url())) return;
    try { this.host.guard(target.id); } catch { return; }
    const { id, page } = target;
    if (!await this.readyForTick(id, page, signal)) return;
    // One page operation: cut off after STEP_LIMIT_MS; a step that does not answer stops the tick (abort) and the undo runs.
    let stepDeadline = 0;
    const step = <T>(work: Promise<T>, ms = STEP_LIMIT_MS) => within(work, stepDeadline ? Math.max(0, stepDeadline - Date.now()) : ms, abort);
    const planner = this.host.planner();
    const actor = this.host.actor();
    const before = { url: page.url(), title: await within(page.title(), STEP_LIMIT_MS).catch(() => '') };
    // Steps that began acting and steps that finished; preparation alone does not count.
    const started: IdleStep['type'][] = [];
    const done: IdleStep['type'][] = [];
    let planned = 0;
    let reachedIndex: number | null = null;
    // The started step that has not finished yet; set while it runs, so a cut-off can name it.
    let running: IdleStep['type'] | undefined;
    // The step whose preparation was under way (not started) when the tick ended, for the debug line only.
    let preparing: IdleStep['type'] | undefined;
    let cut: IdleCutReason | undefined;
    let visit: Visit | undefined;
    let visited: string | undefined;
    let scrolled = 0;
    let status: 'info' | 'warning' = 'info';
    let visibility = 'unknown';
    let failure: string | undefined;
    // Only clicks known to have landed: the pointer finished without being stopped, or the page navigated.
    let clicked = false;
    const begin = (type: IdleStep['type'], index: number) => { preparing = undefined; running = type; started.push(type); reachedIndex = index; };
    const reason = (error?: unknown) => cutReason(signal, error);
    // The page is no longer idle behaviour's: an agent call holds it, or the user paused automation.
    const taken = () => { if (this.host.busy(id)) return true; try { this.host.guard(id); return false; } catch { return true; } };
    // Where idle behaviour itself left the page: any other address at undo time means someone else navigated.
    const settle = async () => {
      try { await step(page.waitForLoadState('domcontentloaded', { timeout: 3000 })); }
      catch (error) { if (error instanceof IdleBudgetError) throw error; }
      finally { visited = page.url(); }
    };
    this.moving = true;
    try {
      const scene = await step(this.scene(id, page));
      if (!scene || signal.aborted) return;
      visibility = scene.visibility;
      const plannedSteps = validate(await step(Promise.resolve(planner.plan(scene.scene))), scene.scene);
      const steps = pageInput(page) === 'touch' ? plannedSteps.filter(s => s.type === 'scroll' || s.type === 'pause') : plannedSteps;
      planned = steps.length;
      for (const [index, next] of steps.entries()) {
        if (signal.aborted || page.isClosed() || taken()) break;
        preparing = next.type;
        stepDeadline = Date.now() + IDLE_ACTION_BUDGET_MS[next.type];
        if (next.type === 'move') { begin('move', index); await step(actor.move({ page, x: next.x, y: next.y, signal }, 'ambient')); }
        else if (next.type === 'pause') { begin('pause', index); await sleep(next.ms, signal); }
        else if (next.type === 'scroll') {
          if (!scene.scene.allow.scroll) continue;
          begin('scroll', index);
          await step(deliverScroll(page, 0, next.dy, 'idle', this.host.scroll?.(), signal, dy => { scrolled += dy; }));
        } else if (next.type === 'click') {
          if (!scene.scene.allow.click || !await step(this.safeToClick(id, page, next.x, next.y))) continue;
          if (!scene.restore.token) await step(this.prepare(page, scene.restore));
          if (signal.aborted) break;
          begin('click', index);
          try { await step(actor.invoke({ page, x: next.x, y: next.y, signal })); if (!signal.aborted) clicked = true; }
          finally {
            // A click on page background that navigates anyway (an SPA card handler) is undone like a visit.
            if (page.url() !== before.url) { clicked = true; visit = { url: before.url, restore: scene.restore }; await settle(); }
          }
        } else if (next.type === 'visit') {
          if (visit || !scene.scene.allow.visit || Date.now() - (this.lastVisit.get(id) ?? 0) < VISIT_EVERY_MS) continue;
          const link = scene.links[next.link];
          if (!link) continue;
          const point = { x: link.x + link.width * (0.3 + Math.random() * 0.4), y: link.y + link.height * (0.3 + Math.random() * 0.4) };
          if (!await step(this.linkAt(id, page, point, link.href))) continue;
          this.lastVisit.set(id, Date.now());
          if (!scene.restore.token) await step(this.prepare(page, scene.restore));
          if (signal.aborted) break;
          begin('visit', index);
          try {
            await step(actor.invoke({ page, x: point.x, y: point.y, signal }));
            if (!signal.aborted) clicked = true;
            await step(page.waitForURL(url => url.href !== before.url, { timeout: 3000, waitUntil: 'domcontentloaded' })).catch(error => { if (error instanceof IdleBudgetError) throw error; });
          } finally {
            if (page.url() !== before.url) { clicked = true; visit = { url: before.url, restore: scene.restore }; await settle(); }
          }
          if (!visit) {
            // The link was clicked (or the click was stopped) but the page stayed: an attempt, not a finished visit.
            if (signal.aborted) { cut = reason(); break; }
            running = undefined;
            continue;
          }
          // Dwell like a person glancing at the page: the pointer drifts while it is open. If the page goes somewhere
          // else meanwhile, that was not idle behaviour: stop, and leave it there (see restore).
          const until = Date.now() + next.dwellMs;
          while (!signal.aborted && !page.isClosed() && Date.now() < until && page.url() === visited) {
            const size = page.viewportSize() ?? scene.scene.viewport;
            await step(actor.move({ page, x: 40 + Math.random() * Math.max(1, size.width - 80), y: 40 + Math.random() * Math.max(1, size.height - 80), signal }, 'ambient'));
            await step(sleep(integer(300, 900), signal));
          }
          if (!signal.aborted && (page.isClosed() || page.url() !== visited)) { cut = page.isClosed() ? 'closed' : 'navigated-away'; break; }
        }
        // A pointer step or pause that returned because the tick was stopped did not finish; a wheel turn that returned did.
        if (signal.aborted && next.type !== 'scroll') { cut = reason(); break; }
        done.push(next.type);
        running = undefined;
      }
    } catch (error) {
      // A navigation, a closed tab or a step that did not answer ends the behaviour; the undo below still runs.
      // Only a real error is a warning: a step's own budget, a yield, the watchdog or stop() are routine.
      cut = reason(error);
      if (cut === 'error') status = 'warning';
      failure = error instanceof Error ? error.message : String(error);
    }
    finally {
      await this.recordTickOutcome(id, page, { before, visit, visited, scrolled, status, cut, running, preparing, failure,
        started, stepsDone: done.length, planned, reachedIndex, clicked, signal, visibility, planner, actor });
    }
  }

  private async readyForTick(id: number, page: Page, signal: AbortSignal) {
    // The tick's first page query (issue #26): idle behaviour only runs on a fully loaded document. Still loading,
    // interactive, or no answer in time: one debug line, and neither the planner nor any input runs.
    let readyState = 'unknown';
    let readyError: string | undefined;
    try { readyState = String(await within(page.evaluate('document.readyState'), READY_LIMIT_MS)); }
    catch (error) { readyError = error instanceof Error ? error.message : String(error); }
    if (signal.aborted) return false;
    if (readyState !== 'complete') {
      this.audit.record({ pageId: id, action: 'idle.skip', status: 'debug', detail: { autonomous: true, reason: readyError ? 'ready state not read' : 'page still loading', pageReadyState: readyState, ...(readyError ? { error: readyError } : {}) } });
      return false;
    }
    if (signal.aborted || !await this.offLiveConsole(page, id)) return false;
    // A menu may close when the pointer moves off it, and then the agent's next call finds another page than it left.
    if (!await within(this.host.open?.(id, page) ?? Promise.resolve(false), STEP_LIMIT_MS).catch(() => true)) return !signal.aborted;
    this.audit.record({ pageId: id, action: 'idle.skip', status: 'debug', detail: { autonomous: true, reason: 'what the last action opened is on show', pageReadyState: readyState } });
    return false;
  }

  /**
   * Pages that drive a live system get no idle input at all (issue #162): not only a click but a wheel turn or a pointer
   * move over a terminal can reach the machine behind it. The ledger says so once, when the tab is first recognised.
   */
  private async offLiveConsole(page: Page, id: number): Promise<boolean> {
    const live = await liveConsole(page);
    if (live && live !== 'unknown' && live.first) this.audit.record({ pageId: id, action: 'idle.skip', status: 'info', detail: { autonomous: true, reason: 'live console', signal: live.signal } });
    return !live;
  }

  private async recordTickOutcome(id: number, page: Page, outcome: {
    before: { url: string; title: string }; visit?: Visit; visited?: string; scrolled: number; status: 'info' | 'warning';
    cut?: IdleCutReason; running?: IdleStep['type']; preparing?: IdleStep['type']; failure?: string; started: IdleStep['type'][];
    stepsDone: number; planned: number; reachedIndex: number | null; clicked: boolean; signal: AbortSignal;
    visibility: string; planner: IdlePlanner; actor: PointerActor;
  }) {
    let { status } = outcome;
    const { before, visit, visited, scrolled, cut, running, preparing, failure, started, stepsDone, planned,
      reachedIndex, clicked, signal, visibility, planner, actor } = outcome;
    let restored: string | undefined;
    let skipped: string | undefined;
    try {
      // Returning restores the scroll position too; otherwise undo what an interrupted scroll left behind.
      if (visit) ({ restored, skipped } = await this.restore(id, page, visit, visited ?? visit.url));
      else if (scrolled && !page.isClosed()) await within(deliverScroll(page, 0, -scrolled, 'restore', this.host.scroll?.()), STEP_LIMIT_MS);
    } catch (error) { restored = 'failed'; status = 'warning'; this.host.unrestorable(id, origin(before.url), String(error)); }
    if (restored && restored !== 'intact') {
      status = 'warning';
      this.notices.set(id, { restored, url: page.isClosed() ? undefined : page.url(), agentUrl: before.url, ...(skipped ? { reason: skipped } : {}) });
    }
    this.moving = false;
    // The started step the tick ended in: it may already have acted on the page (pointer moved, page left), so the
    // ledger names it, with why it stopped. It is never counted as done.
    const cutOff = cut && running ? running : undefined;
    const progress = { stepsDone, steps: started, planned, reachedIndex, pageReadyState: 'complete' };
    if (cut === 'budget') this.audit.record({ pageId: id, action: 'idle.cut', status: 'debug', detail: { ...progress, clicked, navigated: !!visit, step: cutOff, ...(cutOff ? {} : preparing ? { preparing } : {}), error: failure } });
    // Every tick that started a step gets its line, a tab closed meanwhile included (restored: 'closed').
    if (started.length) {
      const changed = started.some(type => type === 'click' || type === 'scroll' || type === 'visit');
      // A started visit or click could leave the page: say whether it did, and what bringing it back took.
      const mayLeave = started.includes('visit') || started.includes('click');
      this.audit.record({
        pageId: id, action: changed ? `idle.${started.includes('visit') ? 'visit' : started.includes('click') ? 'click' : 'scroll'}` : 'mouse.ambient',
        before, after: { url: page.url(), title: page.isClosed() ? '' : await within(page.title(), STEP_LIMIT_MS).catch(() => '') },
        capabilities: [planner.manifest, actor.manifest], status,
        detail: {
          autonomous: true, clicked, navigated: !!visit, leftPage: !!visit, ...progress, interrupted: signal.aborted, visited,
          restored: visit ? restored : mayLeave ? 'not-needed' : undefined, ...(skipped ? { restoreSkipped: skipped } : {}),
          ...(cutOff ? { cutOff, cutReason: cut } : {}), ...(failure ? { error: failure } : {}), visibility
        }
      });
    }
  }

  /** Describe the page and decide what it allows, in one round trip. */
  private async scene(pageId: number, page: Page): Promise<{ scene: IdleScene; links: Array<Rect & { href: string }>; restore: RestorePoint; visibility: string } | undefined> {
    const pinned = this.host.pinned(pageId);
    const url = page.url();
    const blocked = pinned ?? (SENSITIVE.test(url) ? 'part of a flow' : isProtectedSite(url, this.options) ? 'protected site' : undefined);
    const raw = await page.evaluate(`(() => {${DEEP_DOM_SOURCE}
      const margin = ${this.options.marginPx};
      const width = window.innerWidth, height = window.innerHeight;
      if (width <= margin * 2 || height <= margin * 2) return null;
      const shown = (el) => { const r = el.getBoundingClientRect(); return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < height && r.left < width && getComputedStyle(el).visibility !== 'hidden'; };
      const active = document.activeElement;
      const editing = !!active && active !== document.body && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName));
      const popup = Array.from(document.querySelectorAll('[aria-expanded="true"],dialog[open],[aria-modal="true"],[role="dialog"],[role="alertdialog"],[role="listbox"],[role="menu"]')).some(shown);
      const fields = Array.from(document.querySelectorAll('input,textarea,select'));
      const dirty = fields.some(el => el instanceof HTMLSelectElement ? Array.from(el.options).some(o => o.selected !== o.defaultSelected)
        : ['checkbox', 'radio'].includes(el.type) ? el.checked !== el.defaultChecked : !['button', 'submit', 'reset', 'image', 'hidden', 'file'].includes(el.type) && el.value !== el.defaultValue);
      const secret = fields.some(el => el.type === 'password' || el.type === 'file' || /one-time-code|cc-/.test(el.autocomplete || ''));
      // A pointer on page background, not on anything that reacts or a card that opens on a click (SAFE_POINT).
      const plain = ${SAFE_POINT};
      const spots = [];
      for (let i = 0; i < 24 && spots.length < 8; i++) {
        const x = margin + Math.floor(Math.random() * (width - margin * 2)), y = margin + Math.floor(Math.random() * (height - margin * 2));
        if (plain(x, y)) spots.push({ x, y });
      }
      const rect = (el) => { const r = el.getBoundingClientRect(); return { x: Math.max(0, r.left), y: Math.max(0, r.top), width: Math.min(r.right, width) - Math.max(0, r.left), height: Math.min(r.bottom, height) - Math.max(0, r.top) }; };
      const text = Array.from(document.querySelectorAll('p,li,h1,h2,h3,td,blockquote')).filter(el => shown(el) && (el.innerText || '').trim().length > 30).slice(0, 12).map(rect);
      const links = Array.from(document.querySelectorAll('a[href]')).filter(a => {
        if (!shown(a) || a.target && a.target !== '_self' || a.hasAttribute('download') || a.closest('form,nav[aria-label*="breadcrumb" i]')) return false;
        let u; try { u = new URL(a.href, location.href); } catch { return false; }
        if (u.origin !== location.origin || !/^https?:$/.test(u.protocol) || u.href.split('#')[0] === location.href.split('#')[0]) return false;
        return !${RISKY_LINK}.test((a.innerText || '') + ' ' + a.getAttribute('href') + ' ' + (a.getAttribute('aria-label') || ''));
      }).slice(0, 20).map(a => ({ ...rect(a), href: a.href }));
      const scroller = document.scrollingElement || document.documentElement;
      return {
        width, height, spots, text, links, editing, popup, dirty, secret,
        beforeunload: typeof window.onbeforeunload === 'function',
        scrollX: window.scrollX, scrollY: window.scrollY, maxY: Math.max(0, scroller.scrollHeight - height),
        visibility: document.visibilityState
      };
    })()`) as RawScene | null;
    if (!raw) return undefined;
    const reason = blocked ?? (raw.editing ? 'editing a field' : raw.popup ? 'a popup is open' : raw.dirty ? 'unsaved input' : raw.secret ? 'sensitive fields' : raw.beforeunload ? 'page asks before leaving' : this.host.acted(pageId) ? 'the agent has acted on this page' : undefined);
    const visit = !reason && raw.links.length > 0 && /^https?:/.test(url);
    const scene: IdleScene = {
      viewport: { width: raw.width, height: raw.height },
      pointer: this.host.actor().position?.(page) ?? { x: 0, y: 0 },
      sinceAgentMs: this.host.sinceAgentMs(pageId),
      scroll: { y: raw.scrollY, maxY: raw.maxY },
      allow: { click: !blocked && !raw.editing && !raw.popup, scroll: !raw.popup && raw.maxY > 0, visit, reason: visit ? undefined : reason ?? (raw.links.length ? undefined : 'no links to visit') },
      spots: raw.spots, text: raw.text, fresh: await freshRects(page, this.host.fresh(pageId)),
      links: visit ? raw.links.map(({ href: _href, ...rect }) => rect) : []
    };
    return { scene, links: visit ? raw.links : [], restore: { scrollX: raw.scrollX, scrollY: raw.scrollY, refs: this.host.refs(pageId) }, visibility: raw.visibility };
  }

  /** Checked again right before the click: the page may have changed since the scene was taken. */
  private async safeToClick(id: number, page: Page, x: number, y: number): Promise<boolean> {
    if (!await this.offLiveConsole(page, id)) return false;
    return await page.evaluate(`(() => {
      const active = document.activeElement;
      if (active && active !== document.body && (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))) return false;
      return ${SAFE_POINT}(${x}, ${y});
    })()`).catch(() => false) as boolean;
  }

  private async linkAt(id: number, page: Page, point: { x: number; y: number }, href: string): Promise<boolean> {
    if (!await this.offLiveConsole(page, id)) return false;
    return await page.evaluate(`(() => { const a = document.elementFromPoint(${point.x}, ${point.y})?.closest('a[href]'); return !!a && a.href === ${JSON.stringify(href)}; })()`).catch(() => false) as boolean;
  }

  /**
   * Go back to the page the agent last saw. Back/forward cache returns the same document with every field and ref;
   * otherwise the page is rebuilt: its elements are new ones, so the refs handed out before are gone (never moved to an
   * element in the same place, #74) and the origin is not visited again.
   * Never over someone else's navigation: if the page is no longer where idle behaviour left it (`visited`), or the
   * page is now held by an agent call or the user, the page is left as it is and the return is 'skipped'.
   */
  private async restore(pageId: number, page: Page, visit: Visit, visited: string): Promise<{ restored: string; skipped?: string }> {
    if (page.isClosed()) return { restored: 'closed' };
    const takenBy = (): string | undefined => {
      if (this.host.busy(pageId)) return 'an agent call holds the page';
      try { this.host.guard(pageId); } catch (error) { return error instanceof Error ? error.message : String(error); }
      return undefined;
    };
    const skip = (reason: string) => { this.host.unrestorable(pageId, origin(visit.url), `idle return skipped: ${reason}`); return { restored: 'skipped', skipped: reason }; };
    if (page.url() !== visit.url) {
      if (page.url() !== visited) return skip('the page navigated elsewhere after the idle visit');
      const taken = takenBy();
      if (taken) return skip(taken);
      // A navigation that times out may still commit later, after the agent has the page: stop it instead.
      const stopped = async (error: unknown) => { await within(page.evaluate('window.stop()'), 2000).catch(() => undefined); throw error; };
      await within(page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 }), 9000).catch(error => stopped(error)).catch(() => null);
      if (page.url() !== visit.url) {
        const later = takenBy();
        if (later) return skip(later);
        // A new navigation also supersedes a history navigation that is still pending.
        await within(page.goto(visit.url, { waitUntil: 'domcontentloaded', timeout: 15000 }), 16000).catch(error => stopped(error));
        this.host.unrestorable(pageId, origin(visit.url), 'back did not return to the page');
      }
    }
    const { token, refs, scrollX, scrollY } = visit.restore;
    const state = await within(evalInRefWorld(page, `((token, refs, x, y) => {${REGISTRY_SOURCE}
      const same = !!token && registry.idle === token;
      const held = new Set(${LIVE_REFS_SOURCE});
      const missing = same ? refs.filter(ref => !held.has(ref)).length : 0;
      window.scrollTo(x, y);
      return { same, missing };
    })(${JSON.stringify(token ?? '')}, ${JSON.stringify(refs)}, ${scrollX}, ${scrollY})`), STEP_LIMIT_MS) as { same: boolean; missing: number };
    if (state.same && !state.missing) return { restored: 'intact' };
    this.host.unrestorable(pageId, origin(visit.url), state.same ? `${state.missing} refs lost after returning` : 'page was rebuilt on return');
    return { restored: state.same ? 'refs-lost' : 'rebuilt' };
  }

  /** Before anything that may leave the page: mark the document, so an intact return can be told from a rebuild, and note which refs it has. */
  private async prepare(page: Page, restore: RestorePoint): Promise<void> {
    const token = Math.random().toString(36).slice(2);
    restore.refs = await evalInRefWorld<string[]>(page, `((token, refs) => {${REGISTRY_SOURCE}
      registry.idle = token;
      const held = new Set(${LIVE_REFS_SOURCE});
      return refs.filter(ref => held.has(ref));
    })(${JSON.stringify(token)}, ${JSON.stringify(restore.refs)})`);
    restore.token = token;
  }
}

interface RawScene {
  width: number; height: number; spots: Array<{ x: number; y: number }>; text: Rect[]; links: Array<Rect & { href: string }>;
  editing: boolean; popup: boolean; dirty: boolean; secret: boolean; beforeunload: boolean; scrollX: number; scrollY: number; maxY: number; visibility: string;
}
interface RestorePoint { scrollX: number; scrollY: number; refs: string[]; token?: string }
interface Visit { url: string; restore: RestorePoint }
/** An idle visit that did not end with the page exactly as the agent left it. */
export interface IdleNotice { restored: string; url?: string; agentUrl: string; reason?: string }

/** Where the elements are that the agent was shown as new and that are in view. */
async function freshRects(page: Page, refs: string[]): Promise<Rect[]> {
  if (!refs.length) return [];
  return await evalInRefWorld<Rect[]>(page, `(() => {${REGISTRY_SOURCE}
    const boxes = [];
    for (const ref of ${JSON.stringify(refs)}) {
      const el = registry.at.get(ref)?.deref();
      if (!el || !el.isConnected || getComputedStyle(el).visibility === 'hidden') continue;
      const r = el.getBoundingClientRect(), x = Math.max(0, r.left), y = Math.max(0, r.top);
      const width = Math.min(r.right, innerWidth) - x, height = Math.min(r.bottom, innerHeight) - y;
      if (r.width > 1 && r.height > 1 && width > 0 && height > 0 && boxes.length < 6) boxes.push({ x, y, width, height });
    }
    return boxes;
  })()`, STEP_LIMIT_MS).catch(() => []);
}

/** Keep a planner's steps inside the page and inside sane bounds; drop anything malformed. */
function validate(steps: unknown, scene: IdleScene): IdleStep[] {
  if (!Array.isArray(steps)) return [];
  const { width, height } = scene.viewport;
  const inside = (x: unknown, y: unknown) => Number.isFinite(x) && Number.isFinite(y) && (x as number) >= 0 && (y as number) >= 0 && (x as number) < width && (y as number) < height;
  const out: IdleStep[] = [];
  for (const raw of steps.slice(0, MAX_STEPS) as IdleStep[]) {
    if (!raw || typeof raw !== 'object') continue;
    if ((raw.type === 'move' || raw.type === 'click') && inside(raw.x, raw.y)) out.push({ type: raw.type, x: raw.x, y: raw.y });
    else if (raw.type === 'pause' && Number.isFinite(raw.ms)) out.push({ type: 'pause', ms: Math.max(0, Math.min(3000, raw.ms)) });
    else if (raw.type === 'scroll' && Number.isFinite(raw.dy)) out.push({ type: 'scroll', dy: Math.max(-600, Math.min(600, raw.dy)) });
    else if (raw.type === 'visit' && Number.isInteger(raw.link) && Number.isFinite(raw.dwellMs)) out.push({ type: 'visit', link: raw.link, dwellMs: Math.max(500, Math.min(6000, raw.dwellMs)) });
  }
  return out;
}

function origin(url: string): string { try { return new URL(url).origin; } catch { return url; } }
function integer(min: number, max: number): number { return Math.floor(min + Math.random() * (max - min + 1)); }
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); }
    signal?.addEventListener('abort', done, { once: true });
  });
}
/**
 * Wait for one page operation, at most `ms`: then reject (and abort the tick, so pointer work in flight stops before it
 * clicks). The operation itself is never left with an unhandled rejection.
 */
class IdleBudgetError extends Error {}
/** How long the readiness query at the start of a tick may take; no answer skips the tick (issue #26). */
const READY_LIMIT_MS = 1500;
/** Why the step running at the end of a tick did not finish: its own budget, who aborted the tick, or a real error. */
type IdleCutReason = 'budget' | 'yield' | 'watchdog' | 'stop' | 'aborted' | 'navigated-away' | 'closed' | 'error';

// A yield, the watchdog and stop() pass their name as the abort reason; a step's own time limit passes 'budget'.
function cutReason(signal: AbortSignal, error?: unknown): IdleCutReason {
  if (error instanceof IdleBudgetError) return 'budget';
  if (signal.aborted) return ['budget', 'yield', 'watchdog', 'stop'].includes(signal.reason) ? signal.reason : 'aborted';
  return 'error';
}

function within<T>(work: Promise<T>, ms: number, abort?: AbortController): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { abort?.abort('budget'); reject(new IdleBudgetError(`idle step did not finish within ${ms} ms`)); }, ms);
    timer.unref?.();
    work.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
}
