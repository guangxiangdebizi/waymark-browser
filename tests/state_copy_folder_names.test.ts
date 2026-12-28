import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { copyState, putBack } from '../src/core/state/copies.js';
import type { StateEntry, StatePlaces } from '../src/core/state/registry.js';
import { removeDir } from './fixtures/removeDir.js';

const registry: StateEntry[] = [{ id: 'secrets', title: 'Keys', area: 'data', files: ['secrets'], keep: 'must', format: 1 }];
const places = (data: string) => ({ data, records: data, tasks: data, audit: data, skills: data, downloads: data, settingsFile: join(data, 'settings.json'), profiles: {} }) as StatePlaces;

test('what people would miss is copied and put back below a folder whose name is not in ASCII, such as the one of a user', t => {
  const root = mkdtempSync(join(tmpdir(), 'wm-copies-')), data = join(root, '张三 é', 'data'), key = join(data, 'secrets', 'keys', 'a.json');
  t.after(() => removeDir(root));
  mkdirSync(join(data, 'secrets', 'keys'), { recursive: true });
  writeFileSync(key, 'one');
  // A skill that somebody linked in instead of copying it.
  mkdirSync(join(root, 'elsewhere'));
  writeFileSync(join(root, 'elsewhere', 'SKILL.md'), 'skill');
  symlinkSync(join(root, 'elsewhere'), join(data, 'secrets', 'linked'), 'junction');
  if (process.env.WAYMARK_TEST_COPY !== 'inside') {
    // Node 22 on Windows does not throw here, it ends the process. A process of its own keeps the other tests alive.
    const { WAYMARK_TEST_COPY: _, NODE_TEST_CONTEXT: __, ...env } = process.env;
    const inside = spawnSync(process.execPath, [...process.execArgv, import.meta.filename], { env: { ...env, WAYMARK_TEST_COPY: 'inside' }, encoding: 'utf8' });
    assert.equal(inside.status, 0, inside.stdout + inside.stderr);
    return;
  }
  const name = copyState(places(data), registry, '0.1.0', '0.2.0', [], new Date());
  writeFileSync(key, 'two');
  assert.equal(putBack(places(data), name), 1);
  assert.equal(readFileSync(key, 'utf8'), 'one');
  rmSync(join(data, 'secrets'), { recursive: true });
  putBack(places(data), name);
  assert.equal(readFileSync(key, 'utf8'), 'one');
  assert.equal(readFileSync(join(data, 'secrets', 'linked', 'SKILL.md'), 'utf8'), 'skill');
});
