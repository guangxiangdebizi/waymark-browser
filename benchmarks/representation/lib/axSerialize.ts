/**
 * Deterministic serialisation of the browser's own full accessibility tree (CDP Accessibility.getFullAXTree).
 *
 * Rules `ax-clean/1` (documented in ../README.md, fixed before measuring, not tuned afterwards):
 *  1. Nodes with `ignored: true` are dropped; their non-ignored descendants move up to the nearest kept ancestor,
 *     in order.
 *  2. `InlineTextBox` nodes are dropped with their subtrees (layout fragments that repeat their StaticText parent).
 *  3. Unnamed structural wrappers (role generic, none or presentation, with no name, value, description or listed
 *     property) are spliced out; their children move up, in order.
 *  4. A StaticText child whose text equals its parent's non-empty name (whitespace-normalised) is dropped: the
 *     parent line already carries it.
 *  5. One line per kept node, indented two spaces per depth:
 *     role ["name"] [value="..."] [description="..."] [properties in the fixed order of AX_PROPERTIES]
 *     Strings are JSON-quoted. Boolean or tristate properties print as a bare key when true, `key=mixed` when
 *     mixed, and not at all when false; token properties are omitted when false/none/empty.
 *  6. Child order is CDP's childIds order (document order). Several roots (rare) are ordered by numeric nodeId.
 *  7. Frames: the main frame's tree first, then each other frame in Page.getFrameTree depth-first order, each
 *     after a header line `Frame <n>: <url>` with its tree indented one level.
 * Rules 3 and 4 can be switched off for the uncleaned diagnostic (ignored and InlineTextBox nodes still dropped).
 */
export const AX_RULES_VERSION = 'ax-clean/1';

export interface AXValue { type: string; value?: unknown }
export interface AXProperty { name: string; value: AXValue }
export interface AXNode {
  nodeId: string;
  ignored: boolean;
  role?: AXValue;
  name?: AXValue;
  description?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface KeptNode {
  role: string;
  name: string;
  value: string;
  description: string;
  props: Array<[string, string | true]>;
  backendDOMNodeId?: number;
  children: KeptNode[];
}

export interface AxOptions { splice: boolean; dedupeText: boolean }
export const CLEANED: AxOptions = { splice: true, dedupeText: true };
export const UNCLEANED: AxOptions = { splice: false, dedupeText: false };

/** Properties printed, in this order. Everything else CDP reports (focusable, focused, editable, settable,
 * live-region and relation properties such as labelledby/controls whose values are node ids) is not printed. */
export const AX_PROPERTIES = [
  'level', 'checked', 'pressed', 'selected', 'expanded', 'disabled', 'readonly', 'required', 'invalid',
  'multiselectable', 'modal', 'haspopup', 'autocomplete', 'orientation', 'valuemin', 'valuemax', 'valuetext', 'url'
] as const;

const SPLICE_ROLES = new Set(['generic', 'none', 'presentation']);
const norm = (text: string) => text.replace(/\s+/g, ' ').trim();
const str = (value: AXValue | undefined) => value?.value === undefined || value.value === null ? '' : String(value.value);

function formatProperty(prop: AXProperty): string | true | undefined {
  const { type, value } = prop.value;
  if (type === 'boolean' || type === 'booleanOrUndefined') return value === true || value === 'true' ? true : undefined;
  if (type === 'tristate') return value === 'mixed' ? 'mixed' : value === true || value === 'true' ? true : undefined;
  if (type === 'token') {
    const token = String(value ?? '');
    return token === '' || token === 'false' || token === 'none' ? undefined : token;
  }
  if (type === 'integer' || type === 'number') return value === undefined ? undefined : String(value);
  const text = value === undefined || value === null ? '' : String(value);
  return text ? JSON.stringify(text) : undefined;
}

function propertiesOf(node: AXNode): Array<[string, string | true]> {
  const byName = new Map((node.properties ?? []).map(prop => [prop.name, prop]));
  const out: Array<[string, string | true]> = [];
  for (const name of AX_PROPERTIES) {
    const prop = byName.get(name);
    if (!prop) continue;
    const shown = formatProperty(prop);
    if (shown !== undefined) out.push([name, shown]);
  }
  return out;
}

function numericOrder(a: string, b: string): number {
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Build the kept forest for one frame's node list. Independent of the order of `nodes`. */
export function cleanAxTree(nodes: AXNode[], options: AxOptions = CLEANED): KeptNode[] {
  const byId = new Map(nodes.map(node => [node.nodeId, node]));
  const roots = nodes.filter(node => node.parentId === undefined || !byId.has(node.parentId)).map(node => node.nodeId).sort(numericOrder);
  const visiting = new Set<string>();
  const build = (id: string): KeptNode[] => {
    const node = byId.get(id);
    if (!node || visiting.has(id)) return [];
    const role = str(node.role);
    if (role === 'InlineTextBox') return [];
    visiting.add(id);
    let children = (node.childIds ?? []).flatMap(build);
    visiting.delete(id);
    if (node.ignored) return children;
    const name = str(node.name), value = str(node.value), description = str(node.description), props = propertiesOf(node);
    if (options.splice && SPLICE_ROLES.has(role) && !name && !value && !description && props.length === 0) return children;
    if (options.dedupeText && norm(name)) children = children.filter(child => !(child.role === 'StaticText' && norm(child.name) === norm(name)));
    return [{ role, name, value, description, props, ...(node.backendDOMNodeId !== undefined ? { backendDOMNodeId: node.backendDOMNodeId } : {}), children }];
  };
  return roots.flatMap(build);
}

export function lineOf(node: KeptNode, depth: number): string {
  const parts = ['  '.repeat(depth) + node.role];
  if (node.name) parts.push(JSON.stringify(node.name));
  if (node.value) parts.push('value=' + JSON.stringify(node.value));
  if (node.description) parts.push('description=' + JSON.stringify(node.description));
  for (const [key, shown] of node.props) parts.push(shown === true ? key : `${key}=${shown}`);
  return parts.join(' ');
}

export function serializeForest(roots: KeptNode[], depth = 0): string[] {
  const lines: string[] = [];
  const walk = (node: KeptNode, level: number) => {
    lines.push(lineOf(node, level));
    for (const child of node.children) walk(child, level + 1);
  };
  for (const root of roots) walk(root, depth);
  return lines;
}

export function flatten(roots: KeptNode[]): KeptNode[] {
  const out: KeptNode[] = [];
  const walk = (node: KeptNode) => { out.push(node); node.children.forEach(walk); };
  roots.forEach(walk);
  return out;
}

export interface FrameTree { frameId: string; url: string; nodes: AXNode[] }

/** Serialise every captured frame: main frame (index 0) at depth 0, others under a `Frame <n>: <url>` header. */
export function serializeFrames(frames: FrameTree[], options: AxOptions = CLEANED): { text: string; kept: KeptNode[] } {
  const lines: string[] = [];
  const kept: KeptNode[] = [];
  frames.forEach((frame, index) => {
    const forest = cleanAxTree(frame.nodes, options);
    kept.push(...flatten(forest));
    if (index === 0) lines.push(...serializeForest(forest, 0));
    else lines.push(`Frame ${index}: ${frame.url}`, ...serializeForest(forest, 1));
  });
  return { text: lines.join('\n'), kept };
}
