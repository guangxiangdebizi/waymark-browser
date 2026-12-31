// What a page can read of this computer in the moments when no DevTools session says otherwise (#513). An account made since is
// started with its time zone, its language and its languages, so Chrome itself says them, and with a mouse: in the first script of every tab,
// frame and worker, as a page leaves, and when nobody is connected to the browser any more. Without a window it has the
// account's screen as well.
// Run: npx tsx tests/born_right_e2e.ts [ROUNDS] [ENGINE...]   With `--before` for accounts as 0.43.0 made them: it counts and asserts nothing.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { liveBrowserOf } from '../src/browser/engine/attachedBrowser.js';
import { browserPidOf } from '../src/browser/engine/ownedProcess.js';
import { ExternalEnginePool, findEngineExecutable } from '../src/browser/engine/ExternalEngines.js';
import { identityDir } from '../src/browser/persona/IdentityResolver.js';
import { loadOrCreatePersona, personaFile, type DevicePersona } from '../src/browser/persona/PersonaCatalog.js';
import type { AppConfig } from '../src/types.js';
import { removeDir } from './fixtures/removeDir.js';

if (process.platform !== 'win32') { console.log('BORN RIGHT E2E SKIPPED: tried on Windows only. Elsewhere a browser that does not take these values gets them from DevTools as before'); process.exit(0); }
const given = process.argv.slice(2), before = given.includes('--before'), rounds = Number(given.find(item => /^\d+$/.test(item)) ?? 3);
const browsers = (['chrome', 'edge'] as const).filter(engine => (!given.some(item => /^[a-z]+$/.test(item)) || given.includes(engine)) && (findEngineExecutable(engine) || console.log(`no ${engine} on this computer, left out`)));
/** `text`: what Chrome itself writes in a page, which has the language of the browser and no DevTools control. */
const LOOK = `(() => { const own = Intl.DateTimeFormat().resolvedOptions(), field = typeof document === 'object' && document.createElement('input'); if (field) field.required = true;
  return { zone: own.timeZone, date: new Date(0).toString(), locale: own.locale, number: (1234.5).toLocaleString(), languages: navigator.languages.join(), ...(SCREEN && field ? { screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, devicePixelRatio].join() } : {}), ...(field ? { text: field.validationMessage, pointer: [matchMedia('(pointer: fine)').matches, matchMedia('(any-hover: hover)').matches, navigator.maxTouchPoints, 'ontouchstart' in self].join() } : {}) }; })()`;
