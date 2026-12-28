/**
 * What the channel layer costs a call that leaves nothing to decide (#201), next to the same call without it, and what
 * a placed call costs. The browser is a stand-in that answers at once, so that only Waymark's own part is measured.
 *   npx tsx scripts/bench-channels.ts [calls]
 */
import type { BrowserRuntime } from '../src/browser/BrowserRuntime.js';
import { runAs, type Actor } from '../src/audit/Actor.js';
import { Channels } from '../src/channels/Channels.js';
import { memoryChannel } from '../examples/plugins/channel-memory.mjs';
import type { ChannelProvider } from '../src/core/channel.js';

const calls = Number(process.argv[2] ?? 200_000), rounds = 7;
const guards = { safetyGate: { mode: () => 'off' }, aborts: { register: () => ({ signal: undefined, dispose: () => undefined }) } };
const runtime = (channels: ChannelProvider[]) => ({
  act: async (input: object) => input, isPaused: () => false, guards, audit: { record: () => ({ id: 'x' }) }, capabilities: { channels }
}) as unknown as BrowserRuntime;
const input = { kind: 'click', ref: 'e1', page: 3 }, actor = { agent: 'bench', source: 'system', transport: 'internal' } as Actor;
const alone = runtime([]), single = new Channels(alone), memory = memoryChannel() as unknown as ChannelProvider, both = new Channels(runtime([memory]));
const window = 'example.memory:window/notes';
const { text } = await memory.snapshot!({ target: { kind: 'window', id: 'notes' }, input: {} }) as { text: string };
const fill = { kind: 'fill', page: window, fields: [{ ref: /(e\d+)\] textbox/.exec(text)![1], value: 'x' }] };

const ways: Array<[string, () => Promise<unknown>]> = [
  ['the runtime itself, as before channels', () => (alone as unknown as { act: (given: object) => Promise<unknown> }).act({ ...input, page: 3 })],
  ['through the only channel for tabs', () => single.act(3, input)],
  ['the same with a second channel for windows', () => both.act(3, input)],
  ['placed on the second channel, with its ledger entries', () => both.act(window, fill)]
];
const best = new Map<string, number>();
for (let round = 0; round < rounds; round++) for (const [name, call] of ways) {
  const started = process.hrtime.bigint();
  await runAs(actor, async () => { for (let i = 0; i < calls; i++) await call(); });
  best.set(name, Math.min(best.get(name) ?? Infinity, Number(process.hrtime.bigint() - started) / calls / 1000));
}
for (const [name, us] of best) console.log(`${us.toFixed(3).padStart(8)} µs  ${name}`);
