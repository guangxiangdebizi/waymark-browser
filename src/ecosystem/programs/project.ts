import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';

/** Other people's packages lie here, and what the project itself has made or fetched. */
const NOT_ITS_OWN = /^(?:\..*|venv|env|node_modules|site-packages|__pycache__|build|dist)$/i;
/** Somebody waits for the answer. In a folder with ten thousand others it takes longer than it is worth. */
const PATIENCE_MS = 2000, AT_ONCE = 50;
const isThere = async (path: string): Promise<boolean> => { try { await stat(path); return true; } catch { return false; } };
/** The home folder, those in it, such as Desktop and Downloads, and a drive hold many projects and are none. */
const holdsMany = (folder: string): boolean => folder === parse(folder).root || [folder, dirname(folder)].includes(homedir()) || folder === dirname(homedir());

/** The folder of a script and up to three above it, as the search for its Python goes (interpreter.ts): no further than its repository. */
async function foldersOf(script: string): Promise<string[]> {
  const folders = [dirname(resolve(script))];
  while (folders.length < 4 && !holdsMany(dirname(folders.at(-1)!)) && !holdsMany(folders.at(-1)!) && !await isThere(join(folders.at(-1)!, '.git'))) folders.push(dirname(folders.at(-1)!));
  return folders;
}

/**
 * Which of these modules lie in the project of a script: in one of its folders, or in a folder of those. A script that runs
 * well reaches them by a path of its own, and a package of the same name on the web is somebody else's (#444).
 */
export async function ownModules(script: string, names: string[], patience = PATIENCE_MS): Promise<Set<string>> {
  const found = new Set<string>(), until = Date.now() + patience, folders = await foldersOf(script);
  const look = async (folder: string) => { for (const name of names) if (!found.has(name) && (await isThere(join(folder, `${name}.py`)) || await isThere(join(folder, name)))) found.add(name); };
  for (const folder of folders) await look(folder);
  for (const folder of folders) {
    // Beside a script that lies on the desktop lie other projects, not parts of it.
    const below = holdsMany(folder) ? [] : (await readdir(folder, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory() && !NOT_ITS_OWN.test(entry.name));
    for (let at = 0; at < below.length && found.size < names.length && Date.now() < until; at += AT_ONCE) await Promise.all(below.slice(at, at + AT_ONCE).map(({ name }) => look(join(folder, name))));
  }
  return found;
}
