import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { AuditEvent, AuditLog } from '../audit/AuditLog.js';
import type { Notifier } from '../capabilities/notifier.js';
import { downtimeText, type DowntimeReport } from '../core/downtime.js';
import { DEFAULT_NOTIFY_EVENTS, FOUND, type Delivery, type Found, type Notice, type NoticeFacts, type NotificationChannel, type NotificationOptions, type NotifyEvent } from '../core/notifications.js';
import type { HelpKind, HelpRequest } from '../core/taskPorts.js';
import { redactTraceText } from '../ecosystem/TraceExporter.js';
import { atDraft, draftText, type Held } from '../schedules/held.js';
import type { Plan } from '../schedules/plan.js';
import type { RunReport } from '../schedules/export.js';
import { saidOf, type Reader } from '../schedules/said.js';
import type { Why } from '../schedules/why.js';

type Translate = (message: string, values?: unknown[]) => string;

/** Notices that come within this time after one was sent go out together: a proxy that fails takes thirty schedules with it. */
const BURST_MS = 30_000;
/** How long the same trouble stays quiet after a notice. A person who is waited for is reminded sooner. */
const REMIND_MS: Readonly<Record<NotifyEvent | typeof FOUND, number>> = { [FOUND]: 0, human_help: 3600_000, schedule_failed: 24 * 3600_000, circuit_open: 24 * 3600_000, interrupted: 24 * 3600_000, schedule_done: 0 };
const RETRY_MS = [5_000, 60_000];
const LISTED = 8;

/** One trouble, from its first notice until it is over. */
interface Trouble { sentAt: number; repeated: number; /** Of the request that opened it: its later changes are no repetition. */ id?: string }
interface Pending { facts: NoticeFacts; line: string; key: string; /** False when it was settled before it went out. */ open: () => boolean }
export interface Outcome extends Delivery { name: string; type?: string; at: string; attempts: number }

