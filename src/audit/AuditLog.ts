import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import type { AuditMode, AuditOptions, SnapshotResult } from '../core/options.js';
import { fromRoot } from '../core/paths.js';
import { inThread } from '../core/thread.js';
import { currentActor, SYSTEM_ACTOR, type Actor } from './Actor.js';
import { AuditWriter, DEFAULT_WRITER_OPTIONS, listLedgerSegments, pendingLines, readFileTailLines } from './AuditWriter.js';
import type { AuditEvent } from './AuditEvent.js';
import { countsAsStep, forEachLine, forEachLineAsync, type LedgerCut, type LedgerOutput, LedgerWindow } from './ledgerRead.js';
import { LedgerFollower } from './ledgerFollow.js';
import type { findInLedger, holdsOlder, sweepLedger, sweepScreens } from './ledgerSweep.js';

export type { AuditEvent };

const SWEEP = new URL('./ledgerSweep.js', import.meta.url).href;

const SECRET_PARAM = /pass|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|auth|sig(nature)?$|session|sid$|ticket|otp|code$|credential/i;
const COMPACT_SKIP_ACTIONS = new Set(['tabs.list', 'wait', 'mouse.ambient', 'history.visit']);

// All AuditLog instances and the exit hook see the exact JSON queued for storage.
// The wrapper distinguishes consecutive saves of identical content to the same path.
const pendingSnapshots = new Map<string, { json: string }>();
const pendingScreenshots = new Map<string, Buffer>();
let mediaExitHook = false;
function registerMediaExitFlush(): void {
  if (mediaExitHook) return;
  mediaExitHook = true;
  process.once('exit', () => {
    for (const [filePath, snap] of pendingSnapshots) {
      try { atomicWriteFileSync(filePath, snap.json); } catch { /* exiting */ }
    }
    for (const [filePath, bytes] of pendingScreenshots) {
      try { writeFileSync(filePath, bytes); } catch { /* exiting */ }
    }
  });
}

export function redactUrl(url: string): string {
  if (!url || !/[?#]/.test(url)) return url;
  try {
    const parsed = new URL(url);
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SECRET_PARAM.test(key)) { parsed.searchParams.set(key, '***'); changed = true; }
    }
    if (parsed.hash && /=/.test(parsed.hash)) {
      const params = new URLSearchParams(parsed.hash.slice(1));
      let hashChanged = false;
      for (const key of [...params.keys()]) if (SECRET_PARAM.test(key)) { params.set(key, '***'); hashChanged = true; }
      if (hashChanged) { parsed.hash = params.toString(); changed = true; }
    }
    return changed ? parsed.toString().replace(/%2A%2A%2A/g, '***') : url;
  } catch { return url; }
}

function redactPlace(place?: { url: string; title: string }) { return place ? { ...place, url: redactUrl(place.url) } : place; }

export interface PruneResult { cutoff: string; kept: number; removed: number; snapshotsRemoved: number; screenshotsRemoved: number; /** Of the entries with their snapshots, and of the pictures. */ removedBytes: { steps: number; screenshots: number }; dryRun: boolean }

export class AuditLog {
  private readonly directory: string;
  private readonly eventsPath: string;
  private readonly writer: AuditWriter;
  private sequence = 0;
  private session = 'default';
  private recent: AuditEvent[] = [];
  private completeInMemory = true;
  private labels = new Map<string, string>();
  private cache = new Map<string, { sig: string; events: AuditEvent[]; timer: NodeJS.Timeout }>();
  private readonly follower = new LedgerFollower({ latestSequence: () => this.sequence, tail: () => this.recent, fill: (window, since, having) => this.fill(window, since, having) });
  private today = { day: '', count: 0 };
  private sweeping: Promise<unknown> = Promise.resolve();
  readonly run = randomUUID().slice(0, 8);
  private static readonly RECENT_LIMIT = 1000;
  private static readonly CACHE_MS = 15000;
  private static readonly CACHE_WINDOWS = 4;
  private static readonly CACHE_EVENTS = 2000;
  redactUrls = true;
  mode: AuditMode = 'full';
  persist = true;
  onRecord?: (event: AuditEvent) => void;
  private profileOf?: (pageId: number) => string | undefined;

