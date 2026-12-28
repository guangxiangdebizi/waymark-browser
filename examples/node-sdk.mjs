// Install Waymark with pip or pipx, run `waymark setup` and `waymark start`.
// From the repository root, run
//   node examples/node-sdk.mjs https://en.wikipedia.org/wiki/Cat "Felis catus"
import { PausedError, StaleRefError, WaymarkClient } from '../npm/sdk/index.mjs';

const [url = 'https://example.com', words = 'Example'] = process.argv.slice(2);
// From Node.js 24 on, `await using waymark = …` closes the connection by itself.
const waymark = new WaymarkClient({ agent: 'node-example', session: 'node-example' });
const tab = await waymark.open(url);
try {
  // Only the lines that match come back, whatever the length of the page.
  const { outcome, text } = await waymark.read({ page: tab.id, grep: words });
  console.log(outcome === 'content' ? text || `No line with "${words}"` : `Not readable: ${outcome}`);

  // The first link, by the ref the snapshot gave it.
  const { id, refs = {} } = await waymark.snapshot({ page: tab.id });
  const link = Object.values(refs).find(item => ['a', 'link'].includes(item.role));
  if (link) {
    const { outcome: became } = await waymark.act({ page: tab.id, kind: 'hover', ref: link.ref, ifSnapshot: id });
    console.log(`Pointed at "${link.name}": ${became}`);
  }
} catch (error) {
  // `hint` says what to do next.
  if (!(error instanceof PausedError || error instanceof StaleRefError)) throw error;
  console.log(`${error.code}: ${error.hint}`);
} finally {
  await waymark.closeTab(tab.id);
  await waymark.close();
}
