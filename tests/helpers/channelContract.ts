import assert from 'node:assert/strict';
import { asChannel } from '../../src/capabilities/channelManifest.js';
import type { ChannelProvider, ChannelTarget } from '../../src/core/channel.js';

/**
 * What every channel has to do (#201), for a target that is there and one of its controls. The same checks run on the
 * browser and on the channel in memory; a desktop driver has to pass them too.
 */
export interface ChannelSample {
  target: ChannelTarget;
  /** An action on a control, as the text of the snapshot names it. */
  act?: (snapshot: string) => Record<string, unknown>;
  /** What the snapshot shows once the action is done. */
  after?: RegExp;
}

export async function checkChannel(provider: ChannelProvider, sample: ChannelSample): Promise<void> {
  const channel = asChannel(provider), { manifest } = channel;
  assert.doesNotThrow(() => JSON.stringify(manifest), 'the manifest is data');
  const state = await channel.state();
  assert.ok(state.ok || state.code && state.reason, 'a channel that cannot be used says why, with a code');
  assert.ok(state.ok, `the sample needs a channel that works: ${JSON.stringify(state)}`);
  /** The lines of the controls: what stands around them, such as the id of the snapshot, may change with every look. */
  const look = async () => String((await channel.snapshot!({ target: sample.target, input: {} }) as { text?: string }).text).split('\n').filter(line => /\[ref=e\d+\]/.test(line)).join('\n');
  let before = '';
  if (manifest.perceive.some(sight => sight !== 'pixels')) {
    before = await look();
    assert.match(before, /^\s*\[ref=e\d+\] \S/m, 'a snapshot is text with a line for each control: its ref, its role and its name');
    assert.equal(await look(), before, 'looking twice changes nothing, and a ref stays with its control');
  }
  if (manifest.perceive.includes('pixels')) assert.equal(typeof await channel.screenshot!({ target: sample.target, input: {} }), 'object');
  if (!manifest.act.length) return;
  const gone = await channel.act!({ target: sample.target, input: { kind: 'click', ref: 'e987654' } }).then(() => undefined, error => error as { code?: string });
  assert.ok(gone, 'a ref that was never given is refused');
  assert.match(String(gone.code), /^(?:STALE_REF|TARGET_NOT_FOUND)$/, 'and the refusal has a code');
  if (!sample.act) return;
  const input = sample.act(before);
  if (manifest.dryRun) {
    await channel.act!({ target: sample.target, input: { ...input, dryRun: true } });
    assert.equal(await look(), before, 'a dry run changes nothing');
  }
  await channel.act!({ target: sample.target, input });
  assert.match(await look(), sample.after!, 'the action is seen in the next snapshot');
}
