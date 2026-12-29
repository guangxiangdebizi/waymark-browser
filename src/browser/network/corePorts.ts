import { ownLoopbackPort } from '../../core/auth/loopbackGuard.js';
import { loopbackPorts } from './mihomo.js';
import type { Listener } from './poolConfig.js';

/**
 * Where the core listens on this computer: for what it is told, for each profile, and for the look at where nodes leave.
 * A port is held by nobody but the core that runs. When it ends, the system gives the port to whoever asks next, so
 * every start gets new ones: a control port that was taken kept the core down for good, and through a listener's port the
 * profile's requests went to another program.
 */
export class CorePorts {
  control = 0;
  survey: number[] = [];
  listeners: Listener[] = [];
  private readonly marks = new Map<number, () => void>();
  private last: Promise<void> = Promise.resolve();
  constructor(private readonly selectors: ReadonlyMap<string, string>, private readonly surveys: number) {}

  /** A port for every profile that has none; `start`: other ones for everything. */
  allocate(start = false): Promise<void> {
    const next = this.last.then(async () => {
      const all = start || !this.control, own = all ? 1 + this.surveys : 0;
      const profiles = [...this.selectors.keys()].filter(profile => all || !this.of(profile));
      const ports = await loopbackPorts(own + profiles.length);
      if (all) [this.control, ...this.survey] = ports.splice(0, own);
      for (const [index, profile] of profiles.entries()) {
        const selector = this.selectors.get(profile), port = ports[index], listener = this.of(profile);
        if (listener) listener.port = port; else if (selector !== undefined) this.listeners.push({ profile, selector, port });
      }
      this.mark();
    });
    this.last = next.catch(() => undefined);
    return next;
  }

  of(profile: string): Listener | undefined { return this.listeners.find(item => item.profile === profile); }
  drop(profile: string): void {
    this.listeners = this.listeners.filter(item => item.profile !== profile);
    this.mark();
  }

  /** No page may open them (#112). */
  private mark(): void {
    const now = new Set([this.control, ...this.survey, ...this.listeners.map(({ port }) => port)]);
    for (const [port, forget] of this.marks) if (!now.has(port)) { forget(); this.marks.delete(port); }
    for (const port of now) if (port && !this.marks.has(port)) this.marks.set(port, ownLoopbackPort(port));
  }
}
