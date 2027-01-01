/// <reference lib="es2022.error" />
/// <reference lib="esnext.disposable" />

/** A tab: its id, "current", "opened" (the tab the last step opened), "active", or "url:<part of its address>". Left out: the tab this session used last. */
export type PageRef = number | string;
export interface Point { x: number; y: number }

/** Finds an element without a ref: a CSS selector, its text, or its role and name. */
export interface Query { selector?: string; text?: string; role?: string; name?: string; exact?: boolean; frame?: number; nth?: number }
/** What has to be true after a step. Checked by Waymark; `outcome` says "verified" or "failed". */
export interface Expectation { url?: string; title?: string; text?: string; noText?: string; selector?: string; opened?: boolean; timeoutMs?: number }
export type ReadyWhen = string | { selector?: string; text?: string; readable?: boolean; timeoutMs?: number };
export type FieldValue = string | number | boolean;
export type Fields = Record<string, FieldValue> | Array<{ ref: string; value: FieldValue }>;

export interface TabsInput {
  temporary?: boolean | number;
  action?: 'list' | 'new' | 'open' | 'close' | 'active' | 'activate' | 'claim' | 'release';
  page?: PageRef; url?: string; mine?: boolean; all?: boolean; profile?: string; groupId?: string; keepOnError?: boolean;
  filter?: { task?: 'mine'; error?: true; idleMinutes?: number }; exceptPage?: number;
  /** claim, release: what other tasks leave alone on this page ("draft 123"), and the paths it covers ("/basket*"). */
  object?: string; covers?: string[];
}
export interface NavigateInput {
  temporary?: boolean | number;
  url?: string; action?: 'url' | 'goto' | 'back' | 'forward' | 'reload'; page?: PageRef; newTab?: boolean; reuseTab?: boolean;
  readyWhen?: ReadyWhen; readinessMs?: number; profile?: string; keepOnError?: boolean; deadlineMs?: number; deadlineAt?: number;
}
/** How much to return at once. */
export type Detail = 'brief' | 'normal' | 'full';
/** `"h3"` (text), `"a@href"` (attribute), `"."` (the item itself), or a query of its own; `column` is the header of a table column. */
export type ExtractField = string | (Query & { attr?: string; column?: string; all?: boolean; optional?: boolean });
export interface SnapshotInput {
  page?: PageRef;
  /** The id of an earlier snapshot: only what changed since then comes back. */
  since?: string;
  /** Shorten the list; `leftOut` then says what is missing, and its `rest` fetches it. */
  scope?: 'all' | 'viewport'; maxElements?: number; rest?: string; detail?: Detail;
}
export interface ReadInput {
  temporary?: boolean | number;
  page?: PageRef; format?: 'text' | 'markdown' | 'html'; limit?: number; offset?: number;
  /** Only the lines that match. */
  grep?: string;
  /** All of it goes to a file in the downloads folder (`file` in the answer), and the text is its beginning. */
  save?: boolean;
  ifNoneMatch?: string; url?: string; profile?: string; newTab?: boolean; reuseTab?: boolean; readyWhen?: ReadyWhen; readinessMs?: number;
  requestedUrl?: string; keepOnError?: boolean; rest?: string; detail?: Detail;
  /** Values instead of text: `fields` from every item that `each` matches, or from the page. */
  each?: string | Query; fields?: Record<string, ExtractField>; key?: string; maxItems?: number; scrolls?: number; layout?: string;
  /**
   * Everything that a scrolling part of the page holds, also what is only there while it is in view: true, or the ref or
   * selector of that part. `whole` in the answer says whether all was read, `stopped` why not. `scrolls` and `timeoutMs`
   * (90,000) end it before that.
   */
  whole?: boolean | string; timeoutMs?: number;
  /** With `fields`: keep them under this name for the site. Without: read what is kept under it. */
  as?: string;
}
interface ActionFields extends Query {
  /** An element of the last snapshot, such as "e12". */
  ref?: string; find?: Query; target?: Query; expect?: Expectation; value?: FieldValue;
  fields?: Fields; key?: string; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number; caret?: 'end' | 'start' | 'keep';
  speed?: 'slow' | 'normal' | 'fast' | 'burst-paste' | 'instant'; typing?: Record<string, unknown>;
  to?: string | Point; from?: Point; dx?: number; dy?: number; offset?: Point; position?: Point; at?: Point; button?: 'left' | 'right';
  /** The answer to a dialog this opens; without one the call fails with UNEXPECTED_DIALOG. */
  onDialog?: 'accept' | 'dismiss'; promptText?: string;
  shape?: 'box' | 'ring' | 'arrow' | 'label' | 'clear'; color?: string;
}
export interface ActInput extends ActionFields {
  kind: 'click' | 'fill' | 'press' | 'scroll' | 'hover' | 'paste' | 'copy' | 'select' | 'type' | 'drag' | 'guide';
  page?: PageRef; ifSnapshot?: string; dryRun?: boolean; changes?: boolean; deadlineMs?: number; deadlineAt?: number;
}
export interface BatchStep extends ActionFields {
  kind: 'scroll' | 'hover' | 'wait' | 'wait_jitter' | 'click' | 'fill' | 'type' | 'press' | 'select' | 'drag' | 'guide' | 'navigate' | 'snapshot' | 'read' | 'upload';
  files?: string[]; ms?: number; url?: string;
}
export interface BatchInput {
  steps: BatchStep[]; page?: PageRef; stopOnFailure?: boolean; budgetMs?: number; ifSnapshot?: string; dryRun?: boolean; changes?: boolean;
  deadlineMs?: number; deadlineAt?: number;
}
/** What `remember` notes about a profile. null forgets one thing; who replaces a text says which revision it had seen. */
export interface MemoryChange { notes?: string | null; sopPlaybook?: string | null; lastUrl?: string | null; facts?: Record<string, string | null>; expectedRevision?: number }
export interface ProfilesInput {
  action?: 'list' | 'health' | 'retire' | 'benchmark' | 'pool' | 'configure' | 'park' | 'delete' | 'migrate' | 'reset_breaker' | 'memory' | 'remember' | 'forget'
    | 'create' | 'duplicate' | 'trash' | 'restore' | 'purge' | 'groups' | 'templates' | 'export' | 'import' | 'extensions';
  profile?: string; targetEngine?: 'chrome' | 'edge'; dryRun?: boolean; region?: string; proxy?: string; directHosts?: string[]; geo?: string; engine?: string; persona?: string;
  /** configure: an idle account only. An empty string restores its original policy. */
  browserMode?: 'compat' | 'kernel' | '';
  languages?: string | string[]; device?: string | Record<string, unknown>; label?: string; color?: string; typing?: string;
  memory?: MemoryChange; to?: string; group?: string; template?: string; data?: unknown; extension?: string; extensions?: string;
  /** create: a visitor that keeps no sign-ins and may use public nodes. */
  anonymous?: boolean;
}
export interface AuthStatusInput { sites?: string | string[]; mode?: 'probe' | 'cookies'; refresh?: boolean; account?: boolean; profile?: string }

