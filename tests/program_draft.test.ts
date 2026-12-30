import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseManifest } from '../src/core/plaza/manifest.js';
import { wordsOf } from '../src/ecosystem/programs/command.js';
import { commandIn, wordsIn } from '../src/ecosystem/programs/commandLine.js';
import { describeScript, guessRunner } from '../src/ecosystem/programs/describe.js';
import { formOf } from '../src/ecosystem/programs/draft.js';
import { headerOf } from '../src/ecosystem/programs/header.js';
import { onPath, THIS_COMPUTER } from '../src/ecosystem/programs/interpreter.js';
import { callsOf } from '../src/ecosystem/programs/literals.js';
import { ownModules } from '../src/ecosystem/programs/project.js';
import { runProgram } from '../src/ecosystem/programs/run.js';
import { asFile } from '../src/ecosystem/programs/text.js';
import { prefilled } from '../src/ecosystem/programs/words.js';
import { draftOf, mountDraftSchema, recipeFromDraft } from '../src/ecosystem/recipes/fromProgram.js';

// A script becomes a form without being run: its header, its own way to name options, and the line somebody starts it with.

const windows = process.platform === 'win32', python = onPath(windows ? ['python', 'py'] : ['python3', 'python'], THIS_COMPUTER);
function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-draft-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }));
  return { dir, file: (name: string, text: string | Buffer) => { const path = join(dir, name); mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); return path; } };
}

test('a script is found in whatever somebody pastes', () => {
  const at = (pasted: string) => commandIn(pasted);
  assert.deepEqual(at('"C:\\my work\\check it.py"'), { path: 'C:\\my work\\check it.py', words: [] });
  assert.deepEqual(at('C:\\my work\\check it.py'), { path: 'C:\\my work\\check it.py', words: [] });
  assert.deepEqual(at('file:///C:/my%20work/check.py'), { path: 'C:\\my work\\check.py', words: [] });
  assert.deepEqual(at('python D:\\kit\\run.py trends --day 3'), { path: 'D:\\kit\\run.py', words: ['trends', '--day', '3'] });
  assert.deepEqual(at('cd /d D:\\kit && "C:\\Program Files\\Python312\\python.exe" -u run.py "two words" > out.log 2>&1'), { path: 'D:\\kit\\run.py', interpreter: 'C:\\Program Files\\Python312\\python.exe', words: ['two words'] });
  assert.deepEqual(at('30 8 * * 1-5 cd /srv/kit; /usr/bin/python3 ./run.py --all >> /tmp/x.log'), { path: '/srv/kit/run.py', interpreter: '/usr/bin/python3', words: ['--all'], cron: '30 8 * * 1-5' });
  assert.deepEqual(at('powershell -File C:\\a\\b.ps1 -Name x'), { path: 'C:\\a\\b.ps1', words: ['-Name', 'x'] });
  assert.deepEqual(at('C:\\tools\\sync.exe --fast'), { path: 'C:\\tools\\sync.exe', words: ['--fast'] });
  assert.equal(at('look at the shop every day'), undefined);
  assert.deepEqual(wordsIn(`a "b c" 'd e' ""`), ['a', 'b c', 'd e', '']);
});

test('a script is found under any name its folders may have, and quotes hold a line together', async t => {
  const { dir, file } = folder(t), there = ["Bob's kit/it.mjs", 'old.js files/it.mjs', 'a; b && c/it.mjs', '库存 表/查 库存.mjs'].map(name => file(name, 'console.log(1)'));
  for (const path of there) for (const said of [path, `"${path}"`]) assert.deepEqual((await describeScript({ content: said })).source, { path }, said);
  assert.deepEqual(commandIn(`node "${there[2]}" "x | y" "p && q" 'r; s' > out.log`), { path: there[2], words: ['x | y', 'p && q', 'r; s'] });
  await assert.rejects(describeScript({ path: join(dir, 'gone', "Bob's.mjs") }), /is not there/);
});

