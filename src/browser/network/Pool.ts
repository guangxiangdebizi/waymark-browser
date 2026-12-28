import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, dropConnections, loopbackPorts, startMihomo, type Core, type LaunchCore } from './mihomo.js';
import { installMihomo } from './coreInstall.js';
import { CoreError, describeFailure, failure, failureDetail, type CoreFailure } from './coreFailure.js';
import type { NodeChange, NodeView, PoolDependencies, PoolEvent, PoolExit, PoolStatus } from './poolTypes.js';
export type { NodeChange, NodeView, PoolExit, PoolStatus } from './poolTypes.js';
import { idleEcho } from './idleEcho.js';
import { feedKey, resolverPlan, type ResolverSuggestion } from './nodeResolvers.js';
import { AdaptiveResolvers, type AdaptiveStatus } from './adaptiveResolvers.js';
import { FeedBook, type ReadFeed } from './feedBook.js';
import { ownLine, RoadPlan, RouteWatch, type RoadPath } from './roads.js';
import { RoadRuntime, fallbackNode } from './roadRuntime.js';
import { roadProbe } from './roadProbe.js';
import { refusal } from '../../errors.js';
import { exitInUse } from './sharedExits.js';
import { PoolCatalog } from './poolCatalog.js';
import { CLOSED, PoolPins, RESTED, selectorKey } from './poolPins.js';
import { survey, SURVEY_PORTS, unseen } from './nodeSurvey.js';
import { HealthJobs, ProbeGate } from './healthJobs.js';
import { coreConfig, type Listener } from './poolConfig.js';
import { Turns } from './turns.js';
import { nameKey, regionOfSelector, type PoolNode } from './subscriptions.js';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import type { NetworkOptions, PublicList } from '../../core/networkSettings.js';

/** One address that nodes are read from. `turn` is what it goes by in the order of readings, and says when the settings mean another reading. */
interface Source { turn: string; url: string; which: Record<string, number>; read: () => Promise<ReadFeed> }
/** A profile that waits for its first node takes the fastest of so many that answer, and does not wait for hundreds of others (#325). */
const CHOICE = 5;
/** A check that old no longer says that a node answers. */
const STALE_MS = 5 * 60_000;


export class NetworkPool {
  private readonly controller = new AbortController();
  private readonly secret = randomBytes(24).toString('hex');
  private core?: Core;
  private pending?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private workDir?: string;
  private controlPort = 0;
  private readonly ownPorts = new Map<string, () => void>();
  private listeners: Listener[] = [];
  private allocation: Promise<void> = Promise.resolve();
  private readonly feeds: FeedBook;
  private applied = '';
  /** How many configs the core has taken. Each one closes every port until it is told again where that leads. */
  private loads = 0;
  /** The profiles whose listener the running core has. */
  private served = new Set<string>();
  /** Served profiles that were given another choice and still sit on the node of the old one. */
  private readonly moving = new Set<string>();
  private readonly watch: RouteWatch;
  private readonly choices: PoolPins;
  private get pins() { return this.choices.byProfile; }
  private readonly traffic: RoadRuntime;
  get usage() { return this.traffic.usage; }
  private get ingress() { return this.traffic.ingress; }
  async lease(profile: string, seconds?: number) {
    await this.endpoint(profile);
    await this.usage.ready;
    if (!this.serves(profile) || !this.selected(profile) || this.selected(profile) === CLOSED) throw refusal('no-exit', 'No node answers for this profile.');
    return this.ingress.lease(profile, seconds);
  }
  revoke(key: string) { return this.ingress.revoke(key); }
  private routes: RoadPlan;
  readonly jobs = new HealthJobs(new ProbeGate(() => this.settings.testConcurrency ?? Infinity));
  private get health() { return this.routes.health(); }
  adapters() { return this.watch.snapshot(); }
  async testRoads(settings: NetworkOptions) {
    const { signal } = this.controller;
    await this.prepareDirectory();
    const launch = this.launch ?? this.deps.launch ?? await this.coreLauncher(signal);
    return roadProbe(this.root, launch, signal, settings, await this.adapters(), this.appliedNodes, this.jobs.gate, this.deps.healthUrl);
  }
  healthNode(profile: string) {
    const id = this.selected(profile), { underlay, adapter } = this.routes.road(profile);
    return id && underlay !== 'system' ? id + ':' + selectorKey(JSON.stringify([underlay, adapter])) : id;
  }
  delay(profile: string, id: string) { return this.routes.health(profile).of(id)?.delay; }
  path(profile: string): RoadPath {
    const path = this.traffic.path(profile, this.routes); // One that rests has given its node back and gets another when it is used.
    return this.selected(profile) === CLOSED && !this.resting.has(profile) && !path.held ? { ...path, waiting: true, held: 'node' } : path;
  }
  private readonly catalog: PoolCatalog;
  private appliedNodes: PoolNode[] = [];
  private launch?: LaunchCore;
  private readonly active = new Map<string, string>();
  private readonly avoid = new Map<string, string>();
  /** The node each profile last left through; it outlives a core restart, which is no change of exit. */
  private readonly exits = new Map<string, string>();
  private readonly changeListeners = new Set<(change: NodeChange) => void>();
  private readonly turns: Turns;
  /** Somebody wants the lists as they are now, and waits for them. */
  private asked = false;
  /** Lists for everybody that are being read behind the profiles. */
  private lists?: Promise<void>;
  /** Some were read, or are being read, and the core does not have their nodes yet. */
  private coming = false;
  /** Profiles that have nothing to do: they keep their ports and have no node (#330). Each with what closes its port. */
  private readonly resting = new Map<string, Promise<void>>();
  /** Profiles that are being given their node, each by itself. */
  private readonly seating = new Map<string, Promise<void>>();
  /** What the core is being told of each profile's port. */
  private readonly pointing = new Map<string, Promise<boolean>>();
  private failed?: { failure: CoreFailure; since: number; attempts: number; signature: string; next?: number };
  private suggested: ResolverSuggestion[] = [];
  private plan?: ReturnType<typeof resolverPlan>;
  private planSignature = '';
  private readonly adaptive: AdaptiveResolvers;
  private dnsStatus?: AdaptiveStatus;
  private surveyPorts: number[] = [];
  private looking?: Promise<void>;
  /** The check of all nodes that goes on behind the profiles, and since when a check counts for it. */
  private scan?: Promise<void>;
  private scanFrom = 0;
  private prepared?: Promise<void>;
  /** There is something new to do that the present round has not seen. */
  private again = false;
  /** When somebody last looked at the pool itself: read the lists anew, tested the nodes. */
  private lookedAt = -Infinity;
  /** The rounds have stopped, because nobody needs a node. */
  private asleep = false;

