import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { resolve } from 'node:path';
import { z } from 'zod';
import { isVisitorName } from '../../core/collectOptions.js';
import { networkSettings, type NetworkOptions, type PublicList } from '../../core/networkSettings.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { revealSettings, saveSettings } from '../../core/secrets/settingsSecrets.js';
import { appliedSettingsFiles, settingsWriteTarget } from '../../core/settingsProvenance.js';
import { profileVisible, assertProfileAccess, restrictedPrincipal } from '../../core/auth/access.js';
import { refusal, usage, WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE, keepsNoSignIns, profileSettings } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';
import { updateProfile, type UpdateRequest } from '../session/ProfileUpdate.js';
import { setDirectHosts } from './directHosts.js';
import { exitsOf } from './exits.js';
import { carrier, roadOf } from './roads.js';
import { rulesAction, rulesView, trafficView } from './policyActions.js';
import type { NodeView } from './Pool.js';
import { sharedExits } from './sharedExits.js';
import { distinctNodes, ownNodes, pastedNodes } from './subscriptions.js';

/** What the proxy pool can be asked, the same for MCP, HTTP and the console: one entry here is one thing all three can do. */
export const NETWORK_ACTIONS = ['status', 'nodes', 'add', 'remove', 'refresh', 'test', 'assign', 'rotate', 'settings', 'proxy', 'revoke', 'rules'] as const;
export const networkShape = {
  action: z.enum(NETWORK_ACTIONS).optional(),
  op: z.enum(['get', 'set', 'test', 'explain']).optional(),
  purpose: z.enum(['browser', 'download']).optional(),
  rules: z.array(z.unknown()).optional().describe('Ordered {name,enabled?,when?,underlay,fallback?,limit?} rules.'),
  hops: z.record(z.string(), z.unknown()).optional(),
  days: z.number().int().positive().optional(),
  trafficDays: z.number().int().positive().optional(),
  anonymous: z.boolean().optional().describe('proxy: any existing anonymous pool profile.'),
  maxProfilesPerExit: z.number().int().positive().optional(),
  sharingPurpose: z.string().trim().min(1).optional(),
  lease: z.string().uuid().optional(),
  ttlSeconds: z.number().int().positive().refine(seconds => Number.isSafeInteger(seconds * 1000 + Date.now()) && Number.isFinite(new Date(Date.now() + seconds * 1000).getTime())).optional(),
  url: z.string().min(1).max(4096).optional().describe('add: a subscription address (Clash YAML, or share links as text or Base64).'),
  nodes: z.string().min(1).max(200_000).optional().describe('add: the nodes: share links of any protocol, one per line, or a Clash proxies list.'),
  insecure: z.boolean().optional().describe('add: also nodes whose certificate nobody checks, if the person knows them.'),
  public: z.boolean().optional().describe('add: the address is a list that anybody can read, not a subscription of the person. Its nodes serve only profiles without sign-ins. A page or RSS feed that names new lists every day works too.'),
  latest: z.number().int().min(1).optional().describe('add: of a page that names lists, how many are read, the newest first. Default 20.'),
  subscription: z.number().int().min(1).optional().describe('remove: its number in status. nodes: only those of this one.'),
  publicList: z.number().int().min(1).optional().describe('The same for a public list.'),
  profile: z.string().min(1).max(32).optional().describe('assign, rotate: the browser profile. A new name makes a new profile.'),
  node: z.string().min(1).max(160).optional().describe('assign: none (managed without a node), auto, region:US, public (a node of a public list), a node name, or direct / system to leave the pool. test, remove: one node by name.'),
  region: z.string().max(12).optional().describe('nodes, test: only this region, such as US.'),
  query: z.string().max(80).optional().describe('nodes: part of the name.'),
  alive: z.boolean().optional().describe('nodes: only those that answered their last check.'),
  limit: z.number().int().min(1).optional(),
  testConcurrency: z.number().int().positive().optional(),
  underlay: z.string().nullable().optional().describe('settings: system, direct, or interface:<name>. Include profile for an override; null clears it.'),
  failover: z.enum(['off', 'same-region']).optional(),
  refreshMinutes: z.number().int().min(1).max(10080).optional(),
  directHosts: z.array(z.string().max(253)).optional().describe('settings: hosts that go around the proxy in every profile.')
};
const requestSchema = z.strictObject(networkShape);
export type NetworkRequest = z.infer<typeof requestSchema>;

