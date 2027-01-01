import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { launchArgs } from '../../core/experiment.js';
import { hygieneSettings } from '../../core/options.js';
import { SYNC_STATE_FILE, syncGateOf } from '../../core/syncPorts.js';
import { WaymarkError } from '../../errors.js';
import { jarOf } from '../cookies/cdpJar.js';
import { attachBrowser, type LaunchedStealthChromium } from './attachedBrowser.js';
import { cacheSwitches } from './cacheLimits.js';
import { attachParentLifeline } from './parentLifeline.js';
import { deviceSettingsOf, isolationOf, profileDataDir, proxyPlan, type ConcreteEngine } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { processHostGeo } from '../network/egressGeo.js';
import { chromeLaunchOptions, oneBypassList } from '../network/ProfileTransport.js';
import { extensionLaunch, finishExtensionLaunch, noteExtensionLaunch } from '../extensions/extensionLaunch.js';
import type { ReadEcho } from '../network/egress.js';
import type { EgressGeo } from '../network/egressGeo.js';
import { withDeviceShape } from '../persona/deviceSettings.js';
import { PHONE_FEATURES } from '../persona/phonePersona.js';
import { addressOf, appliedDevice, changeDevice, dueReason, exitMoved, notePresented, routeOf, type DeviceReason } from '../persona/deviceRotation.js';
import { identityLedger } from '../persona/identityLedger.js';
import { atStart, launchIdentity, type AtStart, type LaunchIdentity } from '../persona/identityLaunch.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { bindPersonaToEngine, prepareIdentityMode, resolveIdentity } from '../persona/IdentityResolver.js';
import { birthOf, saidByBrowser } from './birth.js';
import { engineEchoReader, engineHostGpu, fitWindowToScreen } from './cdpEcho.js';
import type { LaunchGate } from './LaunchGate.js';
import { askToClose, folderFree, noteFolder, stopOwnedBrowser } from './ownedProcess.js';
import { browserOwnedSwitches, type BrowserOwned } from './targetOwners.js';
import { kernelOwned, launchFlags, type EngineCapability, type KernelSource } from '../../core/engineProvider.js';
import { engineRegistry, sameExecutable } from './EngineProviderRegistry.js';
import { KERNEL_ID, verifiedKernel, verifyKernelFile } from './providers/moltskinProvider.js';
import { takeOver, type TakenOver } from './handover/adopt.js';
import { modeKernel, requireProfileKernel, syncedProfile } from './browserModes.js';

export type { LaunchedStealthChromium } from './attachedBrowser.js';

export interface LaunchStealthChromiumInput {
  config: AppConfig;
  profile: string;
  engine: 'chrome' | 'edge' | 'chromium';
  userDir: string;
  executablePath?: string;
  managedProxyPort: () => Promise<number>;
  poolRegion?: () => string | undefined;
  /** Reads echo pages; the browser itself when left out. */
  readEcho?: ReadEcho;
  poolNode?: () => string | undefined;
  /** Called when the profile starts with a new device and without its old site data. */
  newDevice?: () => void;
  launchGate?: LaunchGate;
  cdpTimeoutMs?: number;
  /** What became of a browser the Waymark before this one left open here. */
  handedOver?: (taken: TakenOver) => void;
}

/** `dpr`: the persona's, which its window really has. Emulated, it would come out of a ratio and shrink wheel events (#144). */
type SpawnInput = LaunchStealthChromiumInput & BrowserOwned & Omit<AtStart, 'screen'> & { /** A phone: without the interfaces only a computer has (#181). */ phone?: boolean; dpr?: number; screen?: { width: number; height: number }; screenInfo?: string; engineArgs?: string[] };

/** The binary a launch starts and what its provider said about it (#99): switches for probed capabilities, kernel-owned ones. */
interface EngineBinary { exe: string; provider: string; pin?: KernelSource; args: string[]; owned: EngineCapability[]; blockWorkers: boolean }

interface SpawnedCdpBrowser {
  proc: ChildProcess;
  port: number;
  engineChrome?: string;
  stopLifeline: () => Promise<void>;
}

/** Record in the identity ledger that `launched` is in effect on `engine` (#15, #42). */
export function recordApplied(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, launched: LaunchIdentity, engineChrome?: string, start: { config?: AppConfig; route?: string; changed?: DeviceReason; egress?: EgressGeo } = {}): void {
  const { identity } = launched, exitAddress = addressOf(start.egress);
  identityLedger.record({
    profile, engine, mode: identity.mode, reason: identity.reason, ...(engineChrome ? { engineChrome } : {}), geoAlignment: launched.alignment,
    ...(launched.countries ? { countries: launched.countries } : {}),
    ...(identity.mode === 'persona' ? { visitorId: identity.persona.visitorId, timezone: identity.persona.geo.timezone, device: appliedDevice(identity.persona, start) } : {}),
    ...(exitAddress ? { exitAddress } : {})
  });
}