/** What came back. Only the fields a program needs first are named; the rest is there too. */
export interface Tab { id: number; url: string; title: string; error?: string | null; [more: string]: unknown }
export interface TabList { mine: Tab[]; otherAgents?: Tab[]; user?: Tab[]; [more: string]: unknown }
export interface Navigation { page: number; url: string; title: string; outcome: string; [more: string]: unknown }
export interface Snapshot { id: string; page: number; url: string; title: string; text: string; refs?: Record<string, { ref: string; role: string; name: string; [more: string]: unknown }>; [more: string]: unknown }
/** What `read` with `fields` found: one entry for each item, and where every value came from. */
export interface ExtractedItem {
  ref: string; frame?: number;
  values: Record<string, string | boolean | null | Array<string | boolean>>;
  from: Record<string, string | string[]>; missing?: Record<string, string>;
}
export interface ExtractedReading {
  page: number; url: string; title: string; items?: ExtractedItem[]; count?: number; layout?: string; stopped?: string;
  [more: string]: unknown;
}
export interface Reading {
  page: number; url: string; title: string; text: string; hash: string; truncated: boolean;
  outcome: 'content' | 'challenge' | 'unavailable' | 'login_wall' | 'identity_mismatch' | 'media_only' | 'empty' | 'network' | 'download' | (string & {});
  [more: string]: unknown;
}
/** `verified`: a check passed. `observed`: the page changed. `sent`: nothing to be seen. `failed`: it is not as wanted. `unknown`: look before repeating. */
export type Outcome = 'verified' | 'observed' | 'sent' | 'failed' | 'unknown';
export interface ActResult { ok: boolean; outcome?: Outcome; page: number; opened?: unknown; [more: string]: unknown }
export interface BatchResult { ok: boolean; page: number; completed: number; total: number; steps: Array<{ step: number; kind: string; ok: boolean; outcome?: Outcome; error?: string; [more: string]: unknown }>; [more: string]: unknown }
export interface AuthStatus { checkedAt: string; sites: Array<{ site: string; method: string; state: string; confidence: string; [more: string]: unknown }>; [more: string]: unknown }
export interface Tool { name: string; description?: string; inputSchema: Record<string, unknown>; [more: string]: unknown }
export interface Health { ok: true; version: string; [more: string]: unknown }

export interface ClientOptions {
  /** The address of a Waymark. Left out: WAYMARK_URL, the one a side-by-side rollout gave this session, or http://127.0.0.1:9510. */
  url?: string;
  /** Who runs this, for the ledger. Left out: WAYMARK_AGENT, or the coding agent whose environment this is. */
  agent?: string;
  /** Calls of one session share a task and its tabs. Left out: WAYMARK_SESSION, the agent's own session, or this terminal. */
  session?: string;
  window?: string;
  /** A whole call may take so long. Default 120,000, or longer where the call itself asks for more time. */
  timeoutMs?: number;
  /** Left out: WAYMARK_TOKEN, or the master token of this computer's Waymark if it asks for one. */
  token?: string;
}
/** An AbortSignal, described here so that the types need neither @types/node nor the DOM. */
export interface Cancellation { readonly aborted: boolean; readonly reason: any; addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void; removeEventListener(type: 'abort', listener: () => void): void }
export interface CallOptions { signal?: Cancellation; timeoutMs?: number }

