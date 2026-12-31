import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { isTypeScript, sourceFiles } from './source-metrics.mjs';
import { scanExits } from './exit-gates.mjs';
import { scanStateGates } from './state-gates.mjs';

/**
 * Architecture gates that dependency-cruiser cannot express, checked on the TypeScript/JS AST (issues #12, #30).
 *
 * 1. rename-only-in-atomic-write: every state-file replacement goes through src/core/atomicWrite.ts, which retries the
 *    transient Windows lock codes (EPERM/EACCES/EBUSY) and never shares a temporary name between two saves.
 * 2. no-swallowed-string-escape: reject non-standard escape sequences (like `\s`, `\d`, `\.`) inside string/template
 *    literals (outside `String.raw`), where JavaScript silently drops the backslash and turns `\s` into `'s'`.
 * 3. connect-over-cdp-requires-is-local: every `connectOverCDP(...)` call must pass `{ isLocal: true }` so Playwright
 *    keeps local file paths for uploads instead of buffering or throwing at 50 MiB (issues #28, #36, #44).
 * 4-5. no-plaintext-secret-write and no-raw-sqlite-outside-stores: see scripts/state-gates.mjs (#117).
 * 6. types-only: the contracts between channels, planners and executors (TYPES_ONLY) hold no code (#201, #202).
 * 7-8. exit-has-a-name and window-names-its-session: see scripts/exit-gates.mjs (#510).
 */

export const ATOMIC_WRITE_MODULE = 'src/core/atomicWrite.ts';
const FS_MODULES = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);
const RENAMES = new Set(['rename', 'renameSync']);
const SIMPLE_ESCAPES = new Set(['n', 'r', 't', 'b', 'f', 'v', '\\', "'", '"', '`', '$', '\n', '\r', '\u2028', '\u2029']);
const isSourceScript = path => isTypeScript(path) || /\.(?:js|mjs|cjs)$/.test(path);

const normalize = path => path.replace(/\\/g, '/').replace(/^\.\//, '');

function rawLiteralSlice(text, node, source) {
  const start = node.getStart(source) + 1;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateTail(node)) {
    return text.slice(start, node.getEnd() - 1);
  }
  if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node)) {
    return text.slice(start, node.getEnd() - 2);
  }
  return null;
}

function findSwallowedEscapes(raw) {
  const bad = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') continue;
    const next = raw[i + 1];
    if (next === undefined) break;
    if (SIMPLE_ESCAPES.has(next)) {
      if (next === '\r' && raw[i + 2] === '\n') i += 2;
      else i += 1;
      continue;
    }
    if (next === '0' && !/[0-9]/.test(raw[i + 2] || '')) { i += 1; continue; }
    if (next === 'x' && /^[0-9a-fA-F]{2}/.test(raw.slice(i + 2))) { i += 3; continue; }
    if (next === 'u' && (/^[0-9a-fA-F]{4}/.test(raw.slice(i + 2)) || /^\{[0-9a-fA-F]+\}/.test(raw.slice(i + 2)))) {
      i += 1; continue;
    }
    bad.push(next);
    i += 1;
  }
  return bad;
}

