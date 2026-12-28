import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock, type TestContext } from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { createLocalCapabilities } from '../src/capabilities/local.js';
import { ChallengeBroker } from '../src/challenge/ChallengeBroker.js';
import { loadConfig } from '../src/config.js';
import { FileMemo } from '../src/core/fileMemo.js';
import { BUILTIN_SITE_PACKS } from '../src/core/plaza/builtinPacks.js';
import type { RecipePage } from '../src/ecosystem/recipes/driver.js';
import { RecipeRunner } from '../src/ecosystem/recipes/runner.js';
import { recipesOf } from '../src/ecosystem/recipes/service.js';
import type { WaymarkError } from '../src/errors.js';
import { recipeSaid } from '../src/schedules/recipePlans.js';
import { removeDir } from './fixtures/removeDir.js';

// What the console's lists cost (#330), and which version of a package counts (#329). The lists are asked for every few
// seconds, so a package is read when it has changed and not each time; and what runs is read and compared every time.

const person = { person: true, label: 'console', via: 'console' as const };
/** Files that have been there for a while. */
const old = (...files: string[]) => { for (const file of files) utimesSync(file, new Date('2026-12-01'), new Date('2026-12-01')); };

test('#330 what was made of files is kept until one of them changes, comes or goes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-lists-')), clock = { now: Date.now() }, memo = new FileMemo<string>(() => clock.now), file = join(dir, 'a.txt'), beside = join(dir, 'b.txt');
  t.after(() => removeDir(dir));
  let made = 0;
  const text = () => memo.get('both', goesBy => { made++; return readFileSync(goesBy(file), 'utf8') + readFileSync(goesBy(beside), 'utf8'); });
  // Written long ago, or the next one would fall within the same tick of the file system's clock.
  writeFileSync(file, 'one'); old(file);
  assert.throws(text, /ENOENT/);
  clock.now += 5000;
  assert.throws(text, /ENOENT/); assert.throws(text, /ENOENT/);
  assert.equal(made, 2, 'a failure is kept as well');
  writeFileSync(beside, '-'); old(beside);
  assert.equal(text(), 'one-');
  clock.now += 5000;
  text(); text();
  const before = made;
  assert.deepEqual([text(), made], ['one-', before]);
  writeFileSync(file, 'two');
  assert.deepEqual([text(), made], ['two-', before + 1]);
  // Right after a change another one can look the same: as long, and within one tick of the file system's clock.
  const { atime, mtime } = statSync(file), look = () => { const { mtimeMs, ctimeMs, size } = statSync(file); return `${mtimeMs} ${ctimeMs} ${size}`; };
  const first = look();
  writeFileSync(file, 'six'); utimesSync(file, atime, mtime);
  assert.equal(text(), 'six-', first === look() ? 'read again although it looks the same' : 'read again');
  clock.now += 5000;
  text();
  const settled = made;
  text(); text();
  assert.equal(made, settled, 'left alone for a while, it is read no more');
  rmSync(beside);
  assert.throws(text, /ENOENT/);
  // A file from a computer whose clock is ahead counts from when it was seen first.
  writeFileSync(beside, '!'); utimesSync(beside, new Date(clock.now + 3600_000), new Date(clock.now + 3600_000));
  text(); clock.now += 5000; text();
  const ahead = made;
  assert.deepEqual([text(), made], ['six!', ahead]);
});

