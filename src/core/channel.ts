/**
 * What a channel is (#201). A channel is a way to look at something and to work on it: the tabs of a browser, the
 * windows of a desktop, a phone. It says itself what it can do and where its limits are; nothing else in Waymark asks
 * which channel it has before it. This file holds types only (`npm run lint:arch` keeps it so).
 *
 * The manifest is read by src/capabilities/channelManifest.ts, which channel serves a call is decided in
 * src/channels/placement.ts, and the call goes out through src/channels/Channels.ts.
 */

/** What a call is about. `page`: what a tab shows. `window`: a window with its frame. `device`: a whole screen. */
export type TargetKind = 'page' | 'window' | 'app' | 'device';
/** `dom`: the document of a page. `ax`: the accessibility tree. `pixels`: a picture. */
export type ChannelSight = 'dom' | 'ax' | 'pixels';
/** `element`: a control is told what to do, without a pointer. The others are input as a person gives it, or start a program. */
export type ChannelAct = 'element' | 'pointer' | 'keys' | 'text' | 'launch';
/** Whether it works while another window is in front. `element-only`: controls can be told, pointer and keys need the front. */
export type ChannelBackground = 'yes' | 'element-only' | 'no';
/** What only one call at a time can use. */
export type InputUnit = 'tab' | 'window' | 'desktop-session' | 'device';
/** The three things a channel is asked for. */
export type ChannelVerb = 'snapshot' | 'screenshot' | 'act';

export interface ChannelManifest {
  /** Lower case with a dot, e.g. `browser.cdp`. It is the first part of an address: `desktop.native:window/12`. */
  id: string;
  version: string;
  kind: 'channel';
  /** One line for a person and for an agent. */
  description: string;
  targets: readonly TargetKind[];
  perceive: readonly ChannelSight[];
  act: readonly ChannelAct[];
  background: ChannelBackground;
  inputUnit: InputUnit;
  /** What has to be there before it works, in its own words, e.g. `an unlocked desktop session`. */
  needs: readonly string[];
  /** It can say what an action would do without doing it. */
  dryRun: boolean;
  dataEgress: 'local-only' | 'remote';
}

/** Whether it can be used now. `code` is stable, e.g. `DESKTOP_LOCKED`; `reason` is for whoever reads it. */
export type ChannelState = { ok: true } | { ok: false; code: string; reason: string };

/** `id` is the channel's own; for tabs it is a tab id or one of the words of `page`. */
export interface ChannelTarget { kind: TargetKind; id?: string | number }

/** What a call needs from a channel. Of several in a list one is enough, and the first is the best. */
export interface ChannelNeed {
  see?: readonly ChannelSight[];
  act?: readonly ChannelAct[];
  /** The window in front must stay there. */
  background?: boolean;
  dryRun?: boolean;
}

export interface ChannelCall {
  target: ChannelTarget;
  /** The arguments of the tool, checked and with one spelling for each. */
  input: Record<string, unknown>;
  /** In which of its ways the channel is to act, as the placement found it. */
  how?: ChannelAct;
  signal?: AbortSignal;
}

export interface ListedTarget extends ChannelTarget { id: string | number; title?: string; app?: string }
/** What a channel runs on: the engines of the browser channel (#99), the driver of a desktop channel. */
export interface ChannelPart { id: string; label: string; version?: string; installed: boolean; freshness?: string }

export interface ChannelProvider {
  readonly manifest: ChannelManifest;
  /** It pauses, asks, stops and keeps the ledger itself, as the browser does. For every other channel src/channels/ does. */
  readonly supervises?: true;
  /** Asked before a call is placed, so it answers fast and changes nothing. */
  state(): ChannelState | Promise<ChannelState>;
  /** Text with a ref for each control. Needed by a channel that sees `dom` or `ax`. */
  snapshot?(call: ChannelCall): Promise<object>;
  /** Needed by a channel that sees `pixels`. */
  screenshot?(call: ChannelCall): Promise<object>;
  /** Needed by a channel that acts. An unknown ref is refused with STALE_REF, never guessed. */
  act?(call: ChannelCall): Promise<object>;
  /** What can be addressed now. The tabs of the browser have a tool of their own. */
  targets?(): Promise<ListedTarget[]>;
  parts?(): ChannelPart[];
  close?(): Promise<void>;
}

/** Why a channel was passed over, in the order in which it is asked. */
export type Objection =
  | 'TARGET_NOT_SERVED' | 'WEB_CONTENT_BY_ACCESSIBILITY' | 'NEED_NOT_SERVED' | 'FOREGROUND_NEEDED' | 'DRY_RUN_UNSUPPORTED' | 'CHANNEL_UNAVAILABLE';
export interface PassedOver { channel: string; reason: Objection; code?: string; detail: string }

/** `only`: no other serves this kind of target. `named`: the call said which. `best`: several could, and this one came first. */
export type PlacedBy = 'only' | 'named' | 'best';
export type Placement =
  | { ok: true; channel: string; by: PlacedBy; how?: ChannelAct; passed: PassedOver[] }
  | { ok: false; reason: Objection | 'CHANNEL_UNKNOWN'; code?: string; detail: string; passed: PassedOver[] };
