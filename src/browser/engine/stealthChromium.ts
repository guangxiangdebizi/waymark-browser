import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { hygieneSettings } from '../../core/options.js';
import { WaymarkError } from '../../errors.js';
import { attachParentLifeline } from './parentLifeline.js';
import type { AppConfig } from '../../types.js';
import { chromeLaunchOptions } from '../network/ProfileTransport.js';
import type { LaunchGate } from './LaunchGate.js';
import { stopOwnedBrowser } from './ownedProcess.js';
import { startStealthCdpProxy, type StealthProxyHandle } from './StealthCdpProxy.js';

export interface LaunchStealthChromiumInput {
  config: AppConfig;
  profile: string;
  engine: 'chrome' | 'edge' | 'chromium';
  userDir: string;
  executablePath?: string;
  launchGate?: LaunchGate;
  stealthOffscreen?: boolean;
  cdpTimeoutMs?: number;
}

export interface LaunchedStealthChromium {
  executablePath: string;
  proc: ChildProcess;
  proxy: StealthProxyHandle;
  browser: Browser;
  context: BrowserContext;
  port: number;
  close(): Promise<void>;
}

function candidatePaths(kind: 'chrome' | 'edge'): string[] {
  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local');
    return kind === 'chrome'
      ? [join(pf, 'Google\\Chrome\\Application\\chrome.exe'), join(pf86, 'Google\\Chrome\\Application\\chrome.exe'), join(local, 'Google\\Chrome\\Application\\chrome.exe')]
      : [join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'), join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'), join(local, 'Microsoft\\Edge\\Application\\msedge.exe')];
  }
  if (process.platform === 'darwin') {
    return kind === 'chrome'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
      : ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', join(homedir(), 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')];
  }
  return kind === 'chrome'
    ? ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
    : ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'];
}

/** Locate Chrome, Edge, or Playwright/system Chromium without relying on Playwright's non-stealth wrapper. */
export function findChromiumFamilyExecutable(kind: 'chrome' | 'edge' | 'chromium', configured?: string): string | undefined {
  if (kind === 'chromium') {
    if (configured && configured !== 'auto' && existsSync(configured)) return configured;
    const envChrome = process.env.WAYMARK_CHROME?.trim();
    if (envChrome && existsSync(envChrome)) return envChrome;
    try {
      const bundled = chromium.executablePath();
      if (bundled && existsSync(bundled)) return bundled;
    } catch { /* playwright chromium not installed */ }
    const sys = process.platform === 'darwin'
      ? ['/Applications/Chromium.app/Contents/MacOS/Chromium', join(homedir(), 'Applications/Chromium.app/Contents/MacOS/Chromium')]
      : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
    return sys.find(path => existsSync(path)) ?? findChromiumFamilyExecutable('chrome') ?? findChromiumFamilyExecutable('edge');
  }
  return candidatePaths(kind).find(path => existsSync(path));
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

export async function waitForCdpReady(port: number, proc: Pick<ChildProcess, 'exitCode'>, timeoutMs: number, userDir: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode === 21) throw new WaymarkError('ENGINE_BUSY',
      `RESULT_CODE_PROFILE_IN_USE (21): browser folder "${userDir}" is locked. Close the browser using that folder before reopening.`,
      { userDir, exitCode: 21, reason: 'RESULT_CODE_PROFILE_IN_USE' });
    if (proc.exitCode !== null) throw new Error(`External browser exited immediately (code ${proc.exitCode})`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) return;
    } catch { /* retrying until deadline */ }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`External browser CDP did not answer on 127.0.0.1:${port} within ${timeoutMs} ms`);
}


async function spawnCdpOnce(input: LaunchStealthChromiumInput, exe: string): Promise<{ proc: ChildProcess; port: number; stopLifeline: () => void }> {
  mkdirSync(input.userDir, { recursive: true });
  const opts = await chromeLaunchOptions(input.config, input.profile, exe);
  const port = await allocateFreePort();
  const args = [
    ...opts.args, `--user-data-dir=${input.userDir}`, `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1',
    '--disable-blink-features=AutomationControlled', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding',
    '--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling', '--no-service-autorun', '--disable-sync',
    '--disable-background-networking', '--disable-component-update', '--password-store=basic', '--use-mock-keychain',
    '--window-size=1440,900', ...(input.config.browser.headless ? ['--headless=new'] : []), ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank'
  ];
  const proc = spawn(exe, args, { stdio: 'ignore', detached: process.platform !== 'win32' });
  const stopLifeline = attachParentLifeline(proc);
  try {
    await new Promise<void>((resolve, reject) => {
      proc.once('spawn', resolve);
      proc.once('error', reject);
    });
    const timeoutMs = input.cdpTimeoutMs ?? hygieneSettings(input.config).launchCdpTimeoutMs;
    await waitForCdpReady(port, proc, timeoutMs, input.userDir);
    return { proc, port, stopLifeline };
  } catch (error) {
    stopLifeline();
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    throw error;
  }
}

async function spawnCdpBrowser(input: LaunchStealthChromiumInput, exe: string): Promise<{ proc: ChildProcess; port: number }> {
  try {
    return await spawnCdpOnce(input, exe);
  } catch (error) {
    if (!(error instanceof WaymarkError) || error.data?.exitCode !== 21) throw error;
    await new Promise(r => setTimeout(r, 300));
    return await spawnCdpOnce(input, exe);
  }
}

/**
 * Launch Chrome, Edge, or Chromium directly behind StealthCdpProxy (`isLocal: true` CDP, zero Runtime.enable)
 * with bounded cold-spawn concurrency.
 */
export async function launchStealthChromium(input: LaunchStealthChromiumInput): Promise<LaunchedStealthChromium> {
  const exe = findChromiumFamilyExecutable(input.engine, input.executablePath ?? input.config.browser.executablePath);
  if (!exe) {
    throw new WaymarkError('USAGE', `Browser engine "${input.engine}" is not installed on this machine (profile ${input.profile}).`, {
      profile: input.profile, engine: input.engine
    });
  }
  const boot = () => spawnCdpBrowser(input, exe);
  const { proc, port } = await (input.launchGate ? input.launchGate.run(boot) : boot());
  let proxy: StealthProxyHandle | undefined;
  try {
    proxy = await startStealthCdpProxy(`http://127.0.0.1:${port}`, {
      stealthOffscreen: input.stealthOffscreen ?? true
    });
    const browser = await chromium.connectOverCDP(proxy.endpoint, { isLocal: true });
    const context = browser.contexts()[0];
    if (!context) throw new Error(`External ${input.engine} browser exposed no default context`);
    // Disconnect and explicit close join the same cleanup, including the owned process exit.
    let closing: Promise<void> | undefined;
    const close = () => closing ??= Promise.resolve().then(async () => {
      if (browser.isConnected()) await browser.newBrowserCDPSession().then(s => s.send('Browser.close')).catch(() => undefined);
      await browser.close().catch(() => undefined);
      await proxy?.close().catch(() => undefined);
      await stopOwnedBrowser(proc, true);
    });
    browser.once('disconnected', () => void close().catch(() => undefined));
    context.close = close as BrowserContext['close'];
    return { executablePath: exe, proc, proxy, browser, context, port, close };
  } catch (error) {
    await proxy?.close().catch(() => undefined);
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    throw error;
  }
}
