import { readFileSync } from 'node:fs';
import { GatewayProvider } from '../providers/gateway.js';

/**
 * Helper process of tests/ablation_r7_gateway.test.ts (not a test): one gateway request through its own provider
 * instance, as a separate smoke-run process would send it. Prints "sent" or "refused <reason>".
 *   node --import tsx tests/ablation_r7_spend_child.ts <gateway config json> <stub base url>
 */
const [configPath, url] = process.argv.slice(2);
const config = JSON.parse(readFileSync(configPath, 'utf8'));
const provider = new GatewayProvider(config, { env: { WM_TEST_GW_URL: url, WM_TEST_GW_KEY: 'child-key' } });
const request = { system: 's', transcript: [{ role: 'user' as const, content: 'x' }], tools: [], sampling: {} };
try {
  const response = await provider.send(provider.encode(request), new AbortController().signal);
  try { provider.decode(response); } catch { /* the reply is settled either way */ }
  console.log('sent');
} catch (err) { console.log(`refused ${(err as Error).message}`); }
