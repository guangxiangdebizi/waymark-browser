import { open, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Run once by the installer, before Waymark first starts (#247). Windows Defender looks at a new file when it is first
 * opened, and the program opens about a thousand, each after the one before: the first start then takes many times as
 * long as the second, with nothing on the screen. Opened many at a time, all of them are done in a few seconds, while the
 * installer still shows that it works.
 */
const folder = resolve(import.meta.dirname, '..', '..'), AT_ONCE = 32;
const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile() && !/\.(?:pak|exe|dll|bin|dat)$/i.test(entry.name)).map(entry => join(entry.parentPath, entry.name));
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let file = files.pop(); file; file = files.pop()) {
    const handle = await open(file).catch(() => undefined);
    await handle?.read(Buffer.alloc(1), 0, 1, 0).catch(() => undefined);
    await handle?.close();
  }
}));