  constructor(directory: string, options: Partial<AuditOptions> = {}) {
    this.directory = fromRoot(directory);
    mkdirSync(join(this.directory, 'snapshots'), { recursive: true });
    mkdirSync(join(this.directory, 'screens'), { recursive: true });
    this.eventsPath = join(this.directory, 'events.jsonl');
    registerMediaExitFlush();
    this.writer = AuditWriter.for(this.directory);
    this.writer.onEvicted = eviction => { this.recordRetention(eviction); };
    this.configure(options);
    this.load();
  }

  configure(options: Partial<AuditOptions>): void {
    if (options.redactUrls !== undefined) this.redactUrls = options.redactUrls !== false;
    if (options.mode) this.mode = options.mode;
    this.writer.configure({
      maxSegmentBytes: options.maxSegmentBytes ?? DEFAULT_WRITER_OPTIONS.maxSegmentBytes,
      maxSegments: options.maxSegments ?? DEFAULT_WRITER_OPTIONS.maxSegments,
      flushIntervalMs: options.flushIntervalMs ?? DEFAULT_WRITER_OPTIONS.flushIntervalMs,
      maxSnapshots: options.maxSnapshots ?? DEFAULT_WRITER_OPTIONS.maxSnapshots,
      maxScreenshots: options.maxScreenshots ?? DEFAULT_WRITER_OPTIONS.maxScreenshots,
      maxScreenshotBytes: options.maxScreenshotBytes ?? DEFAULT_WRITER_OPTIONS.maxScreenshotBytes,
    });
  }

  /** Startup reads only the tail of the newest segments (issue #18), however large the ledger is. */
  private load(): void {
    this.recent = [];
    this.sequence = 0;
    const day = localDay(new Date().toISOString());
    this.today = { day, count: 0 };
    const segments = listLedgerSegments(this.directory);
    let lines: string[] = [];
    let unread = segments.length;
    while (unread > 0 && lines.length < AuditLog.RECENT_LIMIT) lines = [...readFileTailLines(segments[--unread], AuditLog.RECENT_LIMIT - lines.length), ...lines];
    this.completeInMemory = unread === 0 && lines.length < AuditLog.RECENT_LIMIT;
    const seen = new Set<string>();
    let lastSeq = 0;
    for (const line of [...lines, ...pendingLines(this.directory)]) {
      try {
        const event = JSON.parse(line) as AuditEvent;
        if (event.id && seen.has(event.id)) continue;
        seen.add(event.id);
        this.recent.push(event);
        lastSeq = Math.max(lastSeq, event.sequence ?? 0);
        if (countsAsStep(line, day)) this.today.count++;
      } catch { /* a torn line is skipped, the file stays untouched */ }
    }
    if (this.recent.length > AuditLog.RECENT_LIMIT) this.recent.splice(0, this.recent.length - AuditLog.RECENT_LIMIT);
    this.sequence = Math.max(this.recent.length, lastSeq);
    // A busy day runs past the tail: count the rest of it once the app is up.
    if (!this.completeInMemory && this.recent.length && localDay(this.recent[0].timestamp) === day) {
      setTimeout(() => { void this.recountToday(day, this.recent[0]?.timestamp ?? '').catch(() => undefined); }, 5000).unref();
    }
  }

  /** Add today's steps older than `before`, which load() did not read. */
  private async recountToday(day: string, before: string): Promise<void> {
    const midnight = Date.parse(`${day}T00:00:00.000Z`);
    let missed = 0;
    for (const seg of listLedgerSegments(this.directory)) {
      if (statSync(seg).mtimeMs >= midnight) await forEachLineAsync(seg, line => { if (countsAsStep(line, day, before)) missed++; }, `"timestamp":"${day}`);
    }
    if (this.today.day === day) this.today.count += missed;
  }

  todayActions(): number {
    const day = localDay(new Date().toISOString());
    if (this.today.day !== day) this.today = { day, count: 0 };
    return this.today.count;
  }

  latestSequence(): number { return this.sequence; }

