import { currentActor, SYSTEM_ACTOR } from '../../audit/Actor.js';
import { sessionKey, type AuditEvent, type AuditLog } from '../../audit/AuditLog.js';
import { recordVisible } from '../../core/auth/access.js';
import { usage, WaymarkError } from '../../errors.js';
import { USUAL_RUNS } from './align.js';
import { relevant, sameEnding, splitRepeats, UNAIMED, works, type TracedRun, type TracedStep } from './trace.js';

/**
 * Whose work a script is made of (#290). Several agents use one Waymark, so "the last work" is that of the session that
 * asks, or of its job, and never the last one of anybody: a script holds addresses, names and the account of whoever did
 * the work, and its first run is for real.
 */

/** Sessions are looked for this far back when the caller names none. */
const LOOK_BACK_MS = 30 * 86_400_000;
/** So many sessions are named to a caller that has no work of its own; the audit tool has them all. */
const NAMED = 8;

/** A run and who did it. */
export interface SourceRun extends TracedRun { agent: string; own: boolean }
interface Session { name: string; agent: string; own: boolean; taskId?: string; events: AuditEvent[] }

/** Reading and looking are no work that could be repeated. */
const acts = (event: AuditEvent): boolean => !['snapshot', 'read', 'wait'].includes(event.action);
/** Who an entry is from. A name given with name_session is a label, which two agents can share, so it does not count here. */
const ownerOf = (event: AuditEvent): string => event.actor ? sessionKey(event.actor) : `:${event.session}`;

function sessionsIn(events: AuditEvent[], caller: string): Session[] {
  const found = new Map<string, Session>();
  for (const event of events) {
    const owner = ownerOf(event), known = found.get(owner);
    if (known) { known.events.push(event); known.taskId = event.actor?.taskId ?? known.taskId; }
    else found.set(owner, { name: event.actor?.session ?? event.session, agent: event.actor?.agent ?? SYSTEM_ACTOR.agent, own: owner === caller, taskId: event.actor?.taskId, events: [event] });
  }
  return [...found.values()];
}

/** The caller did nothing that could be repeated. Taking the work of somebody else would be a guess, so it is asked to name it. */
function noOwnWork(others: Session[], apart: boolean): WaymarkError {
  const last = (session: Session) => session.events.at(-1)!.timestamp;
  // What Waymark did by itself, such as opening its first tab, is nobody's work.
  const worked = others.filter(session => session.agent !== SYSTEM_ACTOR.agent && session.events.some(acts)).sort((a, b) => last(b).localeCompare(last(a)));
  const sessions = worked.slice(0, NAMED).map(session => ({ session: session.name, agent: session.agent, steps: session.events.filter(acts).length, last: last(session) }));
  const rest = worked.length - sessions.length;
  const choice = !sessions.length ? apart ? ' Tasks are kept apart here, so the work of another one cannot be used. Do the task first.' : ' Do the task first, or save the steps by hand.'
    : ` Name the session that did it: ${sessions.map(item => `${item.session} (${item.agent}, ${item.steps} ${item.steps === 1 ? 'step' : 'steps'}, last ${item.last})`).join('; ')}${rest ? `; and ${rest} more, see the audit tool` : ''}.`;
  return new WaymarkError('USAGE', `This session has no work in the ledger that a script could be made of.${choice} Calls that belong together but come over several connections count as one session when they carry the same job (?job= in the MCP address, --job on the command line) or, on the command line, the same --session.`,
    { reason: 'NO_OWN_WORK', sessions, example: { action: 'synthesize', session: sessions[0]?.session ?? 'the session that did the work' } });
}

const runsOf = ({ name, agent, own, events }: Session, audit: AuditLog): SourceRun[] => splitRepeats(name, events, audit).map(run => ({ ...run, agent, own }));

/**
 * The runs a script is made from. `named`: the sessions the caller names, by the name whoami shows or the one given with
 * name_session. Left out: the caller's last work, and the sessions that ended the same kind of work the same way in the
 * same profile. `apart`: tasks see nothing of each other (taskSettings.forbidCrossTask).
 */
export async function sourceRuns(audit: AuditLog, named: string[] | undefined, apart: boolean): Promise<SourceRun[]> {
  const actor = currentActor(), caller = actor ? sessionKey(actor) : `:${audit.getSession()}`;
  const goesBy = (event: AuditEvent, names: string[]) => names.includes(event.session) || event.actor?.session !== undefined && names.includes(event.actor.session);
  const since = named ? '' : new Date(Date.now() - LOOK_BACK_MS).toISOString();
  const all = sessionsIn(await audit.read(since, event => relevant(event) && recordVisible(event) && (!named || goesBy(event, named))), caller);
  const open = apart ? all.filter(session => session.own || session.taskId !== undefined && session.taskId === actor?.taskId) : all;
  if (named) {
    const absent = named.filter(name => !all.some(session => session.events.some(event => goesBy(event, [name]))));
    if (absent.length) throw usage(`The ledger has no successful steps of session ${absent.join(', ')}. whoami names your own session; the audit tool lists others.`);
    if (open.length < all.length) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', `Tasks are kept apart here, and session ${all.filter(session => !open.includes(session)).map(session => session.name).join(', ')} is of another one. A script can be made of your own work only.`);
    return [...new Set(named.flatMap(name => all.filter(session => session.events.some(event => goesBy(event, [name])))))].flatMap(session => runsOf(session, audit));
  }
  const mine = open.find(session => session.own && session.events.some(acts)), others = open.filter(session => session !== mine);
  if (!mine) throw noOwnWork(others, apart);
  const own = runsOf(mine, audit), model = own.at(-1)!;
  const ending = (model.steps.findLast(works) ?? model.steps.at(-1))?.kind;
  const alike = others.filter(({ events }) => events.some(event => event.action === ending || ending === 'fill' && ['type', 'paste'].includes(event.action))).slice(-4 * USUAL_RUNS);
  return [...alike.flatMap(session => runsOf(session, audit).filter(run => run.profile === model.profile && sameEnding(run, model))), ...own];
}

/**
 * Runs of which the ledger does not know every target teach a script that leaves out what it has to do, and then sends the
 * form without it. They are not used, and `left` says so; when there are no others, there is no script.
 */
export function knownRuns(runs: SourceRun[]): { runs: SourceRun[]; left: string[] } {
  const lost = (run: SourceRun): TracedStep[] => run.steps.filter(step => step.unusable === UNAIMED), whole = runs.filter(run => !lost(run).length);
  const left = runs.filter(run => !whole.includes(run)).map(run => `${run.session}: a whole run (${UNAIMED}: ${[...new Set(lost(run).map(step => step.kind))].join(', ')})`);
  if (left.length && !whole.length) throw usage(`No script can be made of ${left.length === 1 ? 'this run' : `these ${left.length} runs`}: ${left.join('; ')}. An older Waymark did not write down targets named by role and name. Do the task once more, or save the steps by hand. Nothing was saved.`);
  return { runs: whole, left };
}

/** Whose work the caller did not do itself, for the reply. */
export function othersIn(runs: readonly SourceRun[]): Array<{ session: string; agent: string; runs: number }> {
  const found = new Map<string, { session: string; agent: string; runs: number }>();
  for (const { session, agent, own } of runs) {
    if (own) continue;
    const known = found.get(session);
    if (known) known.runs++; else found.set(session, { session, agent, runs: 1 });
  }
  return [...found.values()];
}
