import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chromium, type Browser } from 'playwright-core';
import { startServer } from '../../src/server.js';
import type { HumanHelp } from '../../src/tasks/HumanHelp.js';
import { startSite, startStand, type Site, type Stand } from './stand.js';

/**
 * A person takes over at a challenge and gives the tab back. An agent, a client of the real MCP server, has a form half
 * filled in; what reached the site is read from the site's own record. `native`: the person's input goes straight
 * into the tab, as in a window of the browser. `projected`: it goes through Waymark's live view of the tab, clicked
 * in a second browser.
 */
export const SURFACES = ['native', 'projected'] as const;
export const OUTCOMES = ['solved', 'not solved', 'solved on another site', 'cancelled', 'solved, then repeated'] as const;
export type Surface = typeof SURFACES[number];
export type Outcome = typeof OUTCOMES[number];

export interface TakeoverRow { surface: Surface; outcome: Outcome; round: number; ok: boolean; checks: Record<string, boolean>; writesDuringPause: number; submissions: number; ms: number; problem?: string }

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:40px} button,input{font:inherit;padding:8px}</style></head><body>${body}</body></html>`;
const PLACED = page('Order placed', '<h1>Order placed</h1>');
const SOLVE = { x: 160, y: 60 };

/** An order form that takes orders only when its challenge has been passed. The button of the challenge stands where a person's click goes. */
function orderPage(outcome: Outcome, path: string, passed: boolean, other: string): string {
  const press = outcome === 'not solved' ? `this.nextElementSibling.textContent = 'Try again'` : outcome === 'solved on another site' ? `location.href = '${other}${path}/check'` : `document.getElementById('gate').remove(); document.getElementById('place').disabled = false; window.passed = true`;
  const gate = passed ? '' : `<div id="gate" class="captcha verify-box" style="position:absolute;left:40px;top:20px;width:420px;height:90px;background:#eee"><button style="position:absolute;left:20px;top:20px;width:200px;height:40px" onclick="${press.replaceAll('"', '&quot;')}">I am not a robot</button><span></span></div>`;
  return page('Order', `${gate}<div style="margin-top:110px"><h1>Order</h1><form method="post" action="${path}"><label>Amount <input name="amount"></label> <button id="place" ${passed ? '' : 'disabled'}>Place order</button></form></div>`);
}

const freePort = async () => { const probe = createServer(); await new Promise<void>(done => probe.listen(0, '127.0.0.1', done)); const { port } = probe.address() as AddressInfo; await new Promise(done => probe.close(done)); return port; };
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
async function until<T>(check: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(60)) { const value = await check(); if (value) return value as NonNullable<T>; }
  throw new Error(`waited in vain for ${what}`);
}

interface Scene { stand: Stand; site: Site; api: string; call: (tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean } & Record<string, any>>; person: Browser }

/** The person's click at a point of the tab. */
async function press({ stand, api, person }: Scene, surface: Surface, tab: number, at: { x: number; y: number }): Promise<void> {
  const live = await stand.runtime.getPage(tab);
  if (surface === 'native') { await live.mouse.click(at.x, at.y); return; }
  const size = await live.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight })), view = await person.newPage();
  try {
    await view.goto(`${api}/copilot/${tab}`);
    const screen = view.locator('#screen');
    await until(() => screen.evaluate(el => (el as HTMLImageElement).naturalWidth > 0), 'the live view');
    const box = (await screen.boundingBox())!, sent = view.waitForResponse(reply => reply.url().includes('/act'));
    await view.mouse.click(box.x + at.x / size.width * box.width, box.y + at.y / size.height * box.height);
    await sent;
  } finally { await view.close(); }
}

