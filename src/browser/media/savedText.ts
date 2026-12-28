import { assertDiskRoom } from '../hygiene/room.js';
import { typedPasswords } from '../login/SavedSignIns.js';
import type { RuntimeState } from '../session/RuntimeState.js';

export interface SavedText { id: string; name: string; path?: string; bytes: number; sha256: string; scan: string; note?: string }

/** Strings as UTF-8, a few at a time. */
async function* encoded(parts: AsyncIterable<string>): AsyncGenerator<Buffer> { for await (const part of parts) yield Buffer.from(part, 'utf8'); }

/**
 * A text of a page as a file in the downloads folder, under its rules: a cleaned name, the owner's scanner, and the
 * profile of the tab, by which a limited token finds its own files. No file repeats a typed password, as no reply does.
 */
export async function saveText(s: RuntimeState, pageId: number, text: { name: string; contentType: string; source: string; bytes: number; parts: AsyncIterable<string> | Iterable<string> }): Promise<SavedText> {
  const store = s.downloads;
  await assertDiskRoom(store.directory, text.bytes);
  const { id, name, path, bytes, sha256, scan, note } = await store.save({
    name: text.name, contentType: text.contentType, source: text.source, profile: await s.profileOf(pageId), bytes: encoded(typedPasswords.scrubParts(text.parts, () => '[password hidden]'))
  });
  return { id, name, ...(path ? { path } : {}), bytes, sha256, scan, ...(note ? { note } : {}) };
}
