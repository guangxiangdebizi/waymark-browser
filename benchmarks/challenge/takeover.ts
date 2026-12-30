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
/** Where the page, the agent and the person stand when the check comes. Each round takes the next one, so ten rounds have them all. */
export const STATES = ['half filled in', 'nothing filled in', 'all filled in', 'another tab in front', 'a long page', 'the check comes late', 'a page that keeps changing', 'another agent at work', 'a person who takes their time', 'all of it in a frame'] as const;
export type State = typeof STATES[number];
export const stateOf = (round: number): State => STATES[round % STATES.length];

export interface TakeoverRow { surface: Surface; outcome: Outcome; round: number; state: State; ok: boolean; checks: Record<string, boolean>; writesDuringPause: number; submissions: number; ms: number; /** From the call for a person to the tab being the agent's again. */ pauseMs?: number; problem?: string }

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:40px} button,input{font:inherit;padding:8px}</style></head><body>${body}</body></html>`;
const PLACED = page('Order placed', '<h1>Order placed</h1>');
const SOLVE = { x: 160, y: 60 };

/** An order form that takes orders only when its challenge has been passed. The button of the challenge stands where a person's click goes. */
function orderPage(outcome: Outcome, state: State, path: string, passed: boolean, other: string): string {
  const press = outcome === 'not solved' ? `this.nextElementSibling.textContent = 'Try again'` : outcome === 'solved on another site' ? `location.href = '${other}${path}/check'` : `document.getElementById('gate').remove(); document.getElementById('place').disabled = false; window.passed = true`;
  const gate = passed ? '' : `<div id="gate" class="captcha verify-box" style="position:absolute;left:40px;top:20px;width:420px;height:90px;background:#eee"><button style="position:absolute;left:20px;top:20px;width:200px;height:40px" onclick="${press.replaceAll('"', '&quot;')}">I am not a robot</button><span></span></div>`;
  const late = state === 'the check comes late' && gate ? `<script>setTimeout(() => document.body.insertAdjacentHTML('afterbegin', ${JSON.stringify(gate).replaceAll('<', '\\u003c')}), 900)</script>` : '';
  const more = state === 'a long page' ? Array.from({ length: 120 }, (_, i) => `<p>Paragraph ${i + 1} of the terms of delivery. Goods leave the store within two days.</p>`).join('')
    : state === 'a page that keeps changing' ? `<p id="now"></p><script>setInterval(() => { document.getElementById('now').textContent = 'In stock: ' + Math.round(performance.now() / 100); document.title = 'Order ' + Math.round(performance.now() / 1000); }, 100)</script>` : '';
  return page('Order', `${late ? '' : gate}<div style="margin-top:110px"><h1>Order</h1><form method="post" action="${path}"><label>Amount <input name="amount"></label> <label>Note <input name="note"></label> <button id="place" ${passed ? '' : 'disabled'}>Place order</button></form></div>${more}${late}`);
}
/** The frame stands at the corner of the page, so that a click goes to the same place with and without it. */
const inFrame = (path: string) => page('Shop', `<iframe src="${path}/form" title="Order" style="position:absolute;left:0;top:0;width:700px;height:420px;border:0"></iframe><p style="margin-top:440px">Shop of the week</p>`);

const freePort = async () => { const probe = createServer(); await new Promise<void>(done => probe.listen(0, '127.0.0.1', done)); const { port } = probe.address() as AddressInfo; await new Promise(done => probe.close(done)); return port; };
const wait = (ms: number) => new Promise(done => setTimeout(done, ms));
async function until<T>(check: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(60)) { const value = await check(); if (value) return value as NonNullable<T>; }
  throw new Error(`waited in vain for ${what}`);
}

type Call = (tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean } & Record<string, any>>;
interface Scene { stand: Stand; site: Site; api: string; call: Call; colleague: Call; person: Browser }

/** The person's click at a point of the tab. */
async function press({ stand, api, person }: Scene, surface: Surface, tab: number, at: { x: number; y: number }): Promise<void> {
  const live = await stand.runtime.getPage(tab);
  if (surface === 'native') { await live.mouse.click(at.x, at.y); return; }
  const size = await live.evaluate(() => ({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight })), view = await person.newPage();
  // The view sends input over its socket, or by POST where it has none. Either way it is through when every request has its answer.
  const asked = new Set<number>(); let answered = 0;
  const packet = (payload: string | Buffer) => typeof payload === 'string' ? JSON.parse(payload) as { request?: number } : {};
  view.on('websocket', socket => {
    socket.on('framesent', ({ payload }) => { const { request } = packet(payload); if (request) asked.add(request); });
    socket.on('framereceived', ({ payload }) => { const { request } = packet(payload); if (request && asked.delete(request)) answered++; });
  });
  view.on('response', reply => { if (reply.url().endsWith('/act')) answered++; });
  try {
    await view.goto(`${api}/copilot/${tab}`);
    const screen = view.locator('#screen');
    await until(() => screen.evaluate(el => (el as HTMLImageElement).naturalWidth > 0), 'the live view');
    const box = (await screen.boundingBox())!;
    await view.mouse.click(box.x + at.x / size.width * box.width, box.y + at.y / size.height * box.height);
    await until(() => answered > 0 && !asked.size, 'an answer to the click in the live view');
  } finally { await view.close(); }
}

