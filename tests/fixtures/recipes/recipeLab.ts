import { copyFileSync, mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import express from 'express';
import { AuditLog } from '../../../src/audit/AuditLog.js';
import { BrowserRuntime } from '../../../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../../../src/capabilities/local.js';
import { ChallengeBroker } from '../../../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../../../src/config.js';
import { pluginsOf } from '../../../src/ecosystem/PluginRuntime.js';
import { RecipeRunner } from '../../../src/ecosystem/recipes/runner.js';
import { recipesOf } from '../../../src/ecosystem/recipes/service.js';
import { createModuleRunner } from '../../../src/schedules/module.js';
import { Scheduler } from '../../../src/schedules/scheduler.js';
import { NO_MODULES, scheduleService } from '../../../src/schedules/service.js';
import { ScheduleStore } from '../../../src/schedules/store.js';
import { mountRecipes } from '../../../src/web/recipeRoutes.js';
import { StudioBackOffice } from './studioBackOffice.js';

/** The recipe service, the one scheduler and its store, with an offline back office in place of the browser. */
export const person = { person: true, label: 'console', via: 'console' as const }, agent = { person: false, label: 'mcp', via: 'agent' as const };
export const RECIPE = 'studio.publish-video';
export const INPUTS = { video: '/uploads/trip.mp4', title: 'Three days on the coast', tags: ['travel'], collection: 'Trips', coverH: '/uploads/h.jpg', coverV: '/uploads/v.jpg', chapters: [{ at: 0, title: 'Arrival' }] };
export const until = async (check: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); };

export function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-recipes-'));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const folder = join(dir, 'packages');
  for (const name of ['studio-publish', 'studio-pack']) {
    mkdirSync(join(folder, name), { recursive: true });
    copyFileSync(new URL(`${name}.waymark.json`, import.meta.url), join(folder, name, 'waymark-package.json'));
  }
  config.ecosystem = { plazaFolders: [folder] };
  const capabilities = createLocalCapabilities(config);
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), capabilities);
  const challenges = new ChallengeBroker(runtime, config, capabilities);
  const recipes = recipesOf(runtime, challenges), office = new StudioBackOffice();
  recipes.runner = new RecipeRunner(recipes.journal, office.driver(), id => recipes.plaza.sitePack(id), runtime.audit);
  recipes.pause = () => 0;
  recipes.plaza.registry.install('site.studio.example', { grant: ['origin:https://studio.example'] }, person);
  let now = Date.parse('2026-12-23T09:00:00Z');
  const store = new ScheduleStore(join(dir, 'schedules.sqlite'));
  const scheduler = Object.assign(new Scheduler(store, async () => { throw new Error('no pages'); }, undefined, () => true, () => now, undefined, {}, createModuleRunner(runtime, pluginsOf(runtime, challenges).runtime)), {});
  const schedules = scheduleService(scheduler, { scripts: async () => [], profiles: () => [{ name: 'default' }], modules: NO_MODULES, now: () => now });
  recipes.useScheduler(scheduler, schedules);
  t.after(async () => { await scheduler.stop(); await runtime.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }); });
  return { dir, runtime, challenges, recipes, office, store, scheduler, schedules, setNow: (at: number) => { now = at; }, getNow: () => now };
}

export async function http(t: TestContext, env: ReturnType<typeof lab>) {
  const app = express();
  app.use(express.json());
  let principal: Record<string, unknown> = { kind: 'local', scopes: [], profiles: '*' };
  mountRecipes(app, { runtime: env.runtime, challenges: env.challenges, principalOf: () => principal as never, scheduler: Object.assign(env.scheduler, { service: env.schedules }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(base + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as Record<string, any> };
  };
  return { call, as: (kind: 'local' | 'token') => { principal = { kind, scopes: ['admin'], profiles: '*', name: 'agent' }; } };
}
