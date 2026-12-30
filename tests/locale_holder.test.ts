import assert from 'node:assert/strict';
import test from 'node:test';
import { LocaleHolder } from '../src/browser/persona/localeHolder.js';

// #509: what Chrome does with the locale of a renderer process (LocaleController and InspectorEmulationAgent of Chromium).
class Renderer {
  locale = '';
  private readonly said = new Map<string, string>();
  /** A page says it, or takes back what it has said. */
  tell(page: string, locale = ''): void {
    if (!this.said.get(page) && this.locale) throw new Error('Another locale override is already in effect');
    this.locale = locale;
    this.said.set(page, locale);
  }
  /** The page goes on elsewhere and takes along what it has said. */
  leave(page: string): string { const own = this.said.get(page) ?? ''; if (own) this.locale = ''; this.said.delete(page); return own; }
}

test('whoever is in use takes the locale along to another process, and nobody is asked twice', async () => {
  const renderer = new Renderer(), told: string[] = [];
  const holder: LocaleHolder<string> = new LocaleHolder(async (page, locale) => { told.push(`${page} ${locale ?? 'lets go'}`); renderer.tell(page, locale); holder.took(page, locale); });
  const settled = () => new Promise<void>(done => { setImmediate(done); });
  renderer.tell('shop', 'ja-JP');
  holder.took('shop', 'ja-JP');
  assert.throws(() => renderer.tell('opened', 'ja-JP'), /already in effect/, 'the fault: the new tab has said nothing');

  holder.give('opened', 'ja-JP', ['shop', 'opened']);
  await settled();
  assert.deepEqual(told.splice(0), ['shop lets go', 'opened ja-JP']);
  assert.equal(renderer.locale, 'ja-JP', 'both pages show it');
  holder.give('opened', 'ja-JP', ['shop']);
  assert.deepEqual(told, [], 'it has it');

  holder.give('shop', 'ja-JP', ['opened']);
  await settled();
  assert.deepEqual(told.splice(0), ['opened lets go', 'shop ja-JP']);
  assert.equal(renderer.leave('shop'), 'ja-JP', 'the page that was used last goes on with it');
  holder.gone('shop');
  holder.give('opened', 'ja-JP', []);
  assert.deepEqual(told, [], 'nobody is in the way; the restore of whoever stays is the business of targetOwners');
});

test('a profile that leaves the locale of the computer takes nothing from anybody', () => {
  const holder = new LocaleHolder<string>(async () => { throw new Error('nothing is said'); });
  holder.took('shop', 'ja-JP');
  holder.give('opened', undefined, ['shop']);
  assert.equal(holder.freeFor('shop', ['opened']), false);
});
