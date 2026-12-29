#!/usr/bin/env node
// `node npm/bin/waymark-browser.mjs`: installs the waymark-browser Python CLI of the same version (with ddddocr) into a private
// venv under WAYMARK_HOME, sets up the desktop app on first run or after an upgrade, then starts it. With arguments it
// runs that CLI command instead (`... doctor`, `... mcp`, `... stop`). The npm package is not published yet.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const PYPI_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple';
const IS_WINDOWS = process.platform === 'win32';

export const packageVersion = () => JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version;
export const waymarkHome = (env = process.env) => env.WAYMARK_HOME || join(homedir(), '.waymark');
export const venvPython = (venv, windows = IS_WINDOWS) => windows ? join(venv, 'Scripts', 'python.exe') : join(venv, 'bin', 'python');

/** Pythons to try, in order: WAYMARK_PYTHON, the Windows launcher, then python3/python on PATH. */
export function pythonCandidates(env = process.env, windows = IS_WINDOWS) {
  const list = [];
  if (env.WAYMARK_PYTHON) list.push([env.WAYMARK_PYTHON]);
  if (windows) {
    list.push(['py', '-3']);
    const local = env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs', 'Python');
    for (const version of ['Python313', 'Python312', 'Python311', 'Python310']) if (local) list.push([join(local, version, 'python.exe')]);
  }
  list.push(['python3'], ['python']);
  return list;
}

/** "3.12.4" -> true for 3.9 and newer (what the CLI and ddddocr need). */
export function supportedPython(version) {
  const [major, minor] = String(version).trim().split('.').map(Number);
  return major === 3 && minor >= 9;
}

const quiet = (command, args) => spawnSync(command, args, { encoding: 'utf8', windowsHide: true });
/** Our own words and those of installers go to stderr: the output belongs to the command that was asked for, and `... mcp` speaks JSON-RPC there. */
const loud = (command, args, output = 2) => {
  console.error('$ ' + [command, ...args].join(' '));
  return spawnSync(command, args, { stdio: ['inherit', output, 'inherit'], windowsHide: true }).status ?? 1;
};

function findPython() {
  for (const [command, ...prefix] of pythonCandidates()) {
    const probe = quiet(command, [...prefix, '-c', 'import sys; print("%d.%d.%d" % sys.version_info[:3])']);
    if (probe.status === 0 && supportedPython(probe.stdout)) return [command, ...prefix];
  }
  return null;
}

function installPython() {
  if (!IS_WINDOWS) return null;
  console.error('Python 3.9+ not found; installing Python 3.12 for this user with winget ...');
  loud('winget', ['install', '-e', '--id', 'Python.Python.3.12', '--scope', 'user', '--silent', '--accept-source-agreements', '--accept-package-agreements']);
  return findPython();
}

function installedVersion(python) {
  const probe = quiet(python, ['-c', 'import importlib.metadata as m; print(m.version("waymark-browser"))']);
  return probe.status === 0 ? probe.stdout.trim() : null;
}

function pipInstall(python, spec) {
  const base = ['-m', 'pip', 'install', '--disable-pip-version-check', '--upgrade', spec];
  return loud(python, base) === 0 || loud(python, [...base, '-i', PYPI_MIRROR]) === 0;
}

/** 0 app installed and stopped, 1 not installed, 2 running (its files are in use; setup waits for a stop). */
function appState(python) {
  return quiet(python, ['-c', 'import sys; from waymark_browser.app import Client, find_app_dir; sys.exit(2 if Client(None, timeout=3).health() else 0 if find_app_dir(None) else 1)']).status;
}

export function main(argv = process.argv.slice(2)) {
  const version = packageVersion();
  const venv = join(waymarkHome(), 'venv');
  const python = venvPython(venv);
  if (!existsSync(python)) {
    const system = findPython() ?? installPython();
    if (!system) {
      console.error('Waymark needs Python 3.9+ and Node.js 22.13+. Install Python from https://www.python.org/downloads/ (macOS: brew install python; Debian/Ubuntu: sudo apt install python3 python3-venv), then run this again.');
      return 1;
    }
    const [command, ...prefix] = system;
    if (loud(command, [...prefix, '-m', 'venv', venv]) !== 0) return 1;
  }
  let upgraded = false;
  if (installedVersion(python) !== version) {
    if (!pipInstall(python, `waymark-browser==${version}`)) return 1;
    upgraded = true;
  }
  const cli = args => loud(python, ['-m', 'waymark_browser', ...args], 'inherit');
  if (argv.length) return cli(argv);
  const state = appState(python);
  if (state === 2 && upgraded) console.log(`Waymark is running an older version. Run waymark stop, then waymark start to use ${version}.`);
  if (state === 1 || (state === 0 && upgraded)) {
    const code = cli(['setup']);
    if (code !== 0) return code;
  }
  return cli(['start']);
}

// npm links bin files (a symlink on macOS/Linux), so compare real paths.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) process.exitCode = main();
