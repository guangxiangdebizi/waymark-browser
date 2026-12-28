import type { AuditLog } from '../../audit/AuditLog.js';
import { currentActor } from '../../audit/Actor.js';
import { controlChange } from '../../core/abortRegistry.js';
import type { HumanHelpPort, TabOwnership, TaskStorePort } from '../../core/taskPorts.js';
import { WaymarkError } from '../../errors.js';
import { touchTask } from './tabDirtyProbe.js';

/** One owner per tab. The console can supersede a live viewer without first releasing the tab. */
export class TabTakeovers {
  private readonly owners = new Map<number, true | symbol>();
  has(id: number, owner?: true | symbol) { return owner === undefined ? this.owners.has(id) : this.owners.get(id) === owner; }
  add(id: number, owner: true | symbol = true) { this.owners.set(id, owner); }
  /** Tabs a person holds until they give them back; one held through a live view goes with that view. */
  kept(): number[] { return [...this.owners].filter(([, owner]) => owner === true).map(([id]) => id); }
  delete(id: number, owner?: true | symbol) { return this.has(id, owner) && this.owners.delete(id); }
}

interface GuardedState {
  readonly humanHelp?: HumanHelpPort;
  readonly tasks?: TaskStorePort;
  readonly tabTakeovers: Pick<ReadonlySet<number>, 'has'>;
  readonly takeover: ReadonlySet<string>;
  readonly tabOwnership: ReadonlyMap<number, TabOwnership>;
  readonly parked: ReadonlyMap<number, { ownership?: TabOwnership }>;
  readonly audit: AuditLog;
  readonly config: { taskSettings?: { forbidCrossTask?: boolean } };
  assertNotPaused(): void;
}

/**
 * Whether the current caller may write to a tab. Asked when a call comes in and again right before each side effect:
 * first who holds the tab now, then whether a person held it at any time since the call began (#175).
 */
export function guardWrite(s: GuardedState, id: number, closingOwnHelp = false): void {
  const actor = currentActor();
  if (actor) actor.pageUsed = id;
  if (actor?.source === 'local-ui' || actor?.source === 'system') return;
  const awaiting = s.humanHelp?.awaitingAccount?.(id);
  if (awaiting && !closingOwnHelp) throw new WaymarkError('HUMAN_TAKEOVER', 'The host must re-check the signed-in account before continuing.', { page: id, helpId: awaiting.id });
  const help = s.humanHelp?.pending(id);
  if (help && !closingOwnHelp) throw new WaymarkError('HUMAN_TAKEOVER', help.reason, { page: id, helpId: help.id });
  if (s.tabTakeovers.has(id)) throw new WaymarkError('HUMAN_TAKEOVER', 'The operator is holding this tab.', { page: id });
  const changed = controlChange({ pageId: id, taskId: actor?.taskId });
  if (changed) {
    s.assertNotPaused();
    s.audit.record({ pageId: id, action: 'control.changed', status: 'warning', detail: { ...changed.data, sent: false } });
    throw changed;
  }
  if (!actor?.taskId) return;
  const task = s.tasks?.get(actor.taskId);
  if (task && (! (task.status === 'working' || task.status === 'waiting_human') || s.takeover.has(task.id))) {
    throw new WaymarkError(task.status === 'stopped' ? 'TASK_STOPPED' : 'HUMAN_TAKEOVER', 'Task writes are paused.', { page: id });
  }
  // A tab that waits for its next use keeps its owner with it.
  const ownerId = (s.tabOwnership.get(id) ?? s.parked.get(id)?.ownership)?.taskId;
  if (ownerId === actor.taskId) return;
  const owner = ownerId ? s.tasks?.get(ownerId) : undefined;
  const warning = owner ? `This is a tab belonging to ${owner.name}.` : 'This is a user tab.';
  if (!actor.warnings?.includes(warning)) {
    actor.warnings?.push(warning);
    s.audit.record({ pageId: id, action: 'tabs.cross_task', status: 'warning', detail: { ownerTaskId: ownerId, refused: s.config.taskSettings?.forbidCrossTask ?? false } });
  }
  if (s.config.taskSettings?.forbidCrossTask) throw new WaymarkError('TAB_OWNED_BY_OTHER_TASK', warning, { page: id, taskId: ownerId });
  if (ownerId) touchTask(s.tasks, ownerId);
}