function poolOf(s: RuntimeState) {
  if (s.shards?.isEnabled()) throw usage('With engine shards the proxy pool changes at a restart.');
  if (!s.pool) throw usage('This Waymark has no managed proxy pool.');
  return s.pool;
}

/** The provider as its owner knows it; the rest of the address is the key to the account and may start in the host name. */
const providerOf = (url: string) => { const { hostname } = new URL(url), labels = hostname.split('.'); return isIP(hostname.replace(/^\[|\]$/g, '')) ? hostname : labels.length > 2 ? `…${labels.slice(-2).join('.')}` : labels.join('.'); };

function status(s: RuntimeState) {
  const pool = poolOf(s), settings = s.config.network ?? networkSettings(undefined);
  const nodes = pool.nodes(), book = exitsOf(s.config), shared = book && sharedExits(s.config, book);
  const profiles = [...profileSettings(s.config).profiles.values()].filter(({ name }) => profileVisible(name)).map(({ name, label, proxy }) => {
    const selector = proxy?.kind === 'pool' ? proxy.selector : undefined;
    const exit = selector === undefined ? undefined : nodes.find(node => node.usedBy.includes(name));
    const observed = exit && !restrictedPrincipal() && settings.checkEgress ? book?.observedNode(exit.id) : undefined;
    return { profile: name, ...(label ? { label } : {}), route: selector === undefined ? proxy?.kind ?? 'shared' : `pool:${selector}`, ...(pool.rests(name) ? { resting: true } : {}),
      ...(exit ? { node: exit.name, ...(exit.region ? { region: exit.region } : {}), ...(exit.delay !== undefined ? { delay: exit.delay } : {}) } : {}),
      ...(selector !== undefined ? { path: { ...pool.path(name), node: exit?.name, region: exit?.region, exit: observed?.ip, observedAt: observed?.at }, delay: exit && pool.delay(name, exit.id) } : {}),
      ...(shared?.has(name) ? { sharedExit: shared.get(name) } : {}) };
  });
  const own = nodes.filter(node => !node.subscription && !node.publicList).length, alive = nodes.filter(node => typeof node.delay === 'number');
  const exits = alive.flatMap(node => book?.node(node.id)?.exit ?? []), lists = settings.publicLists ?? [];
  return {
    pool: pool.status(), job: pool.jobs?.status(), testConcurrency: settings.testConcurrency, concurrency: pool.jobs?.gate.concurrency, underlay: roadOf(settings),
    subscriptions: settings.subscriptions.map((url, index) => ({ subscription: index + 1, provider: providerOf(url), nodes: nodes.filter(node => node.subscription === index + 1).length })),
    ...(lists.length ? { publicLists: lists.map(({ url, latest }, index) => ({ publicList: index + 1, provider: providerOf(url), nodes: nodes.filter(node => node.publicList === index + 1).length, ...(pool.listsOf(url) ? { lists: pool.listsOf(url) } : {}), ...(latest ? { latest } : {}) })) } : {}),
    configured: !emptyPool(settings),
    ownNodes: own, nodes: nodes.length, alive: alive.length,
    // To a site a node is the address it leaves from. Known of those that were measured.
    ...(exits.length ? { exits: { nodes: exits.length, addresses: new Set(exits).size } } : {}),
    regions: countBy(nodes), profiles, failover: settings.failover, refreshMinutes: settings.refreshMinutes,
    ...(restrictedPrincipal() ? {} : { directHosts: profileSettings(s.config).directHosts })
  };
}

const emptyPool = ({ subscriptions, publicLists, nodes }: NetworkOptions) => !subscriptions.length && !publicLists?.length && !nodes?.length;

function countBy(nodes: NodeView[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { region = '?' } of nodes) counts[region] = (counts[region] ?? 0) + 1;
  return counts;
}

function pick(nodes: NodeView[], { region, query, alive, subscription, publicList, node }: NetworkRequest): NodeView[] {
  return nodes.filter(item => (!region || item.region === region.toUpperCase()) && (!query || item.name.toLowerCase().includes(query.toLowerCase())) &&
    (!alive || typeof item.delay === 'number') && (!subscription || item.subscription === subscription) && (!publicList || item.publicList === publicList) && (!node || item.name === node));
}

