import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright-core';

export interface PdfOptions {
  landscape?: boolean;
  printBackground?: boolean;
  pageSize?: 'A4' | 'Letter';
}

export async function savePagePdf(page: Page, directory: string, options: PdfOptions, native?: () => Promise<Buffer>) {
  const data = native ? await native() : await page.pdf({
    format: options.pageSize ?? 'A4', landscape: options.landscape, printBackground: options.printBackground ?? true
  });
  await mkdir(directory, { recursive: true });
  const path = join(directory, `page-${randomUUID()}.pdf`);
  await writeFile(path, data, { flag: 'wx' });
  return { path, bytes: data.byteLength };
}
