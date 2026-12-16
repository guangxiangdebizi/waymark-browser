import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RuntimeBuildInfo {
  version: string;
  appDir: string;
  pid: number;
  startedAt: string;
}

const STARTED_AT = new Date().toISOString();

function resolveAppPackage(): { version: string; appDir: string } {
  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    const pkgPath = join(cursor, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
        if (parsed.name === 'waymark-browser' && typeof parsed.version === 'string') {
          return { version: parsed.version, appDir: resolve(cursor) };
        }
      } catch { /* keep walking up */ }
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return { version: '0.0.0', appDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..') };
}

const CACHED = resolveAppPackage();

/** Version, installation directory, PID and startup timestamp of the running daemon process (#44). */
export function runtimeBuildInfo(): RuntimeBuildInfo {
  return { version: CACHED.version, appDir: CACHED.appDir, pid: process.pid, startedAt: STARTED_AT };
}