function scanEscapes(path, text, source, violations) {
  const visit = node => {
    if (ts.isTaggedTemplateExpression(node) && node.tag.getText(source) === 'String.raw') {
      if (ts.isTemplateExpression(node.template)) {
        for (const span of node.template.templateSpans) visit(span.expression);
      }
      return;
    }
    const raw = rawLiteralSlice(text, node, source);
    if (raw !== null) {
      const bad = findSwallowedEscapes(raw);
      if (bad.length) {
        violations.push({
          path: normalize(path),
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          rule: 'no-swallowed-string-escape',
          message: `Non-standard escape \\${bad[0]} in string/template literal is silently swallowed by JS; use a real JS function/RegExp, \\\\${bad[0]}, or String.raw`
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

function hasTrueProperty(obj, key) {
  if (!ts.isObjectLiteralExpression(obj)) return false;
  return obj.properties.some(prop =>
    ts.isPropertyAssignment(prop) &&
    ((ts.isIdentifier(prop.name) && prop.name.text === key) || (ts.isStringLiteralLike(prop.name) && prop.name.text === key)) &&
    prop.initializer.kind === ts.SyntaxKind.TrueKeyword
  );
}

function scanConnectOverCdp(path, source, violations) {
  const visit = node => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'connectOverCDP') {
      if (node.arguments.length < 2 || !hasTrueProperty(node.arguments[1], 'isLocal')) {
        violations.push({
          path: normalize(path),
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          rule: 'connect-over-cdp-requires-is-local',
          message: 'connectOverCDP() must pass { isLocal: true } so Playwright treats the local browser as collocated (#44)'
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** Contracts that every side reads. Code in one of them would be shared by layers that must not know each other. */
export const TYPES_ONLY = new Set(['src/core/channel.ts', 'src/core/inputPlan.ts']);
function scanTypesOnly(path, source, violations) {
  if (!TYPES_ONLY.has(path)) return;
  for (const statement of source.statements) {
    const typeOnly = ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement) ||
      ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly || ts.isExportDeclaration(statement) && statement.isTypeOnly;
    if (!typeOnly) violations.push({ path, line: source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1,
      rule: 'types-only', message: 'This file is a contract and holds types only' });
  }
}

const MOUSE_AND_KEYS = 'src/capabilities/execution/CdpExecutor.ts';
/** Who may send input to a page (#202): mouse and keys, a finger, and what a person does in the live view. */
export const INPUT_EXECUTORS = new Set([MOUSE_AND_KEYS, 'src/browser/input/TouchExecutor.ts', 'src/browser/input/ReplayExecutor.ts']);
/** The pages of Waymark itself, where `input.click()` is a call of the DOM. */
const OWN_PAGES = /^src\/(?:web|app\/shell)\//;
/** Playwright's own clicks go out with a mouse whatever the page is operated with. */
const LOCATOR_INPUT = new Set(['click', 'dblclick', 'tap', 'hover', 'dragTo', 'press', 'pressSequentially']);
const LOCATOR = /(?:^|\.)(?:page|frame|locator|handle|element|control|input|button|submit)!?$|\.(?:first|last|nth|locator|getBy\w+)\([^)]*\)$/i;

function scanInput(path, source, violations) {
  const executor = INPUT_EXECUTORS.has(path), playwright = path === MOUSE_AND_KEYS;
  const devices = new Set(['mouse', 'keyboard', 'touchscreen']);
  const methods = new Set(['move', 'click', 'dblclick', 'down', 'up', 'wheel', 'press', 'type', 'insertText', 'tap']);
  const field = node => ts.isPropertyAccessExpression(node) ? node.name.text :
    ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : '';
  const visit = node => {
    const member = field(node);
    if (/(?:copilot|ReplayExecutor|manualInput|LiveContacts?)/i.test(path) &&
        ((ts.isStringLiteral(node) && /\/(?:providers\/|InputActor|HumanKeyboard|HumanDrag|typingCadence|pointerPlan)/.test(node.text)) ||
        (ts.isIdentifier(node) && /^(?:executePlan|planTypingSteps|planPointerPath|HumanKeyboard|InputActor)$/.test(node.text)))) {
      violations.push({ path, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        rule: 'manual-only', message: 'Manual input must not call an agent planner' });
    }
    const binding = ts.isBindingElement(node) && (node.propertyName || node.name).text;
    if (!executor && ts.isCallExpression(node)) {
      const first = node.arguments[0], method = field(node.expression), receiver = node.expression.expression?.getText(source) ?? '';
      const raw = method === 'send' && first && ts.isStringLiteralLike(first) && first.text.startsWith('Input.');
      if (raw || !OWN_PAGES.test(path) && LOCATOR_INPUT.has(method) && LOCATOR.test(receiver)) violations.push({ path, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        rule: 'input-port', message: raw ? `Only an executor sends ${first.text}` : `${receiver}.${method}() always is a mouse or a key; use clickControl or an executor` });
    }
    if (!playwright && ((devices.has(member) && (/page$/i.test(node.expression.getText(source)) || methods.has(field(node.parent)))) ||
        (devices.has(binding) && /page$/i.test(node.parent.parent.initializer?.getText(source) || '')))) {
      violations.push({ path, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        rule: 'input-port', message: 'Send browser input through the channel executor' });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** Violations of the architecture gates in one source text: [{ path, line, rule, message }]. */
export function scanSource(path, text) {
  const kind = /\.([mc]?js)$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
  const violations = [];
  scanEscapes(path, text, source, violations);
  scanConnectOverCdp(path, source, violations);
  scanInput(normalize(path), source, violations);
  scanTypesOnly(normalize(path), source, violations);
  scanStateGates(normalize(path), source, violations);
  scanExits(normalize(path), source, violations);
  if (normalize(path) === ATOMIC_WRITE_MODULE) return violations;

  const fsNames = new Set();
  const report = (node, what) => violations.push({
    path: normalize(path), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    rule: 'rename-only-in-atomic-write',
    message: `${what}: replace files through ${ATOMIC_WRITE_MODULE} (atomicWriteFile, atomicWriteFileSync, atomicRename, atomicRenameSync)`
  });
  const fsModule = node => node && ts.isStringLiteral(node) && FS_MODULES.has(node.text);

  const visit = node => {
    if (ts.isImportDeclaration(node) && fsModule(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.name) fsNames.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) fsNames.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (RENAMES.has(imported)) report(element, `imports ${imported} from '${node.moduleSpecifier.text}'`);
          // `import { promises } from 'fs'` is a namespace too.
          if (imported === 'promises') fsNames.add(element.name.text);
        }
      }
    } else if (ts.isExportDeclaration(node) && fsModule(node.moduleSpecifier)) {
      const clause = node.exportClause;
      if (!clause) report(node, `re-exports all of '${node.moduleSpecifier.text}'`);
      else if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const exported = (element.propertyName ?? element.name).text;
          if (RENAMES.has(exported)) report(element, `re-exports ${exported} from '${node.moduleSpecifier.text}'`);
        }
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && fsModule(node.moduleReference.expression)) {
      fsNames.add(node.name.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && fsModule(node.arguments[0])) {
      report(node, `imports '${node.arguments[0].text}' dynamically`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  // Second pass: uses of the namespaces found above (order of declarations does not matter).
  const isFsObject = expression => {
    if (ts.isIdentifier(expression)) return fsNames.has(expression.text);
    return ts.isPropertyAccessExpression(expression) && expression.name.text === 'promises' && ts.isIdentifier(expression.expression) && fsNames.has(expression.expression.text);
  };
  const uses = node => {
    if (ts.isPropertyAccessExpression(node) && RENAMES.has(node.name.text) && isFsObject(node.expression)) {
      report(node, `uses ${node.getText(source)}`);
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && RENAMES.has(node.argumentExpression.text) && isFsObject(node.expression)) {
      report(node, `uses ${node.getText(source)}`);
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name) && isFsObject(node.initializer)) {
      for (const element of node.name.elements) {
        const key = element.propertyName ?? element.name;
        if (ts.isIdentifier(key) && RENAMES.has(key.text)) report(element, `destructures ${key.text} from ${node.initializer.getText(source)}`);
      }
    }
    ts.forEachChild(node, uses);
  };
  if (fsNames.size) uses(source);
  return violations;
}

/** Violations in every TS/JS source file under `root` (default src). */
export function scanTree(root = 'src') {
  const violations = [];
  for (const path of sourceFiles(root, isSourceScript)) violations.push(...scanSource(path, readFileSync(path, 'utf8')));
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const violations = scanTree(process.argv[2] ?? 'src');
  for (const item of violations) console.error(`${item.path}:${item.line}: [${item.rule}] ${item.message}`);
  if (violations.length) process.exitCode = 1;
  else console.log('Architecture gates passed (rename-only-in-atomic-write, no-swallowed-string-escape, connect-over-cdp-requires-is-local, no-plaintext-secret-write, no-raw-sqlite-outside-stores, exit-has-a-name, window-names-its-session, input-port, manual-only, types-only).');
}