export interface NotificationServices {
  options: () => NotificationOptions | undefined;
  notifier: () => Notifier;
  audit: Pick<AuditLog, 'record'>;
  /** http://127.0.0.1:9510, for the link to where the help is needed. */
  base: string;
  t: () => Translate;
  /** The language and the clock of whoever is told; without it, those of a program. */
  reader?: () => Reader;
  taskOf: (taskId: string) => { name: string; profile: string } | undefined;
  siteOf: (page: number) => string | undefined;
  now?: () => number;
  /** Waits; a test passes its own. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal, ref: false });

/** A script writes what it likes at its end, and a path has the name of a person in it: neither goes to a group. */
function safeWhy(why: Why | undefined): Why | undefined {
  if (!why || why.code === 'PROGRAM_GONE') return undefined;
  const { words: _own, ...values } = why.values ?? {};
  return { code: why.code, values };
}

/** A name an agent or a person gave: one line, short, without what looks like a secret, and without the signs that mention people in a chat. */
const label = (text: string | undefined, limit = 80): string | undefined => {
  const clean = redactTraceText(text ?? '').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').replace(/</g, '‹').replace(/>/g, '›').replace(/@/g, '＠').trim();
  return clean ? [...clean].slice(0, limit).join('') + ([...clean].length > limit ? '…' : '') : undefined;
};
const hostOf = (origin: string | undefined) => { try { return new URL(origin ?? '').host; } catch { return undefined; } };

/** What a strategy put into its result to be told (ecosystem/recipes/service.ts). Titles are what a site wrote. */
function foundIn(result: unknown): Found[] {
  const found = (result as { found?: unknown } | null)?.found;
  return (Array.isArray(found) ? found as Array<Partial<Found>> : []).flatMap(({ text, value, url }) => {
    const said = label(text, 80), shown = label(value, 60);
    return said ? [{ text: said, ...(shown ? { value: shown } : {}), ...(typeof url === 'string' && /^https?:\/\/[^\s<>]{1,600}$/.test(url) ? { url } : {}) }] : [];
  });
}

const HELP: Readonly<Record<HelpKind, string>> = { login: '需要你登录', captcha: '需要你完成人机验证', approval: '需要你确认', other: '需要你帮忙' };

/**
 * Tells people elsewhere when something needs them (#111). It listens to what Waymark does anyway and never holds it
 * up: sending happens afterwards, and a failure is in the ledger and nowhere else. A trouble is told once, however often
 * it comes back; when it is over, the next one is new.
 */
export class Notifications {
  private readonly troubles = new Map<string, Trouble>();
  private readonly results = new Map<string, Outcome>();
  private readonly closed = new AbortController();
  private queue: Pending[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private lastFlush = -Infinity;
  /** Messages to one channel keep their order; one that is tried again holds up no other channel. */
  private readonly sending = new Map<string, Promise<unknown>>();
  private readonly now: () => number;
  private readonly sleep: NonNullable<NotificationServices['sleep']>;

  constructor(private readonly services: NotificationServices) {
    this.now = services.now ?? Date.now;
    this.sleep = services.sleep ?? wait;
  }

  private channels(): NotificationChannel[] { return this.services.options()?.channels ?? []; }
  private wants(event: NotifyEvent | typeof FOUND): boolean { return this.channels().length > 0 && (event === FOUND || (this.services.options()?.events ?? DEFAULT_NOTIFY_EVENTS).includes(event)); }
  /** How the last message to each channel went, for the settings page. */
  lastOutcome(name: string): Outcome | undefined { return this.results.get(name); }

  /** Follows help requests from their making to their end. The words an agent wrote may quote a page, so only their kind goes out. */
  onHelp(item: HelpRequest): void {
    const task = this.services.taskOf(item.taskId), site = item.page === undefined ? undefined : hostOf(this.services.siteOf(item.page));
    const key = `help ${task?.profile ?? ''} ${item.kind} ${site ?? item.taskId}`;
    if (item.status === 'resolved') { this.settle(key); return; }
    if (item.status !== 'pending') { this.withdraw(key, item.id); return; }
    this.report(key, { event: 'human_help', task: label(task?.name), profile: task?.profile, reason: this.services.t()(HELP[item.kind]), site,
      link: `${this.services.base}${item.page === undefined ? '/home' : `/copilot/${item.page}`}` }, item.id);
  }

  /** A run by the clock that ended. One somebody started by hand has that somebody in front of it. */
  onRun(plan: Plan & { id: string }, run: RunReport): void {
    const { held, startedBy } = run;
    if (atDraft(run)) { if (startedBy?.by !== 'person') this.onDraft(plan, held, run.recipeRun ?? run.at); return; }
    if (run.trigger !== 'scheduled') return;
    const key = `schedule ${plan.id}`, t = this.services.t(), base = { task: label(plan.name), profile: plan.profile ?? (plan.module ? undefined : 'default'), link: `${this.services.base}/home#/schedules` };
    if (run.status === 'succeeded') {
      this.settle(key);
      const found = plan.recipe ? foundIn(run.result) : [];
      if (found.length) this.report(`${key} ${run.run}`, { event: FOUND, ...base, profile: undefined, reason: label(run.summary, 300), found });
      else this.report(`${key} ${run.run}`, { event: 'schedule_done', ...base, ...(run.rows === undefined ? {} : { reason: t('返回 {0} 行', [run.rows]) }) });
      return;
    }
    // Whoever stopped a run knows, and one whose time box was over goes on the next time.
    if (run.code === 'STOPPED' || run.code === 'TIME_BOX') return;
    // What a module or a recipe stopped with may hold text of a page; its code, when it is one, does not.
    const code = /^[A-Z][A-Z0-9_]{2,40}$/.test(run.code ?? '') ? run.code : undefined;
    this.report(key, { event: 'schedule_failed', ...base, reason: label(saidOf({ ...run, code, message: plan.url ? run.message : '', why: safeWhy(run.why) }, this.services.reader?.() ?? { t, locale: 'en', zone: 'UTC' }), 300) ?? code ?? (plan.module ? t('模块报告了错误') : t('自动化没有做完')), ...(plan.url ? { site: hostOf(plan.url) } : {}) });
  }

  /** A run waits at its draft for a person (#476, #504). Which fields were changed and by whom is said; what stands in them is for the page behind the link. */
  private onDraft({ id, name, profile = 'default' }: Plan & { id: string }, held: Held | undefined, run: string): void {
    const { t, locale } = this.services.reader?.() ?? { t: this.services.t(), locale: 'en' };
    // What came from elsewhere is something else each time. The same change is told once, until the person has allowed it.
    this.report(`held ${id} ${held && !held.open ? held.grantAt : run}`, { event: 'human_help', task: label(name), profile, reason: label(draftText(held, { t, locale }), 300), link: `${this.services.base}/home#/schedules?open=${encodeURIComponent(id)}` });
  }

  /** Circuit breakers of network exits and of workflows are both in the ledger, also those of other engine processes. */
  onLedger({ action, profile, detail }: Pick<AuditEvent, 'action' | 'profile' | 'detail'>): void {
    const facts = (detail ?? {}) as { egress?: string; profile?: string; layer?: string; netError?: string; reason?: string };
    // The exit's name can hold the address of a proxy, so the notice names the account that uses it.
    if (action === 'egress.circuit_open') this.report(`egress ${facts.egress}`, { event: 'circuit_open', profile: facts.profile, reason: this.services.t()('网络出口连续失败，已暂停（{0}）', [label(facts.netError ?? facts.layer) ?? '-']), link: `${this.services.base}/home#/network` });
    if (action === 'egress.circuit_closed') this.settle(`egress ${facts.egress}`);
    if (action === 'ecosystem.breaker_tripped') this.report(`breaker ${profile ?? 'default'}`, { event: 'circuit_open', profile: profile ?? 'default', reason: this.services.t()('自动化已停止：{0}', [label(facts.reason, 160) ?? '-']), link: `${this.services.base}/home#/network` });
    if (action === 'ecosystem.breaker_reset') this.settle(`breaker ${profile ?? 'default'}`);
  }

  /** Waymark was gone for a while and nobody had closed it (#221). Each time is a trouble of its own. */
  onResumed(gap: DowntimeReport): void {
    const t = this.services.t(), names = gap.missed.slice(0, LISTED).map(name => label(name, 40)).filter(Boolean).join(t('、'));
    this.report(`downtime ${gap.from}`, { event: 'interrupted', reason: `${downtimeText(t, gap)}${names ? `${t('：')}${names}${gap.missed.length > LISTED ? '…' : ''}` : ''}`, link: `${this.services.base}/home#/schedules` });
  }

  private settle(key: string): void { this.troubles.delete(key); }
  /** Somebody took it on, or who asked gave up: what was not sent yet is not needed any more. One that was sent stays known, so that asking again soon is no second trouble. */
  private withdraw(key: string, id: string): void {
    const trouble = this.troubles.get(key);
    if (trouble?.id === id && this.queue.some(item => item.key === key)) this.settle(key);
  }

  private report(key: string, { event, ...given }: Omit<NoticeFacts, 'at' | 'event'> & { event: NotifyEvent | typeof FOUND }, id?: string): void {
    if (this.closed.signal.aborted || !this.wants(event)) return;
    const now = this.now(), known = this.troubles.get(key);
    if (known && (id !== undefined && known.id === id)) return;
    if (known && now - known.sentAt < REMIND_MS[event]) { known.repeated++; known.id = id; return; }
    for (const [other, { sentAt }] of this.troubles) if (now - sentAt > 7 * 24 * 3600_000) this.troubles.delete(other);
    const trouble: Trouble = { sentAt: now, repeated: 0, id };
    if (REMIND_MS[event]) this.troubles.set(key, trouble);
    const facts: NoticeFacts = Object.fromEntries(Object.entries({ event, at: new Date(now).toISOString(), ...given, ...(known?.repeated ? { repeated: known.repeated } : {}) }).filter(([, value]) => value !== undefined)) as unknown as NoticeFacts;
    this.queue.push({ facts, line: this.line(facts), key, open: () => !REMIND_MS[event] || this.troubles.get(key) === trouble });
    if (this.timer) return;
    // The first one goes out at once; those that follow it wait for one another.
    const rest = this.lastFlush + BURST_MS - now;
    if (rest <= 0) queueMicrotask(() => this.flush());
    else (this.timer = setTimeout(() => this.flush(), rest)).unref();
  }

  private line({ task, profile, site, reason, repeated, found = [] }: NoticeFacts): string {
    const t = this.services.t(), who = [task, site, profile && profile !== 'default' ? t('账号 {0}', [label(profile)]) : undefined].filter(Boolean).join(' · ');
    // On a phone the link beside each thing is what one taps; the page of the schedule is on the computer.
    const things = found.map(({ text, value, url }) => `\n· ${text}${value ? ` — ${value}` : ''}${url ? `\n${url}` : ''}`).join('');
    return `${[who, reason].filter(Boolean).join(t('：'))}${repeated ? t('（上次通知后又发生 {0} 次）', [repeated]) : ''}${things}`;
  }

  /** Sends what has gathered. Public for a test that does not wait. */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const items = this.queue.filter(item => item.open());
    this.queue = [];
    if (!items.length || this.closed.signal.aborted) return;
    this.lastFlush = this.now();
    const notice = this.compose(items);
    for (const channel of this.channels()) this.sending.set(channel.name, (this.sending.get(channel.name) ?? Promise.resolve()).then(() => this.deliver(channel, notice, RETRY_MS)).catch(() => undefined));
  }