/** Fastest first, then those not checked yet, then those that do not answer. */
const rank = ({ delay }: NodeView) => delay === null ? Infinity : delay ?? 1e6;
function listed(s: RuntimeState, request: NetworkRequest) {
  const found = pick(poolOf(s).nodes(request.profile), request).sort((a, b) => rank(a) - rank(b)), limit = request.limit ?? 50;
  return { total: found.length, nodes: found.slice(0, limit).map(({ id: _id, usedBy, ...node }) => ({ ...node, usedBy: usedBy.filter(profileVisible) })), ...(found.length > limit ? { more: found.length - limit } : {}) };
}

/**
 * Writes `network` to the settings file, sealed like an address typed there by hand, and gives it to the running pool.
 * The file is read again first, so that what someone edited meanwhile is kept.
 */
async function change(s: RuntimeState, edit: (network: Record<string, unknown>) => void, refresh: boolean): Promise<void> {
  const pool = poolOf(s), file = settingsWriteTarget(s.config), secrets = secretsOf(s.config);
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown> : {};
  const revealed = revealSettings(() => secrets, data, file);
  // `network` of this file replaces that of an earlier one as a whole, so what an earlier one says is carried over.
  const network = { ...((revealed.network ?? earlierNetwork(s, file)) as Record<string, unknown> | undefined) };
  edit(network);
  let next: NetworkOptions;
  try { next = networkSettings(network); }
  catch (error) { if (error instanceof WaymarkError) throw error; throw usage(error instanceof Error ? error.message : 'Invalid network settings.'); }
  saveSettings(secrets, file, { ...revealed, network });
  s.config.network = next;
  await pool.configure(next, refresh);
}

function earlierNetwork(s: RuntimeState, target: string): unknown {
  for (const file of appliedSettingsFiles(s.config).reverse()) {
    if (resolve(file) === resolve(target) || !existsSync(file)) continue;
    const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (data.network !== undefined) return revealSettings(() => secretsOf(s.config), data, file).network;
  }
  return undefined;
}

const listOf = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Lists of the settings as they are written there: an address alone, or with its options. */
const publicOf = (value: unknown): PublicList[] => networkSettings({ publicLists: Array.isArray(value) ? value : [] }).publicLists ?? [];

/**
 * A subscription, or a list for everybody: said by the person, or shown by an address that only names lists. One that has
 * nodes and yet was no subscription a moment ago may be one all the same, whose provider stumbled or has moved. Taken for
 * a list for everybody it would serve no account, and what is in it would be kept in the open.
 */
async function addFeed(s: RuntimeState, href: string, list: Omit<PublicList, 'url'> | undefined) {
  const pool = poolOf(s), own = list ? undefined : await pool.readFeed(href).catch(() => undefined);
  if (own) {
    await change(s, network => { network.subscriptions = [...listOf(network.subscriptions), href]; }, true);
    return { added: own.nodes.length };
  }
  const entry = { url: href, ...list };
  const found = await pool.readPublic(entry).catch(() => { throw refusal('feed-unreadable', 'The address could not be read, or it has no node Waymark supports and names no list that has one. Nothing was saved.'); });
  if (!list && !found.lists) throw refusal('feed-not-public', 'The address has nodes, but it could not be read as a subscription: it answered only the second time, or it leads on to another address. Nothing was saved. Try again, with the address it leads to. Only if anybody can read it, pass public: true.', { action: 'add', public: true, url: 'https://…' });
  await change(s, network => { network.publicLists = [...publicOf(network.publicLists), entry]; }, true);
  return { added: distinctNodes(found.nodes).length, publicList: s.config.network!.publicLists!.length, ...(found.lists ? { lists: found.lists } : {}),
    note: 'Anybody can read this list, and whoever runs a node sees where the traffic goes. Its nodes serve only profiles that keep no sign-ins (cookies.anonymous).' };
}