test('a file that is dropped is read in what it was written in, and a text is kept as its interpreter reads it', async t => {
  const { file } = folder(t), latin = (text: string) => Buffer.from(text, 'latin1').toString('base64'), wide = (text: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]).toString('base64');
  const textOf = (draft: { source: object }) => (draft.source as { content: string }).content;
  assert.equal(textOf(await describeScript({ file: 'a.js', bytes: wide('// waymark name: 库存\nconsole.log(1)') })), '// waymark name: 库存\nconsole.log(1)');
  // What the test computer takes for its code page is its own affair; no sign is lost at least.
  assert.doesNotMatch(textOf(await describeScript({ file: 'a.js', bytes: latin('console.log("caf\xe9 \xfc")') })), /\ufffd/);
  assert.equal(asFile('a.ps1', 'Write-Output "中"'), '\ufeffWrite-Output "中"');
  assert.deepEqual([asFile('a.ps1', 'x'), asFile('a.ps1', '\ufeff中'), asFile('a.bat', 'a\nb\r\nc'), asFile('a.sh', '#!/bin/sh\r\nls\r\n'), asFile('a.js', 'a\r\nb')], ['x', '\ufeff中', 'a\r\nb\r\nc', '#!/bin/sh\nls\n', 'a\r\nb']);
  assert.equal(asFile('a.py', '#!/usr/bin/python\n# -*- coding: gbk -*-\nprint("中")'), '#!/usr/bin/python\n# -*- coding: utf-8 -*-\nprint("中")');
  assert.equal(asFile('a.py', 'a = 1\nb = 2\n# coding: gbk'), 'a = 1\nb = 2\n# coding: gbk', 'only the first two lines count');
  // The form shows the text and not the mark, and saving it again adds none.
  const { manifest, files } = recipeFromDraft(mountDraftSchema.parse(await describeScript({ file: 'a.ps1', content: '# 中文\nGet-Date' })), { id: 'mine.a', version: '1.0.0' }), back = draftOf({ manifest: parseManifest(manifest, 'a', { own: true }), files: { 'a.ps1': Buffer.from(files['a.ps1']) }, source: { kind: 'folder', where: '' } });
  assert.deepEqual(back?.source, { file: 'a.ps1', content: '# 中文\nGet-Date' });
  if (windows) assert.deepEqual((await describeScript({ path: file('wide.ps1', Buffer.from(wide('param([string]$Shop = "中")'), 'base64')) })).inputs.properties, { Shop: { type: 'string', default: '中' } });
});

test('the colon of an address, a path or a time belongs to what a field begins with', () => {
  const { inputs } = headerOf(['# waymark input shop (url, --shop) = https://shop.example:8080/de: Address of the shop', '# waymark input folder = D:\\kit\\in：收件的文件夹', '# waymark input at = 08:30: When it opens', '# waymark input days = 7:How far'].join('\n'));
  assert.deepEqual(inputs.map(({ name, default: usual, help }) => [name, usual, help]), [['shop', 'https://shop.example:8080/de', 'Address of the shop'], ['folder', 'D:\\kit\\in', '收件的文件夹'], ['at', '08:30', 'When it opens'], ['days', '7', 'How far']]);
});

test('what stands in the header is taken at its word, in English or Chinese', () => {
  const header = headerOf(['#!/usr/bin/env python3', '# waymark name: 每天查库存', '# waymark about: 看三家店。', '# waymark input days (number, --days) = 7: How far to look back', '# waymark input shops (list, url, required): one on each line',
    '# waymark input 模式', '# waymark input mode (fast|slow) = slow', '# waymark input key（密码，--key）：the key', '# waymark when: every day 08:30', '# waymark limit: 1.5 hours', '# waymark effect: publish', 'print("waymark name: no")'].join('\n'));
  assert.equal(header.name, '每天查库存');
  assert.equal(header.about, '看三家店。');
  assert.equal(header.when, 'every day 08:30');
  assert.equal(header.limitMinutes, 90);
  assert.equal(header.effect, 'publish');
  assert.deepEqual(header.inputs, [
    { name: 'days', flag: '--days', type: 'number', default: '7', help: 'How far to look back' }, { name: 'shops', flag: '', list: true, format: 'url', required: true, help: 'one on each line' },
    { name: 'mode', flag: '', choices: ['fast', 'slow'], default: 'slow' }, { name: 'key', flag: '--key', format: 'secret', help: 'the key' }
  ]);
  const { inputs, args } = formOf(header.inputs);
  assert.deepEqual(inputs.properties.days, { title: 'How far to look back', type: 'number', default: 7 });
  assert.deepEqual(inputs.properties.shops, { title: 'one on each line', type: 'array', items: { type: 'string', format: 'url' } });
  // One without a flag reaches the script by its environment, so it is no word on the line.
  assert.deepEqual(args, [{ input: 'days', flag: '--days' }, { input: 'key', flag: '--key' }]);
});

