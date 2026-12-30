import { resolve } from 'node:path';

export function fromRoot(path: string): string {
  return resolve(process.cwd(), path);
}

/**
 * A place on another computer, such as \\nas\scripts. As soon as anything looks for a file there, Windows signs in with
 * the person's name and a hash of their password, and where nobody answers the look takes 20 seconds. So a path that
 * comes from an agent, which may have it from a page, is judged by its words, before anything looks.
 */
export function onNetwork(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return (platform === 'win32' ? /^[\\/]{2}/ : /^\\{2}/).test(path) && !/^[\\/]{2}[?.][\\/][A-Za-z]:/.test(path);
}
