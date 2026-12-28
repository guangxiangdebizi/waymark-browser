import { mkdirSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../core/atomicWrite.js';

/** The port the desktop has had since its first release; the address AI tools are given. */
const FIRST_PORT = 9510;

const free = (port: number) => new Promise<boolean>(done => {
  const probe = createServer().once('error', () => done(false)).once('listening', () => probe.close(() => done(true)));
  probe.listen(port, '127.0.0.1');
});

/**
 * The folder of an installed Waymark at its first start (#247): config.json with every path inside this folder, so the
 * program can be replaced or removed without it, and the first port nobody uses. Later starts and versions only read it.
 * The language is left out, which means the one of the system.
 */
export async function makeDataFolder(folder: string): Promise<void> {
  const data = join(folder, 'data');
  mkdirSync(data, { recursive: true });
  let port = FIRST_PORT;
  while (port < 65535 && !await free(port)) port++;
  atomicWriteFileSync(join(folder, 'config.json'), `${JSON.stringify({
    settingsFile: join(data, 'settings.json'), server: { host: '127.0.0.1', port },
    browser: { headless: false, userDataDir: join(data, 'profile') }, audit: { directory: join(data, 'audit') }, taskDirectory: join(data, 'tasks')
  }, null, 2)}\n`);
}
