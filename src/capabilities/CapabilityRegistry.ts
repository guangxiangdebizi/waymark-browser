import type { ChannelProvider } from '../core/channel.js';
import type { CapabilityManifest, CapabilityProvider } from '../core/options.js';
export type { CapabilityManifest, CapabilityProvider };

export class CapabilityRegistry {
  private providers = new Map<string, CapabilityProvider<any, any>>();
  /** Channels that plugins brought (#201), for src/channels/. They fill no slot. */
  readonly channels: ChannelProvider[] = [];
  register(provider: CapabilityProvider<any, any>): void {
    if (this.providers.has(provider.manifest.id)) throw new Error(`Duplicate capability: ${provider.manifest.id}`);
    this.providers.set(provider.manifest.id, provider);
  }
  has(id: string): boolean { return this.providers.has(id); }
  /** Takes a provider out, for an update or rollback from the plaza (#126); the caller closes it and keeps the slot filled. */
  unregister(id: string): CapabilityProvider<any, any> | undefined {
    const provider = this.providers.get(id);
    this.providers.delete(id);
    return provider;
  }
  get<I, O>(id: string): CapabilityProvider<I, O> {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Capability not registered: ${id}`);
    return provider;
  }
  async invoke<I, O>(id: string, input: I): Promise<O> { return this.get<I, O>(id).invoke(input); }
  async close(): Promise<void> { for (const provider of [...this.providers.values(), ...this.channels]) await provider.close?.(); }
  list(): CapabilityManifest[] { return [...this.providers.values()].map(p => p.manifest); }
}
