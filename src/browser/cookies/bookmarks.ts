import { randomUUID } from 'node:crypto';

/** Chromium's Bookmarks file, as far as an import needs it (#87). */
interface Node { type?: string; name?: string; url?: string; id?: string; guid?: string; children?: Node[]; [more: string]: unknown }
interface File { roots?: Record<string, Node | unknown>; version?: number; checksum?: string; [more: string]: unknown }
const ROOTS = ['bookmark_bar', 'other', 'synced'] as const;
const EMPTY: Record<typeof ROOTS[number], [name: string, guid: string]> = {
  bookmark_bar: ['Bookmarks bar', '0bc5d13f-2cba-5d74-951f-3f233fe6c908'], other: ['Other bookmarks', '82b081ec-3dd3-529c-8475-ab6c344590dd'], synced: ['Mobile bookmarks', '4cf2e351-0e85-532b-bb37-df045d8f8d0f']
};
/** Microseconds since 1601, as a text: more than a JavaScript number holds. */
const chromeTime = (now: number) => String((BigInt(now) + 11_644_473_600_000n) * 1000n);
const isRoot = (value: unknown): value is Node => Boolean(value) && typeof value === 'object' && Array.isArray((value as Node).children);
function* links(node: Node): Generator<Node> { if (node.url) yield node; for (const child of node.children ?? []) yield* links(child); }

/**
 * The bookmarks of one browser in a folder of another, with the folders they were in. The folder has the name of where
 * they come from, so a second import adds to it, and only what the profile does not have at all. Addresses that are no
 * web pages stay behind: "javascript:" would run in whatever page it is clicked on.
 */
export function mergeBookmarks(source: string, target: string | undefined, folder: string, wanted: (address: string) => boolean, now = Date.now()): { text: string; added: number; known: number; left: number } {
  const from = JSON.parse(source) as File, into = (target === undefined ? {} : JSON.parse(target)) as File, roots = into.roots ??= {};
  let id = 0;
  const count = (node: Node) => { id = Math.max(id, Number(node.id) || 0); node.children?.forEach(count); };
  for (const root of Object.values(roots)) if (isRoot(root)) count(root);
  const at = chromeTime(now), node = (more: Node): Node => ({ date_added: at, date_last_used: '0', guid: randomUUID(), id: String(++id), ...more });
  for (const name of ROOTS) if (!isRoot(roots[name])) roots[name] = node({ children: [], date_modified: at, guid: EMPTY[name][1], name: EMPTY[name][0], type: 'folder' });
  const have = new Set(Object.values(roots).filter(isRoot).flatMap(root => [...links(root)].map(({ url }) => url)));
  const result = { added: 0, known: 0, left: 0 };

  const place = (parent: Node, name: string): Node => {
    const there = parent.children!.find(child => child.type === 'folder' && child.name === name);
    if (there) return there;
    const made = node({ children: [], date_modified: at, name, type: 'folder' });
    parent.children!.push(made);
    return made;
  };
  /** A folder is made when the first bookmark comes into it. */
  const take = (children: Node[], folderHere: () => Node) => {
    for (const child of children) {
      if (Array.isArray(child.children)) { let made: Node | undefined; take(child.children, () => made ??= place(folderHere(), child.name ?? '')); continue; }
      if (!child.url) continue;
      if (!/^https?:/i.test(child.url)) { result.left++; continue; }
      if (!wanted(child.url)) continue;
      if (have.has(child.url)) { result.known++; continue; }
      have.add(child.url);
      folderHere().children!.push(node({ ...(typeof child.date_added === 'string' ? { date_added: child.date_added } : {}), name: child.name ?? child.url, type: 'url', url: child.url }));
      result.added++;
    }
  };
  let top: Node | undefined;
  for (const name of ROOTS) { const root = from.roots?.[name]; if (isRoot(root)) take(root.children!, () => top ??= place(roots.other as Node, folder)); }
  // The checksum is of the old state. Without one the browser takes the file and makes its own.
  delete into.checksum;
  return { text: JSON.stringify({ ...into, version: into.version ?? 1 }, null, 3), ...result };
}
