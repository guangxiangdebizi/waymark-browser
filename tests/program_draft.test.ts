import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { commandIn, wordsIn } from '../src/ecosystem/programs/commandLine.js';
import { describeScript, guessRunner, prefilled } from '../src/ecosystem/programs/describe.js';
import { formOf } from '../src/ecosystem/programs/draft.js';
import { headerOf } from '../src/ecosystem/programs/header.js';
import { onPath, THIS_COMPUTER } from '../src/ecosystem/programs/interpreter.js';
import { callsOf } from '../src/ecosystem/programs/literals.js';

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
  assert.deepEqual(draft.args, ['--unknown', { input: 'site' }, { input: 'days', flag: '--days' }, { input: 'dry_run', flag: '--dry-run' }, { input: 'mode', flag: '--mode' }, { input: 'tag', flag: '--tag', each: true }, { input: 'ids', flag: '--ids' }, { input: 'api_key', flag: '--api-key' }]);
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
  assert.deepEqual(prefilled(formOf([{ name: 'a' }]), ['x', 'y']).args, ['y', { input: 'a' }]);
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
