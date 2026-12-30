import { execFile } from 'node:child_process';
import type { CommandRunner } from './sitePool.js';

/**
 * How the harness reaches the container engine. Question: which program receives the docker arguments? Invariant: it is
 * started with an argument list (never a shell); anything other than plain `docker` is a substitute engine, which the
 * run record and every summary say (webarena/lock.ts, summarize.ts), so a run on test sites cannot pass for a real one.
 */

export interface EngineSpec {
  /** The program and its first arguments: ["docker"], or a test stand-in. */
  command: string[];
  /** The Docker context every command names; never the CLI's current default. */
  context: string;
}

export const DOCKER_ENGINE: EngineSpec = { command: ['docker'], context: 'desktop-linux' };
export const isSubstitute = (engine: EngineSpec) => engine.command.length !== 1 || engine.command[0] !== 'docker';

export function cliRunner(command: readonly string[], timeoutMs = 1_800_000): CommandRunner {
  const [program, ...first] = command;
  return argv => new Promise(resolve => {
    execFile(program, [...first, ...argv], { windowsHide: true, timeout: timeoutMs, maxBuffer: 256 * 1024 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
      resolve({ code, stdout, stderr: code === -1 ? `${(err as Error).message.split('\n')[0]} ${stderr}` : stderr });
    });
  });
}
