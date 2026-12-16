export const manifest = {
  id: 'dual-track-collector',
  version: '1.0.0',
  description: 'Demonstrates dual-track profile routing (anonymous read track + gated persistent write track)',
  tracks: { writeProfile: 'personal', anonPool: ['anon_pool_a', 'anon_pool_b'] },
  guardrails: { maxWritesPerHour: 10, maxReadsPerRun: 20 }
};

export async function run(ctx) {
  return {
    ok: true,
    readProfileSample: ctx.profileFor('read'),
    writeProfile: ctx.profileFor('write'),
    dryRun: ctx.dryRun
  };
}
