import { createHash } from 'node:crypto';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { ownLoopbackPort } from '../../../core/auth/loopbackGuard.js';
import { BROWSER_RECORD, HANDOVER_VERSION, takeRecord, type BrowserRecord } from '../../../core/state/handoverRecord.js';
import { host } from '../../../platform.js';
import { deviceSettingsOf, identitySettings, isolationOf, proxyPlan, requiresLocalBridge } from '../../../profiles.js';
import type { AppConfig } from '../../../types.js';
import type { LaunchIdentity } from '../../persona/identityLaunch.js';
import { resolveIdentity } from '../../persona/IdentityResolver.js';
import type { DevicePersona } from '../../persona/PersonaCatalog.js';
import { attachBrowser, type LaunchedStealthChromium } from '../attachedBrowser.js';
import { noteFolder, type OwnedProcess } from '../ownedProcess.js';
import { chromiumLockHeld } from '../../cookies/browserDiscovery.js';
import { guardProcess } from '../parentLifeline.js';
import { cdpVersion, connectCdp } from './cdpWire.js';
import type { ClaimAsk, ClaimReply } from './keeper.js';
import { pauseBrowser, type PagePause } from './pagePause.js';
import { processRuns, sameProcess, waitForExit } from './processMark.js';
import { modeKernel, requireProfileKernel } from '../browserModes.js';

const ASK_MS = 25_000, CLOSE_MS = 8000;

/** The identity as the browser presents it: `launched` as decided at its start, `persona` as bound to its window. */
export interface PresentedIdentity { launched: LaunchIdentity; persona?: DevicePersona }

/** What became of one browser in a restart. `reason` says why it was closed and opened again instead. */
export interface HandoverOutcome { profile: string; engine: string; result: 'handed_over' | 'restarted'; reason?: string; tabs?: number }

/**
 * The settings a running browser cannot change: its route and its identity. Nothing in it can be read back.
 * `reason` is set when this kind of profile is not handed over at all.
 */
export function handoverSettings(config: AppConfig, profile: string, listener?: BrowserRecord['listener']): { route: string; reason?: string } {
  const plan = proxyPlan(config, profile, 'DIRECT');
  const kind = plan.mode === 'pool' ? 'pool' : requiresLocalBridge(plan) ? 'bridge' : undefined;
  const policy = config.network;
  const local = listener ? [listener, ...(kind === 'pool' ? [policy?.underlay, policy?.profileUnderlays?.[profile], policy?.rules, policy?.hops] : [])] : [];
  const mode = config.profiles?.[profile]?.browserMode;
  const selected = mode ? [mode, ...(mode === 'kernel' ? [modeKernel(config)?.path, modeKernel(config)?.sha256] : [])] : [];
  const route = createHash('sha256').update(JSON.stringify([plan, identitySettings(config, profile), deviceSettingsOf(config, profile) ?? null, Boolean(config.browser.headless), isolationOf(config, profile), ...local, ...selected])).digest('hex');
  // Chrome tells a page of a screen with another size only when the page runs again, and first of the one in between (measured on 159).
  if (deviceSettingsOf(config, profile)?.layout) return { route, reason: 'its pages would see the screen of this computer before that of the phone' };
  if (kind !== listener?.kind) return { route, reason: 'its proxy runs inside Waymark and has no matching listener' };
  return { route };
}

export interface TakeOverInput {
  restoreListener?: (listener: NonNullable<BrowserRecord['listener']>) => Promise<void>;
  config: AppConfig;
  profile: string;
  userDir: string;
  executablePath?: string;
  /** Tells the ledger which identity is in effect. */
  record: (engine: BrowserRecord['engine'], launched: LaunchIdentity, engineChrome: string) => void;
}
export interface TakenOver { outcome: HandoverOutcome; browser?: LaunchedStealthChromium; record: BrowserRecord }

class Refused extends Error {}

