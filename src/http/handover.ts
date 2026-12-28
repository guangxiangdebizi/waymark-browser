import { randomUUID } from 'node:crypto';
import type { IdentityRegistry } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import type { HandoverOutcome } from '../browser/engine/handover/adopt.js';
import { beginLeaving, handOver, handoverOutcomes, handoverPlan, HANDOVER_SECONDS, MAX_HANDOVER_SECONDS, recall, type HandoverPlan, type RuntimeMemory } from '../browser/session/Handover.js';
import { runtimeStateOf } from '../browser/session/profileCookieJar.js';
import type { RuntimeState } from '../browser/session/RuntimeState.js';
import type { ChallengeBroker } from '../challenge/ChallengeBroker.js';
import { fromRoot } from '../config.js';
import { runtimeBuildInfo } from '../core/buildInfo.js';
import { HANDOVER_VERSION, INSTANCE_RECORD, INSTANCE_RECORD_TTL_MS, takeRecord, writeRecord } from '../core/state/handoverRecord.js';
import type { HelpRequest } from '../core/taskPorts.js';
import type { SavedSession } from '../mcp/sessions.js';
import type { HumanHelp } from '../tasks/HumanHelp.js';
import { returnsByName, type TaskMemory, type TaskStore } from '../tasks/TaskStore.js';
import type { AppConfig } from '../types.js';

/** What belongs to the instance and not to one browser. Written once, read once (#142). */
export interface InstanceRecord {
  version: number;
  id: string;
  app: string;
  createdAt: string;
  runtime: RuntimeMemory;
  tasks: TaskMemory;
  help: HelpRequest[];
  challenges: ReturnType<ChallengeBroker['remember']>;
  callers: ReturnType<IdentityRegistry['remember']>;
  sessions: SavedSession[];
  /** What the process that left could do for each browser. The next one adds what it found. */
  browsers: HandoverOutcome[];
}

/** What the Waymark before this one left, if it left a moment ago. */
export function takeInstanceRecord(config: Pick<AppConfig, 'browser'>, now = Date.now()): InstanceRecord | undefined {
  const record = takeRecord<InstanceRecord>(fromRoot(config.browser.userDataDir), INSTANCE_RECORD);
  const age = now - Date.parse(record?.createdAt ?? '');
  return record && age >= -1000 && age < INSTANCE_RECORD_TTL_MS ? record : undefined;
}

const stateOf = (runtime: BrowserRuntime): RuntimeState => {
  const state = runtimeStateOf<RuntimeState>(runtime);
  if (!state) throw new Error('This runtime has no browsers of its own');
  return state;
};

const resumedFrom = new WeakMap<object, InstanceRecord>();

/** Before the runtime launches: which tabs there were, so that the browsers it takes over find their ids. */
export function resumeRuntime(runtime: BrowserRuntime, record: InstanceRecord | undefined): void {
  if (!record) return;
  resumedFrom.set(runtime, record);
  recall(stateOf(runtime), record.runtime);
}

export interface HandoverParts { config: AppConfig; runtime: BrowserRuntime; tasks: TaskStore; help: HumanHelp; challenges: Pick<ChallengeBroker, 'remember'>; identities: IdentityRegistry; sessions: () => SavedSession[] }

/** Which browsers a restart could keep open, by profile. */
export const planHandover = (runtime: BrowserRuntime): HandoverPlan[] => { const state = runtimeStateOf<RuntimeState>(runtime); return state?.pages ? handoverPlan(state) : []; };

/** The last restart as this process found it: what the old one could not leave, and what came of the rest. */
export function lastHandover(runtime: BrowserRuntime): { from: string; at: string; browsers: HandoverOutcome[] } | undefined {
  const record = resumedFrom.get(runtime), found = record ? handoverOutcomes(stateOf(runtime)) : [];
  if (!record) return undefined;
  return {
    from: record.app, at: record.createdAt,
    browsers: record.browsers.map(left => left.result === 'restarted' ? left
      : found.find(({ profile, engine }) => profile === left.profile && engine === left.engine)
        ?? { profile: left.profile, engine: left.engine, result: 'restarted', reason: 'its browser was closed before this Waymark was ready' })
  };
}

/** Ends the calls that still run; each hears that Waymark restarted, and whether its step may have taken effect. */
export function cutOffCalls(runtime: BrowserRuntime): void {
  beginLeaving(stateOf(runtime));
  runtime.guards.interruptAll('Waymark restarts for an update', 'update');
}

/** Leaves the browsers open for the next process and writes down what it needs to go on. The caller ends this process. */
export async function leaveForNext(parts: HandoverParts, seconds = HANDOVER_SECONDS): Promise<HandoverOutcome[]> {
  const deadlineMs = Math.min(MAX_HANDOVER_SECONDS, Math.max(1, seconds)) * 1000;
  const sessions = parts.sessions(), known = new Set(sessions.map(({ key }) => key));
  const { profiles, memory } = await handOver(stateOf(parts.runtime), deadlineMs);
  const record: InstanceRecord = {
    version: HANDOVER_VERSION, id: randomUUID(), app: runtimeBuildInfo().version, createdAt: new Date().toISOString(), runtime: memory,
    tasks: parts.tasks.remember(session => known.has(session) || returnsByName(session)), help: parts.help.remember(), challenges: parts.challenges.remember(),
    callers: parts.identities.remember(), sessions, browsers: profiles
  };
  writeRecord(fromRoot(parts.config.browser.userDataDir), INSTANCE_RECORD, record);
  await parts.tasks.flush();
  return profiles;
}
