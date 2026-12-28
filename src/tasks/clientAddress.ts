/**
 * The MCP address and the arguments of `waymark mcp` that Waymark writes for a client (#184). A new registration says
 * which tools it loads; a connection that says nothing still gets every tool, so one that exists is never changed.
 */

/** The profile (src/mcp/toolProfiles.ts) of clients that Waymark sets up: what an agent works with, the rest on demand. */
export const CLIENT_TOOL_PROFILE = 'extended';

// Read from the text: the address of an entry that a person wrote may hold a placeholder, which no URL parser takes.
const queryOf = (address: string) => new URLSearchParams(/\?([^#]*)/.exec(address)?.[1] ?? '');

/** The address with a tool profile, beside whatever else it says. One that it names already stays. */
export function withToolProfile(address: string, profile = CLIENT_TOOL_PROFILE): string {
  if (queryOf(address).has('profile')) return address;
  const hash = address.indexOf('#'), end = hash < 0 ? address.length : hash;
  const base = address.slice(0, end);
  const join = !base.includes('?') ? '?' : /[?&]$/.test(base) ? '' : '&';
  return `${base}${join}profile=${profile}${address.slice(end)}`;
}

/** What `waymark mcp` takes as an option, by the name it has in an address. */
const BRIDGE_OPTIONS = ['agent', 'session', 'window', 'job'] as const;
const PROFILES = ['core', 'extended', 'full'];

/**
 * The arguments that make the stdio bridge do what `address` says. The bridge wants the address itself bare, and `said`
 * is the one to read the options from when they come from an older entry. The app takes a profile it does not know for
 * `full`, and the bridge refuses one, so that is left out.
 */
export function bridgeArguments(address: string, said = address): string[] {
  const query = queryOf(said), profile = query.get('profile')?.trim().toLowerCase() ?? '';
  return ['mcp', '--url', address.replace(/[?#].*$/, ''),
    ...(PROFILES.includes(profile) ? ['--profile', profile] : []),
    ...BRIDGE_OPTIONS.flatMap(name => query.get(name) ? [`--${name}`, query.get(name)!] : [])];
}

/** Every name of this computer is one; a server that listens on all addresses answers on each. */
const hostOf = ({ hostname }: URL) => /^(localhost|127(\.\d+){3}|\[::1?\]|0\.0\.0\.0)$/i.test(hostname) ? 'here' : hostname.toLowerCase();

/** Whether both addresses reach the same Waymark. An address that cannot be read, with a placeholder in it, may. */
export function sameWaymark(one: string, two: string): boolean {
  try {
    const [a, b] = [new URL(one), new URL(two)], port = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80');
    return hostOf(a) === hostOf(b) && port(a) === port(b);
  } catch { return true; }
}

/** What an entry says (an address, or `--url=` with one), for the Waymark at `mcp`; the rest of the address stays. */
export const movedTo = (said: string, mcp: string): string => said.replace(/https?:\/\/[^/?#]+/, () => new URL(mcp).origin);

/** One word of a command that people paste into bash, zsh, PowerShell or cmd, where ? and & mean something else. */
export const shellWord = (word: string): string => /^[\w:/.,@=-]+$/.test(word) ? word : `"${word}"`;
