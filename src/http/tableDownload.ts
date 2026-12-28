import type { Response } from 'express';
import { sanitizeFileName } from '../browser/Downloads.js';
import { exportTable, TABLE_FORMATS, type TableFile } from '../core/tableExport.js';
import { createTranslator } from '../i18n.js';
import { insightsTable } from '../insights/export.js';
import { serializeReport, type InsightReport } from '../insights/Insights.js';

/** RFC 6266: the plain name for old clients, the real one beside it. */
export const disposition = (kind: 'inline' | 'attachment', name: string): string =>
  `${kind}; filename="${name.replace(/[^\x20-\x7E]|["\\%]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`;

const isTable = (value: unknown): value is TableFile => Buffer.isBuffer((value as TableFile | undefined)?.bytes);

/**
 * Answers with a table as a file for the browser to save (#121). Waymark itself writes nothing for it: what it keeps on
 * disk goes to its downloads folder, through the MCP tools. False when `value` is no table.
 */
export function sendTable(res: Response, value: unknown): boolean {
  if (!isTable(value)) return false;
  const name = sanitizeFileName(value.name);
  res.set({
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Type': value.contentType,
    'Content-Disposition': disposition('attachment', name)
  });
  res.send(value.bytes);
  return true;
}

/** GET /api/insights: the report itself, or with `?format=` its tables as a file. */
export function sendInsights(res: Response, report: InsightReport, asked: unknown, language: string | undefined): void {
  if (asked === undefined) { res.json(serializeReport(report)); return; }
  const format = TABLE_FORMATS.find(item => item === asked);
  if (!format) { res.status(400).json({ error: `format is one of ${TABLE_FORMATS.join(', ')}.` }); return; }
  sendTable(res, exportTable(format, insightsTable(report, createTranslator(format === 'json' ? 'en' : language).t)));
}
