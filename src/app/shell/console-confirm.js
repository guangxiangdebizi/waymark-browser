// The actions that wait for the person's yes, on every page of the console (#102): what would happen, the text that
// would go, and the three answers. An answer given anywhere takes the question away everywhere.
(function () {
  'use strict';
  const { t, th } = window.WaymarkI18n;
  const L = window.AgentLabels;
  const esc = L.esc;

  /** Why it asks, by the signal of the safety policy; an unknown one shows the policy's own sentence. */
  const WHY = {
    'struct:protected_login': () => t("会用保存的登录进入网站。"),
    'person:sign_in': () => t("你选了用保存的登录前先问你。"),
    'struct:occluded': () => t("这个按钮被别的东西盖住了，可能不是看上去的那个。"),
    'struct:label_mismatch': () => t("按钮上写的字和它的说明对不上。"),
    'struct:sensitive_form_submit': () => t("会提交含有密码、付款或验证码的表单。"),
    'struct:form_post': () => t("会把表单交给网站，网站上的内容会因此改变。"),
    'struct:send_key': () => t("按回车会把这里的内容发出去。"),
    'struct:sensitive_autocomplete': () => t("会填写密码或付款信息。"),
    'struct:payment_host': () => t("这是付款页面上的按钮。"),
    'struct:oauth_flow': () => t("会授权另一个应用使用这个账号。"),
    'struct:modal_confirm': () => t("会点下弹窗里的确认按钮。"),
    'struct:confirm_shortcut': () => t("这个快捷键可能会关窗口、删东西或发出消息。"),
    'struct:embedded_newline': () => t("内容里有换行，可能会直接发出去。"),
    'floor:irreversible_label': () => t("看上去是发布、付款或删除，做了就收不回来。")
  };
  const TITLE = {
    'sign-in': () => t("AI 想用保存的登录进入这个网站"),
    click: label => t("AI 想点击“{0}”", [label]),
    fill: label => t("AI 想填写“{0}”", [label]),
    type: label => t("AI 想在“{0}”里输入", [label]),
    paste: label => t("AI 想粘贴到“{0}”", [label]),
    press: label => t("AI 想在“{0}”里按键", [label])
  };
  const titleOf = item => (TITLE[item.actionKind] && (item.targetLabel || item.actionKind === 'sign-in') ? TITLE[item.actionKind](String(item.targetLabel).slice(0, 80)) : item.summary);
  const reasonsOf = item => {
    const known = (item.signals || []).map(signal => (signal.startsWith('site_risk:') ? t("网站好像在限制访问，先别继续提交。") : WHY[signal]?.())).filter(Boolean).reverse();
    return [...new Set(known.length ? known : item.reasons || [])].slice(0, 2);
  };
  const hostOf = url => { try { return new URL(url).host || url; } catch { return String(url || ''); } };

  function fieldHtml(field) {
    const whole = { file: () => t("文件"), account: () => t("账号") }[field.fieldLabel];
    const label = whole ? whole() : field.fieldLabel || t("内容");
    const size = whole ? '' : ` <small>${esc(t("{0} 字", [field.charCount]))}</small>`;
    const text = field.masked ? `<i>${th("内容已隐藏")}</i>` : esc(field.snippet) + (field.charCount > field.snippet.length ? '…' : '');
    return `<dt>${esc(label)}${size}</dt><dd>${text}</dd>`;
  }

  function draftHtml(item) {
    const fields = item.draftPreview || [];
    const [first, ...rest] = fields;
    const editable = first && typeof first.text === 'string' ? first : undefined;
    const shown = editable ? rest : fields;
    return (editable ? `<label class="cf-draft"><span>${esc(t("会发出去的内容，可以直接改"))}${editable.fieldLabel ? ' · ' + esc(editable.fieldLabel) : ''}</span><textarea id="cf-text" rows="4" maxlength="5000" spellcheck="false">${esc(editable.text)}</textarea></label>` : '')
      + (shown.length ? `<dl class="cf-fields">${shown.map(fieldHtml).join('')}</dl>` : '');
  }

  /** The question itself, wherever it is asked: in the corner of a page, or in the conversation with the assistant. */
  const asked = item => ({ title: titleOf(item), body: `<p class="cf-where">${esc(hostOf(item.url))}${item.taskName ? ` · ${esc(L.taskName(item.taskName))}` : ''}</p>
        ${reasonsOf(item).map(reason => `<p class="cf-why">${esc(reason)}</p>`).join('')}${draftHtml(item)}` });

  /** The next question stands where the last one stood. So long it cannot be answered: a press that began a moment ago,
   *  the second one of a double click, was not meant for it. */
  const READ_MS = 600;

  /** `elsewhere(id)`: this question is asked in another place of the page already. */
  window.WaymarkConfirm = ({ api, toast, failed, elsewhere = () => false }) => {
    const box = document.createElement('section');
    box.className = 'confirm-panel';
    box.hidden = true;
    box.setAttribute('aria-label', t("等你确认"));
    document.body.append(box);
    /** What is on screen; it stays as it is, with the text the person is writing, while others come and go behind it. */
    let shown, due = 0, busy = false;
    /** Answered here: a question asked for before that may still arrive. */
    const over = new Set();

    const room = () => document.documentElement.style.setProperty('--confirm-h', box.hidden ? '0px' : box.offsetHeight + 'px');
    const clock = () => {
      const node = box.querySelector('.cf-time');
      if (node) node.textContent = t("{0} 秒后自动拒绝", [Math.max(0, Math.ceil((due - performance.now()) / 1000))]);
    };
    const paint = (item, count) => {
      const more = count > 1 ? t("还有 {0} 个", [count - 1]) : '';
      if (shown?.requestId === item.requestId) { box.querySelector('.cf-more').textContent = more; return; }
      shown = item;
      due = performance.now() + item.remainingMs;
      const { title, body } = asked(item);
      box.innerHTML = `<div class="cf-head"><span class="cf-dot"></span><b>${th("等你确认")}</b><span class="cf-more">${esc(more)}</span><span class="cf-time"></span></div>
        <div class="cf-body"><h3>${esc(title)}</h3>${body}</div>
        <div class="cf-acts" aria-disabled="true"><button class="btn" data-decide="deny">${th("拒绝")}</button><button class="btn" data-decide="deny-takeover">${th("拒绝，我自己来")}</button><button class="btn primary" data-decide="allow">${th("允许这一次")}</button></div>`;
      box.hidden = false;
      setTimeout(acts => acts.removeAttribute('aria-disabled'), READ_MS, box.querySelector('.cf-acts'));
      clock();
      room();
    };
    const refresh = window.WaymarkPace(0, async () => {
      // A read-only visitor may not see these questions, and an older backend has none.
      const pending = (await api.get('/api/safety/pending')).pending?.filter(({ requestId }) => !over.has(requestId) && !elsewhere(requestId));
      if (!pending) return;
      const front = pending.find(item => item.requestId === shown?.requestId) || pending[0];
      if (front) paint(front, pending.length);
      else { shown = undefined; box.hidden = true; box.replaceChildren(); room(); }
    });

    box.addEventListener('click', async event => {
      const decision = event.target.closest('[data-decide]')?.dataset.decide;
      if (!decision || !shown || busy || event.target.closest('[aria-disabled]')) return;
      const text = box.querySelector('#cf-text')?.value, before = shown.draftPreview?.[0]?.text;
      busy = true;
      try {
        await api.post(`/api/safety/pending/${encodeURIComponent(shown.requestId)}/decide`, { decision, ...(decision === 'allow' && text !== undefined && text !== before ? { editedValue: text } : {}) });
        toast(decision === 'allow' ? t("已允许这一次") : decision === 'deny' ? t("已拒绝，什么都没有发出去") : t("已拒绝，这个标签页归你了"));
        over.add(shown.requestId); shown = undefined;
      } catch (error) {
        if (error.status === 409 || error.status === 404) { toast(t("这个确认已经结束了")); over.add(shown.requestId); shown = undefined; } else failed(error);
      } finally { busy = false; }
      refresh();
    });
    setInterval(() => { if (shown) clock(); }, 500);
    addEventListener('resize', room);
    refresh();
    return { refresh };
  };
  window.WaymarkConfirm.asked = asked;
})();