test('the literals of a call are read, and what has to be worked out is left open', () => {
  assert.deepEqual(callsOf(`x.option('-d, --day <n>', "how 'far'", 7) .option('--name <s>', 'who', process.env.NAME ?? 'me')`, /\.option/), [['-d, --day <n>', "how 'far'", 7], ['--name <s>', 'who', undefined]]);
  assert.deepEqual(callsOf('parseArgs({ options: { day: { type: "string", default: `7` }, dry: { type: \'boolean\', /* yes */ short: \'n\', }, }, args: process.argv.slice(2) })', /\bparseArgs/), [[{ options: { day: { type: 'string', default: '7' }, dry: { type: 'boolean', short: 'n' } }, args: undefined }]]);
  assert.deepEqual(callsOf('f(', /\bf/), [[]]);
});

test('JavaScript names its options in three usual ways', async t => {
  const { file } = folder(t);
  const parse = await describeScript({ path: file('a.mjs', "import { parseArgs } from 'node:util';\nconst { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, tag: { type: 'string', multiple: true }, day: { type: 'string', default: '3' } } });") });
  assert.deepEqual(parse.args, [{ input: 'dry_run', flag: '--dry-run' }, { input: 'tag', flag: '--tag', each: true }, { input: 'day', flag: '--day' }]);
  assert.deepEqual(parse.inputs.properties, { dry_run: { title: 'dry run', type: 'boolean' }, tag: { type: 'array', items: { type: 'string' } }, day: { type: 'string', default: '3' } });
  const commander = await describeScript({ path: file('b.js', "program.requiredOption('-s, --site <url>', 'the shop').option('-v, --verbose', 'say more');") });
  assert.deepEqual(commander.inputs.required, ['site']);
  assert.equal(commander.inputs.properties.verbose.type, 'boolean');
  const plain = await describeScript({ path: file('c.cjs', 'const [a, b] = [process.argv[2], process.argv[3]]; setInterval(work, 1000);') });
  assert.deepEqual(plain.args, [{ input: 'arg1' }, { input: 'arg2' }]);
  assert.deepEqual(plain.notes.map(({ code }) => code), ['REPEATS']);
});

