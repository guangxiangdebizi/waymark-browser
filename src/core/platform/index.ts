import { darwinPlatform } from './darwin.js';
import type { HostPlatform } from './HostPlatform.js';
import { linuxPlatform } from './linux.js';
import { win32Platform } from './win32.js';

export type { FrontAnswer, HostPlatform, ProcessFacts, ProcessAnswer, SleepMark } from './HostPlatform.js';

/** The adapter of an operating system. Other Unix systems are treated as Linux; what they lack reads as "not known". */
export function platformFor(platform: NodeJS.Platform = process.platform): HostPlatform {
  return platform === 'win32' ? win32Platform() : platform === 'darwin' ? darwinPlatform() : linuxPlatform();
}

/** The computer this process runs on. */
export const host: HostPlatform = platformFor();