/** Waymark from a program. One call is one request; a failed action is never repeated. */
export class WaymarkClient {
  constructor(options?: string | ClientOptions);
  readonly url: string;
  timeoutMs: number;
  readonly headers: Record<string, string>;

  /** Calls any tool of `tools()`, also those without a method of their own. */
  call<T = unknown>(tool: string, args?: object, options?: CallOptions): Promise<T>;
  tools(options?: CallOptions): Promise<Tool[]>;

  tabs(args: TabsInput & { action: 'new' | 'open' }, options?: CallOptions): Promise<Tab>;
  tabs(args?: TabsInput & { action?: 'list' }, options?: CallOptions): Promise<TabList>;
  tabs(args: TabsInput, options?: CallOptions): Promise<Record<string, unknown>>;
  /** Opens a new tab. */
  open(url: string, args?: Omit<TabsInput, 'action' | 'url'>, options?: CallOptions): Promise<Tab>;
  closeTab(page?: PageRef, options?: CallOptions): Promise<Record<string, unknown>>;
  navigate(args: string | NavigateInput, options?: CallOptions): Promise<Navigation>;
  snapshot(args?: SnapshotInput, options?: CallOptions): Promise<Snapshot>;
  read(args: ReadInput & { fields: Record<string, ExtractField> }, options?: CallOptions): Promise<ExtractedReading>;
  read(args?: ReadInput, options?: CallOptions): Promise<Reading>;
  act(args: ActInput, options?: CallOptions): Promise<ActResult>;
  /** Several steps in one call. */
  batch(args: BatchStep[] | BatchInput, options?: CallOptions): Promise<BatchResult>;
  profiles(args?: ProfilesInput, options?: CallOptions): Promise<Record<string, unknown>>;
  authStatus(args: string | string[] | AuthStatusInput, options?: CallOptions): Promise<AuthStatus>;

  /** The JSON API of the console: GET without a body, POST with one. */
  api<T = unknown>(path: string, body?: unknown, options?: CallOptions): Promise<T>;
  /** What /health says, or undefined where no Waymark answers. */
  health(options?: CallOptions): Promise<Health | undefined>;

  /**
   * A DevTools address of a signed-in profile for Playwright, Puppeteer, Stagehand and others. A person sees the program
   * as a task, can take a tab from it and can end it. Its tabs are in `browser.contexts()[0]`.
   *
   *     await using lease = await client.cdpLease('work', { task: 'Export invoices' });
   *     const browser = await chromium.connectOverCDP(lease.cdpUrl, { isLocal: true });
   */
  cdpLease(profile?: string, options?: CallOptions & { ttlSeconds?: number; task?: string }): Promise<CdpLease>;

  /** Closes the connections. The task and its tabs stay; close those with `closeTab`. */
  close(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}

export interface CdpLease extends AsyncDisposable {
  id: string;
  /** For clients that take an HTTP address, like Playwright. */
  cdpUrl: string;
  /** For Puppeteer: `browserWSEndpoint`. */
  webSocketDebuggerUrl: string;
  taskId: string;
  until: string;
  /** Gives the profile back. Calling it twice does nothing more. */
  end(): Promise<void>;
}

/** Something Waymark refused, or a call that did not get through. */
export class WaymarkError extends Error {
  constructor(message: string, code?: string, data?: Record<string, unknown>);
  /** Stable: "STALE_REF", "PAUSED", … Undefined where Waymark gave none. */
  readonly code: string | undefined;
  /** What to do next. */
  readonly hint: string | undefined;
  /** Everything else Waymark said, such as an example of the right call. */
  readonly data: Record<string, unknown>;
}
/** NOT_RUNNING: no Waymark answers at the address. Nothing was sent. */
export class NotRunningError extends WaymarkError {}
/** PAUSED, HUMAN_TAKEOVER: a person has the browser. */
export class PausedError extends WaymarkError {}
/** STALE_REF, SNAPSHOT_STALE, TARGET_DRIFT: the page is not as it was in the snapshot. */
export class StaleRefError extends WaymarkError {}
/** PAGE_CLOSED, PAGE_UNKNOWN. */
export class PageClosedError extends WaymarkError {}
/** TOKEN_REQUIRED, TOKEN_INVALID, TOKEN_REVOKED, TOKEN_EXPIRED, ACCESS_DENIED. */
export class AccessError extends WaymarkError {}
/** TIMEOUT, CONNECTION_LOST: the action may have happened. `data.dispatched` is "none" where it surely did not. */
export class UncertainError extends WaymarkError {}
export const version: string;