test('Python: argparse becomes the form, the words of a command line its first answers, and what is missing is said', { skip: !python && 'no Python here' }, async t => {
  const { dir, file } = folder(t);
  file('shop/helper.py', '');
  const script = file('shop/stock.py', [
    '"""Stock of the shops.', '', 'Tells of what runs out."""', 'import argparse, json, time', 'import helper, no_such_package_a, cv2_none.x', 'try:', '    import no_such_package_b', 'except ImportError:', '    pass',
    'p = argparse.ArgumentParser()', 'p.add_argument("site", help="the shop")', 'p.add_argument("-d", "--days", type=int, default=7, help="how far back")', 'p.add_argument("--dry-run", action="store_true")',
    'p.add_argument("--mode", choices=["fast", "slow"], default="fast")', 'p.add_argument("--tag", action="append")', 'p.add_argument("--ids", nargs="+", type=int)', 'p.add_argument("--api-key", required=True)',
    'a = p.parse_args()', 'while True:', '    time.sleep(60)', 'raise SystemExit("it ran")'
  ].join('\n'));
  const draft = await describeScript({ path: `python "${script}" https://shop.example --days 3 --tag a --tag b --ids 1 2 --unknown` });
  assert.equal(draft.name, 'Stock of the shops');
  assert.equal(draft.description, 'Stock of the shops.\n\nTells of what runs out.');
  assert.deepEqual(draft.source, { path: script });
  assert.deepEqual(draft.args, ['--unknown', { input: 'site' }, { input: 'days', flag: '--days' }, { input: 'dry_run', flag: '--dry-run' }, { input: 'mode', flag: '--mode' }, { input: 'tag', flag: '--tag', each: true }, { input: 'api_key', flag: '--api-key' }, { input: 'ids', flag: '--ids' }]);
  assert.deepEqual(draft.inputs.properties, {
    site: { title: 'the shop', type: 'string', default: 'https://shop.example' }, days: { title: 'how far back', type: 'integer', default: 3 }, dry_run: { title: 'dry run', type: 'boolean' },
    mode: { type: 'string', enum: ['fast', 'slow'], default: 'fast' }, tag: { type: 'array', items: { type: 'string' }, default: ['a', 'b'] }, ids: { type: 'array', items: { type: 'integer' }, default: [1, 2] }, api_key: { title: 'api key', type: 'string', format: 'secret' }
  });
  assert.deepEqual(draft.inputs.required, ['site', 'api_key']);
  const packages = draft.notes.find(({ code }) => code === 'PACKAGES_MISSING');
  assert.equal(packages?.about?.packages, 'cv2_none no_such_package_a', 'the file beside it is there, and what a try is around has a way out');
  assert.ok(draft.notes.some(({ code }) => code === 'REPEATS'));
  // A text alone, and one with a mistake in it.
  const pasted = await describeScript({ content: 'import sys\nname = input("who? ")\nprint(sys.argv[2])\n' });
  assert.deepEqual([pasted.source, pasted.args, pasted.notes.map(({ code }) => code)], [{ file: 'script.py', content: 'import sys\nname = input("who? ")\nprint(sys.argv[2])\n' }, [{ input: 'arg1' }, { input: 'arg2' }], ['ASKS']]);
  assert.equal((await describeScript({ file: 'x.py', content: 'def f(:\n' })).notes[0].code, 'MISTAKE');
  await assert.rejects(describeScript({ path: join(dir, 'shop') }), (error: any) => error.data.reason === 'SCRIPT_FOLDER' && error.data.scripts.length === 2);
  await assert.rejects(describeScript({ path: join(dir, 'gone.py') }), /is not there/);
  await assert.rejects(describeScript({ content: 'every day look at the shop' }), /no script Waymark knows/);
});

test('the line that starts a script today starts the same work from its form', { skip: !python && 'no Python here' }, async t => {
  const { dir, file } = folder(t);
  const runs = async (line: string) => {
    const { args, inputs } = await describeScript({ path: line });
    return wordsOf({ args }, Object.fromEntries(Object.entries(inputs.properties).map(([name, field]) => [name, (field as { default?: unknown }).default])));
  };
  const stock = file('stock.py', ['import argparse', 'p = argparse.ArgumentParser()', 'p.add_argument("site")', 'p.add_argument("-d", "--days", "--tage", type=int, default=7)', 'p.add_argument("-v", "--verbose", action="store_true")', 'p.add_argument("-q", action="store_true")',
    'p.add_argument("--ids", nargs="+", type=int, default=[1, 2])', 'p.add_argument("--tag", action="append", default=["all"])', 'p.add_argument("--shuffle", type=bool, default=True)', 'p.parse_args()'].join('\n')), shop = 'https://shop.example';
  // A short name is the same option: it was taken for a word of its own, and what followed for the first word without a flag.
  for (const line of [`-d 3 ${shop}`, `${shop} -d3`, `--tage 3 ${shop}`, `--days=3 ${shop}`]) assert.deepEqual(await runs(`python "${stock}" ${line}`), [shop, '--days', '3', '--ids', '1', '2'], line);
  assert.deepEqual(await runs(`python "${stock}" -vq ${shop} --ids 5`), [shop, '--days', '7', '--verbose', '-q', '--ids', '5'], 'a list on the line takes the place of the usual one');
  assert.deepEqual(await runs(`python "${stock}" --tag a --tag b ${shop}`), [shop, '--days', '7', '--tag', 'a', '--tag', 'b', '--ids', '1', '2']);
  // An option nobody has read keeps its value, and the other words their places.
  assert.deepEqual(await runs(`python "${stock}" --level 4 ${shop}`), ['--level', '4', shop, '--days', '7', '--ids', '1', '2']);
  assert.deepEqual(await runs(`python "${stock}" --fast ${shop}`), ['--fast', shop, '--days', '7', '--ids', '1', '2']);
  const two = file('convert.py', 'import sys\nsource = sys.argv[1]\nothers = sys.argv[2:]\n');
  assert.deepEqual(await runs(`python "${two}" in.csv out.csv -5`), ['in.csv', 'out.csv', '-5'], 'in and out are not exchanged');
  const several = file('several.py', 'import argparse\np = argparse.ArgumentParser()\np.add_argument("files", nargs="+")\np.add_argument("folder")\np.parse_args()\n');
  assert.deepEqual((await describeScript({ path: `python "${several}" a b c out` })).inputs.properties.folder, { type: 'string', default: 'out' });
  assert.deepEqual(await runs(`python "${several}" a b c out`), ['a', 'b', 'c', 'out']);
  const click = file('click.py', 'import click\n@click.command()\n@click.option("--size", "-s", default=3, type=int)\n@click.option("--sure", type=bool, default=True)\ndef main(size, sure): pass\n');
  assert.deepEqual(await runs(`python "${click}" -s 9`), ['--size', '9', '--sure', 'true']);
  const node = file('a.mjs', "parseArgs({ options: { day: { type: 'string', short: 'd' }, loud: { type: 'boolean', short: 'l' } } })"), commander = file('b.js', "program.option('-s, --site <url>', 'the shop')"), yargs = file('c.js', "yargs.option('size', { alias: 's', type: 'number' })");
  assert.deepEqual([await runs(`node "${node}" -d 5 -l`), await runs(`node "${commander}" -s x`), await runs(`node "${yargs}" -s 4`)], [['--day', '5', '--loud'], ['--site', 'x'], ['--size', '4']]);
  // Words without a flag are told apart by their order alone.
  assert.deepEqual(wordsOf({ args: [{ input: 'a' }, { input: 'b' }, { input: 'c' }] }, { b: 'x' }), ['', 'x']);
  if (windows) {
    const ps = file('d.ps1', 'param([string]$ShopName, [switch]$Force, [int]$Days = 2)');
    assert.deepEqual((await describeScript({ path: `powershell -File "${ps}" -shopname x -F -days:5` })).inputs.properties, { ShopName: { type: 'string', default: 'x' }, Force: { type: 'boolean', default: true }, Days: { type: 'integer', default: 5 } });
  }
});