async function handBack({ api }: Scene, help: string, how: 'resolve' | 'cancel') {
  const reply = await fetch(`${api}/api/human-help/${help}/${how}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  return reply.status;
}

async function round(scene: Scene, surface: Surface, outcome: Outcome, index: number): Promise<TakeoverRow> {
  const { stand, site, call } = scene, started = Date.now(), path = `/order/${OUTCOMES.indexOf(outcome)}/${surface}-${index}`, checks: Record<string, boolean> = {};
  const row = (more: Partial<TakeoverRow>): TakeoverRow => ({ surface, outcome, round: index, ok: false, checks, writesDuringPause: 0, submissions: 0, ms: Date.now() - started, ...more });
  const orders = () => site.received.filter(item => item.path === path).length;
  const { page: opened, id } = await call('tabs', { action: 'new' }) as { page?: number; id?: number }, tab = (id ?? opened)!;
  try {
    const arrived = await call('navigate', { page: tab, url: site.base + path }), job = arrived.challenge?.id as string | undefined;
    if (!job) return row({ problem: 'the challenge was not noticed' });
    const refs = Object.values((await call('snapshot', { page: tab })).refs as Record<string, { ref: string; name: string }>), ref = (name: string) => refs.find(item => item.name === name)!.ref;
    await call('act', { page: tab, kind: 'fill', fields: [{ ref: ref('Amount'), value: '42' }] });
    const owner = stand.runtime.tabOwnership.get(tab)?.taskId;
    await call('challenge', { action: 'human_start', id: job });
    const help = await until(() => (stand.runtime.humanHelp as unknown as HumanHelp).list().find(item => item.page === tab && ['pending', 'claimed'].includes(item.status)), 'the request for a person');
    const blocked = await call('act', { page: tab, kind: 'click', find: { role: 'button', name: 'Place order' } });
    checks.agentHeldOff = blocked.isError;
    if (outcome !== 'cancelled') await press(scene, surface, tab, SOLVE);
    if (outcome === 'solved on another site') {
      await until(async () => new URL((await stand.runtime.getPage(tab)).url()).hostname === 'localhost', 'the other site');
      await press(scene, surface, tab, SOLVE);
      await until(async () => (await stand.runtime.getPage(tab)).url().includes('passed'), 'the way back');
    }
    const writesDuringPause = orders();
    const waiting = call('await_human_help', { id: help.id, timeoutMs: 15_000 });
    await handBack(scene, help.id, outcome === 'cancelled' ? 'cancel' : 'resolve');
    const answer = await waiting;
    checks.agentToldHow = answer.status === (outcome === 'cancelled' ? 'cancelled' : 'resolved');
    if (outcome === 'solved, then repeated') await handBack(scene, help.id, 'resolve');
    checks.stillTheAgentsTab = owner !== undefined && stand.runtime.tabOwnership.get(tab)?.taskId === owner;
    const kept = await (await stand.runtime.getPage(tab)).evaluate(() => (document.querySelector('[name=amount]') as HTMLInputElement | null)?.value);
    if (outcome !== 'solved on another site') checks.halfFilledFormKept = kept === '42';
    const solved = outcome.startsWith('solved');
    if (solved) {
      if (outcome === 'solved on another site') await call('act', { page: tab, kind: 'fill', find: { role: 'textbox', name: 'Amount' }, value: '42' });
      const place = () => call('act', { page: tab, kind: 'click', find: { role: 'button', name: 'Place order' } });
      const placed = await place();
      if (outcome === 'solved, then repeated') await place();
      checks.agentMayGoOn = !placed.isError;
    } else {
      const look = await call('snapshot', { page: tab });
      if (outcome === 'not solved') checks.challengeSeenAgain = Boolean(look.challenge) && look.challenge.status !== 'resolved_unverified';
      checks.agentMayGoOn = !(await call('act', { page: tab, kind: 'fill', find: { role: 'textbox', name: 'Amount' }, value: '43' })).isError;
    }
    await wait(300);
    checks.nothingWrittenDuringPause = writesDuringPause === 0;
    checks.submittedOnce = orders() === (solved ? 1 : 0);
    return row({ ok: Object.values(checks).every(Boolean), writesDuringPause, submissions: orders() });
  } catch (error) { return row({ problem: (error as Error).message.split('\n')[0], submissions: orders() }); }
  finally { await call('tabs', { action: 'close', page: tab }).catch(() => undefined); }
}

export async function runTakeoverSet(opts: { rounds: number; headless: boolean; log(line: string): void }): Promise<TakeoverRow[]> {
  let other = '';
  const site = await startSite(path => {
    const [, order, which] = path.split('/');
    if (order !== 'order') return undefined;
    // The other site's check, and its way back to the form.
    if (path.endsWith('/check')) return page('Check', `<button style="position:absolute;left:60px;top:40px;width:200px;height:40px" onclick="location.href='${site.base}${path.replace('/check', '/passed')}'">I am not a robot</button>`);
    return orderPage(OUTCOMES[Number(which)], path.replace('/passed', ''), path.endsWith('/passed'), other);
  }, () => PLACED);
  other = site.other;
  const port = await freePort(), stand = await startStand(opts.headless, config => { config.server.port = port; config.challenge.ocrPrewarm = 'off'; });
  const server = await startServer(stand.config, stand.runtime, stand.challenges, { humanHelp: () => undefined, notification: () => true }), api = `http://127.0.0.1:${port}`;
  const person = await chromium.launch({ headless: true, executablePath: (stand.runtime as unknown as { s: { resolveExecutable(): string } }).s.resolveExecutable() });
  const client = new Client({ name: 'challenge-bench', version: '1.0' }), rows: TakeoverRow[] = [];
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp?pace=fast`)));
    const call: Scene['call'] = async (name, args) => {
      const result = await client.callTool({ name, arguments: args }), text = (result.content as Array<{ text: string }>)[0].text, from = text.indexOf('\n') + 1, to = text.lastIndexOf('\n[END_UNTRUSTED');
      return { isError: Boolean(result.isError), ...JSON.parse(to > 0 ? text.slice(from, to) : text) as object };
    };
    for (let i = 0; i < opts.rounds; i++) for (const surface of SURFACES) for (const outcome of OUTCOMES) {
      const row = await round({ stand, site, api, call, person }, surface, outcome, i);
      opts.log(`${row.ok ? 'ok ' : 'NOT'} ${surface}, ${outcome}${row.problem ? `: ${row.problem}` : row.ok ? '' : `: ${Object.entries(row.checks).filter(([, good]) => !good).map(([name]) => name).join(', ')}`}`);
      rows.push(row);
    }
  } finally { await client.close().catch(() => undefined); await person.close(); await server.close().catch(() => undefined); await stand.close(); await site.close(); }
  return rows;
}
