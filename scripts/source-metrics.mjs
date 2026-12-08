import { readFileSync, readdirSync } from 'node:fs';
import ts from 'typescript';

export const isTypeScript = path => /\.(?:ts|cts|mts)$/.test(path);

export function* sourceFiles(directory, matches) {
  const entries = readdirSync(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) yield* sourceFiles(path, matches);
    else if (entry.isFile() && matches(path)) yield path;
  }
}

export function lineCount(text) {
  return text ? text.replace(/(?:\r\n|\n|\r)$/, '').split(/\r\n|\n|\r/).length : 0;
}

export function sizeVerdict(lines, limit, baseline) {
  const ceiling = baseline ?? limit;
  if (lines > ceiling) return 'reject';
  if (baseline === undefined) return 'pass';
  if (lines <= limit) return 'remove';
  if (lines < baseline) return 'lower';
  return 'pass';
}

function functionName(node, source) {
  if (ts.isConstructorDeclaration(node)) return 'constructor';
  if (node.name) {
    const prefix = ts.isGetAccessor(node) ? 'get ' : ts.isSetAccessor(node) ? 'set ' : '';
    return prefix + node.name.getText(source);
  }
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isSatisfiesExpression(parent)) {
    node = parent;
    parent = parent.parent;
  }
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    return parent.name.getText(source);
  }
  if (ts.isBinaryExpression(parent) && parent.right === node && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return parent.left.getText(source);
  }
  if (ts.isCallExpression(parent)) return `<callback:${parent.expression.getText(source)}>`;
  return '<anonymous>';
}

export function typeScriptMetrics(path, text = readFileSync(path, 'utf8')) {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const functions = [];
  const counts = new Map();
  const lineOf = pos => source.getLineAndCharacterOfPosition(pos).line + 1;

  function visit(node, scope) {
    if (ts.isFunctionLike(node) && node.body) {
      const base = [...scope, functionName(node, source)].join('::');
      const count = (counts.get(base) ?? 0) + 1;
      counts.set(base, count);
      const name = count === 1 ? base : `${base}#${count}`;
      const lines = lineOf(node.body.end - 1) - lineOf(node.body.getStart(source)) + 1;
      functions.push({ name, lines, line: lineOf(node.getStart(source)) });
      scope = [name];
    } else if (ts.isClassLike(node) || ts.isModuleDeclaration(node)) {
      scope = [...scope, node.name?.getText(source) ?? '<class>'];
    } else if ((ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) &&
               node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      scope = [...scope, node.name.getText(source)];
    }
    ts.forEachChild(node, child => visit(child, scope));
  }

  visit(source, []);
  return { lines: lineCount(text), functions };
}
