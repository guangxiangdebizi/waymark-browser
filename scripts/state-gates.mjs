import ts from 'typescript';

/**
 * Gates on how state reaches the disk (#117), run with the other architecture gates.
 *
 * 4. no-plaintext-secret-write: a settings file may hold proxy logins and subscription addresses, so it is written only
 *    by src/core/secrets/ (saveSettings, sealSettingsFile), which replaces each secret by a reference first. A direct
 *    write of the settings file elsewhere could put a password back in plain text.
 * 5. no-raw-sqlite-outside-stores: a SQLite database is opened only by the modules listed in SQLITE_STORES. Each one has
 *    its entry in src/core/state/registry.ts (copied before upgrades, counted, backed up) and owns its schema; a new
 *    `new DatabaseSync(...)` elsewhere would be state that nothing copies, migrates or backs up.
 */

export const SECRETS_MODULES = 'src/core/secrets/';
/** Writers of a whole file. */
const WRITERS = new Set(['writeFileSync', 'writeFile', 'appendFile', 'appendFileSync', 'atomicWriteFile', 'atomicWriteFileSync']);
/** What names a settings file in a path expression. */
const SETTINGS_PATH = /\bsettingsFile\b|\bsettingsWriteTarget\b|['"`/](?:electron-)?settings\.json['"`]/;

/** The modules that open SQLite, and why each may. */
export const SQLITE_STORES = {
  'src/core/profileStore.ts': 'the profile store (#114)',
  'src/core/auth/tokenStore.ts': 'access tokens (#112)',
  'src/schedules/store.ts': 'schedules and their runs',
  'src/ecosystem/collect/store.ts': 'what strategies read of sites, and when (#330)',
  'src/core/state/registry.ts': 'counts rows, read only, for the inventory',
  'src/browser/backup/exporter.ts': 'takes consistent copies with VACUUM INTO for a backup (#116)',
  'src/browser/cookies/browserDatabases.ts': 'files of a browser, not of Waymark: copies of its History and site storage while an import runs (#87), and the icon it has for a page, read only (#508)'
};
const SQLITE = new Set(['node:sqlite', 'better-sqlite3', 'sqlite3']);

const lineOf = (source, node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
const calleeName = expression => ts.isIdentifier(expression) ? expression.text : ts.isPropertyAccessExpression(expression) ? expression.name.text : undefined;

/** The text a path argument stands for: the expression itself, or the initializer of the variable it names in this file. */
function pathText(argument, source, initializers) {
  if (ts.isIdentifier(argument) && initializers.has(argument.text)) return initializers.get(argument.text);
  return argument.getText(source);
}

export function scanStateGates(path, source, violations) {
  const inSecrets = path.startsWith(SECRETS_MODULES), isStore = Object.hasOwn(SQLITE_STORES, path);
  const initializers = new Map();
  const collect = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) initializers.set(node.name.text, node.initializer.getText(source));
    ts.forEachChild(node, collect);
  };
  collect(source);
  const report = (node, rule, message) => violations.push({ path, line: lineOf(source, node), rule, message });
  const sqliteHere = what => `${what}: only the stores in SQLITE_STORES (scripts/state-gates.mjs) open SQLite; give the data a store with its entry in src/core/state/registry.ts`;

  const visit = node => {
    if (!isStore && ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && SQLITE.has(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      const typeOnly = clause?.isTypeOnly || (!clause?.name && clause?.namedBindings && ts.isNamedImports(clause.namedBindings) && clause.namedBindings.elements.every(element => element.isTypeOnly));
      if (!typeOnly) report(node, 'no-raw-sqlite-outside-stores', sqliteHere(`imports '${node.moduleSpecifier.text}'`));
    }
    if (ts.isCallExpression(node)) {
      const first = node.arguments[0];
      if (!isStore && first && ts.isStringLiteralLike(first) && SQLITE.has(first.text)) report(node, 'no-raw-sqlite-outside-stores', sqliteHere(`loads '${first.text}'`));
      const name = calleeName(node.expression);
      if (!inSecrets && name && WRITERS.has(name) && first && SETTINGS_PATH.test(pathText(first, source, initializers))) {
        report(node, 'no-plaintext-secret-write', `${name}(${first.getText(source)}) writes a settings file directly: write it with saveSettings (src/core/secrets/settingsSecrets.ts), which seals proxy logins and subscription addresses first`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}
