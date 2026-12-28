import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { compareVersions } from '../src/core/plaza/manifest.js';
// @ts-expect-error a script without types
import { FOLDERS, mark } from '../scripts/shipped-packages.mjs';

const { release, packages } = JSON.parse(readFileSync('tests/fixtures/shippedPackages.json', 'utf8')) as { release: string; packages: Record<string, { version: string; content: string }> };

test('a package that ships with Waymark and has changed since the last release has a higher version, or it never reaches who installed it', () => {
  const stale = (FOLDERS as string[]).flatMap(folder => readdirSync(folder).filter(name => name.endsWith('.json')).flatMap(name => {
    const text = readFileSync(join(folder, name), 'utf8'), { id } = JSON.parse(text) as { id: string }, now = mark(text) as { version: string; content: string }, then = packages[id];
    return then && then.content !== now.content && compareVersions(now.version, then.version) <= 0 ? [`${name}: changed, and still ${now.version}`] : [];
  }));
  assert.deepEqual(stale, []);
});

test('the list is that of the release before the one at the top of the changelog', () => {
  const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }, releases = [...readFileSync('CHANGELOG.md', 'utf8').matchAll(/^## v(\d+\.\d+\.\d+)/gm)].map(match => match[1]);
  // Between two releases the top is the one that is out; while one is prepared, it is the next.
  const before = releases[0] === version && release !== version ? releases[1] : releases[0];
  assert.equal(release, before, `run: node scripts/shipped-packages.mjs v${before}`);
});

test('no file of a package has a key twice: the later one would win without a word, as after a merge', () => {
  const twice = (FOLDERS as string[]).flatMap(folder => readdirSync(folder).filter(name => name.endsWith('.json')).flatMap(name => {
    const text = readFileSync(join(folder, name), 'utf8');
    // Written as the files are kept, with two spaces: what was dropped on reading is missing.
    return text.trim() === JSON.stringify(JSON.parse(text), null, 2) || text.replace(/\s+/g, '') === JSON.stringify(JSON.parse(text)).replace(/\s+/g, '') ? [] : [name];
  }));
  assert.deepEqual(twice, []);
});