const RISK = 'Its link says that nobody checks the certificate of its server, so whoever is on the way to it can read what goes there. Pass insecure: true if you know this server.';
/** Which of the pasted nodes go in, and what is to be said about the others and about what a link asked for in vain (#391). */
function sorted(text: string, regions: Record<string, string> | undefined, insecure: boolean | undefined) {
  const found = pastedNodes(text, regions);
  if (!found.length) throw refusal('nodes-unreadable', 'No node was recognised. Use share links, one per line, or a Clash proxies list.');
  const against = ({ node, ignored }: typeof found[number]) => ignored.includes('encryption') ? { reason: 'encryption', why: 'The core does not know this kind of VLESS encryption, so the node could never connect.' }
    : node.proxy['skip-cert-verify'] && !insecure ? { reason: 'certificate', why: RISK } : undefined;
  const taken = found.filter(item => !against(item)), leftOut = found.flatMap(item => { const why = against(item); return why ? [{ node: item.node.name, ...why }] : []; });
  const next = leftOut.some(({ reason }) => reason === 'certificate') ? { action: 'add', nodes: '…', insecure: true } : undefined;
  if (!taken.length) throw new WaymarkError('USAGE', `${leftOut.map(({ node, why }) => `"${node}" was not added. ${why}`).join(' ')} Nothing was saved.`,
    { reason: next ? 'node-certificate' : 'node-encryption', nodes: leftOut.map(({ node }) => node), ...(next ? { example: next } : {}) });
  const ignored = taken.filter(item => item.ignored.length).map(({ node, ignored: options }) => ({ node: node.name, options }));
  return { taken: taken.map(({ node }) => node), said: { ...(leftOut.length ? { leftOut } : {}), ...(ignored.length ? { ignored, note: 'Waymark has no use for the options under "ignored". If one of these nodes does not answer a test, that is the likely reason.' } : {}), ...(next ? { next } : {}) } };
}

async function add(s: RuntimeState, { url, nodes, latest, public: everybodys, insecure }: NetworkRequest) {
  if (Boolean(url) === Boolean(nodes)) throw usage('Pass url (a subscription) or nodes (share links), one of the two.', { action: 'add', url: 'https://provider.example/sub?token=…' });
  if (url && insecure) throw usage('insecure is about nodes that you paste. The certificates of a feed are always checked: whoever writes it decides which servers are in it.', { action: 'add', nodes: 'anytls://…', insecure: true });
  if (url) {
    let href: string;
    try { href = networkSettings({ subscriptions: [url.trim()] }).subscriptions[0]; }
    catch { throw refusal('feed-address', 'A subscription is an http(s) address without a user name or #. Pass a single proxy such as http://user:password@host:port as nodes.'); }
    const { subscriptions = [], publicLists = [] } = s.config.network ?? {};
    if (subscriptions.includes(href) || publicLists.some(list => list.url === href)) throw refusal('feed-known', 'This address is in the pool already.');
    return { ...await addFeed(s, href, everybodys || latest ? { ...(latest ? { latest } : {}) } : undefined), ...status(s) };
  }
  // These would serve the accounts, which is not what was asked for.
  if (everybodys || latest) throw usage('A public list is an address: pass url. Nodes that are pasted count as your own, and accounts may use them.', { action: 'add', public: true, url: 'https://…' });
  const { taken, said } = sorted(nodes!, s.config.network?.nodeRegions, insecure);
  // Kept as Clash proxies, whatever they were pasted as, one entry per node so that each can be removed.
  const texts = taken.map(node => JSON.stringify([{ ...node.proxy, name: node.name, ...(node.region ? { region: node.region } : {}) }]));
  await change(s, network => { network.nodes = [...new Set([...listOf(network.nodes), ...texts])]; }, false);
  return { added: taken.length, ...said, ...status(s) };
}

