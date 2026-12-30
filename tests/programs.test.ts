import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ProgramStep } from '../src/core/plaza/recipe.js';
import { commandFor, takenForOptions, textOf, variableOf, wordsOf } from '../src/ecosystem/programs/command.js';
import { failureOf } from '../src/ecosystem/programs/failure.js';
import { interpreterFor, onPath, THIS_COMPUTER, type Computer } from '../src/ecosystem/programs/interpreter.js';
import { logEnd } from '../src/ecosystem/programs/log.js';
import { ProgramOutput, type Progress } from '../src/ecosystem/programs/output.js';
import { pythonsOf } from '../src/ecosystem/programs/pythons.js';
import { codePageIn, inRegistry, legacyEncoding } from '../src/ecosystem/programs/registry.js';
import { environmentOf, LOG_FILE, runProgram, type ProgramCall } from '../src/ecosystem/programs/run.js';
import { asFile } from '../src/ecosystem/programs/text.js';

// Programs of recipes: what starts them, what they are told, what they say, and how they end.

const python = onPath(process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'], THIS_COMPUTER);

function heard(work: (output: ProgramOutput) => void, encoding = 'gb18030') {
  const progress: Progress[] = [], lines: string[] = [], output = new ProgramOutput({ progress: at => progress.push(at), line: (text, error) => lines.push(error ? `! ${text}` : text) }, encoding);
  work(output);
  return { ...output.end(), progress, lines };
}

test('a program may say nothing special: its last lines are kept, and the last JSON line with a result is the result', () => {
  const plain = heard(out => { out.push(Buffer.from('reading\r\n\nall ')); out.push(Buffer.from('good\n')); });
  assert.equal(plain.result, undefined);
  assert.deepEqual(plain.last, ['reading', 'all good']);
  const spoken = heard(out => {
    out.push(Buffer.from('{"progress":[1,3],"now":"shoes"}\n{"progress": [3, 3]}\nhello\n{"summary":"first"}\n{"summary":"last","rows":[{"a":1}]}'));
    out.push(Buffer.from('a warning\n'), true);
  });
  assert.deepEqual(spoken.progress, [{ done: 1, total: 3, now: 'shoes' }, { done: 3, total: 3, now: '' }]);
  assert.deepEqual(spoken.result, { summary: 'last', rows: [{ a: 1 }] });
  assert.deepEqual(spoken.lines, ['hello', '! a warning']);
  assert.deepEqual(spoken.errors, ['a warning']);
});

test('a program that prints one JSON text over several lines is understood, and a log that only looks like it is not', () => {
  assert.deepEqual(heard(out => out.push(Buffer.from('\n[\n {"asin": "B0"},\n {"asin": "B1"}\n]\n'))).result, { rows: [{ asin: 'B0' }, { asin: 'B1' }] });
  assert.deepEqual(heard(out => out.push(Buffer.from('{\n "price": 3\n}\n'))).result, { rows: [{ price: 3 }] });
  assert.equal(heard(out => out.push(Buffer.from('[INFO] started\n[INFO] done\n'))).result, undefined);
});

test('colours, a line that is written over, and the code page of an old Windows program do not spoil the text', () => {
  const said = heard(out => { out.push(Buffer.from('\u001b[32mok\u001b[0m\n 10%\r 100%\n')); out.push(Buffer.from([0xbf, 0xe2, 0xb4, 0xe6, 0x0a])); });
  assert.deepEqual(said.lines, ['ok', ' 100%', '库存']);
});

test('#483 an old program is read in the code page of the computer, whatever language its person reads', async () => {
  const printed = (page: string) => Buffer.from(`\r\nHKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage\r\n    ACP    REG_SZ    ${page}\r\n\r\n`);
  assert.deepEqual(['936', '65001', ''].map(page => codePageIn(printed(page))), [936, 65001, undefined]);
  assert.deepEqual([legacyEncoding('en-US', 936), legacyEncoding('zh-CN', 1252), legacyEncoding('de-DE', 932)], ['gb18030', 'windows-1252', 'shift_jis']);
  // UTF-8 for every program is no page that a line could be in which is not UTF-8.
  assert.deepEqual([legacyEncoding('zh-CN', 65001), legacyEncoding('zh-TW', undefined), legacyEncoding('en-US', undefined)], ['gb18030', 'big5', 'windows-1252']);
  for (const page of [874, 932, 936, 949, 950, 1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258]) assert.ok(new TextDecoder(legacyEncoding('en-US', page)));
  if (process.platform === 'win32') assert.ok(codePageIn(await inRegistry('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP')), 'this computer says it');
});

test('#483 a Python that merely lies in C:\\ is not started; one that its installer has noted is, wherever it is', async () => {
  const noted = (key: string) => Buffer.from(key.startsWith('HKCU') ? `
HKEY_CURRENT_USER\\Software\\Python\\ContinuumAnalytics\\Anaconda311\\InstallPath
    (Standard)    REG_SZ    D:\\Tools and more\\Anaconda3
` : key.includes('WOW6432') ? '' : `
HKEY_LOCAL_MACHINE\\Software\\Python\\PythonCore\\3.12
    DisplayName    REG_SZ    Python 3.12 (64-bit)

HKEY_LOCAL_MACHINE\\Software\\Python\\PythonCore\\3.12\\InstallPath
    (Default)    REG_SZ    C:\\Python312\\
    ExecutablePath    REG_SZ    C:\\Python312\\python.exe
    WindowedExecutablePath    REG_SZ    C:\\Python312\\pythonw.exe

HKEY_LOCAL_MACHINE\\Software\\Python\\PythonCore\\3.12\\PythonPath
    (Default)    REG_SZ    C:\\Python312\\Lib\\;C:\\Python312\\DLLs\\
`.replaceAll('\n', '\r\n'));
  const there = new Set(['C:\\Python312\\python.exe', 'D:\\Tools and more\\Anaconda3\\python.exe', 'C:\\Python313\\python.exe', 'C:\\Kit\\python.exe'].map(path => path.replaceAll('/', '\\')));
  const computer: Computer = { ...THIS_COMPUTER, platform: 'win32', env: { PATH: 'C:\\Kit', LOCALAPPDATA: 'C:\\nowhere', ProgramFiles: 'C:\\nowhere' }, home: 'C:\\nowhere', exists: path => there.has(path.replaceAll('/', '\\')), size: () => 1, read: () => { throw new Error('no conda'); } };
  const found = (await pythonsOf(computer, async key => noted(key))).map(path => path.replaceAll('/', '\\')).sort();
  assert.deepEqual(found, ['C:\\Kit\\python.exe', 'C:\\Python312\\python.exe', 'D:\\Tools and more\\Anaconda3\\python.exe']);
});

test('what a progress bar has written over is gone, however often and long it does so', () => {
  const bar = Array.from({ length: 200 }, (_, step) => `\r ${step / 2}% of 7`).join(''), said = heard(out => { out.push(Buffer.from('begun\n')); for (const part of [bar.slice(0, 700), bar.slice(700)]) out.push(Buffer.from(part)); out.push(Buffer.from('\r100% of 7\r')); out.push(Buffer.from('\nall 7 done\r\n')); });
  assert.deepEqual(said.lines, ['begun', '100% of 7', 'all 7 done']);
  assert.deepEqual(heard(out => out.push(Buffer.from('1 of 3\r2 of 3\r3 of 3'))).last, ['3 of 3']);
});

test('a line without an end does not gather in memory, and never ends Waymark', () => {
  const part = Buffer.alloc(8 * 1024 * 1024, 'x'), before = process.memoryUsage().arrayBuffers;
  let most = 0;
  const said = heard(out => { for (let i = 0; i < 40; i++) { out.push(Buffer.from(part)); most = Math.max(most, process.memoryUsage().arrayBuffers); } out.push(Buffer.from('\n{"summary":"done"}\n')); });
  assert.deepEqual(said.result, { summary: 'done' });
  assert.equal(said.lines.join('').length, 40 * part.length, 'nothing of it is lost');
  assert.ok(Math.max(...said.lines.map(line => line.length)) <= 40 * 1024 * 1024 && most - before < 200 * 1024 * 1024, `${Math.round((most - before) / 1e6)} MB`);
});

const windows = (there: string[], more: Partial<Computer> = {}): Computer => ({
  platform: 'win32', env: { PATH: 'C:\\Stub\\WindowsApps;C:\\Py', SystemRoot: 'C:\\Windows' }, exists: path => there.includes(path), size: path => path.includes('WindowsApps') ? 0 : 9, home: 'C:\\Users\\me',
  read: () => '', own: { path: 'C:\\Waymark\\waymark.exe', electron: true }, ...more
});

test('Python is the one of the project, then uv for a script that names its packages, then the one of the computer', { skip: process.platform !== 'win32' }, () => {
  const script = 'C:\\work\\shop\\jobs\\prices.py', usual = ['C:\\Stub\\WindowsApps\\python.exe', 'C:\\Py\\python.exe'];
  assert.deepEqual(interpreterFor('python', script, undefined, windows(usual)), { program: 'C:\\Py\\python.exe', before: ['-u'] });
  assert.deepEqual(interpreterFor('python', script, undefined, windows([...usual, 'C:\\work\\shop\\.venv\\Scripts\\python.exe'])).program, 'C:\\work\\shop\\.venv\\Scripts\\python.exe');
  // Above the repository are the environments of other work.
  assert.equal(interpreterFor('python', script, undefined, windows([...usual, 'C:\\work\\.venv\\Scripts\\python.exe', 'C:\\work\\shop\\.git'])).program, 'C:\\Py\\python.exe');
  const pep723 = windows([...usual, 'C:\\Py\\uv.exe'], { read: () => '# /// script\n# dependencies = ["httpx"]\n# ///\n' });
  assert.deepEqual(interpreterFor('python', script, undefined, pep723), { program: 'C:\\Py\\uv.exe', before: ['run', '--script'] });
  assert.throws(() => interpreterFor('python', script, undefined, windows(['C:\\Stub\\WindowsApps\\python.exe'])), /no Python 3 on this computer.*Install Python/s);
  assert.throws(() => interpreterFor('python', script, 'D:\\gone\\python.exe', windows(usual)), /not there any more/);
  assert.deepEqual(interpreterFor('node', 'C:\\a.mjs', undefined, windows([])), { program: 'C:\\Waymark\\waymark.exe', before: [], env: { ELECTRON_RUN_AS_NODE: '1' } });
});

const step = (more: Partial<ProgramStep> = {}): ProgramStep => ({ kind: 'program', run: '/jobs/prices.py', with: 'python', args: [], ...more });

test('an input becomes the words a script expects; one left empty leaves its flag out too', () => {
  const args: ProgramStep['args'] = ['--fast', { input: 'site' }, { input: 'day', flag: '--day' }, { input: 'dry', flag: '--dry-run' }, { input: 'tags', flag: '--tag', each: true }, { input: 'ids', flag: '--ids' }];
  assert.deepEqual(wordsOf(step({ args }), { site: 'shop', day: 3, dry: true, tags: ['a', 'b'], ids: [1, 2] }), ['--fast', 'shop', '--day', '3', '--dry-run', '--tag', 'a', '--tag', 'b', '--ids', '1', '2']);
  assert.deepEqual(wordsOf(step({ args }), { site: '', dry: false, tags: [] }), ['--fast']);
  // A value that looks like a flag stays a value.
  assert.deepEqual(wordsOf(step({ args: [{ input: 'q', flag: '--query' }] }), { q: '-5 days' }), ['--query=-5 days']);
  // Without a flag to be tied to, or behind a short one, it would not.
  const taken = (arg: ProgramStep['args'][number], value: unknown, runner: ProgramStep['with'] = 'python') => takenForOptions([step({ args: ['--fast', arg], with: runner })], { q: value })?.word;
  assert.deepEqual([taken({ input: 'q' }, '--out=x'), taken({ input: 'q' }, ['shoes', '-rf']), taken({ input: 'q', flag: '-q' }, '-x'), taken({ input: 'q', flag: '--query' }, ['a', '--out']), taken({ input: 'q' }, '--')], ['--out=x', '-rf', '-x', '--out', '--']);
  for (const value of ['shoes', '-5', '-.5 °C', '- shoes', 'a --out=x', '', -3]) assert.equal(taken({ input: 'q' }, value), undefined, String(value));
  assert.deepEqual([taken({ input: 'q', flag: '--query' }, '--out=x'), taken({ input: 'q' }, '--out=x', 'powershell')], [undefined, undefined]);
  assert.equal(variableOf('creatorList'), 'WAYMARK_INPUT_CREATOR_LIST');
  assert.equal(textOf(['a', 'b']), 'a\nb');
  assert.equal(textOf([{ at: 1 }]), '[{"at":1}]');
});

test('a batch file never gets a word the Windows command line would run', () => {
  const computer = windows(['C:\\jobs\\back up.bat'], { env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: '' } }), batch = step({ run: 'C:\\jobs\\back up.bat', with: 'shell', args: [{ input: 'to' }] });
  assert.deepEqual(commandFor(batch, batch.run, { to: 'D:\\my files' }, 'C:\\run', computer).words, ['/d', '/s', '/c', '""C:\\jobs\\back up.bat" "D:\\my files""']);
  for (const to of ['a & del x', '%PATH%', 'a"b', 'a\nb']) assert.throws(() => commandFor(batch, batch.run, { to }, 'C:\\run', computer), /batch file.*Nothing ran/s);
  // It starts in its folder, so the name of that is none of the words.
  const odd = step({ run: 'C:\\R&D 100%\\go.bat', with: 'shell' });
  assert.deepEqual(commandFor(odd, odd.run, {}, 'C:\\run', computer), { program: 'C:\\Windows\\System32\\cmd.exe', words: ['/d', '/s', '/c', '".\\go.bat"'], cwd: 'C:\\R&D 100%', env: {}, verbatim: true });
});

