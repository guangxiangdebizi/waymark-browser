import { instanceNames, instancePorts, waymarkHome } from '../core/instances.js';

/** Titles change several times a second while pages load; a new name is on the window this long after it was given. */
const LOOK_AGAIN_MS = 5000;

/**
 * What the title of the window says beside the page: which Waymark of this computer it is (#338). One alone needs no
 * more than "Waymark". Of several, each has the name a person gave it (#242), or else its port.
 */
export class WindowName {
  private known = 'Waymark';
  private lookAt = 0;

  constructor(private readonly port: number, private readonly home = waymarkHome(), private readonly now: () => number = Date.now) {}

  text(): string {
    if (this.now() < this.lookAt) return this.known;
    this.lookAt = this.now() + LOOK_AGAIN_MS;
    const ports = instancePorts(this.home), name = instanceNames(this.home)[this.port];
    this.known = !ports.includes(this.port) ? 'Waymark' : name ? `${name} · Waymark` : ports.length > 1 ? `Waymark :${this.port}` : 'Waymark';
    return this.known;
  }
}
