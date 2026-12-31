import { randomInt } from 'node:crypto';
import { app, type Session } from 'electron';

const OPTION = 'host-resolver-rules';

/**
 * Which names a session of the window may have looked up on this computer (#510). Behind a proxy a page needs none, and yet
 * Chromium asks for those a page only hints at (`dns-prefetch`, the links on it) and for the servers of a call (TURN):
 * whoever runs one saw which computer the account sits at. Chrome gets the rules of its account as a start option
 * (localLookupRules). A window has one start option for all its accounts. But its network service runs in this process and
 * reads the option anew for every session that begins, so it is set for as long as one does.
 *
 * What came of it is asked of the session itself: the rules lead an address that is nobody's to this computer. A number
 * asks no name server, and a page that wanted to know would have to guess it.
 *
 * A network service in a process of its own (`browser.memory.networkServiceInProcess: false`) read the option when it
 * started, one for all. There every session may look up every name, as before.
 */
export class SessionNames {
  private readonly signs = new Map<string, string>();
  private readonly held = new WeakMap<Session, Promise<string | undefined>>();
  private option?: string;
  /** What Waymark itself was started with. It holds for every session. */
  private readonly given = app.commandLine.getSwitchValue(OPTION);
  /** While a session begins. Two at once would read one option, so whoever creates one waits for this first, and looks again after it. */
  busy?: Promise<void>;

  /** `inProcess`: whether the network service is in this process. */
  constructor(private readonly inProcess: boolean) {}

  /** Before the app is ready: the default session begins by itself then, ahead of any other. */
  first(rules: string | undefined): void { if (this.inProcess) this.set(rules); }

  /** `make` names the session for the first time; one that is there already keeps the rules it began with. */
  begin(rules: string | undefined, make: () => Session): Session {
    if (!this.inProcess) return make();
    // One that did not wait: better a name too few than one too many. Its route then goes through the bridge (sessionProxy.ts).
    if (rules || !this.busy) this.set(rules);
    const store = make();
    if (this.held.has(store)) { if (!this.busy) this.set(undefined); return store; }
    const kept = this.ask(store), busy = Promise.all([this.busy, kept]).then(() => { if (this.busy === busy) { this.busy = undefined; this.set(undefined); } });
    this.held.set(store, kept);
    this.busy = busy;
    return store;
  }

  /** The rules a session keeps to until Waymark ends. Undefined: it may look up every name. */
  of(store: Session): Promise<string | undefined> { return this.held.get(store) ?? Promise.resolve(undefined); }

  private async ask(store: Session): Promise<string | undefined> {
    // Answered on this computer in any case, and only once the session has begun.
    await store.resolveHost('localhost').catch(() => undefined);
    for (const [rules, sign] of this.signs) if (await store.resolveHost(sign).then(({ endpoints }) => endpoints[0]?.address === '127.0.0.1', () => false)) return rules;
    return undefined;
  }

  private set(rules: string | undefined): void {
    if (this.option === rules) return;
    this.option = rules;
    // Addresses for documents, which lead nowhere (RFC 3849).
    if (rules && !this.signs.has(rules)) this.signs.set(rules, `2001:db8::${[0, 0, 0].map(() => randomInt(0x1000, 0x10000).toString(16)).join(':')}`);
    const value = [...(rules ? [`MAP ${this.signs.get(rules)} 127.0.0.1`] : []), ...(this.given ? [this.given] : []), ...(rules ? [rules] : [])].join(' , ');
    app.commandLine.removeSwitch(OPTION);
    if (value) app.commandLine.appendSwitch(OPTION, value);
  }
}
