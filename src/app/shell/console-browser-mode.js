// An explicit save applies to one named account or to accounts created later, never to the whole list.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  function kernelReason(data, profile) {
    if (profile?.kernelBlockedBySync) return t('要用本机内核，请先停止同步这个账号。');
    switch (data.kernelStatus) {
      case 'ready': return '';
      case 'research-only': return t('研究版只能在临时实验目录中运行，不能用于账号。');
      case 'unconfigured': return t('这台电脑还没有配置可用内核。');
      default: return t('本机内核未通过校验，请检查 browser.modeKernel。');
    }
  }

  window.WaymarkBrowserMode = (node, settings, { api, engineLabel }, readSettings) => {
    if (node.updateModes) return node.updateModes(settings);
    const entry = window.WaymarkSettingsRegistry.SETTINGS.find(one => one.id === 'browser-mode');
    const notes = {
      original: t('沿用原来的引擎和内核设置。'),
      compat: t('保留兼容补丁，使用 Chromium 时跳过指定内核。'),
      kernel: t('改用本机指定的内核。数据单独保存，需重新登录。')
    };
    const { esc } = window.AgentLabels;
    node.innerHTML = `<section id="browser-mode-card" class="card setting col" aria-labelledby="browser-mode-title">
      <div class="bm-head"><h3 id="browser-mode-title">${th(entry.name)}</h3>
        <select class="select" id="browser-mode-scope" aria-label="${th('哪个账号')}" aria-describedby="browser-mode-note"></select></div>
      <p id="browser-mode-note"></p>
      <div class="preset-grid" role="radiogroup" aria-labelledby="browser-mode-title" aria-describedby="browser-mode-note">
        ${entry.options.map(([value, key]) => `<label class="preset-card">
          <input type="radio" name="browser-mode" value="${value}" aria-label="${th(key)}" aria-describedby="bm-${value}"><b>${th(key)}</b>
          <span id="bm-${value}">${esc(notes[value])}</span></label>`).join('')}
      </div>
      <div class="bm-actions"><p id="browser-mode-status" role="status" aria-live="polite"></p>
        <button type="button" class="btn" id="browser-mode-refresh">${th('刷新')}</button>
        <button type="button" class="btn primary" id="browser-mode-save">${th('保存')}</button></div></section>`;

    const field = id => node.querySelector('#browser-mode-' + id);
    const scope = field('scope'), save = field('save'), reload = field('refresh'), status = field('status');
    const choices = [...node.querySelectorAll('input[name="browser-mode"]')];
    let data, draft, waiting = false, uncertain = false;
    const selected = () => data.profiles?.find(row => row.name === scope.value);
    const current = () => scope.value ? selected()?.browserMode : data.newProfileMode;
    function tell(message = '', failed = false) {
      status.textContent = message;
      status.classList.toggle('bad', failed);
    }
    function draw() {
      const row = selected(), blocked = kernelReason(data, row), locked = row?.modeLocked || !current();
      const note = !scope.value ? t('仅用于新建且引擎为“自动”的账号。已有账号不变。')
        : !row ? t('无法确认配置，请刷新后检查。') : row.isDefault ? t('默认账号不能这样改')
        : locked ? (row.openTabs ? t('这个账号还开着。先关掉它的标签页再试。') : t('这个账号暂时不能切换模式，请稍后刷新。'))
        : t('只改这个账号，下次启动时生效。');
      const expected = row?.effectiveEngine && !row.isDefault && !(current() === 'kernel' && blocked);
      const engine = row?.activeEngine ? t('运行中：{0}', [engineLabel(row.activeEngine)])
        : expected ? t('预计下次启动：{0}', [engineLabel(row.effectiveEngine)]) : '';
      field('note').textContent = [note, engine].filter(Boolean).join(' · ');
      node.querySelector('#bm-kernel').textContent = blocked || notes.kernel;
      for (const radio of choices) {
        radio.checked = radio.value === (draft || current());
        radio.disabled = Boolean(waiting || locked || (radio.value === 'kernel' && blocked));
        radio.parentElement.classList.toggle('on', radio.checked);
      }
      save.disabled = uncertain || draft === current() || !choices.some(radio => radio.checked && !radio.disabled && radio.value === draft);
      scope.disabled = reload.disabled = waiting;
    }
    node.updateModes = next => {
      const name = scope.value;
      data = next;
      const options = (data.profiles || []).map(row => {
        const label = row.isDefault ? t('默认账号') : row.label;
        return new Option(label && label !== row.name ? label + ' · ' + row.name : row.name, row.name);
      });
      // Keep a removed account distinct from the default: never redirect its pending edit.
      if (name && !options.some(option => option.value === name)) options.push(new Option(name, name));
      scope.replaceChildren(new Option(t('新账号默认模式'), ''), ...options);
      scope.value = name;
      draw();
    };
    scope.onchange = () => { draft = undefined; if (!uncertain) tell(); draw(); };
    for (const radio of choices) radio.onchange = () => { draft = radio.value; if (!uncertain) tell(); draw(); };
    async function apply(write) {
      if (waiting || (write && save.disabled)) return;
      const name = scope.value, mode = draft;
      waiting = true;
      tell(t('正在核对…'));
      draw();
      let failure;
      try {
        if (write) {
          if (name) await api.patch('/api/profiles/' + encodeURIComponent(name), { browserMode: mode === 'original' ? '' : mode });
          else await api.post('/api/settings', { newProfileMode: mode });
        }
      } catch (error) { failure = error; }
      try {
        await readSettings();
        uncertain = false;
        if (failure) tell(failure.message, true);
        else if (write && current() !== mode) tell(t('无法确认配置，请刷新后检查。'), true);
        else { draft = undefined; tell(write ? t('已保存') : ''); }
      } catch {
        uncertain = true;
        tell([failure?.message, t('无法确认配置，请刷新后检查。')].filter(Boolean).join(' '), true);
      } finally { waiting = false; draw(); }
    }
    save.onclick = () => apply(true);
    reload.onclick = () => apply(false);
    node.updateModes(settings);
  };
})();