  constructor(private readonly root: string, private settings: NetworkOptions, private readonly selectors: Map<string, string>, private readonly deps: PoolDependencies = {}) {
    this.adaptive = new AdaptiveResolvers(deps.checkResolver);
    this.feeds = new FeedBook(this.controller.signal, (...args) => (this.deps.fetch ?? fetch)(...args), deps.resolve);
    this.watch = new RouteWatch(deps.adapters);
    this.choices = new PoolPins(root, selectors, this.resting);
    this.traffic = new RoadRuntime(root, profile => {
      if (!this.core || !this.serves(profile) || this.controller.signal.aborted) return;
      const selected = this.selected(profile), local = this.routeOf(profile) === 'none';
      const node = local ? selected === ownLine.id ? ownLine : undefined : this.appliedNodes.find(n => n.id === selected);
      if (node) return { node, plan: this.routes, core: this.core };
    }, () => this.settings.maxBridgeConnections, deps.log, deps.timezone, settings);
    this.usage.retention = settings.trafficDays ?? 30;
    this.routes = new RoadPlan(settings, { interfaces: [] }, deps, this.jobs.gate, core => core !== this.core || this.controller.signal.aborted);
    this.turns = new Turns(deps.retryMs ?? 5000);
    this.catalog = new PoolCatalog(settings, deps, this.feeds, (...args) => this.log(...args));
    for (const profile of deps.idle ?? []) if (this.loose(profile)) this.resting.set(profile, RESTED);
  }

  /**
   * The listener port of a profile. While the core is down the port refuses connections, so a profile never falls back
   * to a direct route; after a permanent failure a page load does not retry before the backoff ends.
   */
  portOf(profile: string) { return this.ingress.portOf(profile); }
  resumeEndpoint(profile: string, port: number, node: string) { return this.endpoint(profile, { port, node }); }
  async endpoint(profile: string, resume?: { port: number; node: string }): Promise<number> {
    if (!this.selectors.has(profile)) throw new Error('This profile has no managed proxy');
    await this.wake(profile);
    await this.allocate();
    const later = !this.core && this.failed?.failure.permanent && this.failed.next !== undefined && Date.now() < this.failed.next;
    // What was known when everybody went to rest may be days old: it is read and checked again, as at a start.
    if (this.asleep) { if (later) this.goOn(); else { await this.pending; await this.run(); } }
    if (!this.core && !later) await this.run();
    // A profile that joined while the core runs: a round that had begun before it does not serve it yet.
    for (let round = 0; this.core && !this.served.has(profile) && round < 2; round++) await this.run();
    await this.place(profile);
    const denied = this.choices.denied.get(profile);
    if (denied) {
      const error = this.full(profile, denied);
      if (error) throw error;
      this.choices.denied.delete(profile);
      await this.seated(profile);
    }
    const listener = this.listeners.find(item => item.profile === profile);
    if (!listener) throw new Error(`Managed proxy unavailable for profile ${profile}`);
    await this.usage.ready;
    if (resume && (!this.serves(profile) || this.selected(profile) !== resume.node || !this.routes.canResume(profile, resume.node))) {
      throw new Error('The pool node changed or is unavailable');
    }
    return this.ingress.browser(profile, resume?.port);
  }

  /** The port answers only once the profile is on a node of its present choice; a page opened before that would fail or leave elsewhere. */
  private async place(profile: string): Promise<void> {
    const waits = () => this.serves(profile) && (!this.active.has(profile) || this.moving.has(profile));
    await this.evict(profile);
    // A round that is under way puts it on the node it had. Choosing one here meanwhile would give an account another exit.
    if (waits() && !this.moving.has(profile)) await this.pending;
    // The first lists are being read for this one and its like.
    if (waits() && this.promised && this.loose(profile)) await this.listsRead();
    if (waits() && !this.moving.has(profile)) await this.seated(profile);
    // None of the nodes of yesterday answers it, and those of today are on their way.
    if (this.coming && this.loose(profile) && this.active.get(profile) === CLOSED) { await this.listsRead(); await this.seated(profile); }
    const selector = this.selectors.get(profile);
    if (waits() && selector !== undefined) {
      if (!await this.reroute(profile, selector)) await this.pending;
      // Nothing of the new choice works: closed is right, the node of the old choice is not.
      if (this.moving.has(profile) && this.core) await this.shut(profile, this.core);
    }
    if (this.unfit(profile, this.active.get(profile))) throw new Error(`Managed proxy unavailable for profile ${profile}`);
  }

  private async listsRead(): Promise<void> {
    await this.lists;
    await this.pending;
    await this.run();
  }

  /** What a profile leaves through. A closed port is said to be one, or its last node would be taken for the one it has. */
  selected(profile: string): string | undefined { return this.resting.has(profile) ? CLOSED : this.core ? this.active.get(profile) : undefined; }

  /** The region of the profile's node, as a hint where its own exit cannot be measured. */
  region(profile: string): string | undefined {
    const id = this.selected(profile), node = id && this.appliedNodes.find(item => item.id === id);
    return node ? this.regionOf(node) : undefined;
  }

  /** Where a node was measured to leave; until then, what its list calls the place. */
  private regionOf(node: PoolNode): string | undefined { return this.deps.exits?.of(node.id)?.country ?? node.region; }
  private loose(profile: string): boolean { return this.deps.anonymous?.(profile) ?? false; }
  /** Whether a node is none for this profile: one at rest has none, and what anybody can offer is no place for an account (#321). */
  private unfit(profile: string, id: string | undefined): boolean {
    return id !== undefined && id !== CLOSED && (this.resting.has(profile) || !this.loose(profile) && this.appliedNodes.some(node => node.shared && node.id === id));
  }
  /** The first lists for everybody are on their way. Who keeps no sign-ins waits for them, rather than take a node of the person's own a second before. */
  private get promised(): boolean { return this.coming && !this.appliedNodes.some(node => node.shared); }

