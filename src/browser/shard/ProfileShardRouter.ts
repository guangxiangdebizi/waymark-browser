/** FNV-1a, 32 bit: a stable hash so ties between equally loaded shards break the same way on every run. */
export function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Disjoint profile placement (issue #10): a profile is bound to exactly one engine shard and stays there (its
 * userData directory is locked by that shard's engine), so a profile never lives on two shards at once.
 */
export class ProfileShardRouter {
  private readonly profileToShard = new Map<string, number>();

  shardOf(profile: string): number | undefined { return this.profileToShard.get(profile); }

  profilesOf(shardId: number): string[] {
    return [...this.profileToShard].filter(([, shard]) => shard === shardId).map(([profile]) => profile).sort();
  }

  bindings(): Map<string, number> { return new Map(this.profileToShard); }

  /** The profile's shard: its current one, else the least-loaded candidate (stable hash among equals), bound from now on. */
  assignShard(profile: string, shardLoads: Map<number, number>, shardIds: number[]): number {
    const bound = this.profileToShard.get(profile);
    if (bound !== undefined) return bound;
    if (!shardIds.length) throw new Error('No engine shard is available for profile ' + profile);
    const load = (id: number) => (shardLoads.get(id) ?? 0) + this.profilesOf(id).length;
    const least = Math.min(...shardIds.map(load));
    const candidates = [...shardIds].sort((a, b) => a - b).filter(id => load(id) === least);
    const chosen = candidates[fnv1a(profile) % candidates.length];
    this.profileToShard.set(profile, chosen);
    return chosen;
  }

  /** Bind a profile to a shard outright (the default profile on the local shell in desktop mode). */
  pin(profile: string, shardId: number): void {
    const bound = this.profileToShard.get(profile);
    if (bound !== undefined && bound !== shardId) throw new Error(`Profile ${profile} already lives on shard ${bound}`);
    this.profileToShard.set(profile, shardId);
  }
}
