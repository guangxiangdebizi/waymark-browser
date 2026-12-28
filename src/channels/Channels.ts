import { currentActor } from '../audit/Actor.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { combineSignals } from '../core/abortRegistry.js';
import { assertAccess } from '../core/auth/access.js';
import { callSignal } from '../core/callSignal.js';
import type { ChannelCall, ChannelNeed, ChannelProvider, ChannelTarget, ChannelVerb, Placement } from '../core/channel.js';
import { untilDeadline, withDeadline } from '../core/deadline.js';
import { ERROR_CODES, errorPayload, WaymarkError, type ErrorCode } from '../errors.js';
import { addressOf, parseAddress } from './address.js';
import { BUILTIN_CHANNELS } from './builtin.js';
import { ChannelRegistry } from './ChannelRegistry.js';
import { actNeed } from './needs.js';

type Input = Record<string, unknown>;

/**
 * Where `act`, `snapshot` and `screenshot` leave for a channel (#201). A call on a tab, while one channel serves tabs,
 * leaves nothing to decide: it goes straight to that channel, which is the same call as before there were channels.
 * Everything else is placed first, and the decision is written to the ledger.
 */
export class Channels {
  readonly registry = new ChannelRegistry();

  constructor(private readonly runtime: BrowserRuntime) {
    for (const make of BUILTIN_CHANNELS) this.registry.register(make(runtime));
    for (const channel of (runtime as { capabilities?: BrowserRuntime['capabilities'] }).capabilities?.channels ?? []) {
      try { this.registry.register(channel); }
      catch (error) { console.warn(`[waymark] channel not added: ${error instanceof Error ? error.message : error}`); }
    }
  }

  act(page: unknown, input: Input): Promise<object> { return this.send('act', page, input, () => actNeed(input)); }
  snapshot(page: unknown, input: Input): Promise<object> { return this.send('snapshot', page, input, () => ({ see: ['dom', 'ax'] })); }
  screenshot(page: unknown, input: Input): Promise<object> { return this.send('screenshot', page, input, () => ({ see: ['pixels'] })); }

  private send(verb: ChannelVerb, page: unknown, input: Input, need: () => ChannelNeed): Promise<object> {
    const address = typeof page === 'string' ? parseAddress(page) : undefined, direct = address ? undefined : this.registry.forTabs;
    if (!direct) return this.placed(verb, address?.channel, address?.target ?? { kind: 'page', id: page as string }, input, need());
    const actor = currentActor();
    if (actor) actor.channel = direct.manifest.id;
    return direct[verb]!({ target: { kind: 'page', id: page as string }, input });
  }

  private async placed(verb: ChannelVerb, named: string | undefined, target: ChannelTarget, input: Input, need: ChannelNeed): Promise<object> {
    // Rights are given by profile, and only tabs have one.
    if (target.kind !== 'page') assertAccess({ global: true }, { target: addressOf(named ?? '', target) });
    if (this.runtime.guards.safetyGate.mode() === 'dry-run' && verb === 'act') need = { ...need, dryRun: true };
    const placement = await this.registry.place({ target, need, channel: named });
    this.note(verb, target, need, placement);
    if (!placement.ok) throw refused(placement);
    const channel = this.registry.get(placement.channel)!, call: ChannelCall = { target, input: need.dryRun ? { ...input, dryRun: true } : input, how: placement.how };
    const actor = currentActor();
    if (actor) actor.channel = placement.channel;
    return channel.supervises ? await channel[verb]!(call) : await this.supervised(channel, verb, call);
  }