  onChange(listener: (change: NodeChange) => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  private noteExit(profile: string, id: string, region?: string): void {
    if (id === CLOSED) return;
    const from = this.exits.get(profile);
    this.exits.set(profile, id);
    if (!from || from === id) return;
    for (const listener of this.changeListeners) { try { listener({ profile, from, to: id, ...(region ? { region } : {}) }); } catch { /* a listener never breaks the pool */ } }
  }

  status(): PoolStatus {
    const failed = this.failed;
    const uncovered = this.feeds.uncovered(this.settings.subscriptions);
    const resolvers = this.plan?.hosts || this.plan?.conflicts.length || uncovered.length ? {
      hosts: this.plan?.hosts ?? 0, conflicts: this.plan?.conflicts ?? [], uncovered,
      ...(this.suggested.length ? { suggested: this.suggested } : {}),
      ...(this.dnsStatus ? { adaptive: this.dnsStatus } : {})
    } : undefined;
    return {
      state: this.core ? 'running' : failed ? 'failed' : 'idle',
      ...(failed && !this.core ? { failure: { ...failed.failure, since: new Date(failed.since).toISOString(), attempts: failed.attempts, ...(failed.next && !this.asleep ? { nextAttempt: new Date(failed.next).toISOString() } : {}) } } : {}),
      ...(resolvers ? { resolvers } : {})
    };
  }

  /** Move a profile off its current node (an anonymous profile whose egress circuit opened, issue #9). */
  async rotate(profile: string): Promise<boolean> {
    const current = this.active.get(profile);
    if (!this.serves(profile) || !current || current === CLOSED) return false;
    this.avoid.set(profile, current);
    delete this.pins[profile];
    // What it is being given at this moment may be the node it is to leave.
    await this.seating.get(profile)?.catch(() => undefined);
    await this.seated(profile);
    return this.active.get(profile) !== current;
  }

  /**
   * A profile without sign-ins has nothing to do for now, and gives its node back for whoever needs one (#330). It keeps
   * its port, which leads nowhere, and no round looks after it. The next endpoint() finds it a node as if it were new, and
   * so does another choice. An account keeps what it has: its sites know it by that address.
   */
  rest(profile: string): Promise<void> {
    const before = this.resting.get(profile);
    if (before || !this.selectors.has(profile) || !this.loose(profile)) return before ?? Promise.resolve();
    const going = (async () => {
      // Later than this function returns, so that the profile counts as at rest by then.
      await this.prepareDirectory().catch(() => undefined);
      // Wanted again in the same moment, it goes on where it is.
      if (!this.resting.has(profile)) return;
      delete this.pins[profile];
      if (this.core && this.served.has(profile)) await this.shut(profile, this.core);
      if (this.active.get(profile) === CLOSED) this.active.delete(profile);
      // What cannot be written down is lost with this run, and no more.
      await this.choices.save().catch(() => undefined);
    })();
    this.resting.set(profile, going);
    this.traffic.reset(profile);
    this.avoid.delete(profile);
    this.moving.delete(profile);
    this.exits.delete(profile);
    return going;
  }

  /**
   * Whether anybody has a use for the pool: a profile that is not at rest, an account also while its browser is closed, or
   * somebody who looks at the nodes themselves. Without one no list is read and no node is asked, by the hour and for nobody.
   */
  private get needed(): boolean { return this.jobs.busy || [...this.selectors.keys()].some(profile => !this.resting.has(profile)) || Date.now() - this.lookedAt < STALE_MS; }

  rests(profile: string): boolean { return this.resting.has(profile); }

  /** Somebody needs the profile, from this moment on: a rest() that comes later is a new one. Where it rested when the last run ended, it did so until now. */
  private async wake(profile: string): Promise<void> {
    const rest = this.resting.get(profile);
    this.resting.delete(profile);
    await this.prepareDirectory().catch(() => undefined);
    if (this.resting.get(profile) === RESTED) this.resting.delete(profile);
    await rest;
  }

  /**
   * Which profiles leave through the pool, while it runs. A new profile gets a listener of its own and the others keep
   * theirs; another choice for the same profile keeps the port too, so its browser goes on with its tabs.
   */
  setRoute(profile: string, selector: string | undefined): void {
    // It may keep sign-ins from now on, with the route it had or with another one, and is where it was without.
    if (selector !== undefined && this.unfit(profile, this.active.get(profile))) void this.evict(profile).then(() => this.seated(profile)).catch(() => undefined);
    if (this.selectors.get(profile) === selector) return;
    this.choices.forget(profile);
    this.traffic.reset(profile);
    this.avoid.delete(profile);
    if (this.resting.delete(profile)) this.active.delete(profile);
    const listener = this.listeners.find(item => item.profile === profile);
    if (selector !== undefined) {
      this.selectors.set(profile, selector);
      if (listener) listener.selector = selector;
      if (this.active.has(profile)) this.moving.add(profile);
      if (this.asleep) this.goOn(true);
      return;
    }
    this.selectors.delete(profile);
    this.listeners = this.listeners.filter(item => item !== listener);
    this.served.delete(profile);
    this.moving.delete(profile);
    this.active.delete(profile);
    this.exits.delete(profile);
    this.pointing.delete(profile);
    this.ownPorts.get(profile)?.();
    this.ownPorts.delete(profile);
  }

  routeOf(profile: string): string | undefined { return this.selectors.get(profile); }

  /** The nodes a selector may use, as far as they are known. Those of a list for everybody are for profiles without sign-ins alone. */
  private matching(selector: string, anonymous: boolean, nodes = this.appliedNodes): PoolNode[] {
    const region = regionOfSelector(selector), open = selector === 'public' ? nodes.filter(node => anonymous && node.shared) : anonymous ? nodes : nodes.filter(node => !node.shared);
    return selector === 'auto' || selector === 'public' ? open : region ? open.filter(node => this.regionOf(node) === region) : open.filter(node => node.name === selector).slice(0, 1);
  }
  nodesOf(selector: string, anonymous = false): string[] { return this.matching(selector, anonymous).map(node => node.id); }
  has(selector: string, anonymous = false): boolean { return this.matching(selector, anonymous).length > 0; }

  /** Whether a choice for this profile takes effect at once, in the running core. */
  serves(profile: string): boolean { return Boolean(this.core) && this.served.has(profile) && !this.resting.has(profile); }

  /**
   * Moves a served profile to what the selector names, after checking only those nodes. When none answers, or the
   * profile was given something else meanwhile, it returns undefined and has changed nothing.
   */
  async reroute(profile: string, selector: string, leave = false): Promise<{ node: string; region?: string; delay: number } | undefined> {
    const core = this.core, current = this.active.get(profile), asked = this.selectors.get(profile);
    if (!core || !this.serves(profile)) return undefined;
    const nodes = this.matching(selector, this.loose(profile)).filter(node => !leave || node.id !== current), since = Date.now();
    await this.routes.health(profile).until(this.routes.health(profile).likely(nodes), core, () => this.enough(nodes, since, profile));
    const free = this.routes.health(profile).fastest(nodes, since), taken = this.occupied(profile);
    const chosen = free.find(node => !taken.has(node)) ?? free[0] ?? await fallbackNode(this.routes, core, profile, nodes);
    if (chosen) {
      const full = this.full(profile, chosen.id);
      if (full) throw full;
    }
    if (!chosen || core !== this.core || !this.serves(profile) || this.selectors.get(profile) !== asked) return undefined;
    const putBack = this.capture(profile);
    this.setRoute(profile, selector);
    if (!await this.take(profile, selector, chosen, core)) {
      if (this.selectors.get(profile) === selector) await putBack();
      return undefined;
    }
    const region = this.regionOf(chosen);
    if (current && current !== chosen.id) this.log('network.node_changed', { profile, from: current, to: chosen.id, ...(region ? { region } : {}) });
    await this.choices.save();
    const delay = [this.routes.road(profile).underlay, ...this.routes.alternatives(profile)].map(key => this.routes.byRoad.get(key)?.of(chosen.id)?.delay).find(n => typeof n === 'number');
    return { node: chosen.name, ...(region ? { region } : {}), delay: delay ?? 0 };
  }

  /**
   * Another exit for a profile without sign-ins, for whoever knows more of the exits than how fast they are (#330): of
   * those that answer and that nobody else leaves through, the one `worth` puts highest, and of equals the fastest. It
   * says undefined of one that will not do. Undefined: there is none, and the profile is where it was.
   */
  async move(profile: string, worth: (exit: PoolExit) => number | undefined, again = true): Promise<PoolExit | undefined> {
    const core = this.core, selector = this.selectors.get(profile), here = this.active.get(profile), from = here === CLOSED ? undefined : here, { appliedNodes } = this;
    if (!core || selector === undefined || !this.serves(profile) || !this.loose(profile)) return undefined;
    const exitOf = (id: string) => this.deps.exits?.of(id)?.exit ?? id, view = (node: PoolNode): PoolExit => { const country = this.regionOf(node); return { node: node.id, ...(country ? { country } : {}) }; };
    const all = this.matching(selector, true), ranked = (nodes: PoolNode[]) => nodes.filter(node => !from || exitOf(node.id) !== exitOf(from)).flatMap(node => { const rank = worth(view(node)); return rank === undefined ? [] : [{ node, rank }]; }).sort((a, b) => b.rank - a.rank).map(({ node }) => node);
    // Just after a start most of them have not been asked yet. They come last, and are asked here.
    const wanted = [...ranked(this.routes.health(profile).fastest(all)), ...ranked(all.filter(node => !this.routes.health(profile).of(node.id)))];
    for (let at = 0; at < wanted.length; at += CHOICE) {
      // All of them were checked some time ago, and nodes of public lists come and go within the hour.
      const next = wanted.slice(at, at + CHOICE);
      await this.routes.health(profile).measure(next.filter(node => Date.now() - (this.routes.health(profile).of(node.id)?.at ?? 0) > STALE_MS), core);
      if (this.resting.has(profile)) return undefined;
      if (core !== this.core || appliedNodes !== this.appliedNodes || !this.served.has(profile) || this.selectors.get(profile) !== selector) return again ? await this.moveAnew(profile, worth) : undefined;
      const taken = this.occupied(profile), chosen = next.find(node => this.routes.health(profile).fastest([node]).length && !taken.has(node));
      if (!chosen) continue;
      if (!await this.take(profile, selector, chosen, core)) return again ? await this.moveAnew(profile, worth) : undefined;
      const region = this.regionOf(chosen);
      this.log(from ? 'network.node_changed' : 'network.node_assigned', { profile, ...(from ? { from } : {}), to: chosen.id, ...(region ? { region } : {}) });
      await this.choices.save();
      return view(chosen);
    }
    return undefined;
  }

  /** The lists were read just now and the core got other nodes. What was chosen among the old ones may be gone, so it is chosen once more when that is through. */
  private async moveAnew(profile: string, worth: (exit: PoolExit) => number | undefined): Promise<PoolExit | undefined> {
    await this.pending;
    return await this.move(profile, worth, false);
  }

  /** A profile's place in the pool, to be put back when a change of it could not be saved. */
  capture(profile: string): () => Promise<void> {
    const selector = this.selectors.get(profile), restore = this.choices.capture(profile), id = this.active.get(profile), rested = this.resting.has(profile);
    return async () => {
      this.setRoute(profile, selector);
      if (selector === undefined) return;
      restore();
      if (rested) return await this.rest(profile);
      const node = this.appliedNodes.find(item => item.id === id);
      if (node && this.core && this.serves(profile)) await this.select(profile, node, this.core);
      if (this.workDir) await this.choices.save();
    };
  }

  nodes(profile?: string): NodeView[] { return this.catalog.view(this.appliedNodes, this.routes, this.jobs, this.active, profile); }

  startTest(key: string, pick: (nodes: NodeView[]) => NodeView[], profile?: string) {
    return this.jobs.start(key, async (begin, answer) => {
      this.lookedAt = Date.now();
      if (!this.core) await this.start();
      if (this.lists) await this.listsRead();
      const core = this.core;
      if (!core) throw new Error('No core');
      this.jobs.road = this.routes.road(profile).underlay;
      const ids = new Set(pick(this.nodes(profile)).map(node => node.id));
      begin([...ids]);
      await this.routes.health(profile).measure(this.appliedNodes.filter(node => ids.has(node.id)), core, () => true, answer);
      if (core !== this.core || this.controller.signal.aborted) return false;
      this.look(core);
      return true;
    });
  }

  /** Checks nodes now, all of them when none are named. */
  async test(ids?: readonly string[]): Promise<void> {
    this.lookedAt = Date.now();
    if (!this.core) await this.start();
    if (!this.core) return;
    await this.health.measure(ids ? this.appliedNodes.filter(node => ids.includes(node.id)) : this.appliedNodes, this.core);
    if (this.core) this.look(this.core);
  }

  /** Starts the core now, also when no page has asked for it yet or it waits for its next try. */
  start(): Promise<void> {
    this.lookedAt = Date.now();
    return this.run();
  }

  /** Reads a feed or a list for everybody without keeping it, to see whether it is one. */
  readFeed(url: string): Promise<ReadFeed> { return this.feeds.read(url, this.settings.nodeRegions); }
  readPublic(list: PublicList): Promise<ReadFeed> { return this.feeds.readPublic(list, this.settings.nodeRegions); }
  /** How many lists the nodes of an address are from, where it only names them. */
  listsOf(url: string): number | undefined { return this.feeds.lists(url); }

  /** Other feeds, nodes or failover while the pool runs. What stays keeps its nodes, so no profile loses its exit over it. */
  async configure(settings: NetworkOptions, refresh = true): Promise<void> {
    this.usage.retention = settings.trafficDays ?? 30;
    this.settings = settings;
    const known = new Set(this.sources().map(feedKey));
    this.feeds.keep(this.sources());
    // Somebody wants to see what there is now, also of what failed a moment ago.
    if (refresh) { this.asked = true; this.lookedAt = Date.now(); this.turns.reset(); this.scanFrom = 0; }
    // Without this, a removed feed would live on as the last good nodes.
    this.catalog.configure(settings, known, refresh);
    if (!this.sources().length && !settings.nodes?.length && !this.ownLine) { await this.pending; await this.stopCore(); return; }
    if (this.core || this.selectors.size) { await this.pending; await this.run(); }
  }

  private async stopCore(): Promise<void> {
    this.traffic.reset();
    this.routes.dispose();
    clearTimeout(this.timer);
    const core = this.core;
    this.core = undefined;
    this.applied = '';
    this.hold([]);
    this.active.clear();
    this.served.clear();
    this.moving.clear();
    this.failed = undefined;
    await core?.stop();
  }

  private hold(nodes: PoolNode[]): void {
    this.appliedNodes = nodes;
    this.routes.keep(this.ownLine ? [...nodes, ownLine] : nodes);
  }
  private get ownLine() { return [...this.selectors.values()].includes('none'); }

  /** Where nodes are read from, each address once. One that is a list for everybody is that and nothing else, also where it stands among the subscriptions. */
  private sources(): string[] {
    const lists = (this.settings.publicLists ?? []).map(({ url }) => url);
    return [...this.settings.subscriptions.filter(url => !lists.includes(url)), ...lists];
  }

  private get refreshMs() { return this.deps.refreshMs ?? this.settings.refreshMinutes * 60000; }

  // Serialized with startup and watchdog recovery; there is never more than one owned process.
  private run(): Promise<void> {
    this.asleep = false;
    if (!this.pending) this.pending = this.reconcile().then(() => { if (this.core) this.failed = undefined; }, error => {
      if (this.controller.signal.aborted) return;
      if (this.core) this.log('network.reconcile_failed', failureDetail(describeFailure(error)), 'warning');
      else this.noteFailure(describeFailure(error));
    }).finally(() => {
      const { again } = this;
      this.pending = undefined;
      this.again = false;
      if (!this.controller.signal.aborted) this.goOn(again);
    });
    return this.pending;
  }

  private goOn(again = false): void {
    this.asleep = false;
    if (this.core) this.schedule(again ? 0 : Math.min(this.refreshMs, this.deps.healthMs ?? 60000));
    else this.schedule((this.failed?.next ?? Date.now() + (this.deps.retryMs ?? 5000)) - Date.now());
  }

  /**
   * Records why the core is down and when to try again: transient failures back off from retryMs, doubling up to
   * maxRetryMs; a permanent one (an OS policy block, a missing file, a pin mismatch) waits permanentRetryMs, so a
   * blocked launch is not repeated every few seconds. The ledger gets one entry per distinct failure.
   */
  private noteFailure(value: CoreFailure) {
    const signature = JSON.stringify(failureDetail(value));
    const attempts = (this.failed?.attempts ?? 0) + 1;
    const base = this.deps.retryMs ?? 5000;
    const delay = value.permanent ? this.deps.permanentRetryMs ?? 900_000 : Math.min(base * 2 ** Math.min(attempts - 1, 16), Math.max(base, this.deps.maxRetryMs ?? 300_000));
    const repeated = this.failed?.signature === signature;
    this.failed = { failure: value, since: repeated ? this.failed!.since : Date.now(), attempts, signature, next: Date.now() + delay };
    if (!repeated) this.log('network.kernel_unavailable', failureDetail(value), 'warning');
  }

  private schedule(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => { if (this.needed) void this.run(); else this.asleep = true; }, ms);
    this.timer.unref();
  }

