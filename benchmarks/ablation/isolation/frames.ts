import type { Readable, Writable } from 'node:stream';
import { checkMessage, ProtocolViolation, type Direction, type Message } from './schema.js';

/**
 * The executor channel's byte layer (review r7 §4 item 2): one frame = a 4-byte big-endian length, then that many bytes
 * of UTF-8 JSON. Frames are read from a byte stream that may split or merge them arbitrarily. A frame larger than the
 * limit, an empty frame, bytes that are not one JSON object, or a message outside the closed schema (schema.ts) is a
 * protocol violation: the receiving side stops reading and reports it; it never guesses where the next frame starts.
 * Diagnostics go to stderr; stdout carries frames only.
 */

/** Largest frame either side accepts (a full-AX tool result fits; anything larger is a violation, not truncated). */
export const FRAME_MAX = 8 * 1024 * 1024;

export function encodeFrame(message: unknown, max = FRAME_MAX): Buffer {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  if (body.length === 0 || body.length > max) throw new ProtocolViolation('frame_size', `a frame of ${body.length} bytes is outside 1..${max}`);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Incremental decoder: push chunks, get whole decoded JSON values; throws ProtocolViolation and stays broken after one. */
export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);
  private broken: ProtocolViolation | null = null;

  constructor(private readonly max = FRAME_MAX) {}

  push(chunk: Buffer): unknown[] {
    if (this.broken) throw this.broken;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    const out: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > this.max) throw this.fail(new ProtocolViolation('frame_size', `frame length ${length} is outside 1..${this.max}`));
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let value: unknown;
      try { value = JSON.parse(body.toString('utf8')); } catch { throw this.fail(new ProtocolViolation('frame_json', 'a frame is not complete JSON')); }
      out.push(value);
    }
    return out;
  }

  /** Bytes received that do not yet form a whole frame (a stream that ends here ended mid-frame). */
  get pending(): number { return this.buffer.length; }

  private fail(err: ProtocolViolation): ProtocolViolation { this.broken = err; return err; }
}

export interface ChannelEvents {
  message(message: Message): void;
  violation(err: ProtocolViolation): void;
  end(): void;
}

/**
 * One side of the channel: frames out on `output`, frames in from `input`, every message checked against the closed
 * schema for its direction before it is sent and after it is received. `request` sends a message and resolves with the
 * reply that names it (`re`). Nothing here interprets a message beyond its schema.
 */
export class FrameChannel {
  private nextId = 1;
  private readonly decoder: FrameDecoder;
  private readonly waiting = new Map<number, { resolve: (m: Message) => void; reject: (e: Error) => void }>();
  private closed: Error | null = null;
  private readonly keepSent: boolean;
  /** Every frame written to `output` when keepSent is set (tests read exactly what the other side received). */
  readonly sent: Buffer[] = [];

  constructor(input: Readable, private readonly output: Writable, private readonly inbound: Direction, private readonly events: Partial<ChannelEvents> = {}, options: { max?: number; keepSent?: boolean } = {}) {
    this.decoder = new FrameDecoder(options.max);
    this.keepSent = Boolean(options.keepSent);
    input.on('data', (chunk: Buffer) => this.receive(chunk));
    input.on('end', () => this.finish(new Error('the channel ended')));
    input.on('error', err => this.finish(err));
    output.on('error', err => this.finish(err));
  }

  private receive(chunk: Buffer): void {
    if (this.closed || !this.reading) return;
    let values: unknown[];
    try { values = this.decoder.push(chunk); } catch (err) { return this.violate(err as ProtocolViolation); }
    for (const value of values) {
      let message: Message;
      try { message = checkMessage(this.inbound, value); } catch (err) { return this.violate(err instanceof ProtocolViolation ? err : new ProtocolViolation('schema', String(err))); }
      const re = (message as { re?: number | null }).re;
      const waiter = typeof re === 'number' ? this.waiting.get(re) : undefined;
      if (waiter) { this.waiting.delete(re!); waiter.resolve(message); continue; }
      this.events.message?.(message);
    }
  }

  /** Stops reading; the handler may still send one last frame (an error) before the channel closes. */
  private violate(err: ProtocolViolation): void {
    if (this.closed || this.reading === false) return;
    this.reading = false;
    this.events.violation?.(err);
    this.finish(err, false);
  }

  private reading = true;

  private finish(err: Error, notify = true): void {
    if (this.closed) return;
    this.closed = err;
    this.reading = false;
    for (const w of this.waiting.values()) w.reject(err);
    this.waiting.clear();
    if (notify) this.events.end?.();
  }

  get isClosed(): boolean { return this.closed !== null; }

  /** Sends one message (an id is assigned when absent); throws ProtocolViolation if it is outside the outbound schema. */
  send(message: Omit<Message, 'id'> & { id?: number }): number {
    if (this.closed) throw this.closed;
    const id = message.id ?? this.nextId++;
    const full = { ...message, id } as Message;
    checkMessage(this.inbound === 'c2e' ? 'e2c' : 'c2e', full);
    const frame = encodeFrame(full);
    if (this.keepSent) this.sent.push(frame);
    this.output.write(frame);
    return id;
  }

  /** Sends a message and waits for the reply naming it. */
  request(message: Omit<Message, 'id'>, timeoutMs = 0): Promise<Message> {
    return new Promise((resolve, reject) => {
      let id: number;
      try { id = this.send(message); } catch (err) { reject(err as Error); return; }
      const timer = timeoutMs > 0 ? setTimeout(() => { this.waiting.delete(id); reject(new Error(`no reply to ${message.type} within ${timeoutMs} ms`)); }, timeoutMs) : undefined;
      timer?.unref?.();
      this.waiting.set(id, { resolve: m => { if (timer) clearTimeout(timer); resolve(m); }, reject: e => { if (timer) clearTimeout(timer); reject(e); } });
    });
  }

  close(): void { this.finish(new Error('the channel was closed')); }
}

/** Decodes every frame of a captured byte sequence (tests and diagnostics). */
export function decodeAll(bytes: Buffer[]): unknown[] {
  const decoder = new FrameDecoder();
  return bytes.flatMap(chunk => decoder.push(chunk));
}
