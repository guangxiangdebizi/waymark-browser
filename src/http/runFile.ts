import { extname } from 'node:path';
import type { Response } from 'express';
import { sanitizeFileName } from '../browser/Downloads.js';
import { sendStoredFile } from './storedFile.js';
import { disposition } from './tableDownload.js';

/** A file of a scheduled run (#211): opened in the browser, or with `download` saved. */
export class RunFileAnswer { constructor(readonly path: string, readonly name: string, readonly download: boolean) {} }

const page = { inline: true, sandbox: true } as const;
/**
 * What the browser may show. Anything else is only saved. A report is built from what sites said, so it opens with an
 * origin of its own, without scripts and without a way to load or send anything: it can neither act on Waymark nor tell
 * anybody that it was read. Chrome shows a PDF only outside a sandbox; a PDF cannot reach the page's origin.
 */
const TYPES: Readonly<Record<string, { type: string; inline: true; sandbox: boolean }>> = {
  '.html': { type: 'text/html; charset=utf-8', ...page }, '.htm': { type: 'text/html; charset=utf-8', ...page }, '.svg': { type: 'image/svg+xml', ...page },
  '.txt': { type: 'text/plain; charset=utf-8', ...page }, '.log': { type: 'text/plain; charset=utf-8', ...page }, '.md': { type: 'text/plain; charset=utf-8', ...page },
  '.csv': { type: 'text/plain; charset=utf-8', ...page }, '.json': { type: 'text/plain; charset=utf-8', ...page },
  '.png': { type: 'image/png', ...page }, '.jpg': { type: 'image/jpeg', ...page }, '.jpeg': { type: 'image/jpeg', ...page }, '.gif': { type: 'image/gif', ...page }, '.webp': { type: 'image/webp', ...page },
  '.pdf': { type: 'application/pdf', inline: true, sandbox: false }
};
const SANDBOX = "sandbox allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'none'; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; font-src data:; media-src 'self' data:";

export function sendRunFile(res: Response, answer: unknown): boolean {
  if (!(answer instanceof RunFileAnswer)) return false;
  const name = sanitizeFileName(answer.name), known = Object.hasOwn(TYPES, extname(name).toLowerCase()) ? TYPES[extname(name).toLowerCase()] : undefined;
  const shown = known && !answer.download;
  res.set({
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Type': shown ? known.type : 'application/octet-stream',
    'Content-Disposition': disposition(shown ? 'inline' : 'attachment', name),
    ...(known?.sandbox === false ? {} : { 'Content-Security-Policy': SANDBOX })
  });
  sendStoredFile(res, answer.path, 'The file could not be read.');
  return true;
}
