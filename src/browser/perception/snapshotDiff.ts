export interface SnapshotLines { text: string; document: string }

function indexLines(snapshot: SnapshotLines) {
  const counts = new Map<string, number>();
  const indexed = new Map<string, string>();
  for (const [i, line] of snapshot.text.split('\n').entries()) {
    if (!line || i === 2 && line.startsWith('Snapshot: ')) continue;
    const ref = /^\[ref=(e\d+)\]/.exec(line)?.[1];
    const key = ref ? `${snapshot.document}:${ref}`
      : i < 2 ? `header:${i}` : `line:${line}`;
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    indexed.set(`${key}\0${count}`, line);
  }
  return indexed;
}

export function compareSnapshotLines(before: SnapshotLines, after: SnapshotLines) {
  const previous = indexLines(before);
  const current = indexLines(after);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [key, line] of current) {
    if (!previous.has(key)) added.push(line);
    else if (previous.get(key) !== line) changed.push(line);
  }
  for (const [key, line] of previous) if (!current.has(key)) removed.push(line);
  return { added, removed, changed };
}