  /** There is something new: a round now, or one more as soon as the present one is through. A core that is down has a time of its own for its next try. */
  private soon(): void {
    if (this.pending) this.again = true;
    else if (this.core && !this.controller.signal.aborted) this.schedule(0);
  }

  private log(action: string, detail: PoolEvent['detail'], status: PoolEvent['status'] = 'info') { this.deps.log?.({ action, detail, status }); }

  /**
   * Reads the sources whose turn it is, and the round goes on when the person's own subscriptions are there. Lists for
   * everybody are twenty files of strangers, and no account has a use for them: they are read behind the round, unless
   * there is nothing else or somebody asked for them (#325).
   */
  private async refresh(): Promise<void> {
    if (!this.needed) return;
    const { asked } = this, { subscriptions, publicLists = [] } = this.settings, theirs = new Set(publicLists.map(({ url }) => url));
    this.asked = false;
    const own = subscriptions.flatMap((url, index): Source[] => theirs.has(url) ? [] : [{ turn: url, url, which: { subscription: index + 1 }, read: () => this.readFeed(url) }]);
    const lists = publicLists.map((list, index): Source => ({ turn: JSON.stringify(list), url: list.url, which: { publicList: index + 1 }, read: () => this.readPublic(list) }));
    this.feeds.keep(this.sources());
    this.turns.keep([...own, ...lists].map(({ turn }) => turn));
    // As long as there is no node at all each round tries them all; it is these rounds that come later and later then.
    const all = asked || !this.nodeSet().length;
    const read = (sources: Source[]) => sources.filter(({ turn }) => all || this.turns.due(turn, this.refreshMs)).map(source => this.turns.take(source.turn, () => this.readFrom(source)));
    const behind = read(lists);
    if (behind.length) {
      const reading: Promise<void> = Promise.all([this.lists, ...behind]).then(() => { if (this.lists === reading) this.lists = undefined; this.soon(); });
      this.lists = reading;
      this.coming = true;
    }
    await Promise.all(read(own));
    if (asked || !this.nodeSet().length) await this.lists;
  }

