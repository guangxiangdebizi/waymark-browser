import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite } from './mihomo.js';

interface Traffic { day: string; underlay: string; rule: string; upload: number; download: number }
const localDay = (now = new Date()) => [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');

export function dayClock(timezone?: string) {
  if (!timezone) return localDay;
  const format = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return () => format.format(Date.now());
}

/** Count payload bytes at the forwarding boundary, not approximate snapshots of open connections. */
export class RoadUsage {
  private rows: Traffic[] = [];
  private retainedDay?: string;
  private retainedDays?: number;
  retention = 30;
  private timer?: NodeJS.Timeout;
  private unreadable = false;
  private dirty = false;
  private writes = Promise.resolve();
  private readonly file: string;
  readonly ready: Promise<void>;
  error = false;

  constructor(root: string, private readonly day = localDay, private readonly save: (file: string, data: string) => Promise<void> = atomicWrite) {
    this.file = join(root, 'road-usage.json');
    this.ready = readFile(this.file, 'utf8').then(raw => {
      const rows = JSON.parse(raw);
      if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(row.upload) || !Number.isSafeInteger(row.download) ||
        row.upload < 0 || row.download < 0 || typeof row.day !== 'string' || typeof row.underlay !== 'string' || typeof row.rule !== 'string')) throw new Error();
      this.rows = rows;
    }).catch((error: NodeJS.ErrnoException) => { this.error = this.unreadable = error.code !== 'ENOENT'; });
  }

  today() {
    const day = this.day();
    return this.rows.filter(row => row.day === day);
  }

  history(days: number) {
    return this.since(this.day(), days);
  }

  private since(day: string, days: number) {
    const first = new Date(day + 'T12:00:00');
    first.setDate(first.getDate() - days + 1);
    const after = !Number.isFinite(first.getTime()) ? '' : localDay(first);
    return this.rows.filter(row => row.day >= after);
  }

  date() { return this.day(); }

  spent(road: string, rule?: string, day = this.day()) {
    return this.rows.reduce((total, row) => total + (row.day === day && row.underlay === road && (rule === undefined || rule === row.rule) ? row.upload + row.download : 0), 0);
  }

  meter(underlay: string, rule = '', limit?: number, exceeded?: () => void) {
    return (direction: 'upload' | 'download', amount: number) => {
      // A chunk belongs to one day, even if the clock turns between checking and recording it.
      const day = this.day();
      if (day !== this.retainedDay || this.retention !== this.retainedDays) {
        this.rows = this.since(day, this.retention);
        this.retainedDay = day;
        this.retainedDays = this.retention;
      }
      const spent = limit === undefined ? 0 : this.spent(underlay, rule, day);
      if (limit !== undefined && spent >= limit) { exceeded?.(); return false; }
      let row = this.rows.find(item => item.day === day && item.underlay === underlay && item.rule === rule);
      if (!row) this.rows.push(row = { day, underlay, rule, upload: 0, download: 0 });
      row[direction] += amount;
      // Preserve unreadable history. A failed write, unlike a failed read, can retry from memory.
      if (!this.unreadable) {
        this.dirty = true;
        this.timer ??= setTimeout(() => { void this.flush(); }, 1000).unref();
      }
      // A chunk arriving from the network is already traffic. Do not forward it over the limit.
      if (limit !== undefined && spent + amount > limit) { exceeded?.(); return false; }
      return true;
    };
  }

  async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.dirty) this.writes = this.writes.then(async () => {
      if (!this.dirty) return;
      this.dirty = false;
      try {
        await this.save(this.file, JSON.stringify(this.rows));
        this.error = false;
      } catch { this.dirty = this.error = true; }
    });
    await this.writes;
  }
}
