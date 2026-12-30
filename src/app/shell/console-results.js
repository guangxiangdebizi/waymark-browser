// What a scheduled run returned, for people (#211). src/schedules/results.ts says what a module may return.
(function () {
  'use strict';

  const { locale, t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const isRow = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const shownRows = 200, shownColumns = 20;
  /** Longer passages are shown as plain text: what they hold came from a site, and patterns are not run over all of it. */
  const inlineLimit = 5000;

  /* Everything below is given text from sites. It goes through esc() on its way into the page, and through nothing else. */

  /** An address the page may lead to, or nothing: scripts and files have addresses too. */
  function safeUrl(text) {
    if (typeof text !== 'string' || !/^https?:\/\//i.test(text) || /\s/.test(text) || !URL.canParse(text)) return undefined;
    return new URL(text).href;
  }
  const anchor = (url, html, cls = '') => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer nofollow" title="${esc(url)}"${cls ? ` class="${cls}"` : ''}>${html}</a>`;
  /** On one line, however long: the site first, then how the address goes on. All of it is in the title and behind the link. */
  const shortUrl = url => { const { host, pathname, search } = new URL(url); return `<b>${esc(host.replace(/^www\./, ''))}</b>${esc(decoded(pathname === '/' ? '' : pathname) + search)}`; };
  const decoded = text => { try { return decodeURI(text); } catch { return text; } };
  const number = value => Number.isInteger(value) && Math.abs(value) >= 1e15 ? String(value) : value.toLocaleString(locale, { maximumFractionDigits: 6 });

  /* ---- cells: the first line that fits says how a value looks, and what kind of column it makes ---- */
  const plain = value => value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
  /** A time as programs write it, said as the clock on the wall says it. */
  const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/;
  const clock = value => window.WaymarkI18n.at(value, { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const CELLS = [
    [value => value == null || value === '', () => '', ''],
    [value => typeof value === 'number' && Number.isFinite(value), value => esc(number(value)), 'num'],
    [value => typeof value === 'string' && TIME.test(value) && !Number.isNaN(Date.parse(value)), value => `<time datetime="${esc(value)}" title="${esc(value)}">${esc(clock(value))}</time>`, 'text'],
    [value => safeUrl(value) !== undefined, value => anchor(safeUrl(value), shortUrl(safeUrl(value)), 'sc-url'), 'url'],
    [value => plain(value).length > 60, value => `<span class="sc-long" role="button" tabindex="0" aria-expanded="false">${esc(plain(value))}</span>`, 'long'],
    [value => plain(value).length > 12, value => esc(plain(value)), 'text'],
    [() => true, value => esc(plain(value)), 'short']
  ];
  const cellOf = value => { const [, html, kind] = CELLS.find(([fits]) => fits(value)); return { html: html(value), kind }; };

  /** Each row is a line on a wide screen and a card of its own on a phone, where `data-label` names the values. */
  function tableHtml(columns, lines, total) {
    // A column takes the kind of its widest content, so that a remark gets room and a price does not.
    const kindOf = index => ['long', 'url', 'text', 'short', 'num'].find(kind => lines.some(cells => cells[index].kind === kind)) || 'short';
    const kinds = columns.map((_, index) => kindOf(index));
    return `<div class="sc-table" data-result="rows" tabindex="0" role="group" translate="no"><table><thead><tr>${columns.map((name, index) => `<th scope="col" class="${kinds[index]}">${esc(name)}</th>`).join('')}</tr></thead>
      <tbody>${lines.map(cells => `<tr>${cells.map(({ html, lead }, index) => `<td class="${kinds[index]}${lead ? ' lead' : ''}" data-label="${esc(columns[index])}">${html}</td>`).join('')}</tr>`).join('')}</tbody></table></div>
      ${total > lines.length ? `<small class="sc-rest">${th('仅显示前 {0} 行，共 {1} 行。', [lines.length, total])}</small>` : ''}`;
  }

  /** A cell that leads somewhere shows its own words; the address is another value of its row. */
  function linkedCell(row, { key, link: to }) {
    const cell = cellOf(Object.hasOwn(row, key) ? row[key] : undefined), url = typeof to === 'string' && Object.hasOwn(row, to) ? safeUrl(row[to]) : undefined;
    return { ...(url && cell.html && cell.kind !== 'url' ? { html: anchor(url, esc(plain(row[key])), 'sc-link-in'), kind: cell.kind } : cell), lead: typeof to === 'string' };
  }

  function table({ rows, columns, total }) {
    if (!Array.isArray(rows)) return undefined;
    if (!rows.length) return `<p class="sub">${th('没有数据')}</p>`;
    const shown = rows.slice(0, shownRows).map(row => isRow(row) ? row : { value: row });
    const named = Array.isArray(columns) ? columns.map(column => typeof column === 'string' ? { key: column } : column).filter(column => typeof column?.key === 'string') : [];
    const keys = named.length ? named : [...new Set(shown.flatMap(Object.keys))].map(key => ({ key }));
    const used = keys.slice(0, shownColumns);
    return tableHtml(used.map(({ key, label }) => typeof label === 'string' ? label : key), shown.map(row => used.map(column => linkedCell(row, column))), Number.isFinite(total) ? total : rows.length);
  }

  /* ---- Markdown: headings, lists, quotes, code, tables, emphasis and links. Pictures become links and HTML stays text. ---- */
  const INLINE = /(`{1,3})(.{1,500}?)\1|!?\[([^\]\n]{0,500})\]\(\s*<?([^\s<>()]{1,2048})>?(?:\s+"[^"\n]{0,200}")?\s*\)|\*\*(?=\S)(.{1,1000}?)\*\*|\*(?=[^\s*])([^*\n]{1,1000})\*|~~(?=\S)(.{1,1000}?)~~|(https?:\/\/[^\s<>"'`()（）【】「」，。；、]{1,2048})|(?<![\w/.:])(#\/[\w-]{1,40}(?:\?[\w.%=&-]{1,200})?)/;
  function inline(text, ways) {
    if (text.length > inlineLimit) return esc(text);
    let html = '';
    for (let rest = text; rest;) {
      const found = INLINE.exec(rest);
      if (!found) { html += esc(rest); break; }
      const [all, , code, label, target, strong, soft, gone, bare, here] = found, url = safeUrl(target ?? bare), page = target ?? here ?? code?.trim(), name = page?.startsWith('#/') && ways.pageNamed(page);
      html += esc(rest.slice(0, found.index)) + (name ? `<a href="${esc(page)}">${esc(label && label !== page ? label : name)}</a>`
        : code !== undefined ? `<code>${esc(code.trim())}</code>`
        : target !== undefined ? (url ? anchor(url, esc(label || target)) : esc(all))
        : strong !== undefined ? `<strong>${inline(strong, ways)}</strong>` : soft !== undefined ? `<em>${inline(soft, ways)}</em>` : gone !== undefined ? `<s>${inline(gone, ways)}</s>`
        : url ? anchor(url, esc(bare)) : esc(all));
      rest = rest.slice(found.index + all.length);
    }
    return html;
  }
  const cellsIn = line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
  const LIST = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/, HEADING = /^(#{1,6})\s+(.*?)\s*#*$/, RULE = /^\s*([-*_])(?:\s*\1){2,}\s*$/, DIVIDER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
  /** How code and tables are shown, and which addresses of this console a text may lead to, where nobody has a way of their own. */
  const PLAIN = { code: text => `<pre><code>${esc(text)}</code></pre>`, table: html => html, pageNamed: () => undefined };
  /** What may begin at a line: each answers with its HTML and the line it ends before, or with nothing. */
  const PARTS = [
    (lines, at, { code }) => {
      const [, fence, language] = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)/.exec(lines[at]) ?? [];
      if (!fence) return undefined;
      let end = at + 1;
      while (end < lines.length && !lines[end].trim().startsWith(fence)) end++;
      return [code(lines.slice(at + 1, end).join('\n'), language), end + 1];
    },
    (lines, at, ways) => { const found = HEADING.exec(lines[at]); return found && [`<h${Math.min(6, found[1].length + 2)}>${inline(found[2], ways)}</h${Math.min(6, found[1].length + 2)}>`, at + 1]; },
    (lines, at) => RULE.test(lines[at]) ? ['<hr>', at + 1] : undefined,
    (lines, at, ways) => {
      if (!/^\s*>/.test(lines[at])) return undefined;
      let end = at;
      while (end < lines.length && /^\s*>/.test(lines[end])) end++;
      return [`<blockquote>${lines.slice(at, end).map(line => inline(line.replace(/^\s*>\s?/, ''), ways)).join('<br>')}</blockquote>`, end];
    },
    (lines, at, ways) => {
      if (!lines[at].includes('|') || !lines[at + 1]?.includes('-') || lines[at + 1].length > inlineLimit || !DIVIDER.test(lines[at + 1])) return undefined;
      const names = cellsIn(lines[at]);
      let end = at + 2;
      while (end < lines.length && lines[end].includes('|') && lines[end].trim()) end++;
      const body = lines.slice(at + 2, end).map(cellsIn);
      return [ways.table(tableHtml(names, body.slice(0, shownRows).map(cells => names.map((_, index) => ({ html: inline(cells[index] ?? '', ways), kind: cellOf(cells[index]).kind }))), body.length)), end];
    },
    (lines, at, ways) => {
      if (!LIST.test(lines[at])) return undefined;
      let end = at, html = '';
      const open = [], close = () => { html += `</li></${open.pop().tag}>`; };
      for (let found; end < lines.length && (found = LIST.exec(lines[end])); end++) {
        const [, indent, , count, text] = found, depth = indent.replace(/\t/g, '    ').length, tag = count ? 'ol' : 'ul';
        while (open.length && open.at(-1).depth > depth + 1) close();
        const beside = open.length > 0 && depth < open.at(-1).depth + 2;
        if (beside ? open.at(-1).tag === tag : open.length >= 6) html += '</li>';
        else {
          // Numbers after bullets are a list of their own.
          if (beside) close();
          html += `<${tag}${count && count !== '1' ? ` start="${Number(count)}"` : ''}>`;
          open.push({ depth, tag });
        }
        html += `<li>${inline(text, ways)}`;
      }
      while (open.length) close();
      return [html, end];
    }
  ];
  /** `own`: how whoever asks shows code and tables, and the names of the pages it lets the text lead to (as PLAIN). */
  function markdown({ text, cut }, own) {
    if (typeof text !== 'string') return undefined;
    const ways = own?.code ? own : PLAIN;
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    let html = '', words = [];
    const paragraph = () => { if (words.length) html += `<p>${words.map(line => inline(line, ways)).join('<br>')}</p>`; words = []; };
    for (let at = 0; at < lines.length;) {
      if (!lines[at].trim()) { paragraph(); at++; continue; }
      let part;
      if (lines[at].length <= inlineLimit) for (const read of PARTS) if ((part = read(lines, at, ways))) break;
      if (!part) { words.push(lines[at++]); continue; }
      paragraph();
      html += part[0];
      at = part[1];
    }
    paragraph();
    return `<div class="sc-md" translate="no">${html}</div>${cut ? `<small class="sc-rest">${th('仅显示开头，全文见运行记录。')}</small>` : ''}`;
  }

  function metrics({ items }) {
    if (!Array.isArray(items) || !items.length || !items.every(isRow)) return undefined;
    const shown = value => typeof value === 'number' && Number.isFinite(value) ? number(value) : plain(value);
    return `<dl class="sc-metrics" translate="no">${items.slice(0, 40).map(({ label, value, unit, change }) => `<div><dt>${esc(plain(label))}</dt><dd>${esc(shown(value))}${unit ? ` <small>${esc(plain(unit))}</small>` : ''}</dd>
      ${change == null || change === '' ? '' : `<small>${esc(typeof change === 'number' && Number.isFinite(change) ? change.toLocaleString(locale, { signDisplay: 'exceptZero', maximumFractionDigits: 6 }) : plain(change))}</small>`}</div>`).join('')}</dl>`;
  }

  function link({ url, label }) {
    const target = safeUrl(url);
    return target && anchor(target, `${label ? `<b>${esc(plain(label))}</b>` : ''}<span>${label ? esc(decoded(target)) : shortUrl(target)}</span>`, 'sc-link');
  }

  /* ---- files of the run ---- */
  const bytes = value => { const unit = value >= 1024 ** 2 ? ['megabyte', 1024 ** 2] : ['kilobyte', 1024]; return new Intl.NumberFormat(locale, { style: 'unit', unit: unit[0], unitDisplay: 'short', maximumFractionDigits: 1 }).format(Math.max(0.1, value / unit[1])); };
  const PICTURE = /\.(?:png|jpe?g|gif|webp|svg)$/i;
  /** What the server lets a browser show (src/http/runFile.ts); anything else is saved. */
  const OPENS = /\.(?:html?|svg|txt|log|md|csv|json|png|jpe?g|gif|webp|pdf)$/i;
  const missing = ({ path, missing: why }) => `<p class="sc-missing">${th('没有找到文件 {0}：{1}', [plain(path), plain(why)])}</p>`;

  function fileRow({ name, label, size }, { address, ic }) {
    const url = address(name), opens = OPENS.test(name);
    return `<div class="sc-file"><div><b translate="no">${esc(label || name)}</b><small>${esc([label && label !== name ? name : '', size === undefined ? '' : bytes(size)].filter(Boolean).join(' · '))}</small></div>
      ${opens ? `<a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">${ic('external')}${th('打开')}</a>` : ''}<a class="btn sm" href="${esc(url)}?download=1" download="${esc(name)}">${ic('download')}${th('保存')}</a></div>`;
  }
  const gone = name => `<p class="sc-missing">${th('文件 {0} 已按保留期限删除', [plain(name)])}</p>`;
  const file = (block, at) => typeof block.file === 'string' ? at.cleared ? gone(block.file) : fileRow({ name: block.file, label: block.title ? '' : plain(block.name), size: at.sizes.get(block.file) }, at) : block.missing ? missing(block) : undefined;
  function image(block, at) {
    if (typeof block.file !== 'string') return block.missing ? missing(block) : link(block);
    if (at.cleared || !PICTURE.test(block.file)) return file(block, at);
    const url = at.address(block.file);
    return `<a class="sc-picture" href="${esc(url)}" target="_blank" rel="noopener"><img src="${esc(url)}" alt="${esc(plain(block.alt ?? block.title ?? block.file))}" loading="lazy"></a>`;
  }

  /** One renderer for each type of block. It answers with nothing when the block is not what its type says. */
  const RENDERERS = { table, markdown, metrics, link, image, file };
  const json = value => `<pre class="sc-returned" data-result="json" translate="no">${esc(JSON.stringify(value, null, 2).slice(0, 20000))}</pre>`;

  function blockHtml(block, at) {
    const html = Object.hasOwn(RENDERERS, block.type) ? RENDERERS[block.type](block, at) : undefined;
    // What lies behind a finding is there for whoever asks for it, and in nobody's way.
    if (html !== undefined && block.detail === true) return at.card ? '' : `<details class="sc-block sc-behind" data-block="${esc(block.type)}"><summary>${esc(plain(block.title) || t('更多'))}${Array.isArray(block.rows) ? ` <small>${esc(number(Number.isFinite(block.total) ? block.total : block.rows.length))}</small>` : ''}</summary>${html}</details>`;
    return `<section class="sc-block" data-block="${esc(block.type)}">${html !== undefined && typeof block.title === 'string' && block.title ? `<h3 translate="no">${esc(block.title)}</h3>` : ''}${html ?? json(block)}</section>`;
  }

  /** What a recipe's result says to Waymark itself: which run it was, what goes into a message, and how many findings its health is judged by (schedules/facts.ts). */
  const withoutNotes = result => { if (!isRow(result)) return result; const { recipeRun: _run, found: _found, hits: _hits, ...rest } = result; return rest; };
  const isContract = result => isRow(result) && Array.isArray(result.blocks) && result.blocks.length > 0 && result.blocks.every(block => isRow(block) && typeof block.type === 'string');
  /** A result as blocks. Rows alone, as modules have always returned them, are one table; what has no form of its own is shown as JSON. */
  function blocksOf(run) {
    const result = run.mode === 'recipe' ? withoutNotes(run.result) : run.result;
    if (result === undefined || result === null) return [];
    const { rows, summary, blocks: parts, done, more, next, ...others } = isRow(result) ? result : { rows: result };
    // No parts say nothing, as no rows do: a script that only leaves a file has none.
    const blocks = Array.isArray(parts) && !parts.length ? undefined : parts;
    if (parts && !blocks && rows === undefined && summary === undefined && !Object.keys(others).length) return [];
    const made = isContract(result), told = typeof summary === 'string', tabular = Array.isArray(rows) && rows.length > 0 && rows.every(isRow);
    if (!made && !told && !tabular) return [{ type: 'json', value: result }];
    const left = { ...(rows !== undefined && !tabular && !(Array.isArray(rows) && !rows.length) ? { rows } : {}), ...(made || blocks === undefined ? {} : { blocks }), ...(told || summary === undefined ? {} : { summary }),
      // What a module says to the scheduler is no news for people. Older modules show it as they did.
      ...(made || told ? {} : { ...(done === undefined ? {} : { done }), ...(more === undefined ? {} : { more }), ...(next === undefined ? {} : { next }) }), ...others };
    // What is there for files only shows nothing that another table does not.
    return [...(tabular ? [{ type: 'table', rows, total: run.rows }] : []), ...(made ? blocks.filter(({ only }) => only !== 'file') : []), ...(Object.keys(left).length ? [{ type: 'json', value: left }] : [])];
  }

  /**
   * What a run returned and the files it left. `files`: where those of this run are; `card`: on the card of its schedule,
   * where each thing gets little room.
   */
  function html(run, { files, ic, card = false }) {
    const sizes = new Map((run.files || []).map(({ name, bytes: size }) => [name, size]));
    const at = { sizes, ic, card, cleared: Boolean(run.cleared), address: name => `${files}/${encodeURIComponent(name)}` }, blocks = blocksOf(run);
    const named = new Set(blocks.map(block => block.file));
    const shown = blocks.map(block => block.type === 'json' && Object.hasOwn(block, 'value') ? json(block.value) : blockHtml(block, at));
    // A file the module wrote and did not mention is still something it made.
    for (const [name, size] of sizes) if (!named.has(name)) shown.push(`<section class="sc-block" data-block="file">${fileRow({ name, size }, at)}</section>`);
    if (run.cleared) shown.push(`<small class="sc-rest">${th('这次运行的完整结果和文件超过 {0} 天，已于 {1} 删除。', [run.cleared.days, window.WaymarkI18n.at(run.cleared.at, { dateStyle: 'short' })])} <a href="#/settings?section=storage">${th('修改保留时间')}</a></small>`);
    return shown.length ? `<div class="sc-result${card ? ' sc-short' : ''}">${shown.join('')}</div>` : '';
  }

  /** A long value opens where it stands, by click, tap or key. */
  function toggle(event) {
    const long = event.target.closest?.('.sc-long');
    if (!long || event.target.closest('a') || (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ')) return;
    if (event.type === 'keydown') event.preventDefault();
    else if (String(getSelection())) return; // text that is being marked is not a click
    long.setAttribute('aria-expanded', String(long.getAttribute('aria-expanded') !== 'true'));
  }
  document.addEventListener('click', toggle);
  document.addEventListener('keydown', toggle);

  window.WaymarkResults = { html, markdown, table };
})();
