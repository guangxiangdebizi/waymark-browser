import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createTranslator } from '../src/i18n.js';
import { PageFailed } from '../src/schedules/failure.js';
import type { Place } from '../src/schedules/ledger.js';
import { SitePushback } from '../src/schedules/plan.js';
import { dayText, saidOf, type Ending } from '../src/schedules/said.js';
import { ModulePushback, SitePaced } from '../src/schedules/visits.js';

// The record of a run says in English, and with times as programs write them, why it ended. A person reads it in their
// language and on their clock.

const NOW = Date.UTC(2026, 11, 29, 3, 30), AT = '2026-12-29T03:30:00.000Z', UNTIL = Date.UTC(2026, 11, 29, 4, 31, 45, 811);
const reader = (locale: string, zone = 'Asia/Shanghai') => { const { t } = createTranslator(locale); return { t, locale, zone, profile: (name: string) => name === 'shop-de' ? 'Shop DE' : name }; };
const said = (end: Partial<Ending>, locale = 'en') => saidOf({ status: 'failed', at: AT, ...end }, reader(locale));
const place = { site: 'shop.example', origin: 'https://www.shop.example', type: 'shop.example/item', exit: 'direct', account: true } as unknown as Place;

test('a site that asked for something is said in words, and so is until when it is left alone', () => {
  const wall = `${new SitePushback('login_wall').message} Other schedules for https://www.shop.example rest until ${new Date(UNTIL).toISOString()}.`;
  assert.equal(said({ code: 'SITE_PUSHBACK', message: wall }), 'The site asked for a sign-in, so nothing was read. Other schedules for www.shop.example wait until Dec 29, 12:31 as well.');
  assert.equal(said({ code: 'SITE_PUSHBACK', message: wall }, 'zh-CN'), '网站要求先登录，所以没有读到。去 www.shop.example 的其他任务也等到 12月29日 12:31 以后。');
  // Records of before had no code.
  assert.equal(said({ message: new SitePushback('challenge').message }), 'The site asked for proof that a person is there, so nothing was read.');
  assert.equal(said({ message: new SitePushback('HTTP 429').message }), 'The site answered 429: too many visits for its liking.');
  assert.equal(said({ message: new SitePushback('HTTP 403').message }), 'The site answered 403 and did not give the page.');
  assert.equal(said({ code: 'SITE_PUSHBACK', message: new ModulePushback('https://www.shop.example', 'HTTP 429', 'https://shop.example/item', UNTIL, NOW).message }),
    'The site answered 429: too many visits for its liking. Other schedules for shop.example wait until Dec 29, 12:31 as well.');
  const skipped = (cause: ConstructorParameters<typeof SitePaced>[2]) => said({ status: 'skipped', code: 'SITE_PACED', message: `skipped: ${new SitePaced(place, NOW, cause).message}` });
  assert.equal(skipped({ at: UNTIL, why: 'day' }), 'shop.example has had all its visits for now; the next one comes after Dec 29, 12:31.');
  assert.equal(skipped({ at: UNTIL, why: 'gap' }), 'shop.example was visited a moment ago; the next visit comes after Dec 29, 12:31.');
  assert.equal(skipped({ until: UNTIL, reason: 'login_wall', whole: true, type: 'shop.example/item' } as ConstructorParameters<typeof SitePaced>[2]), 'www.shop.example refused the last visit, so it is left alone until Dec 29, 12:31.');
});

test('what the way to a page, the computer and the clock did is said by its code', () => {
  const page = new PageFailed('UNREACHABLE', 'ERR_CONNECTION_REFUSED');
  assert.equal(said({ code: page.code, netError: page.netError, message: page.message }, 'de'), createTranslator('de').t('连不上这个网站（{0}）。', ['ERR_CONNECTION_REFUSED']));
  // The computer was too busy, whatever the run was at when that showed.
  assert.match(said({ code: 'ENGINE_BUSY', message: 'Browser collection failed. See the task audit. This computer is overloaded; the page is not at fault.' })!, /computer/);
  assert.equal(said({ status: 'skipped', code: 'FAILING', retryAfterMs: 3 * 3_600_000, message: 'skipped: failing. It failed 3 times in a row, so it is tried less often: next after 2026-12-29T06:30:00.000Z.' }, 'zh-CN'),
    '下次尝试不早于 12月29日 14:30。修好后手动运行一次或重新保存，即恢复原来的频率。');
  assert.equal(said({ message: 'Profile "shop-de" no longer exists. Choose another one for this schedule.' }), 'The account Shop DE no longer exists. Choose another one for this schedule.');
  assert.equal(said({ code: 'WAIT_UNTIL', message: 'failed: Waited for text "Sold" in phase "read", and it did not happen in time.' }), 'The page did not become what it should in the time it had, so the run stopped at that step.');
});

