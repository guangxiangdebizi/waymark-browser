import { cruise } from 'dependency-cruiser';
import extractOptions from 'dependency-cruiser/config-utl/extract-depcruise-options';
import config from '../.dependency-cruiser.cjs';
import { isTypeScript, sourceFiles, typeScriptMetrics } from './source-metrics.mjs';

const files = new Map([...sourceFiles('src', path => isTypeScript(path) && !/\.d\.(?:ts|cts|mts)$/.test(path))]
  .map(path => [path, { ...typeScriptMetrics(path), imports: new Set(), fanIn: 0 }]));
const options = await extractOptions('./.dependency-cruiser.cjs');
const { output } = await cruise(['src'], { ...options, outputType: 'json' });
for (const { source, dependencies } of JSON.parse(output).modules) {
  const file = files.get(source);
  if (!file) continue;
  for (const { resolved, couldNotResolve } of dependencies) {
    if (!couldNotResolve && files.has(resolved)) file.imports.add(resolved);
  }
  for (const target of file.imports) files.get(target).fanIn++;
}

function cycles(graph) {
  const indices = new Map();
  const low = new Map();
  const stack = [];
  const active = new Set();
  const groups = [];

  function visit(path) {
    const index = indices.size;
    indices.set(path, index);
    low.set(path, index);
    stack.push(path);
    active.add(path);
    for (const target of graph.get(path).imports) {
      if (!indices.has(target)) {
        visit(target);
        low.set(path, Math.min(low.get(path), low.get(target)));
      } else if (active.has(target)) {
        low.set(path, Math.min(low.get(path), indices.get(target)));
      }
    }
    if (low.get(path) !== index) return;
    const group = [];
    let member;
    do {
      member = stack.pop();
      active.delete(member);
      group.push(member);
    } while (member !== path);
    if (group.length > 1 || graph.get(path).imports.has(path)) groups.push(group.sort());
  }

  for (const path of graph.keys()) if (!indices.has(path)) visit(path);
  return groups.sort((a, b) => b.length - a.length || a[0].localeCompare(b[0], 'en'));
}

const layers = config.layers.map(({ name, path }) => ({ name, pattern: new RegExp(path), files: 0, lines: 0 }));
const unmapped = { name: '(unmapped)', files: 0, lines: 0 };
const layerOf = path => layers.find(({ pattern }) => pattern.test(path)) ?? unmapped;
const edges = new Map();
let total = 0;
for (const [path, file] of files) {
  const from = layerOf(path);
  from.files++;
  from.lines += file.lines;
  total += file.lines;
  for (const target of file.imports) {
    const to = layerOf(target);
    if (from === to) continue;
    const edge = `${from.name} -> ${to.name}`;
    edges.set(edge, (edges.get(edge) ?? 0) + 1);
  }
}

const largest = [...files].sort(([, a], [, b]) => b.lines - a.lines).slice(0, 15);
const big = [...files].flatMap(([path, file]) => file.functions.filter(fn => fn.lines >= 150).map(fn => ({ path, ...fn })));
console.log(`files ${files.size}, lines ${total}`);
console.log('\n== layers');
for (const layer of [...layers, ...(unmapped.files ? [unmapped] : [])]) {
  console.log(`${layer.name.padEnd(14)} ${String(layer.files).padStart(3)} files ${String(layer.lines).padStart(6)} lines`);
}
console.log('\n== largest files');
for (const [path, file] of largest) {
  console.log(`${String(file.lines).padStart(6)}  ${path}  imports=${file.imports.size} fanIn=${file.fanIn}`);
}
console.log('\n== functions >= 150 lines');
for (const fn of big.sort((a, b) => b.lines - a.lines)) console.log(`${fn.path}:${fn.line}  ${fn.name} (${fn.lines} lines)`);
console.log('\n== import cycles (strongly connected groups)');
for (const group of cycles(files)) console.log(`[${group.length}] ${group.join(', ')}`);
console.log('\n== cross-layer imports');
for (const [edge, count] of [...edges].sort(([a, n], [b, m]) => m - n || a.localeCompare(b, 'en'))) {
  console.log(`${String(count).padStart(3)}  ${edge}`);
}