test('a batch file and a PowerShell script that are kept as texts do what they say in every language', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  const { dir, call } = place(t);
  const kept = async (file: string, text: string) => {
    const folder = join(dir, file), path = join(folder, file), files = join(folder, 'files');
    mkdirSync(folder);
    writeFileSync(path, asFile(file, text));
    const { exit, last, failure } = await runProgram(call(path, { step: step({ run: file, with: file.endsWith('.ps1') ? 'powershell' : 'shell' }), folder, files }));
    return { exit, last, failure: failure?.message, made: readdirSync(files) };
  };
  assert.deepEqual(await kept('make.bat', '@echo off\ncall :make 库存\ngoto :eof\n:make\nmkdir "%WAYMARK_FOLDER%\\%1 表"\necho %1 好了\n'), { exit: 0, last: ['库存 好了'], failure: undefined, made: ['库存 表'] });
  assert.deepEqual(await kept('make.ps1', '$name = "库存"\nif ($name.Length -ne 2) { throw "$($name.Length) signs" }\nNew-Item -ItemType Directory (Join-Path $env:WAYMARK_FOLDER $name) | Out-Null\nWrite-Output "$name 好了"'), { exit: 0, last: ['库存 好了'], failure: undefined, made: ['库存'] });
});

test('the program sees the environment of the person, and nothing that would make it take itself for this Waymark', () => {
  const env = environmentOf({ day: 3 }, { WAYMARK_URL: 'http://127.0.0.1:1' }, { PATH: 'x', API_KEY: 'k', WAYMARK_PORT: '9563', WAYMARK_CONFIG: 'c', WAYMARK_HOME: 'h', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1' });
  assert.equal(env.PATH, 'x');
  assert.equal(env.API_KEY, 'k');
  assert.equal(env.WAYMARK_HOME, 'h');
  assert.equal(env.WAYMARK_INPUT_DAY, '3');
  assert.equal(env.PYTHONUTF8, '1');
  for (const name of ['WAYMARK_PORT', 'WAYMARK_CONFIG', 'NODE_OPTIONS', 'ELECTRON_RUN_AS_NODE']) assert.equal(env[name], undefined, name);
});

test('a failure is told in the last words of the program, with what helps', () => {
  const ended = (errors: string[], runner: ProgramStep['with'] = 'python') => failureOf({ runner, program: 'C:\\my python\\python.exe', file: '/jobs/prices.py', exit: 1, errors, last: ['half way'] });
  const missing = ended(['Traceback (most recent call last):', '  File "prices.py", line 1, in <module>', "ModuleNotFoundError: No module named 'cv2.aruco'"]);
  assert.equal(missing.message, "prices.py ended with exit code 1: ModuleNotFoundError: No module named 'cv2.aruco'");
  assert.equal(missing.next, 'The Python that runs this script does not have the package opencv-python. Install it with: "C:\\my python\\python.exe" -m pip install opencv-python');
  assert.deepEqual(missing.about, { package: 'opencv-python', python: 'C:\\my python\\python.exe', exit: 1, said: "ModuleNotFoundError: No module named 'cv2.aruco'" });
  assert.equal(ended(['EOFError: EOF when reading a line']).reason, 'ASKED_FOR_INPUT');
  assert.equal(ended([]).message, 'prices.py ended with exit code 1: half way');
  assert.equal(ended(['Get-Item : Cannot find path C:\\x', 'At C:\\jobs\\a.ps1:3 char:1', '+ Get-Item C:\\x', '    + CategoryInfo : ObjectNotFound'], 'powershell').message, 'prices.py ended with exit code 1: Get-Item : Cannot find path C:\\x');
  assert.equal(ended(['Exception: a.ps1:2', 'Line |', '   2 | throw $reason', '     | ~~~~~~~~~~~~~', '     | the shop', '     | is closed'], 'powershell').about.said, 'the shop is closed');
  assert.equal(ended(['| literal output'], 'powershell').about.said, '| literal output');
  assert.match(failureOf({ runner: 'node', program: 'node', file: '/a.mjs', exit: null, signal: 'SIGKILL', errors: [], last: [] }).message, /was ended from outside \(SIGKILL\) and said nothing/);
});

function place(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wm-program-')), controller = new AbortController(), progress: Progress[] = [];
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 }));
  mkdirSync(join(dir, 'job s'));
  const script = (name: string, text: string) => { const file = join(dir, 'job s', name); writeFileSync(file, text); return file; };
  const call = (file: string, more: Partial<ProgramCall> = {}): ProgramCall => ({ step: step({ run: file, with: file.endsWith('.py') ? 'python' : 'node' }), file, inputs: {}, secret: [], folder: join(dir, 'run'), files: join(dir, 'run', 'files'), tells: { WAYMARK_URL: 'http://127.0.0.1:9' }, signal: controller.signal, onProgress: at => progress.push(at), ...more });
  return { dir, controller, progress, script, call };
}

