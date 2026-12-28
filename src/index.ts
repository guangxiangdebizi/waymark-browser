import { loadConfig } from './config.js';
import { AuditLog } from './audit/AuditLog.js';
import { BrowserRuntime } from './browser/BrowserRuntime.js';
import { ChallengeBroker } from './challenge/ChallengeBroker.js';
import { startServer } from './server.js';
import { createCapabilities } from './capabilities/local.js';
import { openStores } from './core/state/start.js';
import { applyRetention } from './audit/retention.js';
import { resumeRuntime, takeInstanceRecord } from './http/handover.js';

const config = loadConfig();
for (const line of openStores(config)) console.log(line);
console.log('Waymark server mode: launches Chromium, with no Waymark takeover window. Use npm run app for the desktop shell.');
const audit = new AuditLog(config.audit.directory);
void applyRetention(audit, config);
const capabilities = await createCapabilities(config);
const runtime = new BrowserRuntime(config, audit, capabilities);
const challenges = new ChallengeBroker(runtime, config, capabilities);
// A planned restart left its browsers open (#142): their tabs, tasks and sessions go on here.
const resumed = takeInstanceRecord(config);
resumeRuntime(runtime, resumed);
// Starts no browser (#61): each profile's browser, the default one included, starts with its first tab. This fails
// only when another Waymark already owns browser.userDataDir (#10).
await runtime.launch();
const server = await startServer(config, runtime, challenges, { quit: () => void shutdown(), resumed });
setTimeout(() => challenges.prepare('startup'), 3000).unref();
// The console needs the token, which a tab of a plain browser does not send.
if (!resumed && config.browser.openHomeOnStartup !== false && config.access?.mode !== 'token') {
  // A browser that cannot start (its folder in use, RESULT_CODE_PROFILE_IN_USE) is reported; the listener stays up.
  await runtime.tabs('new', undefined, `http://${config.server.host}:${config.server.port}/home`)
    .catch((error: unknown) => console.error(`Waymark could not open its home tab: ${error instanceof Error ? error.message : String(error)}`));
}

async function shutdown() {
  await server.close();
  await runtime.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
