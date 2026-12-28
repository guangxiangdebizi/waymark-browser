import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { PLAIN_SESSION_COOKIES, SESSION_COOKIES } from '../core/secrets/artifacts.js';
import { readOptional, type SecretStore } from '../core/secrets/SecretStore.js';
import type { SessionCookieFile } from './Cookies.js';

/** A profile's session cookies as last kept, sealed (#113). A plain snapshot is there only while it could not be sealed. */
export function readSnapshot(store: SecretStore, folder: string): SessionCookieFile | undefined {
  const content = store.read(join(folder, SESSION_COOKIES), 'session-cookies') ?? readOptional(join(folder, PLAIN_SESSION_COOKIES));
  const file = content === undefined ? undefined : JSON.parse(content) as SessionCookieFile;
  return Array.isArray(file?.cookies) ? file : undefined;
}

/** Without a cookie there is no file: core/engineState.ts takes a sealed snapshot for a used session. */
export function writeSnapshot(store: SecretStore, folder: string, file: SessionCookieFile): void {
  if (file.cookies.length) store.write(join(folder, SESSION_COOKIES), 'session-cookies', JSON.stringify(file));
  else store.remove(join(folder, SESSION_COOKIES));
  rmSync(join(folder, PLAIN_SESSION_COOKIES), { force: true });
}
