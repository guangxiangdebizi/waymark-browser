import assert from 'node:assert/strict';
import test from 'node:test';
import { perceptionHarness } from './fixtures/perception.js';

test('#165: the Page line of a snapshot has no invisible run in front; the structured title is exact', async () => {
  const prefix = '\u200B'.repeat(9) + '\u2063'.repeat(10) + '\uFEFF'.repeat(8), kept = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} Family';
  const h = await perceptionHarness({ '/odd': `<title>${prefix}Docs</title><body><button>Go</button></body>`, '/emoji': `<title>${kept}</title><body><button>Go</button></body>` });
  try {
    const odd = await h.open('/odd'), snapshot = await h.runtime.snapshot(odd.id);
    assert.equal(snapshot.text.split('\n')[0], 'Page: Docs');
    assert.equal(snapshot.title, `${prefix}Docs`);
    assert.equal((await h.runtime.snapshot((await h.open('/emoji')).id)).text.split('\n')[0], `Page: ${kept}`);
  } finally { await h.close(); }
});