/** Locate Chrome, Edge, or Playwright/standalone Chromium honestly (never misreporting system Chrome/Edge as chromium, #76). */
export function findChromiumFamilyExecutable(kind: 'chrome' | 'edge' | 'chromium', configured?: string): string | undefined {
  return engineRegistry.detect(kind, kind === 'chromium' ? configured : undefined);
}

/** The executable an engine starts: a pinned, verified kernel serves `chromium` when browser.kernel is set (#99). */
async function engineExecutable(input: Pick<LaunchStealthChromiumInput, 'config' | 'profile' | 'userDir' | 'engine' | 'executablePath'>): Promise<{ exe?: string; provider: string; pin?: KernelSource }> {
  const kernel = input.config.browser.kernel;
  const mode = input.config.profiles?.[input.profile]?.browserMode;
  if (mode === 'kernel') {
    const dir = join(profileDataDir(input.config, input.profile), 'engine-kernel');
    if (input.engine !== 'chromium' || input.userDir !== dir || syncedProfile(input.config, input.profile)) {
      throw new WaymarkError('USAGE', 'Kernel mode requires a local, dedicated browser directory.');
    }
    await requireProfileKernel(input.config);
    const pin = { ...modeKernel(input.config) };
    // Use the standard Chromium interface. Do not run capability commands outside the selected account.
    return { exe: await verifyKernelFile(pin), provider: 'chromium', pin };
  }
  if (mode === 'compat' && input.engine === 'chromium') {
    const exe = findChromiumFamilyExecutable('chromium', input.executablePath ?? input.config.browser.executablePath);
    if (exe && [kernel, modeKernel(input.config)].some(source => source?.path && sameExecutable(exe, source.path))) {
      throw new WaymarkError('USAGE', 'Compatibility mode requires a browser other than the pinned kernel.');
    }
    return { exe, provider: 'chromium' };
  }
  if (input.engine === 'chromium' && kernel && (!input.executablePath || (kernel.path && sameExecutable(kernel.path, input.executablePath)))) {
    const pin = { ...kernel };
    return { exe: await verifiedKernel(pin), provider: KERNEL_ID, pin };
  }
  return { exe: findChromiumFamilyExecutable(input.engine, input.executablePath ?? input.config.browser.executablePath), provider: input.engine };
}

async function allocateFreePort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => srv.close(() => resolve()));
  return port;
}

/**
 * Waits until the browser answers, and returns the version in that same answer. Asked for a second time and on a clock of
 * its own, it was unknown on a busy computer, without a word: the persona then named another Chrome than the one that
 * runs, and the next update took the browser for a changed one and closed it.
 */
export async function waitForCdpReady(port: number, proc: Pick<ChildProcess, 'exitCode'> & Partial<Pick<ChildProcess, 'signalCode'>>, timeoutMs: number, userDir: string): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode === 21) throw new WaymarkError('ENGINE_BUSY',
      `RESULT_CODE_PROFILE_IN_USE (21): browser folder "${userDir}" is locked. Close the browser using that folder before reopening.`,
      { userDir, exitCode: 21, reason: 'RESULT_CODE_PROFILE_IN_USE' });
    // A launch can be handed to an existing browser. Exit 0 alone does not prove who owns the profile.
    if (proc.exitCode === 0) throw new WaymarkError('BROWSER_DEGRADED', 'External browser exited immediately (code 0)',
      { reason: 'external_browser_exited', exitCode: 0 });
    if (proc.exitCode !== null || proc.signalCode) throw new Error(`External browser exited immediately (${proc.signalCode ? `signal ${proc.signalCode}` : `code ${proc.exitCode}`})`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const info = await res.json() as { Browser?: string; 'User-Agent'?: string };
        return /\/(\d+\.\d+\.\d+\.\d+)\b/.exec(info.Browser ?? '')?.[1] ?? /\bChrome\/(\d+\.\d+\.\d+\.\d+)\b/.exec(info['User-Agent'] ?? '')?.[1];
      }
    } catch { /* retrying until deadline */ }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`External browser CDP did not answer on 127.0.0.1:${port} within ${timeoutMs} ms`);
}