type Seen = Record<string, string>;
const heard: Array<{ who: string; seen: Seen; languages?: string }> = [];
/** What the page that never leaves is to do next, and who waits to hear of it. */
let next: ((step: string) => void) | undefined;
const other = (name: string) => `http://${name}.localhost:${port}`;
/** The screen, only where the browser has the account's: a window has that of the computer until DevTools speaks. */
let withoutWindow = false;
const looking = () => LOOK.replace('SCREEN', String(withoutWindow));
const page = (who: string) => `<!doctype html><meta charset=utf-8><title>${who}</title><script>{
  const say = (who, seen) => { const x = new XMLHttpRequest(); x.open('POST', '/say?' + who, false); x.send(JSON.stringify(seen)); }, look = () => ${looking()};
  say(${JSON.stringify(who)}, look());
  // Looks all the time, and says so whenever something is not what it was.
  const watch = name => { const seen = JSON.stringify([Intl.DateTimeFormat().resolvedOptions().timeZone, Intl.DateTimeFormat().resolvedOptions().locale, navigator.languages, ${withoutWindow} && [screen.width, screen.availHeight, devicePixelRatio]]); if (watch.last && watch.last !== seen) navigator.sendBeacon('/say?' + name, JSON.stringify(look())); watch.last = seen; setTimeout(watch, 0, name); };
  ${who.startsWith('leaves') ? `addEventListener('pagehide', () => navigator.sendBeacon('/say?${who.replace('leaves', 'leaving')}', JSON.stringify(look()))); addEventListener('load', () => setTimeout(() => { watch('${who.replace('leaves', 'a moment before leaving')}'); location.href = '${other(who)}/?${who.replace('leaves', 'landed')}'; }, 40));` : ''}
  ${/^(tab|landed)/.test(who) ? 'setTimeout(close, 150);' : ''}
  ${who.startsWith('stays') ? `watch('a moment in the page that stays'); (async () => { for (;;) { const step = await (await fetch('/next')).text(); if (step === 'end') return; say('still here', look()); (0, eval)(step); } })();` : ''}
}</script>`;
const server = createServer((request, response) => {
  const [path, who = ''] = decodeURI(request.url!).split('?');
  response.setHeader('cache-control', 'no-store');
  if (path === '/say') { let body = ''; request.on('data', part => { body += part; }); request.on('end', () => { heard.push({ who, seen: JSON.parse(body), languages: request.headers['accept-language'] }); response.end(); }); return; }
  if (path === '/next') { next = step => { next = undefined; response.end(step); }; return; }
  if (path === '/worker.js') { response.setHeader('content-type', 'text/javascript'); response.setHeader('service-worker-allowed', '/'); response.end(`{ const seen = ${looking()}; fetch('/say?${who}', { method: 'POST', body: JSON.stringify(seen) }); }`); return; }
  if (path !== '/') { response.statusCode = 404; response.end(); return; }
  response.setHeader('content-type', 'text/html; charset=utf-8');
  response.end(page(who));
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const { port } = server.address() as { port: number };
const until = async (what: string, met: () => unknown) => { for (let n = 0; !met(); n++) { if (n > 400) throw new Error(`Nothing heard of ${what}; so far ${heard.map(item => item.who).join()}`); await new Promise(done => setTimeout(done, 50)); } };
/** Every way in which a page comes to its first script, and the last one of a page that leaves. */
const steps = (n: string): Record<string, string> => ({
  [`tab, same site ${n}`]: `window.open('/?tab, same site ${n}')`,
  [`tab, other site ${n}`]: `window.open('${other(`a${n}`)}/?tab, other site ${n}')`,
  [`tab without opener ${n}`]: `window.open('${other(`b${n}`)}/?tab without opener ${n}', '_blank', 'noopener')`,
  [`frame of another site ${n}`]: `document.body.append(Object.assign(document.createElement('iframe'), { src: '${other(`c${n}`)}/?frame of another site ${n}' }))`,
  [`worker ${n}`]: `new Worker('/worker.js?worker ${n}')`,
  [`shared worker ${n}`]: `new SharedWorker('/worker.js?shared worker ${n}')`,
  [`service worker ${n}`]: `void navigator.serviceWorker.register('/worker.js?service worker ${n}', { scope: '/${n}/' })`,
  [`landed-${n}`]: `window.open('${other(`d${n}`)}/?leaves-${n}')`
});
async function through(n: string) {
  for (const [who, step] of Object.entries(steps(n))) {
    await until('the page that stays', () => next);
    next!(step);
    await until(who, () => heard.some(item => item.who === who));
  }
}

const root = mkdtempSync(join(tmpdir(), 'wm-born-'));
const wrong: string[] = [], alone: number[] = [];
let pool: ExternalEnginePool | undefined;
try {
  for (const [headless, engine] of [false, true].flatMap(headless => browsers.map(engine => [headless, engine] as const))) {
    withoutWindow = headless;
    const name = headless ? `${engine} without a window` : engine, home = join(root, `${engine}-${headless}`);
    const config = { mode: 'desktop', settingsFile: join(home, 'settings.json'), network: { checkEgress: false }, browser: { userDataDir: join(home, 'waymark'), headless }, profiles: { [engine]: { engine, geo: 'JP' } } } as unknown as AppConfig;
    pool = new ExternalEnginePool(config, async () => 0);
    if (before) {
      const { toldAtStart: _new, ...persona } = loadOrCreatePersona(engine, identityDir(config, engine), { region: 'JP' });
      writeFileSync(personaFile(identityDir(config, engine)), JSON.stringify(persona));
    }
    // The page opens tabs with nobody there to press.
    const settings = join(identityDir(config, engine), `engine-${engine}`, 'Default');
    mkdirSync(settings, { recursive: true });
    writeFileSync(join(settings, 'Preferences'), JSON.stringify({ profile: { default_content_setting_values: { popups: 1 } } }));
    heard.length = 0;
    const tab = await pool.openPage(engine, engine, () => undefined);
    void tab.goto(`http://localhost:${port}/?stays`).catch(() => undefined);
    await until('the first page', () => next);
    const own = heard[0].seen, count = (when: string, from: number) => {
      for (const { who, seen, languages } of heard.slice(from)) for (const [what, value] of Object.entries({ ...seen, header: languages ?? '' })) {
        const right = what === 'header' ? heard[0].languages : own[what];
        // An ordinary Edge set to Japanese gives a tab of the same site the rest of its languages some 2 ms after its first document, too.
        if (value !== right && !(engine === 'edge' && what === 'languages' && who.startsWith('tab, same site'))) wrong.push(`${name}, ${when}, ${who.replace(/[- ]\d+$/, '')}: ${what} ${value}`);
      }
      return heard.length - from;
    };
    assert.deepEqual([own.zone, own.locale, own.languages], ['Asia/Tokyo', before ? 'ja-JP' : 'ja', 'ja-JP,ja,en-US,en'], name);
    if (!before) assert.match(own.text, /このフィールド/, `${name} itself is in the account's language`);
    if (!before) assert.equal(own.pointer, 'true,true,0,false', `${name}: a mouse, whatever this computer has`);
    const { screen } = JSON.parse(readFileSync(personaFile(identityDir(config, engine)), 'utf8')) as DevicePersona;
    if (headless && !before) assert.equal(own.screen, [screen.width, screen.height, screen.width, screen.height, screen.dpr].join(), name);
    for (let n = 1; n <= rounds; n++) await through(String(n));
    const looks = count('with Waymark', 0), from = heard.length;
    // Waymark goes, as in an update or a crash, and nobody is connected to the browser.
    alone.push(browserPidOf(tab.context())!);
    await liveBrowserOf(tab.context())!.disconnect();
    for (let n = 1; n <= rounds; n++) await through(String(rounds + n));
    console.log(`${name}: ${looks} looks with Waymark, ${count('alone', from)} without anybody`);
    process.kill(alone.pop()!);
    next = undefined;
    await pool.closeAll().catch(() => undefined);
  }
} finally {
  for (const pid of alone) process.kill(pid);
  await pool?.closeAll().catch(() => undefined);
  await new Promise(done => setTimeout(done, 1000));
  server.closeAllConnections(); server.close(); removeDir(root);
}
const counts = new Map<string, number>();
for (const line of wrong) counts.set(line, (counts.get(line) ?? 0) + 1);
for (const [line, times] of [...counts].sort()) console.log(`${times} x ${line}`);
if (!before) assert.equal(counts.size, 0);
console.log(before ? 'counted for accounts as 0.43.0 made them' : `BORN RIGHT E2E PASS: ${browsers.join(', ')}, with and without a window`);
process.exit(0);