  /** Reads one source and keeps what it has. */
  private async readFrom({ url, which, read }: Source): Promise<boolean> {
    try {
      const feed = await read();
      // Removed while it was read.
      if (!this.sources().includes(url)) return true;
      const missing = this.feeds.put(url, feed, this.settings.resolvers);
      if (missing) this.log('network.resolver_required', { ...which, hosts: missing, hint: 'docs/managed-pool.md#node-host-resolvers' }, 'warning');
      // What did not come is asked for again soon (#359).
      return !feed.missed;
    } catch {
      if (!this.controller.signal.aborted) this.log('network.subscription_failed', which, 'warning');
      return false;
    }
  }

  private prepareDirectory(): Promise<void> {
    return this.prepared ??= this.openDirectory().catch(error => { this.prepared = undefined; throw error; });
  }

  private async openDirectory(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    // One Waymark has this folder, so another one here is of a run that was ended by force (#335).
    for (const name of await readdir(this.root)) if (/^run-[A-Za-z0-9]{6}$/.test(name)) await rm(join(this.root, name), { recursive: true, force: true }).catch(() => undefined);
    this.workDir = await mkdtemp(join(this.root, 'run-'));
    await this.choices.load(profile => this.loose(profile));
  }

  private allocate(): Promise<void> {
    const next = this.allocation.then(async () => {
      const missing = [...this.selectors.keys()].filter(profile => !this.listeners.some(item => item.profile === profile));
      const own = this.controlPort ? 0 : 1 + (this.deps.exits ? SURVEY_PORTS : 0), ports = missing.length + own ? await loopbackPorts(missing.length + own) : [];
      if (own) {
        [this.controlPort, ...this.surveyPorts] = ports.splice(0, own);
        for (const port of [this.controlPort, ...this.surveyPorts]) ownLoopbackPort(port);
      }
      for (const [index, profile] of missing.entries()) {
        const selector = this.selectors.get(profile);
        if (selector === undefined) continue;
        this.ownPorts.set(profile, ownLoopbackPort(ports[index]));
        this.listeners.push({ profile, selector, port: ports[index] });
      }
    });
    this.allocation = next.catch(() => undefined);
    return next;
  }