test('a script is started with its inputs, leaves files and a result, and a password stays out of the log', async t => {
  const { dir, progress, script, call } = place(t);
  const file = script('make it.mjs', `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const given = JSON.parse(readFileSync(process.env.WAYMARK_INPUTS, 'utf8')), before = JSON.parse(readFileSync(process.env.WAYMARK_BEFORE, 'utf8'));
    writeFileSync(join(process.env.WAYMARK_FOLDER, 'report.txt'), '完成');
    console.log(JSON.stringify({ progress: [1, 2], now: '第一家' }));
    console.log('password is ' + process.env.WAYMARK_INPUT_PASSWORD, process.cwd());
    console.error('careful');
    console.log(JSON.stringify({ summary: '看了 2 家 ' + process.env.WAYMARK_INPUT_PASSWORD, rows: [{ given, before, args: process.argv.slice(2), url: process.env.WAYMARK_URL }] }));`);
  const { exit, result, failure, sha256, ms } = await runProgram(call(file, { step: step({ run: file, with: 'node', args: [{ input: 'site', flag: '--site' }] }), inputs: { site: 'a b', password: 'hunter22' }, secret: ['password'], before: { rows: [1] } }));
  assert.equal(exit, 0);
  assert.equal(failure, undefined);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  assert.ok(ms > 0);
  assert.deepEqual(result, { summary: '看了 2 家 [secret]', rows: [{ given: { site: 'a b' }, before: { rows: [1] }, args: ['--site', 'a b'], url: 'http://127.0.0.1:9' }] });
  assert.deepEqual(progress, [{ done: 1, total: 2, now: '第一家' }]);
  assert.equal(readFileSync(join(dir, 'run', 'files', 'report.txt'), 'utf8'), '完成');
  const log = logEnd(join(dir, 'run', LOG_FILE))!;
  assert.match(log.text, /^\d\d:\d\d:\d\d password is \[secret\]/m);
  assert.match(log.text, /^\d\d:\d\d:\d\d ! careful$/m);
  assert.doesNotMatch(log.text, /hunter22|progress/);
  // What it was told is gone with it: the record has the inputs, without the password.
  assert.equal(existsSync(join(dir, 'run', 'inputs.json')), false);
  assert.equal(existsSync(join(dir, 'run', 'before.json')), false);
});

