import { layoutOf } from '../browser/input/phone.js';
import { readGesture, inputCounts } from '../core/manualInput.js';
import { replay } from '../browser/input/ReplayExecutor.js';
import { pageInput } from '../browser/input/device.js';
import type express from 'express';
import type { Page } from 'playwright-core';
import type { AppConfig } from '../types.js';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { openHelp, type HumanHelp } from '../tasks/HumanHelp.js';
import { copilotHtml } from '../web/copilot.js';
import { OWN_PICTURES } from '../web/console.js';
import { readFileSync } from 'node:fs';
import { mountLiveView } from './liveViewWs.js';
import type { AccessControl } from './accessControl.js';
import { LiveContacts, type Channel } from './liveContacts.js';
import { LiveHands } from './liveHands.js';

async function captureJpeg(page: Page): Promise<Buffer> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 });
    return Buffer.from(shot.data, 'base64');
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

function mountPages(app: express.Express, config: AppConfig, runtime: BrowserRuntime) {
  app.get('/api/copilot/tabs', async (_req, res) => {
    res.set('Cache-Control','no-store').json(await runtime.liveTabs());
  });
  for (const name of ['i18n.cjs', 'copilot.js', 'copilot-channel.js', 'copilot-input.js', 'copilot-grid.js']) {
    app.get('/assets/' + name, (_req, res) => res.type('application/javascript').send(
      readFileSync(new URL('../app/shell/' + name, import.meta.url), 'utf8')));
  }

  app.get('/copilot/:pageId', (req, res) => {
    const pageId = Number(req.params.pageId);
    if (!Number.isInteger(pageId) || pageId <= 0) { res.status(400).send('Invalid pageId'); return; }
    res.set('Content-Security-Policy', `frame-ancestors 'none'; script-src 'self'; object-src 'none'; base-uri 'none'; ${OWN_PICTURES}`).type('html').send(copilotHtml(pageId, config.uiLanguage));
  });
}

export function attachCopilotApi(app: express.Express, config: AppConfig, runtime: BrowserRuntime, help: HumanHelp, access?: AccessControl) {
  const inflightFrames = new Map<number, Promise<Buffer>>();
  const contacts = new LiveContacts(runtime);
  const hands = new LiveHands(runtime);

  mountPages(app, config, runtime);
  async function meta(pageId: number, viewer?: Channel | string) {
    const page = runtime.livePage(pageId);
    const profile = await runtime.profileOf(pageId);
    const taskId = runtime.tabOwnership.get(pageId)?.taskId;
    const pending = help.pending(pageId) ?? (taskId ? help.list().find(item => item.taskId === taskId && openHelp(item)) : undefined);
    const title = await page.title().catch(() => '') || runtime.pageLocation(pageId).title || '';
    const tabs = (await runtime.liveTabs()).filter(tab => tab.profile === profile);
    return { ok: true, pageId, url: page.url(), title, profile, tabs, input: pageInput(page), layout: layoutOf(page),
      held: viewer ? hands.renew(pageId, viewer) : false, engine: runtime.externalEngine(page) ?? 'electron', help: pending ?? null };
  }

  app.get('/api/copilot/:pageId/meta', async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store').json(await meta(Number(req.params.pageId), req.get('x-live-view')));
    } catch (error) {
      res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get('/api/copilot/:pageId/frame', async (req, res) => {
    const pageId = Number(req.params.pageId);
    try {
      let pending = inflightFrames.get(pageId);
      if (!pending) {
        pending = captureJpeg(runtime.livePage(pageId)).finally(() => inflightFrames.delete(pageId));
        inflightFrames.set(pageId, pending);
      }
      res.setHeader('Cache-Control', 'no-store');
      res.type('image/jpeg').send(await pending);
    } catch (error) {
      res.status(404).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });

  async function input(pageId: number, body: unknown, viewer: Channel | string, res?: express.Response) {
    const channel = typeof viewer === 'string' ? undefined : viewer;
    const packet = body as {kind?: string; held?: boolean};
    if (!hands.available(pageId, viewer)) return 409;
    if (packet?.kind === 'human.hold' && typeof packet.held === 'boolean') {
      if (!packet.held) { hands.drop(pageId, viewer); return 200; }
      return hands.take(pageId, viewer) ? 200 : 409;
    }
    if (packet?.kind === 'human.stream') {
      return await contacts.accept(pageId, body, channel, res, () => hands.take(pageId, viewer)) ? 200 : 409;
    }
    const samples = readGesture(body);
    if (!samples) return 400;
    if (samples[0].type !== 'pointermove' && !hands.take(pageId, viewer)) return 409;
    const detail = inputCounts(samples);
    try {
      await runtime.manualInput(pageId, page => {
        if (channel && channel.page !== page) throw new Error('Target changed');
        return replay(page, samples, pageInput(page) === 'touch', channel?.session, channel?.signal);
      });
      runtime.audit.record({ action: 'human.raw', pageId, status: 'success', detail });
      return 200;
    } catch {
      runtime.audit.record({ action: 'human.raw', pageId, status: 'warning', detail });
      return 409;
    }
  }

  app.post('/api/copilot/:pageId/act', async (req, res) => {
    const pageId = Number(req.params.pageId);
    const viewer = req.get('x-live-view') ?? 'http';
    const status = await input(pageId, req.body, viewer, res).catch(() => 409);
    if (status === 200) res.json({ ok: true, held: hands.renew(pageId, viewer) });
    else res.status(status).json({ ok: false, error: status === 400 ? 'Incomplete or unsupported gesture. Nothing sent; repeat it.'
      : 'Delivery interrupted. Check the page before trying again.' });
  });
  return mountLiveView(app, { runtime, meta, input, hands }, access);
}
