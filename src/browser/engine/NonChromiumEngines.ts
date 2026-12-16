import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { firefox, type Browser, type BrowserContext } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import { needsProxyLogin, proxyPlan } from '../../profiles.js';
import type { AppConfig } from '../../types.js';

export type NonChromiumEngine = 'firefox';

function firefoxCandidates(configured?: string): string[] {
  const list: string[] = [];
  if (configured && configured !== 'auto') list.push(configured);
  if (process.platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    list.push(join(pf, 'Mozilla Firefox\\firefox.exe'), join(pf86, 'Mozilla Firefox\\firefox.exe'));
  } else if (process.platform === 'darwin') {
    list.push('/Applications/Firefox.app/Contents/MacOS/firefox');
  } else {
    list.push('/usr/bin/firefox', '/usr/bin/firefox-esr', '/snap/bin/firefox');
  }
  try {
    const pwFf = firefox.executablePath();
    if (pwFf) list.push(pwFf);
  } catch { /* playwright firefox not installed */ }
  return list;
}

export function findNonChromiumExecutable(_kind: NonChromiumEngine, configured?: string): string | undefined {
  return firefoxCandidates(configured).find(p => existsSync(p));
}

const HOST_PREFS = {
  'dom.webdriver.enabled': false,
  'useAutomationExtension': false,
  'media.peerconnection.enabled': false,
  'browser.startup.homepage': 'about:blank'
};

export async function launchNonChromiumInstance(options: {
  kind: NonChromiumEngine;
  profile: string;
  userDir: string;
  config: AppConfig;
}): Promise<{ browser?: Browser; context: BrowserContext; executablePath: string }> {
  const { kind, profile, userDir, config } = options;
  const exe = findNonChromiumExecutable(kind, config.browser.executablePath);
  if (!exe) {
    throw new WaymarkError('USAGE', `Browser engine "${kind}" is not installed on this machine (profile ${profile}).`, { profile, engine: kind });
  }
  mkdirSync(userDir, { recursive: true });
  const plan = proxyPlan(config, profile);
  if (needsProxyLogin(config, profile)) {
    throw new WaymarkError('USAGE', `Profile ${profile}: proxy credentials are not supported on external ${kind} engine directly.`, { profile });
  }
  let proxy: { server: string } | undefined;
  if (plan.mode === 'fixed') {
    const h = plan.server.host.includes(':') ? `[${plan.server.host}]` : plan.server.host;
    proxy = { server: `${plan.server.scheme}://${h}:${plan.server.port}` };
  }
  const context = await firefox.launchPersistentContext(userDir, {
    executablePath: exe,
    headless: config.browser.headless,
    viewport: { width: 1440, height: 900 },
    ...(proxy ? { proxy } : {}),
    firefoxUserPrefs: HOST_PREFS
  });
  return { browser: context.browser() ?? undefined, context, executablePath: exe };
}
