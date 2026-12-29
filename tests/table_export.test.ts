import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import test, { type TestContext } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import express from 'express';
import { DownloadStore } from '../src/browser/Downloads.js';
import { csvCell, exportTable, TABLE_FORMATS, type TableInput } from '../src/core/tableExport.js';
import { columnName, displayWidth, sheetNames } from '../src/core/xlsx.js';
import { createTranslator } from '../src/i18n.js';
import { insightsTable, METRIC_NAMES } from '../src/insights/export.js';
import { computeInsights, METRICS } from '../src/insights/Insights.js';
import { mountScheduleRoutes } from '../src/http/schedules.js';
import { sendInsights } from '../src/http/tableDownload.js';
import { createMcpServer } from '../src/mcp/server.js';
import { runsTable } from '../src/schedules/export.js';
import { planSchema } from '../src/schedules/plan.js';
import { Scheduler } from '../src/schedules/scheduler.js';
import { ScheduleStore } from '../src/schedules/store.js';
import { removeDir } from './fixtures/removeDir.js';

// #121: tables that open in a spreadsheet program, and whose cells never run.

const temporary = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-table-'));
  t.after(() => removeDir(dir));
  return dir;
};

/** Reads the archive from its central directory, as a spreadsheet program does. */
function unzip(file: Buffer): Map<string, string> {
  const end = file.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1')), parts = new Map<string, string>();
  assert.equal(end, file.length - 22, 'nothing behind the end record');
  let at = file.readUInt32LE(end + 16);
  for (let n = file.readUInt16LE(end + 10); n > 0; n--) {
    assert.equal(file.toString('latin1', at, at + 4), 'PK\x01\x02');
    const size = file.readUInt32LE(at + 20), length = file.readUInt32LE(at + 24), nameLength = file.readUInt16LE(at + 28), place = file.readUInt32LE(at + 42);
    const name = file.toString('utf8', at + 46, at + 46 + nameLength);
    assert.equal(file.toString('latin1', place, place + 4), 'PK\x03\x04');
    const start = place + 30 + file.readUInt16LE(place + 26) + file.readUInt16LE(place + 28);
    const content = inflateRawSync(file.subarray(start, start + size));
    assert.equal(content.length, length, name);
    parts.set(name, content.toString('utf8'));
    at += 46 + nameLength + file.readUInt16LE(at + 30) + file.readUInt16LE(at + 32);
  }
  return parts;
}

const office = ['soffice', 'libreoffice'].find(name => spawnSync(name, ['--version'], { timeout: 60_000 }).status === 0);
/** What LibreOffice reads: the first sheet as tab-separated text. */
function opened(t: TestContext, file: string, infilter?: string): string {
  const dir = temporary(t);
  execFileSync(office!, [`-env:UserInstallation=file://${join(dir, 'profile')}`, '--headless', ...(infilter ? [`--infilter=${infilter}`] : []), '--convert-to', `csv:Text - txt - csv (StarCalc):9,34,76,1,,0,false,true,false`, '--outdir', dir, file], { timeout: 180_000, stdio: 'ignore', env: { ...process.env, LC_ALL: 'C.UTF-8' } });
  const found = readdirSync(dir).find(name => name.endsWith('.csv'));
  assert.ok(found, 'LibreOffice opened the file');
  return readFileSync(join(dir, found), 'utf8').replace(/^\uFEFF/, '');
}

const ATTACKS = ["=CMD|' /C calc'!A0", '+1+1', '@SUM(A1)', '-2+3', '\t=1+1', '\r=1+1', '  =1+1', '＝1+1'];

test('a workbook has the parts it needs, a header that stays, widths for Chinese and no control characters', () => {
  const { name, bytes, rows } = exportTable('xlsx', { title: '每日 价格/监控', rows: [{ 名称: '智能手机超长名称测试', price: 12.5, ok: true, id: 1234567890123456789n.toString() }, { 名称: 'a\u0000b\u0008c\ud800d', price: -3, extra: { a: 1 } }], summary: { 来源: 'https://example.com' }, summaryName: '概要' });
  assert.deepEqual([name, rows], ['每日 价格_监控.xlsx', 2]);
  const parts = unzip(bytes);
  assert.deepEqual([...parts.keys()].sort(), ['[Content_Types].xml', '_rels/.rels', 'docProps/core.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml']);
  const sheet = parts.get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/);
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr">/, 'the header has the bold style');
  assert.match(parts.get('xl/styles.xml')!, /<font><b\/>/);
  assert.match(sheet, /<col min="1" max="1" width="22" customWidth="1"\/>/, 'ten Chinese characters take the room of twenty, and two to spare');
  assert.match(sheet, /<c r="B2"><v>12.5<\/v><\/c><c r="C2" t="b"><v>1<\/v><\/c>/, 'numbers and truth values stay what they are');
  assert.match(sheet, /<t xml:space="preserve">abcd<\/t>/);
  for (const [part, text] of parts) assert.doesNotMatch(text, /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/, part);
  assert.match(parts.get('xl/workbook.xml')!, /<sheet name="每日 价格 监控" .*<sheet name="概要" /);
});