test('#444 a module of the project is no missing package, and one that nobody can place is not called one', { skip: !python && 'no Python here' }, async t => {
  const { dir, file } = folder(t), notes = async (path: string) => (await describeScript({ path })).notes.map(({ code, text, about }) => ({ code, text, about }));
  file('kit/proxy/start_services.py', '');
  file('kit/shared/__init__.py', '');
  const script = file('kit/collect/run.py', "import os, sys\nsys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'proxy')); import start_services\nimport shared\nprint('went')\n");
  assert.deepEqual(await notes(script), []);
  // It adds a folder of its own, so what is not found may be there; nobody is told to install what a stranger has published under that name.
  const [unsure, ...none] = await notes(file('kit/collect/other.py', "import sys\nsys.path.append('D:/tools')\nimport no_such_module_here\n"));
  assert.deepEqual([unsure.code, unsure.about, none], ['MODULES_ELSEWHERE', { modules: 'no_such_module_here' }, []]);
  assert.doesNotMatch(unsure.text, /install/);
  // One that is really missing still is, also beside a folder of the home or a drive that only has its name.
  const [missing] = await notes(file('kit/collect/third.py', 'import no_such_module_here\n'));
  assert.deepEqual([missing.code, missing.about?.packages], ['PACKAGES_MISSING', 'no_such_module_here']);
  // Pasted, it lies nowhere, and what stands in the folder Waymark was started in says nothing about it.
  assert.equal((await describeScript({ file: 'x.py', content: 'import ecosystem\nimport tests\n' })).notes[0]?.about?.packages, 'ecosystem tests');
  // In a folder with ten thousand others nobody waits for the last of them.
  const crowd = Array.from({ length: 400 }, (_, n) => join(dir, 'crowd', `n${n}`)), lone = file('crowd/run.py', 'import far_away\n');
  for (const one of crowd) mkdirSync(one);
  file('crowd/n399/far_away.py', '');
  assert.deepEqual([[...await ownModules(lone, ['far_away'], 0)], [...await ownModules(lone, ['far_away'])]], [[], ['far_away']]);
  // The same when it has run: without its folder on the path the script fails, and no package would help.
  const lost = file('kit/collect/lost.py', 'import start_services\n'), run = await runProgram({ step: { kind: 'program', run: lost, with: 'python', args: [] }, file: lost, inputs: {}, secret: [], folder: join(dir, 'run'), files: join(dir, 'run', 'files'), tells: {}, signal: new AbortController().signal, onProgress: () => undefined });
  assert.deepEqual([run.failure?.reason, run.failure?.next], ['PROGRAM_FAILED', undefined]);
  assert.match(run.failure?.message ?? '', /No module named 'start_services'/);
});

