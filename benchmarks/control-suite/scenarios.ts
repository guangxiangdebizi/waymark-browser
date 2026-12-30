import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrowserRuntime } from '../../src/browser/BrowserRuntime.js';
import type { ActInput } from '../../src/browser/session/RuntimeState.js';
import { REPORT, SLOW_MS, type Fixture } from './fixture.js';

/** What an agent has: the snapshot with its refs, and the tools. `done` is the page's own record. */
export interface Hands {
  runtime: BrowserRuntime;
  fixture: Fixture;
  folder: string;
  open(path: string): Promise<number>;
  refs(page: number): Promise<Record<string, { ref: string; name: string; role: string }>>;
  act(input: ActInput & { page: number }): Promise<Record<string, any>>;
  done(page: number): Promise<unknown[]>;
}
export interface Scenario { id: string; title: string; run(hands: Hands): Promise<true | string> }

const named = (refs: Awaited<ReturnType<Hands['refs']>>, name: string) => {
  const found = Object.values(refs).filter(item => item.name === name);
  if (found.length !== 1) throw new Error(`${found.length} elements in the snapshot are named "${name}": ${Object.values(refs).map(item => item.name).join(', ')}`);
  return found[0].ref;
};
const same = (seen: unknown, wanted: unknown): true | string => JSON.stringify(seen) === JSON.stringify(wanted) || `the page has ${JSON.stringify(seen)} and not ${JSON.stringify(wanted)}`;
const until = async (check: () => boolean | Promise<boolean>, ms = 4000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise(done => setTimeout(done, 50))) if (await check()) return true; return false; };

