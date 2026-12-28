/**
 * What the network record costs (#196): ten tabs at once open a page that makes 60 requests, read it, take a snapshot and
 * click, with the record off and on. `npx tsx scripts/bench-netlog.ts [cycles]`; prints JSON.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { AuditLog } from '../src/audit/AuditLog.js';
import { segmentsOf } from '../src/audit/netlog/NetStore.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';

const CYCLES = Number(process.argv[2] ?? 12), TABS = 10;
const STATIC = 35, GETS = 15, POSTS = 10;
const page = `<!doctype html><title>bench</title><button id=b onclick="this.textContent='done '+(++n);fetch('/api/click',{method:'POST',body:'{}'})">go</button><ul>${'<li>line of text</li>'.repeat(150)}</ul>
<script>let n=0; const wait=[]; window.open_=new Set; const left=(name,work)=>{open_.add(name);wait.push(work.finally(()=>open_.delete(name)));}; for (let i=0;i<${STATIC};i++) { const im=new Image(); im.src='/i/'+i+'.svg?'+Math.random(); left('image '+i,im.decode().catch(()=>0)); }
for (let i=0;i<${GETS};i++) left('get '+i,fetch('/api/get/'+i).then(r=>r.text())); const body=JSON.stringify({ua:navigator.userAgent,rows:Array.from({length:60},(_,i)=>({i,name:'field '+i,value:Math.random()}))});
for (let i=0;i<${POSTS};i++) left('post '+i,fetch('/api/post/'+i,{method:'POST',headers:{'content-type':'application/json'},body}).then(r=>r.text())); Promise.all(wait).then(()=>{document.title='ready'});</script>`;
const json = JSON.stringify({ items: Array.from({ length: 200 }, (_, id) => ({ id, title: `title ${id}`, text: 'x'.repeat(60) })) });
const site = createServer((req, res) => {
  req.resume();
  const path = req.url ?? '/', type = path.startsWith('/i/') ? 'image/svg+xml' : path.startsWith('/api/') ? 'application/json' : 'text/html';
  res.writeHead(path === '/api/get/3' ? 403 : 200, { 'content-type': type, 'set-cookie': 'sid=0123456789abcdef; Path=/' });
  res.end(type === 'image/svg+xml' ? '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>' : type === 'application/json' ? json : page);
});
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
type Times = Record<'navigate' | 'read' | 'snapshot' | 'click', number[]>;
const percentile = (list: number[], p: number) => [...list].sort((a, b) => a - b)[Math.floor(list.length * p)];

/** One Waymark with ten tabs. Both run side by side and take turns, so that whatever else the computer does hits both. */
async function lab(enabled: boolean) {
  const root = mkdtempSync(join(tmpdir(), 'wm-benchnet-')), config = loadConfig('server', { quiet: true });
  config.settingsFile = join(root, 'settings.json');
  writeFileSync(config.settingsFile, '{}');
  Object.assign(config.browser, { headless: true, userDataDir: join(root, 'profile'), engine: 'chrome', settleMs: 0 });
  config.browser.ambientMouse.enabled = false;
  config.audit = { directory: join(root, 'audit'), captureScreenshots: false };
  config.network = { ...config.network!, checkEgress: false };
  config.safety = { ...config.safety, mode: 'off' };
  config.netlog = { enabled };
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  await runtime.launch();
  const tabs: number[] = [], times: Times = { navigate: [], read: [], snapshot: [], click: [] }, cycles: number[] = [], stalls: string[] = [];
  let cpu = 0;
  for (let i = 0; i < TABS; i++) tabs.push((await runtime.tabs('new', undefined, url) as { id: number }).id);
  const cycle = async (k: number, count: boolean) => {
    const timed = async <T>(name: keyof Times, work: () => Promise<T>) => { const start = performance.now(), result = await work(); if (count) times[name].push(performance.now() - start); return result; };
    const started = performance.now(), used = process.cpuUsage();
    await Promise.all(tabs.map((id, i) => runAs({ agent: 'bench', source: 'declared', session: `s${i}`, transport: 'internal', pace: 'fast' } as Actor, async () => {
      await timed('navigate', () => runtime.navigateAction(id, 'url', `${url}?${k}`));
      const ready = await runtime.livePage(id)!.waitForFunction("document.title === 'ready'").then(() => true, () => false);
      if (!ready) stalls.push(`cycle ${k} tab ${i}: ${await runtime.livePage(id)!.evaluate("document.readyState + ' ' + document.visibilityState + ', waits for ' + [...(window.open_ ?? ['the document'])].join(', ')").catch(String)}`);
      await timed('read', () => runtime.read(id) as Promise<unknown>);
      const snapshot = await timed('snapshot', () => runtime.snapshot(id) as Promise<any>);
      await timed('click', () => runtime.act({ page: id, kind: 'click', ref: Object.keys(snapshot.refs)[0], speed: 'instant', changes: false } as never) as Promise<unknown>);
    })));
    const after = process.cpuUsage(used);
    if (count) { cycles.push(performance.now() - started); cpu += (after.user + after.system) / 1000; }
  };
  const close = async () => {
    await runtime.netlog!.store.flush();
    const bytes = (await segmentsOf(runtime.netlog!.root)).reduce((sum, item) => sum + item.size, 0);
    await runtime.close();
    await new Promise(done => setTimeout(done, 500));
    try { rmSync(root, { recursive: true, force: true }); } catch { /* the browser lets go of it later */ }
    return bytes;
  };
  return { cycle, times, cycles, stalls, close, cpu: () => cpu };
}

const off = await lab(false), on = await lab(true);
for (let k = 0; k < CYCLES + 1; k++) for (const one of k % 2 ? [on, off] : [off, on]) { await one.cycle(k, k > 0); console.error(`cycle ${k} ${one === on ? 'on' : 'off'}: ${Math.round(one.cycles.at(-1) ?? 0)} ms${one.stalls.length ? `, ${one.stalls.at(-1)}` : ''}`); } // the first warms up
const compare = (a: number[], b: number[]) => ({ n: b.length, offMedian: +percentile(a, 0.5).toFixed(1), onMedian: +percentile(b, 0.5).toFixed(1), offP90: +percentile(a, 0.9).toFixed(1), onP90: +percentile(b, 0.9).toFixed(1), change: `${((percentile(b, 0.5) / percentile(a, 0.5) - 1) * 100).toFixed(1)}%` });
const result = {
  tabs: TABS, cycles: CYCLES, requestsPerPage: STATIC + GETS + POSTS + 1, cycleMs: compare(off.cycles, on.cycles), pairedMedianChange: `${(percentile(on.cycles.map((ms, i) => ms / off.cycles[i] - 1), 0.5) * 100).toFixed(1)}%`,
  operations: Object.fromEntries((['navigate', 'read', 'snapshot', 'click'] as const).map(name => [name, compare(off.times[name], on.times[name])])), waymarkCpuMs: { off: Math.round(off.cpu()), on: Math.round(on.cpu()) }, recordKB: 0, stalls: { off: off.stalls, on: on.stalls }
};
await off.close();
result.recordKB = Math.round(await on.close() / 1024);
console.log(JSON.stringify(result));
site.closeAllConnections(); site.close(); process.exit(0);
