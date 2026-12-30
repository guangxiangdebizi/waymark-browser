// Makes the Windows installer from a built release folder, or from this checkout after `npm run build` (#247):
//   node scripts/build_installer.mjs [release folder] [--out <folder>] [--quick] [--packs <folder>]
// One file, dist-installer/Waymark-Setup-<version>.exe, and beside it Waymark-Setup-<version>.files.txt, which says what is in it
// (SHA-256 and path, the setup program itself first). --quick packs faster and larger, for tests. Runs on Windows,
// Linux and macOS; the NSIS compiler comes with electron-builder (downloaded once and checked; ELECTRON_BUILDER_NSIS_DIR
// names one that is there). --packs: site packs (*.json) for the people this installer is for; they count as shipped with it.
// The result is not signed.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify, parseArgs } from 'node:util';

const here = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

/** The app reads these from its folder at run time. Documentation, tests and sources stay out. */
const PARTS = ['dist', 'config', 'python', 'skills', 'examples'];
/** Machine-readable or for people only: nothing loads these. Licences go along whatever they are called. */
const LEFT_OUT = /\.(?:map|tsbuildinfo|tsx?|mts|cts|flow|md|markdown|ya?ml|pyc)$/i, LICENCE = /^(?:licen[cs]e|copying|notice)/i;
const NEVER = new Set(['.cache', '__pycache__', '.github', 'local.json']);
/** NSIS table numbers of the interface's languages. */
const LCIDS = { en: 1033, 'zh-CN': 2052, 'zh-TW': 1028, ja: 1041, ko: 1042, de: 1031, fr: 1036, es: 1034, pt: 1046 };

/** NSIS reads `$` and `"` in a string. */
export const nsisText = text => text.replace(/["$\n]/g, found => ({ '"': '$\\"', $: '$$', '\n': '$\\r$\\n' })[found]);
export function textTables(texts) {
  const lines = [];
  for (const [name, byLanguage] of Object.entries(texts)) {
    if (name.startsWith('$')) continue;
    const missing = Object.keys(LCIDS).filter(language => !byLanguage[language]);
    if (missing.length) throw new Error(`installer/texts.json: ${name} lacks ${missing.join(', ')}`);
    for (const [language, lcid] of Object.entries(LCIDS)) lines.push(`LangString T_${name} ${lcid} "${nsisText(byLanguage[language])}"`);
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

async function copyTree(from, to, { filter = () => true } = {}) {
  let files = 0;
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    if (NEVER.has(entry.name)) continue;
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && (await stat(source)).isDirectory())) files += await copyTree(source, target, { filter });
    else if (filter(entry.name, source)) { await copyFile(source, target); files++; }
  }
  return files;
}
const useful = name => LICENCE.test(name) || !LEFT_OUT.test(name);

/** Which packages run with the app: those the lock file does not mark as for development. */
export function runtimePackages(lock) {
  return Object.entries(lock.packages).filter(([path, item]) => path.startsWith('node_modules/') && !item.dev && !item.devOptional).map(([path]) => path);
}

/** Gives the executable Waymark's name, version and icon, which is what Windows shows for the process and in its questions. */
export async function nameExecutable(file, version, icon) {
  const { NtExecutable, NtExecutableResource } = require('pe-library'), { Data, Resource } = require('resedit');
  const exe = NtExecutable.from(await readFile(file), { ignoreCert: true }), resources = NtExecutableResource.from(exe);
  const [group] = Resource.IconGroupEntry.fromEntries(resources.entries), [info] = Resource.VersionInfo.fromEntries(resources.entries);
  Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, Data.IconFile.from(await readFile(icon)).icons.map(item => item.data));
  const [major, minor, patch] = version.split(/[.-]/).map(Number);
  info.setFileVersion(major, minor, patch, 0);
  info.setProductVersion(major, minor, patch, 0);
  for (const language of info.getAllLanguagesForStringValues()) {
    info.setStringValues(language, { FileDescription: 'Waymark', ProductName: 'Waymark', CompanyName: 'Waymark', InternalName: 'Waymark', FileVersion: version, ProductVersion: version });
  }
  info.outputToResourceEntries(resources.entries);
  resources.outputResource(exe);
  await writeFile(file, Buffer.from(exe.generate()));
}

/**
 * What may go along from a folder: in a checkout the files git knows. Whatever else lies beside them, such as a
 * configuration somebody tried out, belongs to this computer.
 */
export async function known(release, parts) {
  if (!existsSync(join(release, '.git'))) return () => true;
  const { stdout } = await promisify(execFile)('git', ['-C', release, 'ls-files', '-z', '--', ...parts], { maxBuffer: Infinity });
  const files = new Set(stdout.split('\0'));
  return path => files.has(relative(release, path).split(sep).join('/'));
}

/** SHA-256 and path of each file below a folder, in the order of the paths. */
export async function listed(folder) {
  const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  const lines = [];
  for (const file of files) lines.push([relative(folder, file).split(sep).join('/'), await digest(file)]);
  return lines.sort(([a], [b]) => a < b ? -1 : 1).map(([name, hash]) => `${hash}  ${name}\n`).join('');
}
const digest = async file => createHash('sha256').update(await readFile(file)).digest('hex');