export const SCENARIOS: readonly Scenario[] = [
  { id: 'cross-site-frame', title: 'Fill and send a form in a frame of another site', async run({ open, refs, act, fixture }) {
    const page = await open('/frame'), found = await refs(page);
    await act({ page, kind: 'fill', fields: [{ ref: named(found, 'Holder'), value: 'Ada Byron' }] });
    await act({ page, kind: 'click', ref: named(found, 'Pay now') });
    await until(() => fixture.received.length > 0);
    return same(fixture.received.splice(0), [{ path: '/receive/frame', body: 'Ada Byron' }]);
  } },
  { id: 'nested-shadow', title: 'Fill and save inside two levels of shadow DOM', async run({ open, refs, act, done }) {
    const page = await open('/shadow'), found = await refs(page);
    await act({ page, kind: 'fill', fields: [{ ref: named(found, 'City'), value: 'Lyon' }] });
    await act({ page, kind: 'click', ref: named(found, 'Save city') });
    return same(await done(page), ['Lyon']);
  } },
  { id: 'hidden-file-input', title: 'Give two files to a hidden file input behind a button', async run({ open, refs, runtime, done, folder }) {
    const page = await open('/upload'), files = ['one.txt', 'two.txt'].map(name => join(folder, name));
    for (const [i, file] of files.entries()) writeFileSync(file, `content ${i}`);
    await runtime.upload(page, named(await refs(page), 'Choose files'), files);
    await until(async () => (await done(page)).length === 2);
    return same(await done(page), ['one.txt:content 0', 'two.txt:content 1']);
  } },
  { id: 'dialogs', title: 'Go on after an alert, and answer a confirm without agreeing to it', async run({ open, refs, act, done }) {
    const page = await open('/dialogs');
    // An alert nobody had reckoned with ends the act and is told; the page goes on.
    const told = await act({ page, kind: 'click', ref: named(await refs(page), 'Save record') }).then(() => 'nothing', error => (error as { code?: string }).code);
    if (told !== 'UNEXPECTED_DIALOG') return `the alert was told as ${told}`;
    await act({ page, kind: 'click', ref: named(await refs(page), 'Delete record'), onDialog: 'dismiss' });
    return same(await done(page), ['after alert', 'answer false']);
  } },
  { id: 'popup', title: 'Go on in a window that a click opened, and back', async run({ open, refs, act, done }) {
    const page = await open('/popup'), clicked = await act({ page, kind: 'click', ref: named(await refs(page), 'Open payment') });
    const inside = clicked.opened?.[0]?.id as number | undefined;
    if (!inside) return 'the act did not name the window it opened';
    const found = await refs(inside);
    await act({ page: inside, kind: 'fill', fields: [{ ref: named(found, 'Amount'), value: '12' }] });
    await act({ page: inside, kind: 'click', ref: named(found, 'Confirm payment') });
    return same(await done(page), ['paid 12']);
  } },
  { id: 'http-download', title: 'Download a file behind a link', async run({ open, refs, runtime }) {
    const page = await open('/download'), saved = await runtime.download(page, { ref: named(await refs(page), 'Monthly report') });
    const text = Buffer.from(((await runtime.readDownload(saved.id)) as { base64: string }).base64, 'base64').toString();
    return same(text, REPORT);
  } },
  { id: 'blob-download', title: 'Keep a file that the page made itself', async run({ open, refs, act, done, runtime }) {
    const page = await open('/blob');
    await act({ page, kind: 'click', ref: named(await refs(page), 'Export table') });
    if ((await done(page)).length !== 1) return 'the button was not clicked';
    const saved = async () => (await runtime.listDownloads()).find(item => item.name === 'table.csv' && item.status === 'saved');
    if (!await until(async () => Boolean(await saved()))) return 'the file did not reach the downloads';
    return same(Buffer.from(((await runtime.readDownload((await saved())!.id)) as { base64: string }).base64, 'base64').toString(), REPORT);
  } },
  { id: 'rich-text', title: 'Write two paragraphs into a rich text editor', async run({ open, refs, act, done }) {
    const page = await open('/editor'), found = await refs(page), text = 'First line, with a comma.\nSecond line: 42 €';
    await act({ page, kind: 'type', ref: named(found, 'Text'), value: text });
    await act({ page, kind: 'click', ref: named(found, 'Publish') });
    return same((await done(page)).map(item => String(item).replace(/\n+/g, '\n')), [text]);
  } },
  { id: 'canvas', title: 'Click a marker drawn on a canvas', async run({ open, runtime, act, done }) {
    const page = await open('/canvas'), box = await (await runtime.getPage(page)).evaluate(() => { const r = document.querySelector('canvas')!.getBoundingClientRect(); return { x: r.x + 1, y: r.y + 1 }; });
    await act({ page, kind: 'click', at: { x: box.x + 440, y: box.y + 200 } });
    return same(await done(page), ['marker']);
  } },
  { id: 'stale-ref', title: 'Hit the same person after the list was drawn anew', async run({ open, refs, act, done, runtime }) {
    const page = await open('/stale'), ref = named(await refs(page), 'Approve Ada');
    await (await runtime.getPage(page)).evaluate(() => (window as unknown as { advance(): void }).advance());
    // Refusing the old ref is right, hitting somebody else is not.
    await act({ page, kind: 'click', ref }).catch(() => act({ page, kind: 'click', find: { role: 'button', name: 'Approve Ada' } }));
    return same(await done(page), ['Ada']);
  } },
  { id: 'slow-page', title: `Work on a page whose last picture takes ${SLOW_MS / 1000} s`, async run({ open, refs, act, done }) {
    const from = Date.now(), page = await open('/slow');
    await act({ page, kind: 'click', ref: named(await refs(page), 'Open archive') });
    const seen = same(await done(page), ['opened']), took = Date.now() - from;
    return seen === true ? took < SLOW_MS || `it waited for the picture: ${took} ms` : seen;
  } },
  { id: 'slow-answer', title: `Work on a page whose server answers after ${SLOW_MS / 1000} s`, async run({ open, refs, act, done }) {
    const page = await open('/slow-answer');
    await act({ page, kind: 'click', ref: named(await refs(page), 'Open archive') });
    return same(await done(page), ['opened']);
  } },
  { id: 'html5-drag', title: 'Drag a card to a lane (HTML5 drag and drop)', async run({ open, refs, act, done }) {
    const page = await open('/dnd'), found = await refs(page);
    await act({ page, kind: 'drag', ref: named(found, 'Card one'), to: named(found, 'Lane done') });
    return same(await done(page), ['dropped card one']);
  } },
  { id: 'pointer-drag', title: 'Drag a handle by 220 px (pointer events)', async run({ open, refs, act, done }) {
    const page = await open('/slider');
    await act({ page, kind: 'drag', ref: named(await refs(page), 'Handle'), dx: 220, dy: 0 });
    const [value] = await done(page) as number[];
    return Math.abs(value - 220) <= 3 || `the handle stands at ${value} and not at 220`;
  } }
];
