import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A substitute for the docker CLI, for tests only: `node docker.mjs <state dir> --context desktop-linux <command …>`.
 * Images are state files, containers are processes of postmill.mjs that outlive the caller (so a killed run leaves its
 * containers behind, as with docker). It knows exactly the commands and flags webarena/sitePool.ts uses; anything else
 * is an error, so a changed command line fails a test. Every command line is kept in calls.jsonl.
 */

const here = dirname(fileURLToPath(import.meta.url));
const hex = n => randomBytes(n).toString('hex');
const readJson = path => JSON.parse(readFileSync(path, 'utf8'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** Adds an image with this site state; returns its id. */
export function addImage(root, state, labels = null) {
  const id = `sha256:${hex(32)}`, dir = join(root, 'images', id.slice(7));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state));
  writeFileSync(join(dir, 'image.json'), JSON.stringify({ id, labels }));
  return id;
}
export const calls = root => (existsSync(join(root, 'calls.jsonl')) ? readFileSync(join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []);
export const containers = root => (existsSync(join(root, 'containers')) ? readdirSync(join(root, 'containers')).map(n => readJson(join(root, 'containers', n, 'container.json'))) : []);
export const images = root => readdirSync(join(root, 'images')).map(n => readJson(join(root, 'images', n, 'image.json')));
/** Changes the state file of a running container's image or the fault switches of the engine (tests). */
export const setFaults = (root, faults) => writeFileSync(join(root, 'faults.json'), JSON.stringify(faults));

async function stopped(dir) {
  const running = join(dir, 'running.json');
  for (let i = 0; i < 100 && !existsSync(running); i++) await new Promise(r => setTimeout(r, 50));
  if (!existsSync(running)) return;
  const { pid, control } = readJson(running);
  if (alive(pid)) await fetch(`http://127.0.0.1:${control}/stop`, { method: 'POST' }).catch(() => undefined);
  for (let i = 0; i < 200 && alive(pid); i++) await new Promise(r => setTimeout(r, 25));
  if (alive(pid)) process.kill(pid, 'SIGKILL');
}

export async function docker(root, argv) {
  mkdirSync(join(root, 'containers'), { recursive: true });
  appendFileSync(join(root, 'calls.jsonl'), JSON.stringify(argv) + '\n');
  const faults = existsSync(join(root, 'faults.json')) ? readJson(join(root, 'faults.json')) : {};
  if (argv[0] !== '--context' || argv[1] !== 'desktop-linux') throw new Error(`context ${argv[1]}`);
  let [, , command, ...rest] = argv;
  if (command === 'image') command = `image ${rest.shift()}`;
  if (faults.fail === command) throw new Error(`Error response from daemon: ${command} failed (test fault)`);
  const container = id => { const dir = join(root, 'containers', id); if (!existsSync(dir)) throw new Error(`Error: No such container: ${id}`); return { dir, info: readJson(join(dir, 'container.json')) }; };
  const image = id => { const dir = join(root, 'images', String(id).replace(/^sha256:/, '')); if (!existsSync(dir)) throw new Error(`Error: No such image: ${id}`); return { dir, info: readJson(join(dir, 'image.json')) }; };
  /** Flags with a value, repeated or not; what is left are the positional arguments. */
  const parse = (valued, bare) => {
    const flags = {}, left = [...rest];
    while (left[0]?.startsWith('-')) {
      const flag = left.shift();
      if (valued.includes(flag)) (flags[flag] ??= []).push(left.shift()); else if (bare.includes(flag)) flags[flag] = true; else throw new Error(`unknown flag: ${flag}`);
    }
    return { flags, left };
  };
  const labelled = labels => { const [k, v] = rest[rest.indexOf('--filter') + 1].replace(/^label=/, '').split('='); return labels?.[k] === v; };
  switch (command) {
    case 'run': {
      const { flags, left } = parse(['--name', '--label', '--publish', '--mount'], ['--pull=never', '--detach']), from = image(left[0]);
      const port = /^127\.0\.0\.1:(\d+):80$/.exec(flags['--publish']?.[0] ?? '')?.[1];
      if (!port || !flags['--detach'] || !flags['--pull=never']) throw new Error('unexpected run');
      const id = hex(32), dir = join(root, 'containers', id);
      mkdirSync(dir);
      copyFileSync(join(from.dir, 'state.json'), join(dir, 'state.json'));
      if (faults.drift_frozen && from.info.labels) writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...readJson(join(dir, 'state.json')), users: [] }));
      const child = spawn(process.execPath, [join(here, 'postmill.mjs'), dir, port], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      writeFileSync(join(dir, 'container.json'), JSON.stringify({ Id: id, Name: `/${flags['--name'][0]}`, Image: from.info.id, Config: { Labels: { ...(from.info.labels ?? {}), ...Object.fromEntries(flags['--label'].map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)])) } }, Mounts: [], State: { Running: true } }));
      return id;
    }
    case 'inspect': { if (rest.slice(0, 4).join(' ') !== '--type container --format {{json .}}') throw new Error('unexpected inspect'); return JSON.stringify(container(rest[4]).info); }
    case 'exec': {
      const { flags, left } = parse(['--user', '--env'], []), { dir, info } = container(left[0]);
      if (!info.State.Running) throw new Error(`Error response from daemon: container ${left[0]} is not running`);
      if (left[1] !== 'psql' || flags['--user']?.[0] !== 'postgres' || left.at(-2) !== '-c') throw new Error('unexpected exec');
      const running = join(dir, 'running.json');
      for (let i = 0; i < 100 && !existsSync(running); i++) await new Promise(r => setTimeout(r, 50));
      const reply = await fetch(`http://127.0.0.1:${readJson(running).control}/sql`, { method: 'POST', body: left.at(-1) }), text = await reply.text();
      if (!reply.ok) throw new Error(`ERROR:  ${text}`);
      return text;
    }
    case 'stop': { const { left } = parse(['-t'], []), { dir, info } = container(left[0]); await stopped(dir); writeFileSync(join(dir, 'container.json'), JSON.stringify({ ...info, State: { Running: false } })); return left[0]; }
    case 'rm': { if (rest[0] !== '-v') throw new Error('unexpected rm'); const { dir, info } = container(rest[1]); if (info.State.Running) throw new Error('cannot remove a running container'); rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return rest[1]; }
    case 'commit': { const { flags, left } = parse(['--change'], []), { dir, info } = container(left[0]); if (info.State.Running) throw new Error('test: commit of a running container'); const m = /^LABEL ([\w.]+)=(\S+)$/.exec(flags['--change'][0]); return addImage(root, readJson(join(dir, 'state.json')), { [m[1]]: m[2] }); }
    case 'image inspect': return JSON.stringify(image(rest.at(-1)).info.labels);
    case 'image rm': { const { dir, info } = image(rest[0]); if (containers(root).some(c => c.Image === info.id)) throw new Error('conflict: image is being used'); rmSync(dir, { recursive: true, force: true }); return `Deleted: ${rest[0]}`; }
    case 'ps': return containers(root).filter(c => labelled(c.Config.Labels)).map(c => c.Id).join('\n');
    case 'image ls': return images(root).filter(i => labelled(i.labels)).map(i => i.id).join('\n');
    default: throw new Error(`docker: '${command}' is not a docker command.`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [root, ...argv] = process.argv.slice(2);
  docker(root, argv).then(out => { process.stdout.write(out ? `${out}\n` : ''); }, err => { process.stderr.write(`${err.message}\n`); process.exitCode = 1; });
}
