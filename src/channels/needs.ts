import type { ChannelAct, ChannelNeed } from '../core/channel.js';
import { usage } from '../errors.js';

/** What each kind of `act` asks of a channel. A control may be told what to do or be pointed at; either does it. */
type Given = Record<string, unknown>;
const onControl = (input: Given): readonly ChannelAct[] => input.ref === undefined || input.offset || input.position ? ['pointer'] : ['element', 'pointer'];
const ACT_NEEDS: Record<string, (input: Given) => readonly ChannelAct[]> = {
  click: input => input.button === 'right' ? ['pointer'] : onControl(input),
  scroll: onControl,
  hover: () => ['pointer'], drag: () => ['pointer'],
  press: () => ['keys'],
  type: () => ['text'], paste: () => ['text'],
  fill: () => ['element', 'text'], select: () => ['element'], copy: () => ['element']
};

/** Arguments that speak of a document. A channel without one would have to pass over them in silence, so they are refused. */
const PAGE_ONLY = ['selector', 'text', 'role', 'name', 'exact', 'frame', 'nth', 'find', 'target', 'expect', 'ifSnapshot', 'onDialog', 'promptText', 'shape', 'color', 'typing', 'caret'];

export function actNeed(input: Given): ChannelNeed {
  const needs = ACT_NEEDS[String(input.kind)];
  if (!needs) throw usage(`act ${JSON.stringify(input.kind)} is for browser tabs. Elsewhere there are: ${Object.keys(ACT_NEEDS).join(', ')}.`);
  const only = PAGE_ONLY.filter(name => input[name] !== undefined);
  if (only.length) throw usage(`${only.join(', ')} ${only.length === 1 ? 'is' : 'are'} for browser tabs. Outside them, name a control by its ref from a snapshot, or a point with at.`, { kind: 'click', ref: 'e12' });
  return { act: needs(input), ...(input.dryRun ? { dryRun: true } : {}) };
}
