import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { isTypeScript, sourceFiles } from '../../scripts/source-metrics.mjs';

/**
 * Finds what goes through a whole folder or file in one go: it holds up its thread for as long as that takes, and one
 * thread answers every request (#262). `inThread(module, name)` counts as the way out, not as such a call.
 */
const WALKS = new Set(['readdirSync', 'opendirSync', 'cpSync', 'forEachLine']);
const isWalk = (node: ts.CallExpression): string | undefined => {
  const name = ts.isIdentifier(node.expression) ? node.expression.text : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
  if (WALKS.has(name)) return name;
  return name === 'rmSync' && /\brecursive: true\b/.test(node.arguments[1]?.getText() ?? '') ? name : undefined;
};

const nameOf = (node: ts.Node): string | undefined => {
  const named = node as ts.Node & { name?: ts.Node };
  if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) return named.name?.getText();
  return ts.isConstructorDeclaration(node) ? 'constructor' : undefined;
};

export function walksIn(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true), found: string[] = [];
  const visit = (node: ts.Node, inside: string) => {
    const walk = ts.isCallExpression(node) ? isWalk(node) : undefined;
    if (walk) found.push(`${path} ${inside}: ${walk}`);
    // The outermost named thing: what a caller can reach.
    ts.forEachChild(node, child => visit(child, inside || nameOf(node) || ''));
  };
  visit(source, '');
  return [...new Set(found)];
}

export const walksOfSource = (): string[] => ([...sourceFiles('src', isTypeScript)] as string[])
  .flatMap(path => walksIn(path.replaceAll('\\', '/').replace(/^src\//, ''), readFileSync(path, 'utf8'))).sort();

/** Every one there is, by the reason it holds up nobody. A new one gets its reason here, or `inThread` (core/thread.ts), or the promises of node:fs. */
export const WALKS_ALLOWED: ReadonlyArray<{ why: string; at: readonly string[] }> = [
  { why: 'Runs in a thread of its own, or in the command line.', at: [
    'audit/ledgerRead.ts eventsOf: forEachLine', 'audit/ledgerSweep.ts findInLedger: forEachLine', 'audit/ledgerSweep.ts holdsOlder: forEachLine', 'audit/ledgerSweep.ts sweepFolder: readdirSync', 'audit/ledgerSweep.ts sweepLedger: forEachLine',
    'browser/backup/archiveSpec.ts filesOfFolder: readdirSync', 'browser/backup/exporter.ts createBackup: rmSync', 'browser/backup/restorer.ts finish: rmSync',
    'browser/backup/restorer.ts restoreBackup: rmSync', 'browser/backup/restorer.ts stage: rmSync', 'core/files.ts removeNow: rmSync',
    'browser/cookies/leveldb.ts readLevelDb: readdirSync', 'browser/cookies/sourceFiles.ts copyOut: rmSync', 'browser/cookies/sourceFiles.ts filesIn: readdirSync',
    'schedules/watched.ts changedSince: readdirSync', 'schedules/folderLook.ts lookInto: readdirSync', 'core/state/inventory.ts unknownFiles: readdirSync', 'core/state/registry.ts STATE_REGISTRY: readdirSync', 'core/state/registry.ts names: readdirSync'] },
  { why: 'At the start, before anybody is answered.', at: [
    'app/windowsShortcuts.ts followShortcuts: readdirSync', 'app/windowsShortcuts.ts standsWithOthers: readdirSync', 'core/state/copies.ts copyAll: readdirSync', 'core/state/copies.ts copyAll: rmSync', 'core/state/copies.ts copiesIn: readdirSync',
    'core/state/copies.ts copyState: rmSync', 'core/state/copies.ts digest: readdirSync', 'core/plaza/builtinPacks.ts takeInPacksBeside: readdirSync', 'tasks/TaskStore.ts files: readdirSync'] },
  { why: 'Reads the names of one folder with an entry for each profile, browser, instance, site, package, skill, icon of the start menu or 10 MB of ledger.', at: [
    'app/windowsShortcuts.ts shareStartMenuIcon: readdirSync', 'browser/auth/ProfileImport.ts putBack: readdirSync', 'core/atomicWrite.ts settleWrites: readdirSync', 'browser/cookies/readerBrowser.ts databaseFolders: readdirSync',
    'core/instances.ts installedPorts: readdirSync', 'ecosystem/plaza/extractions.ts own: readdirSync',
    'audit/AuditWriter.ts listRotatedSegments: readdirSync', 'browser/cookies/browserDiscovery.ts discoverSources: readdirSync', 'browser/engine/providers/builtin.ts playwrightChromium: readdirSync',
    'browser/extensions/ExtensionStore.ts list: readdirSync', 'browser/extensions/extensionLaunch.ts browserBrand: readdirSync', 'browser/persona/IdentityResolver.ts hasBrowsingData: readdirSync',
    'browser/persona/IdentityResolver.ts nonEmptyFolder: readdirSync', 'browser/persona/IdentityResolver.ts presentedBefore: readdirSync', 'browser/persona/deviceTemplates.ts scanHardwareUsage: readdirSync',
    'core/engineState.ts hasCompactedLevelDb: readdirSync', 'core/pythonResolver.ts hasDdddocrSitePackage: readdirSync', 'core/secrets/protect.ts folders: readdirSync',
    'core/state/handoverRecord.ts browserRecords: readdirSync', 'core/state/inventory.ts folders: readdirSync', 'ecosystem/plaza/sources.ts folderPackages: readdirSync',
    'ecosystem/workflowManifests.ts discoverWorkflows: readdirSync', 'schedules/runFiles.ts list: readdirSync', 'sync/place.ts clearLeftovers: readdirSync', 'tasks/skills.ts skillNames: readdirSync'] },
  { why: 'Removes one download, package, extension or skill, or what a failed step just made.', at: [
    'browser/Downloads.ts fetch: rmSync', 'browser/Downloads.ts save: rmSync', 'browser/backup/restorer.ts swap: rmSync', 'browser/extensions/ExtensionStore.ts place: rmSync',
    'browser/extensions/ExtensionStore.ts remove: rmSync', 'core/secrets/KeyRotation.ts backUp: rmSync', 'core/secrets/KeyRotation.ts clean: rmSync', 'ecosystem/plaza/registry.ts remove: rmSync', 'tasks/skills.ts save: rmSync'] },
  { why: 'Another program than the server, or tests only.', at: ['app/experiment/instance.ts sweep: rmSync', 'app/experiment/main.ts record: readdirSync', 'audit/AuditLog.ts all: forEachLine'] }
];
