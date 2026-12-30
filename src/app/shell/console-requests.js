// What a step of a task asked the site for (b79): the button at the step, and below it each request with the fields that
// were sent, the first one that was refused, and what the page did of itself at the same moment. It is read out of the
// network record (docs/network-record.md, POST /api/requests), and a report without values is one press away.
(function () {
  'use strict';

  const { t, th, at } = window.WaymarkI18n;
  const { esc, stepText } = window.AgentLabels;
  /** The time of a step is over by then (src/audit/netlog/query.ts); what it set off after that does not count to it. */
  const OVER_MS = 12_000;
  /** While a task goes on, its last steps are asked for again. Each answer is counted anew from the record. */
  const AGAIN_MS = 4000;

  const KIND = { text: () => t('文字'), number: () => t('数字'), yes_no: () => t('是或否'), nothing: () => t('空值'), list: () => t('列表'), group: () => t('一组'), file: () => t('一个文件') };
  const WHY = {
    before: () => t('在这一步之前就开始了'), beacon: () => t('页面在后台上报'), worker: () => t('页面的后台程序发的'), repeats: () => t('隔一会儿就问一次'), other_site: () => t('别家网站的脚本发的')
  };
  const kindOf = ({ kind, empty }) => [KIND[kind](), empty && kind !== 'nothing' ? t('空的') : ''].filter(Boolean).join(t('，'));
  /** `https://api.example/submit` without what every address begins with. */
  const parts = url => { const { host, pathname } = new URL(url); return { host, path: pathname === '/' ? '' : pathname }; };
  const result = ({ status, error, unanswered }) => error === 'canceled' ? t('页面自己取消了') : error ? t('没有成功（{0}）', [error.replace(/^net::/, '')]) : unanswered || !status ? t('没有回答') : String(status);

  const valueHtml = ({ value }) => {
    const hidden = /^\*\*\*(\d+)#/.exec(value ?? '');
    return hidden ? `<span title="${th('已遮住，原来有 {0} 个字符', [hidden[1]])}">${esc(value)}</span>` : esc(value ?? '');
  };
  const fieldsHtml = fields => `<dl class="rq-fields">${fields.map(field => `<div><dt translate="no">${esc(field.name)}</dt><dd><small>${esc(kindOf(field))}${field.address ? ` · ${th('在网址里')}` : ''}</small>${field.empty ? '' : ` <span translate="no">${valueHtml(field)}</span>`}</dd></div>`).join('')}</dl>`;

  function lineHtml(request, times = 1) {
    const { method, url, refused, first, why, fields } = request, { host, path } = parts(url);
    return `<span class="rq-top"><b class="rq-method" translate="no">${esc(method)}</b><span class="rq-state${refused ? ' bad' : ''}">${esc(result(request))}</span>${first ? `<span class="rq-first">${th('最先被拒的')}</span>` : ''}${times > 1 ? `<small>×${times}</small>` : ''}</span>
      <span class="rq-url" translate="no"><b>${esc(host)}</b>${esc(path)}</span>${why ? `<small>${esc(WHY[why]())}</small>` : fields.length ? `<small class="rq-names" translate="no">${esc(fields.map(({ name }) => name).join(', '))}</small>` : ''}`;
  }
  function requestHtml(request, times) {
    const { id, fields, unread, said, first } = request;
    const more = [fields.length ? fieldsHtml(fields) : '', unread ? `<p>${th('发了 {0} 字节，读不出里面有哪些字段。', [unread.size.toLocaleString()])}</p>` : '', said ? `<p>${th('网站的回答')}</p><pre translate="no">${esc(said)}</pre>` : ''].join('');
    // One line has nothing to open where there is no more to say.
    return more ? `<details class="rq-one" data-request="${esc(id)}"${first ? ' open' : ''}><summary>${lineHtml(request, times)}</summary><div class="rq-more">${more}</div></details>` : `<div class="rq-one">${lineHtml(request, times)}</div>`;
  }
  /** The same one again and again is one line. */
  function together(requests) {
    const all = new Map();
    for (const request of requests) { const key = [request.method, request.url, request.why, result(request)].join(' '), same = all.get(key); if (same) same.times++; else all.set(key, { request, times: 1 }); }
    return [...all.values()];
  }

  function panelHtml(id, told, ic) {
    if (told.error) return `<div class="rq" role="alert"><p>${esc(told.error)}</p></div>`;
    if (!told.requests) return `<div class="rq"><p class="muted">${th('读取中…')}</p></div>`;
    const { requests, apart, files } = told, beside = together(apart);
    return `<div class="rq">${requests.map(request => requestHtml(request, 1)).join('') || `<p class="muted">${th('这一步没有发出请求。')}</p>`}
      ${files ? `<p class="muted">${esc(t('另有 {0} 个图片、脚本和样式。', [files]))}</p>` : ''}
      ${beside.length ? `<details class="rq-apart"><summary>${esc(t('同一时间页面自己发的（{0}）', [apart.length]))}</summary>${beside.map(({ request, times }) => requestHtml(request, times)).join('')}</details>` : ''}
      <div class="rq-acts"><button type="button" class="btn sm" data-act="step-report" data-f="report" data-step="${esc(id)}">${ic('copy')}${th('复制报告（不含内容）')}</button></div></div>`;
  }

  /** A part of an address or of a name that is about one thing or person, and not what the site calls its own. */
  const plain = part => /^(?:v?\d{1,2}|(?![^\s]*\d{4})[\p{L}$_][\p{L}\d$_[\]-]{0,39}(?:\.[a-z]{2,5})?)$/u.test(part) ? part : '…';
  const nameOf = name => name.split('.').map(plain).join('.');
  function reportOf(step, { requests, apart }, version) {
    const line = (request, times) => {
      const { method, url, first, why, fields, unread } = request, { host, path } = parts(url);
      return `${method} ${host}${path.split('/').map(part => part && plain(part)).join('/')} → ${result(request)}${times > 1 ? ` ×${times}` : ''}${first ? ` (${t('最先被拒的')})` : why ? ` (${WHY[why]()})` : ''}`
        + fields.map(field => `\n     ${nameOf(field.name)}: ${kindOf(field)}`).join('') + (unread ? `\n     ${t('发了 {0} 字节，读不出里面有哪些字段。', [unread.size.toLocaleString()])}` : '');
    };
    const beside = together(apart);
    return [`${version} · ${at(step.at)}`, `${stepText(step.text.split(': ')[0])}:`, ...requests.map((request, i) => `  ${i + 1}. ${line(request, 1)}`),
      ...(beside.length ? ['', `${t('同一时间页面自己发的（{0}）', [apart.length])}:`, ...beside.map(({ request, times }) => `  - ${line(request, times)}`)] : [])].join('\n');
  }

  /** `draw`: the page shows its steps again. `shown`: the task it shows now. */
  window.WaymarkRequests = ({ api, ic, copy, draw, shown, version }) => {
    /** By step: how many, and when that was asked. */
    const counts = new Map(), open = new Map();
    let task, timer, asking = false;

    /** Asks for the steps nobody has asked for since their time was over. */
    async function count() {
      const now = shown();
      if (!now || asking) return;
      const wanted = now.steps.filter(({ id, at: ended, pageId }) => pageId !== undefined && !((counts.get(id)?.asked ?? 0) >= Date.parse(ended) + OVER_MS)).map(({ id }) => id);
      if (!wanted.length) return;
      asking = true;
      const asked = Date.now();
      try {
        const { steps } = await api.post('/api/requests', { action: 'steps', task: now.task.id, steps: wanted });
        if (shown()?.task.id !== now.task.id) return;
        for (const id of wanted) counts.set(id, { asked, ...steps[id] });
        draw();
      } catch { /* The steps are worth reading without it; it is asked for again with the next one. */ } finally { asking = false; }
      clearTimeout(timer);
      timer = setTimeout(count, AGAIN_MS);
    }
    async function read(id) {
      const { task: { id: of } } = shown();
      try { open.set(id, await api.post('/api/requests', { action: 'steps', task: of, step: id })); } catch (error) { open.set(id, { error: error.message }); }
      if (shown()?.task.id === of) draw();
    }
    return {
      /** Another task is shown, or the same one with more steps. */
      follow() { const now = shown(); if (now?.task.id !== task) { task = now?.task.id; counts.clear(); open.clear(); } void count(); },
      buttonHtml({ id }) {
        const { requests = 0, refused = 0 } = counts.get(id) ?? {}, told = open.get(id);
        return requests || told ? `<button type="button" class="rq-open" data-act="step-requests" data-f="requests" data-step="${esc(id)}" aria-expanded="${Boolean(told)}">${ic('fold')}<span>${esc(t('请求 {0}', [told?.requests?.length ?? requests]))}</span>${refused ? `<b>· ${esc(t('{0} 个被拒', [refused]))}</b>` : ''}</button>` : '';
      },
      panelHtml: ({ id }) => open.has(id) ? panelHtml(id, open.get(id), ic) : '',
      async toggle({ step: id }) {
        if (open.delete(id)) { draw(); return; }
        open.set(id, {});
        draw();
        await read(id);
      },
      async report({ step: id }) { const step = shown().steps.find(item => item.id === id); await copy(reportOf(step, open.get(id), version), t('已复制。里面有地址、字段名和结果，没有填写的内容。')); }
    };
  };
  window.WaymarkRequests.reportOf = reportOf;
})();