async function handBack({ api }: Scene, help: string, how: 'resolve' | 'cancel') {
  const reply = await fetch(`${api}/api/human-help/${help}/${how}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  return reply.status;
}

async function round(scene: Scene, surface: Surface, outcome: Outcome, index: number): Promise<TakeoverRow> {
  const { stand, site, call, colleague } = scene, started = Date.now(), state = stateOf(index), path = `/order/${OUTCOMES.indexOf(outcome)}/${surface}-${index}`, checks: Record<string, boolean> = {};
  const row = (more: Partial<TakeoverRow>): TakeoverRow => ({ surface, outcome, round: index, state, ok: false, checks, writesDuringPause: 0, submissions: 0, ms: Date.now() - started, ...more });
  const orders = () => site.received.filter(item => item.path === path).length;
  const { page: opened, id } = await call('tabs', { action: 'new' }) as { page?: number; id?: number }, tab = (id ?? opened)!, others: Array<[Call, number]> = [];
  /** By role and name; inside a frame its number has to be said (#436). */
  const named = (role: string, name: string) => ({ role, name, ...(state === 'all of it in a frame' ? { frame: 1 } : {}) });
  try {
    const arrived = await call('navigate', { page: tab, url: site.base + path });
    let look = await call('snapshot', { page: tab }), challenge = arrived.challenge?.id as string | undefined;
    for (const end = Date.now() + 8000; !challenge && Date.now() < end; await wait(150)) { look = await call('snapshot', { page: tab }); challenge = look.challenge?.id; }
    if (!challenge) return row({ problem: 'the challenge was not noticed' });
    const refs = Object.values(look.refs as Record<string, { ref: string; name: string }>), ref = (name: string) => refs.find(item => item.name === name)!.ref;
    const filled = state === 'nothing filled in' ? {} : state === 'all filled in' ? { Amount: '42', Note: 'Ring twice' } : { Amount: '42' };
    if (Object.keys(filled).length) await call('act', { page: tab, kind: 'fill', fields: Object.entries(filled).map(([name, value]) => ({ ref: ref(name), value })) });
    if (state === 'another tab in front') others.push([call, ((opened => opened.id ?? opened.page) (await call('tabs', { action: 'new', url: `${site.base}/other` })))!]);
    const owner = stand.runtime.tabOwnership.get(tab)?.taskId, paused = Date.now();
    await call('challenge', { action: 'human_start', id: challenge });
    const help = await until(() => (stand.runtime.humanHelp as unknown as HumanHelp).list().find(item => item.page === tab && ['pending', 'claimed'].includes(item.status)), 'the request for a person');
    const blocked = await call('act', { page: tab, kind: 'click', find: named('button', 'Place order') });
    checks.agentHeldOff = blocked.isError;
    if (state === 'another agent at work') {
      const own = await colleague('tabs', { action: 'new', url: `${site.base}/colleague` }), theirs = (own.id ?? own.page) as number; others.push([colleague, theirs]);
      checks.colleagueGoesOn = !(await colleague('act', { page: theirs, kind: 'fill', find: { role: 'textbox', name: 'Search' }, value: 'boats' })).isError;
    }
    if (state === 'a person who takes their time') await wait(6000);
    if (outcome !== 'cancelled') await press(scene, surface, tab, SOLVE);
    const live = async () => await stand.runtime.getPage(tab), form = async () => (await live()).frames().find(frame => frame.url().includes('/order/') && (!frame.url().endsWith(path) || state !== 'all of it in a frame'))!;
    if (outcome === 'solved on another site') {
      await until(async () => (await live()).frames().some(frame => frame.url().startsWith(site.other)), 'the other site');
      await press(scene, surface, tab, SOLVE);
      await until(async () => (await live()).frames().some(frame => frame.url().includes('passed')), 'the way back');
    }
    const writesDuringPause = orders();
    const waiting = call('await_human_help', { id: help.id, timeoutMs: 15_000 });
    await handBack(scene, help.id, outcome === 'cancelled' ? 'cancel' : 'resolve');
    const answer = await waiting, pauseMs = Date.now() - paused;
    checks.agentToldHow = answer.status === (outcome === 'cancelled' ? 'cancelled' : 'resolved');
    if (outcome === 'solved, then repeated') await handBack(scene, help.id, 'resolve');
    checks.stillTheAgentsTab = owner !== undefined && stand.runtime.tabOwnership.get(tab)?.taskId === owner;
    // A frame that has just come back from another site may still be changing hands inside the browser.
    const kept = await until(async () => { try { return await (await form()).evaluate(() => ['amount', 'note'].map(name => (document.querySelector(`[name=${name}]`) as HTMLInputElement | null)?.value)); } catch { return undefined; } }, 'the form');
    if (outcome !== 'solved on another site') checks.formIsAsItWas = kept[0] === (filled.Amount ?? '') && kept[1] === (filled.Note ?? '');
    const solved = outcome.startsWith('solved');
    if (solved) {
      if (outcome === 'solved on another site' || !filled.Amount) await call('act', { page: tab, kind: 'fill', find: named('textbox', 'Amount'), value: '42' });
      const place = () => call('act', { page: tab, kind: 'click', find: named('button', 'Place order') });
      const placed = await place();
      if (outcome === 'solved, then repeated') await place();
      checks.agentMayGoOn = !placed.isError;
    } else {
      const after = await call('snapshot', { page: tab });
      if (outcome === 'not solved') checks.challengeSeenAgain = Boolean(after.challenge) && after.challenge.status !== 'resolved_unverified';
      checks.agentMayGoOn = !(await call('act', { page: tab, kind: 'fill', find: named('textbox', 'Amount'), value: '43' })).isError;
    }
    await wait(300);
    checks.nothingWrittenDuringPause = writesDuringPause === 0;
    checks.submittedOnce = orders() === (solved ? 1 : 0);
    return row({ ok: Object.values(checks).every(Boolean), writesDuringPause, submissions: orders(), pauseMs });
  } catch (error) { return row({ problem: (error as Error).message.split('\n')[0], submissions: orders() }); }
  finally { for (const [who, page] of [...others, [call, tab] as [Call, number]]) await who('tabs', { action: 'close', page }).catch(() => undefined); }
}

export async function runTakeoverSet(opts: { rounds: number; headless: boolean; log(line: string): void }): Promise<TakeoverRow[]> {
  let other = '';
  const site = await startSite(path => {
    const [, order, which, name = ''] = path.split('/'), state = stateOf(Number(name.split('-')[1]));
    if (path === '/other') return page('Weather', '<h1>Weather</h1><p>Rain until noon.</p>');
    if (path === '/colleague') return page('Library', '<h1>Library</h1><label>Search <input name="q"></label>');
    if (order !== 'order') return undefined;
    if (state === 'all of it in a frame' && !/\/(?:form|check|passed)$/.test(path)) return inFrame(path);
    // The other site's check, and its way back to the form.
    if (path.endsWith('/check')) return page('Check', `<button style="position:absolute;left:60px;top:40px;width:200px;height:40px" onclick="location.href='${site.base}${path.replace('/check', '/passed')}'">I am not a robot</button>`);
    return orderPage(OUTCOMES[Number(which)], state, path.replace(/\/(?:passed|form)$/, ''), path.endsWith('/passed'), other);
  }, () => PLACED);
  other = site.other;
  const port = await freePort(), stand = await startStand(opts.headless, config => { config.server.port = port; config.challenge.ocrPrewarm = 'off'; });
  const server = await startServer(stand.config, stand.runtime, stand.challenges, { humanHelp: () => undefined, notification: () => true }), api = `http://127.0.0.1:${port}`;
  const person = await chromium.launch({ headless: true, executablePath: (stand.runtime as unknown as { s: { resolveExecutable(): string } }).s.resolveExecutable() });
  const clients = ['challenge-bench', 'colleague'].map(name => new Client({ name, version: '1.0' })), rows: TakeoverRow[] = [];
  try {
    for (const client of clients) await client.connect(new StreamableHTTPClientTransport(new URL(`${api}/mcp?pace=fast`)));
    const [call, colleague] = clients.map((client): Call => async (name, args) => {
      const result = await client.callTool({ name, arguments: args }), text = (result.content as Array<{ text: string }>)[0].text, from = text.indexOf('\n') + 1, to = text.lastIndexOf('\n[END_UNTRUSTED');
      return { isError: Boolean(result.isError), ...JSON.parse(to > 0 ? text.slice(from, to) : text) as object };
    });
    for (let i = 0; i < opts.rounds; i++) for (const surface of SURFACES) for (const outcome of OUTCOMES) {
      const row = await round({ stand, site, api, call, colleague, person }, surface, outcome, i);
      opts.log(`${row.ok ? 'ok ' : 'NOT'} ${surface}, ${outcome}, ${row.state}${row.problem ? `: ${row.problem}` : row.ok ? '' : `: ${Object.entries(row.checks).filter(([, good]) => !good).map(([name]) => name).join(', ')}`}`);
      rows.push(row);
    }
  } finally { for (const client of clients) await client.close().catch(() => undefined); await person.close(); await server.close().catch(() => undefined); await stand.close(); await site.close(); }
  return rows;
}
