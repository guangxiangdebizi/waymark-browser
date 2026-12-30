// Small dependency-free SVG charts for the local insight pages. Colors come from CSS custom properties
// (--series-1..8, --seq-*), so light and dark mode are chosen in CSS, not here.
(function (root) {
  const NS = 'http://www.w3.org/2000/svg';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let tip;
  function tooltip() {
    if (tip) return tip;
    tip = document.createElement('div');
    tip.className = 'viz-tip';
    tip.hidden = true;
    document.body.appendChild(tip);
    return tip;
  }
  function showTip(event, html) {
    const box = tooltip();
    box.innerHTML = html;
    box.hidden = false;
    const pad = 14, w = box.offsetWidth, h = box.offsetHeight;
    let x = event.clientX + pad, y = event.clientY + pad;
    if (x + w > innerWidth - 8) x = event.clientX - w - pad;
    if (y + h > innerHeight - 8) y = event.clientY - h - pad;
    box.style.transform = `translate(${Math.max(8, x)}px,${Math.max(8, y)}px)`;
  }
  function hideTip() { if (tip) tip.hidden = true; }
  // A tapped value stays long enough to read. The next gesture or leaving the chart dismisses it.
  document.addEventListener('pointerdown', hideTip, true);
  document.addEventListener('scroll', hideTip, true);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') hideTip(); });
  function explain(node, content) {
    const show = event => showTip(event, content());
    node.addEventListener('mousemove', show);
    node.addEventListener('click', show);
    node.addEventListener('mouseleave', hideTip);
  }

  const savedTokens = m => (m.tokensSavedCaptcha || 0) + (m.tokensSavedDiffs || 0) + (m.tokensSavedTruncation || 0)
    + (m.tokensSavedVsScreenshots || 0) + (m.tokensSavedBatch || 0);

  const reportedUsage = (report, value, format) =>
    value || report.sessions?.some(session => session.tokensReported !== undefined) ? format(value) : '—';

  /** Those that are no AI are in the ledger under names of Waymark (src/audit/Actor.ts); a page calls them as its other pages do. */
  const OWN = { 'waymark-scheduler': '定时任务', human: '人工', unknown: '未知' };
  const called = (agent, label) => Object.hasOwn(OWN, agent) ? root.WaymarkI18n.t(OWN[agent]) : label;
  const named = agents => (agents || []).map(one => ({ ...one, label: called(one.agent, one.label) }));

  /** The two insights views use the same daily totals. Keep every call, including those outside the top seven. */
  function dailySeries(daily, agents, colorOf, other, steps) {
    const totals = new Map(), labels = new Map(agents.map(a => [a.agent, a.label]));
    for (const day of daily) for (const [id, count] of Object.entries(day.agents || {})) totals.set(id, (totals.get(id) || 0) + count);
    const ranked = [...totals.keys()].sort((a, b) => totals.get(b) - totals.get(a));
    const count = (day, id) => Object.hasOwn(day.agents || {}, id) ? day.agents[id] : 0;
    const series = ranked.slice(0, 7).map(id => ({ id, name: labels.get(id) || id, color: colorOf(id), values: daily.map(day => count(day, id)) }));
    const rest = ranked.slice(7);
    if (rest.length) series.push({ name: other, color: 'var(--text-3)', values: daily.map(day => rest.reduce((sum, id) => sum + count(day, id), 0)) });
    if (!series.length) series.push({ name: steps, color: 'var(--series-1)', values: daily.map(day => day.actions || 0) });
    return series;
  }

  const el = (name, attrs = {}) => { const node = document.createElementNS(NS, name); for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v); return node; };
  function niceMax(value) {
    if (value <= 0) return 1;
    const power = 10 ** Math.floor(Math.log10(value));
    for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= value) return step * power;
    return 10 * power;
  }
  /** Path for a bar with 4px rounded top corners and a square base on the baseline. */
  function barPath(x, y, w, h, r) {
    r = Math.min(r, w / 2, h);
    if (h <= 0) return '';
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }

  /**
   * Stacked columns over categories (days). series: [{ name, color, values[] }]. Each column's top segment is rounded,
   * segments are separated by a 2px surface gap, and hovering a column lists every series with its value.
   */
  function columns(container, { labels, series, format = v => v, height = 220, emptyText = '' }) {
    container.innerHTML = '';
    const width = Math.max(210, labels.length * 8, container.clientWidth || 600);
    const totals = labels.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] || 0), 0));
    const max = niceMax(Math.max(...totals, 0));
    const left = 36, right = 8, top = 10, bottom = 24;
    const plotW = width - left - right, plotH = height - top - bottom;
    const svg = el('svg', { viewBox: `0 0 ${width} ${height}`, width, height, class: 'viz', role: 'img', style: `width:${width}px;height:${height}px` });
    const divisions = Math.min(3, Math.floor(max));
    for (let i = 0; i <= divisions; i++) {
      const y = top + plotH - (plotH * i) / divisions;
      svg.appendChild(el('line', { x1: left, x2: width - right, y1: y, y2: y, class: i === 0 ? 'axis' : 'grid' }));
      const t = el('text', { x: left - 6, y: y + 4, class: 'tick', 'text-anchor': 'end' });
      t.textContent = format(Math.round((max * i) / divisions));
      svg.appendChild(t);
    }
    const step = plotW / Math.max(1, labels.length);
    const barW = Math.max(3, Math.min(28, step * 0.62));
    const every = Math.ceil(labels.length / Math.max(1, Math.floor(plotW / 54)));
    labels.forEach((label, i) => {
      const x = left + step * i + (step - barW) / 2;
      let base = top + plotH;
      const visible = series.filter(s => (s.values[i] || 0) > 0);
      visible.forEach((s, index) => {
        const h = (plotH * (s.values[i] || 0)) / max;
        const isTop = index === visible.length - 1;
        const gap = index > 0 ? Math.min(2, h / 4) : 0;
        const segH = Math.max(0, h - gap);
        const y = base - h;
        const shape = isTop ? el('path', { d: barPath(x, y, barW, segH, 4), fill: s.color }) : el('rect', { x, y, width: barW, height: segH, fill: s.color });
        svg.appendChild(shape);
        base = y;
      });
      if (i % every === 0) {
        const t = el('text', { x: x + barW / 2, y: height - 6, class: 'tick', 'text-anchor': 'middle' });
        t.textContent = label;
        svg.appendChild(t);
      }
      const hit = el('rect', { x: left + step * i, y: top, width: step, height: plotH, class: 'hit' });
      explain(hit, () => `<b>${esc(label)}</b>` + series.map(s => `<div class="row"><i style="background:${s.color}"></i><span>${esc(s.name)}</span><b>${esc(format(s.values[i] || 0))}</b></div>`).join('') + (series.length > 1 ? `<div class="row total"><span>Σ</span><b>${esc(format(totals[i]))}</b></div>` : ''));
      svg.appendChild(hit);
    });
    container.appendChild(svg);
    if (!totals.some(Boolean) && emptyText) { const note = document.createElement('div'); note.className = 'viz-empty'; note.textContent = emptyText; container.appendChild(note); }
  }

  /** Weekday × hour grid, one sequential hue (5 steps), empty cells stay on the surface. */
  function heatmap(container, { matrix, rows, format = v => v, unit = '' }) {
    container.innerHTML = '';
    const max = Math.max(1, ...matrix.flat());
    const cell = 'var(--seq-0)';
    const steps = ['var(--seq-1)', 'var(--seq-2)', 'var(--seq-3)', 'var(--seq-4)', 'var(--seq-5)'];
    const grid = document.createElement('div');
    grid.className = 'heat';
    grid.innerHTML = '<span></span>' + Array.from({ length: 24 }, (_, h) => `<span class="hx">${h % 3 === 0 ? h : ''}</span>`).join('');
    matrix.forEach((row, r) => {
      grid.insertAdjacentHTML('beforeend', `<span class="hy">${esc(rows[r])}</span>`);
      row.forEach((value, h) => {
        const span = document.createElement('span');
        span.className = 'hc';
        span.style.background = value ? steps[Math.min(4, Math.floor((value / max) * 4.999))] : cell;
        explain(span, () => `<b>${esc(rows[r])} ${h}:00–${h + 1}:00</b><div class="row"><span>${esc(unit)}</span><b>${esc(format(value))}</b></div>`);
        grid.appendChild(span);
      });
    });
    container.appendChild(grid);
  }

  /** Horizontal bars as HTML rows: label, bar, value. */
  function hbars(container, { rows, format = v => v, color = 'var(--series-1)' }) {
    const max = Math.max(1, ...rows.map(r => r.value));
    container.innerHTML = rows.map(r => `<div class="hbar" title="${esc(r.title || r.label)}"><span class="hl">${esc(r.label)}</span><span class="ht"><i style="width:${r.value ? Math.max(2, (100 * r.value) / max) : 0}%;background:${r.color || color}"></i></span><b>${esc(format(r.value))}</b></div>`).join('');
  }

  /** A thin ring for a single share (success rate and the like); the number sits inside, the ring is decoration. */
  function ring(percent, color = 'var(--series-3)') {
    const r = 26, c = 2 * Math.PI * r, p = Math.max(0, Math.min(100, percent || 0));
    return `<svg class="ring" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="${r}" class="ring-bg"/><circle cx="32" cy="32" r="${r}" stroke="${color}" stroke-dasharray="${(c * p) / 100} ${c}" transform="rotate(-90 32 32)" class="ring-fg"/></svg>`;
  }

  root.WaymarkCharts = { called, named, dailySeries, reportedUsage, savedTokens, columns, heatmap, hbars, ring, showTip, hideTip, esc };
})(globalThis);