function lab(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-lists-')), config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false });
  config.browser.ambientMouse.enabled = false;
  Object.assign(config.audit, { directory: join(dir, 'audit'), captureScreenshots: false });
  Object.assign(config.challenge, { ocrPrewarm: 'off', maxOcrAttempts: 0 });
  const packages = join(dir, 'packages');
  mkdirSync(packages);
  config.ecosystem = { plazaFolders: [packages] };
  const capabilities = createLocalCapabilities(config), audit = new AuditLog(config.audit.directory), runtime = new BrowserRuntime(config, audit, capabilities);
  const recipes = recipesOf(runtime, new ChallengeBroker(runtime, config, capabilities)), { plaza } = recipes, told: string[] = [];
  const record = audit.record.bind(audit);
  audit.record = event => { told.push(event.action); return record(event); };
  t.after(async () => { await runtime.close(); removeDir(dir); });
  const put = (name: string, manifest: object, files: Record<string, string> = {}) => {
    mkdirSync(join(packages, name), { recursive: true });
    for (const [file, text] of Object.entries({ ...files, 'waymark-package.json': JSON.stringify(manifest) })) { writeFileSync(join(packages, name, file), text); old(join(packages, name, file)); }
  };
  const install = (id: string) => { const { permissions, hash } = plaza.registry.search().find(({ manifest }) => manifest.id === id)!; return plaza.registry.install(id, { grant: permissions, trust: hash }, person); };
  const copyOf = (id: string, file = 'waymark-package.json') => join(plaza.registry.root, 'packages', id, plaza.registry.entry(id)!.copy, file);
  return { dir, recipes, plaza, put, install, copyOf, told, runtime };
}
const reading = (version: string, more: Record<string, unknown> = {}) => ({ kind: 'automation', id: 'studio.reading', version, name: `Reading ${version}`, description: 'Reads a list.', automation: { format: 'recipe', effects: 'read', pack: 'site.studio.example', recipe: {
  inputs: { type: 'object', required: [], properties: {} }, phases: [{ name: 'read', effect: 'read', steps: [{ kind: 'readList', purpose: 'a.list', into: 'rows' }] }], receipt: { fields: [], screenshots: 'none' } } }, ...more });
const pack = (version: string, more: Record<string, unknown> = {}) => ({ kind: 'site-pack', id: 'site.studio.example', version, description: 'The studio.', sitePack: { origins: ['https://studio.example'], lastVerified: '2026-12-23',
  purposes: { 'a.list': { routes: [{ id: 'page', surface: 'page', open: 'https://studio.example/', rows: { state: 'list' }, robots: { result: 'allowed' } }], fields: { id: 'id' } } }, ...more } });

test('#330 a list of the plaza reads only what has changed, and looks at the sources and the site packs once', t => {
  const { plaza, recipes, put, install } = lab(t);
  put('reading', reading('1.0.0')); put('pack', pack('1.0.0'));
  install('studio.reading'); install('site.studio.example');
  // These files have just been written. A console has had them for days.
  mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_000 });
  t.after(() => mock.timers.reset());
  const [first, second] = [plaza.sources().packages, plaza.sources().packages], kinds = new Set(first.map(({ source }) => source.kind));
  assert.deepEqual([...kinds].sort(), ['builtin', 'folder', 'import']);
  assert.ok(first.every((item, at) => item === second[at]), 'the same objects, so nothing was read or hashed again');
  put('reading', reading('1.1.0'));
  const third = plaza.sources().packages, changed = third.filter(item => !first.includes(item));
  assert.deepEqual(changed.map(({ manifest: { id, version } }) => [id, version]), [['studio.reading', '1.1.0']], 'although it is as long as the one before, and as old');

  const count = { sources: 0, sitePacks: 0 };
  for (const name of ['sources', 'sitePacks'] as const) { const real = plaza[name].bind(plaza) as () => never; plaza[name] = () => { count[name]++; return real(); }; }
  assert.equal(recipes.listFor('en').find(({ id }) => id === 'studio.reading')!.sites[0], 'studio.example');
  assert.deepEqual(count, { sources: 1, sitePacks: 1 });
  for (let n = 0; n < 5; n++) assert.deepEqual(recipeSaid({ recipe: { id: 'studio.reading', version: '1.0.0', inputs: {}, effects: 'read' } } as never), { name: 'Reading 1.0.0', about: [] }, 'as the version that runs is called, not the one on offer');
  assert.equal(count.sources, 1, 'a name asks no source');
});

test('#353 what is installed stays in the lists when nobody offers it any more, until it is removed', t => {
  const { dir, plaza, recipes, put, install } = lab(t), shown = () => recipes.listFor('en').find(({ id }) => id === 'studio.reading'), found = (words = '') => plaza.registry.search(words).filter(({ manifest }) => manifest.id === 'studio.reading');
  put('reading', reading('1.0.0')); put('pack', pack('1.0.0'));
  install('studio.reading'); install('site.studio.example');
  const before = found();
  removeDir(join(dir, 'packages', 'reading'));
  assert.equal(plaza.registry.find('studio.reading'), undefined, 'nobody offers it');
  assert.deepEqual([shown()?.installed?.version, shown()?.update, shown()?.sites], ['1.0.0', false, ['studio.example']]);
  assert.deepEqual(found(), before, 'and it says where it is from');
  assert.deepEqual([found('reading').length, found('nothing of the kind').length], [1, 0]);
  plaza.registry.remove('studio.reading', person);
  assert.deepEqual([shown(), found()], [undefined, []]);
});

