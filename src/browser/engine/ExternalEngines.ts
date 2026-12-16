import { EngineLeases } from './EngineLeases.js';
import { join } from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { hygieneSettings } from '../../core/options.js';
import { acquireUserDataLock } from '../../core/userDataLock.js';
import { WaymarkError } from '../../errors.js';
import { type ConcreteEngine, profileDataDir, proxyPlan, resolveEnginePolicy } from '../../profiles.js';
import type { AppConfig } from '../../types.js';
import { LaunchGate } from './LaunchGate.js';
import { findNonChromiumExecutable, launchNonChromiumInstance } from './NonChromiumEngines.js';
import { findChromiumFamilyExecutable, launchStealthChromium } from './stealthChromium.js';

export function findEngineExecutable(kind: 'chrome' | 'edge' | 'chromium' | 'firefox', configured?: string): string | undefined {
  if (kind === 'firefox') return findNonChromiumExecutable(kind, configured);
  return findChromiumFamilyExecutable(kind, configured);
}

interface ActiveInstance {
  directStorage?: string;
  engine: Exclude<ConcreteEngine, 'electron'>;
  profile: string;
  browser?: Browser;
  context: BrowserContext;
  usedInitialBlank: boolean;
  close: () => Promise<void>;
}

/**
 * Dynamic multi-engine browser pool: lets individual profiles or host rules run in native Google Chrome,
 * Microsoft Edge, Chromium, or Firefox alongside or instead of Electron.
 */
export class ExternalEnginePool {
  private readonly leases = new EngineLeases<ActiveInstance>(() => hygieneSettings(this.config));
  private readonly externalPages = new WeakSet<Page>();
  private readonly pageEngines = new WeakMap<Page, ConcreteEngine>();
  private readonly contextProfiles = new WeakMap<BrowserContext, string>();
  private readonly launchGate = new LaunchGate(() => hygieneSettings(this.config).maxConcurrentLaunches);

  constructor(
    private readonly config: AppConfig,
    private readonly onLaunch?: (detail: { driver: string; profile: string; executablePath: string }) => void
  ) {}

  getLaunchGate(): LaunchGate { return this.launchGate; }

  chooseExternal(profile: string, url: string | undefined, hasDesktopShell: boolean): Exclude<ConcreteEngine, 'electron'> | undefined {
    const policy = resolveEnginePolicy(this.config, profile, url);
    if (policy === 'electron') {
      if (!hasDesktopShell) throw new WaymarkError('USAGE', `Profile ${profile} requests engine "electron", which is only available in desktop mode.`, { profile });
      return undefined;
    }
    if (policy === 'auto') {
      if (findEngineExecutable('chrome')) return 'chrome';
      if (findEngineExecutable('edge')) return 'edge';
      return hasDesktopShell ? undefined : 'chromium';
    }
    if (policy === 'chromium' && !hasDesktopShell) return undefined;
    return policy;
  }

  has(page: Page): boolean { return this.externalPages.has(page); }
  engineOf(page: Page): ConcreteEngine | undefined { return this.pageEngines.get(page); }
  profileOfContext(ctx: BrowserContext): string | undefined { return this.contextProfiles.get(ctx); }

  // A CDP-connected context's request client does not inherit Chromium's proxy command line.
  // Refuse non-direct launches and later routing changes rather than sending outside the profile.
  loginBinding(page: Page) {
    const profile = this.contextProfiles.get(page.context());
    const engine = this.pageEngines.get(page);
    if (!profile || page.isClosed() || (engine !== 'chrome' && engine !== 'edge' && engine !== 'chromium')) return;
    const instance = this.leases.get(profile + ':' + engine);
    if (!instance?.directStorage || !instance.browser?.isConnected() || instance.context !== page.context()) return;
    if (proxyPlan(this.config, profile).mode !== 'direct') return;
    return { profile, engine, page, path: instance.directStorage } as const;
  }

  contextIfOpen(profile: string): BrowserContext | undefined {
    for (const inst of this.leases.active()) if (inst.profile === profile && (!inst.browser || inst.browser.isConnected())) return inst.context;
    return undefined;
  }

  async openPage(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void): Promise<Page> {
    return this.leases.open(`${profile}:${engine}`, () => this.launchInstance(profile, engine, registerPage), inst => this.newPage(inst));
  }

  private async newPage(inst: ActiveInstance) {
    const { engine } = inst;
    const mark = (p: Page) => {
      this.externalPages.add(p);
      this.pageEngines.set(p, engine);
      return p;
    };
    if (!inst.usedInitialBlank) {
      const blank = inst.context.pages().find(p => !p.isClosed() && (p.url() === 'about:blank' || p.url() === ''));
      if (blank) { inst.usedInitialBlank = true; return mark(blank); }
    }
    inst.usedInitialBlank = true;
    return mark(await inst.context.newPage());
  }

  private async launchInstance(profile: string, engine: Exclude<ConcreteEngine, 'electron'>, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const userDir = join(profileDataDir(this.config, profile), `engine-${engine}`);
    const direct = proxyPlan(this.config, profile).mode === 'direct';
    const lock = acquireUserDataLock(userDir, { role: 'control', port: this.config.server?.port });
    try {
      const active = engine === 'firefox'
        ? await this.launchGecko(profile, engine, userDir, registerPage)
        : await this.launchChromium(profile, engine, userDir, registerPage);
      if (direct) active.directStorage = userDir;
      const close = active.close;
      active.close = () => close().finally(() => lock.release());
      return active;
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  private async launchGecko(profile: string, engine: 'firefox', userDir: string, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const result = await this.launchGate.run(() => launchNonChromiumInstance({ kind: engine, profile, userDir, config: this.config }));
    try {
      this.contextProfiles.set(result.context, profile);
      for (const p of result.context.pages()) { this.externalPages.add(p); this.pageEngines.set(p, engine); }
      result.context.on('page', p => { this.externalPages.add(p); this.pageEngines.set(p, engine); registerPage(p); });
      this.onLaunch?.({ driver: engine, profile, executablePath: result.executablePath });
      const close = () => result.browser ? result.browser.close() : result.context.close();
      return { engine, profile, browser: result.browser, context: result.context, usedInitialBlank: false, close };
    } catch (error) {
      await (result.browser ? result.browser.close() : result.context.close()).catch(() => undefined);
      throw error;
    }
  }

  private async launchChromium(profile: string, engine: 'chrome' | 'edge' | 'chromium', userDir: string, registerPage: (page: Page) => void): Promise<ActiveInstance> {
    const started = await launchStealthChromium({
      config: this.config, profile, engine, userDir,
      launchGate: this.launchGate,
      stealthOffscreen: true
    });
    try {
      this.contextProfiles.set(started.context, profile);
      for (const p of started.context.pages()) { this.externalPages.add(p); this.pageEngines.set(p, engine); }
      started.context.on('page', p => { this.externalPages.add(p); this.pageEngines.set(p, engine); registerPage(p); });
      this.onLaunch?.({ driver: engine, profile, executablePath: started.executablePath });
      return { engine, profile, browser: started.browser, context: started.context, usedInitialBlank: false, close: started.close };
    } catch (error) {
      await started.close().catch(() => undefined);
      throw error;
    }
  }

  closeProfile(profile?: string): Promise<void> { return this.leases.closeProfile(profile); }

  closeAll(): Promise<void> { return this.closeProfile(); }
}