test('what would run as a formula is text, in CSV and in a workbook', () => {
  for (const attack of ATTACKS) assert.match(csvCell(attack), /^"?'/, JSON.stringify(attack));
  const csv = exportTable('csv', { title: 'x', rows: ATTACKS.map(value => ({ value })) }).bytes.toString('utf8');
  assert.equal(csv.charCodeAt(0), 0xfeff, 'Excel needs the mark to read Chinese');
  assert.ok(csv.includes("\r\n'=CMD|' /C calc'!A0\r\n") && csv.includes("\r\n'+1+1\r\n") && csv.includes("\r\n'@SUM(A1)\r\n"));
  // A cell cannot be left by a separator of another country, a quote or a new line.
  assert.equal(csvCell('a;=1+1'), `"a;'=1+1"`);
  assert.equal(csvCell('a"\n=1+1'), `"a""\n'=1+1"`);
  // Numbers are not touched, also when they came as text.
  assert.deepEqual([csvCell(-5), csvCell('-12.5'), csvCell('-'), csvCell('a-b'), csvCell('+12025550100')], ['-5', '-12.5', "'-", 'a-b', "'+12025550100"]);
  const sheet = unzip(exportTable('xlsx', { title: 'x', rows: ATTACKS.map(value => ({ [value]: value })) }).bytes).get('xl/worksheets/sheet1.xml')!;
  assert.doesNotMatch(sheet, /<f>|t="str"/);
  assert.match(sheet, /<c r="A2" s="2" t="inlineStr"><is><t xml:space="preserve">=CMD\|' \/C calc'!A0<\/t>/, 'the text itself is not changed');
});

test('markup, codes and lengths that break a workbook are taken care of', () => {
  const sheet = unzip(exportTable('xlsx', { title: 'x', rows: [{ a: '<b>&"', b: '_x000D_', c: 'x'.repeat(40_000), d: 12345678901234567890, e: '1\r\n2' }] }).bytes).get('xl/worksheets/sheet1.xml')!;
  assert.ok(sheet.includes('&lt;b&gt;&amp;&quot;') && sheet.includes('_x005F_x000D_') && sheet.includes('s="3" t="inlineStr"><is><t xml:space="preserve">1\n2<'));
  assert.match(sheet, /\[cut: 40000 characters\]/);
  assert.ok(/<t xml:space="preserve">(x+[^<]*)</.exec(sheet)![1].length <= 32_767);
  assert.match(sheet, /12345678901234567000<\/t>/, 'a number Excel would round is text');
  assert.deepEqual(sheetNames(['a/b:c', "'x'", '', '长'.repeat(40), 'History', 'A B C', '长'.repeat(40)]), ['a b c', 'x', 'Sheet3', '长'.repeat(31), 'History 2', 'A B C 2', `${'长'.repeat(27)} 2`]);
  assert.deepEqual([0, 25, 26, 701, 702].map(columnName), ['A', 'Z', 'AA', 'ZZ', 'AAA']);
  assert.equal(displayWidth('价格 ab'), 7);
  assert.throws(() => exportTable('xlsx', { title: 'x', rows: [Object.fromEntries(Array.from({ length: 16_385 }, (_, n) => [`c${n}`, n]))] }), /16384 columns.*Nothing was written/);
});

test('Markdown cannot be left, loads no picture and has no link of its own; JSON keeps the rows', () => {
  const rows = [{ a: 'x|y', b: '![p](https://evil.example/?q=1)', n: 3 }, { a: '<img src=x>\nz', n: 4 }];
  const text = exportTable('md', { title: '价格 [1]', rows, summary: { from: 'a|b' } }).bytes.toString();
  assert.equal(text, '# 价格 \\[1\\]\n\n- from: a\\|b\n\n| a | b | n |\n| --- | --- | ---: |\n| x\\|y | !\\[p\\](https://evil.example/?q=1) | 3 |\n| &lt;img src=x><br>z |  | 4 |\n');
  assert.deepEqual(JSON.parse(exportTable('json', { title: 't', rows }).bytes.toString()), { title: 't', rows });
});

test('lists under a first row of names, single values and rows that differ are tables too', () => {
  const lines = (rows: unknown[]) => exportTable('csv', { title: 't', rows }).bytes.toString().slice(1).trimEnd().split('\r\n');
  assert.deepEqual(lines([['a', 'b'], [1, 2, 3]]), ['a,b,', '1,2,3']);
  assert.deepEqual(lines(['x', 7]), ['value', 'x', '7']);
  assert.deepEqual(lines([{ a: 1 }, { b: 2 }, { __proto__: null, constructor: 'c' }]), ['a,b,constructor', '1,,', ',2,', ',,c']);
  assert.deepEqual(exportTable('xlsx', { title: 't', rows: [] }).rows, 0);
});

test('an array mixed with other row types stays intact under value in every table format', () => {
  const input = { title: 'Items', rows: [{ item: 'Tea' }, [10, 20, 30], 7] };
  const file = (format: typeof TABLE_FORMATS[number]) => exportTable(format, input).bytes;
  assert.equal(file('csv').toString(), '\uFEFFitem,value\r\nTea,\r\n,"[10,20,30]"\r\n,7\r\n');
  assert.match(file('md').toString(), /\|  \| \\\[10,20,30\\\] \|/);
  const sheet = unzip(file('xlsx')).get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, /<row r="3"><c r="B3"[^>]*><is><t[^>]*>\[10,20,30\]<\/t>/);
  assert.deepEqual(JSON.parse(file('json').toString()), input);
});

