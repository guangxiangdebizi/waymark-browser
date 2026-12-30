import { constants, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, rm } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { sanitizeFileName } from '../browser/Downloads.js';
import { atomicWriteFile } from '../core/atomicWrite.js';
import { removeTree } from '../core/files.js';

/** A file a run left: a report, a workbook, a picture. */
export interface RunFile { name: string; bytes: number }

const RESULT = 'result.json';

/** Brings a file the module names into the folder of the run, so that the record keeps it as it was then. Answers its name there. */
export async function keepIn(folder: string, path: string): Promise<string> {
  const from = isAbsolute(path) ? resolve(path) : resolve(folder, path);
  if (!statSync(from).isFile()) throw new Error('not a file');
  if (dirname(from) === resolve(folder)) return basename(from);
  const wanted = sanitizeFileName(from), ending = extname(wanted), stem = wanted.slice(0, wanted.length - ending.length);
  let name = wanted;
  for (let n = 2; existsSync(join(folder, name)); n++) name = `${stem} (${n})${ending}`;
  await copyFile(from, join(folder, name), constants.COPYFILE_FICLONE);
  return name;
}

/**
 * What a run leaves beside its record, one folder for each run and each schedule in one of its own: `files/` with what
 * its module wrote (ctx.folder), and `result.json` with what it returned when that is too large for the record (#220).
 * Kept as long as the record is, or for as many days as the owner says (retention.ts). A store in memory has no such folder.
 */
export class RunFiles {
  private readonly removing = new Set<Promise<void>>();
  constructor(readonly root: string | undefined) {}

  private at(plan: string, run: string, ...more: string[]): string {
    if (!this.root) throw new Error('This store of schedules is kept in memory and has no place for files.');
    return join(this.root, plan, run, ...more);
  }

  /** Where the module of this run may write. Made when it is asked for, so that most runs leave no empty folder. */
  folder(plan: string, run: string): string {
    const folder = this.at(plan, run, 'files');
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return folder;
  }

  list(plan: string, run: string): RunFile[] {
    if (!this.root) return [];
    const folder = this.at(plan, run, 'files');
    let names: string[];
    try { names = readdirSync(folder); } catch { return []; }
    return names.sort().flatMap(name => {
      try { const info = statSync(join(folder, name)); return info.isFile() ? [{ name, bytes: info.size }] : []; } catch { return []; }
    });
  }

  /** The path of a file the run left, by its name alone. */
  file(plan: string, run: string, name: string): string | undefined {
    if (!this.root || name !== basename(name) || !this.list(plan, run).some(file => file.name === name)) return undefined;
    return this.at(plan, run, 'files', name);
  }

  async keep(plan: string, run: string, path: string): Promise<string> { return await keepIn(this.folder(plan, run), path); }

  async writeResult(plan: string, run: string, json: string): Promise<void> { await atomicWriteFile(this.at(plan, run, RESULT), json, { mode: 0o600 }); }
  /** All a run returned, or nothing when the file is gone. */
  readResult(plan: string, run: string): { value: unknown } | undefined {
    if (!this.root) return undefined;
    try { return { value: JSON.parse(readFileSync(this.at(plan, run, RESULT), 'utf8')) as unknown }; } catch { return undefined; }
  }

  /** How much one run left. */
  bytes(plan: string, run: string): number {
    if (!this.root) return 0;
    let bytes = this.list(plan, run).reduce((sum, file) => sum + file.bytes, 0);
    try { bytes += statSync(this.at(plan, run, RESULT)).size; } catch { /* its result is in its record */ }
    return bytes;
  }
  /** Removes all that one run left, and answers how much that was. What cannot be removed now, because somebody has it open, throws. */
  async removeRun(plan: string, run: string): Promise<number> {
    if (!this.root) return 0;
    const bytes = this.bytes(plan, run);
    await rm(this.at(plan, run), { recursive: true, force: true, maxRetries: 3 });
    return bytes;
  }

  /** The schedule was deleted, and its runs with it. However much that is, nobody waits for it but settled(). */
  remove(plan: string): void {
    if (!this.root) return;
    const gone = removeTree(join(this.root, plan), { maxRetries: 3 })
      .catch((error: unknown) => { console.warn(`The files of a deleted schedule could not be removed: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { this.removing.delete(gone); });
    this.removing.add(gone);
  }
  async settled(): Promise<void> { await Promise.all(this.removing); }
}
