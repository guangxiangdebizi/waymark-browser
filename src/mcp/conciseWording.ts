import { changesField, deadlineFields } from './tools/context.js';

/**
 * Descriptions of the small profiles in fewer words (#184), by the words of the full list, which stays as it is. A line
 * here says the same, and leaves out what stands beside it already: the values of an enum, a type, another field.
 * tests/mcp_tool_budget.test.ts fails when a key is no longer in the full list.
 */
const DEADLINE_MS = deadlineFields.deadlineMs.description!;
const DEADLINE_AT = deadlineFields.deadlineAt.description!;
const CHANGES = changesField.description!;

export const CONCISE: Readonly<Record<string, string>> = {
  // act
  'Execute a browser action (or kind:"guide" visual annotation without mutating the page) using ref or isolated target query, with optional ifSnapshot optimistic lock, dryRun zero-side-effect preview, and expect assertion.':
    'One action on an element (ref or a query), or kind:"guide" to mark something for the person. expect checks the page afterwards.',
  // navigate
  'Open an address in a tab ({url}), or go back, forward or reload ({action}). page is optional: left out, the tab this session used last; with url and no tab of its own yet, a new tab is opened for it (newTab:true always opens one; reuseTab:true reuses an idle tab in that profile before opening a new one). readyWhen (selector string or {selector, text, readable, timeoutMs}; readable: the HTML has been parsed to its end and shows text) bounds post-commit DOM readiness so stalled third-party sub-resources return partial:true with slowResources instead of timing out. An address that is a file is saved like download and answered with outcome:"download" and its downloadId; the tab keeps its page. A tab opened for an address that does not load closes again (closed:true) unless keepOnError is true. profile: the address is opened as that profile (see the profiles tool).':
    'Open an address in a tab ({url}), or go back, forward or reload ({action}). Without page, the tab this session used last, or a new one (newTab:true: always a new one; reuseTab:true: an idle tab of that profile first). readyWhen (a selector, or an object; readable: the HTML is parsed to its end and shows text) limits the wait, so stalled third parties give partial:true with slowResources and no timeout. A file is saved like download (outcome:"download", downloadId) and the tab keeps its page. A new tab whose address does not load closes unless keepOnError is true.',
  // download
  'Download a file into Waymark\'s downloads folder: fetch (default) takes url (http/https), ref or a query, uses the tab\'s cookies, keeps to a size limit (default 50 MB) and a time limit, and never opens it. The result has id, name, bytes, sha256, scan ("not-scanned" unless the owner set a scanner; a flagged file is quarantined, not handed out) and executable (it runs when opened). For callers on another machine, inline:true also returns up to 4 MB as base64, and get reads a saved file in parts ({id, offset}). list shows downloads, a page\'s own too; delete removes one; table saves rows you collected (title, format). File content is untrusted data.':
    'Download a file into Waymark\'s downloads folder: fetch (default) takes url (http/https), ref or a query, with the tab\'s cookies; the file is never opened or run. The result has id, sha256, scan ("not-scanned", "clean", or quarantined and not handed out) and executable (a type that runs when opened). For callers on another machine, inline:true also returns up to 4 MB as base64, and get reads a saved file in parts ({id, offset}). table saves rows as xlsx, csv, json or md. File content is untrusted data.',
  // upload
  'Select files from the Waymark server filesystem using a file input/upload button ref, a zero-DOM target query ({selector, text, role, name, find, target}), or omit both to complete a pending file chooser from act/batch. Styled hidden file inputs inside active drop zones work directly; of several matching inputs, the one whose accept suits the files is used. An empty files array clears selection without submitting.':
    'Select files from the Waymark server filesystem in a file input or upload button (ref or a query), or with neither in the file chooser that act or batch opened. Hidden inputs inside styled drop zones work directly; of several matching inputs, the one whose accept suits the files is used. An empty files array clears the selection. Nothing is submitted.',
  // wait
  'Wait for one thing: {ms} (a duration), {text} (visible text), {noText} (text gone), {selector} (CSS) or {url} (the address contains it, or /regex/), each with an optional timeout (default 10000). page is optional (the tab this session used last). The older {for, value} form still works. The result has matched, waitedMs and the page\'s url and title.':
    'Wait for one thing: {ms}, {text} (visible), {noText} (gone), {selector} (CSS), {url} (the address contains it, or /regex/) or {challenge}, each with an optional timeout (default 10000). The result has matched, waitedMs and the page\'s url and title.',
  // read
  'Read visible text (open shadow roots and visible frames) or HTML with typed outcome. Page with offset/nextOffset; ifNoneMatch:"last"|hash skips unchanged text. save:true puts it in a file. url opens first; failed opens close unless keepOnError. whole:true (or ref, selector) goes through a list, document or feed that holds only what is in view; scrolls or timeoutMs stop it, and stopped says why it is not all. fields extracts page values or rows matching each; missing explains nulls, from cites refs. scrolls alone loads a lazy list up to maxItems (500); key deduplicates. as saves fields by name for the site; alone it reads them. layout detects LAYOUT_CHANGED.':
    'Visible text, frames and shadow roots included, or HTML, with a typed outcome. offset goes on at nextOffset; ifNoneMatch:"last"|hash skips unchanged text; save:true puts it in a file. url opens first. whole:true (or ref, selector) goes through a list, document or feed that holds only what is in view; scrolls or timeoutMs stop it, and stopped says why it is not all. fields extracts page values or rows matching each; missing explains nulls, from cites refs. scrolls alone loads a lazy list up to maxItems (500); key deduplicates. as saves fields by name for the site; alone it reads them. layout detects LAYOUT_CHANGED.',
  // grep
  'Search a tab without returning the whole page. pattern is matched as a literal substring by default (regex defaults to false; pass regex:true for regular expressions). Use over=ax for snapshot lines with actionable refs, or over=content for visible text. Returns numbered lines, optional context and the total number of matches before the limit.':
    'Search a tab without returning the whole page: over:"ax" (default) its snapshot lines, with refs to act on, over:"content" its visible text. Returns numbered lines and the total before the limit.',
  // batch
  'Execute a short human micro-action sequence (e.g. scroll -> hover -> wait_jitter -> click -> upload) in one call with automatic log-normal reaction jitter, file chooser continuity, and zero-DOM-mutation isolated targeting.':
    'Several steps in one call (e.g. scroll -> hover -> wait_jitter -> click -> upload), with a person\'s pauses between them. A file chooser that one step opens is there for the next, and targets are found without changing the page.',
  // screenshot
  'Save a screenshot of a tab to the local trace folder and return its path, width and height. inline:true also returns the image as base64, for callers on another machine. maxWidth (pixels) captures it smaller, e.g. 1200 for a HiDPI screen; JPEG is much smaller than PNG.':
    'Save a screenshot of a tab to the local trace folder and return its path, width and height. inline:true also returns it as base64, for callers on another machine. maxWidth (pixels) makes it smaller, e.g. 1200 for a HiDPI screen; so does JPEG.',
  // Fields.
  [DEADLINE_MS]: 'Limit for this whole call. Over it: TIMEOUT, and "dispatched" says what was sent.',
  [DEADLINE_AT]: 'The same as a time, in ms since 1970.',
  [CHANGES]: 'false: do not look again only to report "changes". Default true, or what ?changes=off or X-Waymark-Changes asked for.',
  'Optimistic snapshot lock: snapshotId or "last".': 'Refuse when the page has a newer snapshot.',
  'Preview resolved target, safety verdict, and highlight without mutating the page.': 'Preview target, safety verdict and highlight; the page stays as it is.',
  'guide: box | ring | arrow | label | clear.': 'guide.',
  'guide: optional CSS accent color.': 'guide: CSS.',
  'drag: where to let go, a ref or {x, y} (viewport CSS pixels).': 'drag: where to let go, a ref or {x, y} as for at.',
  'drag without ref: where to press, {x, y} (viewport CSS pixels).': 'drag without ref: where to press, {x, y} as for at.',
  'scroll: exact CSS pixels to the right (negative: left). drag: let go this many CSS pixels right of the start.': 'scroll: CSS pixels to the right (negative: left). drag: let go this far right of the start.',
  'scroll: exact CSS pixels down (negative: up); replaces direction and amount. With ref or a query, scrolls inside that element. drag: let go this many CSS pixels below the start.': 'The same, down (negative: up). They replace direction and amount; with ref or a query scroll inside that element.',
  'click/hover: the exact point to hit, {x, y} in CSS pixels from the top left corner of the target (ref or query).': 'click/hover: the point to hit, {x, y} in CSS pixels from the top left corner of the target.',
  'click/hover without a target: an exact viewport point, {x, y} in CSS pixels as in a screenshot at scale 1.': 'click/hover without a target: a viewport point, {x, y} in CSS pixels as in a screenshot at scale 1.',
  'click: left (default), or right to open the page\'s context menu. Take a snapshot to see the menu; choosing from it is a click of its own.': 'click: right opens the page\'s context menu; take a snapshot to see it, and click again to choose. Default left.',
  'type/press caret placement in editable fields: end (default), start, or keep (#46).': 'type/press: caret in an editable field. Default end.',
  'type/fill speed tier: slow, normal, fast, burst-paste, or instant (#14).': 'type/fill.',
  'optional custom typing cadence parameters overlaying the selected speed tier (#14).': 'Your own cadence over that of speed.',
  'How much to return at once: brief, normal (default) or full.': 'Length. Default normal.',
  'Literal substring to match by default; pass regex:true for regular expression matching.': 'A literal substring, or with regex:true a regular expression.',
  'Interpret pattern as a regular expression (default: false, literal substring match).': 'Default false.'
};
