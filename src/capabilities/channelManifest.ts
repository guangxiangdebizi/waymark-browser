import { z } from 'zod';
import type { ChannelManifest, ChannelProvider } from '../core/channel.js';

/**
 * Reads what a channel says about itself (#201). A manifest that claims what the channel has no method for is refused
 * here, once, so that a call is never sent to a channel that cannot serve it.
 */

/** At least one dot, so that a channel is never mistaken for one of the words of `page` or for `url:...`. */
const CHANNEL_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/;
const listed = <T extends string>(...names: [T, ...T[]]) => z.array(z.enum(names));

export const channelManifestSchema = z.object({
  id: z.string().max(60).regex(CHANNEL_ID, 'a channel id is lower case with a dot, such as desktop.native'),
  version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/, 'a version is major.minor.patch'),
  kind: z.literal('channel'),
  description: z.string().min(1).max(300),
  targets: listed('page', 'window', 'app', 'device').min(1),
  perceive: listed('dom', 'ax', 'pixels'),
  act: listed('element', 'pointer', 'keys', 'text', 'launch'),
  background: z.enum(['yes', 'element-only', 'no']),
  inputUnit: z.enum(['tab', 'window', 'desktop-session', 'device']),
  needs: z.array(z.string().min(1).max(120)),
  dryRun: z.boolean(),
  dataEgress: z.enum(['local-only', 'remote'])
}).strict() satisfies z.ZodType<ChannelManifest>;

export const isChannel = (value: unknown): boolean => (value as { manifest?: { kind?: unknown } } | undefined)?.manifest?.kind === 'channel';

/** The channel, or an error that names everything wrong with it. */
export function asChannel(value: unknown): ChannelProvider {
  const channel = value as ChannelProvider, parsed = channelManifestSchema.safeParse(channel?.manifest);
  if (!parsed.success) throw new Error(`the manifest of a channel: ${parsed.error.issues.map(issue => `${issue.path.join('.') || 'manifest'}: ${issue.message}`).join('; ')}`);
  const { id, perceive, act } = parsed.data, has = (name: keyof ChannelProvider) => typeof channel[name] === 'function';
  const missing = [
    !has('state') && 'state()',
    perceive.some(sight => sight !== 'pixels') && !has('snapshot') && 'snapshot(call), as it sees dom or ax',
    perceive.includes('pixels') && !has('screenshot') && 'screenshot(call), as it sees pixels',
    act.length > 0 && !has('act') && 'act(call), as it acts'
  ].filter(Boolean);
  if (!perceive.length && !act.length) missing.push('anything it can do: perceive or act');
  if (missing.length) throw new Error(`channel ${id} lacks ${missing.join('; ')}`);
  return channel;
}