/** One conversation with the keeper; its end before `done` makes the keeper close the browser. */
class Claim {
  private readonly answers: Array<(reply: ClaimReply) => void> = [];
  private constructor(private readonly socket: net.Socket, private readonly token: string) {
    createInterface({ input: socket }).on('line', line => this.answers.shift()?.(JSON.parse(line) as ClaimReply));
    socket.on('close', () => { for (const answer of this.answers.splice(0)) answer({ ok: false, error: 'the process that kept the browser open is gone' }); });
  }
  static async open(port: number, token: string): Promise<Claim> {
    const socket = net.connect({ host: '127.0.0.1', port });
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    socket.on('error', () => undefined);
    return new Claim(socket, token);
  }
  async ask(what: ClaimAsk['do']): Promise<void> {
    const reply = await new Promise<ClaimReply>(resolve => {
      setTimeout(() => resolve({ ok: false, error: 'the process that keeps the browser open did not answer' }), ASK_MS).unref();
      this.answers.push(resolve);
      this.socket.write(JSON.stringify({ token: this.token, do: what } satisfies ClaimAsk) + '\n');
    });
    if (!reply.ok) throw new Refused(reply.error);
  }
  end(): void { this.socket.destroy(); }
}

/** A browser process that is not this one's child: nobody here will ever have its exit code. */
function adoptedProcess(pid: number, userDir: string): OwnedProcess {
  return {
    pid, exitCode: null, signalCode: null,
    runs: () => processRuns(pid), holds: () => chromiumLockHeld(userDir),
    kill: signal => { try { return process.kill(pid, signal as NodeJS.Signals); } catch { return false; } }
  };
}

/** Everything that has to be true before the browser may be touched. Returns the version it says it has. */
async function check(input: TakeOverInput, record: BrowserRecord): Promise<string> {
  if (record.version > HANDOVER_VERSION) throw new Refused('a later Waymark left it, in a form this one cannot read');
  if (record.profile !== input.profile) throw new Refused('its record belongs to another profile');
  if (input.config.profiles?.[input.profile]?.browserMode === 'kernel') await requireProfileKernel(input.config);
  if (!sameProcess(record.pid, record.started)) throw new Refused('the browser is no longer running');
  const { browser } = await cdpVersion(record.port).catch(() => { throw new Refused('the browser does not answer'); });
  const wire = await connectCdp(record.port);
  try {
    const { processInfo } = await wire.send('SystemInfo.getProcessInfo') as { processInfo: Array<{ type: string; id: number }> };
    if (processInfo.find(({ type }) => type === 'browser')?.id !== record.pid) throw new Refused('its DevTools port belongs to another process');
  } finally { await wire.close(); }
  // Up to 0.34 the record of a busy computer could be without a version, which says nothing against the browser.
  const version = /\/([\d.]+)/.exec(browser)?.[1] ?? '';
  if (record.engineVersion && version !== record.engineVersion) throw new Refused('the browser is another version');
  if (input.executablePath && input.executablePath !== record.executablePath) throw new Refused('another browser is set for this profile');
  const settings = handoverSettings(input.config, input.profile, record.listener);
  if (settings.reason) throw new Refused(settings.reason);
  if (settings.route !== record.route) throw new Refused('the proxy or identity settings changed');
  const now = resolveIdentity(input.config, input.profile, { persist: false }), then = (record.identity as PresentedIdentity | undefined)?.launched.identity;
  if (now.mode !== (then?.mode ?? 'host') || now.mode === 'persona' && then?.mode === 'persona' && now.persona.visitorId !== then.persona.visitorId) throw new Refused('the identity of the profile changed');
  return version;
}

/** Lets the keeper close the browser it holds. False: there is no keeper, or it does not know this record. */
async function closedByKeeper({ keeperPort, token }: BrowserRecord, claimed?: Claim): Promise<boolean> {
  const claim = claimed ?? await Claim.open(keeperPort, token).catch(() => undefined);
  if (!claim) return false;
  try {
    if (!claimed) await claim.ask('claim');
    await claim.ask('close');
    return true;
  } catch { return false; }
  finally { if (!claimed) claim.end(); }
}