async function remove(s: RuntimeState, { subscription, publicList, node }: NetworkRequest) {
  if ([subscription, publicList, node].filter(item => item !== undefined).length !== 1) throw usage('Pass subscription or publicList (its number in status) or node (the name of one you added yourself).', { action: 'remove', subscription: 1 });
  const { subscriptions = [], publicLists = [], nodes = [] } = s.config.network ?? {};
  const named = (text: string) => ownNodes(text).some(item => item.name === node);
  if (subscription !== undefined && subscription > subscriptions.length) throw usage(`There is no subscription ${subscription}.`);
  if (publicList !== undefined && publicList > publicLists.length) throw usage(`There is no public list ${publicList}.`);
  if (node !== undefined && !nodes.some(named)) throw usage(`"${node}" is not a node you added yourself. Nodes of a subscription come and go with it.`);
  const left = subscriptions.length + publicLists.length + nodes.length - (node === undefined ? 1 : nodes.filter(named).length);
  // Whoever asked for public nodes keeps no sign-ins and lives with whatever lists there are; those that Waymark collects with get another way at their next use, and a person knows of none of them.
  const users = [...profileSettings(s.config).profiles.values()].filter(({ name, proxy }) => proxy?.kind === 'pool' && !['public', 'none'].includes(proxy.selector) && !(isVisitorName(name) && keepsNoSignIns(s.config, name))).map(({ name }) => name);
  if (!left && users.length) throw refusal('pool-in-use', `Profiles ${users.join(', ')} still leave through the pool, and this would empty it. Assign them something else first.`, { action: 'assign', profile: users[0], node: 'system' });
  await change(s, network => {
    if (node !== undefined) { network.nodes = listOf(network.nodes).filter(text => !named(text)); return; }
    if (publicList !== undefined) { network.publicLists = publicOf(network.publicLists).filter(({ url }) => url !== publicLists[publicList - 1].url); return; }
    const gone = subscriptions[subscription! - 1];
    network.subscriptions = listOf(network.subscriptions).filter(url => new URL(url).href !== gone);
    // Resolvers name their subscription by position, so those behind it move up with it.
    if (Array.isArray(network.resolvers)) {
      network.resolvers = (network.resolvers as Array<{ subscription: number }>).filter(item => item.subscription !== subscription)
        .map(item => item.subscription > subscription! ? { ...item, subscription: item.subscription - 1 } : item);
    }
  }, false);
  return { removed: true, ...status(s) };
}

async function assign(s: RuntimeState, { profile, node }: NetworkRequest, options?: UpdateRequest) {
  if (!profile || !node) throw usage('assign needs profile and node.', { action: 'assign', profile: 'shop-us', node: 'region:US' });
  assertProfileAccess(profile);
  if (profile === DEFAULT_PROFILE) throw refusal('default-profile', 'The default profile follows the shared proxy settings. Make another profile for a node of its own.', { action: 'assign', profile: 'shop-us', node });
  const outside = ['direct', 'system'].includes(node);
  const result = await updateProfile(s, profile, { proxy: outside ? node : `pool:${node}` }, options);
  return { ...result, route: outside ? node : `pool:${node}`, next: `Open a tab with {"profile": "${profile}"} (tabs or windows) and it leaves through this node.` };
}

async function rotate(s: RuntimeState, { profile }: NetworkRequest) {
  if (!profile) throw usage('rotate needs profile.', { action: 'rotate', profile: 'shop-us' });
  assertProfileAccess(profile);
  const pool = poolOf(s), selector = pool.routeOf(profile);
  if (selector === undefined) throw usage(`Profile ${profile} does not leave through the pool.`, { action: 'assign', profile, node: 'auto' });
  if (!['auto', 'public'].includes(selector) && !/^region:/i.test(selector)) throw usage(`Profile ${profile} is fixed to one node. Assign auto or a region to let it rotate.`, { action: 'assign', profile, node: 'auto' });
  if (s.updatingProfiles.has(profile)) throw refusal('profile-busy', 'The profile is being changed. Retry in a moment.');
  s.updatingProfiles.add(profile);
  let exit: Awaited<ReturnType<typeof pool.reroute>>;
  try {
    if (!pool.serves(profile)) await pool.endpoint(profile);
    exit = await pool.reroute(profile, selector, true);
  } finally { s.updatingProfiles.delete(profile); }
  if (!exit) throw refusal('no-other-node', 'No other node answers now. The profile stays on the one it had.');
  return { profile, exit };
}