test('what did its work needs no words, and the words of a module stay its own, with the times in them on the clock of the reader', () => {
  assert.equal(said({ status: 'succeeded', message: '12 rows' }), undefined);
  assert.equal(said({ status: 'running', message: 'Manual' }), undefined);
  assert.equal(said({ message: '' }), undefined);
  assert.equal(said({ message: 'failed: No price list before 2026-12-30T01:00:00Z; the last was of 2026-12-28.' }), 'No price list before Dec 30, 09:00; the last was of 2026-12-28.');
});

test('what became of a script is said in words, with its own beside them', () => {
  const zh = (code: string, message: string) => said({ code, message }, 'zh-CN');
  assert.equal(zh('INTERRUPTED', 'interrupted: Its time was over, so the program was ended before it was done. Give it more minutes, or let it do its work in parts and say `more` in its result.'), '到了时限还没有运行完。可以在“编辑”里延长最长运行时间。');
  assert.equal(zh('PROGRAM_GONE', 'failed: C:\\kit\\查 库存.py is not there. It was moved, renamed or deleted. Nothing ran. Put it back, or add the script again from where it is now.'), '脚本已经不在原来的位置：C:\\kit\\查 库存.py。放回去，或者从新位置再添加一次。');
  assert.equal(zh('PROGRAM_FAILED', 'failed: run.py ended with exit code 3: ValueError: no price'), '脚本没有正常结束（退出码 3）。 ValueError: no price');
  assert.equal(said({ code: 'PROGRAM_FAILED', message: 'failed: run.py ended with exit code 3 and said nothing.' }), 'The script did not end normally (exit code 3).');
  assert.equal(zh('PROGRAM_SAYS_FAILED', 'failed: 店铺 3 没有登录'), '店铺 3 没有登录');
});

test('every sentence Waymark itself writes into a record is said in words', () => {
  const own = /'((?:Schedule (?:stopped|requires|could|tab)|Worker stopped|Waymark ended|Missed|Local model|Browser collection)[^']*)'|`((?:Schedule stopped|Execution deadline|Missed its time|Profile "|The schedule is for|The time box)[^`]*)`/g;
  const found = ['scheduler', 'store', 'browser', 'plan'].flatMap(file => [...readFileSync(new URL(`../src/schedules/${file}.ts`, import.meta.url), 'utf8').matchAll(own)].map(([, plain, filled]) => plain ?? filled.replace(/\$\{[^}]*\}/g, '7')));
  assert.ok(found.length >= 18, `${found.length} sentences found`);
  // A site, a page and an address of the form are refused where a plan is saved, not where it runs.
  const elsewhere = /^Schedule requires a valid|^Schedule stopped: $|^Schedule stopped: 7\.$/;
  for (const message of found.filter(text => !elsewhere.test(text))) {
    const code = message.startsWith('The time box') ? 'TIME_BOX' : undefined, text = saidOf({ status: 'failed', at: AT, message, ...(code ? { code } : {}) }, reader('zh-CN'));
    assert.match(text ?? '', /\p{Script=Han}/u, `${message} is shown as it is`);
  }
});

test('every text of a schedule has its words in the other languages', () => {
  // tests/i18n.test.ts looks for the texts of the pages, and holds the other catalogs to the English one.
  const known = createTranslator('en'), folder = new URL('../src/schedules/', import.meta.url), missing: string[] = [];
  for (const file of readdirSync(folder).filter(name => name.endsWith('.ts'))) {
    // Words of the bilingual schedule grammar and examples are inputs, not UI labels.
    const source = readFileSync(new URL(file, folder), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
    const code = /^when(?:Places|Words)?\.ts$/.test(file) ? source.split('\n').filter(line => /\bt\(/.test(line)).join('\n') : source;
    for (const [, text] of code.matchAll(/'((?:[^'\\\n]|\\.)*\p{Script=Han}(?:[^'\\\n]|\\.)*)'/gu)) if (!known.has(text)) missing.push(`${file}: ${text}`);
  }
  assert.deepEqual(missing, []);
});

test('a day has its hour while it is fresh, and its year where that is another one', () => {
  const en = { locale: 'en', zone: 'UTC' };
  assert.deepEqual([dayText('2026-12-28T08:00:00Z', NOW, en), dayText('2026-12-20T08:00:00Z', NOW, en), dayText('2025-12-20T08:00:00Z', NOW, en)], ['Dec 28, 08:00', 'Dec 20', 'Dec 20, 2025']);
});
