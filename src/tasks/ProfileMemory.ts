import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { currentActor } from '../audit/Actor.js';
import { redactUrl, type AuditLog } from '../audit/AuditLog.js';
import { atomicWriteFileSync } from '../core/atomicWrite.js';
import { assertProfileAccess } from '../core/auth/access.js';
import { secretIn } from '../ecosystem/secretText.js';
import { refusal, usage, WaymarkError } from '../errors.js';
import { checkProfile, profileDataDir } from '../profiles.js';
import type { AppConfig } from '../types.js';

export const MEMORY_FILE = 'waymark-memory.json';
const FACTS = 25;
/** The two texts that are written as a whole: who replaces one has to have seen it. */
const TEXTS = ['notes', 'sopPlaybook'] as const;
type TextField = typeof TEXTS[number];

/** One thing that is remembered. `revision` is that of the file when it was written, so facts do not get in each other's way. */
const entry = z.object({ text: z.string(), revision: z.number().int(), at: z.string(), by: z.string().optional() });
const stored = z.object({ revision: z.number().int().nonnegative(), notes: entry.optional(), sopPlaybook: entry.optional(), lastUrl: entry.optional(), facts: z.record(z.string(), entry).default({}) });
type Entry = z.infer<typeof entry>;
type Stored = z.infer<typeof stored>;

const name = z.string().trim().min(1).max(60);
/** What `remember` takes. null forgets one thing. */
export const memoryChange = z.strictObject({
  notes: z.string().max(4_000).nullable().optional(),
  sopPlaybook: z.string().max(8_000).nullable().optional(),
  lastUrl: z.string().max(2_048).nullable().optional(),
  facts: z.record(name, z.string().trim().min(1).max(500).nullable()).optional(),
  expectedRevision: z.number().int().nonnegative().optional()
});
export type MemoryChange = z.infer<typeof memoryChange>;

export interface Memory {
  profile: string; revision: number; notes?: string; sopPlaybook?: string; lastUrl?: string; facts: Record<string, string>;
  /** When each was written, and by which agent. */
  written?: Record<string, { at: string; by?: string }>;
}

const EXAMPLE = { action: 'remember', profile: 'work', memory: { facts: { workspace: 'Opens in "Acme EU"' }, sopPlaybook: '1. Open Reports...', expectedRevision: 0 } };

/**
 * What agents and people noted about a profile, for the next time (#110): beside its cookies, so it goes where the
 * profile goes and no other profile sees it. Nothing of it reaches an agent that did not ask.
 *
 * One Waymark holds a profile's folder, and a change is read, checked and written in one go, so two changes never cross.
 * The file is read each time: what a person edited in it counts at once.
 */
export class ProfileMemory {
  constructor(private readonly config: AppConfig, private readonly audit: Pick<AuditLog, 'record'>) {}

  private place(given: string | undefined): { profile: string; file: string } {
    const profile = checkProfile(this.config, given);
    assertProfileAccess(profile);
    return { profile, file: join(profileDataDir(this.config, profile), MEMORY_FILE) };
  }

  private load(file: string): Stored {
    let text: string;
    try { text = readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { revision: 0, facts: {} }; throw error; }
    try { return stored.parse(JSON.parse(text)); }
    // Writing over it would lose what somebody mistyped.
    catch { throw new WaymarkError('UNSUPPORTED', `${file} cannot be read as a profile's memory, so it was left alone. Correct the JSON, or remove the file.`); }
  }

  read(given?: string): Memory {
    const { profile, file } = this.place(given);
    return this.shown(profile, this.load(file));
  }

  /** How much there is, without what it says; undefined where nothing is remembered. */
  summary(profile: string): { facts: number; notes?: true; sopPlaybook?: true } | undefined {
    try {
      const data = this.load(this.place(profile).file), facts = Object.keys(data.facts).length;
      return facts || data.notes || data.sopPlaybook ? { facts, ...(data.notes ? { notes: true } : {}), ...(data.sopPlaybook ? { sopPlaybook: true } : {}) } : undefined;
    } catch { return undefined; }
  }

  remember(given: string | undefined, raw: unknown): Memory {
    const { profile, file } = this.place(given), change = parse(raw);
    const data = this.load(file);
    for (const field of TEXTS) if (change[field] !== undefined) this.assertSeen(profile, data, field, data[field], change);
    // Facts are short and stand alone: the later one counts, unless the writer says what it had seen.
    if (change.expectedRevision !== undefined) for (const fact of Object.keys(change.facts ?? {})) this.assertSeen(profile, data, `facts.${fact}`, Object.hasOwn(data.facts, fact) ? data.facts[fact] : undefined, change);
    refuseSecrets(change);

    const revision = data.revision + 1, actor = currentActor();
    const put = (text: string): Entry => ({ text, revision, at: new Date().toISOString(), ...(actor ? { by: actor.agent } : {}) });
    const next: Stored = { ...data, revision, facts: { ...data.facts } };
    for (const field of TEXTS) if (change[field] !== undefined) next[field] = change[field] ? put(change[field]) : undefined;
    if (change.lastUrl !== undefined) next.lastUrl = change.lastUrl ? put(address(change.lastUrl)) : undefined;
    for (const [fact, text] of Object.entries(change.facts ?? {})) { if (text === null) delete next.facts[fact]; else next.facts[fact] = put(text); }
    const count = Object.keys(next.facts).length;
    if (count > FACTS) {
      const oldest = Object.entries(data.facts).sort(([, a], [, b]) => a.revision - b.revision).slice(0, count - FACTS + 2).map(([fact]) => fact);
      throw usage(`A profile keeps ${FACTS} facts, and this would make ${count}. Nothing was saved. Set some to null in the same call; the oldest are ${oldest.join(', ')}.`);
    }
    atomicWriteFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
    this.audit.record({ profile, action: 'profile.remember', status: 'info', detail: { fields: [...TEXTS, 'lastUrl'].filter(field => change[field as TextField] !== undefined), facts: Object.keys(change.facts ?? {}).length, revision } });
    return this.shown(profile, next);
  }