  private async reconcile() {
    const signal = this.controller.signal;
    signal.throwIfAborted();
    await this.prepareDirectory();
    await this.refresh();
    // Whatever was new until here, this round has it.
    this.again = false;
    const nodes = this.nodeSet(), coming = this.lists !== undefined;
    if (!nodes.length && !this.ownLine) throw new CoreError(failure({ stage: 'nodes', cause: 'unavailable', permanent: false }));
    await this.allocate();
    try {
      this.launch ??= this.deps.launch ?? await this.coreLauncher(signal);
      signal.throwIfAborted();
      await this.apply(nodes, coming, signal);
    } catch (error) {
      // Re-check the installed or approved binary on the next attempt (it may have been replaced or remediated).
      if (!this.deps.launch && !this.core) this.launch = undefined;
      throw error;
    }
  }

  private coreLauncher(signal: AbortSignal): Promise<LaunchCore> | LaunchCore {
    const { binary, timeoutSeconds, ...sources } = this.settings.core ?? {};
    if (binary) return startMihomo(binary.path, { sha256: binary.sha256 });
    return installMihomo(this.root, { ...sources, signal, ...(timeoutSeconds ? { timeoutMs: timeoutSeconds * 1000 } : {}) }).then(path => startMihomo(path));
  }

  private nodeSet() { return this.catalog.nodes(this.appliedNodes, this.sources(), this.refreshMs); }

  private resolvers(nodes: PoolNode[]) {
    const plan = resolverPlan(nodes, this.settings.resolvers, this.settings.subscriptions);
    const signature = JSON.stringify(plan.conflicts);
    if (plan.conflicts.length && signature !== this.planSignature) {
      for (const conflict of plan.conflicts) this.log('network.resolver_conflict', { ...conflict, hint: 'docs/managed-pool.md#node-host-resolvers' }, 'warning');
    }
    this.planSignature = signature;
    // Conflicts describe the incoming feeds, even before the core accepts the new policy.
    this.plan = plan;
    return plan;
  }

  /** `coming`: more of them are on their way. */
  private async apply(nodes: PoolNode[], coming: boolean, signal: AbortSignal) {
    this.coming = coming;
    const plan = this.resolvers(nodes);
    const adaptive = await this.adaptive.adapt(plan, signal);
    signal.throwIfAborted();
    const routes = new RoadPlan(this.settings, await this.adapters(), this.deps, this.jobs.gate, core => core !== this.core || signal.aborted);
    if (routes.signature !== this.routes.signature) {
      // A refused reload must not keep serving an obsolete road. Pins survive, probes and connections do not.
      await this.stopCore();
      this.routes = routes;
      this.scanFrom = 0;
    }
    await this.routes.allocate(this.listeners);
    const config = coreConfig({ control: this.controlPort, secret: this.secret, listeners: this.listeners, survey: this.surveyPorts, dns: plan.dns, plan: this.routes });
    const serving = this.listeners.map(item => item.profile);
    if (!this.core || this.applied !== config.full(nodes)) {
      const taken = await this.load(config, nodes, signal);
      if (!taken) return;
      const before = new Map(this.active);
      this.loads++;
      this.active.clear();
      this.applied = config.full(taken);
      this.hold(taken);
      await this.restore(before, this.core);
      this.served = new Set(serving);
      this.catalog.keep(taken);
    }
    if ((adaptive?.reducedHosts ?? 0) !== (this.dnsStatus?.reducedHosts ?? 0)) {
      this.log('network.resolver_adapted', { reducedHosts: adaptive?.reducedHosts ?? 0 });
    }
    this.dnsStatus = adaptive;
    if (this.core) await this.assign(this.core);
  }

  private async startCore(config: ReturnType<typeof coreConfig>, signal: AbortSignal): Promise<Core> {
    const cwd = this.workDir!, file = join(cwd, 'config.yaml');
    this.served.clear();
    await atomicWrite(file, config.bare());
    return await this.launch!({ cwd, file, port: this.controlPort, listenerPorts: this.listeners.map(l => l.port), secret: this.secret, signal, crashed: () => {
      this.core = undefined;
      this.active.clear();
      this.served.clear();
      if (signal.aborted) return;
      this.log('network.kernel_exited', {}, 'warning');
      this.catalog.crashed(this.appliedNodes, this.refreshMs);
      this.schedule(this.deps.retryMs ?? 1000);
    } });
  }

  /**
   * Gives the core its nodes, and returns those it took. One that it will not have is left out and the others serve, also
   * where it does not say which one it is (#320). Where it refuses all of them although each is good, or does not answer,
   * the person's own nodes go on without the lists that anybody can write. A core that has none of the new nodes keeps
   * the ones it has, or stops where there are none.
   */
  private async load(config: ReturnType<typeof coreConfig>, nodes: PoolNode[], signal: AbortSignal): Promise<PoolNode[] | undefined> {
    const started = !this.core, core = this.core ??= await this.startCore(config, signal);
    const verdict = await this.catalog.load(core, config, nodes, this.refreshMs);
    if (verdict.taken) return verdict.taken;
    this.log('network.config_rejected', {}, 'warning');
    // Without an answer it may still take them in a while, and every port would be closed without a word.
    if (started || !verdict.refused) {
      if (this.core === core) { this.core = undefined; this.active.clear(); this.served.clear(); }
      await core.stop();
      throw new CoreError(failure({ stage: 'reconcile', cause: 'unknown', permanent: false }));
    }
    if (this.appliedNodes.length) await this.assign(core);
    return undefined;
  }


