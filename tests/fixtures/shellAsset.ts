import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { pageCatalog } from '../../src/i18n.js';

/** What the console's `/assets/` answers, for tests that open its page without a server: files of the shell, and a language's catalog as a script. */
export function shellAsset(path: string): { contentType: string; body: string } {
  const name = path.replace(/^\/assets\//, '');
  const body = name.startsWith('i18n/') ? `globalThis.WaymarkCatalog=${JSON.stringify(pageCatalog(basename(name, '.js')))};` : readFileSync(resolve('src/app/shell', name), 'utf8');
  return { contentType: 'application/javascript', body };
}
