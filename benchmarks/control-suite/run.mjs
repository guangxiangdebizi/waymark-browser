// node benchmarks/control-suite/run.mjs [--repeat 3] [--rounds 2] [--only id,id] [--headed] [--no-biometrics] [--out folder]
import { register } from 'tsx/esm/api';

register();
const { main } = await import('./main.ts');
process.exit(await main(process.argv.slice(2)));
