// "Export" in the console: a menu of formats, and the file the browser saves (#121).
(function () {
  'use strict';
  const { t } = window.WaymarkI18n;
  const FORMATS = [['xlsx', () => t('Excel 表格（.xlsx）')], ['csv', () => t('CSV 文件')], ['md', () => t('Markdown 表格')], ['json', () => t('JSON（给程序用）')]];

  /** The name the server gave the file: RFC 5987, so that Chinese survives. */
  const nameOf = response => {
    const found = /filename\*=UTF-8''([^;]+)/.exec(response.headers.get('content-disposition') || '');
    return found ? decodeURIComponent(found[1]) : 'waymark-export';
  };

  async function save({ api, toast, failed }, address, format) {
    try {
      // Fetched instead of opened: an error is shown here, and not saved as a file.
      const response = await api.file(`${address}${address.includes('?') ? '&' : '?'}format=${format}`);
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'HTTP ' + response.status);
      const name = nameOf(response), url = URL.createObjectURL(await response.blob());
      const link = Object.assign(document.createElement('a'), { href: url, download: name });
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      toast(t('已导出 {0}', [name]));
    } catch (error) { failed(error); }
  }

  window.WaymarkExport = (ctx, anchor, address) =>
    ctx.openMenu(anchor, FORMATS.map(([format, label]) => ({ label: label(), icon: 'download', run: () => save(ctx, address, format) })));
})();