  /** True when `this.recent` holds every event at or after `sinceIso`, allowing 0-disk timeline queries (#21). */
  coversSince(sinceIso: string): boolean {
    if (!sinceIso) return this.completeInMemory;
    if (this.completeInMemory) return true;
    return this.recent.length > 0 && this.recent[0].timestamp <= sinceIso;
  }

  flush(): Promise<void> { return this.writer.flush(); }
  get root(): string { return this.directory; }

  setSession(name: string): void { this.session = name; }
  getSession(): string { return this.session; }
  labelSession(key: string, label: string): void { this.labels.set(key, label); }
  sessionLabel(key: string): string | undefined { return this.labels.get(key); }
  setProfileOf(lookup: (pageId: number) => string | undefined): void { this.profileOf = lookup; }

  saveSnapshot(snapshot: Omit<SnapshotResult, 'hash'>): SnapshotResult {
    const hash = createHash('sha256').update(snapshot.text).digest('hex');
    const complete: SnapshotResult = { ...snapshot, hash };
    if (this.mode !== 'full') return complete;
    const filePath = resolve(this.directory, 'snapshots', `${snapshot.id}.json`);
    const pending = { json: JSON.stringify(complete) };
    pendingSnapshots.set(filePath, pending);
    this.writer.writeSnapshotAsync(filePath, pending.json, () => {
      if (pendingSnapshots.get(filePath) === pending) pendingSnapshots.delete(filePath);
    });
    return complete;
  }

  saveScreenshot(eventId: string, bytes: Buffer, extension = 'jpg'): string | undefined {
    const name = `${eventId}.${extension}`;
    if (!AuditLog.safeName(name)) return undefined;
    writeFileSync(join(this.directory, 'screens', name), bytes);
    this.writer.countScreenshot(bytes.length);
    return name;
  }

  /** Asynchronous off-main-thread screenshot write for hot background thumbnails (issues #18, #21). */
  saveScreenshotAsync(eventId: string, bytes: Buffer, extension = 'jpg'): string | undefined {
    if (this.mode === 'off') return undefined;
    const name = `${eventId}.${extension}`;
    if (!AuditLog.safeName(name)) return undefined;
    const filePath = resolve(this.directory, 'screens', name);
    pendingScreenshots.set(filePath, bytes);
    this.writer.writeScreenshotAsync(filePath, bytes, () => {
      if (pendingScreenshots.get(filePath) === bytes) pendingScreenshots.delete(filePath);
    });
    return name;
  }

  screenshotBytes(name: string): Buffer | undefined {
    if (!AuditLog.safeName(name)) return undefined;
    return pendingScreenshots.get(resolve(this.directory, 'screens', name));
  }

  screenshotPath(name: string): string | undefined {
    if (!AuditLog.safeName(name)) return undefined;
    const path = resolve(this.directory, 'screens', name);
    if (pendingScreenshots.has(path)) {
      writeFileSync(path, pendingScreenshots.get(path)!);
      pendingScreenshots.delete(path);
    }
    return existsSync(path) ? path : undefined;
  }

  static safeName(name: string): boolean { return /^[A-Za-z0-9-]{6,64}\.(jpg|png)$/.test(name); }

  record(input: Omit<AuditEvent, 'id' | 'sequence' | 'timestamp' | 'session' | 'run'> & { session?: string }): AuditEvent {
    const actor = input.actor ?? currentActor();
    const key = actor ? sessionKey(actor) : undefined;
    const session = input.session ?? (key && this.labels.get(key)) ?? actor?.session ?? this.session;
    const profile = input.profile ?? (input.pageId !== undefined ? this.profileOf?.(input.pageId) : undefined);
    const event: AuditEvent = {
      id: randomUUID(), sequence: ++this.sequence, timestamp: new Date().toISOString(),
      ...input, ...(profile && profile !== 'default' ? { profile } : {}), session, run: this.run, ...(actor ? { actor } : {})
    };
    if (this.redactUrls) {
      event.before = redactPlace(event.before);
      event.after = redactPlace(event.after);
      const target = event.target as { url?: unknown } | undefined;
      if (target && typeof target.url === 'string') event.target = { ...target, url: redactUrl(target.url) };
    }
    return this.commit(event);
  }