test('LibreOffice opens a Chinese title and 10,000 rows, and calculates nothing', { skip: !office && 'LibreOffice is not installed' }, t => {
  const dir = temporary(t), rows = Array.from({ length: 10_000 }, (_, n) => ({ 编号: n + 1, 商品: `商品 ${n} 号`, 价格: n / 4, 备注: ATTACKS[n % ATTACKS.length].trim() }));
  const input: TableInput = { title: '每日价格监控：全部商品', rows };
  const book = exportTable('xlsx', input);
  writeFileSync(join(dir, book.name), book.bytes);
  const lines = opened(t, join(dir, book.name)).trimEnd().split('\n');
  assert.equal(lines.length, 10_001);
  assert.equal(lines[0].replaceAll('"', ''), '编号\t商品\t价格\t备注');
  assert.equal(lines[1].replaceAll('"', ''), "1\t商品 0 号\t0\t=CMD|' /C calc'!A0");
  assert.equal(lines[10_000].replaceAll('"', ''), '10000\t商品 9999 号\t2499.75\t＝1+1');
  // The same in CSV, read with the settings LibreOffice proposes, and with the semicolon of other countries.
  const csv = exportTable('csv', { title: 't', rows: [...ATTACKS, 'a;=1+1', 'b\n=1+1'].map(备注 => ({ 备注, row: 'x' })) });
  writeFileSync(join(dir, 't.csv'), csv.bytes);
  for (const separator of [44, 59]) {
    // Token 7 false, 8 true: formulas are recognised, as when the file is opened by a double click.
    const read = opened(t, join(dir, 't.csv'), `Text - txt - csv (StarCalc):${separator},34,76,1,,0,false,true,false,false,false,-1,true`);
    assert.doesNotMatch(read, /(^|[\t"])2(["\t]|$)|#NAME|Err:/m, `separator ${String.fromCharCode(separator)}: ${read}`);
  }
});

test('a title that climbs out of the folder stays in the downloads folder', async t => {
  const dir = temporary(t), store = new DownloadStore({}, dir);
  for (const title of ['../../etc/passwd', '..\\..\\Windows\\win.ini', 'CON', '\u202Egpj', '价格'.repeat(300)]) {
    const record = await store.save({ ...exportTable('csv', { title, rows: [{ a: 1 }] }), source: 'agent' });
    assert.ok(resolve(record.path!).startsWith(resolve(dir) + sep) && record.path!.endsWith('.csv'), record.path);
    assert.ok(existsSync(record.path!) && Buffer.byteLength(record.name) <= 150);
    assert.deepEqual((await store.read(record.id)).total, record.bytes);
  }
  assert.equal((await store.list()).length, 5);
  assert.equal((await store.list()).every(({ url }) => url === 'waymark:agent'), true);
});

const plan = (more: object) => planSchema.parse({ name: '每日价格', enabled: true, time: '09:00', timezone: 'Asia/Shanghai', days: [1], ...more });
const zh = createTranslator('zh-CN').t;

test('runs of a page plan are lines with their numbers and changes; rows of a module are the table', () => {
  const page = runsTable(plan({ url: 'https://example.com/' }), [
    { run: 'r2', at: '2026-12-24T01:00:00.000Z', status: 'succeeded', trigger: 'scheduled', durationMs: 1234, message: '10 chars', features: { characters: 10, lines: 1, numbers: 2, metadata: { views: 120 } }, change: { delta: { views: 20 } } },
    { run: 'r1', at: '2026-12-23T01:00:00.000Z', status: 'failed', message: 'x' }], zh);
  const lines = exportTable('csv', page).bytes.toString().slice(1).split('\r\n');
  assert.equal(lines[0], '时间（Asia/Shanghai）,状态,说明,触发方式,耗时（秒）,播放量,播放量（变化）,字符数,行数,数字个数,运行编号');
  assert.equal(lines[1], '2026-12-24 09:00,已完成,10 chars,定时,1.2,120,20,10,1,2,r2');
  assert.deepEqual([page.summary!['运行次数'], page.summary!['未成功']], [2, 1]);

  const runs = [{ run: 'b', at: '2026-12-24T01:00:00.000Z', status: 'succeeded', rows: 2, result: { rows: [{ item: '茶', price: 3 }, { item: '米', price: 5 }], page: 1 } }, { run: 'a', at: '2026-12-23T01:00:00.000Z', status: 'succeeded', rows: 1, result: [{ item: '茶', price: 2 }] }];
  const table = runsTable(plan({ module: 'prices' }), runs, zh);
  assert.deepEqual(exportTable('csv', table).bytes.toString().slice(1).trimEnd().split('\r\n'), ['采集时间（Asia/Shanghai）,item,price', '2026-12-24 09:00,茶,3', '2026-12-24 09:00,米,5', '2026-12-23 09:00,茶,2']);
  assert.deepEqual(table.more!.map(({ name, rows }) => [name, rows.length]), [['运行记录', 2]]);
  assert.deepEqual(exportTable('csv', runsTable(plan({ module: 'prices' }), [runs[1]], zh, { single: true })).bytes.toString().slice(1).trimEnd().split('\r\n'), ['item,price', '茶,2']);
  const own = runsTable(plan({ module: 'prices' }), [{ run: 'c', at: '2026-12-24T01:00:00.000Z', status: 'succeeded', result: [{ collectedAt: 'theirs' }] }], zh);
  assert.deepEqual(exportTable('csv', own).bytes.toString().slice(1).trimEnd().split('\r\n'), ['collectedAt', 'theirs']);
});

test('a module that names its columns is read by people in a workbook, and by programs in a CSV file, whose header stays as it was', () => {
  const rows = [{ name: '音箱', sku: 'A1', price: 129 }, { name: '耳机', sku: 'B2', price: 59 }], columns = [{ key: 'price', label: '到手价' }, { key: 'name', label: '商品' }];
  const runs = [{ run: 'a', at: '2026-12-24T01:00:00.000Z', status: 'succeeded', result: { blocks: [{ type: 'table', columns, rows }] } }], module = plan({ module: 'prices' });
  const lines = (format: 'csv' | 'md', of: Parameters<typeof runsTable>[0], single = true) => exportTable(format, runsTable(of, runs, zh, { single })).bytes.toString().replace('\uFEFF', '').trimEnd().split(/\r?\n/);
  assert.deepEqual(lines('csv', module), ['name,sku,price', '音箱,A1,129', '耳机,B2,59']);
  assert.equal(lines('csv', module, false)[0], '采集时间（Asia/Shanghai）,name,sku,price');
  assert.ok(lines('md', module).includes('| 到手价 | 商品 | sku |'));
  assert.match(unzip(exportTable('xlsx', runsTable(module, runs, zh, { single: true })).bytes).get('xl/worksheets/sheet1.xml')!, /<c r="A1"[^>]*><is><t[^>]*>到手价<.*<c r="B1"[^>]*><is><t[^>]*>商品</);
  // No program has read what a strategy found before it named its columns.
  assert.equal(lines('csv', { name: '价格', timezone: 'Asia/Shanghai', recipe: { id: 'watch.price' } })[0], '到手价,商品,sku');
});

test('#371 a strategy: one table of a file has all of each run, with the times of people, where the first shows what stands out', () => {
  const shown = (work: string) => ({ type: 'table', title: '最突出的', columns: [{ key: 'work', label: '作品' }], rows: [{ work, published: 'x' }] });
  const whole = (...rows: object[]) => ({ type: 'table', title: '全部作品', detail: true, whole: true, columns: [{ key: 'title', label: '标题', link: 'url' }, { key: 'published', label: '发布时间', time: true }], rows });
  const runs = [
    { run: 'b', at: '2026-12-26T01:00:00.000Z', status: 'succeeded', result: { summary: 's', blocks: [shown('A'), whole({ title: 'A', url: 'https://x.example/a', published: '2026-12-25T16:30:12.345Z' }, { title: 'B', published: '2023' })] } },
    // Kept by a release that did not say which table has everything.
    { run: 'a', at: '2026-12-25T01:00:00.000Z', status: 'succeeded', result: { summary: 's', blocks: [shown('C')] } }];
  const table = runsTable({ name: '账号', timezone: 'Asia/Shanghai', recipe: { id: 'watch.accounts' } }, runs, zh), lines = (format: 'csv' | 'json') => exportTable(format, table).bytes.toString().replace('\uFEFF', '').trimEnd();
  assert.deepEqual(lines('csv').split('\r\n'), ['采集时间（Asia/Shanghai）,标题,发布时间 (Asia/Shanghai),作品,网址', '2026-12-26 09:00,A,2026-12-26 00:30,,https://x.example/a', '2026-12-26 09:00,B,2023,,', '2026-12-25 09:00,,x,C,'], 'the address, which is behind the title on the screen, has a column of its own');
  assert.match(lines('json'), /"published": "2026-12-25T16:30:12\.345Z"/, 'programs get the time itself');
  assert.equal(exportTable('csv', table).rows, 3);
});

test('every metric has a name for people', () => {
  assert.deepEqual(METRICS.map(({ id }) => id).filter(id => !METRIC_NAMES[id]), []);
});

test('every name in an exported table is in both languages', () => {
  const rows = new Set(Object.keys(createRequire(import.meta.url)('../src/app/shell/i18n/en.json') as Record<string, string>)), asked: string[] = [];
  const note = (key: string) => { asked.push(key); return key; };
  const metadata = { views: 1, likes: 1, comments: 1, shares: 1, downloads: 1, plays: 1, ratings: 1, reviews: 1, published: 'x' };
  const table = runsTable(plan({ url: 'https://example.com/' }), ['running', 'failed', 'succeeded', 'interrupted', 'skipped'].map(status => ({ run: 'r', at: '2026-12-24T01:00:00.000Z', status, message: 'm', trigger: 'manual', durationMs: 1, code: 'X', analysis: 'a', review: 'adopt', rows: 0, result: {}, features: { characters: 1, lines: 1, numbers: 1, metadata }, change: { delta: { views: 1 } } })), note, { omitted: 1 });
  exportTable('csv', table);
  const event = (at: number, action: string, status: string, detail: object = {}) => ({ id: `e${at}`, sequence: at, timestamp: new Date(Date.now() - 1000 + at).toISOString(), session: 's', action, status, detail, after: { url: 'https://example.com/' }, error: status === 'failure' ? 'Timeout' : undefined });
  exportTable('md', insightsTable(computeInsights([event(1, 'navigate', 'success'), event(2, 'click', 'failure'), event(3, 'mcp.call', 'info', { tool: 'act', ok: true })] as never), note));
  assert.ok(asked.length > 80);
  assert.deepEqual([...new Set(asked)].filter(key => !rows.has(key) && !['AI', '%', 'Token'].includes(key)), []);
});

async function serve(t: TestContext, mount: (app: express.Express) => void) {
  const app = express();
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(done => server.once('listening', done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

test('GET ...?format= answers with a file under the name of the plan, and without it with JSON as before', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-table-')), store = new ScheduleStore(join(dir, 's.sqlite'));
  const scheduler = new Scheduler(store, async () => ({ title: 't', text: 'x 1', url: 'https://example.com/' }));
  t.after(async () => {
    await scheduler.stop();
    removeDir(dir);
  });
  const id = store.save(plan({ url: 'https://example.com/' }), Date.now());
  const claim = store.claim(id, Date.now(), true, 1000)!;
  store.complete(id, claim.run, { status: 'succeeded', message: 'ok', result: [{ a: '=1' }], rows: 1 });
  const url = await serve(t, app => {
    mountScheduleRoutes(app, scheduler, async () => [], Date.now, undefined, undefined, () => 'zh-CN');
    app.get('/api/insights', (req, res) => sendInsights(res, computeInsights([]), req.query.format, 'en'));
  });
  for (const format of TABLE_FORMATS) {
    const response = await fetch(`${url}/api/schedules/${id}/runs?format=${format}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-disposition'), `attachment; filename="____.${format}"; filename*=UTF-8''%E6%AF%8F%E6%97%A5%E4%BB%B7%E6%A0%BC.${format}`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.match(await (await fetch(`${url}/api/schedules/${id}/runs/${claim.run}?format=csv`)).text(), /a,waymark\.epoch,waymark\.waymark,[^\r\n]*\r\n'=1,1,/);
  assert.equal((await (await fetch(`${url}/api/schedules/${id}/runs`)).json()).runs.length, 1);
  const refused = await fetch(`${url}/api/schedules/${id}/runs?format=exe`);
  assert.deepEqual([refused.status, refused.headers.get('content-disposition')], [400, null]);
  assert.match(await (await fetch(`${url}/api/insights?format=md`)).text(), /^# Insights \(last 30 days\)[\s\S]*Action success/);
  assert.equal((await fetch(`${url}/api/insights?format=../x`)).status, 400);
  assert.ok(Array.isArray((await (await fetch(`${url}/api/insights`)).json()).metrics));
  assert.equal(readdirSync(dir).some(name => /csv|xlsx/.test(name)), false, 'a file a browser saves leaves nothing here');
});

test('an agent saves the rows it collected with download, and finds the way with discover', async t => {
  const dir = temporary(t), downloads = new DownloadStore({}, dir), recorded: Array<{ action: string; detail?: Record<string, unknown> }> = [];
  const runtime = { downloads, isPaused: () => false, audit: { record: (event: never) => { recorded.push(event); }, list: () => [] } };
  const server = createMcpServer(runtime as never, {} as never, { toolProfile: { profile: 'core' }, actor: () => ({ agent: 'codex', source: 'mcp-client', session: 's', sessionSource: 'mcp-session', transport: 'mcp-session' }) as never });
  const client = new Client({ name: 'test', version: '1' }), [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const call = async (name: string, args: object) => {
    const text = ((await client.callTool({ name, arguments: args as never })).content as Array<{ text: string }>)[0].text;
    return JSON.parse(text.startsWith('{') ? text : text.split('\n').slice(1, -2).join('\n')) as Record<string, any>;
  };
  const saved = await call('download', { action: 'table', title: '竞品价格', rows: [{ 商品: '茶', price: 3 }] });
  assert.equal(saved.name, '竞品价格.xlsx');
  assert.ok(saved.path.startsWith(dir) && existsSync(saved.path) && saved.rows === 1);
  assert.equal((await call('download', { action: 'table' })).code, 'USAGE');
  assert.equal((await downloads.list()).length, 1, 'a refused call leaves nothing');
  assert.deepEqual(recorded.filter(({ action }) => action === 'download.table').map(({ detail }) => detail!.rows), [1]);
  assert.doesNotMatch(JSON.stringify(recorded), /茶/, 'the ledger counts the rows and does not keep them');
  const mixed = await call('download', { action: 'table', format: 'csv', rows: [[1, 2, 3], { item: 'Coffee' }] });
  assert.equal(readFileSync(mixed.path, 'utf8'), '\uFEFFvalue,item\r\n"[1,2,3]",\r\n,Coffee\r\n');
  assert.equal(mixed.rows, 2);
  assert.doesNotMatch(JSON.stringify(recorded), /Coffee/);
  const listed = (await client.listTools()).tools.find(({ name }) => name === 'download')!;
  assert.match(listed.description!, /table saves rows as xlsx/);
  assert.equal(listed.inputSchema.properties!.rows, undefined, 'a rare field is not in the list every agent reads');
  assert.equal((await call('discover', { query: '导出 excel 表格' })).tools[0].name, 'download');
  assert.ok((await call('discover', { name: 'download' })).inputSchema.properties.rows);
});
