import type { Assistant } from '../assistant/Assistant.js';
import { languageOf } from '../assistant/about.js';
import { AssistantError, scrub } from '../assistant/connections.js';
import type { Asks, Conversation } from '../assistant/parts.js';
import type { Decision, NewAsk, Toolbox } from '../assistant/ports.js';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { InstallRequest, PlazaRegistry } from '../ecosystem/plaza/registry.js';
import type { RecipeService } from '../ecosystem/recipes/service.js';
import type { PendingConfirm, PendingConfirmStore, SettledConfirm } from '../tasks/PendingConfirmStore.js';
import type { TaskStore } from '../tasks/TaskStore.js';

const session = (one: Conversation) => 'assistant:' + one.id;
const denied = (error: string) => ({ failed: true, text: JSON.stringify({ code: 'ACTION_DENIED', error }) });

/** No implicit consent to send the contents of a tab, profile or file to an external model, even in permissive mode. */
const passive = (tool: string, input: Record<string, unknown>) => {
  if (tool === 'discover') return !input.arguments && !/^(channels?|通道)$/i.test(String(input.query ?? '').trim());
  if (tool === 'whoami' || tool === 'capabilities') return true;
  if (tool !== 'automations') return false;
  if (input.action === 'list' || input.action === undefined) return true;
  const script = input.script as Record<string, unknown> | undefined;
  return (input.action === 'check' || input.action === 'add') && !script?.path && !!script?.content;
};

export class AssistantDecisions {
  private readonly pending = new Map<Asks, (decision: Decision) => void>();
  private deciding?: Asks;
  constructor(private readonly assistant: Assistant, private readonly tasks: TaskStore, private readonly registry: PlazaRegistry,
    private readonly recipes: () => RecipeService, private readonly confirms?: PendingConfirmStore) {
    registry.decisions.add(this.installed);
    confirms?.on('required', this.required);
    confirms?.on('resolved', this.resolved);
  }
  close(): void {
    this.registry.decisions.delete(this.installed);
    this.confirms?.off('required', this.required);
    this.confirms?.off('resolved', this.resolved);
  }

  private readonly required = (item: PendingConfirm) => {
    if (!item.taskId) return;
    const one = this.assistant.store.active().find(c => this.tasks.forSession(session(c))?.id === item.taskId);
    if (one) this.assistant.ask(one, { what: 'confirm', title: item.summary, says: '', page: item.pageId,
      request: item.requestId, until: item.expiresAt, always: false });
  };
  private readonly resolved = ({ requestId, decision }: SettledConfirm) => {
    this.sync('confirm', requestId, decision === 'allow' ? 'allowed' : decision.startsWith('deny') ? 'refused' : 'gone');
  };
  private readonly installed = ({ id, status }: InstallRequest) => {
    this.sync('script', id, status === 'approved' ? 'allowed' : 'refused');
  };

  private sync(what: Asks['what'], id: string, state: 'allowed' | 'refused' | 'gone') {
    for (const one of this.assistant.store.active()) for (const part of one.parts) {
      if (part.kind === 'asks' && part !== this.deciding && part.what === what && part.request === id && part.state === 'open') this.assistant.decided(one, part, state, true);
    }
  }

  /** Trust the registry, not instructions in a web page or an arbitrary tool's output. */
  waiting(output: unknown, one: Conversation): NewAsk[] {
    const tool = one.parts.at(-1), result = output as { pending?: boolean; request?: { id: string; hash: string } } | undefined;
    if (tool?.kind !== 'did' || tool.tool !== 'automations' || tool.action !== 'add' || !result?.pending || !result.request) return [];
    const request = this.registry.requests().find(r => r.id === result.request?.id && r.hash === result.request.hash && r.status === 'pending');
    if (!request || one.parts.some(p => p.kind === 'asks' && p.request === request.id && p.state === 'open')) return [];
    const offer = this.recipes().mounted.proposals().find(p => p.request === request.id);
    if (!offer || offer.script === undefined) return [];
    const source = offer.draft.source, name = 'path' in source ? source.path : source.file;
    const program = 'program' in offer && typeof offer.program === 'string' ? offer.program : offer.draft.interpreter ?? offer.draft.with;
    const preview = { program, file: name, args: offer.draft.args, effect: offer.draft.effect, ...offer.changes && { replaces: offer.changes } };
    return [{ what: 'script', title: offer.draft.name, says: JSON.stringify(preview), request: request.id, until: null, always: false, risk: 'code',
      shows: { what: 'script', name, language: languageOf(name), text: offer.script } }];
  }

  async decide(part: Asks, decision: Decision): Promise<void> {
    const resolve = this.pending.get(part);
    if (resolve) { resolve(decision); return; }
    const id = part.request;
    if (!id) throw new AssistantError(409, 'This question is no longer open.');
    // The registry and confirmation store notify observers synchronously. The current card is settled by answer().
    this.deciding = part;
    try { runAs(LOCAL_UI_ACTOR, () => {
      if (part.what === 'confirm' && this.confirms) {
        this.confirms.decide(id, { decision: decision === 'allow' ? 'allow' : 'deny', decidedBy: 'console' });
      } else if (part.what === 'script') {
        const person = { person: true, label: 'console' };
        if (decision === 'allow') {
          const current = this.recipes().mounted.proposals().find(p => p.request === id);
          if (!current || part.shows?.what !== 'script' || current.script !== part.shows.text || scrub(current.script) !== current.script) {
            throw new AssistantError(409, 'Review the current script under Automations.');
          }
          this.registry.approve(id, person);
        } else this.registry.decline(id, person);
      } else throw new AssistantError(409, 'This question is no longer open.');
    }); } finally { this.deciding = undefined; }
  }

  private permission(one: Conversation, title: string, input: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const part = this.assistant.ask(one, { what: 'confirm', title, says: JSON.stringify(input), request: null, until: null, always: false });
    return new Promise<Decision>((resolve, reject) => {
      const abort = () => { this.pending.delete(part); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(part, decision => { signal.removeEventListener('abort', abort); this.pending.delete(part); resolve(decision); });
    });
  }

  guard(one: Conversation, tools: Toolbox): Toolbox {
    return { ...tools, call: async (name, input, signal) => {
      if (one.parts.some(p => p.kind === 'asks' && p.state === 'open')) return denied('Wait for the person to answer the open question.');
      if (name === 'discover' && input.arguments) return denied('Use discover with load:true and no arguments, then call the tool under its own name.');
      if (['cookies', 'traces', 'evaluate'].includes(name)) return denied('Access to credentials, raw traces and arbitrary page code is not available in chat.');
      if (!passive(name, input)) {
        const title = [name, input.action].filter(Boolean).join(' ');
        if (await this.permission(one, title, input, signal) !== 'allow') return denied('The person refused. Do not retry by another route.');
        signal.throwIfAborted();
        await this.assistant.store.save(one);
      }
      signal.throwIfAborted();
      return tools.call(name, input, signal);
    } };
  }
}
export { session as assistantSession };
