// The unit tests on a shared CI runner: one part of the suite, then every file that failed once more, alone.
// Many tests start real browsers and measure time, and a runner that does several things at once misses a deadline now
// and then. A file that fails alone as well fails the job; one that only failed in company is named as a warning.
//   node scripts/ci-unit.mjs <part>/<parts>
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const part = process.argv[2] ?? '1/1', folder = mkdtempSync(join(tmpdir(), 'waymark-ci-')), list = join(folder, 'failed.txt');
const run = (...args) => spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-reporter=tap', '--test-reporter-destination=stdout', ...args], { stdio: 'inherit' }).status ?? 1;
const failed = () => existsSync(list) ? [...new Set(readFileSync(list, 'utf8').split('\n').filter(Boolean))] : [];

let status = run('--test-reporter=./scripts/failed-files-reporter.mjs', `--test-reporter-destination=${list}`, '--test-concurrency=2', `--test-shard=${part}`, 'tests/*.test.ts');
const files = failed().map(file => relative(process.cwd(), file));
if (status !== 0 && files.length) {
  console.log(`\nOnce more, each alone: ${files.join(', ')}`);
  status = run('--test-concurrency=1', ...files);
  if (status === 0) console.log(`::warning title=Passed only when run alone::${files.join(', ')}`);
}
rmSync(folder, { recursive: true, force: true });
process.exit(status);
