import type { ChannelTarget, TargetKind } from '../core/channel.js';

/**
 * How a call names something outside the tabs: `<channel>:<kind>/<id>`, e.g. `desktop.native:window/12`, in the place
 * of a tab id. A channel id has a dot and a kind follows the colon, so it is never one of the words of `page`, never
 * `url:...` and never a web address with a port.
 */
const ADDRESS = /^([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+):(page|window|app|device)\/(.+)$/;

export interface Address { channel: string; target: ChannelTarget & { id: string } }

export function parseAddress(value: unknown): Address | undefined {
  const [, channel, kind, id] = typeof value === 'string' && ADDRESS.exec(value.trim()) || [];
  return channel ? { channel, target: { kind: kind as TargetKind, id } } : undefined;
}
export const addressOf = (channel: string, { kind, id }: ChannelTarget): string => `${channel}:${kind}/${id}`;
