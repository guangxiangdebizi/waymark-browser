import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { normalizeLanguage } from '../i18n.js';

export function detectSystemLanguage(envMap: NodeJS.ProcessEnv = process.env, intlLocale?: string): string {
  const explicit = envMap.WAYMARK_LANG ?? envMap.AGENT_BROWSER_LANG;
  if (explicit) return normalizeLanguage(explicit);
  for (const candidate of [envMap.LC_ALL, envMap.LC_MESSAGES, envMap.LANG]) {
    const clean = candidate?.split('.')[0]?.split('@')[0]?.trim();
    if (clean && !/^(c|posix)$/i.test(clean)) return normalizeLanguage(clean);
  }
  try {
    const resolved = intlLocale ?? Intl.DateTimeFormat().resolvedOptions().locale;
    if (resolved) return normalizeLanguage(resolved);
  } catch { /* fall through to default */ }
  return 'en';
}

export interface ResolvePythonOptions {
  envMap?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  readText?: (path: string) => string;
  hasDdddocr?: (pythonPath: string) => boolean;
}

function hasDdddocrSitePackage(pythonPath: string, exists: (path: string) => boolean, isWin: boolean): boolean {
  const root = resolve(dirname(pythonPath), '..');
  if (isWin) return exists(join(root, 'Lib', 'site-packages', 'ddddocr'));
  const libDir = join(root, 'lib');
  if (!exists(libDir)) return false;
  try {
    for (const entry of readdirSync(libDir)) {
      if (entry.startsWith('python') && exists(join(libDir, entry, 'site-packages', 'ddddocr'))) return true;
    }
  } catch { /* ignore unreadable mock lib dirs */ }
  return false;
}

export function resolveChallengePython(configured: string, options: ResolvePythonOptions = {}): string {
  const envMap = options.envMap ?? process.env;
  const fromEnv = envMap.WAYMARK_PYTHON ?? envMap.AGENT_BROWSER_PYTHON;
  if (fromEnv) return fromEnv;
  const exists = options.exists ?? existsSync;
  const readText = options.readText ?? (path => readFileSync(path, 'utf8'));
  const cwd = options.cwd ?? process.cwd();
  const home = options.homeDir ?? homedir();
  const isWin = (options.platform ?? process.platform) === 'win32';
  const venvRel = isWin ? ['Scripts', 'python.exe'] : ['bin', 'python'];
  const altRel = isWin ? ['bin', 'python'] : ['Scripts', 'python.exe'];
  const waymarkHome = envMap.WAYMARK_HOME || join(home, '.waymark');

  const rawCandidates: string[] = [];
  const savedFile = join(waymarkHome, 'python-path');
  if (exists(savedFile)) {
    try {
      const remembered = readText(savedFile).trim();
      if (remembered) rawCandidates.push(remembered);
    } catch { /* ignore unreadable python-path file */ }
  }
  rawCandidates.push(
    resolve(cwd, configured),
    resolve(cwd, '.venv', ...venvRel),
    resolve(cwd, '.venv', ...altRel),
    join(waymarkHome, 'venv', ...venvRel),
    resolve(cwd, '..', 'venv', ...venvRel),
    join(home, 'pipx', 'venvs', 'waymark-browser', ...venvRel),
    join(home, '.local', 'pipx', 'venvs', 'waymark-browser', ...venvRel),
    join(home, '.local', 'share', 'uv', 'tools', 'waymark-browser', ...venvRel),
  );
  if (isWin && envMap.APPDATA) {
    rawCandidates.push(join(envMap.APPDATA, 'uv', 'tools', 'waymark-browser', ...venvRel));
  }

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const candidate of rawCandidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (exists(candidate)) existing.push(candidate);
  }
  if (!existing.length) return configured;

  const checkOcr = options.hasDdddocr ?? ((pythonPath: string) => hasDdddocrSitePackage(pythonPath, exists, isWin));
  const withOcr = existing.find(candidate => checkOcr(candidate));
  return withOcr ?? existing[0];
}