test('a program that writes as fast as it can leaves the others their turn', async t => {
  const { dir, script, call } = place(t), line = 'x'.repeat(19), lines = 1_000_000;
  const file = script('fast.cjs', `const part = ${JSON.stringify(`${line}\n`)}.repeat(1000); let n = 0;
    const more = () => { while (n < ${lines / 1000}) { n++; if (!process.stdout.write(part)) return void process.stdout.once('drain', more); } console.log('{"summary":"done"}'); }; more();`);
  let last = 0, longest = 0, going = true;
  const turn = () => { const now = performance.now(); if (last) longest = Math.max(longest, now - last); last = now; if (going) setImmediate(turn); }, speaking = runProgram(call(file));
  // The turns while it speaks are counted, and not the wait for its start.
  while (!existsSync(join(dir, 'run', LOG_FILE))) await new Promise(resolve => setTimeout(resolve, 1));
  turn();
  const { result } = await speaking;
  going = false;
  assert.deepEqual(result, { summary: 'done' });
  assert.equal(readFileSync(join(dir, 'run', LOG_FILE), 'utf8').split('\n').filter(said => said.endsWith(line)).length, lines);
  assert.ok(longest < 400, `the others waited for ${Math.round(longest)} ms`);
});

test('a script that fails says why, one that is gone never starts, and one that is called off ends with all it started', async t => {
  const { controller, script, call } = place(t);
  const failing = await runProgram(call(script('bad.mjs', 'console.error("the shop is closed"); process.exit(3);')));
  assert.equal(failing.exit, 3);
  assert.equal(failing.failure?.message, 'bad.mjs ended with exit code 3: the shop is closed');
  // What it gives as its result is its last word (#500), also after a line of something else.
  const spoken = await runProgram(call(script('told.mjs', 'console.error("a warning of a library"); console.log(JSON.stringify({ ok: false, error: "The shop is closed today." })); process.exitCode = 1;')));
  assert.equal(spoken.failure?.message, 'told.mjs ended with exit code 1: The shop is closed today.');
  assert.equal(spoken.failure?.about.said, 'The shop is closed today.');
  await assert.rejects(runProgram(call(join('/nowhere', 'gone.py'))), /is not there\. It was moved, renamed or deleted\. Nothing ran/);
  const long = script('long.mjs', `import { spawn } from 'node:child_process';
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    console.log(JSON.stringify({ progress: [0, 1], now: String(child.pid) })); setInterval(() => {}, 1000);`);
  let pid = 0;
  const running = runProgram(call(long, { onProgress: ({ now }) => { pid = Number(now); controller.abort(); } })), begun = Date.now(), { exit } = await running;
  assert.notEqual(exit, 0);
  assert.ok(Date.now() - begun < 20_000);
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let tries = 0; alive() && tries < 40; tries++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(alive(), false, 'what it started ended too');
});

