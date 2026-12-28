import { netLogOf } from '../../audit/netlog/netlog.js';
import type { ShownDevice } from '../../audit/netlog/rows.js';
import { isWaymarkLocalUiUrl } from '../../core/engineState.js';
import type { AppConfig } from '../../types.js';
import type { NetworkTap } from '../engine/networkTap.js';
import type { DevicePersona } from '../persona/PersonaCatalog.js';
import { identityLedger } from '../persona/identityLedger.js';
import { RecorderTap, type NetSource } from './Recorder.js';

/** What sites are shown: from the persona when there is one, else what the identity ledger knows. */
function shownDevice(profile: string, persona?: DevicePersona): ShownDevice | undefined {
  const applied = identityLedger.latest(profile), device = applied?.device;
  if (!persona && !device) return applied?.timezone ? { timezone: applied.timezone } : undefined;
  return {
    ...(applied?.visitorId ? { visitor: applied.visitorId } : {}), ...(device ? { generation: device.generation, gpu: device.gpu, screen: device.screen, cores: device.cores, memoryGb: device.memoryGb } : {}),
    ...(applied?.timezone ? { timezone: applied.timezone } : {}), ...(persona ? { userAgent: persona.userAgent, languages: persona.geo.languages } : {}),
    ...(applied?.exitAddress ? { ip: applied.exitAddress } : {}), ...(device?.exit?.route ? { route: device.exit.route } : {})
  };
}

/** The listener for one browser, or undefined where the owner turned the record off. */
export function networkTap(config: AppConfig, source: Pick<NetSource, 'profile' | 'engine'> & { persona?: DevicePersona }): NetworkTap | undefined {
  const log = netLogOf(config);
  if (!log?.enabled) return undefined;
  return new RecorderTap(log, {
    profile: source.profile, engine: source.engine, redactUrls: config.audit.redactUrls !== false,
    device: profile => shownDevice(profile, source.persona),
    isOwnPage: url => isWaymarkLocalUiUrl(url, config.server)
  });
}