  ingest(event: AuditEvent): AuditEvent {
    return this.commit({ ...event, sequence: ++this.sequence, run: this.run });
  }

  private shouldPersistToDisk(event: AuditEvent): boolean {
    if (!this.persist) return false;
    // Even with the step ledger off, who changed settings, who connected or was refused, what stopped for a person and what a limit removed stays on record.
    if (this.mode === 'off') return /^(?:settings|agent|access|challenge|audit)\./.test(event.action);
    if (this.mode === 'compact') {
      if (event.status !== 'failure' && (COMPACT_SKIP_ACTIONS.has(event.action) || event.action.startsWith('idle.'))) return false;
    }
    return true;
  }

  private commit(event: AuditEvent): AuditEvent {
    if (this.shouldPersistToDisk(event)) this.writer.enqueue(JSON.stringify(event));
    if (event.status === 'success' || event.status === 'failure') { this.todayActions(); this.today.count++; }
    this.recent.push(event);
    if (this.recent.length > AuditLog.RECENT_LIMIT * 1.2) {
      this.recent.splice(0, this.recent.length - AuditLog.RECENT_LIMIT);
      this.completeInMemory = false;
    }
    try { this.onRecord?.(event); } catch { /* relay isolation */ }
    return event;
  }

  attachScreenshot(event: AuditEvent, name: string): void {
    event.screenshot = name;
    this.record({ action: 'trace.screenshot', status: 'info', pageId: event.pageId, actor: event.actor, session: event.session, detail: { eventId: event.id, file: name } });
  }

  list(limit = 100, filter?: (event: AuditEvent) => boolean): AuditEvent[] {
    const result: AuditEvent[] = [];
    for (let index = this.recent.length - 1; index >= 0 && result.length < limit; index--) {
      if (!filter || filter(this.recent[index])) result.push(this.recent[index]);
    }
    return result;
  }

  /** As `list`, for any number: what is no longer in memory comes from the ledger files. */
  async latest(limit = 100, filter?: (event: AuditEvent) => boolean): Promise<AuditEvent[]> {
    const near = this.list(limit, filter);
    if (near.length >= limit || limit <= AuditLog.RECENT_LIMIT || this.completeInMemory) return near;
    return (await this.scan('', filter, Math.trunc(limit) || Infinity)).reverse();
  }

  private signature(segments: string[]): string {
    return `${this.sequence}:${segments.map(p => `${p}:${existsSync(p) ? statSync(p).size : 0}`).join('|')}`;
  }

  /** Segments that may hold entries at or after `since`; a rotated one stopped growing at its mtime. */
  private segmentsSince(since: string): string[] {
    const sinceMs = since ? Date.parse(since) : 0;
    return listLedgerSegments(this.directory).filter(seg => {
      if (!(sinceMs > 0) || seg === this.eventsPath) return true;
      try { return statSync(seg).mtimeMs + 5000 >= sinceMs; } catch { return false; }
    });
  }

  /** Reads the files in one go: for tests. Whatever serves requests uses read(). */
  all(since = ''): AuditEvent[] {
    const segments = this.segmentsSince(since);
    const sig = this.signature(segments);
    const cached = this.cache.get(since);
    if (cached && cached.sig === sig) return cached.events;
    const window = new LedgerWindow(since);
    for (const seg of segments) forEachLine(seg, line => window.add(line));
    for (const line of pendingLines(this.directory)) window.add(line);
    this.remember(since, sig, window.events);
    return window.events;
  }

  /** `having`: words that every entry `filter` takes is written with (entryWith). The others are passed over without being parsed. */
  async read(since = '', filter?: (event: AuditEvent) => boolean, having?: string): Promise<AuditEvent[]> {
    return this.scan(since, filter, undefined, having);
  }

  /** Stream each distinct event in order. No later screenshot links are attached to already visited rows. */
  async visit(since: string, visitor: (event: AuditEvent) => void): Promise<void> {
    await this.scan(since, undefined, visitor);
  }