/** `options` is the person's word from the console, never part of what an agent can ask for. */
export async function networkAction(s: RuntimeState, input: unknown, options?: UpdateRequest): Promise<unknown> {
  const parsed = requestSchema.safeParse(input ?? {});
  if (!parsed.success) throw usage(`Invalid network request: ${parsed.error.issues[0]?.path.join('.') || 'unknown field'}.`);
  const request = parsed.data, action = request.action ?? 'status';
  if (request.profile) assertProfileAccess(request.profile);
  if (action === 'status') return current(s, request.days);
  if (action === 'nodes') return listed(s, request);
  s.assertNotPaused();
  if (action === 'rules') return rulesAction(s, poolOf(s), request, policy => change(s, network => Object.assign(network, policy), false));
  if (action === 'add') return await add(s, request);
  if (action === 'remove') return await remove(s, request);
  if (action === 'assign') return await assign(s, request, options);
  if (action === 'rotate') return await rotate(s, request);
  if (action === 'proxy') return lease(s, request);
  if (action === 'revoke') {
    if (!request.lease) throw usage('revoke needs a lease.');
    return { revoked: await poolOf(s).revoke(request.lease) };
  }
  const direct = action === 'settings' && request.directHosts !== undefined ? await setDirectHosts(s, request.directHosts) : undefined;
  if (direct && request.failover === undefined && request.refreshMinutes === undefined && request.testConcurrency === undefined && request.underlay === undefined) return direct;
  const pool = poolOf(s);
  if (action === 'settings') {
    const { failover, refreshMinutes, testConcurrency } = request;
    const { maxProfilesPerExit, sharingPurpose } = request;
    if (maxProfilesPerExit && maxProfilesPerExit > (s.config.network?.maxProfilesPerExit ?? 1) && !sharingPurpose) throw usage('State a sharingPurpose when increasing the limit.');
    const patch = Object.entries({ failover, refreshMinutes, testConcurrency, maxProfilesPerExit, sharingPurpose, trafficDays: request.trafficDays }).filter(([, v]) => v !== undefined);
    if (!patch.length && request.underlay === undefined) throw usage('Pass network settings.', { action: 'settings', failover: 'same-region' });
    await change(s, network => {
      Object.assign(network, Object.fromEntries(patch));
      if (request.underlay !== undefined) setRoad(network, request.profile, request.underlay);
    }, false);
    return { ...await current(s), ...direct };
  }
  if (!s.config.network || emptyPool(s.config.network)) throw refusal('pool-empty', 'The proxy pool is empty. Add a subscription or nodes first.', { action: 'add', url: 'https://provider.example/sub?token=…' });
  if (action === 'refresh') { await pool.configure(s.config.network); if (pool.status().state !== 'running') await pool.start(); return status(s); }
  return { job: pool.startTest(JSON.stringify(request), nodes => pick(nodes, request), request.profile) };
}

function setRoad(network: Record<string, unknown>, profile: string | undefined, road: string | null) {
  if (profile) {
    const overrides = { ...network.profileUnderlays as Record<string, string> };
    if (road === null) delete overrides[profile]; else overrides[profile] = road;
    network.profileUnderlays = overrides;
  } else if (road === null) delete network.underlay;
  else network.underlay = road;
}

async function current(s: RuntimeState, days?: number) {
  const pool = poolOf(s), adapters = await pool.adapters(), view = status(s);
  await pool.usage.ready;
  const roads = view.profiles.flatMap(p => p.path && !p.resting ? [p.path.underlay] : []);
  const settings = s.config.network ?? networkSettings(undefined);
  const { warning, ...report } = carrier(adapters, roads.length ? roads : [roadOf(settings)]);
  const explicit = settings.underlay || settings.rules?.some(r => r.enabled !== false) || Object.keys(settings.profileUnderlays ?? {}).length;
  return { ...view, adapters, ...report, ...(warning && !explicit ? { warning } : {}), maxProfilesPerExit: settings.maxProfilesPerExit ?? 1,
    ...(restrictedPrincipal() ? {} : { ...rulesView(settings), profileUnderlays: settings.profileUnderlays ?? {}, sharingPurpose: settings.sharingPurpose,
      traffic: trafficView(pool, settings, adapters, days), trafficDays: settings.trafficDays ?? 30, meterError: pool.usage.error }) };
}

async function lease(s: RuntimeState, { profile, anonymous, ttlSeconds }: NetworkRequest) {
  if (Boolean(profile) === Boolean(anonymous)) throw usage('Choose a profile or anonymous: true.');
  const pool = poolOf(s);
  const choices = profile ? [profile] : [...profileSettings(s.config).profiles.keys()].filter(p => profileVisible(p) && keepsNoSignIns(s.config, p));
  for (const name of choices) {
    if (!pool.routeOf(name) || s.updatingProfiles.has(name)) continue;
    try { return await pool.lease(name, ttlSeconds); }
    catch (error) { if (profile) throw error; }
  }
  throw refusal('no-exit', 'No matching pool exit. Assign a profile to a node first.');
}
