/**
 * Runs end-to-end files one after the other, each to its end, and says at the end how every one did:
 *   node scripts/run-e2e.mjs console_tour profiles:electron isolated/netlog_electron
 * `name:argument` hands an argument to the file. `isolated/` starts a desktop app of its own for it (test-electron-isolated.mjs).
 * One at a time, because each brings a browser, and a computer short of memory fails them for no reason of theirs.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';

const asked = process.argv.slice(2).map(word => {
  const [, isolated, name, argument] = /^(isolated\/)?([a-z0-9_]+)(?::(.+))?$/i.exec(word) ?? [];
  const file = `tests/${name}_e2e.ts`;
  if (!name || !existsSync(file)) throw new Error(`There is no end-to-end file for ${word}`);
  return { word, command: [...(isolated ? ['scripts/test-electron-isolated.mjs'] : ['--import', 'tsx']), file, ...(argument ? [argument] : [])] };
});
if (!asked.length) throw new Error('Name at least one file, e.g. console_tour');

const done = [];
for (const { word, command } of asked) {
  console.log(`\n=== ${word}`);
  const started = Date.now();
  const code = await new Promise(resolve => {
    const child = spawn(process.execPath, command, { stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('error', error => { console.error(error.message); resolve(1); });
    child.once('exit', (exit, signal) => resolve(exit ?? signal ?? 1));
  });
  done.push(`${code === 0 ? 'passed' : `FAILED (${code})`}  ${word}  ${Math.round((Date.now() - started) / 1000)} s`);
  if (code !== 0) process.exitCode = 1;
}
console.log(`\n${done.join('\n')}`);