  private async scan(since: string, filter?: (event: AuditEvent) => boolean, output?: LedgerOutput, having?: string): Promise<AuditEvent[]> {
    const segments = this.coversSince(since) ? undefined : this.segmentsSince(since);
    const sig = segments && since && !filter && output === undefined ? this.signature(segments) : undefined;
    const cached = sig ? this.cache.get(since) : undefined;
    if (cached && cached.sig === sig) return cached.events;
    const window = new LedgerWindow(since, filter, output);
    await this.fill(window, since, having, segments);
    const events = window.events;
    if (sig) this.remember(since, sig, events);
    return events;
  }

  /** Puts everything from `since` on into a window: from memory when all of it is there (no `segments`), else from these files. */
  private async fill(window: LedgerWindow, since: string, having?: string, segments = this.coversSince(since) ? undefined : this.segmentsSince(since)): Promise<void> {
    if (!segments) {
      for (const item of this.recent) if (!since || item.timestamp >= since) window.push(item.screenshot ? item : { ...item });
      return;
    }
    // One tick: which files, the lines not on disk yet, and the active file itself, which a rotation may rename while this reads.
    const pending = pendingLines(this.directory);
    const active = segments.at(-1) === this.eventsPath ? openSync(this.eventsPath, 'r') : undefined;
    try {
      for (const seg of active === undefined ? segments : segments.slice(0, -1)) {
        await forEachLineAsync(seg, line => window.add(line), having).catch((error: NodeJS.ErrnoException) => {
          if (error?.code !== 'ENOENT' || error.syscall !== 'open' || error.path !== seg) throw error;
        });
      }
    } catch (error) {
      if (active !== undefined) closeSync(active);
      throw error;
    }
    if (active !== undefined) await forEachLineAsync(active, line => window.add(line), having);
    for (const line of pending) window.add(line);
  }

  /** As `read`, for whoever asks for the same entries again and again; `key` names them (ledgerFollow.ts). */
  follow(key: string, since: string, filter: (event: AuditEvent) => boolean, having?: string): Promise<AuditEvent[]> {
    return this.follower.entries(key, since, filter, having);
  }

  /** How much of the files `read` would go through; nothing when memory has it all. */
  bytesSince(since: string): number {
    return this.coversSince(since) ? 0 : this.segmentsSince(since).reduce((bytes, file) => bytes + (statSync(file, { throwIfNoEntry: false })?.size ?? 0), 0);
  }

  /** For work that takes all entries from `since` on: `name` of `module` gets the ledger as it is now (ledgerRead.ts eventsOf), in a thread of its own. */
  async aside<Work extends (cut: LedgerCut, ...args: never[]) => unknown>(module: string, name: string, since: string, ...args: Parameters<Work> extends [LedgerCut, ...infer Rest] ? Rest : never): Promise<Awaited<ReturnType<Work>>> {
    // One tick, as in fill().
    const files = this.segmentsSince(since), pending = pendingLines(this.directory);
    const active = files.at(-1) === this.eventsPath ? openSync(files.pop()!, 'r') : undefined;
    try { return await inThread<Work>(module, name, ...[{ since, files, pending, ...(active === undefined ? {} : { active }) }, ...args] as unknown as Parameters<Work>); }
    finally { if (active !== undefined) closeSync(active); }
  }

  private remember(since: string, sig: string, events: AuditEvent[]): void {
    const drop = (key: string) => { clearTimeout(this.cache.get(key)?.timer); this.cache.delete(key); };
    drop(since);
    if (!since || events.length > AuditLog.CACHE_EVENTS) return;
    if (this.cache.size >= AuditLog.CACHE_WINDOWS) drop(this.cache.keys().next().value!);
    const timer = setTimeout(() => this.cache.delete(since), AuditLog.CACHE_MS);
    timer.unref?.();
    this.cache.set(since, { sig, events, timer });
  }

