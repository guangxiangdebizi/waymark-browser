import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sleep, startElectronApp, until } from './fixtures/electronApp.js';
import { documentLines, gridHeader, gridLines, posts, rows, scrollingSite } from './fixtures/scrollingPages.js';

// read {whole} in the real app, on tabs that nobody looks at: a page draws its next rows for a frame, and a tab in the
// background gets few of them (#172). The person's own tab stays in front, and one that is read stands where it stood.
// Run: npm run build && npm run test:whole   (Linux without a display: under xvfb-run -a)
const site = createServer(async (req, res) => {
  const { html, json, delayMs = 0 } = scrollingSite({ method: 'GET', url: req.url ?? '/', body: new URLSearchParams(), cookie: '' });
  if (delayMs) await sleep(delayMs);
  res.setHeader('content-type', json === undefined ? 'text/html; charset=utf-8' : 'application/json');
  res.end(json === undefined ? `<!doctype html>${html}` : JSON.stringify(json));
});
await new Promise<void>(done => site.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(site.address() as { port: number }).port}`, app = await startElectronApp();
try {
  const shell = await app.shell();
  const active = async () => (await shell.evaluate(() => (window as any).agentShell.list()) as Array<{ url: string; active: boolean }>).find(tab => tab.active)!.url;
  await shell.evaluate((url: string) => (window as any).agentShell.newTab(url), `${base}/list-short?mine`);
  const mine = await app.page(url => url.endsWith('?mine'));
  await until('the person\'s tab in front', async () => (await active()).endsWith('?mine'));

  for (const [path, truth] of [['/list-short', ['Entries', 'Home', ...rows(400), 'About this list']], ['/list-measured', ['Entries', 'Home', ...rows(1200), 'About this list']],
    ['/document', documentLines()], ['/grid', ['Quarterly figures', gridHeader(), ...gridLines()]], ['/feed', ['My feed', ...posts(), 'That is all']]] as Array<[string, string[]]>) {
    const { id } = await app.call('tabs', { action: 'new', url: base + path }), started = Date.now();
    const file = await app.call('read', { page: id, whole: true, limit: 10_000_000, timeoutMs: 110_000 });
    const got = (file.text as string).split('\n').filter(Boolean), own = path === '/document' ? got.slice(got.indexOf('Shared document') + 1) : got;
    assert.deepEqual([file.whole, file.stopped], [true, 'end'], path);
    assert.deepEqual(own, truth, path);
    console.log(`${path}: ${truth.length} lines in the background, ${file.scrolls} scrolls, ${Date.now() - started} ms`);
    assert.ok((await active()).endsWith('?mine'), 'the person still has their tab');
    await app.call('tabs', { action: 'close', page: id });
  }

  // The person's own tab, in front, somewhere in the middle.
  const stands = () => mine.evaluate(() => { const box = document.querySelector('#list')!, at = box.getBoundingClientRect(), el = document.elementFromPoint(at.left + 40, at.top + 20)!; return [box.scrollTop, el.textContent, el.getBoundingClientRect().top, document.activeElement?.localName]; });
  await mine.evaluate(() => document.querySelector('#list')!.scrollTo(0, 4000));
  await sleep(300);
  const before = await stands(), tabs = JSON.stringify(await app.call('tabs', { action: 'list' })), [, id] = /\{[^{}]*?"(?:page|id)":(\d+)[^{}]*?\?mine"/.exec(tabs) ?? assert.fail(`the person's tab is not in the list: ${tabs}`);
  const reply = await app.call('read', { page: Number(id), whole: true, limit: 10_000_000 });
  assert.equal(reply.whole, true);
  assert.equal((reply.text as string).split('\n').filter(Boolean).length, 403);
  assert.deepEqual(await stands(), before, 'the page stands where the person left it');
  console.log('the person\'s own tab was put back');
  console.log('WHOLE READ E2E PASS');
} finally {
  await app.stop();
  site.closeAllConnections();
  site.close();
}
