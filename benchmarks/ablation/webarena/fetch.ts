import { fetchPinnedManifest } from './pin.js';

/**
 * CLI: caches the pinned WebArena test.raw.json (outside the repository) after checking its SHA-256.
 *   npx tsx benchmarks/ablation/webarena/fetch.ts              # download from the pinned commit
 *   npx tsx benchmarks/ablation/webarena/fetch.ts --from <file> # take a local copy (checked the same way)
 */
const args = process.argv.slice(2);
const fromAt = args.indexOf('--from');
fetchPinnedManifest(fromAt >= 0 ? { from: args[fromAt + 1] } : {}).then(
  result => console.log(JSON.stringify(result)),
  err => { console.error(String((err as Error).message)); process.exitCode = 1; }
);
