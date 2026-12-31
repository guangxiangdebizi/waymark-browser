import ts from 'typescript';

/**
 * The gate on ways out of this computer (#510), run with the other architecture gates.
 *
 * 7. exit-has-a-name: a file that can open a connection or ask for a name stands in EXITS with what it reaches and on
 *    whose route. For a site there is one: that of the account. A new file fails here until somebody has decided it, so
 *    a road past the proxy of an account cannot be built by not thinking of it.
 * 8. window-names-its-session: a window or view of the desktop app that names no session gets the default one, which is
 *    an account's or nobody's.
 */

/**
 * On whose route a file reaches what it reaches.
 * account: on that of an account. Whatever a page, a task or an address in an account leads to goes this way and no other.
 * route:   what those routes are made of. It speaks to the proxy, and straight only where the account goes straight.
 * near:    only this computer, or the network around it: a browser's control port, another Waymark, a helper.
 * waymark: an errand of Waymark itself on this computer's own way, to an address that the person has set or the code
 *          names, never to one that comes from a page or belongs to what an account does. docs/proxy.md lists them.
 */
export const WAYS = new Set(['account', 'route', 'near', 'waymark']);
export const EXITS = {
  'src/app/claim.ts': ['near', 'asks whether the Waymark that has this data folder answers'],
  'src/app/desktopMain.ts': ['near', 'the window asks its own server'],
  'src/app/experiment/instance.ts': ['near', 'the Waymarks an experiment starts'],
  'src/app/inprocess.ts': ['near', "the control port of the app's own browser"],
  'src/app/installerRestart.ts': ['near', 'the running Waymark that an installer replaces'],
  'src/app/netFetch.ts': ['account', "downloads, sign-in checks, icons and the check of an exit, in the account's session or its twin without cookies"],
  'src/app/personaApplier.ts': ['near', "names the session of Waymark's own pages, which sessionProxy.ts closes"],
  'src/app/sessionProxy.ts': ['route', "gives every session of the window its route: the account's, or none beyond this computer. One session loads nothing and asks the system for its proxy, for which Chromium may have to read the system's script"],
  'src/app/tabCapture.ts': ['near', "the control port of the app's own browser"],
  'src/browser/Cookies.ts': ['near', 'the control port of a browser that cookies are read from; assertDevToolsNearby refuses any address on the internet'],
  'src/browser/cookies/cdpJar.ts': ['near', 'opens a closed profile in its own browser to read its cookies: no page, and no name is looked up'],
  'src/browser/cookies/cookieExtractor.ts': ['near', 'the bridge of a browser on this computer'],
  'src/browser/cookies/readerBrowser.ts': ['near', 'opens copies of files in a browser to read site storage: empty pages, and no name is looked up'],
  'src/browser/cookies/storageTransfer.ts': ['near', 'the same control port as Cookies.ts, checked there'],
  'src/browser/engine/cdpEcho.ts': ['near', 'the control port of a browser Waymark started'],
  'src/browser/engine/handover/adopt.ts': ['near', 'the process that kept a browser open during an update'],
  'src/browser/engine/handover/cdpWire.ts': ['near', 'the control port of a browser that was kept open'],
  'src/browser/engine/NonChromiumEngines.ts': ['account', "starts Camoufox and Firefox with the account's proxy"],
  'src/browser/engine/ownedProcess.ts': ['near', 'the control port of a browser that is to close'],
  'src/browser/engine/StealthCdpProxy.ts': ['near', 'stands between Waymark and the control port of its browser'],
  'src/browser/engine/stealthChromium.ts': ['account', "starts Chrome, Edge and Chromium with the account's proxy (chromeLaunchOptions), and asks their control port"],
  'src/browser/network/coreInstall.ts': ['waymark', 'fetches the core of the proxy pool, checked by its hash, from GitHub or where the settings say'],
  'src/browser/network/dial.ts': ['route', 'the connections of the bridge: to the proxy, or to the site where the account goes straight'],
  'src/browser/network/feedBook.ts': ['waymark', 'looks up the names that a public list of proxies leads to, before Pool.ts reads them'],
  'src/browser/network/idleEcho.ts': ['route', 'asks where an account at rest leaves, over its proxy; and the tunnel to it'],
  'src/browser/network/mihomo.ts': ['near', "the control port of the pool's core"],
  'src/browser/network/Pool.ts': ['waymark', 'reads the subscriptions and lists of proxies in the settings'],
  'src/browser/network/poolIngress.ts': ['route', "an account's port of the pool, to the core on this computer"],
  'src/browser/network/ProfileTransport.ts': ['account', 'ownRequests: refuses what has to go through a proxy that Node does not know'],
  'src/browser/network/ProxyBridge.ts': ['route', "an account's bridge to its proxy; without a way it answers 502"],
  'src/browser/network/proxyReason.ts': ['near', 'after a page failed: whether an address of the own network takes a connection without the proxy. Sends nothing, and asks for no name that the account keeps from this computer'],
  'src/browser/network/resolverProbe.ts': ['waymark', 'asks the name servers in the settings for the servers of the pool'],
  'src/browser/network/systemFetch.ts': ['waymark', "the models of the assistant and the question for a newer version, on the system's way"],
  'src/capabilities/providers/WebhookNotifier.ts': ['waymark', 'the webhooks in the settings'],
  'src/core/instances.ts': ['near', 'the other Waymarks on this computer'],
  'src/http/cdpLeaseApi.ts': ['near', 'the control port that is lent to a program'],
  'src/schedules/analysis.ts': ['near', 'a model on this computer'],
  'src/sync/storage/http.ts': ['waymark', 'the storage that profiles are kept in sync through']
};

