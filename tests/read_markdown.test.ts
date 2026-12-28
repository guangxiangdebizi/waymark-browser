import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { perceptionHarness, type PerceptionHarness } from './fixtures/perception.js';

// #340: read {format: "markdown"}: what a page shows, with its headings, lists, tables and code.

const MANUAL = `<title>Manual</title><body>
  <a href="#main" style="position:absolute;left:-9999px">Skip to content</a>
  <header><h1>A shop of printers</h1><nav><ul><li><a href="/a">Home</a></li><li><a href="/b">Price</a></li></ul></nav></header>
  <div role="dialog">We use cookies</div>
  <main id="main">
    <nav>You are here: Home</nav>
    <h1>Printer <br>X2<a href="#x2">&#8203;</a></h1>
    <p>It prints <b>labels</b>   and
      nothing else.</p><p style="display:none">Not for sale</p><p style="visibility:hidden">Secret</p>
    <section><h2>Price</h2>
      <table><caption>By country</caption><thead><tr><th>Country</th><th>Price</th></tr></thead><tbody><tr><td>Germany</td><td><p>129 <br>EUR</p></td></tr><tr><td>US | CA</td><td>99 USD</td></tr><tr style="display:none"><td>x</td><td>y</td></tr></tbody></table>
      <div role="heading" aria-level="3">Return</div>
      <ol start="3"><li>Pack it<ul><li>with paper</li><li></li></ul></li><li><p>Send it</p><p>by post</p></li></ol>
    </section>
    <h2>Set-up</h2>
    <pre><code>install x2
  --now</code></pre>
    <details><summary>More</summary><p>Folded away</p></details>
    <div style="display:flex"><span>Red</span><span>Blue</span></div>
    <span style="display:inline-block">Buy</span><span style="display:inline-block">now</span> <i><span style="display:inline-block">a</span><span style="display:inline-block">b</span></i>
    <p style="white-space:pre-wrap">one
two</p>
    <select><option>S</option><option selected>M</option></select>
    <shop-stars></shop-stars>
    <iframe srcdoc="<h2>Framed</h2><p>From elsewhere</p>" width="300" height="100"></iframe>
  </main>
  <footer>Imprint</footer>
  <script>customElements.define('shop-stars', class extends HTMLElement { constructor() { super(); this.attachShadow({ mode: 'open' }).innerHTML = '<h3>Opinions</h3><p>4.6 of 5</p>'; } })</script>
</body>`;
const SAID = `# Printer X2

It prints labels and nothing else.

## Price

By country
| Country | Price |
| --- | --- |
| Germany | 129 EUR |
| US \\| CA | 99 USD |

### Return

3. Pack it
  - with paper
4. Send it

  by post

## Set-up

\`\`\`
install x2
  --now
\`\`\`

More
Red
Blue
Buy now ab

one
two

M

### Opinions

4.6 of 5`;
const LAYOUT = '<title>Old</title><body><table><tr><td><table><tr><td>1.</td><td>First story</td></tr></table></td></tr></table><table><tr><td>One column</td></tr></table></body>';
const BANNER = '<title>All in a header</title><body><header><h1>Closed</h1><p>We are back in May.</p></header></body>';

let h: PerceptionHarness;
before(async () => { h = await perceptionHarness({ '/manual': MANUAL, '/layout': LAYOUT, '/banner': BANNER }); });
after(async () => { await h.close(); });

test('what a page says comes with its headings, lists, tables and code, and what it hides does not', async () => {
  const { id } = await h.open('/manual'), said = await h.runtime.read(id, undefined, 'markdown', { bare: true });
  assert.equal(said.text, SAID);
  assert.equal(said.format, 'markdown');
  assert.equal(said.note, undefined);

  const whole = await h.runtime.read(id, undefined, 'markdown');
  assert.match(whole.text, /^Skip to content\n+# A shop of printers\n\n- Home\n- Price\n/);
  assert.match(whole.text, /\nImprint\n+\[frame 1: [^\]]+\]\n## Framed\n\nFrom elsewhere$/);
  assert.deepEqual((await h.runtime.read(id, undefined, 'markdown', { grep: '/^#{1,6} /' })).text.split('\n').map(line => line.replace(/^\d+: /, '')), ['# A shop of printers', '# Printer X2', '## Price', '### Return', '## Set-up', '### Opinions', '## Framed']);
});

test('a table that only lays out a page is no table, and a page that is all header is read whole', async () => {
  const { id } = await h.open('/layout');
  assert.equal((await h.runtime.read(id, undefined, 'markdown')).text, '| 1. | First story |\n| --- | --- |\n\nOne column');
  const { id: banner } = await h.open('/banner');
  assert.equal((await h.runtime.read(banner, undefined, 'markdown', { bare: true })).text, '# Closed\n\nWe are back in May.');
});

test('a list that is gone through to its end is plain text, and says so', async () => {
  const { id } = await h.open('/manual'), reply = await h.runtime.read(id, undefined, 'markdown', { whole: true });
  assert.equal(reply.format, 'text');
  assert.match(reply.note!, /whole gathers plain text/);
  assert.match((await h.runtime.read(id)).text, /^Skip to content\n/, 'the plain text is what it was');
});
