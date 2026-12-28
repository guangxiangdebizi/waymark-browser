/** A reporter of node:test that writes the files with a failed test, one per line (scripts/ci-unit.mjs reads them). */
export default async function* failedFiles(events) {
  const seen = new Set();
  for await (const { type, data } of events) {
    const file = type === 'test:fail' && !data.todo ? data.file ?? data.name : undefined;
    if (file && !seen.has(file)) { seen.add(file); yield `${file}\n`; }
  }
}
