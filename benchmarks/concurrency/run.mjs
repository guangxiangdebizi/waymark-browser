// npm run bench:concurrency -- matrix|longrun|faults ...   (benchmarks/concurrency/README.md)
import { register } from 'tsx/esm/api';

register();
const [mode = 'matrix', ...rest] = process.argv.slice(2), modes = { matrix: './matrix.ts', longrun: './longrun.ts', faults: './faults.ts' };
if (!Object.hasOwn(modes, mode)) { console.error(`${mode} is none of ${Object.keys(modes).join(', ')}`); process.exit(2); }
const { main } = await import(modes[mode]);
process.exit(await main(rest));