test('Python: click and typer', { skip: !python && 'no Python here' }, async t => {
  const { file } = folder(t);
  const click = await describeScript({ path: file('c.py', 'import click\n@click.command()\n@click.argument("folder")\n@click.option("--size", "-s", default=3, type=int, help="how many")\n@click.option("--force/--no-force", default=False)\n@click.option("--kind", type=click.Choice(["a", "b"]), required=True)\ndef main(folder, size, force, kind): pass\n') });
  assert.deepEqual(click.args, [{ input: 'folder' }, { input: 'size', flag: '--size' }, { input: 'force', flag: '--force' }, { input: 'kind', flag: '--kind' }]);
  assert.deepEqual(click.inputs.required, ['folder', 'kind']);
  assert.deepEqual(click.inputs.properties.kind, { type: 'string', enum: ['a', 'b'] });
  const typer = await describeScript({ path: file('t.py', 'import typer\ndef main(name: str, count: int = 2, loud: bool = False, to: str = typer.Option("x", help="where")): pass\nif __name__ == "__main__":\n    typer.run(main)\n') });
  assert.deepEqual(typer.args, [{ input: 'name' }, { input: 'count', flag: '--count' }, { input: 'loud', flag: '--loud' }, { input: 'to', flag: '--to' }]);
  assert.deepEqual(typer.inputs.properties.to, { title: 'where', type: 'string', default: 'x' });
});

test('PowerShell reads its own parameters, and a batch file has as many fields as numbers', { skip: !windows && 'Windows only' }, async t => {
  const { file } = folder(t);
  const draft = await describeScript({ path: file('份 a.ps1', '<#\n.SYNOPSIS\nCopies the orders.\n.PARAMETER Day\nWhich day\n#>\nparam([Parameter(Mandatory)][string]$Shop, [int]$Day = 3, [switch]$Fast, [ValidateSet("a","b")][string]$Kind = "a", [string[]]$Tags)\n$x = Read-Host "ok?"\nthrow "it ran"\n') });
  assert.equal(draft.name, 'Copies the orders');
  assert.deepEqual(draft.args, [{ input: 'Shop', flag: '-Shop' }, { input: 'Day', flag: '-Day' }, { input: 'Fast', flag: '-Fast' }, { input: 'Kind', flag: '-Kind' }, { input: 'Tags', flag: '-Tags' }]);
  assert.deepEqual(draft.inputs.properties, { Shop: { type: 'string' }, Day: { title: 'Which day', type: 'integer', default: 3 }, Fast: { type: 'boolean' }, Kind: { type: 'string', enum: ['a', 'b'], default: 'a' }, Tags: { type: 'array', items: { type: 'string' } } });
  assert.deepEqual(draft.inputs.required, ['Shop']);
  assert.deepEqual(draft.notes.map(({ code }) => code), ['ASKS']);
  const batch = await describeScript({ path: file('b.bat', '@echo off\r\nrem %5\r\ncopy "%~1" %2\r\npause\r\n') });
  assert.deepEqual([batch.args, batch.notes.map(({ code }) => code)], [[{ input: 'arg1' }, { input: 'arg2' }], ['ASKS']]);
});

test('what a text is written in is guessed from what stands in it', () => {
  assert.equal(guessRunner('import requests\nprint(1)')?.runner, 'python');
  assert.equal(guessRunner("import x from 'y';\nconsole.log(x)")?.file, 'script.mjs');
  assert.equal(guessRunner('param($A)\nGet-Item $A')?.runner, 'powershell');
  assert.equal(guessRunner('@echo off\ncopy a b')?.file, 'script.bat');
  assert.equal(guessRunner('#!/bin/bash\ncurl x')?.file, 'script.sh');
  assert.equal(guessRunner('look at the shop'), undefined);
  assert.deepEqual(prefilled(formOf([{ name: 'a' }]), ['x', 'y']).args, [{ input: 'a' }, { input: 'arg2' }]);
  assert.deepEqual(prefilled(formOf([]), ['x', '--y', 'z']).args, ['x', '--y', 'z']);
});

