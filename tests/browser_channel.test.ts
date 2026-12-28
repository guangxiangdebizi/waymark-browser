import assert from 'node:assert/strict';
import test from 'node:test';
import { browserChannel } from '../src/browser/browserChannel.js';
import { chromeServer } from './fixtures/chromeServer.js';
import { checkChannel } from './helpers/channelContract.js';

test('the browser keeps the contract of a channel, in a real Chrome (#201)', async () => {
  const s = await chromeServer({ '/': '<!doctype html><title>Note</title><label>Note <input id="note"></label><button>Save</button>' });
  try {
    const { id } = await s.runtime.tabs('new', undefined, `${s.site}/`) as { id: number };
    const channel = browserChannel(s.runtime);
    await checkChannel(channel, {
      target: { kind: 'page', id }, act: text => ({ kind: 'fill', fields: [{ ref: /(e\d+)\] text/.exec(text)![1], value: 'Milk' }] }), after: /"Note" filled/
    });
    assert.ok(channel.parts!().some(part => part.installed), 'the engine it runs on is listed');
  } finally { await s.close(); }
});