/** The folder one version is installed as: the release without what only development needs. */
export async function preparePayload(release, target, packs) {
  const { version } = JSON.parse(await readFile(join(release, 'package.json'), 'utf8')), modules = await realpath(join(release, 'node_modules'));
  for (const file of ['dist/app/electron-main.js', 'dist/app/claim.js', 'config/default.json']) if (!existsSync(join(release, file))) throw new Error(`${release} is not a built release: ${file} is missing. Run npm run build there.`);
  if (!existsSync(join(modules, 'electron', 'dist', 'electron.exe'))) throw new Error(`${release} has no Electron for Windows in node_modules/electron/dist.`);
  const ours = await known(release, PARTS);
  let files = 0;
  for (const part of PARTS) files += await copyTree(join(release, part), join(target, part), { filter: part === 'dist' ? useful : (name, path) => !name.endsWith('.pyc') && ours(path) });
  for (const file of ['package.json', 'LICENSE']) { await copyFile(join(release, file), join(target, file)); files++; }
  for (const path of runtimePackages(JSON.parse(await readFile(join(release, 'package-lock.json'), 'utf8')))) {
    const from = join(modules, path.slice('node_modules/'.length));
    // Packages for other systems are in the lock file and not on the disk.
    if (existsSync(from)) files += await copyTree(from, join(target, path), { filter: useful });
  }
  if (packs) {
    // The program leaves out a pack it cannot read, and nobody would notice before a colleague does.
    const { parseManifest } = await import(pathToFileURL(join(release, 'dist/core/plaza/manifest.js')));
    for (const file of (await readdir(packs)).filter(name => name.endsWith('.json'))) if (parseManifest(JSON.parse(await readFile(join(packs, file), 'utf8')), file).kind !== 'site-pack') throw new Error(`${file} is no site pack.`);
    const added = await copyTree(packs, join(target, 'site-packs'), { filter: name => name.endsWith('.json') });
    if (!added) throw new Error(`${packs} holds no site pack (*.json).`);
    files += added;
  }
  const electron = join(target, 'node_modules', 'electron');
  files += await copyTree(join(modules, 'electron', 'dist'), join(electron, 'dist'));
  for (const file of ['package.json', 'path.txt', 'index.js']) { await copyFile(join(modules, 'electron', file), join(electron, file)); files++; }
  await nameExecutable(join(electron, 'dist', 'electron.exe'), version, join(here, 'src/app/icon.ico'));
  return { version, files };
}

async function compiler() {
  const { getMakeNsisPath } = await import(pathToFileURL(join(dirname(require.resolve('app-builder-lib/package.json')), 'out/toolsets/windows.js')));
  return await getMakeNsisPath('1.2.1');
}

/** Turns a payload folder into a setup program. `work` is a folder for what the compiler reads beside it. */
export async function compileSetup({ payload, version, target, work, quick = false }) {
  await writeFile(join(work, 'texts.nsh'), textTables(JSON.parse(await readFile(join(here, 'installer/texts.json'), 'utf8'))));
  const { path, env } = await compiler();
  const defines = { VERSION: version.split('-')[0], PAYLOAD: payload, ICON: join(here, 'src/app/icon.ico'), TEXTS: join(work, 'texts.nsh'), OUT: target, ...(quick ? { QUICK: '1' } : {}) };
  const flag = process.platform === 'win32' ? '/' : '-';
  const args = [`${flag}V2`, `${flag}WX`, `${flag}INPUTCHARSET`, 'UTF8', ...Object.entries(defines).map(([name, value]) => `${flag}D${name}=${value}`), join(here, 'installer/waymark.nsi')];
  const { stdout, stderr } = await promisify(execFile)(path, args, { env: { ...process.env, ...env }, maxBuffer: 1 << 26, shell: path.endsWith('.cmd') }).catch(error => { throw new Error(`makensis: ${error.stdout || error.stderr || error.message}`); });
  if (stdout.trim() || stderr.trim()) console.log((stdout + stderr).trim());
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: 'string' }, quick: { type: 'boolean' }, packs: { type: 'string' } } });
  const release = resolve(positionals[0] ?? here), out = resolve(values.out ?? 'dist-installer'), work = await mkdtemp(join(tmpdir(), 'waymark-installer-'));
  try {
    const payload = join(work, 'app'), { version, files } = await preparePayload(release, payload, values.packs && resolve(values.packs));
    console.log(`Waymark ${version}: ${files} files`);
    await mkdir(out, { recursive: true });
    const target = join(out, `Waymark-Setup-${version}.exe`);
    await compileSetup({ payload, version, target, work, quick: values.quick });
    const { size } = await stat(target), hash = await digest(target);
    await writeFile(join(out, `Waymark-Setup-${version}.files.txt`), `${hash}  Waymark-Setup-${version}.exe\n${await listed(payload)}`);
    console.log(`${target}\n${(size / 1e6).toFixed(1)} MB, sha256 ${hash}`);
  } finally { await rm(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
