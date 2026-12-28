import { mkdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { WaymarkError } from '../../errors.js';
import type { AppConfig } from '../../types.js';

const privateSegments = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.git']);
const privateName = /^(?:id_|\.env)|\.(?:pem|key|p12|pfx|kdbx)$/i;
const dataDirectory = (config: AppConfig) => dirname(resolve(config.settingsFile));

function inside(root: string, path: string) {
  const tail = relative(root, path);
  return tail !== '..' && !tail.startsWith('..' + sep) && !isAbsolute(tail);
}

function sensitive(path: string) {
  return privateName.test(basename(path)) ||
    path.split(sep).some(segment => privateSegments.has(segment.toLowerCase())) ||
    (process.platform === 'win32' && path.slice(parse(path).root.length).includes(':'));
}

const canonical = (path: string) => realpath(path).catch(() => undefined);
const present = (path: string | undefined): path is string => path !== undefined;

export async function prepareUploadDirectory(config: AppConfig) {
  const uploads = join(dataDirectory(config), 'uploads');
  if (config.uploads?.allowedRoots === undefined) await mkdir(uploads, { recursive: true });
  return uploads;
}

export async function uploadPaths(config: AppConfig) {
  const data = dataDirectory(config);
  const defaults = ['Downloads', 'Desktop', 'Documents', 'Pictures'].map(name => join(homedir(), name));
  const allowedRoots = [...new Set((config.uploads?.allowedRoots ?? [...defaults, join(data, 'uploads')]).map(path => resolve(path)))];
  const roots = (await Promise.all(allowedRoots.map(canonical))).filter(present);
  const audit = resolve(config.audit.directory);
  const tasks = resolve(config.taskDirectory ?? join(dirname(audit), 'tasks'));
  const localFile = config.configProvenance?.local ?? resolve('config/local.json');
  const settingsFile = resolve(config.settingsFile);
  const blocked = [
    ...['profile', 'profiles', 'audit', 'tasks', 'config', 'skills', 'secrets', 'network', 'state-backups'].map(name => join(data, name)),
    audit, tasks, join(dirname(tasks), 'skills'), resolve('config'), localFile, settingsFile,
    resolve(config.browser.userDataDir), ...Object.values(config.profiles ?? {}).flatMap(profile => profile.userDataDir ? [resolve(profile.userDataDir)] : []),
    ...(config.configProvenance?.sources ?? []).map(path => resolve(path))
  ];
  const protectedPaths = [...blocked, ...(await Promise.all(blocked.map(canonical))).filter(present)];
  const denied = () => new WaymarkError('UPLOAD_PATH_DENIED',
    `Upload path denied. Allowed roots: ${allowedRoots.join(', ') || '(none)'}. Sensitive files and Waymark data are excluded. Configure uploads.allowedRoots in ${localFile} or ${settingsFile} (runtime settings take precedence), then restart Waymark.`,
    { allowedRoots, localFile, settingsFile });
  const forbidden = (path: string) => sensitive(path) || protectedPaths.some(root => inside(root, path));
  return async (file: string, index: number) => {
    const requested = resolve(file);
    if (forbidden(requested)) throw denied();
    const path = await canonical(requested);
    if (path && !forbidden(path) && roots.some(root => inside(root, path))) return path;
    if (!path && [...allowedRoots, ...roots].some(root => inside(root, requested))) {
      throw new WaymarkError('USAGE', `Upload file ${index + 1} does not exist or is not a readable regular file.`);
    }
    throw denied();
  };
}
