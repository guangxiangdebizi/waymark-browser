import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { SAFE_STORAGE_FLAG, type SafeStorageReply } from './safeStorageProtocol.js';

/**
 * Where the key that seals Waymark's secrets is kept (#113). Every backend works before Electron is ready and in plain
 * Node, because the settings that hold proxy passwords are read first of all. Keys travel over stdin and stdout, never
 * in a command line, which every process of the computer may read.
 */
export type KeyBackendName = 'os-dpapi' | 'os-keychain' | 'os-libsecret' | 'electron-safe-storage' | 'file';

export interface KeyBackend {
  readonly name: KeyBackendName;
  /** The key is not protected by the operating system; only an explicit choice may use it. */
  readonly weak?: boolean;
  /** Why it cannot be used here; undefined when it can. */
  unusable(): string | undefined;
  /** Keeps the key and returns what the key ring has to remember about it (a wrapped key, never the key). */
  store(id: string, key: Buffer): string | undefined;
  /** The key, or undefined when the store answered that it has none. Throws when it cannot tell. */
  load(id: string, wrapped?: string): Buffer | undefined;
  remove(id: string): void;
}

export interface RunResult { status: number | null; stdout: string; stderr: string; error?: Error }
export type Run = (file: string, args: string[], input: string) => RunResult;

const TIMEOUT_MS = 60_000; // a locked keyring asks the person first
const run: Run = (file, args, input) => {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[name];
  const { status, stdout, stderr, error } = spawnSync(file, args, { input, env, encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 });
  return { status, stdout: stdout ?? '', stderr: stderr ?? '', ...(error ? { error } : {}) };
};

/** PowerShell frames what went wrong with where in the script it did; the words of Windows stand in quotes in the first lines. */
const saidByWindows = (stderr: string): string | undefined => /FullyQualifiedErrorId/.test(stderr) ? /[:：]\s*[“"](.+?)\s*[”"]\s*$/.exec(stderr.replace(/\s+/g, ' ').split(/ At line:| \+ | 所在位置/)[0])?.[1] : undefined;

/** What a tool printed about its failure, shortened. Its input never appears in an error. */
function failed(tool: string, result: RunResult): Error {
  const reason = result.error?.message ?? saidByWindows(result.stderr)?.slice(0, 200) ?? (result.stderr.trim().split('\n').at(-1)?.slice(0, 200) || `exit status ${result.status}`);
  return new Error(`${tool}: ${reason}`);
}

function checked(tool: string, result: RunResult): string {
  if (result.error || result.status !== 0) throw failed(tool, result);
  return result.stdout.trim();
}

const POWERSHELL = () => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const dpapi = (operation: 'Protect' | 'Unprotect') => "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; "
  + '$data=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); $scope=[Text.Encoding]::UTF8.GetBytes(\'waymark-secret-store\'); '
  + `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${operation}($data,$scope,'CurrentUser')))`;

