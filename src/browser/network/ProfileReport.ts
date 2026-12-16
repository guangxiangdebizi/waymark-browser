import type { Page } from 'playwright-core';
import { checkProfile, describeProfiles, profileDataDir } from '../../profiles.js';
import type { AppConfig } from '../../types.js';

interface ProfileReportPorts {
  counts(): Promise<Map<string, number>>;
}

export async function countProfileTabs(pages: Iterable<[number, Page]>, profileOf: (id: number) => Promise<string>) {
  const counts = new Map<string, number>();
  for (const [id, page] of pages) if (!page.isClosed()) { const profile = await profileOf(id); counts.set(profile, (counts.get(profile) ?? 0) + 1); }
  return counts;
}

export class ProfileReport {
  constructor(private readonly config: AppConfig, private readonly ports: ProfileReportPorts) {}

  async list(only?: string) {
    const filter = only !== undefined ? checkProfile(this.config, only) : undefined;
    const counts = await this.ports.counts();
    return describeProfiles(this.config, name => profileDataDir(this.config, name))
      .filter(profile => !filter || profile.name === filter)
      .map(profile => ({ ...profile, tabs: counts.get(profile.name) ?? 0 }));
  }
}
