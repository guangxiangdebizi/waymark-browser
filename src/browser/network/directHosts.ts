import { existsSync, readFileSync } from 'node:fs';
import { directHostProblem } from '../../core/hostPatterns.js';
import { secretsOf } from '../../core/secrets/instance.js';
import { revealSettings, saveSettings } from '../../core/secrets/settingsSecrets.js';
import { settingsWriteTarget } from '../../core/settingsProvenance.js';
import { usage, WaymarkError } from '../../errors.js';
import { DEFAULT_PROFILE, profileSettings, replaceProxy } from '../../profiles.js';
import type { RuntimeState } from '../session/RuntimeState.js';

/** A list somebody gives, or a refusal that names the entry; the console says it in the person's language by `reason`. */
export function givenDirectHosts(list: readonly string[]): string[] {
  for (const entry of list) {
    const problem = directHostProblem(entry);
    if (problem) throw new WaymarkError('USAGE', `directHosts: ${problem}. Nothing was changed.`, { reason: 'direct-host', entry, example: { directHosts: ['intranet.example.com', '*.corp.example.com', '10.0.0.0/8'] } });
  }
  return [...new Set(list.map(entry => entry.trim().toLowerCase()))];
}

/**
 * The hosts that go around the proxy in every profile (`proxy.directHosts`). The app's own tabs take the list at once. A
 * browser that runs was started with the old one; it is named and left alone, since closing it would cost its tabs.
 */
export async function setDirectHosts(s: RuntimeState, list: readonly string[]) {
  if (s.shards?.isEnabled()) throw usage('With engine shards proxy.directHosts is read at the start. Write it in the settings file and start Waymark again.');
  const directHosts = givenDirectHosts(list), file = settingsWriteTarget(s.config), secrets = secretsOf(s.config);
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown> : {};
  const revealed = revealSettings(() => secrets, data, file);
  saveSettings(secrets, file, { ...revealed, proxy: { ...(revealed.proxy as object | undefined), directHosts } });
  replaceProxy(s.config, { ...s.config.proxy, directHosts });
  await s.driver?.resetNetworkSessions?.('network_change');
  const waiting = [...profileSettings(s.config).profiles.keys()].filter(name => s.directHostsAtStart(name) !== undefined);
  // Every other browser can be parked; the default profile's own one lives as long as Waymark does.
  const own = !s.externalEngines?.contextIfOpen?.(DEFAULT_PROFILE) && waiting.includes(DEFAULT_PROFILE), others = waiting.filter(name => !own || name !== DEFAULT_PROFILE);
  const next = [others.length ? `The browsers of ${others.join(', ')} take it at their next start: profiles {"action":"park","profile":"${others[0]}"}, or close their tabs.` : '', own ? 'The default profile takes it when Waymark starts again.' : ''].filter(Boolean).join(' ');
  return { directHosts, ...(waiting.length ? { afterRelaunch: waiting, next } : {}) };
}
