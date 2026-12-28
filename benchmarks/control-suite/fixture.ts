import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * The hard pages. Each keeps what reached it in `window.done`, or the server keeps it in `received`; a scenario passes
 * by that record and never by what the browser tool says. Names of controls are the only thing a scenario knows.
 */
export interface Fixture { base: string; /** The same server under another name: another site to the browser, so another process. */ other: string; received: Array<{ path: string; body: string }>; close(): Promise<void> }

export const SLOW_MS = 12_000;
export const REPORT = 'id,total\n1,42.00\n';

const page = (title: string, body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{font:16px sans-serif;margin:24px} button,input{font:inherit;padding:6px 10px}</style></head><body><h1>${title}</h1><script>window.done = [];</script>${body}</body></html>`;

const PAGES: Record<string, (other: string) => string> = {
  '/frame': other => page('Order', `<iframe src="${other}/frame-inside" style="width:520px;height:260px;border:1px solid #999"></iframe>`),
  '/frame-inside': () => page('Payment', `<label for="n">Holder</label> <input id="n"> <button onclick="fetch('/receive/frame', { method: 'POST', body: document.getElementById('n').value })">Pay now</button>`),
  '/shadow': () => page('Account', `<x-outer></x-outer><script>
    const outer = document.querySelector('x-outer').attachShadow({ mode: 'open' }); outer.innerHTML = '<section><x-inner></x-inner></section>';
    const inner = outer.querySelector('x-inner').attachShadow({ mode: 'open' });
    inner.innerHTML = '<label for="c">City</label> <input id="c"> <button>Save city</button>';
    inner.querySelector('button').onclick = () => done.push(inner.querySelector('input').value);</script>`),
  '/upload': () => page('Documents', `<input id="f" type="file" multiple hidden><button onclick="document.getElementById('f').click()">Choose files</button><script>
    document.getElementById('f').onchange = async event => { for (const file of event.target.files) done.push(file.name + ':' + await file.text()); };</script>`),
  '/dialogs': () => page('Records', `<button onclick="alert('Saved'); done.push('after alert')">Save record</button> <button onclick="done.push('answer ' + confirm('Delete everything?'))">Delete record</button>`),
  '/popup': () => page('Shop', `<button onclick="window.open('/popup-inside', 'pay', 'width=500,height=400')">Open payment</button><script>addEventListener('message', event => done.push(event.data));</script>`),
  '/popup-inside': () => page('Payment window', `<label for="a">Amount</label> <input id="a"> <button onclick="opener.postMessage('paid ' + document.getElementById('a').value, '*')">Confirm payment</button>`),
  '/download': () => page('Reports', `<a href="/report.csv">Monthly report</a>`),
  '/blob': () => page('Export', `<button id="b">Export table</button><script>document.getElementById('b').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([${JSON.stringify(REPORT)}], { type: 'text/csv' })); a.download = 'table.csv'; document.body.append(a); a.click(); a.remove(); done.push('clicked'); };</script>`),
  '/editor': () => page('Post', `<div id="e" contenteditable="true" role="textbox" aria-multiline="true" aria-label="Text" style="min-height:120px;border:1px solid #999"></div><button onclick="done.push(document.getElementById('e').innerText.trim())">Publish</button>`),
  '/canvas': () => page('Map', `<canvas id="m" width="600" height="300" style="border:1px solid #999" role="img" aria-label="Map"></canvas><script>
    const g = document.getElementById('m').getContext('2d'); g.fillStyle = '#2a7'; g.fillRect(420, 180, 40, 40);
    document.getElementById('m').addEventListener('click', event => { const x = event.offsetX, y = event.offsetY; done.push(x >= 420 && x <= 460 && y >= 180 && y <= 220 ? 'marker' : 'beside ' + x + ',' + y); });</script>`),
  '/stale': () => page('Queue', `<ul id="q"></ul><script>
    const draw = names => { document.getElementById('q').innerHTML = names.map(name => '<li><button data-n="' + name + '">Approve ' + name + '</button></li>').join(''); };
    draw(['Ada', 'Bo', 'Cy']); document.addEventListener('click', event => event.target.dataset.n && done.push(event.target.dataset.n));
    window.advance = () => draw(['Dee', 'Ada', 'Bo', 'Cy']);</script>`),
  '/slow': () => page('Archive', `<button onclick="done.push('opened')">Open archive</button><img src="/slow.png" alt="">`),
  '/dnd': () => page('Board', `<div id="card" draggable="true" role="button" tabindex="0" style="display:inline-block;padding:20px;background:#fd8">Card one</div><div id="lane" role="button" tabindex="0" aria-label="Lane done" style="margin-top:80px;width:300px;height:120px;border:2px dashed #999">Done</div><script>
    card.ondragstart = event => event.dataTransfer.setData('text/plain', 'card one'); lane.ondragover = event => event.preventDefault(); lane.ondrop = event => { event.preventDefault(); done.push('dropped ' + event.dataTransfer.getData('text/plain')); };</script>`),
  '/slider': () => page('Volume', `<div id="track" style="position:relative;width:400px;height:40px;background:#eee"><button id="grip" aria-label="Handle" style="position:absolute;left:0;top:0;width:40px;height:40px"></button></div><script>
    let from; grip.onpointerdown = event => { from = event.clientX; grip.setPointerCapture(event.pointerId); }; grip.onpointermove = event => { if (from !== undefined) grip.style.left = Math.max(0, Math.min(360, event.clientX - from)) + 'px'; };
    grip.onpointerup = () => { done.push(Math.round(parseFloat(grip.style.left) || 0)); from = undefined; };</script>`),
};

export async function startFixture(extra: Record<string, () => string> = {}): Promise<Fixture> {
  const received: Fixture['received'] = [], sockets = new Set<import('node:net').Socket>();
  let port = 0;
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url!, 'http://x').pathname, html = extra[path] ?? PAGES[path];
    if (path.startsWith('/receive/')) { let body = ''; req.on('data', part => { body += part; }).on('end', () => { received.push({ path, body }); res.end('ok'); }); return; }
    if (path === '/slow.png') { const timer = setTimeout(() => res.end(), SLOW_MS); res.on('close', () => clearTimeout(timer)); return; }
    if (path === '/slow-answer') { const timer = setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGES['/slow']('').replace('<img src="/slow.png" alt="">', '')); }, SLOW_MS); res.on('close', () => clearTimeout(timer)); return; }
    if (path === '/report.csv') { res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="report.csv"' }); res.end(REPORT); return; }
    if (!html) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end((html as (other: string) => string)(`http://localhost:${port}`));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  port = (server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, other: `http://localhost:${port}`, received, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise(done => server.close(done)); } };
}
