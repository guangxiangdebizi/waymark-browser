// "Remembered" in the menu of an account: what agents and people noted about it for the next time (#110).
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc } = window.AgentLabels;
  const factLines = facts => Object.entries(facts).map(([name, text]) => `${name}: ${text.replace(/\s*\n\s*/g, ' ')}`).join('\n');
  /** One fact a line: "name: text", with either colon. A line without one names itself. */
  function readFacts(text) {
    return Object.fromEntries(text.split('\n').map(line => line.trim()).filter(Boolean).map(line => {
      const cut = /^([^:：]{1,60})[:：]\s*(.+)$/.exec(line);
      return cut && !cut[2].startsWith('//') ? [cut[1].trim(), cut[2].trim()] : [line.slice(0, 60), line];
    }));
  }
  const who = written => {
    const last = Object.values(written || {}).sort((a, b) => b.at.localeCompare(a.at))[0];
    return last ? t('最近由 {0} 在 {1} 写入', [last.by && !/^(human|waymark-console|local-ui)$/.test(last.by) ? last.by : t('你'), window.WaymarkI18n.at(last.at)]) : '';
  };

  window.WaymarkMemory = async (ctx, profile) => {
    const address = `/api/profiles/${encodeURIComponent(profile.name)}/memory`;
    let memory = await ctx.api.get(address);
    const label = profile.isDefault ? t('默认账号') : profile.label || profile.name;
    const done = ctx.dialog({ wide: true, title: t('{0} 的记忆', [label]), body: `<form class="nw-form" id="mm-form" autocomplete="off"><p>${th('AI 用这个账号时可以查这些，下次不用重新摸索。只有这个账号看得到，不会自动塞给 AI。别写密码和验证码。')}</p>
      <div class="prof-field"><label for="mm-notes">${th('备注')}</label><textarea class="input" id="mm-notes" maxlength="4000" placeholder="${th('例如：用欧洲区工作台，界面是英文，不要动“归档”文件夹。')}"></textarea></div>
      <div class="prof-field"><label for="mm-sop">${th('操作步骤')}</label><textarea class="input" id="mm-sop" maxlength="8000" placeholder="${th('例如：1. 打开报表 → 2. 选上周 → 3. 导出')}"></textarea></div>
      <div class="prof-field"><label for="mm-facts">${th('事实（一行一条，最多 25 条）')}</label><textarea class="input" id="mm-facts" placeholder="${th('工作台: Acme 欧洲区')}"></textarea></div>
      <div class="prof-field"><label for="mm-url">${th('从哪个网址开始')}</label><input class="input" id="mm-url" inputmode="url" spellcheck="false" autocapitalize="off" placeholder="https://"></div>
      <p class="muted" id="mm-who"></p><p class="nw-err" id="mm-err" role="alert" hidden></p>
      <div class="mm-acts"><button class="btn primary">${th('保存')}</button><button class="btn danger" type="button" id="mm-forget">${th('全部忘掉')}</button></div></form>`, actions: [{ label: t('取消'), value: false }] });
    const form = document.querySelector('#layer #mm-form'), field = id => form.querySelector('#mm-' + id);
    const fill = () => {
      field('notes').value = memory.notes || ''; field('sop').value = memory.sopPlaybook || ''; field('facts').value = factLines(memory.facts); field('url').value = memory.lastUrl || '';
      field('who').textContent = who(memory.written);
      field('forget').hidden = !field('who').textContent;
    };
    const fail = message => { field('err').textContent = message; field('err').hidden = false; field('err').scrollIntoView({ block: 'nearest' }); };
    fill();
    field('notes').focus();
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const facts = readFacts(field('facts').value), change = {};
      if (field('notes').value !== (memory.notes || '')) change.notes = field('notes').value || null;
      if (field('sop').value !== (memory.sopPlaybook || '')) change.sopPlaybook = field('sop').value || null;
      if (field('url').value.trim() !== (memory.lastUrl || '')) change.lastUrl = field('url').value.trim() || null;
      const shown = readFacts(factLines(memory.facts));
      const changed = [...Object.entries(facts).filter(([name, text]) => shown[name] !== text), ...Object.keys(memory.facts).filter(name => !(name in facts)).map(name => [name, null])];
      if (changed.length) change.facts = Object.fromEntries(changed);
      if (!Object.keys(change).length) { ctx.closeLayer(false); return; }
      form.classList.add('nw-busy');
      try { await ctx.api.patch(address, { ...change, expectedRevision: memory.revision }); ctx.toast(t('已保存')); ctx.closeLayer(true); }
      catch (error) {
        form.classList.remove('nw-busy');
        fail(error.code === 'CONFLICT' ? t('你编辑时，AI 改过这里的内容，所以没有保存。先复制你的改动，关掉再重新打开。') : /seems to hold/.test(error.message) ? t('里面好像有密码、密钥或验证码，所以没有保存。记忆是明文，请去掉它们。') : error.message);
      }
    });
    field('forget').addEventListener('click', async event => {
      // The second press does it: a question of its own would close this form and what is typed in it.
      const button = event.currentTarget;
      if (!button.dataset.sure) { button.dataset.sure = '1'; button.textContent = t('再点一次，全部忘掉'); return; }
      try { await ctx.api.del(address); ctx.toast(t('已忘掉')); ctx.closeLayer(true); } catch (error) { fail(error.message); }
    });
    return (await done).value === true;
  };
})();
