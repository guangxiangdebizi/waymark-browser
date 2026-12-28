/** What one line of the network record holds (#196). Raise NETLOG_FORMAT when an older release would misread it. */
export const NETLOG_FORMAT = 1;

/** Where a body lies: gzipped, `len` bytes from `at` in the pack beside the lines of `seg`. */
export interface BodyRef { seg: string; at: number; len: number; size: number; text: boolean; cut?: boolean; unpacked?: boolean }
/** Why the body of an exchange is not there. */
export type Dropped = 'too_large' | 'gone' | 'over_limit' | 'sign_in_address' | 'store_full';
export interface NoBody { size: number; dropped: Dropped }
export type Body = BodyRef | NoBody;
export const hasBody = (body: Body | undefined): body is BodyRef => body !== undefined && 'seg' in body;

export type Origin = 'page' | 'iframe' | 'worker' | 'shared_worker' | 'service_worker';

interface Placed {
  id: string;
  /** Milliseconds since 1970. */
  at: number;
  profile: string;
  /** The DevTools target of the tab, and its number while it was open. */
  target?: string;
  tab?: number;
  task?: string;
  visit?: string;
}

/** One request with its answer. A later line with the same id takes its place: the end of a request that was `open`. */
export interface ExchangeRow extends Placed {
  k: 'x';
  from: Origin;
  /** Document, XHR, Fetch, Ping, WebSocket, Script, Image and so on, as DevTools names them. */
  type: string;
  method: string;
  url: string;
  /** The document that asked, when it is not the tab's own. */
  frame?: string;
  /** The script that sent it, `url:line`. */
  by?: string;
  sent?: Record<string, string>;
  body?: Body;
  status?: number;
  mime?: string;
  protocol?: string;
  ip?: string;
  received?: Record<string, string>;
  answer?: Body;
  /** Bytes over the wire, and milliseconds to the end; to the head of an answer whose end was not told. */
  bytes?: number;
  ms?: number;
  error?: string;
  cached?: 'browser' | 'service_worker';
  /** The browser has told no end: with a `status` the answer is still coming, or the page never read it; without one, nothing came. */
  open?: boolean;
  /** Sent while its page was being left; seen on its way out, so without an answer. */
  leaving?: boolean;
  keep?: string;
}

/** A document opened in a tab, and the device it was shown. */
export interface VisitRow extends Placed { k: 'v'; url: string; engine?: string; device?: ShownDevice }

/** What this computer told the site about itself: the values a report looks for in what was sent. */
export interface ShownDevice {
  visitor?: string; generation?: number; userAgent?: string; gpu?: string; screen?: string; cores?: number; memoryGb?: number;
  timezone?: string; languages?: string[]; ip?: string; route?: string;
}

/** One message over a WebSocket, by the id of its exchange. `answer`: it came from the site. */
export interface FrameRow extends Placed { k: 'f'; of: string; answer?: boolean; size: number; body?: Body }
/** A WebSocket closed: what went through it in all. */
export interface SocketEndRow extends Placed { k: 'e'; of: string; sent: [count: number, bytes: number]; received: [count: number, bytes: number] }

/** What the scripts of a document read from the browser (#196, layer 2): how often, by the script that did. */
export interface ReadsRow extends Placed { k: 'r'; reads: Array<{ what: string; by: string; n: number }> }

export type NetRow = ExchangeRow | VisitRow | FrameRow | SocketEndRow | ReadsRow;
export type NewRow = NetRow extends infer Row ? Row extends NetRow ? Omit<Row, 'id'> & { id?: string } : never : never;