/** The browser a record names, closed the clean way: by its keeper, or by asking the browser itself. */
async function closeKept(record: BrowserRecord, userDir: string, claim?: Claim): Promise<void> {
  // Another one starts in its folder next, and has to wait until the files are free.
  noteFolder(userDir, { ...adoptedProcess(record.pid, userDir), runs: () => false });
  if (await closedByKeeper(record, claim)) return;
  if (!sameProcess(record.pid, record.started)) return;
  const wire = await connectCdp(record.port, 1000).catch(() => undefined);
  const { processInfo } = await wire?.send('SystemInfo.getProcessInfo').catch(() => undefined) ?? {} as { processInfo?: Array<{ type: string; id: number }> };
  if (processInfo?.some(({ type, id }: { type: string; id: number }) => type === 'browser' && id === record.pid)) await wire!.send('Browser.close').catch(() => undefined);
  await wire?.close();
  if (!await waitForExit(record.pid, CLOSE_MS) && sameProcess(record.pid, record.started)) await host.killProcessTree(record.pid).catch(() => undefined);
  await waitForExit(record.pid, CLOSE_MS);
}

async function attach(input: TakeOverInput, record: BrowserRecord, claim: Claim): Promise<LaunchedStealthChromium> {
  const { pid, port, engine, engineVersion } = record, { launched, persona } = record.identity as PresentedIdentity;
  let paused: PagePause | undefined, browser: LaunchedStealthChromium | undefined;
  const unguard = guardProcess(pid), freePort = ownLoopbackPort(port);
  const stopLifeline = () => { freePort(); return unguard(); };
  try {
    if (persona) {
      paused = await pauseBrowser(await connectCdp(port));
      const running = await paused.settled();
      if (running.length) throw new Refused(`one ${running[0].replace('_', ' ')} did not stand still`);
    }
    browser = await attachBrowser({
      config: input.config, profile: input.profile, engine, userDir: input.userDir, executablePath: record.executablePath, proc: adoptedProcess(pid, input.userDir), port, engineChrome: engineVersion,
      identity: launched, persona, onApplied: () => input.record(engine, launched, engineVersion), stopLifeline,
      adopted: { pages: record.pages, ...(record.helper ? { helper: record.helper } : {}) }
    });
    // Everything stands still until our identity is in place. The second time is for what Chrome drops when the keeper leaves.
    await claim.ask('yield');
    await browser.proxy.present();
    await claim.ask('release');
    await browser.proxy.present();
    browser.proxy.go();
    await claim.ask('done');
    return browser;
  } catch (error) {
    // The browser goes while its pages still stand still.
    if (browser) await browser.close().catch(() => undefined);
    else await closeKept(record, input.userDir, claim);
    await stopLifeline();
    throw error;
  } finally { await paused?.end(); }
}

/** Takes over the browser an earlier Waymark left open in this folder, if there is one. If anything is not as recorded, it is closed cleanly instead. */
export async function takeOver(input: TakeOverInput): Promise<TakenOver | undefined> {
  const record = takeRecord<BrowserRecord>(input.userDir, BROWSER_RECORD, true);
  if (!record) return undefined;
  const base = { profile: input.profile, engine: record.engine };
  let claim: Claim | undefined;
  try {
    record.engineVersion = await check(input, record);
    claim = await Claim.open(record.keeperPort, record.token);
    await claim.ask('claim');
    if (record.listener) {
      const { port } = record.listener;
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !input.restoreListener) throw new Refused('invalid proxy listener');
      try { await input.restoreListener(record.listener); }
      catch { throw new Refused('the original proxy port or pool node is unavailable'); }
    }
  } catch (error) {
    await closeKept(record, input.userDir, claim);
    claim?.end();
    return { record, outcome: { ...base, result: 'restarted', reason: why(error) } };
  }
  try {
    const browser = await attach(input, record, claim);
    return { record, browser, outcome: { ...base, result: 'handed_over', tabs: record.pages.length } };
  } catch (error) { return { record, outcome: { ...base, result: 'restarted', reason: why(error) } }; }
  finally { claim.end(); }
}

const why = (error: unknown): string => error instanceof Refused ? error.message : `it could not be taken over (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`;
