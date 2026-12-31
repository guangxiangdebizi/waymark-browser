// The language of an account in a tab that a page opens and can still reach (#509). Chrome lets one page of a renderer process
// say the locale, and a new tab begins in the process of the page that opened it: where it went on to another site, its
// first script saw the computer's.
// Run: npm run build && npx tsx tests/popup_language_electron_e2e.ts [ROUNDS]
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { startElectronApp, until } from './fixtures/electronApp.js';

const rounds = Number(process.argv[2] ?? 5);
const SEES = `({ date: new Date(0).toString(), locale: Intl.DateTimeFormat().resolvedOptions().locale, number: (1.5).toLocaleString(), languages: navigator.languages.join() })`;
const said = new Map<string, string>();
const server = createServer((request, response) => {
  const [path, who] = request.url!.split('?');
  if (path === '/say') { let body = ''; request.on('data', part => { body += part; }); request.on('end', () => { said.set(who, body); response.end(); }); return; }
  // The first script says what it sees before anything else can happen. A worker of the page looks as well.
  response.setHeader('content-type', path === '/worker.js' ? 'text/javascript' : 'text/html; charset=utf-8');
  if (path === '/worker.js') { response.end(`postMessage(JSON.stringify(${SEES}))`); return; }
  response.end(`<!doctype html><title>${who}</title><script>{ const say = (name, body) => { const x = new XMLHttpRequest(); x.open('POST', '/say?' + name, false); x.send(body); };
    say('${who}', JSON.stringify(${SEES})); new Worker('/worker.js').onmessage = ({ data }) => say('${who}-worker', data); }</script>
    <p><a href="http://127.0.0.1:${port}/?next-${who}">Next site</a><script>if ('${who}'.startsWith('hop')) location.replace('http://127.0.0.1:${port}/?landed-${who}');</script>`);
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const { port } = server.address() as { port: number }, SAME = `http://localhost:${port}`, OTHER = `http://127.0.0.1:${port}`;
const engines = ['electron', ...(['chrome', 'edge'] as const).filter(engine => findEngineExecutable(engine) || console.log(`no ${engine} on this computer, left out`))];
const app = await startElectronApp({ config: { profiles: Object.fromEntries(engines.map(engine => [engine, { engine, geo: 'JP' }])) } });
const wrong: string[] = [];
let n = 0;
try {
  for (const engine of engines) {
    const { id: page } = await app.call('tabs', { action: 'new', url: `${SAME}/?${engine}`, profile: engine });
    const own = await until(`${engine} to load`, () => said.get(`${engine}-worker`) && said.get(engine));
    assert.match(own, /日本標準時.*"locale":"ja"/, engine);
    const heard = async (name: string) => await until(`${name} in ${engine}`, () => said.get(name));
    const compare = (what: string, seen: string) => { if (seen !== own) wrong.push(`${engine}, ${what}: ${seen}`); };
    const close = async () => { const { mine, otherAgents, user } = await app.call('tabs', { action: 'list' }); for (const tab of [...mine, ...otherAgents, ...user]) if (tab.profile === engine && tab.id !== page) await app.call('tabs', { action: 'close', page: tab.id }).catch(() => undefined); };
    for (const [site, base] of [['the same site', SAME], ['another site', OTHER]]) for (let round = 0; round < rounds; round++) {
      const who = `t${++n}`;
      await app.call('evaluate', { page, expression: `void window.open('${base}/?${who}')` });
      // An ordinary Edge set to Japanese gives a tab of the same site its languages some 2 ms after its first document, too.
      const first = await heard(who);
      compare(`first script, ${site}`, engine === 'edge' && base === SAME ? JSON.stringify({ ...JSON.parse(first), languages: JSON.parse(own).languages }) : first);
      compare(`worker, ${site}`, await heard(`${who}-worker`));
      // What the page that opened it shows is the account's again.
      await new Promise(done => setTimeout(done, 100));
      compare(`the page that opened ${site}`, (await app.call('evaluate', { page, expression: `JSON.stringify(${SEES})` })).result);
      await close();
    }
    // A page of the same site that goes on to another one by itself, as sign-ins do.
    for (let round = 0; round < rounds; round++) {
      const who = `hop${++n}`;
      await app.call('evaluate', { page, expression: `void window.open('${SAME}/?${who}')` });
      compare('a page that goes on by itself', await heard(`landed-${who}`));
      await close();
    }
    // The page that opened one goes to another site while the other tab stays: by a press in it, and by an address.
    for (const [how, goes] of [['a link', async () => { await app.call('act', { page, kind: 'click', target: { role: 'link', name: 'Next site' } }); return `next-${engine}`; }],
      ['an address', async () => { await app.call('navigate', { page, url: `${OTHER}/?away-${engine}` }); return `away-${engine}`; }]] as const) {
      const who = `stays${++n}`;
      await app.call('evaluate', { page, expression: `void window.open('${SAME}/?${who}')` });
      await heard(`${who}-worker`);
      compare(`the page that opened it goes on by ${how}`, await heard(await goes()));
      await close();
      await app.call('navigate', { page, url: `${SAME}/?${engine}` });
    }
  }
  const counts = new Map<string, number>();
  for (const line of wrong) counts.set(line, (counts.get(line) ?? 0) + 1);
  assert.deepEqual([...counts].map(([line, count]) => `${count} times ${line}`), []);
  console.log(`POPUP LANGUAGE E2E PASS: ${n} tabs that pages opened name the account's language from their first script, in ${engines.join(', ')}`);
} finally { await app.stop(); server.closeAllConnections(); server.close(); }
process.exit(0);