  /** Forgets everything about a profile; one thing is forgotten by setting it to null. The revision goes on, so an old one is never good again. */
  forget(given?: string): { profile: string; forgotten: boolean; revision: number } {
    const { profile, file } = this.place(given);
    let revision = 0, forgotten = true;
    try {
      const data = this.load(file);
      forgotten = Boolean(data.notes || data.sopPlaybook || data.lastUrl || Object.keys(data.facts).length);
      revision = data.revision;
      if (forgotten) atomicWriteFileSync(file, `${JSON.stringify({ revision: ++revision, facts: {} } satisfies Stored, null, 2)}\n`);
    } catch (error) { if (!(error instanceof WaymarkError)) throw error; rmSync(file, { force: true }); }
    if (forgotten) this.audit.record({ profile, action: 'profile.forget', status: 'info', detail: { revision } });
    return { profile, forgotten, revision };
  }

  private assertSeen(profile: string, data: Stored, field: string, now: Entry | undefined, { expectedRevision, ...change }: MemoryChange): void {
    if (!now || (expectedRevision !== undefined && expectedRevision >= now.revision && expectedRevision <= data.revision)) return;
    if (now.text === change[field as TextField]) return;
    throw new WaymarkError('CONFLICT', `${field} of profile ${profile} ${expectedRevision === undefined ? 'has a text already' : 'was changed since you read it'}. Nothing was saved.`, {
      field, current: now.text, revision: data.revision, changedAt: now.at, ...(now.by ? { changedBy: now.by } : {}),
      hint: `Put your change into the current text and send it with expectedRevision ${data.revision}.`
    });
  }

  private shown(profile: string, { revision, notes, sopPlaybook, lastUrl, facts }: Stored): Memory {
    const written = Object.entries({ notes, sopPlaybook, lastUrl, ...Object.fromEntries(Object.entries(facts).map(([fact, value]) => [`facts.${fact}`, value])) })
      .flatMap(([field, value]) => value ? [[field, { at: value.at, ...(value.by ? { by: value.by } : {}) }] as const] : []);
    return {
      profile, revision, ...(notes ? { notes: notes.text } : {}), ...(sopPlaybook ? { sopPlaybook: sopPlaybook.text } : {}), ...(lastUrl ? { lastUrl: lastUrl.text } : {}),
      facts: Object.fromEntries(Object.entries(facts).map(([fact, value]) => [fact, value.text])), ...(written.length ? { written: Object.fromEntries(written) } : {})
    };
  }
}

function parse(raw: unknown): MemoryChange {
  const result = memoryChange.safeParse(raw ?? {});
  if (!result.success) {
    const { path, message } = result.error.issues[0];
    throw usage(`memory${path.length ? `.${path.join('.')}` : ''}: ${message}. Nothing was saved.`, EXAMPLE);
  }
  if (!Object.keys(result.data).some(key => key !== 'expectedRevision')) throw usage('remember needs memory with notes, sopPlaybook, lastUrl or facts.', EXAMPLE);
  return result.data;
}

/** Without what signs somebody in: keys and codes in the query are masked, as in the ledger, and a query that still seems to hold one is left out. */
function address(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw usage('memory.lastUrl is not an address. Nothing was saved.', EXAMPLE); }
  if (!/^https?:$/.test(parsed.protocol)) throw usage('memory.lastUrl has to begin with http or https. Nothing was saved.', EXAMPLE);
  parsed.username = parsed.password = '';
  const masked = redactUrl(parsed.href);
  return secretIn(masked.replaceAll('***', '')) ? parsed.origin + parsed.pathname : masked;
}

/** The memory is a plain file that every agent of the profile may read, so nothing that signs somebody in goes in. */
function refuseSecrets({ notes, sopPlaybook, facts = {} }: MemoryChange): void {
  // The fact's name belongs to what it says: {"password": "hunter2"}.
  const texts = Object.entries({ notes, sopPlaybook }).concat(Object.entries(facts).map(([fact, text]) => [`facts.${fact}`, text === null ? text : `${fact}: ${text}`]));
  for (const [field, text] of texts) {
    const kind = text ? secretIn(text) : undefined;
    if (!kind) continue;
    throw refusal('memory-secret', `memory.${field} seems to hold ${kind}, and a memory is kept in plain text. Nothing was saved. Leave it out: sign-ins stay in the profile, and a person enters codes (request_human_help).${kind === 'a six-digit code' ? ' If it is no code, write what it is into it, such as SH600519 or 100,000.' : ''}`);
  }
}