/** Pages that run in a browser. They may ask their own server for something and nobody else, by their policy (src/web/console.ts) and in the window by their session (src/app/sessionProxy.ts). */
const PAGES = /^src\/app\/shell\/[^/]+\.js$/;

/** What each module offers that opens nothing: a server listens, an address is only looked at. */
const HARMLESS = new Set(['createServer', 'Server', 'isIP', 'isIPv4', 'isIPv6', 'BlockList', 'SocketAddress', 'STATUS_CODES', 'METHODS', 'maxHeaderSize', 'ServerResponse', 'IncomingMessage', 'WebSocketServer',
  'setDefaultAutoSelectFamilyAttemptTimeout', 'getDefaultAutoSelectFamilyAttemptTimeout', 'getCACertificates', 'createSecureContext']);
const NETWORK = /^(?:node:)?(?:net|tls|http|https|http2|dgram|dns|dns\/promises)$|^(?:undici|ws)$/;
const OPENERS = new Set(['WebSocket', 'EventSource', 'XMLHttpRequest', 'WebTransport', 'RTCPeerConnection']);
const SESSIONS = new Set(['fromPartition', 'fromPath', 'defaultSession']);
const WINDOWS = new Set(['BrowserWindow', 'WebContentsView', 'BrowserView']);
/** What starts a browser, which then goes where its switches let it. */
const LAUNCHES = new Set(['launchPersistentContext', 'launchServer']), OWN_FOLDER = /^--user-data-dir=/;
/** Playwright's own requests leave from Node. */
const REQUESTS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'fetch']);

function member(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
}

function electronNames(source) {
  const aliases = new Map(), namespaces = new Set();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !/^electron(?:\/main)?$/.test(statement.moduleSpecifier.text) || statement.importClause?.isTypeOnly) continue;
    const { name, namedBindings } = statement.importClause ?? {};
    if (name) namespaces.add(name.text);
    if (!namedBindings) continue;
    if (ts.isNamespaceImport(namedBindings)) namespaces.add(namedBindings.name.text);
    else for (const item of namedBindings.elements) if (!item.isTypeOnly) aliases.set(item.name.text, (item.propertyName ?? item.name).text);
  }
  return node => {
    if (ts.isIdentifier(node)) return aliases.get(node.text) ?? node.text;
    if (member(node) && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) return member(node);
  };
}

/** A later spread can replace the setting. A WebContentsView may instead reuse already owned contents. */
function setting(options, name) {
  if (!options || !ts.isObjectLiteralExpression(options)) return;
  for (let i = options.properties.length - 1; i >= 0; i--) {
    const prop = options.properties[i];
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) return;
    if (prop.name.text !== name) continue;
    if (ts.isShorthandPropertyAssignment(prop)) return prop.name;
    if (!ts.isPropertyAssignment(prop)) return;
    const value = prop.initializer;
    if (value.kind === ts.SyntaxKind.NullKeyword || ts.isIdentifier(value) && value.text === 'undefined') return;
    return value;
  }
}

/** Whether a name means something of this file here: a parameter or a variable of what stands around it. */
function bound(node, name) {
  const names = pattern => ts.isIdentifier(pattern) ? pattern.text === name : pattern.elements.some(element => ts.isBindingElement(element) && names(element.name));
  for (let up = node.parent; up; up = up.parent) {
    if (up.parameters?.some(parameter => names(parameter.name))) return true;
    if (up.name && ts.isFunctionLike(up) && ts.isIdentifier(up.name) && up.name.text === name && !ts.isMethodDeclaration(up)) return true;
    for (const statement of ts.isBlock(up) || ts.isSourceFile(up) || ts.isCaseClause(up) ? up.statements : []) {
      if (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(item => names(item.name))) return true;
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return true;
      if (ts.isImportDeclaration(statement) && statement.importClause && (statement.importClause.name?.text === name || statement.importClause.namedBindings && ts.isNamedImports(statement.importClause.namedBindings) && statement.importClause.namedBindings.elements.some(item => item.name.text === name))) return true;
    }
  }
  return false;
}

