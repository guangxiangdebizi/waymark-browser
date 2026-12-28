import { existsSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { getHeapStatistics } from 'node:v8';
import { WaymarkError } from '../../errors.js';
import { systemMemoryReader } from './processMemory.js';

/** What this computer has left right now. It, and no fixed number, decides how much a caller may ask for (#220). */
export interface Room { memoryMb: number }
const MB = 1024 ** 2;

/** Free memory of the computer (or its container), and no more than this process may still take for its own objects. */
export async function measuredRoom(): Promise<Room> {
  const { availableMb } = await systemMemoryReader().host(), heap = getHeapStatistics();
  return { memoryMb: Math.floor(Math.min(availableMb, (heap.heap_size_limit - heap.used_heap_size) / MB)) };
}

/** Free bytes on the disk a folder is on, or will be on once it is made. */
export async function freeOnDisk(folder: string): Promise<number> {
  let at = folder;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  const { bavail, bsize } = await statfs(at);
  return bavail * bsize;
}

/** Refuses a file the disk has no room for, before anything is written, with the numbers. */
export async function assertDiskRoom(folder: string, bytes: number, free: (folder: string) => Promise<number> = freeOnDisk): Promise<void> {
  const left = await free(folder);
  if (bytes < left) return;
  throw new WaymarkError('RESULT_TOO_LARGE', `The file needs ${Math.ceil(bytes / MB)} MB and the disk with the downloads folder has ${Math.floor(left / MB)} MB free. Nothing was written. Make room there, or set downloads.directory to another disk, or ask for a part.`,
    { needBytes: bytes, freeBytes: left, folder });
}
