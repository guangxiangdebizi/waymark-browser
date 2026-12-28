// Cards that installed plaza packages add to the console (#122). A card is data: the page builds it from DOM nodes and
// text, never from HTML, so a title such as <img onerror=…> is shown as those characters and runs nothing. A metric
// reads one local GET endpoint; a form saves the package's own settings; a link goes to a console route.
(function (root) {
  'use strict';

  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  };
  const pick = (value, path) => path.split('.').reduce((at, key) => (at && typeof at === 'object' ? at[key] : undefined), value);

  function metric(card, body, ctx) {
    const value = el('b', 'ps-value', '…');
    body.append(value);
    if (!/^\/api\/[a-z0-9][a-z0-9/_-]*$/.test(card.metric.endpoint)) { value.textContent = '—'; return; }
    ctx.api.get(card.metric.endpoint).then(data => {
      const found = pick(data, card.metric.field);
      value.textContent = found === undefined || found === null ? '—' : String(typeof found === 'object' ? JSON.stringify(found) : found) + (card.metric.unit ? ' ' + card.metric.unit : '');
    }, () => { value.textContent = ctx.t('读取失败'); });
  }

  function form(card, body, ctx) {
    const formNode = el('form', 'ps-form');
    const inputs = [];
    for (const field of card.form.fields) {
      const row = el('label', 'ps-field');
      row.append(el('span', '', field.label));
      const current = card.values?.[field.name] ?? field.default;
      let input;
      if (field.type === 'select') {
        input = el('select', 'select');
        for (const option of field.options || []) {
          const node = el('option', '', option.label);
          node.value = option.value;
          node.selected = option.value === current;
          input.append(node);
        }
      } else {
        input = el('input', field.type === 'toggle' ? '' : 'input');
        input.type = field.type === 'toggle' ? 'checkbox' : field.type === 'number' ? 'number' : 'text';
        if (field.type === 'toggle') input.checked = current === true;
        else if (current !== undefined) input.value = String(current);
      }
      input.name = field.name;
      row.append(input);
      inputs.push([field, input]);
      formNode.append(row);
    }
    const save = el('button', 'btn sm', ctx.t('保存'));
    save.type = 'submit';
    const note = el('span', 'muted ps-note');
    note.setAttribute('role', 'status');
    formNode.append(save, note);
    formNode.addEventListener('submit', async event => {
      event.preventDefault();
      const values = {};
      for (const [field, input] of inputs) values[field.name] = field.type === 'toggle' ? input.checked : field.type === 'number' ? Number(input.value) : input.value;
      save.disabled = true;
      try {
        await ctx.api.post('/api/plaza/packages/' + encodeURIComponent(card.package) + '/settings', { card: card.id, values });
        note.textContent = ctx.t('已保存');
      } catch (error) { note.textContent = error.message; } finally { save.disabled = false; }
    });
    body.append(formNode);
  }

  function link(card, body) {
    const anchor = el('a', 'btn sm', card.link.label);
    // Only a console route: a package cannot point the page at another site or a script.
    anchor.setAttribute('href', /^#\/[a-z]/.test(card.link.href) ? card.link.href : '#/');
    body.append(anchor);
  }

  /** The cards as one fragment, grouped by their group heading. */
  function render(cards, ctx) {
    const fragment = document.createDocumentFragment();
    let group;
    for (const card of cards) {
      if ((card.group || '') !== group) {
        group = card.group || '';
        if (group) fragment.append(el('h3', 'ps-group', group));
      }
      const box = el('div', 'card ps-card');
      const head = el('div', 'ps-head');
      head.append(el('b', '', card.title), el('small', 'muted', card.package));
      const body = el('div', 'ps-body');
      box.append(head, body);
      if (card.kind === 'metric' && card.metric) metric(card, body, ctx);
      else if (card.kind === 'form' && card.form) form(card, body, ctx);
      else if (card.kind === 'link' && card.link) link(card, body);
      fragment.append(box);
    }
    return fragment;
  }

  root.WaymarkSlots = { render };
})(window);
