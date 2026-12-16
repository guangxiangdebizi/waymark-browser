/** GUI children must not inherit the Node-only switch used by IDE hosts and shard workers. */
export function desktopEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const env = { ...process.env, ...overrides };
  for (const key of Object.keys(env)) if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
  return env as Record<string, string>;
}
