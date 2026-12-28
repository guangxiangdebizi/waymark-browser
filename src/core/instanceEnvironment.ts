import list from './instanceEnvironment.json' with { type: 'json' };

/**
 * Settings that Waymark takes from environment variables (WAYMARK_<name>), in two kinds: `instance` belongs to the data
 * and has to hold at every start, `start` to one start only. An upgrade, a shortcut or a task starts the instance with
 * an environment of its own, so what belongs to the instance has its place in the configuration file, under
 * `environment` (#208). A variable that is set still wins. scripts/upgrade_windows.py reads the same list.
 */
export const INSTANCE_ENVIRONMENT = Object.keys(list.instance) as readonly string[];
export const START_ENVIRONMENT = Object.keys(list.start) as readonly string[];
export type InstanceEnvironment = Partial<Record<keyof typeof list.instance, string>>;

/** What a configuration put into the environment of this process, so that the next one loaded here does not inherit it. */
const given = new Map<string, string>();

/** Gives this process, and what it starts, the settings of its instance that its own environment does not name. */
export function adoptEnvironment(raw: unknown, env: NodeJS.ProcessEnv = process.env): void {
  if (env === process.env) {
    for (const [key, value] of given) if (env[key] === value) delete env[key];
    given.clear();
  }
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('environment: expected names and values, such as {"KEY_BACKEND": "file"}');
  for (const [name, value] of Object.entries(raw)) {
    if (!INSTANCE_ENVIRONMENT.includes(name)) continue; // reported with the other unknown settings (settingsCheck.ts)
    if (typeof value !== 'string') throw new Error(`environment.${name}: expected text`);
    const key = `WAYMARK_${name}`;
    if (env[key] !== undefined || env[`AGENT_BROWSER_${name}`] !== undefined) continue;
    env[key] = value;
    if (env === process.env) given.set(key, value);
  }
}