  private compose(items: Pending[]): Notice {
    const t = this.services.t(), events = new Set(items.map(({ facts }) => facts.event)), [first] = items;
    const titles: Record<string, string> = { human_help: t('AI 停下来等你'), schedule_failed: t('定时任务没有成功'), circuit_open: t('已自动暂停'), interrupted: t('Waymark 中断过'), schedule_done: t('定时任务已完成'), [FOUND]: t('有新发现') };
    // "Waymark" always stands in front: bots that only take messages with a keyword can be given that one.
    const title = `Waymark${t('：')}${items.length === 1 ? titles[first.facts.event] : t('{0} 件事需要看一下', [items.length])}`;
    const lines = items.slice(0, LISTED).map(({ line, facts }) => events.size > 1 ? `${titles[facts.event]} — ${line}` : line);
    if (items.length > LISTED) lines.push(t('另外还有 {0} 件', [items.length - LISTED]));
    return { title, lines, urgent: events.has('human_help'), facts: items.map(({ facts }) => facts), link: items.length === 1 ? first.facts.link : `${this.services.base}/home` };
  }

  private async deliver(channel: NotificationChannel, notice: Notice, pauses: readonly number[]): Promise<Outcome> {
    let result: Delivery = { ok: false }, attempts = 0;
    const current = () => !this.closed.signal.aborted && this.channels().some(active => isDeepStrictEqual(active, channel));
    const cancelled = (): Outcome => ({ name: channel.name, at: new Date(this.now()).toISOString(), attempts, ok: false, error: 'Delivery stopped. Check the channel settings.' });
    for (;;) {
      if (!current()) return cancelled();
      attempts++;
      try { result = await this.services.notifier().notify(notice, channel, this.closed.signal); }
      catch (error) { result = { ok: false, error: error instanceof Error ? error.message : String(error) }; }
      if (!current()) return cancelled();
      if (result.ok || !result.again || attempts > pauses.length) break;
      try { await this.sleep(pauses[attempts - 1], this.closed.signal); } catch { break; }
    }
    if (!current()) return cancelled();
    // Another provider may put the address into its words.
    const error = result.error?.replaceAll(channel.url, '[webhook]').replaceAll(channel.secret || '\0', '[secret]').slice(0, 300);
    const outcome: Outcome = { ok: result.ok, name: channel.name, ...(channel.type ? { type: channel.type } : {}), at: new Date(this.now()).toISOString(), attempts, ...(result.status === undefined ? {} : { status: result.status }), ...(result.code === undefined ? {} : { code: String(result.code).slice(0, 40) }), ...(error ? { error } : {}) };
    this.results.set(channel.name, outcome);
    const { at: _at, ok: _ok, error: _error, ...detail } = outcome;
    try { this.services.audit.record({ action: outcome.ok ? 'notification.sent' : 'notification.failed', status: outcome.ok ? 'success' : 'failure', detail: { ...detail, events: notice.facts.map(({ event }) => event) }, ...(error ? { error } : {}) }); }
    catch { /* the ledger never decides about a notice */ }
    return outcome;
  }

  /** One message to a channel, or to all, now, whatever was sent before. */
  async test(name?: string): Promise<Outcome[]> {
    const t = this.services.t(), at = new Date(this.now()).toISOString(), link = `${this.services.base}/home`;
    const notice: Notice = { title: `Waymark${t('：')}${t('这是一条测试通知')}`, lines: [t('能看到这条消息，说明以后有事会发到这里。')], urgent: false, link, facts: [{ event: 'test', at, link }] };
    return await Promise.all(this.channels().filter(channel => name === undefined || channel.name === name).map(channel => this.deliver(channel, notice, [])));
  }

  /** Waits for what is on its way; for tests. */
  async settled(): Promise<void> { await new Promise(done => setImmediate(done)); await Promise.all(this.sending.values()); }
  close(): void { this.closed.abort(); clearTimeout(this.timer); this.queue = []; }
}
