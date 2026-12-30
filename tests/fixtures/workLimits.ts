import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { isTypeScript, sourceFiles } from '../../scripts/source-metrics.mjs';

/**
 * Finds the fixed numbers that can stop or shorten work: the largest value a tool or setting takes, a constant that is
 * named as a limit, a value cut down to a number, a `most` in a table of rules, and a refusal above one (#220). Texts up
 * to 4096 characters are names, addresses and notes, whose length is an input check.
 */
const TEXT = 4096;
const LIMIT_NAME = /(?:^|_)(?:MAX|LIMIT|MOST|CAP|KEPT)(?:_|$)/;

function valueOf(node: ts.Node): number | undefined {
  const text = node.getText().replaceAll('_', '');
  return /^[\d.\s*+eE()-]+$/.test(text) && /\d/.test(text) ? Number(new Function(`return ${text}`)()) : undefined;
}
const constant = (node: ts.Node) => /^[A-Z][A-Z0-9_]{3,}$/.test(node.getText());

function limitsIn(text: string): string[] {
  const source = ts.createSourceFile('source.ts', text, ts.ScriptTarget.Latest, true), found: string[] = [];
  const note = (node: ts.Node) => found.push(node.getText().replace(/\s+/g, ' ').slice(0, 90).trim());
  const refusals = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && [ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken].includes(node.operatorToken.kind)
      && (valueOf(node.right)! >= 10 || constant(node.right))) note(node);
    ts.forEachChild(node, refusals);
  };
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const { name: { text: name }, expression: on } = node.expression, [first] = node.arguments;
      if (name === 'max' && on.getText() !== 'Math' && first) {
        const value = valueOf(first), words = /^z\s*\.string\(/.test(on.getText()) || !/^z\b/.test(on.getText());
        if (value === undefined ? !constant(first) || !words : !words || value > TEXT) note(node);
      }
      if (name === 'min' && on.getText() === 'Math' && node.arguments.some(item => valueOf(item)! >= 100 || constant(item))) note(node);
    }
    if ((ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node)) && node.initializer && LIMIT_NAME.test(node.name.getText()) && valueOf(node.initializer) !== undefined) note(node);
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'most') note(node.parent);
    if (ts.isIfStatement(node) && /^\{?\s*throw\b/.test(node.thenStatement.getText())) refusals(node.expression);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** Everything a tool call, or its counterpart over HTTP, can reach, and the formats of recipes, site packs and schedules. */
export const SCANNED = ['src/mcp', 'src/browser', 'src/challenge', 'src/tasks', 'src/http', 'src/audit', 'src/capabilities', 'src/core', 'src/ecosystem', 'src/schedules', 'src/assistant'];

const nameOf = (path: string) => path.replaceAll('\\', '/').replace(/^src\//, '');
const inFolder = (folder: string) => ([...sourceFiles(folder, isTypeScript)] as string[]).flatMap(path => limitsIn(readFileSync(path, 'utf8')).map(limit => `${nameOf(path)}: ${limit}`));
export const fixedLimits = Object.assign((): string[] => [...new Set(SCANNED.flatMap(inFolder))].sort(), { inText: (text: string): string[] => [...new Set(limitsIn(text))].sort() });

/**
 * Every fixed number left that a tool call can meet, by the reason it stays (#220). A quantity of work has no place here
 * without one: it gets a good default, which the caller or a setting changes, and what stops it is the measured state of
 * the computer. An entry is the file and the text of the limit, so a changed number asks for its reason again.
 */
export const WORK_LIMITS: ReadonlyArray<{ why: string; at: readonly string[] }> = [
  { why: 'HTTP framing: network.ingressHeaderBytes sets the parser size in both directions.', at: [
    'browser/network/localProxy.ts: DEFAULT_MAX_HEADER_BYTES = 64 * 1024'
  ] },
  { why: 'The settings raise it, and the refusal names the setting.', at: [
    'browser/Downloads.ts: DEFAULT_MAX_BYTES = 50 * 1024 * 1024'
  ] },
  { why: 'Node timers accept a signed 32-bit delay. A longer lease rearms until its actual expiry.', at: [
    'browser/network/poolIngress.ts: Math.min(2 ** 31 - 1, until - Date.now())'
  ] },
  { why: 'A part of a file, for a message of the transport; `offset` and `done` lead on to the rest.', at: [
    'browser/cookies/idbTransfer.ts: Math.min(10_000, Math.floor(count * Math.min(8, ANSWER_CHARS / text.length)))',
    'browser/Downloads.ts: CHUNK_LIMIT = 4 * 1024 * 1024',
    'browser/Downloads.ts: Math.min(Math.max(1, length), CHUNK_LIMIT)'
  ] },
  { why: 'Rules against a package from somebody else, which runs with the sign-ins of the person. The reason of each stands beside its number and in the refusal, and a package of one\'s own has none of them.', at: [
    'core/plaza/foreignLimits.ts: MAX_MANIFEST_CHARS = 512 * 1024',
    'core/plaza/foreignLimits.ts: { most: 12, of: \'fields\', at: /^ui\\.\\d+\\.form\\.fields$/, why: \'a card has to fit on one pa',
    'core/plaza/foreignLimits.ts: { most: 16, of: \'parts of a command\', at: /^capability\\.command$/, why: \'you read the whol',
    'core/plaza/foreignLimits.ts: { most: 2 * MINUTE, of: \'milliseconds\', at: /^capability\\.timeoutMs$/, why: \'every action',
    'core/plaza/foreignLimits.ts: { most: 20, of: \'phases\', at: /^automation\\.recipe\\.phases$/, why: \'each may hold the prof',
    'core/plaza/foreignLimits.ts: { most: 20, of: \'rounds of a repeat\', at: /^automation\\.recipe\\.phases\\.\\d+\\.(?:.*\\.)?(?<!',
    'core/plaza/foreignLimits.ts: { most: 20, of: \'sites\', at: /^(?:automation\\.recipe|sitePack)\\.origins$/, why: \'each is a',
    'core/plaza/foreignLimits.ts: { most: 200, of: \'steps\', at: /^automation\\.steps$/, why: \'they run one after another with',
    'core/plaza/foreignLimits.ts: { most: 2000, of: \'rows of a list\', at: /^automation\\.recipe\\.phases\\.\\d+\\.(?:.*\\.)?max$/,',
    'core/plaza/foreignLimits.ts: { most: 30 * MINUTE, of: \'milliseconds for one phase\', at: /^automation\\.recipe\\.phases\\.\\',
    'core/plaza/foreignLimits.ts: { most: 40, of: \'checks\', at: /^automation\\.recipe\\.checks$/, why: \'each one that fails ke',
    'core/plaza/foreignLimits.ts: { most: 40, of: \'permissions\', at: /^permissions$/, why: \'you read each one before you all',
    'core/plaza/foreignLimits.ts: { most: 50, of: \'files\', at: /^files$/, why: \'every file is read and hashed whenever the l',
    'core/plaza/foreignLimits.ts: { most: 8, of: \'cards\', at: /^ui$/, why: \'they share one page of the console with everythi',
    'core/plaza/foreignLimits.ts: { most: 8, of: \'routes for one purpose\', at: /^sitePack\\.purposes\\..+\\.routes$/, why: \'whe'
  ] },
  { why: 'A default. The step of the recipe, or the plan, names another number.', at: [
    'schedules/rounds.ts: MAX_AGE_DAYS = 14'
  ] },
  { why: 'How much one run gets at once. What is left goes to the next run, which starts right after it.', at: [
    'schedules/arrivals.ts: MOST_AT_ONCE = 1000'
  ] },
  { why: 'A folder in which each look would take longer than the work it is for. The list says so, and a narrower pattern is the way out.', at: [
    'schedules/folderLook.ts: MOST_FILES = 100_000',
    'schedules/folderLook.ts: files.push([path, info.size, info.mtimeMs]) > MOST_FILES'
  ] },
  { why: 'Where a result goes, not how large it may be: above this it is a file beside the record, whole, and the record has its beginning.', at: [
    'schedules/results.ts: RESULT_LIMIT = 256 * 1024'
  ] },
  { why: 'When a visit counts for a comparison or is still made up for. It decides about times and not about amounts; the plans say how often.', at: [
    'schedules/store.ts: MAX_LATE = 6 * 3600_000',
    'schedules/tracking.ts: Math.min((period ?? 0) / 10, 1_800_000)'
  ] },
  { why: 'A page of a list; `nextBefore` in the answer asks for the next one.', at: [
    'tasks/api.ts: Math.min(500, Math.trunc(Number(limit) || 50))'
  ] },
  { why: 'Kept in memory for the next few calls and gone after them. detail: "full", save: true, the ledger or a new call has it all.', at: [
    'mcp/replyBudget.ts: KEPT_CHARS = 16_000_000',
    'mcp/replyBudget.ts: KEPT_FIELDS = 64',
    'mcp/replyBudget.ts: Math.min(own, BRIEF_CHARS)',
    'browser/perception/snapshotDiff.ts: KEPT_PARTS = 24',
    'audit/AuditLog.ts: private static readonly RECENT_LIMIT = 1000;'
  ] },
  { why: 'Every site has to answer, four at a time and up to 8 s each, within one call. The refusal says to pass the others in another call.', at: [
    'browser/AuthProbe.ts: AUTH_MAX_SITES = 20'
  ] },
  { why: 'The reply says how many visible frames it leaves out, and `act {frame}` reaches each of them. snapshot asks the frames one after another, up to 3 s each, within one call.', at: [
    'browser/perception/shownFrames.ts: MAX_FRAMES = 10'
  ] },
  { why: 'The longest a timer of Node.js can wait, 24.8 days; a longer one fires at once.', at: [
    'core/deadline.ts: Math.min(ms, LONGEST_TIMER_MS)',
    'core/deadline.ts: deadlineMs <= LONGEST_TIMER_MS',
    'http/accessControl.ts: MAX_TIMER_MS = 2 ** 31 - 1'
  ] },
  { why: 'What a spreadsheet can hold. A table that does not fit is refused, not cut, and goes in parts; a longer text says that it was cut.', at: [
    'core/tableExport.ts: MAX_COLUMNS = 16_384',
    'core/tableExport.ts: MAX_ROWS = 1_048_575',
    'core/tableExport.ts: body.length > MAX_ROWS',
    'core/tableExport.ts: width > MAX_COLUMNS',
    'core/xlsx.ts: MAX_TEXT = 32_767'
  ] },
  { why: 'A lease ends by itself, so that a program which forgot it does not hold the profile. The program asks for another one.', at: [
    'browser/session/CdpLeases.ts: Math.min(request.ttlMs ?? LEASE_MS, MAX_LEASE_MS)'
  ] },
  { why: 'Keeping what sites answer ends by itself, so that nobody forgets it. Asking again goes on.', at: [
    'browser/netlog/recordActions.ts: { usual: 1, most: 365 }',
    'mcp/tools/audit.ts: z.number().min(0).max(365)'
  ] },
  { why: 'Longer ago than any ledger goes back.', at: [
    'mcp/tools/session.ts: z.number().int().min(1).max(3650)',
    'mcp/tools/traces.ts: z.number().int().min(1).max(3650)',
    'http/provenanceApi.ts: Math.min(3650, Math.max(1, Number(value) || fallback))'
  ] },
  { why: 'Farther than any one gesture goes: a slip of the pen, checked before the pointer moves. More scrolls or drags go farther.', at: [
    'browser/actions/actArgs.ts: MAX_SCROLL_PX = 100_000',
    'browser/actions/actArgs.ts: Math.abs(value) <= MAX_SCROLL_PX',
    'browser/runtimeHelpers.ts: Math.abs(value) <= 10000',
    'browser/runtimeHelpers.ts: p.x > 100000',
    'browser/runtimeHelpers.ts: p.y > 100000',
    'schedules/browser.ts: z.number().min(-100_000).max(100_000)'
  ] },
  { why: 'Security: archives, bodies and headers from outside that unpack or grow without end.', at: [
    'core/instances.ts: MOST_BYTES = 64 * 1024',
    'audit/netlog/redact.ts: UNPACKED_MAX = 4 * 1024 * 1024',
    'browser/AuthProbe.ts: AUTH_MAX_BODY = 256 * 1024',
    'browser/network/ProxyBridge.ts: MAX_CONNECT_HEADER_BYTES = 16_384',
    'browser/network/coreInstall.ts: (await handle.stat()).size > ARCHIVE_LIMIT',
    'browser/network/coreInstall.ts: ARCHIVE_LIMIT = 40 * 1024 * 1024',
    'browser/network/idleEcho.ts: LIMIT = 8192',
    'browser/engine/handover/keeper.ts: FIRST_LINE_LIMIT = 4096',
    'capabilities/providers/WebhookNotifier.ts: REPLY_LIMIT = 64 * 1024',
    'core/archive/zip.ts: Math.min(size, 65_557)',
    'core/archive/zip.ts: sizeOf > 1_048_576',
    'browser/extensions/crxParser.ts: shift > 35'
  ] },
  { why: 'The ZIP format: its fields have 16 and 32 bits, and their largest value says that the true one is in the ZIP64 record.', at: [
    'core/archive/zip.ts: Math.min(at, FULL32)',
    'core/archive/zip.ts: Math.min(count, FULL16)',
    'core/archive/zip.ts: Math.min(length, FULL32)',
    'core/archive/zip.ts: Math.min(start, FULL32)',
    'core/archive/zip.ts: body.length >= FULL32',
    'core/archive/zip.ts: data.length >= FULL32'
  ] },
  { why: 'Security: how strong a key is, how long a proof holds, and how many redirects one request follows.', at: [
    'browser/Downloads.ts: MAX_REDIRECTS = 5',
    'browser/Downloads.ts: hop >= MAX_REDIRECTS',
    'browser/backup/backupCrypto.ts: kdf.iterations < 310_000',
    'browser/backup/backupCrypto.ts: kdf.iterations > 10_000_000',
    'browser/backup/exporter.ts: passphrase.length < MIN_PASSPHRASE',
    'browser/extensions/ExtensionStore.ts: key.length < 64',
    'tasks/hostLogin.ts: age > 60000',
    'core/secrets/seenSecrets.ts: MAX_VALUES = 1000'
  ] },
  { why: 'Safety: a page that opens dialogs in a loop, a confirmation nobody answers, an act that repeats itself. The person sets the times and counts in the settings, within these bounds.', at: [
    'browser/dialogs/DialogBroker.ts: FLOOD_LIMIT = 60',
    'http/safetyApi.ts: Math.min(100, Math.max(3, Math.round(body.loopHaltAt)))',
    'http/safetyApi.ts: Math.min(300_000, Math.max(2000, Math.round(body.confirmTimeoutMs)))'
  ] },
  { why: 'What a protocol or a browser has room for.', at: [
    'browser/network/resolverProbe.ts: message.length < 12',
    'browser/network/socks5Client.ts: bytes.length > 255',
    'browser/network/socks5Client.ts: passBuf.length > 255',
    'browser/network/socks5Client.ts: port > 65535',
    'browser/network/socks5Client.ts: userBuf.length > 255',
    'browser/network/referrer.ts: MAX_REFERRER_LENGTH = 4096',
    'browser/AuthProbe.ts: MAX_COOKIE_SECONDS = 400 * 86400',
    'browser/Cookies.ts: SESSION_COOKIE_MAX_AGE_DAYS = 30',
    'browser/persona/legacyPersona.ts: Math.min(persona.deviceMemory, CHROME_MAX_DEVICE_MEMORY)',
    'core/personaSpec.ts: CHROME_MAX_DEVICE_MEMORY = 8',
    'browser/engine/handover/adopt.ts: record.version > HANDOVER_VERSION',
    'browser/engine/handover/adopt.ts: port > 65535',
    'core/networkSettings.ts: port > 65535',
    'core/roadPolicy.ts: z.number().int().min(1).max(65535)',
    'core/deadline.ts: deadlineAt > 1e12',
    'core/plaza/sitePack.ts: z.number().int().min(100).max(599)',
    'schedules/plan.ts: z.array(z.int().min(1).max(7)).min(1).max(7)',
    'schedules/plan.ts: z.int().min(1).max(7)',
    'schedules/tracking.ts: track.start + (round + 2) * track.period > LAST_DATE'
  ] },
  { why: 'Settings a person makes once: how many entries a list on a settings page holds, and the range of a value. Input checks.', at: [
    'tasks/BulkJobs.ts: item.id.length <= 200',
    'browser/network/poolActions.ts: z.number().int().min(1).max(10080)',
    'browser/session/ProfileTransfer.ts: doc.profiles.length > 1000',
    'browser/session/ProfileTransfer.ts: value.length > 64',
    'core/auth/tokenStore.ts: NAME_LIMIT = 60',
    'core/deviceOptions.ts: options.seed.length > 64',
    'core/deviceOptions.ts: screen.height < 480',
    'core/deviceOptions.ts: screen.width < 640',
    'core/idleSettings.ts: MAX_PATTERN = 300',
    'core/idleSettings.ts: MAX_SITES = 200',
    'core/idleSettings.ts: sites.size > MAX_SITES',
    'core/networkSettings.ts: (timeoutSeconds as number) < 10',
    'core/networkSettings.ts: (timeoutSeconds as number) > 1800',
    'core/networkSettings.ts: maxProfilesPerExit > 100',
    'core/networkSettings.ts: refreshMinutes > 10080',
    'core/networkSettings.ts: subscriptions.length > 32',
    'core/networkSettings.ts: suffixes.length > 16',
    'core/networkSettings.ts: value.length > 16',
    'core/notifications.ts: CHANNEL_LIMIT = 10',
    'http/notificationsApi.ts: (config.notifications?.channels?.length ?? 0) >= CHANNEL_LIMIT',
    'core/profileSchema.ts: z.array(text(32)).max(32)',
    'core/profileSchema.ts: z.array(text(35)).max(10)',
    'mcp/tools/profiles.ts: z.array(z.string().max(35)).max(10)',
    'mcp/tools/audit.ts: z.array(z.string().max(40)).max(10)',
    'mcp/tools/uiConfig.ts: z.number().int().min(0).max(500)',
    'schedules/plan.ts: z.int().min(1).max(DAYS)',
    'schedules/plan.ts: z.int().min(1).max(HOURS)',
    'schedules/plan.ts: z.int().min(LEAST_MINUTES).max(MINUTES)',
    'schedules/plan.ts: z.number().min(0.01).max(100)'
  ] },
  { why: 'Proxy nodes given by hand: 256 of them. More than that come from a subscription, which has no limit. Network settings, outside this part of #220.', at: [
    'browser/network/poolActions.ts: z.string().min(1).max(200_000)',
    'core/networkSettings.ts: node.length > 8192',
    'core/networkSettings.ts: nodes.length > 256'
  ] },
  { why: 'The length of a name, a note, a title or a draft that a person reads or edits in one field. The refusal or the shortened text is only for display.', at: [
    'browser/dialogs/DialogBroker.ts: MESSAGE_LIMIT = 200',
    'core/displayTitle.ts: MAX_CHARACTERS = 120',
    'core/displayTitle.ts: MAX_LENGTH = 600',
    'core/login/Vault.ts: z.string().max(max)',
    'core/platform/HostPlatform.ts: COMMAND_LIMIT = 300',
    'core/plaza/sitePack.ts: z.string().min(1).max(max)',
    'core/profileSchema.ts: z.string().max(max)',
    'core/safetyTypes.ts: DRAFT_EDIT_LIMIT = 5000',
    'tasks/PendingConfirmStore.ts: editedValue.length > DRAFT_EDIT_LIMIT',
    'tasks/ProfileMemory.ts: z.string().max(8_000)'
  ] },
  { why: 'The few latest or first are named in a reply or on a page; the ledger or the page has them all.', at: [
    'browser/dialogs/DialogBroker.ts: NOTICE_LIMIT = 5',
    'browser/session/TabLifecycle.ts: NOTICE_LIMIT = 10',
    'browser/session/ReadinessWaiter.ts: SLOW_RESOURCE_LIMIT = 5',
    'browser/outcome/outcomeLog.ts: MAX_LISTED = 5',
    'browser/actions/draftPreview.ts: MAX_FIELDS = 6',
    'browser/guide/GuideController.ts: MAX_ANNOTATIONS_PER_PAGE = 16',
    'browser/guide/GuideController.ts: Math.min(120_000, spec.ttlMs ?? DEFAULT_TTL_MS)',
    'browser/perception/listing.ts: MOST = 200'
  ] },
  { why: 'A look at a page for a strategy (#330): how the pause between two looks grows, how long a short link has to say where it leads, and from which size on two texts are compared in a cheaper way. Nothing that was read is cut.', at: [
    'ecosystem/collect/collector.ts: Math.min(20_000, timeoutMs)',
    'ecosystem/collect/page.ts: LOOK_MOST_MS = 1600',
    'ecosystem/collect/page.ts: Math.min(LOOK_MOST_MS, pause * 1.5)',
    'ecosystem/collect/page.ts: Math.min(SETTLE_MS, Math.max(0, end - Date.now()))',
    'ecosystem/collect/textDiff.ts: MOST_CELLS = 25_000_000',
    'ecosystem/collect/textDiff.ts: MOST_PAIRS = 40_000'
  ] },
  { why: 'Lines of menus and footers, which the excerpt of a page leaves out (#233): more than any site has. The page itself is read whole.', at: [
    'browser/perception/pageFurniture.ts: { most: LINES, frame: FRAME, said: SAID, menu: MENU }'
  ] },
  { why: 'A rolling statistical reference, not a limit on returned runs. Earlier epochs and counts remain in the history and exports.', at: [
    'schedules/usual.ts: Math.min(usual.length, WINDOW)'
  ] },
  { why: 'The time-zone conversion cache is disposable. On eviction the same local clock is calculated again.', at: [
    'schedules/usual.ts: KEPT = 20_000'
  ] },
  { why: 'Upkeep of what Waymark writes down for itself: beyond it older entries go or new ones are left out. No call is refused for it.', at: [
    'audit/AuditWriter.ts: MAX_PENDING_BYTES = 8 * 1024 * 1024',
    'audit/netlog/NetStore.ts: LINES_MAX = 8 * 1024 * 1024',
    'audit/netlog/NetStore.ts: PACK_MAX = 32 * 1024 * 1024',
    'audit/netlog/NetStore.ts: WAITING_MAX = 32 * 1024 * 1024',
    'audit/netlog/decode.ts: MAX_DEPTH = 6',
    'audit/netlog/decode.ts: MAX_PIECES = 5000',
    'browser/DeclarativeScripts.ts: KEPT_VALIDATIONS = 5',
    'browser/hygiene/HostStrain.ts: KEPT = 64',
    'browser/hygiene/MemoryGovernor.ts: REPORT_MAX_AGE_MS = 10_000',
    'browser/hygiene/SelfHealthMonitor.ts: SESSION_LIMIT = 200',
    'browser/netlog/Recorder.ts: EARLY_MAX = 200',
    'browser/netlog/Recorder.ts: FRAMES_KEPT = 200',
    'browser/netlog/Recorder.ts: NOTED_MAX = 1000',
    'browser/netlog/leaving.ts: SEEN_MAX = 2000',
    'browser/network/EgressHealthLedger.ts: MAX_SITES = 200',
    'browser/network/coreFailure.ts: Math.min(600_000, Date.now() - since + 2000)',
    'browser/session/TabLifecycle.ts: TOMBSTONE_LIMIT = 200',
    'capabilities/providers/SessionCadence.ts: MAX_CLOCKS = 500',
    'core/logRotation.ts: LOG_MAX_BYTES = 10 * 1024 * 1024',
    'core/sharedWork.ts: KEPT_CHANGES = 400',
    'core/state/copies.ts: KEPT = 5',
    'ecosystem/TraceExporter.ts: SNAPSHOT_CACHE_LIMIT = 512',
    'ecosystem/programs/log.ts: LOG_LIMIT = 64 * 1024 * 1024',
    'ecosystem/recipes/journal.ts: KEPT_EVENTS = 200',
    'ecosystem/recipes/journal.ts: KEPT_RUNS = 400',
    'http/accessControl.ts: REPEAT_LIMIT = 500',
    'schedules/adaptive.ts: KEPT = 100',
    'tasks/PendingConfirmStore.ts: KEPT = 50'
  ] },
  { why: 'How a hand moves, types, pauses and scrolls, and how far it aims from the middle. It shapes work and does not end it.', at: [
    'browser/IdleController.ts: MAX_STEPS = 16',
    'browser/IdleController.ts: Math.min(3000, raw.ms)',
    'browser/IdleController.ts: Math.min(600, raw.dy)',
    'browser/IdleController.ts: Math.min(6000, raw.dwellMs)',
    'browser/IdleController.ts: READY_LIMIT_MS = 1500',
    'browser/IdleController.ts: STEP_LIMIT_MS = 2000',
    'browser/IdleController.ts: TICK_LIMIT_MS = 20000',
    'browser/idle/liveConsole.ts: FRAME_LIMIT = 20',
    'browser/perception/Extraction.ts: MOST_SCREENS = 4',
    'browser/perception/aimPoint.ts: MAX_JITTER_PX = 16',
    'browser/persona/personaCoords.ts: MAX_M = 550',
    'browser/engine/stealthChromium.ts: Math.min(1440, input.screen?.width ?? 1440)',
    'browser/engine/stealthChromium.ts: Math.min(900, input.screen?.height ?? 900)',
    'capabilities/plugins.ts: MAX_DT = 250',
    'capabilities/plugins.ts: MAX_POINTS = 2000',
    'capabilities/plugins.ts: Math.min(400, Number(this.model.pressMs?.() ?? 45))',
    'capabilities/plugins.ts: Math.min(MAX_DT, dt!)',
    'capabilities/plugins.ts: points.length > MAX_POINTS',
    'capabilities/providers/Pacing.ts: Math.min(680, lognormal(o.batchGapMs, 0.38, random))',
    'capabilities/providers/pointerPlan.ts: Math.min(160, Math.hypot(x - start.x, y - start.y) * pointing.bend)',
    'capabilities/providers/pointerPlan.ts: Math.min(1600, 420 + distance * 2.4 + random() * 260)',
    'capabilities/providers/touchPlan.ts: MOST_STEPS = 48',
    'capabilities/providers/touchPlan.ts: Math.min(MOST_STEPS, Math.max(2, Math.ceil(Math.hypot(dx, dy) / STEP_PX)))',
    'capabilities/providers/scrollPlan.ts: elapsed > 1500',
    'capabilities/providers/scrollPlan.ts: steps.length > 64',
    'capabilities/providers/typingCadence.ts: Math.min(400, Math.max(5, low + (wanted - below) * (high - low) / (above - below)))',
    'core/pacingOptions.ts: Math.min(8000, Number(ms))',
    'core/manualInput.ts: z.int().min(0).max(1)',
    'core/manualInput.ts: z.number().min(-10000).max(10000)',
    'core/manualInput.ts: z.number().min(0).max(1)'
  ] },
  { why: 'One message of a person\'s live hand on the page, sent many times a second; the next message goes on.', at: [
    'browser/input/LiveContact.ts: performance.now() - this.start > HOLD_MS',
    'browser/input/ReplayExecutor.ts: inflight.size > 32',
    'capabilities/plugins.ts: reply.text.length > 128',
    'core/manualInput.ts: z.array(sample).max(128)',
    'core/manualInput.ts: z.array(sample).min(1).max(4096)'
  ] },
  { why: 'How long or how often Waymark itself waits, polls or tries again inside one step. The step has its own time, which the caller sets.', at: [
    'browser/actions/comboboxSelect.ts: Math.min(COMES_MS, timeoutMs)',
    'browser/actions/editableTarget.ts: Math.min(800, options.timeoutMs)',
    'browser/actions/scrollAction.ts: MAX_FRAME_DEPTH = 8',
    'browser/actions/scrollAction.ts: Math.min(LOOK_MS, left)',
    'browser/actions/settle.ts: Math.min(350, Math.max(150, settleMs * 2))',
    'browser/engine/stealthWorlds.ts: MAX_WORLD_RETRIES = 6',
    'browser/engine/stealthWorlds.ts: Math.min(PATIENCE_MOST_MS, SYNTH_TIMEOUT_MS * 2 ** (sess.missingWorlds?.get(frameId)?.slow',
    'browser/engine/stealthWorlds.ts: Math.min(RETRY_MOST_MS, RETRY_MS * 2 ** Math.min(...[...sess.missingWorlds.values()].map(i',
    'browser/engine/stealthWorlds.ts: PATIENCE_MOST_MS = 3000',
    'browser/engine/stealthWorlds.ts: RETRY_MOST_MS = 2000',
    'browser/media/uploadTarget.ts: Math.min(timeoutMs, 1200)',
    'browser/netlog/leaving.ts: Math.min(CLOSING_MS, Math.max(HOLD_MS, Math.ceil(2 * (performance.now() - asked))))',
    'browser/network/adaptiveResolvers.ts: MAX_HOSTS = 4',
    'browser/perception/onShow.ts: Math.min(FRAMES_MS, withinMs / 2)',
    'browser/session/ConnectionManager.ts: MAX_ISOLATED_HUNG_TARGETS = 2',
    'browser/session/ConnectionManager.ts: Math.min(REATTACH_POLL_MS, recoveryRemainingMs(signal, REATTACH_POLL_MS))',
    'browser/session/ConnectionManager.ts: Math.min(REATTACH_POLL_STEP_MS, Math.max(1, pollUntil - Date.now()))',
    'browser/session/LifecycleState.ts: RESET_LIMIT_MS = 5000',
    'browser/session/NavigationService.ts: Math.min(commitMs, MIN_COMMIT_TIMEOUT_MS)',
    'capabilities/pasteInsertion.ts: Math.min(POLL_MS, left)',
    'challenge/ChallengeBroker.ts: Math.min(remaining, 150)',
    'core/atomicWrite.ts: MAX_DELAY_MS = 250',
    'core/atomicWrite.ts: Math.min(MAX_DELAY_MS, Math.max(0, baseDelayMs) * 2 ** attempt)',
    'ecosystem/recipes/steps.ts: Math.min(POLL_MS, Math.max(0, until - Date.now()))',
    'ecosystem/recipes/steps.ts: Math.min(STEP_TIMEOUT, ctx.deadline - Date.now())',
    'schedules/due.ts: Math.min(WEEK, usual * 2 ** (times - FAILING + 1))',
    'schedules/pacing.ts: Math.min(left, GAP_POLL_MS)',
    'schedules/rounds.ts: Math.min(next - at, 5000)',
    'schedules/scheduler.ts: Math.min(CLEANUP_GRACE, this.timeout)'
  ] },
  { why: 'How long a browser stays open for the next Waymark during an update, before it closes by itself.', at: [
    'browser/session/Handover.ts: MAX_HANDOVER_SECONDS = 300',
    'http/handover.ts: Math.min(MAX_HANDOVER_SECONDS, Math.max(1, seconds))'
  ] },
  { why: 'A model that never comes to the end of an answer: each part is as long as the provider allows and goes on where the last one stopped, what was written stays, and only cuts one after the other count. Without it one that repeats itself is paid for without end.', at: [
    'assistant/Assistant.ts: longer++ >= LONGER'
  ] },
  { why: 'Not a limit: a share of a score, the smallest value that makes sense, or the number of a status.', at: [
    'mcp/toolSearch.ts: Math.min(scored[0].score, 1000)',
    'browser/perception/RuntimePerception.ts: options.maxWidth >= 100',
    'schedules/browser.ts: Number(result.evidence?.httpStatus) >= 500'
  ] },
];
