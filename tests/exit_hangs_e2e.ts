import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { close, endAll, askToClose, gone, newData, ready, start } from './fixtures/desktopStart.js';
import { sleep, until } from './fixtures/electronApp.js';

// #396: a desktop whose process hangs after its data was closed stayed, with its files open, until somebody started it again;
// an upgrade and the installer, which wait for its end, gave up and left it closed. Now it is ended and says so.
// #397: closing the runtime asks for the quit a second time. That one ended the process in the middle of the closing.
// Run: npm run build && node scripts/run-e2e.mjs exit_hangs
const guards = () => process.platform !== 'win32' ? execFileSync('ps', ['-A', '-o', 'args='], { encoding: 'utf8' }).split('\n').filter(line => /exitGuardEntry\.js/.test(line)).length
  : Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', "@(Get-CimInstance Win32_Process | Where-Object { $_.Name -ne 'powershell.exe' -and $_.CommandLine -match 'exitGuardEntry\\.js' }).Count"], { encoding: 'utf8' }));
const ledger = (folder: string) => readdirSync(join(folder, 'audit'), { recursive: true }).map(String).filter(name => name.endsWith('.jsonl')).flatMap(name => readFileSync(join(folder, 'audit', name), 'utf8').split('\n'))
  .filter(line => line.includes('"action"')).map(line => JSON.parse(line) as { action: string; timestamp: string }).sort((a, b) => a.timestamp.localeCompare(b.timestamp)).map(({ action }) => action);
const plain = process.env.WAYMARK_ELECTRON_ARGS ?? '';
try {
  const data = await newData();
  process.env.WAYMARK_ELECTRON_ARGS = `${plain} -r ${resolve('tests/fixtures/hangsAtExit.cjs')}`;
  const hung = start(data, { attended: false });
  await ready(data, hung.child);
  process.env.WAYMARK_ELECTRON_ARGS = plain;
  assert.equal(await askToClose(data), 200);
  await until('the exit to hang', () => /HANGS/.test(hung.log()));
  const began = Date.now();
  assert.notEqual(await gone(hung.child, 40_000), 'still running');
  const held = Date.now() - began;
  assert.ok(held > 10_000, `it had time to end by itself: ${held} ms`);
  await until('the line about it', () => /had closed its data and did not end within 15 s, so it was ended/.test(hung.log()));
  const next = start(data, { attended: false });
  await ready(data, next.child);
  console.log(`a hung exit was ended after ${held} ms`);

  const asked = Date.now();
  await close(data, next.child);
  console.log(`a usual close took ${Date.now() - asked} ms`);
  const entries = ledger(data.directory);
  assert.equal(entries.filter(action => action === 'app.closed').length, 2, 'both were closed to the end, also the one that hung after it');
  assert.equal(entries.at(-1), 'app.closed', entries.slice(-4).join());
  await sleep(1500);
  assert.equal(guards(), 0, 'nothing looks on any more');
  assert.doesNotMatch(next.log(), /did not end within/);
} finally { await endAll(); }
console.log('exit_hangs OK');
