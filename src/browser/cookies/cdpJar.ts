import { spawn } from 'node:child_process';
import type { Browser } from 'playwright-core';
import type { JarCookie, JarPort } from '../../core/syncPorts.js';
import { readCdpCookies } from '../Cookies.js';
import { askToClose, stopOwnedBrowser } from '../engine/ownedProcess.js';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A whole cookie jar over DevTools, for sync (#123). The browser opens its own cookies, whatever its system sealed them
 * with, and seals what it is given for the system it runs on, so no key of one computer is ever needed on another.
 * DevTools' own form is kept: Playwright's leaves out the priority, the source and the partition of a cookie.
 */
const ACCEPTED = ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sourceScheme', 'sourcePort', 'partitionKey'] as const;
const settable = (cookie: JarCookie) => ({
  ...Object.fromEntries(ACCEPTED.flatMap(name => cookie[name] === undefined ? [] : [[name, cookie[name]]])),
  ...(typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.session !== true ? { expires: cookie.expires } : {})
}) as { name: string; value: string };
const keyOf = (cookie: Pick<JarCookie, 'domain' | 'path' | 'name'>) => `${cookie.domain}|${cookie.path}|${cookie.name}`;

/** A browser that is on its way out may never answer. */
const ANSWER_MS = 5000;
async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('The browser did not answer about its cookies in time')), ANSWER_MS); })]); }
  finally { clearTimeout(timer); }
}

export function jarOf(browser: Pick<Browser, 'newBrowserCDPSession'>): JarPort {
  const withSession = async <T>(work: (cdp: Awaited<ReturnType<Browser['newBrowserCDPSession']>>) => Promise<T>) => {
    const cdp = await browser.newBrowserCDPSession();
    try { return await inTime(work(cdp)); } finally { await cdp.detach().catch(() => undefined); }
  };
  const read = () => withSession(async cdp => (await cdp.send('Storage.getCookies')).cookies as unknown as JarCookie[]);
  return {
    read,
    async replace(cookies) {
      const now = Date.now() / 1000, wanted = cookies.filter(cookie => !(typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires < now));
      await withSession(async cdp => {
        await cdp.send('Storage.clearCookies');
        // One cookie the browser refuses must not cost the others.
        if (wanted.length) await cdp.send('Storage.setCookies', { cookies: wanted.map(settable) }).catch(async () => { for (const cookie of wanted) await cdp.send('Storage.setCookies', { cookies: [settable(cookie)] }).catch(() => undefined); });
      });
      const there = new Set((await read()).map(keyOf));
      return { refused: wanted.map(keyOf).filter(key => !there.has(key)) };
    }
  };
}

const START_MS = 20_000;

/**
 * The cookies of a profile whose browser is closed: its own program opens them, for a moment, without a window, a page
 * or the network. Cookies that end with the browser are gone by then.
 */
export async function readClosedJar(executablePath: string, userDir: string): Promise<JarCookie[]> {
  if (!['Default/Network/Cookies', 'Default/Cookies'].some(path => existsSync(join(userDir, ...path.split('/'))))) return [];
  const portFile = join(userDir, 'DevToolsActivePort');
  rmSync(portFile, { force: true });
  const proc = spawn(executablePath, [`--user-data-dir=${userDir}`, '--headless=new', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--no-first-run', '--no-default-browser-check',
    '--password-store=basic', '--use-mock-keychain', '--disable-sync', '--disable-background-networking', '--disable-component-update', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
    ...(process.platform === 'linux' ? ['--no-sandbox'] : []), 'about:blank'], { stdio: 'ignore', detached: true, windowsHide: true });
  let failure: Error | undefined;
  proc.once('error', error => { failure = error; });
  try {
    for (const until = Date.now() + START_MS; ;) {
      const [port] = existsSync(portFile) ? readFileSync(portFile, 'utf8').split('\n') : [];
      if (port) {
        const cookies = await readCdpCookies(`http://127.0.0.1:${port.trim()}`) as unknown as JarCookie[];
        await askToClose(Number(port));
        return cookies;
      }
      if (failure || proc.exitCode !== null || proc.signalCode !== null || Date.now() > until) throw failure ?? new Error('The browser did not open the profile to read its cookies');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  } finally {
    await stopOwnedBrowser(proc, true).catch(() => undefined);
    rmSync(portFile, { force: true });
  }
}
