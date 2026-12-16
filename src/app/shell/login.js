(() => {
  'use strict';
  const api = window.waymarkLogin;
  const $ = selector => document.querySelector(selector);
  const dialog = $('dialog');
  const zh = new URLSearchParams(location.search).get('lang') === 'zh-CN';
  const copy = {
    title: ['密码本', 'Password manager'], close: ['关闭', 'Close'], cancel: ['取消', 'Cancel'],
    enabled: ['受保护登录', 'Protected sign-in'],
    enabledHint: ['AI 点登录时本机代填并提交。不强制登录。', 'When AI clicks Sign in, this device submits the form. Guest browsing is unchanged.'],
    autoSave: ['默认自动保存', 'Save by default'],
    autoSaveHint: ['只保存此处输入的账号，须检测到登录成功。', 'Only save accounts entered here when the site signals success.'],
    unsupported: ['请在网站的登录页打开密码本。仅支持同一站点的 HTTPS 标准 POST 登录表单。', 'Open this window on a sign-in page with a standard, same-origin HTTPS POST form.'],
    profile: ['配置', 'Profile'], path: ['登录页', 'Sign-in page'], action: ['提交到', 'Submit to'],
    accounts: ['已保存账号', 'Saved accounts'],
    selected: ['已授权默认账号。AI 点击此页登录按钮即可使用。', 'AI can use the default account by clicking Sign in on this page.'],
    paused: ['自动代填已暂停。选择一个默认账号即可启用。', 'Autofill paused. Set a default account to enable it.'],
    add: ['使用其他账号', 'Use another account'], user: ['用户名、邮箱或手机号', 'Username, email or phone'],
    secret: ['密码', 'Password'], remember: ['登录成功后在本机保存或更新', 'Save or update on this device after sign-in'],
    label: ['账号备注（请勿填写登录信息）', 'Account label (no sign-in details)'],
    saveHint: ['首个账号授权 AI 使用。多账号仅用指定默认账号。', 'The first account allows AI sign-in. For multiple accounts, set a default.'],
    signin: ['登录', 'Sign in'], use: ['用此账号登录', 'Sign in now'],
    select: ['设为默认', 'Set default'], pause: ['暂停', 'Pause'], remove: ['移除', 'Remove'],
    selectQuestion: ['授权 AI 使用此账号？', 'Allow AI to use this account?'],
    selectHint: ['AI 点击此页的登录按钮时，本机将使用该账号提交。不会退出已有会话。', 'This device will use this account when AI clicks Sign in on this page. Existing sessions stay active.'],
    pauseQuestion: ['暂停自动代填？', 'Pause autofill?'],
    pauseHint: ['已保存的账号不会删除。重新设为默认后才能代填。', 'Your accounts stay saved. Choose a default to resume autofill.'],
    removeQuestion: ['从本机移除此账号？', 'Remove this account from this device?'],
    removeHint: ['移除后需重新输入登录信息。这不会退出网站或删除网站账号。', 'You will have to enter the details again. This does not sign out or delete the website account.'],
    confirmUpdate: ['已登录，更新密码', 'Signed in, update password'],
    confirmUpdateQuestion: ['已成功登录，更新原密码？', 'Did sign-in succeed with the new password?'],
    confirmUpdateHint: ['请先检查网站是否已登录正确账号。仅在确认后更新本机密码。取消或两分钟内未确认，将保留原密码。', 'Check that the site signed you in to the correct account. Cancel or wait two minutes to keep the old password on this device.'],
    discard: ['保留原密码', 'Keep old password'],
    saved: ['登录信息已保存在本机。', 'Sign-in details saved on this device.'],
    submitted: ['已提交，请查看网站的登录结果。', 'Submitted. Check the site for the result.'],
    unverified: ['无法确认登录成功，未保存或更新。请检查网站。', 'Could not confirm sign-in. No details saved or updated. Check the site.'],
    changed: ['登录页面已变化。请核对网站后重新打开密码本。', 'The sign-in page changed. Check the site and reopen this window.'],
    unavailable: ['本机密码本不可用。请检查系统加密存储。', 'Password manager unavailable. Check your system’s secure storage.'],
    failed: ['操作未完成。请先检查网站和密码本状态。', 'Action not completed. Check the site and password manager.'],
    busy: ['正在处理登录，请稍候。', 'Sign-in in progress. Please wait.'],
    invalid: ['请检查登录信息，并为不同账号使用不同的非敏感备注。', 'Check your sign-in details and use a different, non-sensitive label for each account.'],
    disabled: ['已停止代填和保存。账号和登录状态保留。', 'Autofill and saving are off. Saved accounts and active sessions are unchanged.']
  };
  const t = key => copy[key]?.[zh ? 0 : 1] || copy.failed[zh ? 0 : 1];
  document.documentElement.lang = zh ? 'zh-CN' : 'en';
  document.title = 'Waymark · ' + t('title');
  for (const node of document.querySelectorAll('[data-t]')) node.textContent = t(node.dataset.t);

  let state;
  let pending = false;
  let refresh = false;
  let confirmation;
  const entry = $('#entry');
  function report(status) {
    const output = $('#status');
    output.hidden = !status;
    output.textContent = status ? t(status) : '';
    output.toggleAttribute('data-warn', !['submitted', 'saved', 'busy'].includes(status));
  }
  function remember() {
    const save = $('#remember').checked;
    $('#label').required = save;
    $('#details').hidden = !save;
    if (!save) $('#label').value = '';
  }
  function clearEntry() {
    entry.reset();
    $('#remember').checked = !!state?.autoSave;
    remember();
  }
  function edit(open) {
    clearEntry();
    entry.hidden = !open;
    $('#add').hidden = open;
    $('#add').setAttribute('aria-expanded', String(open));
  }
  function ask(op, site, account) {
    confirmation = { op, id: account?.id };
    $('#question').textContent = t(op + 'Question');
    $('#subject').textContent = [account?.label, site.origin, site.engine, site.profile].filter(Boolean).join(' · ');
    $('#explanation').textContent = t(op + 'Hint');
    $('#back').textContent = t(op === 'confirmUpdate' ? 'discard' : 'cancel');
    $('#confirm').textContent = t(op);
    $('#confirm').className = op === 'remove' ? 'remove' : 'primary';
    dialog.showModal();
  }
  function accountRow(account) {
    const row = document.createElement('li');
    const label = document.createElement('bdi');
    label.textContent = account.label;
    const actions = document.createElement('div');
    actions.className = 'actions';
    for (const op of account.selected ? ['use', 'pause', 'remove'] : ['select', 'remove']) {
      const button = document.createElement('button');
      button.textContent = t(op);
      button.setAttribute('aria-label', t(op) + ' · ' + account.label);
      button.dataset.op = op;
      button.className = op === 'use' ? 'primary' : op;
      button.onclick = () => op === 'use' ? run({ op }) : ask(op, state.site, account);
      actions.append(button);
    }
    row.append(label, actions);
    return row;
  }
  function render(next, op) {
    const { enabled, available, site, accounts, autoSave, status } = next;
    const previous = state;
    state = next;
    $('#enabled').checked = enabled;
    $('#autoSave').checked = autoSave;
    $('#autoSave').disabled = !enabled;
    const update = op === 'signin' && status === 'confirmUpdate' && previous?.site && enabled && available;
    const notice = !enabled ? 'disabled' : !available ? 'unavailable' : !site && !status ? 'unsupported' : null;
    $('#notice').hidden = !notice;
    $('#notice').textContent = notice ? t(notice) : '';
    $('#target').hidden = !!notice || !site;
    const changed = JSON.stringify(previous?.site) !== JSON.stringify(site);
    if (status || op !== 'state' || changed) report(status === notice || update ? null : status);
    if (update) ask('confirmUpdate', previous.site);
    if (notice || !site) {
      edit(false);
      $('#accounts').replaceChildren();
      return;
    }
    for (const field of ['origin', 'profile', 'path', 'action']) $('#' + field).textContent = site[field];
    $('#profile').textContent = [site.engine, site.profile].filter(Boolean).join(' · ');
    $('#saved').hidden = !accounts.length;
    $('#policy').textContent = t(accounts.some(item => item.selected) ? 'selected' : 'paused');
    $('#accounts').replaceChildren(...accounts.map(accountRow));
    if (changed || op !== 'state' || !previous?.enabled || !previous.available ||
        previous.autoSave !== autoSave || JSON.stringify(previous.accounts) !== JSON.stringify(accounts)) {
      edit(!accounts.length);
    }
  }
  async function run(input) {
    if (pending) {
      if (input.op === 'state') refresh = true;
      return;
    }
    pending = true;
    $('#controls').disabled = true;
    if (dialog.open) dialog.close();
    if (input.op !== 'state') clearEntry();
    if (input.op === 'use' || input.op === 'signin') report('busy');
    try {
      const response = api.run(input);
      if (input.op === 'signin') input.user = input.secret = '';
      render(await response, input.op);
      $('#controls').disabled = false;
    } catch {
      clearEntry();
      $('#target').hidden = true;
      state = undefined;
      report('failed');
    } finally {
      if (input.op !== 'state' && !$('#status').hidden) $('#status').focus();
      pending = false;
      if (refresh) { refresh = false; run({ op: 'state' }); }
    }
  }
  $('#close').onclick = () => { clearEntry(); api ? api.close() : window.close(); };
  $('#back').onclick = () => confirmation?.op === 'confirmUpdate' ? run({ op: 'discard' }) : dialog.close();
  dialog.oncancel = event => { event.preventDefault(); $('#back').click(); };
  $('#confirm').onclick = () => {
    if (!confirmation || !dialog.open) return;
    const { op, id } = confirmation;
    if (op === 'confirmUpdate') run({ op });
    else run(op === 'pause' ? { op: 'select', id: null } : { op, id });
  };
  for (const key of ['enabled', 'autoSave']) {
    $('#' + key).onchange = event => run({ op: 'settings', [key]: event.target.checked });
  }
  $('#add').onclick = () => { edit(true); $('#user').focus(); };
  $('#cancel').onclick = () => { edit(false); $('#add').focus(); };
  $('#remember').onchange = remember;
  entry.onsubmit = event => {
    event.preventDefault();
    const save = $('#remember').checked;
    if (save && !$('#label').value.trim()) { report('invalid'); $('#label').focus(); return; }
    run({ op: 'signin', label: $('#label').value.trim(), user: $('#user').value, secret: $('#secret').value, remember: save });
  };
  window.addEventListener('pagehide', clearEntry);
  api?.onChange(() => run({ op: 'state' }));
  run({ op: 'state' });
})();
