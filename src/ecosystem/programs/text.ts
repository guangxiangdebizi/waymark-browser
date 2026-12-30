import { extname } from 'node:path';
import { legacyEncoding } from './registry.js';

/** The text of a file somebody has, in whatever it was written in. */
export function decoded(bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder(bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : legacyEncoding()).decode(bytes); }
}

/** Python reads a script in what one of its first two lines says. */
const CODING = /^((?:.*\n)?[ \t\f]*#.*?coding[:=][ \t]*)([-\w.]+)/;

/**
 * A script that is kept as a text, as its interpreter reads it from a file. Waymark writes UTF-8: Windows PowerShell takes
 * that for the code page of the computer without a mark at its beginning, and Python for what the text says it was written
 * in before. cmd.exe loses its labels where lines do not end with both signs, and a shell reads the first of them as a part of the word.
 */
export function asFile(file: string, text: string): string {
  const plain = text.replace(/^\uFEFF/, ''), kind = extname(file).toLowerCase();
  if (kind === '.ps1') return /[^\0-\x7f]/.test(plain) ? `\uFEFF${plain}` : plain;
  if (kind === '.bat' || kind === '.cmd') return plain.replace(/\r?\n/g, '\r\n');
  if (kind === '.sh' || kind === '.bash') return plain.replace(/\r\n/g, '\n');
  return kind === '.py' || kind === '.pyw' ? plain.replace(CODING, (all, before: string, name: string) => /^utf[-_]?8$/i.test(name) ? all : `${before}utf-8`) : plain;
}
