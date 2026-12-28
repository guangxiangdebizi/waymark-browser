import { z } from 'zod';
import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { restrictedPrincipal } from '../core/auth/access.js';
import { exportTable, TABLE_FORMATS, type TableFile } from '../core/tableExport.js';
import { usage, WaymarkError } from '../errors.js';

export const tableFormat = z.enum(TABLE_FORMATS).optional();

/**
 * Keeps an exported table in the downloads folder (#121), the only place Waymark writes one to, and says where it is.
 * `profile`: whose data it is; a token that is limited to some profiles finds its own files again by it.
 */
export async function saveTable(runtime: BrowserRuntime, file: TableFile, source: string, profile = restrictedPrincipal()?.profiles[0]) {
  if (runtime.isPaused()) throw new WaymarkError('PAUSED', 'The user has paused automation in Waymark, and the downloads folder with it. Nothing was saved; retry when the user resumes.');
  const { id, name, path, bytes, status, note } = await runtime.downloads.save({ ...file, source, profile });
  runtime.audit.record({ action: 'download.table', status: status === 'saved' ? 'success' : 'warning', ...(profile ? { profile } : {}), detail: { id, name, bytes, rows: file.rows, source } });
  return { id, name, ...(path ? { path } : {}), bytes, rows: file.rows, ...(note ? { note } : {}) };
}

/** download {action: "table"}: rows an agent collected. */
export async function saveRows(runtime: BrowserRuntime, { rows, title, format = 'xlsx' }: { rows?: unknown[]; title?: string; format?: typeof TABLE_FORMATS[number] }) {
  if (!rows?.length) throw usage('download table needs rows: objects, or lists under a first row of names. Nothing was saved.', { action: 'table', title: 'Prices', rows: [{ item: 'Tea', price: 3.2 }], format: 'xlsx' });
  return await saveTable(runtime, exportTable(format, { title: title ?? 'Table', rows }), 'agent');
}