/** What in a source text can open a connection or ask for a name: [{ node, what }]. */
export function waysOut(source, electron = electronNames(source)) {
  const found = [], modules = new Map();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause || statement.importClause.isTypeOnly) continue;
    const from = statement.moduleSpecifier.text, { name, namedBindings } = statement.importClause;
    if (!NETWORK.test(from)) continue;
    if (name) modules.set(name.text, from);
    if (namedBindings && ts.isNamespaceImport(namedBindings)) modules.set(namedBindings.name.text, from);
    if (namedBindings && ts.isNamedImports(namedBindings)) for (const element of namedBindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      // A type may be imported without the word.
      if (!element.isTypeOnly && !HARMLESS.has(imported) && !typeOnly(source, element.name.text)) found.push({ node: element, what: `${imported} of ${from}` });
    }
  }
  const visit = node => {
    if (ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && node.text === 'fetch' && !isLabel(node) && !bound(node, 'fetch')) found.push({ node, what: 'fetch' });
    // The module itself, as in `(secure ? https : http).request(...)`; what is harmless in it is named after it.
    if (ts.isIdentifier(node) && modules.has(node.text) && !isLabel(node) && !(ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node && HARMLESS.has(node.parent.name.text))) {
      found.push({ node, what: `${ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? `${node.parent.name.text} of ` : ''}${modules.get(node.text)}` });
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && OWN_FOLDER.test(node.text)) found.push({ node, what: 'starts a browser' });
    const name = member(node);
    if (name) {
      const on = node.expression, owner = electron(on);
      if (LAUNCHES.has(name) || name === 'launch' && ts.isIdentifier(on) && /^(?:chromium|firefox|webkit)$/.test(on.text)) found.push({ node, what: `${name} of Playwright` });
      if (name === 'fetch' && ['globalThis', 'window', 'self', 'global', 'net'].includes(owner)) found.push({ node, what: `${owner}.fetch` });
      if (name === 'request' && owner === 'net') found.push({ node, what: 'net.request of Electron' });
      if (SESSIONS.has(name) && owner === 'session') found.push({ node, what: `session.${name}` });
      if (name === 'sendBeacon') found.push({ node, what: name });
      if (REQUESTS.has(name) && ts.isPropertyAccessExpression(on) && on.name.text === 'request' && ts.isCallExpression(node.parent) && node.parent.expression === node) found.push({ node, what: `request.${name} of Playwright` });
      if (name === 'fetch' && ts.isIdentifier(on) && on.text === 'route') found.push({ node, what: 'route.fetch of Playwright' });
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && OPENERS.has(node.expression.text)) found.push({ node, what: node.expression.text });
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(node.expression) && node.expression.text === 'require') && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) && NETWORK.test(node.arguments[0].text)) found.push({ node, what: `loads ${node.arguments[0].text}` });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The name of a property, a member or a type, not the function. */
function isLabel(node) {
  const { parent } = node;
  return ts.isPropertyAccessExpression(parent) && parent.name === node || (ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent) || ts.isPropertySignature(parent) || ts.isPropertyDeclaration(parent) || ts.isParameter(parent)
    || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isBindingElement(parent) || ts.isVariableDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent)) && (parent.name === node || parent.propertyName === node) || ts.isTypeQueryNode(parent);
}
/** Imported only to say what something is. */
function typeOnly(source, name) {
  let used = false;
  const visit = node => {
    if (used || ts.isTypeNode(node) || ts.isImportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    // A constant of a class opens nothing, as `WebSocket.OPEN`.
    if (ts.isIdentifier(node) && node.text === name && !(ts.isPropertyAccessExpression(node.parent) && (node.parent.name === node || /^[A-Z_]+$/.test(node.parent.name.text)))) { used = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return !used;
}

export function scanExits(path, source, violations) {
  const electron = electronNames(source);
  const report = (node, rule, message) => violations.push({ path, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule, message });
  if (!Object.hasOwn(EXITS, path) && !PAGES.test(path)) {
    const [first] = waysOut(source, electron);
    if (first) report(first.node, 'exit-has-a-name', `${first.what}: this file can leave the computer and has no line in EXITS (scripts/exit-gates.mjs). What a page, a task or an account leads to goes out through ownRequests (src/browser/network/ProfileTransport.ts); anything else gets its line there, with what it reaches and on whose route`);
  }
  const visit = node => {
    if (ts.isNewExpression(node)) {
      const kind = electron(node.expression), options = node.arguments?.[0];
      if (WINDOWS.has(kind) && !setting(setting(options, 'webPreferences'), 'session') && !(kind === 'WebContentsView' && setting(options, 'webContents'))) {
        report(node, 'window-names-its-session', `new ${kind}() names no session: uiSession() for a page of Waymark, the account's for a site`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

/** Entries of EXITS that name a file without a way out: they would excuse whatever comes into it next. */
export function idleExits(read) {
  return Object.keys(EXITS).filter(path => {
    let text;
    try { text = read(path); } catch { return true; }
    return !waysOut(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, /\.[mc]?js$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS)).length;
  });
}