test('a script with commands of its own is filled in for the one that is named, and for none without a word', { skip: !python && 'no Python here' }, async t => {
  const { file } = folder(t);
  const kit = file('kit/run.py', ['"""The kit of the shop."""', 'import argparse', 'def common(who):', '    who.add_argument("--day", type=int, default=1)', 'def main():', '    parser = argparse.ArgumentParser()', '    parser.add_argument("--verbose", action="store_true")',
    '    sub = parser.add_subparsers(dest="command", required=True)', '    p = sub.add_parser("trends", help="Looks at what sells.")', '    common(p)', '    p.add_argument("region")', '    p = sub.add_parser("prices")', '    p.add_argument("shop")', '    p.add_argument("--day", type=int, default=9)',
    '    db = sub.add_parser("db").add_subparsers()', '    db.add_parser("move").add_argument("--to", required=True)', '    print(vars(parser.parse_args()))', 'main()'].join('\n'));
  const read = async (line: string) => { const { name, description, args, inputs, notes } = await describeScript({ path: line }); return { name, description, args, inputs, notes: notes.map(({ code }) => code) }; };
  const trends = await read(`python "${kit}" --verbose trends --day 3 east`);
  assert.deepEqual(trends, { name: 'run trends', description: 'Looks at what sells.', args: ['--verbose', 'trends', { input: 'day', flag: '--day' }, { input: 'region' }], notes: [],
    inputs: { type: 'object', properties: { day: { type: 'integer', default: 3 }, region: { type: 'string', default: 'east' } }, required: ['region'], order: ['day', 'region'] } });
  assert.deepEqual((await read(`python "${kit}" db move --to 5`)).args, ['db', 'move', { input: 'to', flag: '--to' }]);
  // Without the name of one nobody can tell which options count, so there is no form that would mix them.
  const open = await read(kit);
  assert.deepEqual([open.name, open.args, open.inputs.properties, open.notes], ['The kit of the shop', [], {}, ['COMMANDS']]);
  // Groups of click and an app of typer are the same thing.
  const click = file('c.py', 'import click\n@click.group()\n@click.option("--url", required=True)\ndef cli(url): pass\n@cli.command()\n@click.option("--size", type=int, default=3)\ndef pull_all(size):\n    """Gets them."""\n@cli.command("push")\n@click.argument("what")\ndef other(what): pass\n');
  const pull = await read(`python "${click}" --url x pull-all`);
  assert.deepEqual([pull.args, pull.description, pull.inputs.required], [['--url', 'x', 'pull-all', { input: 'size', flag: '--size' }], 'Gets them.', []]);
  const typer = file('t.py', 'import typer\nfrom typing import Annotated\napp = typer.Typer()\n@app.command()\ndef list_users(role: str, count: int = 2): pass\n@app.command()\ndef drop(name: Annotated[str, typer.Option(help="who")]): pass\napp()\n');
  assert.deepEqual((await read(`python "${typer}" list-users boss`)).args, ['list-users', { input: 'role' }, { input: 'count', flag: '--count' }]);
  assert.deepEqual((await read(`python "${typer}" drop --name x`)).args, ['drop', { input: 'name', flag: '--name' }]);
  // An app with one command has no word for it.
  assert.deepEqual((await read(file('one.py', 'import typer\napp = typer.Typer()\n@app.command()\ndef main(name: str, count: int = 2): pass\napp()\n'))).args, [{ input: 'name' }, { input: 'count', flag: '--count' }]);
});

test('JavaScript: the options of a command belong to that command', async t => {
  const { file } = folder(t), kit = file('kit.js', "program.option('-v, --verbose', 'say more');\nprogram.command('trends').option('--day <n>', 'how far', 3).action(run);\nprogram.command('push <what>').requiredOption('--key <k>', 'the key').option('--day <n>', '', 9);");
  assert.deepEqual((await describeScript({ path: `node "${kit}" trends --day 5` })).args, ['trends', { input: 'day', flag: '--day' }]);
  const open = await describeScript({ path: kit });
  assert.deepEqual([open.args, open.inputs.required, open.notes.map(({ code }) => code)], [[], [], ['COMMANDS']]);
});
