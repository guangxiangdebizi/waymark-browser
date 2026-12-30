import { platformFor } from './core/platform/index.js';

export { host, platformFor, type FrontAnswer, type HostPlatform, type SleepMark } from './core/platform/index.js';

/**
 * The modifier of the platform's editing shortcuts (select all, paste): Command on macOS, Control elsewhere.
 * On macOS Control+A moves the caret to the start of the line and Control+V does nothing, so a field "cleared" with
 * Control+A keeps its text. Pages run on the machine the runtime runs on, so process.platform decides.
 */
export function primaryModifier(platform: NodeJS.Platform = process.platform): 'Meta' | 'Control' {
  return platformFor(platform).primaryModifier;
}