/** A headless browser calls itself HeadlessChrome in shared workers and their requests, which only a start option reaches (#144). */
async function headlessUserAgent(persona: DevicePersona, engine: LaunchStealthChromiumInput['engine'], exe: string, provider: string): Promise<string | undefined> {
  const version = (await engineRegistry.probe(provider, exe).catch(() => undefined))?.version;
  return version && bindPersonaToEngine(persona, version, engine).userAgent;
}

/**
 * A window gets no such switch: for each, Chrome shows a bar about an unsupported option that takes 56 px from the page
 * (Edge 47), which a site can measure (#197), and `navigator.webdriver` is false there without it. A browser without a
 * window says `true` without it and has no bar; the page of a phone has its own measures.
 */
function blinkSwitches(phone: boolean, headless: boolean): string[] {
  const off = [...(headless || phone ? ['AutomationControlled'] : []), ...(phone ? PHONE_FEATURES.off : [])];
  return [...(off.length ? [`--disable-blink-features=${off.join()}`] : []), ...(phone ? [`--enable-blink-features=${PHONE_FEATURES.on.join()}`] : [])];
}

async function spawnCdpOnce(input: SpawnInput, exe: string, pin?: KernelSource): Promise<SpawnedCdpBrowser> {
  mkdirSync(input.userDir, { recursive: true });
  const opts = await chromeLaunchOptions(input.config, input.profile, exe, input.managedProxyPort);
  // This profile's extensions, in its own browser only (#120).
  const extensions = await extensionLaunch(input.config, input.profile, exe);
  const port = await allocateFreePort(), birth = birthOf(input.config, { ...input, screen: input.screenInfo });
  const args = launchArgs(oneBypassList([
    ...opts.args, ...extensions.args, `--user-data-dir=${input.userDir}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    ...blinkSwitches(Boolean(input.phone), Boolean(input.config.browser.headless)), '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    // Chromium of another make than Google's or Microsoft's tries out features that no Chrome of the persona's version has: it tells sites one language only (ReduceAcceptLanguage).
    ...(input.engine === 'chromium' ? ['--disable-field-trial-config'] : []),
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling', '--no-service-autorun', '--disable-sync',
    ...cacheSwitches(input.config).map(([name, value]) => `--${name}=${value}`), '--disable-background-networking', '--disable-component-update', '--password-store=basic', '--use-mock-keychain',
    `--window-size=${Math.min(1440, input.screen?.width ?? 1440)},${Math.min(900, input.screen?.height ?? 900)}`, ...(input.dpr ? [`--force-device-scale-factor=${input.dpr}`] : []), ...browserOwnedSwitches(input), ...birth.args, ...(input.config.browser.headless ? ['--headless=new'] : []), ...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(input.engineArgs ?? []), 'about:blank'
  ]));
  // Detached everywhere: on Windows a child that is not ends with its parent, and a handover (#142) needs it to stay.
  // A crash is the lifeline's business.
  // The launch queue, extension preparation and retries can outlive the selected file.
  if (pin) await verifyKernelFile(pin, exe);
  const proc = spawn(exe, args, { stdio: 'ignore', detached: true, env: { ...process.env, ...birth.env } });
  noteFolder(input.userDir, proc);
  proc.once('exit', ownLoopbackPort(port));
  const stopLifeline = attachParentLifeline(proc);
  try {
    await new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', reject);
    });
    const timeoutMs = input.cdpTimeoutMs ?? hygieneSettings(input.config).launchCdpTimeoutMs;
    const engineChrome = await waitForCdpReady(port, proc, timeoutMs, input.userDir);
    noteExtensionLaunch(input.config, input.profile, await finishExtensionLaunch(input.profile, extensions, port));
    return { proc, port, engineChrome, stopLifeline };
  } catch (error) {
    await stopLifeline();
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    throw error;
  }
}

async function spawnCdpBrowser(input: SpawnInput, exe: string, pin?: KernelSource): Promise<SpawnedCdpBrowser> {
  await folderFree(input.userDir);
  // A profile that starts again (another exit, #60) can find its folder still held by helpers of the browser just closed.
  for (const pause of [300, 700, 1400]) {
    try { return await spawnCdpOnce(input, exe, pin); }
    catch (error) { if (!(error instanceof WaymarkError) || error.data?.exitCode !== 21) throw error; }
    await new Promise(r => setTimeout(r, pause));
  }
  return await spawnCdpOnce(input, exe, pin);
}

/** Browsers taken over from the Waymark before this one, until their profile asks for its browser (#142). */
const kept = new Map<string, LaunchedStealthChromium>();

/** Takes over the browser that was left open in this folder, for the next launch there. Undefined: there was none. */
export async function reopenKept(input: Pick<LaunchStealthChromiumInput, 'config' | 'profile' | 'userDir' | 'handedOver'> & { engine?: LaunchStealthChromiumInput['engine']; executablePath?: string; restoreListener?: Parameters<typeof takeOver>[0]['restoreListener'] }): Promise<TakenOver | undefined> {
  const taken = await takeOver({
    restoreListener: input.restoreListener,
    config: input.config, profile: input.profile, userDir: input.userDir,
    executablePath: input.engine && (await engineExecutable({ ...input, engine: input.engine })).exe,
    record: (engine, launched, version) => recordApplied(input.profile, engine, launched, version, { config: input.config, route: routeOf(input.config, input.profile), egress: launched.egress })
  });
  if (taken?.browser) kept.set(input.userDir, taken.browser);
  if (taken) input.handedOver?.(taken);
  return taken;
}

/**
 * Launch Chrome, Edge, or Chromium directly behind StealthCdpProxy (`isLocal: true` CDP, zero Runtime.enable)
 * with bound Persona identity, Geo-IP probe, and bounded cold-spawn concurrency (#42, #43, #44).
 */
export async function launchStealthChromium(input: LaunchStealthChromiumInput): Promise<LaunchedStealthChromium> {
  const { exe: found, provider, pin } = await engineExecutable(input);
  if (!found) {
    throw new WaymarkError('USAGE', `Browser engine "${input.engine}" is not installed on this machine (profile ${input.profile}).`, {
      profile: input.profile, engine: input.engine
    });
  }
  const open = kept.get(input.userDir) ?? (await reopenKept(input))?.browser;
  kept.delete(input.userDir);
  if (open) return open;
  await beforeSync(input, found, provider);
  try { return await launchFound(input, found, provider, pin); }
  catch (error) { await syncGateOf(input.config)?.watch(input.profile, input.userDir)?.closed(true).catch(() => undefined); throw error; }
}

async function launchFound(input: LaunchStealthChromiumInput, found: string, provider: string, pin?: KernelSource): Promise<LaunchedStealthChromium> {
  const probe = provider === KERNEL_ID ? await engineRegistry.probe(provider, found) : undefined;
  const isolation = isolationOf(input.config, input.profile);
  const exe: EngineBinary = { exe: found, provider, pin, args: [...(probe ? launchFlags(probe) : []), ...isolation.extraArgs], owned: kernelOwned(probe), blockWorkers: isolation.serviceWorkers === 'block' };
  // Inspect existing storage for persona: "auto" before mkdirSync/spawn writes into userDir (#15, #42).
  prepareIdentityMode(input.config, input.profile);
  const change = deviceSettingsOf(input.config, input.profile)?.change.on ?? 'never';
  // The pool chooses its node before the browser starts, and the node is part of what a device change is decided by.
  if (change === 'exit' && proxyPlan(input.config, input.profile, 'DIRECT').mode === 'pool') await input.managedProxyPort();
  // For the record as well: an account that keeps its device still leaves through some exit.
  const route = routeOf(input.config, input.profile, input.poolNode?.());
  const renew = async () => {
    await changeDevice(input.config, input.profile, input.userDir);
    if (!deviceSettingsOf(input.config, input.profile)?.keepSiteData) input.newDevice?.();
  };
  const due = dueReason(input.config, input.profile, route);
  if (due) await renew();
  const first = await startWithPersona(input, exe, { route, changed: due });
  if (first) return await giveSyncedCookies(input, first);
  // Behind the same route the address is another one: this device was never shown there, and will not be.
  await renew();
  return await giveSyncedCookies(input, (await startWithPersona(input, exe, { route, changed: 'exit' }))!);
}

/** A profile kept in sync with other computers (#123) starts only once its lease is here and its folder is up to date. */
async function beforeSync({ config, profile, engine, userDir }: LaunchStealthChromiumInput, executablePath: string, provider: string): Promise<void> {
  const gate = syncGateOf(config);
  if (gate) await gate.before({ profile, engine, userDir, executablePath, version: config.profiles?.[profile]?.browserMode === 'kernel' ? undefined : (await engineRegistry.probe(provider, executablePath).catch(() => undefined))?.version });
  else if (existsSync(join(profileDataDir(config, profile), SYNC_STATE_FILE))) throw new WaymarkError('SYNC_NEEDS_PERSON', `Profile ${profile} is kept in sync with other computers, and this process does not do that (engine shards do not yet). Turn sync off for it, or turn the shards off. Nothing was opened.`, { profile, reason: 'not-served' });
}

async function giveSyncedCookies(input: LaunchStealthChromiumInput, started: LaunchedStealthChromium): Promise<LaunchedStealthChromium> {
  await syncGateOf(input.config)?.watch(input.profile, input.userDir)?.opened(jarOf(started.browser));
  return started;
}

/**
 * The scale the browser window gets. A phone's own would make its window larger than most screens, so its DPR is
 * emulated; a window of scale 1 gives it exactly on displays of any scaling.
 */
function windowDpr(persona: DevicePersona | undefined): number | undefined {
  return !persona || persona.byScript ? undefined : persona.phone ? 1 : persona.screen.dpr;
}

/** One start of the browser with the profile's device. Undefined: it left through another address than the device did before, and nothing was opened. */
async function startWithPersona(input: LaunchStealthChromiumInput, exe: EngineBinary, start: { route?: string; changed?: DeviceReason }, again = false): Promise<LaunchedStealthChromium | undefined> {
  const born = resolveIdentity(input.config, input.profile, { persist: false });
  const bornPersona = born.mode === 'persona' ? born.persona : undefined;
  const shaped = bornPersona && withDeviceShape(bornPersona, deviceSettingsOf(input.config, input.profile));
  // Without it, shared and service workers tell the computer's browser.
  const allowVersionProbe = input.config.profiles?.[input.profile]?.browserMode !== 'kernel';
  const userAgent = allowVersionProbe && shaped && (shaped.phone || input.config.browser.headless) ? await headlessUserAgent(shaped, input.engine, exe.exe, exe.provider) : undefined;
  const told = shaped ? atStart(input.config, shaped) : {}, { screen: screenInfo, ...place } = told;
  // A screen of the browser's own has its scale. Given twice, Chrome divides its size by both.
  const dpr = screenInfo ? undefined : windowDpr(shaped);
  const boot = () => spawnCdpBrowser({ ...input, phone: Boolean(shaped?.phone), dpr, userAgent, ...place, screen: shaped?.screen, screenInfo, engineArgs: exe.args }, exe.exe, exe.pin);
  const { proc, port, engineChrome, stopLifeline } = await (input.launchGate ? input.launchGate.run(boot) : boot());
  try {
    const read = input.config.network?.checkEgress === false ? undefined : input.readEcho ?? engineEchoReader(port);
    const launched = await launchIdentity({
      config: input.config, profile: input.profile, engine: input.engine, engineChrome, read, host: processHostGeo(), poolRegion: input.poolRegion, poolNode: input.poolNode, born: bornPersona,
      readGpu: () => engineHostGpu(input.engine, port)
    });
    const presented = launched.identity.mode === 'persona' ? launched.identity.persona : undefined;
    const persona = presented && { ...presented, windowHasDpr: presented.screen.dpr === dpr, browserHasLanguages: told.languages !== undefined && atStart(input.config, presented).languages === told.languages, ...(exe.owned.length ? { kernelOwns: exe.owned } : {}) };
    if (persona && !start.changed && exitMoved(input.config, persona, launched.egress)) {
      await askToClose(port).catch(() => undefined);
      await stopOwnedBrowser(proc, true);
      await stopLifeline();
      return undefined;
    }
    // The exit is only known from inside the browser. Where it asks for another place or other languages, the browser starts
    // once more with those, before any site is opened; the next start already knows them.
    if (persona && !again && !isDeepStrictEqual(atStart(input.config, persona), told)) {
      await askToClose(port).catch(() => undefined);
      await stopOwnedBrowser(proc, true);
      await stopLifeline();
      return await startWithPersona(input, exe, start, true);
    }
    if (persona) {
      notePresented(input.config, input.profile, start.route, launched.egress);
      if (persona.toldAtStart) persona.saysItself = await saidByBrowser(port, persona, told);
      if (persona.saysItself?.includes('screen')) persona.windowHasDpr = true;
      else await fitWindowToScreen(port, persona.screen);
    }
    const applied = () => recordApplied(input.profile, input.engine, launched, engineChrome, { ...start, config: input.config, egress: launched.egress });
    return await attachBrowser({ config: input.config, profile: input.profile, engine: input.engine, userDir: input.userDir, executablePath: exe.exe, proc, port, engineChrome, identity: launched, persona, onApplied: applied, stopLifeline });
  } catch (error) {
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    await stopLifeline();
    throw error;
  }
}
