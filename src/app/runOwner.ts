import type { AppConfig } from '../types.js';

/**
 * A Waymark that `waymark run` started belongs to that run (#141): it opens none of the person's saved tabs, leaves the
 * list of them as it is, and closes when the runner is gone. The runner holds the other end of standard input, so its
 * end arrives here however it came about.
 */
export function followRun(config: AppConfig, quit: () => void, env = process.env, input: NodeJS.ReadStream = process.stdin): AppConfig {
  if (!env.WAYMARK_RUN_ID) return config;
  config.browser.restoreWorkspace = false;
  try {
    for (const event of ['end', 'close', 'error']) input.once(event, quit);
    input.resume();
  } catch { /* no standard input, as for a windowed program on Windows: there the runner's job object ends this process */ }
  return config;
}
