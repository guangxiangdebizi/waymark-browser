import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import electronPath from 'electron';
import { chromium, type Page } from 'playwright-core';
import { desktopEnv } from '../../../src/app/desktopEnv.js';
import { Instance, sleep, until } from './rig.js';

export interface Tab { id: number; url: string; title: string; active: boolean; owner: string; profile?: string; canGoBack: boolean }

/** The same as Instance, but the app with its window (#496). Its window is on no desktop, and its icons go to the folder of the test. */
export class Desktop extends Instance {
  /** Where the app ends itself (dying.mjs); one start has it. */
  dies = '';
  /** The release to start: this checkout, or the folder of another one. */
  release = process.env.TEST_RELEASE ?? '';
  /** The next start is one in server mode, on the same data. */
  asServer = false;

  protected override launch(): ChildProcess {
    if (this.asServer) return super.launch();
    const env = desktopEnv({
      WAYMARK_HOME: join(this.root, 'home'), WAYMARK_CONFIG: join(this.root, 'config.json'), WAYMARK_PORT: String(this.port), WAYMARK_INPROCESS: '1', WAYMARK_ROLLOUT_BACKGROUND: '1',
      WAYMARK_START_WINDOW: 'none', TEST_DIES: this.dies, TEST_RELEASE: this.release && resolve(this.release)
    });
    this.dies = '';
    const extra = (process.env.WAYMARK_ELECTRON_ARGS ?? '').split(/\s+/).filter(Boolean);
    return spawn(electronPath as unknown as string, [...extra, resolve('tests/fixtures/handover/dying.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  }

  /** The page that is the frame of the window, or another one in it, through a DevTools connection that ends with the call. */
  async inWindow<T>(work: (page: Page) => Promise<T>, address = 'agent-shell=1'): Promise<T> {
    const [port] = readFileSync(join(this.profile, 'DevToolsActivePort'), 'utf8').split(/\r?\n/);
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    try {
      let page: Page | undefined;
      await until(address, () => { page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().includes(address)); return page; });
      return await work(page!);
    } finally { await browser.close(); }
  }
  shell = <T = any>(expression: string): Promise<T> => this.inWindow(page => page.evaluate(`agentShell.${expression}`) as Promise<T>);

  /** Whether the view of a tab shows a picture of its page. */
  picture = (page: number): Promise<boolean> => this.inWindow(async view => {
    if (process.env.WAYMARK_E2E_SHOTS) { await sleep(1500); await view.screenshot({ path: join(process.env.WAYMARK_E2E_SHOTS, `view-${page}.png`) }); }
    return await view.waitForFunction('document.getElementById("screen")?.naturalWidth > 0', undefined, { timeout: 15_000 }).then(() => true, () => false);
  }, `/copilot/${page}?waymark-mirror=1`);

  /** The tabs as the window shows them, from left to right. */
  async strip(): Promise<Tab[]> {
    return await this.inWindow(async shell => {
      // What is on the way to the page of the window arrives within the pause that main makes between two of them.
      await sleep(400);
      const ids = await shell.locator('[role=tab][data-id]').evaluateAll(tabs => tabs.map(tab => Number((tab as HTMLElement).dataset.id)));
      const tabs = await shell.evaluate('agentShell.list()') as Tab[];
      return ids.flatMap(id => tabs.find(tab => tab.id === id) ?? []);
    });
  }

  /** As a person ends it: nothing is left open. */
  override async stop(): Promise<void> {
    await this.api('POST', '/api/restart/quit', { force: true });
    await this.running!.exited;
  }
}
