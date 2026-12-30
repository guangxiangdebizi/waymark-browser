import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { StandingThread } from '../core/thread.js';
import type { readPageIcon } from './cookies/browserDatabases.js';

/** What the tab strip of the desktop window loads its icons by. They are in this process already (app/siteIcons.ts). */
export const ICON_SCHEME = 'waymark-icon';

/** A site's icon as data. `address`: a new one for every other picture, so the strip notices. */
export interface ShownIcon { address: string; type: string; bytes: Buffer }

/** Undefined where the site answered with something else than a picture. */
export function shownIcon(type: string, bytes: Uint8Array): ShownIcon | undefined {
  // Many servers name an icon wrongly or not at all; the strip draws what it is, and nothing when it is none.
  if (!bytes.byteLength || /^(?:text\/html|application\/(?:json|xhtml))/i.test(type)) return undefined;
  return { address: `${ICON_SCHEME}://site/${createHash('sha256').update(bytes).digest('hex').slice(0, 24)}`, type: type || 'image/x-icon', bytes: Buffer.from(bytes) };
}

const READING = new StandingThread(), DATABASES = new URL('./cookies/browserDatabases.js', import.meta.url).href;
/** The drive may stand still. The strip then goes on with its usual sign. */
const PATIENCE_MS = 5000;

/**
 * The icon that Chrome or Edge has for a page (#508). The browser asked the site for it in its own way and keeps it with its
 * profile, so nothing is asked again; there it also is after a restart. It is written some ten seconds after a first visit.
 */
export async function browsersIcon(userDir: string, page: string): Promise<ShownIcon | undefined> {
  if (!/^https?:/i.test(page)) return undefined;
  const bytes = await READING.until<typeof readPageIcon>(AbortSignal.timeout(PATIENCE_MS), DATABASES, 'readPageIcon', join(userDir, 'Default', 'Favicons'), page).catch(() => undefined);
  return bytes && shownIcon('image/png', bytes);
}