test('#330 the hash of code is compared before every run, whatever the lists have kept', async t => {
  const { plaza, put, install, copyOf } = lab(t);
  put('pacer', { kind: 'capability', id: 'pacing.steady', version: '1.0.0', description: 'Waits.', files: ['pacer.mjs'], capability: { slot: 'pacing', provider: 'action.pacing.steady', dataEgress: 'local-only', module: 'pacer.mjs' } },
    { 'pacer.mjs': "export default { manifest: { id: 'action.pacing.steady', version: '1.0.0' }, delay: () => 300 };\n" });
  install('pacing.steady');
  const copy = copyOf('pacing.steady', 'pacer.mjs'), { atime, mtime } = statSync(copy);
  assert.equal(plaza.registry.look('pacing.steady').manifest.version, '1.0.0');
  // As long as before, and given back its old time.
  writeFileSync(copy, readFileSync(copy, 'utf8').replace('300', '301')); utimesSync(copy, atime, mtime);
  assert.throws(() => plaza.registry.load('pacing.steady'), (error: WaymarkError) => error.data.reason === 'CODE_NOT_TRUSTED');
  await assert.rejects(plaza.tryOut('pacing.steady'), /changed after it was trusted.*It was not run/);
});

test('#329 a pack of one\'s own stays in force beside a newer one that ships; one that came from us gives way', t => {
  const { plaza, put, install } = lab(t), shipped = BUILTIN_SITE_PACKS.find(({ id }) => id === 'site.zhihu.com')!, version = () => plaza.sitePack('site.zhihu.com')!.version;
  // Theirs was newer when they installed it; the next Waymark ships one with a higher number.
  put('zhihu', { ...structuredClone(shipped), version: '99.0.0' });
  install('site.zhihu.com');
  const file = join(plaza.registry.root, 'registry.json'), change = (edit: (entry: Record<string, any>) => void) => { const data = JSON.parse(readFileSync(file, 'utf8')); edit(data.installed['site.zhihu.com']); writeFileSync(file, JSON.stringify(data)); };
  change(entry => { entry.version = '0.0.1'; });
  assert.equal(version(), '99.0.0', 'the copy is what counts, and it is theirs');
  assert.ok(plaza.sitePacks().some(({ id, version }) => id === 'site.zhihu.com' && version === '99.0.0'));
  change(entry => { entry.source = { kind: 'builtin', where: 'site-packs/site.zhihu.com' }; });
  assert.equal(version(), shipped.version, 'a copy of an older one of ours is no choice against the newer');
});

test('#329 an installed pack that this Waymark cannot read says what is wrong with it, once in the ledger and in every run', async t => {
  const { plaza, recipes, put, install, copyOf, told } = lab(t);
  put('reading', reading('1.0.0')); put('pack', pack('1.0.0'));
  install('studio.reading'); install('site.studio.example');
  const page = { url: async () => 'about:blank' } as RecipePage, run = () => new RecipeRunner(recipes.journal, { hold: () => () => undefined, open: async () => page }, id => plaza.packForRun(id))
    .run({ manifest: plaza.registry.look('studio.reading').manifest, hash: 'h', inputs: {}, profile: 'default', trigger: 'console', by: 'console' });
  // As an older Waymark let it in: this one knows no such field.
  const copy = copyOf('site.studio.example');
  writeFileSync(copy, JSON.stringify(pack('1.0.0', { colour: 'blue' })));
  assert.equal(plaza.sitePack('site.studio.example'), undefined);
  assert.equal(recipes.list().find(({ id }) => id === 'studio.reading')?.id, 'studio.reading', 'the lists go on');
  const failed = await run();
  assert.deepEqual([failed.status, failed.error?.reason], ['failed', 'PACK_UNUSABLE']);
  assert.match(failed.error!.message, /^The site pack site\.studio\.example is installed, but this Waymark cannot use it: .*colour.*Nothing was opened/s);
  assert.equal(told.filter(action => action === 'plaza.site_pack_failed').length, 1);
  plaza.registry.remove('site.studio.example', person);
  assert.match((await run()).error!.message, /which is neither built in nor installed/);
});
