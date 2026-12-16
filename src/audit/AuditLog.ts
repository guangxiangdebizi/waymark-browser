import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import type { AuditMode, AuditOptions, SnapshotResult } from '../core/options.js';
import { fromRoot } from '../core/paths.js';
import { currentActor, type Actor } from './Actor.js';
import { AuditWriter, DEFAULT_WRITER_OPTIONS, listLedgerSegments, pendingLines, readFileTailLines } from './AuditWriter.js';
import type { AuditEvent } from './AuditEvent.js';
import { countsAsStep, forEachLine, forEachLineAsync, LedgerWindow } from './ledgerRead.js';

export type { AuditEvent };

const SECRET_PARAM = /pass|pwd|token|secret|api[-_]?key|apikey|access[-_]?key|auth|sig(nature)?$|session|sid$|ticket|otp|code$|credential/i;
const COMPACT_SKIP_ACTIONS = new Set(['tabs.list', 'wait', 'mouse.ambient', 'history.visit']);

/** Process-wide pending async snapshots/screenshots so synchronous re-reads or new AuditLog instances see them immediately. */
const pendingSnapshots = new Map<string, SnapshotResult>();
const pendingScreenshots = new Map<string, Buffer>();
let mediaExitHook = false;
function registerMediaExitFlush(): void {
  if (mediaExitHook) return;
  mediaExitHook = true;
  process.once('exit', () => {
    for (const [filePath, snap] of pendingSnapshots) {
      try { atomicWriteFileSync(filePath, JSON.stringify(snap, null, 2)); } catch { /* exiting */ }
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

export interface PruneResult { cutoff: string; kept: number; removed: number; snapshotsRemoved: number; screenshotsRemoved: number; dryRun: boolean }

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
  private today = { day: '', count: 0 };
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
      if (statSync(seg).mtimeMs >= midnight) await forEachLineAsync(seg, line => { if (countsAsStep(line, day, before)) missed++; });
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
    pendingSnapshots.set(filePath, complete);
    this.writer.writeSnapshotAsync(filePath, JSON.stringify(complete, null, 2), () => {
      if (pendingSnapshots.get(filePath) === complete) pendingSnapshots.delete(filePath);
    });
    return complete;
  }

  saveScreenshot(eventId: string, bytes: Buffer, extension = 'jpg'): string | undefined {
    const name = `${eventId}.${extension}`;
    if (!AuditLog.safeName(name)) return undefined;
    writeFileSync(join(this.directory, 'screens', name), bytes);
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
    // Even with the step ledger off, who changed settings, who connected and what stopped for a person stays on record.
    if (this.mode === 'off') return /^(?:settings|agent|challenge)\./.test(event.action);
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

  async read(since = '', filter?: (event: AuditEvent) => boolean): Promise<AuditEvent[]> {
    if (this.coversSince(since)) return this.readRecent(since, filter);
    // One tick: which files, the lines not on disk yet, and the active file itself, which a rotation may rename while this reads.
    const segments = this.segmentsSince(since), pending = pendingLines(this.directory), sig = this.signature(segments);
    const cached = filter ? undefined : this.cache.get(since);
    if (cached && cached.sig === sig) return cached.events;
    const active = segments.at(-1) === this.eventsPath ? openSync(this.eventsPath, 'r') : undefined;
    const window = new LedgerWindow(since, filter);
    for (const seg of active === undefined ? segments : segments.slice(0, -1)) {
      await forEachLineAsync(seg, line => window.add(line)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; });
    }
    if (active !== undefined) await forEachLineAsync(active, line => window.add(line));
    for (const line of pending) window.add(line);
    if (!filter) this.remember(since, sig, window.events);
    return window.events;
  }

  /** The same window out of memory, for a span the resident tail covers. */
  private readRecent(since: string, filter?: (event: AuditEvent) => boolean): AuditEvent[] {
    const window = new LedgerWindow(since, filter);
    for (const item of this.recent) if (!since || item.timestamp >= since) window.push(item.screenshot ? item : { ...item });
    return window.events;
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

  get(id: string): { event: AuditEvent; snapshot?: SnapshotResult } | undefined {
    const event = this.recent.find(item => item.id === id) ?? this.scan(id);
    if (!event) return undefined;
    if (!event.screenshot) {
      const link = this.recent.find(item => item.action === 'trace.screenshot' && (item.detail as { eventId?: string })?.eventId === id);
      const file = (link?.detail as { file?: string } | undefined)?.file ?? (this.screenshotPath(`${id}.jpg`) ? `${id}.jpg` : undefined);
      if (file) event.screenshot = file;
    }
    let snapshot: SnapshotResult | undefined;
    if (event.basisSnapshotId) {
      const path = resolve(this.directory, 'snapshots', `${event.basisSnapshotId}.json`);
      snapshot = pendingSnapshots.get(path) ?? (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as SnapshotResult : undefined);
    }
    return { event, snapshot };
  }

  /** An entry outside the resident tail: newest segment first, done at the one that holds it. */
  private scan(id: string): AuditEvent | undefined {
    const token = JSON.stringify(id);
    let event: AuditEvent | undefined, file: string | undefined;
    const look = (line: string) => {
      if (!line.includes(token)) return;
      try {
        const row = JSON.parse(line) as AuditEvent;
        if (row.id === id) event = row;
        const link = row.action === 'trace.screenshot' ? row.detail as { eventId?: string; file?: string } | undefined : undefined;
        if (link?.eventId === id && link.file) file = link.file;
      } catch { /* torn line */ }
    };
    for (const line of pendingLines(this.directory)) look(line);
    for (const seg of listLedgerSegments(this.directory).reverse()) {
      if (event) break;
      forEachLine(seg, look);
    }
    if (event && file) event.screenshot = file;
    return event;
  }

  prune(days: number, dryRun = false): PruneResult {
    if (!(days > 0)) throw new Error('days must be a positive number');
    const cutoff = new Date(Date.now() - days * 86400000).toISOString();
    const keptIds = new Set<string>(), removedIds = new Set<string>(), keptSnapshots = new Set<string>();
    /** The lines of one segment that stay, or undefined when all of them do. */
    const sift = (lines: Iterable<string>): string[] | undefined => {
      const kept: string[] = [];
      let dropped = false;
      for (const line of lines) {
        let event: AuditEvent;
        try { event = JSON.parse(line) as AuditEvent; } catch { kept.push(line); continue; }
        if (event.timestamp < cutoff) { removedIds.add(event.id); dropped = true; continue; }
        if (event.id && keptIds.has(event.id)) { dropped = true; continue; }
        keptIds.add(event.id);
        kept.push(line);
        if (event.basisSnapshotId) keptSnapshots.add(event.basisSnapshotId);
        const target = event.target as { snapshotId?: string } | undefined;
        if (target?.snapshotId) keptSnapshots.add(target.snapshotId);
      }
      return dropped ? kept : undefined;
    };
    for (const seg of listLedgerSegments(this.directory)) {
      const lines: string[] = [];
      forEachLine(seg, line => { lines.push(line); });
      // What is still on its way to the active file goes into its rewrite, so replacing the file cannot lose it.
      if (seg === this.eventsPath) lines.push(...pendingLines(this.directory));
      const kept = sift(lines);
      if (dryRun || !kept) continue;
      if (!kept.length && seg !== this.eventsPath) unlinkSync(seg);
      else atomicWriteFileSync(seg, kept.length ? kept.join('\n') + '\n' : '');
      if (seg === this.eventsPath) this.writer.settled();
    }
    const { snapshotsRemoved, screenshotsRemoved } = this.pruneMedia(cutoff, keptSnapshots, removedIds, dryRun);
    if (!dryRun && removedIds.size) {
      for (const entry of this.cache.values()) clearTimeout(entry.timer);
      this.cache.clear();
      const sequence = this.sequence;
      this.load();
      this.sequence = Math.max(this.sequence, sequence);
    }
    return { cutoff, kept: keptIds.size, removed: removedIds.size, snapshotsRemoved, screenshotsRemoved, dryRun };
  }

  private pruneMedia(cutoff: string, keptSnapshots: Set<string>, removedIds: Set<string>, dryRun: boolean) {
    let snapshotsRemoved = 0;
    let screenshotsRemoved = 0;
    const snapshotDir = join(this.directory, 'snapshots');
    for (const file of existsSync(snapshotDir) ? readdirSync(snapshotDir) : []) {
      if (file.startsWith('.')) continue;
      const id = file.replace(/\.json$/, '');
      const path = join(snapshotDir, file);
      if (!keptSnapshots.has(id) && statSync(path).mtime.toISOString() < cutoff) { snapshotsRemoved++; if (!dryRun) unlinkSync(path); }
    }
    const screenDir = join(this.directory, 'screens');
    for (const file of existsSync(screenDir) ? readdirSync(screenDir) : []) {
      if (file.startsWith('.')) continue;
      const path = join(screenDir, file);
      if (removedIds.has(file.replace(/\.(jpg|png)$/, '')) || statSync(path).mtime.toISOString() < cutoff) { screenshotsRemoved++; if (!dryRun) unlinkSync(path); }
    }
    return { snapshotsRemoved, screenshotsRemoved };
  }

  pruneScreenshots(days: number): number {
    if (!(days > 0)) return 0;
    const cutoff = Date.now() - days * 86400000;
    const screenDir = join(this.directory, 'screens');
    let removed = 0;
    for (const file of existsSync(screenDir) ? readdirSync(screenDir) : []) {
      if (file.startsWith('.')) continue;
      const path = join(screenDir, file);
      if (statSync(path).mtimeMs < cutoff) { unlinkSync(path); removed++; }
    }
    return removed;
  }

  /** Keep at most this many snapshot and screenshot files (0 = all), in the background. */
  async enforceMediaBudgets(maxSnapshots: number, maxScreenshots: number): Promise<void> {
    await this.writer.evictExcessFiles('snapshots', maxSnapshots);
    await this.writer.evictExcessFiles('screens', maxScreenshots);
  }
}

export function sessionKey(actor: Actor): string {
  return actor.session ? `s:${actor.session}` : `a:${actor.agent}${actor.window ? '/' + actor.window : ''}`;
}

function localDay(iso: string): string { return iso.slice(0, 10); }
