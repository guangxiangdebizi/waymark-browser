/**
 * One side of a handover as a process of its own, which kills itself at a given step (#142).
 *   side.ts leave <folder> <persona> <step> <seconds> <url>      side.ts take <folder> <persona> <step>
 */
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { join } from 'node:path';
import { liveBrowserOf } from '../../../src/browser/engine/attachedBrowser.js';
import { handoverSettings, takeOver } from '../../../src/browser/engine/handover/adopt.js';
import { leaveBrowser } from '../../../src/browser/engine/handover/leave.js';
import { processMark } from '../../../src/browser/engine/handover/processMark.js';
import { launchStealthChromium } from '../../../src/browser/engine/stealthChromium.js';
import { HANDOVER_VERSION } from '../../../src/core/state/handoverRecord.js';
import type { AppConfig } from '../../../src/types.js';
import { sharedProxyBridgePool } from '../../../src/browser/network/ProxyBridge.js';
import { proxyPlan } from '../../../src/profiles.js';

const [role, root, persona, step, seconds, url] = process.argv.slice(2);
const config = { settingsFile: join(root, 'settings.json'), browser: { userDataDir: root, executablePath: 'auto', headless: true, persona, ...(persona === 'off' ? {} : { geo: 'JP' }) }, network: { checkEgress: false } } as unknown as AppConfig;
const userDir = join(root, 'engine-chromium');
if (step === 'bridge-bound') config.proxy = { default: 'http://user:fixture@127.0.0.1:9' };
const die = (at: string) => { if (at === step) process.kill(process.pid, 'SIGKILL'); };
const say = (line: string) => process.stdout.write(line + '\n');

if (role === 'leave') {
  const { context } = await launchStealthChromium({ config, profile: 'default', engine: 'chromium', userDir, managedProxyPort: async () => 0 });
  await (context.pages()[0] ?? await context.newPage()).goto(url, { waitUntil: 'commit' });
  const browser = liveBrowserOf(context)!, pid = browser.proc.pid!;
  const listener = step === 'bridge-bound' ? { kind: 'bridge' as const, port: sharedProxyBridgePool().portOf('default')! } : undefined;
  const pause = step !== 'unpaused' && browser.persona && { persona: browser.persona };
  say(`browser ${pid}`);
  // Long enough for a page that keeps moving to be anywhere in its cycle.
  if (step === 'moving' || step === 'unpaused') await new Promise(resolve => setTimeout(resolve, 1500 + Math.random() * 500));
  if (step.startsWith('+')) setTimeout(() => process.kill(process.pid, 'SIGKILL'), Number(step));
  await leaveBrowser({
    userDir, framesUnderWay: () => browser.framesUnderWay(),
    stopLifeline: async () => { die('written'); await browser.stopLifeline(); die('unwatched'); },
    disconnect: async () => { await browser.disconnect(); die('disconnected'); }
  }, {
    version: HANDOVER_VERSION, app: 'test', createdAt: new Date().toISOString(), profile: 'default', engine: 'chromium', executablePath: browser.executablePath, pid, started: processMark(pid)!, port: browser.port,
    engineVersion: browser.engineChrome!, listener, route: handoverSettings(config, 'default', listener).route, identity: { launched: browser.identity, ...(browser.persona ? { persona: browser.persona } : {}) }, pages: []
  }, Number(seconds) * 1000, pause || undefined);
  say('left');
  // Alive on purpose: whether this process ends in order or not makes no difference from here.
  setTimeout(() => process.exit(0), step === 'stays' ? 30_000 : 0);
} else {
  // The words to the keeper are the steps: `claim`, `release`, `done`, and each with the answer to it.
  const write = net.Socket.prototype.write;
  net.Socket.prototype.write = function (this: net.Socket, ...args: any[]) {
    const ask = /"do":"(\w+)"/.exec(String(args[0]))?.[1];
    if (ask) { die(`before ${ask}`); (this as EventEmitter).once('data', () => die(`after ${ask}`)); }
    return (write as any).apply(this, args);
  } as typeof write;
  const taken = await takeOver({ config, profile: 'default', userDir, record: () => die('attached'),
    restoreListener: async listener => {
      await sharedProxyBridgePool().ensurePort('default', proxyPlan(config, 'default'), listener.port);
      die('bridge-bound');
    }
  });
  say(JSON.stringify(taken?.outcome ?? null));
  if (taken?.browser) say(await taken.browser.context.pages()[0].evaluate(() => `${Intl.DateTimeFormat().resolvedOptions().timeZone} ${document.title}`).catch(() => 'moved on'));
  die('end');
  if (step === 'moving') { say('running'); await new Promise(resolve => setTimeout(resolve, 2500)); say(`closing ${Date.now()}`); }
  await taken?.browser?.close();
  process.exit(0);
}
