import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteFileSync } from '../../core/atomicWrite.js';
import { hostMatches } from '../../profiles.js';

/**
 * What to keep of the answers a page loads (#140): a rule per profile, by host and kind. Rules are written down, so that
 * a plan that runs once a day needs the rule once, and every engine process sees it.
 */
export interface KeepRule {
  id: string;
  profile: string;
  /** Host patterns, such as `*.example.com`. */
  hosts: string[];
  /** Parts of the content type: json, html, text, javascript. */
  types: string[];
  /** The largest answer, and all of one visit together, in bytes. */
  maxBytes: number;
  maxVisitBytes: number;
  /** Milliseconds since 1970. */
  until: number;
  /** Only this tab, by its DevTools target. */
  target?: string;
  by?: string;
}

/** A profile whose documents note what their scripts read from the browser (#196, layer 2). */
export interface ReadsRule { profile: string; until: number }
interface Rules { rules: KeepRule[]; reads: ReadsRule[] }

const RECHECK_MS = 1000;

export class KeepRules {
  private current: Rules = { rules: [], reads: [] };
  private checked = 0;
  private changed = -1;

  constructor(private readonly file: string) {}

  /** The file is looked at once a second, for another process may have changed it. */
  private load(fresh = false, now = Date.now()): Rules {
    if (fresh || now - this.checked >= RECHECK_MS) {
      this.checked = now;
      let changed = 0;
      try { changed = statSync(this.file).mtimeMs; } catch { /* none yet */ }
      if (changed !== this.changed) {
        this.changed = changed;
        let data: Partial<Rules> = {};
        if (changed) try { data = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<Rules>; } catch { /* unreadable: nothing is kept */ }
        this.current = { rules: data.rules ?? [], reads: data.reads ?? [] };
      }
    }
    const inForce = <T extends { until: number }>(list: T[]) => list.filter(({ until }) => until > now);
    return { rules: inForce(this.current.rules), reads: inForce(this.current.reads) };
  }

  all(): KeepRule[] { return this.load().rules; }
  add(rule: KeepRule): void { const now = this.load(true); this.save({ ...now, rules: [...now.rules, rule] }); }
  remove(match: (rule: KeepRule) => boolean): KeepRule[] {
    const now = this.load(true), gone = now.rules.filter(match);
    if (gone.length) this.save({ ...now, rules: now.rules.filter(rule => !gone.includes(rule)) });
    return gone;
  }

  readsOf(profile: string): boolean { return this.load().reads.some(rule => rule.profile === profile); }
  setReads(profile: string, until: number): void {
    const now = this.load(true);
    this.save({ ...now, reads: [...now.reads.filter(rule => rule.profile !== profile), { profile, until }] });
  }

  private save(rules: Rules): void {
    mkdirSync(dirname(this.file), { recursive: true });
    atomicWriteFileSync(this.file, JSON.stringify({ version: 1, ...rules }, null, 2));
    this.changed = -1;
    this.checked = 0;
  }

  /** The rule an answer falls under. */
  match(answer: { profile: string; target?: string; url: string; mime?: string }): KeepRule | undefined {
    const rules = this.all();
    if (!rules.length) return undefined;
    let host: string;
    try { host = new URL(answer.url).hostname; } catch { return undefined; }
    const mime = (answer.mime ?? '').toLowerCase();
    return rules.find(rule => rule.profile === answer.profile && (!rule.target || rule.target === answer.target) &&
      rule.types.some(type => mime.includes(type)) && rule.hosts.some(pattern => hostMatches(pattern, host)));
  }
}
