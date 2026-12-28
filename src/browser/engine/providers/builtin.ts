import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, firefox } from 'playwright-core';
import type { EngineHost, EngineProviderDescriptor } from '../../../core/engineProvider.js';

/**
 * The engines Waymark drives out of the box (#99), as data: where each one is installed and how its version is read.
 * Chrome, Edge and Chromium run behind StealthCdpProxy, which provides the `cdp.*` capabilities; Gecko engines take
 * their identity by preferences and script. Adding an engine is one more descriptor here, not a branch in dispatch code.
 */

const CDP = ['cdp.stealthProxy', 'cdp.geolocation', 'cdp.deviceMetrics'] as const;
const programFiles = (host: EngineHost) => ({
  pf: host.env['PROGRAMFILES'] ?? 'C:\\Program Files',
  pf86: host.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
  local: host.env['LOCALAPPDATA'] ?? join(host.home, 'AppData', 'Local')
});
const own = (configured?: string) => configured && configured !== 'auto' ? [configured] : [];

function chromePaths(host: EngineHost): string[] {
  if (host.platform === 'win32') {
    const { pf, pf86, local } = programFiles(host);
    return [join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(local, 'Google', 'Chrome', 'Application', 'chrome.exe')];
  }
  if (host.platform === 'darwin') return ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(host.home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')];
  return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
}

function edgePaths(host: EngineHost): string[] {
  if (host.platform === 'win32') {
    const { pf, pf86, local } = programFiles(host);
    return [join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe')];
  }
  if (host.platform === 'darwin') return ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', join(host.home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge')];
  return ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/microsoft/msedge/msedge'];
}

function playwrightCache(host: EngineHost): string {
  const named = host.env.PLAYWRIGHT_BROWSERS_PATH?.trim();
  if (named && named !== '0') return named;
  if (host.platform === 'win32') return join(programFiles(host).local, 'ms-playwright');
  if (host.platform === 'darwin') return join(host.home, 'Library', 'Caches', 'ms-playwright');
  return join(host.home, '.cache', 'ms-playwright');
}

/** Playwright's downloaded Chromium builds, newest revision first. */
function playwrightChromium(host: EngineHost): string[] {
  const root = playwrightCache(host);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const revisions = names.map(name => ({ name, rev: /^chromium-(\d+)$/.exec(name)?.[1] })).filter(item => item.rev).sort((a, b) => Number(b.rev) - Number(a.rev));
  return revisions.flatMap(({ name }) => host.platform === 'win32'
    ? [join(root, name, 'chrome-win64', 'chrome.exe'), join(root, name, 'chrome-win', 'chrome.exe')]
    : host.platform === 'darwin'
      ? [join(root, name, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'), join(root, name, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium')]
      : [join(root, name, 'chrome-linux64', 'chrome'), join(root, name, 'chrome-linux', 'chrome')]);
}

function standaloneChromium(host: EngineHost): string[] {
  if (host.platform === 'win32') {
    const { pf, pf86, local } = programFiles(host);
    return [join(local, 'Chromium', 'Application', 'chrome.exe'), join(pf, 'Chromium', 'Application', 'chrome.exe'), join(pf86, 'Chromium', 'Application', 'chrome.exe')];
  }
  if (host.platform === 'darwin') return ['/Applications/Chromium.app/Contents/MacOS/Chromium', join(host.home, 'Applications/Chromium.app/Contents/MacOS/Chromium')];
  return ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'];
}

function bundled(read: () => string): string[] {
  try { const path = read(); return path ? [path] : []; } catch { return []; }
}

function firefoxPaths(host: EngineHost): string[] {
  if (host.platform === 'win32') {
    const { pf, pf86 } = programFiles(host);
    return [join(pf, 'Mozilla Firefox', 'firefox.exe'), join(pf86, 'Mozilla Firefox', 'firefox.exe')];
  }
  if (host.platform === 'darwin') return ['/Applications/Firefox.app/Contents/MacOS/firefox', join(host.home, 'Applications/Firefox.app/Contents/MacOS/firefox')];
  return ['/usr/bin/firefox', '/usr/bin/firefox-esr', '/snap/bin/firefox'];
}

function camoufoxPaths(host: EngineHost): string[] {
  if (host.platform === 'win32') return [join(programFiles(host).local, 'camoufox', 'camoufox.exe'), join(host.home, '.camoufox', 'camoufox.exe')];
  if (host.platform === 'darwin') return ['/Applications/Camoufox.app/Contents/MacOS/camoufox', join(host.home, 'Applications/Camoufox.app/Contents/MacOS/camoufox')];
  return ['/usr/bin/camoufox', join(host.home, '.local/share/camoufox/camoufox'), join(host.home, '.camoufox/camoufox')];
}

export const BUILTIN_ENGINES: readonly EngineProviderDescriptor[] = [
  // System Chrome and Edge are never reported as "chromium" (#76), and take no configured path: that one is Chromium's.
  { id: 'chrome', channel: 'browser.cdp', family: 'chromium', label: 'Google Chrome', version: 'folder-on-windows', builtin: CDP, candidates: chromePaths },
  { id: 'edge', channel: 'browser.cdp', family: 'chromium', label: 'Microsoft Edge', version: 'folder-on-windows', builtin: CDP, candidates: edgePaths },
  {
    id: 'chromium', channel: 'browser.cdp', family: 'chromium', label: 'Chromium', version: 'folder-on-windows', builtin: CDP,
    candidates: (host, configured) => [...own(configured), ...own(host.env.WAYMARK_CHROME?.trim()), ...bundled(() => chromium.executablePath()), ...playwrightChromium(host), ...standaloneChromium(host)]
  },
  {
    id: 'camoufox', channel: 'browser.cdp', family: 'gecko', label: 'Camoufox', version: 'flag', builtin: [],
    candidates: (host, configured) => [...own(host.env.CAMOUFOX_EXECUTABLE_PATH?.trim()), ...own(configured), ...camoufoxPaths(host)]
  },
  {
    id: 'firefox', channel: 'browser.cdp', family: 'gecko', label: 'Firefox', version: 'flag', builtin: [],
    // Only Playwright's own build speaks the protocol Waymark drives Gecko with, so it goes before an ordinary Firefox.
    candidates: (host, configured) => [...own(configured), ...bundled(() => firefox.executablePath()), ...firefoxPaths(host)]
  }
];

/** The order `engine: "auto"` tries external engines in (#90): real Chrome first, then Edge, then Chromium. */
export const AUTO_ENGINE_ORDER = ['chrome', 'edge', 'chromium'] as const;
