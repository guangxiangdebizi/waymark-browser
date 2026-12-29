import { createWriteStream, existsSync, mkdirSync, openSync, readSync, closeSync, statSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';

/** So much of what a program says is written down. A program that got into a loop would fill the disk with one sentence. */
const LOG_LIMIT = 64 * 1024 * 1024;
const pad = (value: number) => String(value).padStart(2, '0');
const clock = (at: Date) => `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;

/** What a program said, line by line, with the time of this computer in front, and `!` where it said it as an error. */
export class ProgramLog {
  private stream?: WriteStream;
  private left = LOG_LIMIT;

  constructor(readonly file: string, private readonly secrets: readonly string[] = [], private readonly now = () => new Date()) {}

  /** Passwords a person has typed in stay out of files. */
  hide(text: string): string { return this.secrets.reduce((said, secret) => said.replaceAll(secret, '[secret]'), text); }

  line(text: string, error = false): void {
    if (this.left <= 0) return;
    const said = `${clock(this.now())} ${error ? '! ' : ''}${this.hide(text)}\n`;
    this.left -= said.length;
    if (!this.stream) {
      mkdirSync(dirname(this.file), { recursive: true });
      this.stream = createWriteStream(this.file, { flags: 'a', mode: 0o600 });
      // A disk that is full is no reason to end the work of the program.
      this.stream.on('error', () => { this.left = 0; });
    }
    this.stream.write(this.left > 0 ? said : `${clock(this.now())} ! The log ends here: it has ${LOG_LIMIT / 1024 / 1024} MB. The program goes on.\n`);
  }

  end(): Promise<void> { return new Promise(resolve => { if (this.stream) this.stream.end(() => resolve()); else resolve(); }); }
}

/** The end of a log, from the beginning of a line. `more`: how many bytes stand before it. */
export function logEnd(file: string, bytes = 256 * 1024): { text: string; more: number } | undefined {
  if (!existsSync(file)) return undefined;
  const size = statSync(file).size, from = Math.max(0, size - bytes), handle = openSync(file, 'r');
  try {
    const part = Buffer.alloc(size - from);
    const read = readSync(handle, part, 0, part.length, from), begin = from ? part.indexOf(10) + 1 : 0;
    return { text: part.toString('utf8', begin, read), more: from + begin };
  } finally { closeSync(handle); }
}
