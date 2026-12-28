import { readFileSync } from 'node:fs';
import { ZodError } from 'zod';
import { replay } from '../schedules/replay.js';

/**
 * For `waymark schedules replay` (#136): node dist/app/replay.js [fixture.json | -] [visits a day]
 * Compares the ways to choose the next page. No browser, no network, nothing stored.
 */
const [file = '-', visits] = process.argv.slice(2);
try {
  const fixture = { ...JSON.parse(readFileSync(file === '-' ? 0 : file, 'utf8').replace(/^\uFEFF/, '')), ...(visits ? { visitsPerDay: Number(visits) } : {}) };
  console.log(JSON.stringify({ ways: replay(fixture) }));
} catch (error) {
  const said = error instanceof ZodError ? error.issues.map(({ path, message }) => `${path.join('.') || 'fixture'}: ${message}`).join('; ') : (error as Error).message;
  console.log(JSON.stringify({ error: said }));
  process.exitCode = 1;
}
