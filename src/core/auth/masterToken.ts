import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomicWrite.js';
import { MASTER_ID, mintToken, TOKEN_PATTERN } from './tokenStore.js';

/**
 * The master token of the Waymark on one port (#112), in a file only this user can read. The CLI, the stdio bridge and
 * the SDK know a Waymark by its address, so the file is named after the port and lies in the folder they already use
 * (WAYMARK_HOME, else ~/.waymark; cli/src/waymark_browser/access.py reads it). It is written the first time tokens are
 * required and stays across restarts.
 */
export function masterTokenPath(port: number, env: NodeJS.ProcessEnv = process.env): string {
  return join(env.WAYMARK_HOME || join(homedir(), '.waymark'), 'access', `${port}.token`);
}

const isPrivate = (path: string) => process.platform === 'win32' || (statSync(path).mode & 0o077) === 0;

function read(path: string): string | undefined {
  try {
    const token = readFileSync(path, 'utf8').trim();
    // A token others could read is no secret any more.
    return TOKEN_PATTERN.exec(token)?.[1] === MASTER_ID && isPrivate(path) ? token : undefined;
  } catch { return undefined; }
}

export function ensureMasterToken(port: number, env?: NodeJS.ProcessEnv): string {
  const path = masterTokenPath(port, env);
  const known = read(path);
  if (known) return known;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = mintToken(MASTER_ID);
  atomicWriteFileSync(path, `${token}\n`, { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(path, 0o600);
  return token;
}

/** What Waymark's own window sends to its own pages. The file exists only where tokens are, or once were, required. */
export function ownAuthorization(port: number, required = false, env?: NodeJS.ProcessEnv): string | undefined {
  const token = required ? ensureMasterToken(port, env) : read(masterTokenPath(port, env));
  return token && `Bearer ${token}`;
}
