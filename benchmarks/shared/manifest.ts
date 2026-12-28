import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';

export const REPO = resolve(import.meta.dirname, '../..');
const run = (file: string, args: string[]) => { try { return execFileSync(file, args, { cwd: REPO, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return undefined; } };

/** Windows: the active power scheme by name, and whether the computer runs on mains. */
function power(): string | undefined {
  if (process.platform === 'win32') return /\(([^)]+)\)\s*$/.exec(run('powercfg', ['/getactivescheme']) ?? '')?.[1];
  try { return readFileSync('/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor', 'utf8').trim(); } catch { return undefined; }
}

/** What a number was measured with. No name of the computer or its user. */
export function manifestOf(more: Record<string, unknown> = {}): Record<string, unknown> {
  const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string };
  return {
    version, commit: run('git', ['rev-parse', '--short', 'HEAD']) ?? 'unknown', dirty: Boolean(run('git', ['status', '--porcelain', '--', 'src', 'python', 'config'])),
    os: `${platform()} ${release()}`, cpu: cpus()[0]?.model.trim(), cores: cpus().length, memoryGb: Math.round(totalmem() / 1024 ** 3), ...(power() ? { power: power() } : {}), node: process.version, ...more
  };
}
export const madeWith = (m: Record<string, unknown>): string => `Waymark ${m.version} (${m.commit}${m.dirty ? ', with uncommitted changes' : ''}), ${m.os}, ${m.cpu}, ${m.cores} threads, ${m.memoryGb} GB${m.power ? `, power mode ${m.power}` : ''}`;
export const argument = (argv: readonly string[], name: string): string | undefined => { const at = argv.indexOf(`--${name}`); return at < 0 ? undefined : argv[at + 1]; };
