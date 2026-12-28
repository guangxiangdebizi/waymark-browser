import { rmSync } from 'node:fs';

/**
 * Removes a folder a test made. Windows lets go of the files of a browser that was killed only after up to 14 seconds
 * (#214), and on a busy computer the virus scanner holds them for longer than anybody should wait. What a test found out
 * does not depend on that: the folder is named and left.
 */
export function removeDir(directory: string): void {
  try { rmSync(directory, { recursive: true, force: true, maxRetries: 16, retryDelay: 200 }); }
  catch (error) {
    if (process.platform !== 'win32' || !['EBUSY', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    console.warn(`Left behind, still in use: ${directory}`);
  }
}