/** Windows: the key is wrapped for this Windows user; the wrapped key is in the key ring file. */
export function dpapiBackend(exec: Run = run, platform = process.platform): KeyBackend {
  const call = (operation: 'Protect' | 'Unprotect', data: string) =>
    checked('DPAPI', exec(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-Command', dpapi(operation)], data));
  return {
    name: 'os-dpapi',
    unusable: () => platform === 'win32' ? undefined : 'only on Windows',
    store: (_id, key) => call('Protect', key.toString('base64')),
    load: (_id, wrapped) => wrapped ? Buffer.from(call('Unprotect', wrapped), 'base64') : undefined,
    remove: () => undefined
  };
}

const SERVICE = 'Waymark Secret Store';
const KEYCHAIN_NOT_FOUND = 44; // errSecItemNotFound, as `security` reports it

/** macOS: an item in the login keychain. `security -i` takes the command, and with it the key, from stdin. */
export function keychainBackend(exec: Run = run, platform = process.platform): KeyBackend {
  const tool = '/usr/bin/security';
  return {
    name: 'os-keychain',
    unusable: () => platform === 'darwin' ? undefined : 'only on macOS',
    store(id, key) {
      const result = exec(tool, ['-i'], `add-generic-password -U -a ${id} -s "${SERVICE}" -w ${key.toString('hex')}\n`);
      if (result.error || result.status !== 0 || /SecKeychain|error/i.test(result.stderr)) throw failed('Keychain', { ...result, stderr: result.stderr.replaceAll(key.toString('hex'), '***') });
      return undefined;
    },
    load(id) {
      const result = exec(tool, ['find-generic-password', '-a', id, '-s', SERVICE, '-w'], '');
      return result.status === KEYCHAIN_NOT_FOUND ? undefined : Buffer.from(checked('Keychain', result), 'hex');
    },
    remove(id) {
      const result = exec(tool, ['delete-generic-password', '-a', id, '-s', SERVICE], '');
      if (result.status !== KEYCHAIN_NOT_FOUND) checked('Keychain', result);
    }
  };
}

/** Linux: the Secret Service (GNOME Keyring, KWallet) through secret-tool, which reads the key from stdin. */
export function libsecretBackend(exec: Run = run, platform = process.platform): KeyBackend {
  const attributes = (id: string) => ['application', 'waymark', 'key', id];
  // "Not found" is exit status 1 without a message; with one, the service could not be asked.
  const lookup = (id: string) => exec('secret-tool', ['lookup', ...attributes(id)], '');
  const absent = (result: RunResult) => !result.error && result.status === 1 && !result.stderr.trim();
  return {
    name: 'os-libsecret',
    unusable() {
      if (platform === 'win32' || platform === 'darwin') return 'only on Linux';
      const result = lookup('probe');
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return 'secret-tool (package libsecret-tools) is not installed';
      return absent(result) || result.status === 0 ? undefined : failed('secret-tool', result).message;
    },
    store(id, key) {
      checked('secret-tool', exec('secret-tool', ['store', `--label=Waymark key ${id}`, ...attributes(id)], key.toString('hex')));
      return undefined;
    },
    load(id) {
      const result = lookup(id);
      return absent(result) ? undefined : Buffer.from(checked('secret-tool', result), 'hex');
    },
    remove(id) {
      const result = exec('secret-tool', ['clear', ...attributes(id)], '');
      if (!absent(result)) checked('secret-tool', result);
    }
  };
}

/** Electron's own executable: this process inside the desktop app, the installed package in Node. */
function electronCommand(): { file: string; args: string[] } | undefined {
  const helper = fileURLToPath(new URL('../../app/safeStorageHelper.js', import.meta.url));
  if (process.versions.electron) return { file: process.execPath, args: process.defaultApp ? [helper] : [SAFE_STORAGE_FLAG] };
  try {
    const file = createRequire(import.meta.url)('electron') as unknown;
    return typeof file === 'string' && existsSync(file) && existsSync(helper) ? { file, args: [helper] } : undefined;
  } catch { return undefined; }
}

/**
 * Electron's safeStorage, asked in a process of its own: it works only once an app is ready, and settings are needed
 * before that. The helper keeps its folder, because on Windows safeStorage's own key is in it.
 */
export function safeStorageBackend(root: string, exec: Run = run, command = electronCommand): KeyBackend {
  const ask = (op: 'probe' | 'wrap' | 'unwrap', data = ''): SafeStorageReply => {
    const electron = command();
    if (!electron) return { error: 'Electron is not installed here' };
    const extra = process.env.WAYMARK_ELECTRON_ARGS?.split(/\s+/).filter(Boolean) ?? [];
    const result = exec(electron.file, [...extra, ...electron.args], JSON.stringify({ op, data, folder: join(root, 'electron') }));
    const line = result.stdout.split('\n').findLast(item => item.startsWith(SAFE_STORAGE_FLAG));
    if (!line) return { error: failed('safeStorage', result).message };
    return JSON.parse(line.slice(SAFE_STORAGE_FLAG.length)) as SafeStorageReply;
  };
  const answer = (reply: SafeStorageReply): string => { if (!reply.data) throw new Error(reply.error ?? 'safeStorage gave no answer'); return reply.data; };
  return {
    name: 'electron-safe-storage',
    unusable: () => ask('probe').error,
    store: (_id, key) => answer(ask('wrap', key.toString('base64'))),
    load: (_id, wrapped) => wrapped ? Buffer.from(answer(ask('unwrap', wrapped)), 'base64') : undefined,
    remove: () => undefined
  };
}

/** A key file readable by this user only: for computers without any key store, and only when asked for. */
export function fileBackend(root: string): KeyBackend {
  const path = (id: string) => join(root, `${id}.key`);
  return {
    name: 'file', weak: true,
    unusable: () => undefined,
    store(id, key) { atomicWriteFileSync(path(id), `${key.toString('hex')}\n`, { mode: 0o600 }); return undefined; },
    load(id) {
      if (!existsSync(path(id))) return undefined;
      if (process.platform !== 'win32') chmodSync(path(id), 0o600);
      return Buffer.from(readFileSync(path(id), 'utf8').trim(), 'hex');
    },
    remove(id) { if (existsSync(path(id))) unlinkSync(path(id)); }
  };
}

/** Every backend, in the order they are tried for a new key. `file` is never tried by itself. */
export const keyBackends = (root: string): KeyBackend[] =>
  [dpapiBackend(), keychainBackend(), libsecretBackend(), safeStorageBackend(root), fileBackend(root)];
