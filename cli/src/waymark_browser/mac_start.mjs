// The first thing that runs in Waymark.app on macOS. mac_app.py puts it into the bundle as Resources/app, which Electron
// starts whatever it was called with. Called with a script, as `waymark start` and Waymark's helpers do it, it goes on as
// Electron would without this file. Opened from the Dock or from Applications there is no script: then the command line,
// which knows the folders and the port, says how to start, and this process becomes Waymark. If it started another one
// instead, the Dock would show two icons.
import { app, dialog } from 'electron/main';
import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// macOS files the key of Electron's safeStorage under this name, and up to 0.43 the program was called Electron. With another
// name, what was sealed then could not be opened any more.
app.setName('Electron');

function askHowToStart() {
  const { command: [file, ...words], env, port } = JSON.parse(readFileSync(join(import.meta.dirname, 'start.json'), 'utf8'));
  const asked = spawnSync(file, [...words, 'start', '--as-process', String(process.pid), '--program', process.execPath, ...(port ? ['--port', String(port)] : [])],
    { cwd: '/', env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 24 });
  try { return JSON.parse(asked.stdout.trim().split('\n').at(-1)); } catch { /* then it said why not */ }
  dialog.showErrorBox('Waymark', (asked.error?.message ?? asked.stderr ?? '').trim().slice(-1500) || `waymark start: ${asked.status}`);
  return {};
}

function become({ args, env, cwd, log }) {
  // Nobody reads what a program from the Dock prints. The first free number is the one just closed.
  for (const stream of [1, 2]) { closeSync(stream); openSync(log, 'a'); }
  process.chdir(cwd);
  Object.assign(process.env, env);
  for (const [, name, value] of args.map(word => /^--([^=]+)=?(.*)$/.exec(word)).filter(Boolean)) app.commandLine.appendSwitch(name, value);
  process.argv.splice(1, Infinity, ...args);
}

const scripted = process.argv.slice(1).some(word => !word.startsWith('-')), plan = scripted ? undefined : askHowToStart();
if (plan?.args) become(plan);
if (scripted || plan.args) await import(pathToFileURL(join(process.resourcesPath, 'default_app.asar', 'main.js')).href);
else app.exit(0);
