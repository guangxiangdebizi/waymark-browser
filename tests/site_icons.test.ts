import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { keepOffNetwork } from '../src/app/accessHooks.js';
import { browsersIcon, shownIcon } from '../src/browser/siteIcon.js';
import { removeDir } from './fixtures/removeDir.js';

// #508: the tab strip shows icons that Waymark has, and its own pages ask the network for nothing.
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

test('an icon is known by what it shows, and an answer that is no picture is none', () => {
  const icon = shownIcon('image/png', Buffer.from('one'))!;
  assert.match(icon.address, /^waymark-icon:\/\/site\/[0-9a-f]{24}$/);
  assert.equal(shownIcon('image/png', Buffer.from('one'))!.address, icon.address);
  assert.notEqual(shownIcon('image/png', Buffer.from('two'))!.address, icon.address);
  assert.equal(shownIcon('', Buffer.from('one'))!.type, 'image/x-icon', 'a server that does not say what it sends');
  for (const [type, body] of [['text/html; charset=utf-8', '<p>Not found'], ['application/json', '{}'], ['image/png', '']]) assert.equal(shownIcon(type, Buffer.from(body)), undefined, type);
});

test('the icon comes out of the file of a browser that is running and holds it', async t => {
  const home = mkdtempSync(join(tmpdir(), 'wm-icons-'));
  t.after(() => removeDir(home));
  assert.equal(await browsersIcon(home, 'https://shop.test/'), undefined, 'a browser that has written none yet');
  mkdirSync(join(home, 'Default'));
  const file = join(home, 'Default', 'Favicons'), db = new DatabaseSync(file);
  t.after(() => { if (db.isOpen) db.close(); });
  // As Chrome 159 makes them.
  db.exec(`CREATE TABLE favicons(id INTEGER PRIMARY KEY, url LONGVARCHAR NOT NULL, icon_type INTEGER DEFAULT 1);
    CREATE TABLE favicon_bitmaps(id INTEGER PRIMARY KEY, icon_id INTEGER NOT NULL, last_updated INTEGER DEFAULT 0, image_data BLOB, width INTEGER DEFAULT 0, height INTEGER DEFAULT 0, last_requested INTEGER DEFAULT 0);
    CREATE TABLE icon_mapping(id INTEGER PRIMARY KEY, page_url LONGVARCHAR NOT NULL, icon_id INTEGER)`);
  const picture = db.prepare('INSERT INTO favicon_bitmaps(icon_id, image_data, width, height) VALUES (?, ?, ?, ?)'), page = db.prepare('INSERT INTO icon_mapping(page_url, icon_id) VALUES (?, ?)');
  for (const [icon, width, body] of [[1, 16, 'small'], [1, 32, 'right'], [1, 256, 'large'], [2, 16, 'cart'], [3, 32, 'elsewhere']] as const) picture.run(icon, Buffer.from(body), width, width);
  picture.run(4, null, 32, 32);
  for (const [url, icon] of [['https://shop.test/', 1], ['https://shop.test/cart?of=1', 2], ['https://shop.test.example/', 3], ['https://empty.test/', 4]] as const) page.run(url, icon);
  // The browser never gives its lock back.
  db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT');
  const shown = async (url: string) => (await browsersIcon(home, url))?.bytes.toString();
  assert.equal(await shown('https://shop.test/'), 'right', 'the size the strip draws');
  assert.equal(await shown('https://shop.test/cart?of=1#top'), 'cart', 'a part of the page is the page');
  assert.equal(await shown('https://shop.test/new'), 'cart', 'the last one of the site for a page it has none for yet');
  for (const url of ['https://empty.test/', 'https://other.test/', 'http://shop.test/', 'about:blank']) assert.equal(await shown(url), undefined, url);
});

test('a page of Waymark reaches the Waymarks of this computer and nothing else', () => {
  const cancelled = (host: string) => {
    let ask!: (details: { url: string }, answer: (given: { cancel: boolean }) => void) => void;
    keepOffNetwork({ webRequest: { onBeforeRequest: (listener: typeof ask) => { ask = listener; } } } as unknown as Parameters<typeof keepOffNetwork>[0], { host });
    return (url: string) => { let refused!: boolean; ask({ url }, ({ cancel }) => { refused = cancel; }); return refused; };
  };
  const home = cancelled('127.0.0.1');
  for (const url of ['http://127.0.0.1:9563/home', 'ws://127.0.0.1:9563/live', 'http://localhost:9570/', 'file:///C:/app/shell/index.html', 'data:image/png;base64,AA', 'blob:http://127.0.0.1:9563/1', 'waymark-icon://site/0', 'devtools://devtools/bundled/x.js']) assert.equal(home(url), false, url);
  for (const url of ['https://shop.test/favicon.ico', 'http://shop.test/icon.svg', 'wss://shop.test/', 'ftp://shop.test/x', 'http://192.168.1.4:9563/', 'http://127.0.0.1.shop.test/']) assert.equal(home(url), true, url);
  assert.equal(cancelled('192.168.1.4')('http://192.168.1.4:9563/home'), false, 'a server that listens on another address');
  assert.equal(cancelled('fd00::4')('http://[fd00::4]:9563/home'), false);
});
