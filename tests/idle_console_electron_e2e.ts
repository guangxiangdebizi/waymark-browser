import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { servePages, sleep, startElectronApp, until, type LedgerEvent } from './fixtures/electronApp.js';

// Issue #162 in the real app: consoles that drive a live system get no idle input, whatever their address, and idle input
// ends with the task. An ordinary page in the same app keeps its idle behaviour, so the silence elsewhere means something.
const rows = Array.from({ length: 24 }, (_, i) => `<div style="height:17px;width:640px;overflow:hidden"><span>user@host:~$ line ${i}</span></div>`).join('');
const terminal = `<div class="t" style="position:absolute;left:35%;top:10%;width:640px;height:408px;background:#000;color:#eee;font-family:monospace">
  <div><textarea style="position:absolute;opacity:0;left:-9999em;width:0;height:0" aria-label="input"></textarea></div><div>${rows}</div></div>`;
// Like a bastion console: the tree and the panes carry no handlers of their own, one listener on the document does it all.
const delegated = `<script>window.hits = 0; for (const type of ['click', 'mousedown', 'wheel']) document.addEventListener(type, () => { window.hits++; });</script>`;
const tree = `<div style="width:30%">${'<span>host-a</span><br>'.repeat(20)}</div>`;
const pages = {
  '/view': `<title>Workspace</title><body style="margin:0;height:100vh">${tree}${terminal}${delegated}`,
  '/pane': `<title>Pane</title><body style="margin:0">${terminal}`,
  '/framed': `<title>Workspace</title><body style="margin:0;height:100vh">${tree}<iframe src="/pane" style="position:absolute;left:30%;top:0;width:65%;height:90%;border:0"></iframe>${delegated}`,
  '/socket': `<title>Fleet</title><body style="margin:0;height:100vh">${tree}${delegated}<script>
    const ws = new WebSocket('ws://' + location.host + '/session'); ws.onopen = () => setInterval(() => ws.send('x'), 200); ws.onmessage = () => { window.live = true; };</script>`,
  '/article': `<title>Article</title><body style="margin:0;min-height:200vh"><p>${'Plain text to read while the agent thinks. '.repeat(40)}</p>${delegated}`
};
const fixture = await servePages(pages, (request, socket: Duplex) => {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('data', () => socket.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b])));
  socket.on('error', () => undefined);
});
const app = await startElectronApp({ config: { browser: { ambientMouse: { enabled: true, minPauseMs: 60, maxPauseMs: 120, marginPx: 20 } } } });
const isIdle = (event: LedgerEvent) => event.action === 'mouse.ambient' || /^idle\.(click|scroll|visit)$/.test(event.action);

async function open(path: string): Promise<{ id: number; taskId: string }> {
  const tab = await app.call('tabs', { action: 'new', url: fixture.url + path });
  await app.call('snapshot', { page: tab.id });
  return tab;
}
try {
  const article = await open('/article');
  await until('idle behaviour on an ordinary page', async () => (await app.ledger(e => e.pageId === article.id && isIdle(e))).length >= 2, 30_000);

  for (const [path, signal] of [['/view', 'terminal surface'], ['/framed', 'terminal surface'], ['/socket', 'live session channel']]) {
    const tab = await open(path);
    await sleep(6000);
    const events = await app.ledger(e => e.pageId === tab.id && (isIdle(e) || e.action === 'idle.skip' && e.status !== 'debug'));
    const hits = (await app.call('evaluate', { page: tab.id, expression: 'window.hits' })).result;
    assert.equal(Number(hits), 0, `${path} received ${hits} idle clicks or wheel turns`);
    assert.deepEqual(events.filter(isIdle).map(e => e.action), [], `idle input on ${path}`);
    assert.deepEqual(events.map(e => e.detail?.signal), [signal], `${path} is named in the ledger once`);
    console.log(`${path}: no idle input in 6 s (${signal})`);
  }

  const last = await open('/article');
  await until('idle behaviour before the task ends', async () => (await app.ledger(e => e.pageId === last.id && isIdle(e))).length >= 1, 30_000);
  assert.equal((await app.post(`/api/tasks/${last.taskId}/stop`, { closeTabs: false })).status, 200);
  await sleep(1500); // a tick that was running undoes itself and is written down
  const stopped = Date.now();
  await sleep(6000);
  const after = await app.ledger(e => (isIdle(e) || e.action === 'idle.skip') && Date.parse(e.timestamp) > stopped);
  assert.deepEqual(after.map(e => `${e.action} on ${e.pageId}`), [], 'idle behaviour went on after its task ended');
  console.log('no idle events in 6 s after the task ended');
  console.log('IDLE CONSOLE E2E PASS');
} finally {
  await app.stop();
  fixture.server.closeAllConnections();
  fixture.server.close();
}
