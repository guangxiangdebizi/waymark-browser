import test from 'node:test';
import assert from 'node:assert/strict';
import { identify, identityHint } from '../src/audit/Actor.js';

// Issue #15: the CLI run over SSH has no agent marker in its environment and is unknown; whoami must say how the CLI
// declares itself, not only the MCP ways.
test('whoami hint: a CLI caller is told --agent and WAYMARK_AGENT first; MCP callers hear of them too', () => {
  const cli = identify({ headers: { 'x-waymark-client': 'cli', 'user-agent': 'Python-urllib/3.12' } });
  assert.equal(cli.agent, 'unknown');
  const forCli = identityHint(cli)!;
  assert.match(forCli, /^Pass --agent NAME to the CLI \(waymark --agent codex tabs\) or set WAYMARK_AGENT=NAME/);
  assert.match(forCli, /over SSH .* add --agent NAME to the remote command/);
  assert.match(forCli, /MCP clients: Send X-Waymark-Agent/);

  const http = identify({ headers: { 'user-agent': 'curl/8' } });
  const forMcp = identityHint(http)!;
  assert.match(forMcp, /^Send X-Waymark-Agent \/ X-Waymark-Session headers, add \?agent=NAME to the MCP URL, or call name_session with agent\./);
  assert.match(forMcp, /From the CLI: --agent NAME or WAYMARK_AGENT=NAME\./);

  assert.equal(identityHint(identify({ headers: { 'x-waymark-client': 'cli', 'x-waymark-agent': 'codex' } })), undefined, 'no hint once the caller is known');
});
