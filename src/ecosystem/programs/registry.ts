import { execFile } from 'node:child_process';
import { join } from 'node:path';

/** What `reg query` prints of a key of Windows; nothing where the key is not there, or this is no Windows. */
export type Registry = (key: string, ...more: string[]) => Promise<Buffer>;
export const inRegistry: Registry = (key, ...more) => new Promise(resolve => {
  if (process.platform !== 'win32') { resolve(Buffer.alloc(0)); return; }
  execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), ['query', key, ...more], { encoding: 'buffer', windowsHide: true, timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => resolve(error ? Buffer.alloc(0) : stdout));
});

/** The decoders for the code pages of Windows. The older ones of DOS, in which cmd.exe writes in the West, have none in Node. */
const ENCODINGS: Record<number, string> = { 874: 'windows-874', 932: 'shift_jis', 936: 'gb18030', 949: 'euc-kr', 950: 'big5', ...Object.fromEntries([1250, 1251, 1252, 1253, 1254, 1255, 1256, 1257, 1258].map(page => [page, `windows-${page}`])) };
/** What the languages of Windows write in, for a computer that does not say. */
const BY_LANGUAGE: Record<string, string> = { ja: 'shift_jis', ko: 'euc-kr', ru: 'windows-1251', uk: 'windows-1251', el: 'windows-1253', tr: 'windows-1254', he: 'windows-1255', ar: 'windows-1256', pl: 'windows-1250', cs: 'windows-1250', hu: 'windows-1250', th: 'windows-874', vi: 'windows-1258' };

let page: number | undefined, asked: Promise<void> | undefined;
/**
 * Asks this Windows once for the code page of its old programs. It is a setting of its own ("language for non-Unicode
 * programs"): an English Windows with a Chinese one is common where Chinese programs run.
 */
export const learnCodePage = (registry = inRegistry): Promise<void> => asked ??= registry('HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage', '/v', 'ACP').then(printed => { page = codePageIn(printed); });
export const codePageIn = (printed: Buffer): number | undefined => Number(/^\s*ACP\s+REG_SZ\s+(\d+)\s*$/m.exec(printed.toString('latin1'))?.[1]) || undefined;

/** The encoding programs on this computer write in when nobody told them better. Set to UTF-8 for everything, or not asked yet, it is that of its language. */
export function legacyEncoding(locale = Intl.DateTimeFormat().resolvedOptions().locale, codePage = page): string {
  if (codePage !== undefined && ENCODINGS[codePage]) return ENCODINGS[codePage];
  const [language, ...rest] = locale.toLowerCase().split('-');
  if (language === 'zh') return rest.some(part => ['tw', 'hk', 'mo', 'hant'].includes(part)) ? 'big5' : 'gb18030';
  return BY_LANGUAGE[language] ?? 'windows-1252';
}
