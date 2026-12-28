// What the packages that ship with Waymark were in a release: `node scripts/shipped-packages.mjs v0.40.2` writes it to
// tests/fixtures/shippedPackages.json. An installed copy gives way to ours only when ours has a higher version
// (src/ecosystem/plaza/registry.ts, behind), so one that changed and kept its number never reaches whoever installed it.
// tests/shipped_packages.test.ts holds every later change against this file.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const FOLDERS = ['src/core/plaza/packs', 'src/core/plaza/recipes'];
/** Version and content apart: the content is what the manifest says without its version. */
export function mark(text) {
  const { version, ...rest } = JSON.parse(text);
  return { version, content: createHash('sha256').update(JSON.stringify(rest)).digest('hex').slice(0, 16) };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const tag = process.argv[2], git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (!/^v\d+\.\d+\.\d+$/.test(tag ?? '')) { console.error('usage: node scripts/shipped-packages.mjs v0.40.2'); process.exit(2); }
  const files = git('ls-tree', '-r', '--name-only', tag, ...FOLDERS).split('\n').filter(file => file.endsWith('.json')).sort();
  const packages = Object.fromEntries(files.map(file => { const text = git('show', `${tag}:${file}`); return [JSON.parse(text).id, mark(text)]; }));
  writeFileSync('tests/fixtures/shippedPackages.json', JSON.stringify({ release: tag.slice(1), packages }, null, 1) + '\n');
  console.log(`${files.length} packages of ${tag}`);
}
