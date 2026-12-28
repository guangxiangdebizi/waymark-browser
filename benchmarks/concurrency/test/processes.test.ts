import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { processTree } from '../processes.js';

test('Linux reads private pages and descriptors only within the selected process tree', { skip: process.platform !== 'linux' }, async t => {
  // A grandchild before its parent, a process that exits between reads and a separate tree.
  const parents: Record<string, number> = { 1: 0, 2: 1, 3: 8, 4: 1, 6: 5, 8: 5, 5: 1, 9: 6 };
  const measured: number[] = [], descriptors: number[] = [];
  t.mock.method(fs, 'readdirSync', (path: string) => {
    if (path === '/proc') return ['self', ...Object.keys(parents)];
    const pid = Number(path.split('/')[2]);
    descriptors.push(pid);
    return ['0', '1'];
  });
  t.mock.method(fs, 'readFileSync', (path: string) => {
    const [, , pid, file] = path.split('/');
    if (file === 'stat') return `${pid} (test ) app) R ${parents[pid]} 0 0`;
    measured.push(Number(pid));
    if (pid === '6') throw new Error('process has exited');
    return 'Private_Dirty:   768 kB\nPrivate_Clean: 256 kB\nShared_Clean: 8192 kB\n';
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  assert.deepEqual(await processTree(5), { processes: 3, pids: [3, 5, 8], privateMb: 3, handles: 6 });
  assert.deepEqual(measured.sort(), [3, 5, 6, 8]);
  assert.deepEqual(descriptors.sort(), [3, 5, 8]);
  measured.length = 0;
  assert.equal(await processTree(42), undefined);
  assert.deepEqual(measured, []);
});