  /** Puts every profile back on the node it had, before the check of all nodes: a reload elsewhere must not cut its connections off. */
  private async restore(before: ReadonlyMap<string, string>, core: Core | undefined): Promise<void> {
    const known = new Set(this.appliedNodes.map(node => node.id));
    await Promise.all([...before].map(async ([profile, id]) => {
      if (core && known.has(id) && this.listeners.some(item => item.profile === profile)) await this.point(profile, id, core);
    }));
  }


  /** The node a profile belongs on, and those it may have instead when that one does not answer. */
  private seat({ profile, selector }: Listener) {
    const nodes = this.appliedNodes, pin = this.pins[profile], avoid = this.avoid.get(profile), wanted = regionOfSelector(selector), loose = this.loose(profile), open = this.matching(selector === 'public' ? 'public' : 'auto', loose, nodes);
    // From a time when the profile kept no sign-ins: that is not where the account is.
    const old = pin && !loose && (pin.shared || nodes.some(node => node.shared && node.id === pin.id)) ? undefined : pin;
    const any = selector === 'auto' || selector === 'public', named = any || wanted ? undefined : open.find(node => node.name === selector);
    const pinned = old && (open.find(node => node.id === old.id) ?? open.find(node => !node.shared && nameKey(node.name) === (old.key ?? old.id)));
    // An account stays where it is, also when its node turns out to be elsewhere. Without sign-ins, a region means the region.
    const strayed = loose && pinned && wanted && this.regionOf(pinned) !== wanted;
    const preferred = [old ? strayed ? undefined : pinned : named].find(node => node?.id !== avoid);
    const region = (preferred && this.regionOf(preferred)) ?? old?.region ?? (named && this.regionOf(named));
    // The region is what was asked for, so any node in it will do, whatever failover says. And "auto" is any node, for whoever has nothing to lose by another address (#326).
    const others = wanted ? this.matching(selector, loose, nodes)
      : any && (!old || loose) || !old && avoid ? open
      : this.settings.failover === 'same-region' && region ? open.filter(node => this.regionOf(node) === region) : [];
    return { old, named, preferred, region, others: others.filter(node => node.id !== avoid && node !== preferred) };
  }

  /** Whether there is something to choose from among nodes that are being checked, or nothing left to wait for. */
  private enough(nodes: PoolNode[], since: number, profile: string): boolean {
    const checked = nodes.filter(node => (this.routes.health(profile).of(node.id)?.at ?? -1) >= since), taken = this.occupied(profile);
    return checked.length === nodes.length || this.routes.health(profile).fastest(checked).filter(node => !taken.has(node)).length >= CHOICE;
  }

  private get unasked(): PoolNode[] { return this.appliedNodes.filter(node => !((this.health.of(node.id)?.at ?? -1) >= this.scanFrom)); }

  /** Asks every node once after each reading of the lists, behind whoever needs one. More often only those in use are asked: a provider may take a check of everything each minute for abuse. */
  private sweep(core: Core): void {
    if (this.scan || !this.needed || this.routes.road().unavailable) return;
    if (Date.now() - this.scanFrom >= this.refreshMs) this.scanFrom = Date.now();
    const nodes = this.unasked;
    if (nodes.length) this.scan = this.checkAll(nodes, core).finally(() => { this.scan = undefined; });
  }

  private async checkAll(nodes: PoolNode[], core: Core): Promise<void> {
    await this.health.measure(nodes, core, () => this.needed);
    if (core !== this.core || this.controller.signal.aborted) return;
    const asked = this.appliedNodes.filter(node => this.health.of(node.id)), healthy = new Set(this.health.fastest(asked).map(node => node.id));
    this.adaptive.observe(asked, healthy);
    this.suggested = this.feeds.suggestions(this.settings, asked.filter(node => !healthy.has(node.id)));
    // Lists that came while this went on brought others, and somebody without a node may have a use for one now.
    if (this.unasked.length || this.listeners.some(({ profile }) => this.serves(profile) && (this.active.get(profile) ?? CLOSED) === CLOSED)) this.soon();
    this.look(core);
  }

  /** Asks the nodes that answer where they leave, behind everything else (#323). What it finds may change who fits where. */
  private look(core: Core): void {
    const { exits, echo = (port: number, stop: AbortSignal) => idleEcho({ proxy: `http://127.0.0.1:${port}` }, 8000, stop) } = this.deps;
    // Whoever wants no service asked where the profiles leave means the nodes too.
    if (!this.settings.checkEgress || !this.needed) return;
    const nodes = exits && !this.looking ? unseen(this.health.fastest(this.appliedNodes), exits) : [], over = () => core !== this.core || this.controller.signal.aborted;
    if (!nodes.length) return;
    this.looking = survey(nodes, core, this.surveyPorts.map(port => { const read = echo(port, this.controller.signal); return (url: string) => this.jobs.gate.run(() => read(url)); }), exits!, over, () => this.needed)
      .then(found => { if (found && !over()) this.soon(); }).finally(() => { this.looking = undefined; });
  }

  /**
   * Everybody gets a node, or another where theirs does not answer. The round waits for the accounts. Those without
   * sign-ins follow behind it, each by itself, however many dead nodes of strangers are asked for them (#325).
   */
  private async assign(core: Core): Promise<void> {
    this.sweep(core);
    const names = this.listeners.map(({ profile }) => profile).filter(profile => this.serves(profile));
    // What is being given at this moment may be of before the last config, so everybody is looked at once more.
    const again = async (profile: string) => { await this.seating.get(profile)?.catch(() => undefined); await this.seated(profile); };
    await Promise.all(names.filter(profile => !this.loose(profile)).map(again));
    for (const profile of names) {
      if (!this.loose(profile) || this.promised && !this.active.has(profile)) continue;
      void again(profile).catch(error => this.log('network.reconcile_failed', failureDetail(describeFailure(error)), 'warning'));
    }
  }

  private seated(profile: string): Promise<void> {
    const going = this.seating.get(profile);
    if (going) return going;
    const seating = this.giveSeat(profile).finally(() => { this.seating.delete(profile); });
    this.seating.set(profile, seating);
    return seating;
  }

