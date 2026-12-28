// Described by dual-track-collector.json. Runs only after its hash is trusted (docs/plugins.md).
export async function run(ctx) {
  return {
    ok: true,
    readProfileSample: ctx.profileFor('read'),
    writeProfile: ctx.profileFor('write'),
    dryRun: ctx.dryRun
  };
}