  /** An entry with its basis. One outside the resident tail is looked for in all of the ledger. */
  async get(id: string): Promise<{ event: AuditEvent; snapshot?: SnapshotResult } | undefined> {
    const event = this.recent.find(item => item.id === id) ?? await this.stored(id);
    if (!event) return undefined;
    if (!event.screenshot) {
      const link = this.recent.find(item => item.action === 'trace.screenshot' && (item.detail as { eventId?: string })?.eventId === id);
      const file = (link?.detail as { file?: string } | undefined)?.file ?? (this.screenshotPath(`${id}.jpg`) ? `${id}.jpg` : undefined);
      if (file) event.screenshot = file;
    }
    return { event, snapshot: event.basisSnapshotId ? this.storedSnapshot(event.basisSnapshotId) : undefined };
  }

  storedSnapshot(id: string): SnapshotResult | undefined {
    const path = resolve(this.directory, 'snapshots', `${id}.json`);
    const json = pendingSnapshots.get(path)?.json ?? (existsSync(path) ? readFileSync(path, 'utf8') : undefined);
    return json === undefined ? undefined : JSON.parse(json) as SnapshotResult;
  }

  private async stored(id: string): Promise<AuditEvent | undefined> {
    if (!id) return undefined;
    await this.writer.flush();
    return await inThread<typeof findInLedger>(SWEEP, 'findInLedger', this.directory, id);
  }

  /** Removes what is older than `days`. One sweep at a time; entries are recorded and read meanwhile. */
  async prune(days: number, dryRun = false): Promise<PruneResult> {
    if (!(days > 0)) throw new Error('days must be a positive number');
    const run = this.sweeping.then(() => this.sweep(new Date(Date.now() - days * 86400000).toISOString(), dryRun));
    this.sweeping = run.catch(() => undefined);
    return await run;
  }

  private async sweep(cutoff: string, dryRun: boolean): Promise<PruneResult> {
    await this.writer.flush();
    // Old entries in the file that is written now go with it into a closed segment, which can be rewritten.
    if (!dryRun && existsSync(this.eventsPath) && await inThread<typeof holdsOlder>(SWEEP, 'holdsOlder', this.eventsPath, cutoff)) await this.writer.closeSegment();
    const day = localDay(new Date().toISOString());
    const { oldest, stepsOfDay, ...swept } = await inThread<typeof sweepLedger>(SWEEP, 'sweepLedger', this.directory, cutoff, day, dryRun);
    if (!dryRun && swept.removed) this.forget(cutoff, oldest, day, stepsOfDay);
    return { cutoff, ...swept, dryRun };
  }

  /** What was removed on disk goes from memory too. */
  private forget(cutoff: string, oldest: string | undefined, day: string, stepsOfDay: number): void {
    for (const entry of this.cache.values()) clearTimeout(entry.timer);
    this.cache.clear();
    this.follower.clear();
    this.recent = this.recent.filter(event => event.timestamp >= cutoff);
    if (this.today.day === day) this.today.count = Math.max(0, this.today.count - stepsOfDay);
    if (oldest === undefined || this.recent.length > 0 && this.recent[0].timestamp < oldest) this.completeInMemory = true;
  }

  async pruneScreenshots(days: number): Promise<number> {
    return days > 0 ? await inThread<typeof sweepScreens>(SWEEP, 'sweepScreens', this.directory, Date.now() - days * 86400000) : 0;
  }

  /** Keep at most this many snapshot and screenshot files, and screenshots of at most this many bytes (0 = all), in the background. */
  async enforceMediaBudgets(maxSnapshots: number, maxScreenshots: number, maxScreenshotBytes = 0): Promise<void> {
    await this.writer.evictExcessFiles('snapshots', maxSnapshots);
    await this.writer.evictExcessFiles('screens', maxScreenshots, maxScreenshotBytes);
  }

  /** What a limit removed: a picture that an entry names and that is gone was not lost, and the setting that did it is named (#89). */
  recordRetention(detail: { folder: string; removed: number; freedBytes?: number; setting: string; limit: number; oldestKept?: string }): void {
    this.record({ action: 'audit.retention', status: 'info', actor: SYSTEM_ACTOR, detail });
  }
}

export function sessionKey(actor: Actor): string {
  return actor.session ? `s:${actor.session}` : `a:${actor.agent}${actor.window ? '/' + actor.window : ''}`;
}

function localDay(iso: string): string { return iso.slice(0, 10); }
