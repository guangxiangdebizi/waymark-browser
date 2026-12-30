import { basename } from 'node:path';
import type { ProgramRunner } from '../../core/plaza/recipe.js';

/** Why a program failed, for whoever mounted it and never reads a traceback: its own last words, and what helps where that is known. */
export interface Failure { message: string; reason: string; next?: string; /** The same in parts, for a page that says it in the person's language. `said`: the last words of the program. */ about: Record<string, string | number> }

/** What a package is called where it is imported, and where it is installed from. The rest have one name for both. */
const PACKAGES: Readonly<Record<string, string>> = {
  cv2: 'opencv-python', PIL: 'pillow', yaml: 'pyyaml', bs4: 'beautifulsoup4', sklearn: 'scikit-learn', skimage: 'scikit-image', docx: 'python-docx', pptx: 'python-pptx',
  dotenv: 'python-dotenv', Crypto: 'pycryptodome', fitz: 'pymupdf', win32com: 'pywin32', win32api: 'pywin32', win32gui: 'pywin32', dateutil: 'python-dateutil', serial: 'pyserial', git: 'gitpython', telegram: 'python-telegram-bot'
};
export const packageOf = (module: string): string => PACKAGES[module.split('.')[0]] ?? module.split('.')[0];
const quoted = (path: string) => /\s/.test(path) ? `"${path}"` : path;

/** `own`: modules that lie in the project of the script (project.ts), which no package brings. */
interface Ended { own?: ReadonlySet<string>; runner: ProgramRunner; /** What it was started with. */ program: string; file: string; exit: number | null; signal?: string | null; errors: string[]; last: string[]; /** The `error` of the result it left. */ told?: unknown }

/** `At C:\a.ps1:3 char:1` in any language, and the lines after it that begin with +. */
const WHERE = /^\s*\+|^\s*\S.*:\d+\s\S+:\s?\d+\s*$/;
/** The line that says what is wrong. PowerShell and Node say it first, and then for some lines where; Python says it last. */
const WORDS: Partial<Record<ProgramRunner, (lines: string[]) => string | undefined>> = {
  powershell(lines) {
    // PowerShell 7's concise view puts the message below the underlined source, in a gutter of its own.
    const marker = lines.findLastIndex(line => /^\s*\|\s*~+\s*$/.test(line));
    if (marker >= 0 && marker < lines.length - 1) {
      const message = lines.slice(marker + 1);
      if (message.every(line => /^\s*\| /.test(line))) return message.map(line => line.replace(/^\s*\| /, '')).join(' ').replace(/\s+/g, ' ');
    }
    const at = lines.findLastIndex(line => !WHERE.test(line));
    let from = at;
    // As wide as a window that nobody sees: a sentence that goes on in the next line ends with a space.
    while (from > 0 && /\s$/.test(lines[from - 1]) && !WHERE.test(lines[from - 1])) from--;
    return at < 0 ? undefined : lines.slice(from, at + 1).join('').replace(/\s+/g, ' ');
  },
  node: lines => lines.filter(line => /^(?:Uncaught )?\w*(?:Error|Exception)\b.*:/.test(line)).at(-1) ?? lines.filter(line => !/^(?:\s+at |Node\.js v\d|[\s^]+$)/.test(line)).at(-1)
};

const NO_MODULE = /ModuleNotFoundError: No module named '([^']+)'/;
/** The module a script did not find, by the name it is looked for. */
export const lackedIn = (errors: string[]): string | undefined => NO_MODULE.exec(errors.slice(-12).join('\n'))?.[1].split('.')[0];
const HINTS: ReadonlyArray<{ on: RegExp; reason: string; unless?(found: RegExpExecArray, ended: Ended): boolean; next(found: RegExpExecArray, ended: Ended): string; about?(found: RegExpExecArray, ended: Ended): Record<string, string> }> = [
  { on: NO_MODULE, unless: ([, module], { own }) => Boolean(own?.has(module.split('.')[0])), reason: 'PACKAGE_MISSING', about: ([, module], { program }) => ({ package: packageOf(module), python: program }), next: ([, module], { program }) => `The Python that runs this script does not have the package ${packageOf(module)}. Install it with: ${quoted(program)} -m pip install ${packageOf(module)}` },
  { on: /Cannot find (?:package|module) '([^'./\\][^']*)'/, reason: 'PACKAGE_MISSING', about: ([, module]) => ({ package: module }), next: ([, module], { file }) => `The script needs the package ${module}. Install it in the folder of the script (${file}) with: npm install ${module}` },
  { on: /EOFError|the PowerShell host .*(?:NonInteractive|interactive)|NonInteractive/i, reason: 'ASKED_FOR_INPUT', next: () => 'The script waits for somebody to type something, and nobody is there when it runs by itself. Let it take that as an argument; it is then a field of the form.' },
  { on: /(?:FileNotFoundError|ENOENT)\b.*?['"]([^'"]+)['"]/, reason: 'FILE_MISSING', about: ([, path]) => ({ path }), next: ([, path]) => `${path} was not found. A path that does not begin with a drive or / is looked for in the folder the script starts in.` },
  { on: /SyntaxError|IndentationError/, reason: 'SCRIPT_ERROR', next: () => 'The script itself has a mistake in it, so it never started. The log says in which line.' }
];

export function failureOf(ended: Ended): Failure {
  const { runner, file, exit, signal, errors, last, told } = ended, name = basename(file);
  const words = (typeof told === 'string' && told.trim() || undefined) ?? (WORDS[runner] ?? (lines => lines.at(-1)))(errors) ?? last.at(-1), said = words?.trim().slice(0, 600);
  const how = exit === null ? `was ended from outside${signal ? ` (${signal})` : ''}` : `ended with exit code ${exit}`;
  const hint = HINTS.map(({ on, unless, reason, next, about }) => { const found = on.exec(errors.slice(-12).join('\n')); return found && !unless?.(found, ended) ? { reason, next: next(found, ended), about: about?.(found, ended) } : undefined; }).find(Boolean);
  return { message: `${name} ${how}${said ? `: ${said}` : ' and said nothing.'}`, reason: hint?.reason ?? 'PROGRAM_FAILED', ...(hint ? { next: hint.next } : {}), about: { ...hint?.about, ...(exit === null ? {} : { exit }), ...(said ? { said } : {}) } };
}
