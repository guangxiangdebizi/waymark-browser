import type { BrowserRuntime } from '../browser/BrowserRuntime.js';
import { browserChannel } from '../browser/browserChannel.js';
import type { ChannelProvider } from '../core/channel.js';

/** The channels Waymark comes with. Another one is one more line here; others come as plugins (docs/channels.md). */
export const BUILTIN_CHANNELS: ReadonlyArray<(runtime: BrowserRuntime) => ChannelProvider> = [browserChannel];
