/**
 * Messages to people who are not at this computer (#111): what may be sent and to which channels. A notice is metadata
 * only; there is no field a page's text could go into, but for `found`: what a strategy came upon, where the person
 * asked in that strategy to be told (#330). src/capabilities/notifier.ts has the provider that sends it.
 */
export const NOTIFY_EVENTS = ['human_help', 'schedule_failed', 'circuit_open', 'interrupted', 'schedule_done'] as const;
export type NotifyEvent = typeof NOTIFY_EVENTS[number];
/** What needs somebody. A run that went well does not, so that is for who asks for it. */
export const DEFAULT_NOTIFY_EVENTS: readonly NotifyEvent[] = ['human_help', 'schedule_failed', 'circuit_open', 'interrupted'];
/** A strategy found something. It is no matter of `events`: each strategy is asked for it by itself, in its form. */
export const FOUND = 'strategy_found';
/** One thing that was found: its title, the figure that makes it worth telling, and where it is. */
export interface Found { text: string; value?: string; url?: string }

export interface NotificationChannel {
  /** Which of several channels it is, for people. */
  name: string;
  /** The address of the bot, which is also the right to write there: sealed like a password. */
  url: string;
  /** One of WEBHOOK_FORMATS; left out, it follows from the address. */
  type?: string;
  /** The signing secret, where the bot has one. */
  secret?: string;
  /** Lets this channel reach a server of the own network, over http too. */
  allowPrivateHosts?: boolean;
}
export interface NotificationOptions { channels?: NotificationChannel[]; events?: NotifyEvent[] }

/** What happened, in fields programs can use. */
export interface NoticeFacts { event: NotifyEvent | typeof FOUND | 'test'; at: string; task?: string; profile?: string; reason?: string; site?: string; repeated?: number; link?: string; /** The first of what a strategy found. */ found?: Found[] }
export interface Notice { title: string; lines: string[]; link?: string; urgent: boolean; facts: NoticeFacts[] }

/** `again`: nothing arrived for sure, so sending it once more cannot double it. */
export interface Delivery { ok: boolean; status?: number; code?: string; error?: string; again?: boolean }

export const CHANNEL_LIMIT = 10;
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, limit: number): string | undefined => typeof value === 'string' && value.trim() && value.length <= limit ? value.trim() : undefined;

/** Why a channel cannot be used, or undefined. The address itself is never repeated: it is a credential. */
export function channelProblem(channel: unknown): string | undefined {
  if (!record(channel)) return 'A channel is an object with a url.';
  const url = text(channel.url, 2048);
  if (!url || !URL.canParse(url)) return 'A channel needs the webhook address as url.';
  const { protocol, username, password } = new URL(url);
  if (username || password) return 'The webhook address must not carry a user name or password.';
  if (protocol !== 'https:' && !(protocol === 'http:' && channel.allowPrivateHosts === true)) return 'The webhook address must begin with https. For a server of your own network, set allowPrivateHosts; then http works too.';
  if (channel.secret !== undefined && channel.secret !== '' && !text(channel.secret, 512)) return 'secret must be text.';
  return undefined;
}

/** The settings as the program uses them. A mistake costs the one channel it is in and is reported, and never the start. */
export function notificationSettings(raw: unknown, problem: (message: string) => void = () => undefined): NotificationOptions {
  if (!record(raw)) return {};
  const channels: NotificationChannel[] = [];
  for (const [index, item] of (Array.isArray(raw.channels) ? raw.channels : []).entries()) {
    const wrong = channelProblem(item) ?? (channels.length >= CHANNEL_LIMIT ? `At most ${CHANNEL_LIMIT} channels are used.` : undefined);
    if (wrong) { problem(`notifications.channels[${index}] is not used: ${wrong}`); continue; }
    const given = item as Record<string, unknown>, base = text(given.name, 40) ?? text(given.type, 40) ?? new URL(given.url as string).hostname;
    let name = base;
    for (let n = 2; channels.some(channel => channel.name === name); n++) name = `${base} ${n}`;
    channels.push({ name, url: (given.url as string).trim(), ...(text(given.type, 40) ? { type: text(given.type, 40)! } : {}), ...(text(given.secret, 512) ? { secret: text(given.secret, 512)! } : {}), ...(given.allowPrivateHosts === true ? { allowPrivateHosts: true } : {}) });
  }
  const events = Array.isArray(raw.events) ? NOTIFY_EVENTS.filter(event => (raw.events as unknown[]).includes(event)) : undefined;
  return { ...(channels.length ? { channels } : {}), ...(events ? { events } : {}) };
}
