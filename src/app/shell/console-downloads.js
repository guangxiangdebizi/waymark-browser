// Files that agents fetched and that pages saved (#292): the list of `waymark downloads`, as a view beside the tasks they
// came for. Waymark never opens one. At the computer a file is shown in its folder; on a phone, which has no such folder,
// it is saved to the phone. GET /api/downloads names only the files of profiles the caller may see.
(function () {
  'use strict';

  const { t, th } = window.WaymarkI18n;
  const { esc, taskName } = window.AgentLabels;
  const C = window.WaymarkClients;
  const { bytes } = window.WaymarkStored;

  /** status -> [look, word] */
  const STATES = { saved: ['done', () => t('已保存')], running: ['working', () => t('正在接收')], quarantined: ['failed', () => t('已隔离')], not_saved: ['failed', () => t('没收完')] };
  const SCANS = { clean: () => t('扫描程序没有发现问题'), flagged: () => t('扫描程序发现了问题'), 'scan-failed': () => t('扫描程序没能检查它'), 'not-scanned': () => t('没有扫描') };
  /** What people look for a file by. The first that fits; the last fits everything. */
  const SHEET = '<path d="M4 2h5.5L13 5.5V14H4z"/><path d="M9.5 2v3.5H13"/>';
  const TYPES = [
    { id: 'program', label: () => t('程序和脚本'), test: row => row.executable, icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11M5 8.5l1.5 1.2L5 11M8 11h2.5"/>' },
    { id: 'table', label: () => t('表格'), ends: 'xls xlsx csv tsv ods numbers', icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6.5h11M2.5 9.8h11M6.5 3v10"/>' },
    { id: 'document', label: () => t('文档'), ends: 'pdf doc docx odt rtf txt md html htm epub ppt pptx odp json xml log', icon: SHEET + '<path d="M6 8.5h5M6 11h3.5"/>' },
    { id: 'image', label: () => t('图片'), ends: 'png jpg jpeg gif webp svg avif bmp heic tif tiff ico psd', icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1"/><path d="m3 12 3.5-3 2 1.6L11 8l2.5 2.5"/>' },
    { id: 'media', label: () => t('音频和视频'), ends: 'mp4 mov mkv webm avi m4v mp3 wav m4a flac ogg aac srt vtt', icon: '<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M6.8 6v4L10 8z"/>' },
    { id: 'archive', label: () => t('压缩包'), ends: 'zip rar 7z gz tgz tar bz2 xz zst', icon: '<path d="M3 5.5 8 2.8l5 2.7v5L8 13.2 3 10.5z"/><path d="M3 5.5 8 8l5-2.5M8 8v5"/>' },
    { id: 'other', label: () => t('其他文件'), icon: SHEET }
  ].map(({ ends, test, ...type }) => { const known = new Set(ends?.split(' ')); return { ...type, test: test || (ends ? row => known.has(row.name.split('.').pop().toLowerCase()) : () => true) }; });
  const typeOf = row => TYPES.find(({ test }) => test(row));

  /** The site a file came from. One that a page has made has its site behind `blob:`; one that is its own address has none. */
  function siteOf({ url = '' }) {
    if (url.startsWith('waymark:')) return t('Waymark 生成的');
    return /^(?:blob:)?https?:/.test(url) ? C.host(url.replace(/^blob:/, '')) : '';
  }
  const time = iso => new Date(iso).toLocaleTimeString(window.WaymarkI18n.locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const sizeOf = row => row.status === 'running' || row.status === 'not_saved' ? '' : bytes(row.bytes);
  const fileOf = row => `/api/downloads/${encodeURIComponent(row.id)}/file`;
  const gone = () => t('文件会从运行 Waymark 的电脑上删掉，不能恢复。');

  /** `places.folder`: the file can be shown in its folder, because Waymark has a window and the person is at it. */
  const kindOf = (ctx, places) => ({
    route: 'downloads', title: t('下载'), search: t('搜索文件名、网站或任务'), lede: t('AI 取来的和网页存下来的文件。Waymark 只保存，从不打开它们。'), className: 'dl', near: true,
    empty: `<div class="empty"><div class="ill">${ctx.ic('download')}</div><b>${th('还没有下载过文件')}</b><p>${th('AI 取文件，或者网页存下文件以后，会列在这里。')}</p></div>`,
    name: row => row.name,
    columns: [
      { id: 'name', label: t('文件名'), p: 0, slot: 'name', min: 220, width: 'minmax(220px,2.2fr)', sort: row => row.name.toLowerCase(), cell: row => `<span class="dl-type" title="${esc(typeOf(row).label())}"><svg viewBox="0 0 16 16" aria-hidden="true">${typeOf(row).icon}</svg></span><span class="ellipsis" translate="no">${esc(row.name)}</span>` },
      { id: 'state', label: t('状态'), p: 1, slot: 'side', min: 90, width: 'minmax(90px,max-content)', sort: row => Object.keys(STATES).indexOf(row.status), cell: row => `<span class="wl-st ${STATES[row.status][0]}">${esc(STATES[row.status][1]())}</span>` },
      { id: 'site', label: t('网站'), p: 1, slot: 'second', min: 130, width: 'minmax(130px,1fr)', sort: siteOf, cell: row => `<span class="sub" translate="no">${esc(siteOf(row) || '–')}</span><i class="tk-at">${esc([sizeOf(row), time(row.createdAt)].filter(Boolean).map(word => ' · ' + word).join(''))}</i>` },
      { id: 'size', label: t('大小'), p: 2, num: true, min: 70, width: 'max-content', sort: row => row.bytes, cell: row => esc(sizeOf(row)) || '<span class="sub">–</span>' },
      { id: 'when', label: t('时间'), p: 2, num: true, min: 60, width: 'max-content', sort: row => row.createdAt, cell: row => esc(window.WaymarkList.clock(row.createdAt)) },
      { id: 'task', label: t('任务'), p: 3, min: 150, width: 'minmax(150px,1.2fr)', sort: row => row.task && taskName(row.task.name), cell: row => row.task ? `<span class="tb-who">${C.avatar(row.task.client, 16)}<span class="ellipsis">${esc(taskName(row.task.name))}</span></span>` : '<span class="sub">–</span>' },
      { id: 'account', label: t('账号'), p: 4, min: 90, width: 'minmax(90px,max-content)', sort: row => row.account, cell: row => esc(row.account) || '<span class="sub">–</span>' }
    ],
    text: row => [row.name, siteOf(row), row.task && taskName(row.task.name), row.task?.client.label, row.account, typeOf(row).label()].filter(Boolean).join(' '),
    filters: [
      { id: 'quarantined', label: t('已隔离'), alarm: true, test: row => row.status === 'quarantined' }, { id: 'running', label: t('正在接收'), test: row => row.status === 'running' }, { id: 'lost', label: t('没收完'), test: row => row.status === 'not_saved' },
      ...TYPES.map(type => ({ id: type.id, label: type.label(), test: row => typeOf(row) === type }))
    ],
    groups: [{ id: 'day', label: t('日期'), of: row => window.AgentLabels.dayLabel(row.createdAt), asFound: true }, { id: 'site', label: t('网站'), of: siteOf, rest: t('不知道来自哪个网站') }, { id: 'task', label: t('任务'), of: row => row.task ? taskName(row.task.name) : '', rest: t('不属于任何任务') }, { id: 'account', label: t('账号'), of: row => row.account }],
    group: 'day', sort: '-when',
    act: row => row.status !== 'saved' ? undefined : places.folder ? { id: 'folder', label: t('在文件夹中显示'), icon: 'folder' } : { id: 'save', label: places.away ? t('保存到这台设备') : t('保存一份'), icon: 'download' },
    bulk: {
      kind: 'downloads', reload: () => ctx.reload(), may: row => row.status !== 'running', reason: ({ reason }) => reason === 'arriving' ? t('还在接收') : undefined,
      acts: () => [{ id: 'remove', label: t('删除'), icon: 'trash', danger: true, done: n => t('删除了 {0} 个', [n]), ask: async rows => {
        const { value } = await ctx.dialog({ title: rows.length === 1 ? t('删除 {0}？', [rows[0].name]) : t('删除 {0} 个文件？', [rows.length]), body: `<p>${esc(t('一共 {0}。', [bytes(rows.reduce((sum, row) => sum + (row.bytes || 0), 0))]))}${esc(gone())}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('删除'), value: true, danger: true }] });
        return value === true ? {} : undefined;
      } }]
    },
    detail: row => {
      const button = (act, label, cls = '') => `<button class="btn sm ${cls}" data-f="${act}" data-do="${act}">${esc(label)}</button>`, here = row.status === 'saved';
      const facts = [
        [t('状态'), `<span class="wl-st ${STATES[row.status][0]}">${esc(STATES[row.status][1]())}</span>`], [t('大小'), esc(sizeOf(row))], [t('时间'), esc(window.WaymarkList.clock(row.createdAt))],
        [t('来源'), /^(waymark|data):/.test(row.url) ? esc(siteOf(row)) : `<span translate="no">${esc(row.url)}</span>`],
        [t('任务'), row.task && `<a href="#/history/${encodeURIComponent(row.task.id)}">${esc(taskName(row.task.name))}</a><span class="sub">${esc(row.task.client.label)}</span>`], [t('账号'), row.profile && `<a href="#/network?open=${encodeURIComponent(row.profile)}">${esc(row.account)}</a>`],
        [t('安全扫描'), row.status === 'saved' || row.status === 'quarantined' ? esc(SCANS[row.scan]()) : ''], [places.folder ? t('位置') : t('在运行 Waymark 的电脑上'), here && `<span translate="no">${esc(row.path)}</span>`]
      ];
      return [
        { key: 'acts', html: `<div class="wl-acts">${here && places.folder ? button('folder', t('在文件夹中显示'), 'primary') : ''}${here ? button('save', places.away ? t('保存到这台设备') : t('保存一份'), places.folder ? '' : 'primary') : ''}${row.status === 'running' ? button('stop', t('停止接收'), 'danger') : button('remove', t('删除'), 'danger')}</div>` },
        row.status === 'quarantined' && { key: 'shut', html: `<p class="wl-note">${ctx.ic('shield')}<span>${row.scan === 'flagged' ? th('扫描程序发现了问题。文件已经隔离，不会交给任何人，也不能从这里取出。') : th('扫描程序没能检查它。文件已经隔离，不会交给任何人，也不能从这里取出。')}</span></p>` },
        row.status === 'not_saved' && { key: 'lost', html: `<p class="wl-note">${ctx.ic('alert')}<span>${th('网页开始存这个文件，但没有收完。')}${row.stopped ? `<br>${th('它被取消了，或者浏览器在收完之前关掉了。')}` : row.note ? `<br><span translate="no">${esc(row.note)}</span>` : ''}</span></p>` },
        here && row.executable && { key: 'runs', html: `<p class="wl-note">${ctx.ic('alert')}<span>${th('这种文件一打开就会运行。先确认它来自可信的地方。')}</span></p>` },
        { key: 'facts', html: `<dl class="wl-dl">${facts.filter(([, value]) => value).map(([name, value]) => `<dt>${esc(name)}</dt><dd>${value}</dd>`).join('')}</dl>` }
      ];
    }
  });

  /** The files with the name of their task and account. */
  async function load(api, names) {
    const [{ files, folder, tasks }, { profiles = [] }] = await Promise.all([api.get('/api/downloads'), names]), byId = new Map(tasks.map(task => [task.id, task]));
    const label = name => { const profile = profiles.find(item => item.name === name); return !name ? '' : name === 'default' || profile?.isDefault ? t('默认账号') : profile?.label || name; };
    return { folder, rows: files.map(file => ({ ...file, task: byId.get(file.taskId), account: label(file.profile) })) };
  }
  const namesOf = api => api.get('/api/settings').catch(() => ({}));
  window.WaymarkList.findable.push({ route: 'downloads', icon: 'download', load: async ctx => ({ kind: kindOf(ctx, {}), rows: (await load(ctx.api, namesOf(ctx.api))).rows }) });

  let current;
  window.WaymarkDownloads = async ctx => {
    const { api } = ctx, places = { away: ctx.away, folder: false }, names = namesOf(api);
    const list = ctx.list(window.WaymarkList.create(ctx, { ...kindOf({ ...ctx, reload: () => reload() }, places), run }));
    current = list;
    list.show();
    async function reload() {
      const { rows, folder } = await load(api, names);
      places.folder = folder && !ctx.away;
      if (ctx.active()) list.update(rows);
    }
    const why = error => error.data?.reason === 'gone' ? t('文件已经不在原来的位置了。') : error.message;
    const ACTIONS = {
      async folder(row) {
        try { await api.post(`/api/downloads/${encodeURIComponent(row.id)}/folder`); ctx.toast(t('已在运行 Waymark 的电脑上打开文件夹')); }
        catch (error) { ctx.toast(why(error)); }
      },
      // The browser fetches it itself: it can be larger than what a page may hold.
      save(row) { const link = Object.assign(document.createElement('a'), { href: fileOf(row), download: row.name }); document.body.append(link); link.click(); link.remove(); },
      async stop(row) { await api.post(`/api/downloads/${encodeURIComponent(row.id)}/remove`); ctx.toast(t('已停止接收')); await reload(); },
      async remove(row) {
        // Of a file that never came there is only the line.
        if (row.status !== 'not_saved') {
          const { value } = await ctx.dialog({ title: t('删除 {0}？', [row.name]), body: `<p>${esc(gone())}</p>`, actions: [{ label: t('取消'), value: false }, { label: t('删除'), value: true, danger: true }] });
          if (value !== true) return;
        }
        await api.post(`/api/downloads/${encodeURIComponent(row.id)}/remove`);
        ctx.toast(t('已删除'));
        await reload();
      }
    };
    async function run(act, row) { await ACTIONS[act](row); }
    list.reload = reload;
    await reload();
  };
  /** A file came, went or was finished. */
  window.WaymarkDownloads.changed = window.WaymarkPace(500, async () => { if (document.querySelector('.wl.dl') && document.getElementById('layer').hidden) await current?.reload(); });
})();
