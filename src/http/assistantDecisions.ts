import type { Assistant } from '../assistant/Assistant.js';
import { aboutOf, languageOf } from '../assistant/about.js';
import { AssistantError, scrub } from '../assistant/connections.js';
import type { Asks, Conversation } from '../assistant/parts.js';
import type { Decision, NewAsk, Toolbox } from '../assistant/ports.js';
import { LOCAL_UI_ACTOR, runAs } from '../audit/Actor.js';
import type { InstallRequest, PlazaRegistry } from '../ecosystem/plaza/registry.js';
import type { RecipeService } from '../ecosystem/recipes/service.js';
import { WaymarkError } from '../errors.js';
import type { PendingConfirm, PendingConfirmStore, SettledConfirm } from '../tasks/PendingConfirmStore.js';
import { openHelp, type HelpRequest, type HumanHelp } from '../tasks/HumanHelp.js';
import type { TaskStore } from '../tasks/TaskStore.js';
import type { Aimed } from './assistantTargets.js';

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
    private readonly recipes: () => RecipeService, private readonly confirms?: PendingConfirmStore, private readonly help?: HumanHelp) {
    registry.decisions.add(this.installed);
    confirms?.on('required', this.required);
    confirms?.on('resolved', this.resolved);
    help?.on('change', this.helped);
    assistant.store.on('change', this.stopped);
  }
  close(): void {
    this.registry.decisions.delete(this.installed);
    this.confirms?.off('required', this.required);
    this.confirms?.off('resolved', this.resolved);
    this.help?.off('change', this.helped);
    this.assistant.store.off('change', this.stopped);
  }
  private readonly ofTask = (taskId: string) => this.assistant.store.active().find(c => this.tasks.forSession(session(c))?.id === taskId);

  private readonly required = (item: PendingConfirm) => {
    if (!item.taskId) return;
    const one = this.ofTask(item.taskId);
    if (one) this.assistant.ask(one, { what: 'confirm', title: item.summary, says: '', page: item.pageId,
      request: item.requestId, until: item.expiresAt, always: false });
  };
  private readonly resolved = ({ requestId, decision }: SettledConfirm) => {
    this.sync('confirm', requestId, decision === 'allow' ? 'allowed' : decision.startsWith('deny') ? 'refused' : 'gone');
  };
  private readonly installed = ({ id, status }: InstallRequest, replaced?: true) => {
    this.sync('script', id, status === 'approved' ? 'allowed' : replaced ? 'gone' : 'refused');
  };

  /** Signing in, a captcha: what a person does on the page itself, here or wherever else it is shown. */
  private readonly helped = (item: HelpRequest) => {
    if (!openHelp(item)) { this.sync('help', item.id, item.status === 'resolved' ? 'allowed' : 'refused'); return; }
    const one = this.ofTask(item.taskId);
    if (one && !one.parts.some(part => part.kind === 'asks' && part.request === item.id)) this.assistant.ask(one, { what: 'help', title: item.reason, says: '', page: item.page, request: item.id, until: null, always: false });
  };

  /** Who stops a conversation has nothing to do on the page any more, and gets it back. */
  private readonly stopped = (one: Conversation) => {
    if (one.state !== 'stopped' || !this.help) return;
    const task = this.tasks.forSession(session(one))?.id;
    for (const item of this.help.list()) if (openHelp(item) && item.taskId === task) this.help.finish(item.id, 'cancelled', 'The conversation was stopped');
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

  /** `text`: what would be sent, as the person has changed it in the question. */
  async decide(part: Asks, decision: Decision, text?: string): Promise<void> {
    if (text !== undefined && !(part.what === 'confirm' && part.request && decision === 'allow')) throw new AssistantError(400, 'There is no text to change in this question. Nothing was done.');
    const resolve = this.pending.get(part);
    if (resolve) { resolve(decision); return; }
    const id = part.request;
    if (!id) throw new AssistantError(409, 'This question is no longer open.');
    // The registry and confirmation store notify observers synchronously. The current card is settled by answer().
    this.deciding = part;
    try { runAs(LOCAL_UI_ACTOR, () => {
      if (part.what === 'confirm' && this.confirms) {
        this.confirms.decide(id, { decision: decision === 'allow' ? 'allow' : 'deny', decidedBy: 'console', ...(text === undefined ? {} : { editedValue: text }) });
      } else if (part.what === 'help' && this.help) {
        // Waymark may have ended since: then nobody else knows of it, and what the person says counts.
        this.help.finish(id, decision === 'allow' ? 'resolved' : 'cancelled', 'Decided in the conversation');
      } else if (part.what === 'script') {
        const person = { person: true, label: 'console' };
        if (decision === 'allow') {
          const current = this.recipes().mounted.proposals().find(p => p.request === id);
          if (!current || part.shows?.what !== 'script' || current.script !== part.shows.text || scrub(current.script) !== current.script) {
            throw new AssistantError(409, 'Review the current script under Automations.');
          }
          this.registry.approve(id, person);
        } else if (this.registry.requests().some(request => request.id === id && request.status === 'pending')) this.registry.decline(id, person);
        // Or it was decided where nobody could tell this conversation, as while Waymark was off: then a no only ends the question.
      } else throw new AssistantError(409, 'This question is no longer open.');
    }); } catch (error) {
      // The question is still open: 409 would tell the page that it is over.
      if (error instanceof WaymarkError && error.data.reason === 'edit') throw new AssistantError(400, error.message);
      throw error;
    } finally { this.deciding = undefined; }
  }

  private permission(one: Conversation, call: NonNullable<Asks['call']>, input: Record<string, unknown>, signal: AbortSignal) {
    signal.throwIfAborted();
    const part = this.assistant.ask(one, { what: 'confirm', title: [call.tool, call.action].filter(Boolean).join(' '), says: JSON.stringify(input), request: null, until: null, always: false, call });
    return new Promise<Decision>((resolve, reject) => {
      const abort = () => { this.pending.delete(part); reject(signal.reason); };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(part, decision => { signal.removeEventListener('abort', abort); this.pending.delete(part); resolve(decision); });
    });
  }

  guard(one: Conversation, tools: Toolbox, aim: (name: string, input: Record<string, unknown>) => Promise<Aimed>): Toolbox {
    return { ...tools, call: async (name, input, signal) => {
      if (one.parts.some(p => p.kind === 'asks' && p.state === 'open')) return denied('Wait for the person to answer the open question.');
      if (name === 'discover' && input.arguments) return denied('Use discover with load:true and no arguments, then call the tool under its own name.');
      if (['cookies', 'traces', 'evaluate'].includes(name)) return denied('Access to credentials, raw traces and arbitrary page code is not available in chat.');
      let allowed = input;
      if (!passive(name, input)) {
        const { shown, input: meant, site, about } = await aim(name, input), action = typeof input.action === 'string' ? input.action : null;
        allowed = meant;
        if (await this.permission(one, { tool: name, action, about: { ...aboutOf(name, input), ...about } }, shown, signal) !== 'allow') return denied('The person refused. Do not retry by another route.');
        signal.throwIfAborted();
        // A tab can go elsewhere while somebody thinks about the question, and a yes to one site is none to another.
        if (site && (await aim(name, meant)).site !== site) return denied(`The tab went from ${site} to another site while the person was asked. Nothing was done. Look at where it is, and ask again.`);
        await this.assistant.store.save(one);
      }
      signal.throwIfAborted();
      return tools.call(name, allowed, signal);
    } };
  }
}
export { session as assistantSession };