  /** What the browser does around an action in a tab, for a channel that only knows how to do it. */
  private async supervised(channel: ChannelProvider, verb: ChannelVerb, call: ChannelCall): Promise<object> {
    if (this.runtime.isPaused()) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark; wait for the user to resume before retrying.');
    const { id, version } = channel.manifest, actor = currentActor(), started = Date.now();
    const stop = this.runtime.guards.aborts.register({ taskId: actor?.taskId, callId: actor?.call });
    const signal = combineSignals(callSignal(), stop.signal);
    // What was typed is counted and not kept, as everywhere in the ledger.
    const entry = { action: verb === 'act' ? String(call.input.kind) : verb, target: { channel: id, kind: call.target.kind, id: call.target.id, ...(call.input.ref ? { ref: call.input.ref } : {}) }, capabilities: [{ id, version }] };
    const detail = { ...(call.how ? { how: call.how } : {}), ...(typeof call.input.value === 'string' ? { valueLength: call.input.value.length } : {}) };
    const record = (status: 'started' | 'success' | 'failure', more: object = {}) => this.runtime.audit.record({ ...entry, status, detail: { ...detail }, ...more });
    if (verb === 'act') record('started');
    try {
      const reply = await withDeadline(call.input, () => untilDeadline(() => channel[verb]!({ ...call, signal }), () => ({ dispatched: verb === 'act' ? 'unknown' : 'none' })));
      if (!reply || typeof reply !== 'object') throw new Error(`channel ${id} answered ${verb} with nothing`);
      const event = record('success', { durationMs: Date.now() - started });
      return { ok: true, ...reply, channel: id, target: addressOf(id, call.target), traceId: event.id };
    } catch (failure) {
      const error = coded(failure);
      record('failure', { durationMs: Date.now() - started, error: errorPayload(error).error });
      throw error;
    } finally { stop.dispose(); }
  }

  /** The decision, for whoever reads the ledger later: what was asked, who serves it and why the others do not. */
  private note(verb: ChannelVerb, { kind, id }: ChannelTarget, { see, act, background, dryRun }: ChannelNeed, placement: Placement): void {
    const { ok, passed, ...rest } = placement;
    this.runtime.audit.record({ action: 'channel.placed', status: ok ? 'info' : 'warning', target: { kind, id }, detail: { verb, need: { see, act, background, dryRun }, ...rest, ...(passed.length ? { passed } : {}) } });
  }

  /** Every channel with what it can do and whether it can be used now, and with `open` what can be addressed on it. */
  async report(open = true): Promise<object[]> {
    return await Promise.all(this.registry.list().map(async manifest => {
      const channel = this.registry.get(manifest.id)!, state = await this.registry.stateOf(manifest.id), { kind: _kind, ...about } = manifest;
      const targets = state.ok && open ? await channel.targets?.().catch(() => undefined) : undefined;
      return {
        ...about, ...(state.ok ? { available: true } : { available: false, code: state.code, reason: state.reason }),
        page: channel === this.registry.forTabs ? 'a tab id, as always' : `${manifest.id}:${manifest.targets.length === 1 ? manifest.targets[0] : `<${manifest.targets.join('|')}>`}/<id>`,
        ...(targets ? { open: targets.map(({ kind, id, ...rest }) => ({ page: addressOf(manifest.id, { kind, id }), ...rest })) } : {}),
        ...(channel.parts ? { runsOn: channel.parts() } : {})
      };
    }));
  }
}

/** A channel from a plugin cannot make our kind of error; it says the code on its own. */
function coded(failure: unknown): unknown {
  if (failure instanceof WaymarkError || !(failure instanceof Error)) return failure;
  const { code } = failure as { code?: unknown };
  return (ERROR_CODES as readonly unknown[]).includes(code) ? new WaymarkError(code as ErrorCode, failure.message) : failure;
}

function refused({ reason, code, detail, passed }: Extract<Placement, { ok: false }>): WaymarkError {
  return new WaymarkError('NO_CHANNEL', `No channel serves this call: ${detail}. Nothing was done.`, {
    reason, ...(code ? { state: code } : {}), ...(passed.length > 1 ? { passed } : {}), hint: 'discover {"query": "channels"} lists the channels and what each can do.'
  });
}

const instances = new WeakMap<BrowserRuntime, Channels>();
/** The channels of a runtime: one set for all its connections. */
export function channelsOf(runtime: BrowserRuntime): Channels {
  let channels = instances.get(runtime);
  if (!channels) instances.set(runtime, channels = new Channels(runtime));
  return channels;
}