  private async giveSeat(profile: string): Promise<void> {
    for (let done = false; !done;) {
      await this.evict(profile);
      const core = this.core, listener = this.listeners.find(item => item.profile === profile), since = Date.now();
      if (!core || !listener) return;
      if (listener.selector === 'none') {
        await this.point(profile, ownLine.id, core);
        this.moving.delete(profile);
        return;
      }
      const { selector } = listener, loose = this.loose(profile), { preferred, others } = this.seat(listener);
      const health = this.routes.health(profile);
      if (this.routes.road(profile).unavailable && !this.routes.alternatives(profile).length) { await this.shut(profile, core); return; }
      if (preferred) await health.measure([preferred], core);
      if (!preferred || !health.fastest([preferred]).length) await health.until(health.likely(others), core, () => this.enough(others, since, profile));
      if (core !== this.core || this.controller.signal.aborted || !this.serves(profile) || !this.listeners.includes(listener)) return;
      // It was given another choice while its nodes were asked, or keeps sign-ins by now: others are to be asked then.
      const same = () => listener.selector === selector && this.loose(profile) === loose;
      if (same()) await this.settle(listener, core, since);
      done = same();
    }
  }

  /** Puts a profile on its node, or on the best of those that have answered since. One failed check must not unpin the present exit: without another one it keeps that route, or a closed port where the node is gone. */
  private async settle(listener: Listener, core: Core, since: number): Promise<void> {
    const health = this.routes.health(listener.profile);
    const { profile, selector } = listener, { old, named, preferred, region, others } = this.seat(listener), taken = this.occupied(), usable = health.fastest(others, since);
    let chosen = preferred && health.fastest([preferred]).length ? preferred : old && !this.loose(profile) && !this.routes.legacy ? undefined : usable.find(node => !taken.has(node)) ?? usable[0];
    if (!chosen && this.settings.rules?.length) {
      chosen = await fallbackNode(this.routes, core, profile, preferred ? [preferred] : old && !this.loose(profile) ? [] : others);
      if (this.core !== core || !this.serves(profile) || selector !== listener.selector) return;
    }
    const next = chosen ?? (this.routes.legacy ? preferred : undefined);
    if (next && old?.id !== next.id && !this.choices.admitted.has(profile) && this.full(profile, next.id)) {
      const first = !this.choices.denied.has(profile);
      this.choices.denied.set(profile, next.id);
      await this.shut(profile, core);
      if (first) await this.choices.save();
      return;
    }
    this.choices.denied.delete(profile);
    const change = chosen && old?.id !== chosen.id ? chosen : undefined;
    const done = change ? await this.take(profile, selector, change, core)
      : this.active.get(profile) === (next?.id ?? CLOSED) || (next ? await this.select(profile, next, core) : await this.shut(profile, core));
    // Given another choice while this one was being made: that one decides, and pins.
    if (!done || listener.selector !== selector || !this.listeners.includes(listener)) return;
    this.moving.delete(profile);
    if (chosen) this.avoid.delete(profile);
    if (!change) return;
    const before = old?.id ?? named?.id;
    this.log(before && before !== change.id ? 'network.node_changed' : 'network.node_assigned', { profile, ...(before ? { from: before } : {}), to: change.id, ...(region ? { region } : {}) });
    await this.choices.save();
  }

  private take(profile: string, selector: string, node: PoolNode, core: Core): Promise<boolean> {
    return this.choices.take(profile, selector, node, this.regionOf(node), () => this.select(profile, node, core));
  }

  private full(profile: string, id: string) {
    const limit = this.settings.maxProfilesPerExit ?? 1;
    const exit = (node: string) => this.deps.exits?.of(node)?.exit ?? node;
    const names = [...this.selectors.keys()].filter(name => name !== profile && this.pins[name] && exit(this.pins[name].id) === exit(id));
    if (names.length >= limit) return exitInUse(profile, exit(id), names, limit);
  }

  /** The nodes others leave through, and those that leave from the same address as one of them: to a site that is one visitor. */
  private occupied(except?: string) {
    const taken = new Set<string>(), exitOf = (id: string) => this.deps.exits?.of(id)?.exit ?? id;
    const add = (id: string) => { taken.add(id).add(exitOf(id)); };
    for (const { profile } of this.listeners) if (profile !== except && this.pins[profile]) add(this.pins[profile].id);
    return { add, has: (node: PoolNode) => taken.has(node.id) || taken.has(exitOf(node.id)) };
  }

  /** Points a profile's port at a node. Connections still open through the old one are closed, or pages would go on using it. */
  private async select(profile: string, node: PoolNode, core: Core): Promise<boolean> {
    const choice = this.selectors.get(profile);
    if (!await this.point(profile, node.id, core)) return false;
    // Another choice came meanwhile, and that one is still to be met.
    if (this.selectors.get(profile) === choice) this.moving.delete(profile);
    this.noteExit(profile, node.id, this.regionOf(node));
    return true;
  }

  /** No node: the port refuses what a page asks for. */
  private shut(profile: string, core: Core): Promise<boolean> { return this.point(profile, CLOSED, core); }

  /** An account on a node that anybody can offer: the profile kept no sign-ins when it came there (#321). Its port closes before anything else happens, and then it waits for a node like one that has none yet. */
  private async evict(profile: string): Promise<void> {
    if (!this.core || !this.unfit(profile, this.active.get(profile))) return;
    delete this.pins[profile];
    if (await this.shut(profile, this.core) && this.active.get(profile) === CLOSED) this.active.delete(profile);
  }

  /** One after the other for each profile, so that what is noted here is what the core was told last. */
  private point(profile: string, id: string, core: Core): Promise<boolean> {
    const told = (this.pointing.get(profile) ?? Promise.resolve()).then(async () => {
      if (this.unfit(profile, id) || !await this.tellPort(profile, id, core)) return false;
      // It went to rest, or became an account, while the core was told.
      if (!this.unfit(profile, id)) return true;
      await this.tellPort(profile, CLOSED, core);
      return false;
    });
    this.pointing.set(profile, told);
    return told;
  }

  private async tellPort(profile: string, id: string, core: Core): Promise<boolean> {
    const from = this.active.get(profile), { loads } = this;
    if (from !== id && !await this.routes.point(core, profile, id)) return false;
    // The core got another config while it answered, and that one may have closed the port again.
    if (loads !== this.loads) return await this.tellPort(profile, id, core);
    this.active.set(profile, id);
    if (from && from !== id) this.traffic.reset(profile);
    if (from && from !== id && from !== CLOSED) await dropConnections(core, `wm-${profile}`);
    return true;
  }

  async close(): Promise<void> {
    this.controller.abort();
    await this.ingress.close();
    this.routes.dispose();
    await this.usage.flush();
    clearTimeout(this.timer);
    await this.pending;
    await Promise.allSettled([this.jobs.settled(), this.scan, this.looking, ...this.seating.values(), ...this.resting.values()]);
    await this.choices.settled();
    clearTimeout(this.timer);
    await this.core?.stop();
    this.core = undefined;
    if (this.workDir) await rm(this.workDir, { recursive: true, force: true });
  }
}
