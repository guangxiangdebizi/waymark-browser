import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { packageHash, parseManifest, requiredPermissions } from '../src/core/plaza/manifest.js';
import { PlazaRegistry } from '../src/ecosystem/plaza/registry.js';
import type { PlazaPackage } from '../src/ecosystem/plaza/sources.js';
import { removeDir } from './fixtures/removeDir.js';

// An installed package is run from its own copy, and one that has changed on the disk is refused with "Install it again".
const person = { person: true, label: 'console' };
const offered = (manifest: object, files: Record<string, Buffer> = {}): PlazaPackage => {
  const parsed = parseManifest(manifest, 'test');
  return { manifest: parsed, files, hash: packageHash(parsed, files), source: { kind: 'builtin' } as PlazaPackage['source'] };
};
const recipe = offered({ kind: 'automation', id: 'shop.prices', version: '1.0.0', description: 'Reads prices.', automation: { format: 'recipe', effects: 'read', recipe: { origins: ['https://shop.example'], inputs: { type: 'object', properties: {} },
  phases: [{ name: 'read', effect: 'read', budgetMs: 1000, steps: [{ kind: 'navigate', url: 'https://shop.example/' }] }] } } });
const code = offered({ kind: 'capability', id: 'pacing.steady', version: '1.0.0', description: 'Waits.', permissions: [], files: ['pacer.mjs'], capability: { slot: 'pacing', provider: 'action.pacing.steady', dataEgress: 'local-only', module: 'pacer.mjs' } }, { 'pacer.mjs': Buffer.from('export default {};\n') });

test('a package whose copy was damaged works again once it is installed again', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-copy-'));
  t.after(() => removeDir(dir));
  const registry = new PlazaRegistry(dir, () => [recipe, code]);
  const install = ({ manifest, hash }: PlazaPackage) => registry.install(manifest.id, { grant: requiredPermissions(manifest), trust: hash }, person);
  const fileOf = ({ manifest: { id } }: PlazaPackage, name: string) => { const folder = join(dir, 'packages', id); return join(folder, readdirSync(folder)[0], name); };
  // The end of the first is missing after a power cut, and somebody has looked into the second one with an editor.
  for (const [item, name, damage] of [[recipe, 'waymark-package.json', (text: string) => text.slice(0, 200)], [recipe, 'waymark-package.json', (text: string) => text.replace('Reads prices.', 'Reads them.')], [code, 'pacer.mjs', (text: string) => `${text}\n// a note`]] as const) {
    install(item);
    const file = fileOf(item, name);
    writeFileSync(file, damage(readFileSync(file, 'utf8')));
    assert.throws(() => registry.load(item.manifest.id));
    install(item);
    assert.equal(registry.load(item.manifest.id).hash, item.hash);
    assert.equal(registry.look(item.manifest.id).hash, item.hash);
  }
  // One that is whole is not written again: something may be reading it.
  const file = fileOf(recipe, 'waymark-package.json'), before = statSync(file).mtimeMs;
  install(recipe);
  assert.equal(statSync(file).mtimeMs, before);
});
