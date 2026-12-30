// npm run bench:challenge -- [--only classifier,solvers,takeover] [--samples 300] [--kinds text_image,slider,click_sequence] [--templates 25] [--rounds 5] [--seed TEXT] [--python PATH] [--part 1/3] [--headed] [--out FOLDER] [--write-baseline]
import { register } from 'tsx/esm/api';

register();
const { main } = await import('./main.ts');
process.exit(await main(process.argv.slice(2)));
