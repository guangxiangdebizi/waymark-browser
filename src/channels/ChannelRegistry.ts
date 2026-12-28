import type { ChannelManifest, ChannelProvider, ChannelState, Placement } from '../core/channel.js';
import { asChannel } from '../capabilities/channelManifest.js';
import { place, verdictOf, type ChannelRequest } from './placement.js';

/** The one list of channels (#201). What a channel runs on, such as the engines of the browser (#99), hangs under it. */
export class ChannelRegistry {
  private readonly channels = new Map<string, ChannelProvider>();
  private only?: ChannelProvider;

  register(value: ChannelProvider): void {
    const channel = asChannel(value), { id } = channel.manifest;
    if (this.channels.has(id)) throw new Error(`There is a channel ${id} already`);
    this.channels.set(id, channel);
    const forPages = this.list().filter(({ targets }) => targets.includes('page'));
    this.only = forPages.length === 1 ? this.channels.get(forPages[0].id) : undefined;
  }

  get(id: string): ChannelProvider | undefined { return this.channels.get(id); }
  list(): ChannelManifest[] { return [...this.channels.values()].map(({ manifest }) => manifest); }
  /** The channel of every tab, as long as it is the only one for them: then a call on a tab leaves nothing to decide. */
  get forTabs(): ChannelProvider | undefined { return this.only; }

  async stateOf(id: string): Promise<ChannelState> {
    try { return await this.channels.get(id)!.state(); }
    catch (error) { return { ok: false, code: 'STATE_UNKNOWN', reason: error instanceof Error ? error.message : String(error) }; }
  }

  async place(request: ChannelRequest): Promise<Placement> {
    const manifests = this.list();
    const able = manifests.filter(manifest => (request.channel === undefined || request.channel === manifest.id) && !('reason' in verdictOf(request, manifest)));
    const states = new Map(await Promise.all(able.map(async ({ id }) => [id, await this.stateOf(id)] as const)));
    return place(request, manifests, id => states.get(id)!);
  }
}
