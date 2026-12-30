import { chromium, type Browser, type BrowserContext, type Download, type Page } from 'playwright-core';
import type { HandoverPage } from '../../core/state/handoverRecord.js';
import type { AppConfig } from '../../types.js';
import { isolationOf } from '../../profiles.js';
import { syncGateOf } from '../../core/syncPorts.js';
import { jarOf } from '../cookies/cdpJar.js';
import { tendSignIns } from '../cookies/engineCookies.js';
import { networkTap } from '../netlog/tap.js';
import { openRefWorld } from '../perception/refWorld.js';
import { keepLastLook } from '../hygiene/parkedCookies.js';
import { bounded } from '../runtimeHelpers.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import type { LaunchIdentity } from '../persona/identityLaunch.js';
import { keepCachesInLimits } from './cacheLimits.js';
import { attachedGraphics } from './graphics.js';
import { CLOSING_MS, endedCleanly, noteBrowserPid, onStopped, stopOwnedBrowser, type OwnedProcess } from './ownedProcess.js';
import { blockServiceWorkers } from './serviceWorkerBlock.js';
import { startStealthCdpProxy, type StealthProxyHandle } from './StealthCdpProxy.js';

export interface LaunchedStealthChromium {
  executablePath: string;
  proc: OwnedProcess;
  proxy: StealthProxyHandle;
  browser: Browser;
  context: BrowserContext;
  port: number;
  engineChrome?: string;
  close(): Promise<void>;
}

export interface AttachInput {
  config: AppConfig;
  profile: string;
  engine: 'chrome' | 'edge' | 'chromium';
  userDir: string;
  executablePath: string;
  proc: OwnedProcess;
  port: number;
  engineChrome?: string;
  /** What the browser presents, and how that was decided. */
  identity: LaunchIdentity;
  persona?: DevicePersona;
  onApplied: () => void;
  stopLifeline: () => Promise<void>;
  adopted?: AdoptedTabs;
}

/** What a handover needs to know of a browser that runs (#142). */
export interface LiveBrowser extends AttachInput {
  browser: Browser;
  context: BrowserContext;
  /** Ends this process's connections and leaves the browser running; its close() does nothing from then on. */
  disconnect(): Promise<void>;
  /** Says once more what the browser presents, after another DevTools client left it. */
  present(): Promise<void>;
  /** Frames whose document was asked for and has not come. */
  framesUnderWay(): number;
  /** Files the browser is saving. They go to a folder of this process and end with it. */
  downloads(): number;
}

/** The tabs a browser had before this Waymark took it over, and the blank page in it that is not one. */
export interface AdoptedTabs { pages: HandoverPage[]; helper?: string }
const adopted = new WeakMap<BrowserContext, AdoptedTabs>();
export const adoptedTabs = (context: BrowserContext): AdoptedTabs | undefined => adopted.get(context);

const live = new Map<BrowserContext, LiveBrowser>();
export const liveBrowsers = (): LiveBrowser[] => [...live.values()];
export const liveBrowserOf = (context: BrowserContext): LiveBrowser | undefined => live.get(context);

/** Playwright on a running browser, through the proxy that applies its persona, and the one way to close both. */
export async function attachBrowser(input: AttachInput): Promise<LaunchedStealthChromium> {
  const { config, profile, engine, proc, persona, stopLifeline } = input;
  let closing: Promise<void> | undefined, left = false, lost = false;
  const proxy = await startStealthCdpProxy(`http://127.0.0.1:${input.port}`, {
    persona, standstill: input.adopted && Boolean(persona), onApplied: input.onApplied,
    tap: networkTap(config, { profile, engine, persona }),
    onOwnerTransportLost: () => { if (!left && !closing) lost = true; }
  });
  try {
    const browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
    const context = browser.contexts()[0];
    if (!context) throw new Error(`External ${input.engine} browser exposed no default context`);
    if (isolationOf(config, profile).serviceWorkers === 'block') await blockServiceWorkers(context);
    await openRefWorld(context);
    noteBrowserPid(context, proc.pid, () => lost);
    if (!persona) input.onApplied();
    // Disconnect and explicit close join the same cleanup, including owned process exit and lifeline teardown.
    const since = Date.now(), signIns = await tendSignIns(config, profile, engine, context, Boolean(input.adopted));
    const stopGraphics = attachedGraphics(config, browser);
    const close = () => closing ??= Promise.resolve().then(async () => {
      if (left) return;
      stopGraphics();
      live.delete(context);
      signIns.stop();
      // A synced profile (#123) is sent once its browser has ended; its cookies are asked for while it answers.
      const sync = syncGateOf(config)?.watch(profile, input.userDir);
      try {
        // One that hangs answers neither question. It has the time of a normal close to do so, and none after that (#224).
        if (browser.isConnected()) await bounded(Promise.allSettled([sync?.closing(jarOf(browser)), signIns.lastLook()]), CLOSING_MS).catch(() => undefined);
        const heard = !browser.isConnected() || await bounded(browser.newBrowserCDPSession().then(s => s.send('Browser.close')), CLOSING_MS).then(() => true, () => !browser.isConnected());
        await bounded(browser.close(), CLOSING_MS).catch(() => undefined);
        await proxy.close().catch(() => undefined);
        await stopOwnedBrowser(proc, heard, CLOSING_MS);
        if (!endedCleanly(proc, input.userDir, since)) keepLastLook(config, profile, context);
        await keepCachesInLimits(input.config, input.userDir);
      } finally {
        await stopLifeline();
        // A lost connection says nothing about how it ended, and a browser that was asked to close may have crashed.
        await sync?.closed(endedCleanly(proc, input.userDir, since)).catch(() => undefined);
      }
    }).catch(error => { closing = undefined; throw error; });
    const disconnect = async () => {
      stopGraphics();
      left = true;
      live.delete(context);
      signIns.stop();
      await browser.close().catch(() => undefined);
      await proxy.close().catch(() => undefined);
    };
    const saving = new Set<Download>();
    const watch = (page: Page) => page.on('download', file => { saving.add(file); void file.failure().catch(() => undefined).finally(() => saving.delete(file)); });
    context.pages().forEach(watch);
    context.on('page', watch);
    // Everything that waits for a browser that is gone hears it now, not when the system has closed its connections.
    const unwatch = onStopped(proc, () => void proxy.close().catch(() => undefined));
    browser.once('disconnected', () => { unwatch(); void close().catch(() => undefined); });
    context.close = close as BrowserContext['close'];
    if (input.adopted) adopted.set(context, input.adopted);
    live.set(context, { ...input, browser, context, disconnect, present: () => persona ? proxy.present() : Promise.resolve(), framesUnderWay: () => proxy.framesUnderWay(), downloads: () => saving.size });
    return { executablePath: input.executablePath, proc, proxy, browser, context, port: input.port, engineChrome: input.engineChrome, close };
  } catch (error) {
    await proxy.close().catch(() => undefined);
    throw error;
  }
}
