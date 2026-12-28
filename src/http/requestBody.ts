import express, { type RequestHandler } from 'express';
import { measuredRoom } from '../browser/hygiene/room.js';

/** For everything the console and other programs send; a page of settings is a few KB. */
const USUAL_BYTES = 1024 ** 2;
/** What a tool call takes in memory for each byte sent: the body, its text, the parsed values and a copy. */
const MEMORY_PER_BYTE = 6;

/**
 * Reads the JSON a request carries. A tool call may bring a script or the rows of a table, so what it may send depends on
 * the free memory of this computer (#220). It has passed the access check by then; anybody else stays at the usual size.
 */
export function readBody(room = measuredRoom): RequestHandler {
  const usual = express.json({ limit: USUAL_BYTES });
  return (req, res, next) => {
    if (req.method !== 'POST' || req.path !== '/mcp' || Number(req.get('content-length')) <= USUAL_BYTES) { usual(req, res, next); return; }
    void room().then(({ memoryMb }) => {
      const limit = Math.max(USUAL_BYTES, Math.floor(memoryMb * 1024 ** 2 / 2 / MEMORY_PER_BYTE));
      express.json({ limit })(req, res, (error?: unknown) => {
        if ((error as { type?: string } | undefined)?.type !== 'entity.too.large') { next(error); return; }
        const message = `This call is larger than the ${Math.floor(limit / 1024 ** 2)} MB that the ${memoryMb} MB of free memory on this computer allow. Nothing was done. Send it in parts, or put the data in a file and name it.`;
        res.status(413).json({ jsonrpc: '2.0', id: null, error: { code: -32000, message, data: { code: 'RESULT_TOO_LARGE', freeMb: memoryMb, limitBytes: limit } } });
      });
    }, next);
  };
}