test('Python writes in UTF-8, says what package it lacks, and never waits at a question', { skip: !python && 'no Python here' }, async t => {
  const { script, call } = place(t);
  const good = await runProgram(call(script('good.py', 'import json\nprint("开始")\nprint(json.dumps({"summary": "完成了 3 件", "more": True}, ensure_ascii=False))\n')));
  assert.deepEqual(good.result, { summary: '完成了 3 件', more: true });
  const [lacking, asking] = await Promise.all([runProgram(call(script('lacking.py', 'import no_such_package_here\n'), { folder: join(tmpdir(), 'wm-p1') })), runProgram(call(script('asking.py', 'input("name? ")\n'), { folder: join(tmpdir(), 'wm-p2') }))]);
  assert.equal(lacking.failure?.reason, 'PACKAGE_MISSING');
  assert.match(lacking.failure?.next ?? '', /-m pip install no_such_package_here$/);
  assert.equal(asking.failure?.reason, 'ASKED_FOR_INPUT');
});

test('PowerShell gets lists, yes and no, and words of every kind as they were given, and writes every language', { skip: process.platform !== 'win32' && 'Windows only' }, async t => {
  // Inspect the typed parameters directly. Wrapping an unbound list in @() can turn it into [null] on PowerShell 7.
  const { script, call } = place(t), file = script('take it.ps1', `\uFEFFparam([string]$Shop = "none", [string[]]$Tags, [int[]]$Ids, [bool]$Headless = $true, [switch]$Fast, [string]$Kind = "a")
[Console]::Error.WriteLine("小心")
Write-Output "库存 é"
cmd /c exit 7
Write-Output (ConvertTo-Json -Depth 5 -Compress @{ summary = "$Shop"; rows = @(@{
  tags = $Tags; ids = $Ids; headless = $Headless; fast = [bool]$Fast; kind = $Kind
  tagsBound = $PSBoundParameters.ContainsKey("Tags"); idsBound = $PSBoundParameters.ContainsKey("Ids")
}) })`);
  const args: ProgramStep['args'] = ['-Kind', "b's", { input: 'Shop', flag: '-Shop' }, { input: 'Tags', flag: '-Tags' }, { input: 'Ids', flag: '-Ids' }, { input: 'Headless', flag: '-Headless' }, { input: 'Fast', flag: '-Fast' }];
  const powershell = (path: string, inputs: ProgramCall['inputs']) => runProgram(call(path, { step: step({ run: path, with: 'powershell', args }), inputs }));
  const shop = `-5 "a" 'b' ‘c’ $x; exit 9 \`n 鞋`, { exit, result, last, failure } = await powershell(file, { Shop: shop, Tags: ['a b', 'c,d'], Ids: [1, 22], Headless: false, Fast: true });
  assert.equal(failure?.message, undefined);
  assert.equal(exit, 0, 'a tool it started may end with 7');
  assert.deepEqual(result, { summary: shop, rows: [{ tags: ['a b', 'c,d'], ids: [1, 22], tagsBound: true, idsBound: true, headless: false, fast: true, kind: "b's" }] });
  assert.deepEqual(last, ['库存 é']);
  assert.deepEqual((await powershell(file, { Shop: '', Tags: [], Headless: true, Fast: false })).result, { summary: 'none', rows: [{ tags: null, ids: null, tagsBound: false, idsBound: false, headless: true, fast: false, kind: "b's" }] });
  assert.deepEqual((await powershell(file, { Tags: ['one'], Ids: [7] })).result, { summary: 'none', rows: [{ tags: ['one'], ids: [7], tagsBound: true, idsBound: true, headless: true, fast: false, kind: "b's" }] });
  const ends = script('ends.ps1', 'param([string]$Kind)\nWrite-Output "said"\nexit 3'), breaks = script('breaks.ps1', 'param([string]$Kind)\nthrow "the shop is closed"'), wrong = script('wrong.ps1', 'param([string]$Kind, [int]$Day)\n$Day');
  const only = async (path: string, more: ProgramStep['args'] = []) => (await runProgram(call(path, { step: step({ run: path, with: 'powershell', args: more }), inputs: { day: 'soon' } }))).failure;
  assert.equal((await only(ends))?.message, 'ends.ps1 ended with exit code 3: said');
  assert.equal((await only(breaks))?.message, 'breaks.ps1 ended with exit code 1: the shop is closed');
  // An error that fills more than one line of the window is told as a whole.
  // Windows localizes the conversion error. The argument, rejected value and target type are invariant.
  assert.match((await only(wrong, [{ input: 'day', flag: '-Day' }]))?.message ?? '', /wrong\.ps1.*Day.*soon.*System\.Int32/s);
});
