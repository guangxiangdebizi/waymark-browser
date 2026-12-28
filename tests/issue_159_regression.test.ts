import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AuditLog } from '../src/audit/AuditLog.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { closedMessage, missingPageError, replacedNote, type Tombstone } from '../src/browser/PageRef.js';
import { createCapabilities } from '../src/capabilities/local.js';
import { loadConfig } from '../src/config.js';
import type { WaymarkError } from '../src/errors.js';
import { removeDir } from './fixtures/removeDir.js';

// The counts recorded in the issue; the order there is not known.
const PREFIX = Object.entries({ 0x200B: 9, 0x200C: 7, 0x200D: 9, 0x202C: 7, 0x2061: 10, 0x2062: 10, 0x2063: 10, 0xFEFF: 8 })
  .map(([code, count]) => String.fromCodePoint(Number(code)).repeat(count)).join('');
const tomb = (lastTitle?: string): Tombstone => ({ page: 14, closedAt: '2026-12-16T04:07:00.000Z', closedBy: { kind: 'page' }, lastUrl: 'https://docs.example/d/1', lastTitle });
const now = Date.parse('2026-12-16T04:08:00.000Z');
/** The title a message quotes, by its code points: what a screen shows proves nothing here. */
const quoted = (message: string) => { const match = /it showed ("(?:[^"\\]|\\.)*")/.exec(message); return match ? JSON.parse(match[1]) as string : undefined; };
const codes = (text: string | undefined) => text === undefined ? undefined : [...text].map(char => char.codePointAt(0)!.toString(16));

test('#159: a closed-page message quotes the title without its invisible prefix; the structured title is exact', () => {
  assert.equal(PREFIX.length, 70);
  for (const prefix of [PREFIX, '\u200B'.repeat(12), '\uFEFF', ' \u200B \u2063 ']) {
    const title = `${prefix}Title`;
    assert.deepEqual(codes(quoted(closedMessage(tomb(title), now))), codes('Title'));
    assert.deepEqual(codes(quoted(replacedNote(tomb(title), 14, 15))), codes('Title'));
    const error = missingPageError(14, tomb(title), undefined, []);
    assert.deepEqual(codes(quoted(error.message)), codes('Title'));
    assert.equal(error.data.lastTitle, title);
    assert.equal(error.data.page, 14);
  }
  assert.equal(closedMessage(tomb('Title'), now), 'Unknown or closed page: 14. Tab 14 was closed by the page itself (window.close) 60 s ago; it showed "Title" (https://docs.example/d/1).');
});

test('#159: what belongs to a title stays: emoji sequences, right-to-left and mixed text, combining marks', () => {
  const titles = {
    family: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} Family', flag: '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F} England', heart: '\u2764\uFE0F Heart',
    hebrew: '\u200F\u05E9\u05DC\u05D5\u05DD (Hello)', isolated: '\u2067\u0645\u0631\u062D\u0628\u0627\u2069 Waymark', persian: '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645',
    arabicNumberSign: '\u0600\u0661\u0662', combining: 'e\u0301te\u0301 na\u0308chster', devanagari: '\u0915\u094D\u200D\u0937', inside: 'One\u200Btwo', spaced: ' Title', quotes: 'Say "hi" \\ bye'
  };
  for (const [name, title] of Object.entries(titles)) {
    assert.deepEqual(codes(quoted(closedMessage(tomb(title), now))), codes(title), name);
    // The same title behind the recorded prefix loses the prefix, and one direction mark that was part of the run.
    assert.deepEqual(codes(quoted(closedMessage(tomb(PREFIX + title), now))), codes(title.replace(/^[\u200F\u2067 ]/, '')), `${name} behind the prefix`);
  }
});

test('#159: a title with nothing to see is left out, and a long one ends between characters', () => {
  for (const title of [PREFIX, '\u200B', '', undefined]) {
    const message = closedMessage(tomb(title), now);
    assert.match(message, /; it showed https:\/\/docs\.example\/d\/1\.$/);
    assert.doesNotMatch(message, /[\p{Cf}]/u);
  }
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', accented = 'e\u0301';
  assert.deepEqual(codes(quoted(closedMessage(tomb(accented.repeat(121)), now))), codes(`${accented.repeat(120)}…`));
  assert.equal(quoted(closedMessage(tomb(accented.repeat(120)), now)), accented.repeat(120));
  const families = quoted(closedMessage(tomb(family.repeat(500)), now))!;
  assert.match(families, new RegExp(`^(?:${family})+…$`, 'u'));
  assert.ok(families.length <= 601);
  assert.ok(closedMessage(tomb(`A${'\u0301'.repeat(100_000)}`), now).length < 1000, 'one letter under endless marks');
});

test('#159: navigate and snapshot of a closed tab give the readable title, and keep the exact one beside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wm-159-'));
  const server = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><title>${PREFIX}Title</title><p>Document</p>`); });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const config = { ...loadConfig('server', { quiet: true }) };
  Object.assign(config.browser, { headless: true, userDataDir: join(dir, 'profile'), restoreWorkspace: false, settleMs: 20 });
  config.browser.ambientMouse.enabled = false;
  config.settingsFile = join(dir, 'settings.json');
  config.audit.directory = join(dir, 'audit');
  config.audit.captureScreenshots = false;
  config.challenge.ocrPrewarm = 'off';
  config.network = { ...config.network, checkEgress: false } as typeof config.network;
  const runtime = new BrowserRuntime(config, new AuditLog(config.audit.directory), await createCapabilities(config));
  const as = <T>(session: string, work: () => Promise<T>) => runAs({ agent: session, source: 'declared', transport: 'mcp', session } as Actor, work);
  try {
    const { id } = await as('one', () => runtime.tabs('new', undefined, `http://127.0.0.1:${(server.address() as { port: number }).port}/`)) as { id: number };
    await as('one', () => runtime.tabs('close', id));
    for (const [name, call] of Object.entries({ snapshot: () => runtime.snapshot(id), reload: () => runtime.navigateAction(id, 'reload') })) {
      const error = await as('one', call).then(() => assert.fail(`${name} did not fail`), error => error as WaymarkError);
      assert.equal(error.code, 'PAGE_CLOSED', name);
      assert.deepEqual(codes(quoted(error.message)), codes('Title'), name);
      assert.deepEqual([error.data.page, error.data.lastTitle], [id, `${PREFIX}Title`], name);
    }
  } finally {
    await runtime.close();
    server.closeAllConnections();
    server.close();
    try { removeDir(dir); } catch { /* files may still be held */ }
  }
});
