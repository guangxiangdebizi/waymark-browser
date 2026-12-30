import type { JSHandle, Page } from 'playwright-core';
import { WaymarkError } from '../../errors.js';
import type { SavedText } from '../media/savedText.js';
import { measuredRoom, type Room } from '../hygiene/room.js';
import { framePool } from '../protocol/framePool.js';

/**
 * What `evaluate` does with its result. Up to `IN_ONE_ANSWER` characters asked for, the browser sends it in one message.
 * When more is asked for, or a file, the result stays in the page, is measured there and comes in parts: one DevTools
 * message holds at most 256 MB and a longer one ends the connection, and what is too large for the free memory of this
 * computer goes to a file without being in memory here as a whole (#220).
 */
const IN_ONE_ANSWER = 2_000_000;
const PART_CHARS = 4_000_000;
/** What a reply takes on its way out, at its peak: 3.6 bytes measured for each character of plain text, 7.8 for Chinese (40 million characters). */
export const INLINE_BYTES_PER_CHAR = 12;

export interface EvaluateOptions {
  timeoutMs?: number;
  maxChars?: number;
  /** The result goes to a file in the downloads folder, whatever its size, and the reply says where it is. */
  save?: boolean;
}
export const inParts = ({ save, maxChars = 0 }: EvaluateOptions): boolean => Boolean(save) || maxChars > IN_ONE_ANSWER;

type TooLong = ReturnType<typeof tooLong>;
/** `tooLarge`: why there is no reply. */
export interface Evaluated { resultLength: number; reply: { result?: unknown } | { file: SavedText; resultLength: number; note?: string }; tooLarge?: TooLong }

export function shapeEvaluateResult(value: unknown, maxChars: number): Evaluated {
  const result = value === undefined ? null : value;
  const resultLength = (JSON.stringify(result) ?? 'null').length;
  const limit = Math.max(1, Math.floor(maxChars));
  return resultLength <= limit ? { resultLength, reply: { result } } : { resultLength, reply: {}, tooLarge: tooLong(resultLength, limit) };
}
const tooLong = (resultLength: number, limit: number) => ({
  resultLength, limit,
  note: `The result has ${resultLength} JSON characters. For a read-only script, retry with maxChars >= ${resultLength}, or with save: true for a file. Do not replay side effects.`
});

/** The page counts it as a press for the next five seconds, as Chrome does for what somebody types into its console. Gecko has no such call. */
export async function tellOfPress(page: Page): Promise<void> {
  await framePool.using(page, async () => { await (await framePool.session(page))?.send('Runtime.evaluate', { expression: '0', userGesture: true }); });
}

/** A result that is still in the page: `raw` is a text as it is, anything else is there as JSON. */
interface Held { text: string; raw: boolean; json: number }
export interface HeldResult {
  /** Characters of the text, and of the result as JSON. */
  chars: number;
  resultLength: number;
  raw: boolean;
  bytes(): Promise<number>;
  parts(): AsyncGenerator<string>;
  value(): Promise<unknown>;
  drop(): Promise<void>;
}

/**
 * Runs the script and leaves what it gave in the page, inside an object: DevTools sends a bare text along with its handle,
 * and one of 20 million characters ended the connection. The script runs as `page.evaluate` runs one, also
 * where the page's own policy forbids eval. A text with half a surrogate pair is kept as JSON, which can hold it.
 */
export async function runHeld(page: Page, expression: string): Promise<HeldResult> {
  const held: JSHandle<Held> = await page.evaluateHandle(async (code: string) => {
    const value: unknown = await (0, eval)(code);
    const raw = typeof value === 'string' && (value as string & { isWellFormed?(): boolean }).isWellFormed?.() === true, json = JSON.stringify(value === undefined ? null : value) ?? 'null';
    return { text: raw ? value as string : json, raw, json: json.length };
  }, expression);
  const { chars, raw, json } = await held.evaluate(at => ({ chars: at.text.length, raw: at.raw, json: at.json }));
  async function* parts() {
    for (let from = 0; from < chars;) {
      // Never between the halves of a surrogate pair: each would arrive as another character.
      const { part, end } = await held.evaluate((at, [start, size]) => {
        let stop = Math.min(start + size, at.text.length);
        const last = at.text.charCodeAt(stop - 1);
        if (stop < at.text.length && last >= 0xd800 && last <= 0xdbff) stop--;
        return { part: at.text.slice(start, stop), end: stop };
      }, [from, PART_CHARS] as const);
      yield part;
      from = end;
    }
  }
  return {
    chars, raw, resultLength: json, parts,
    bytes: () => held.evaluate(at => new Blob([at.text]).size),
    async value() { let text = ''; for await (const part of parts()) text += part; return raw ? text : JSON.parse(text); },
    drop: () => held.dispose().catch(() => undefined)
  };
}

export type Placed = { to: 'reply' } | { to: 'file'; note?: string } | { to: 'nowhere'; reply: TooLong };

/** Where a result goes: as asked, or to a file when the free memory of this computer is too little for a reply. */
export async function placeResult(chars: number, options: EvaluateOptions, room: () => Promise<Room> = () => measuredRoom()): Promise<Placed> {
  if (options.save) return { to: 'file' };
  const limit = Math.max(1, Math.floor(options.maxChars!));
  if (chars > limit) return { to: 'nowhere', reply: tooLong(chars, limit) };
  const needMb = Math.ceil(chars * INLINE_BYTES_PER_CHAR / 1024 ** 2), { memoryMb } = await room();
  // Half of what is free: the browser and other calls go on meanwhile.
  return needMb * 2 <= memoryMb ? { to: 'reply' }
    : { to: 'file', note: `A reply with ${chars} characters takes about ${needMb} MB of memory and ${memoryMb} MB are free on this computer, so the result was saved to a file.` };
}

export function resultTooLarge(page: number, reply: TooLong): WaymarkError {
  const { note, resultLength, limit } = reply;
  return new WaymarkError('RESULT_TOO_LARGE', note, { page, truncated: true, resultLength, limit });
}
