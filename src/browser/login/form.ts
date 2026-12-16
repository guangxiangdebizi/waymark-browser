/** Internal transport metadata only. Auxiliary fields may contain CSRF tokens; never log or expose them. */
export interface LoginForm {
  action: string;
  username: string;
  password: string;
  submitIndex: number;
  hidden: Array<[string, string]>;
  submit: [string, string] | null;
}

/** Serialized into an isolated world. A match identifies a form, not permission to use an account. */
export function inspectLoginForm(): LoginForm | null {
  try {
    if (window !== top || !isSecureContext || location.protocol !== 'https:' || window.origin !== location.origin) return null;
    const page = new URL(location.href);
    if (page.username || page.password || document.querySelector('base[target]')) return null;
    const passwords = document.querySelectorAll<HTMLInputElement>('input[type="password" i]');
    if (passwords.length !== 1) return null;
    const form = passwords[0].form;
    if (!form) return null;

    // A named control (including "action" or "elements") can shadow its form's DOM properties.
    const proto = HTMLFormElement.prototype;
    if (Reflect.get(proto, 'method', form) !== 'post' || Reflect.get(proto, 'enctype', form) !== 'application/x-www-form-urlencoded') return null;
    if (Reflect.get(proto, 'autocomplete', form) === 'off' || !['', '_self'].includes(Reflect.get(proto, 'target', form))) return null;
    const action = new URL(Reflect.get(proto, 'action', form));
    if (action.origin !== location.origin || action.href !== location.origin + action.pathname) return null;
    const fields: HTMLFormControlsCollection = Reflect.get(proto, 'elements', form);
    if (fields.length > 64 || Element.prototype.querySelector.call(form, '[form], [contenteditable], [dirname]')) return null;
    if (Element.prototype.hasAttribute.call(form, 'onsubmit')) return null;
    // image submitters participate in submission but are deliberately omitted from form.elements.
    const buttons = [...document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('button,input')];
    if (buttons.some(b => b.type === 'image' && b.form === form)) return null;
    const names = new Set<string>(), auxiliary: HTMLInputElement[] = [];
    let username: HTMLInputElement | undefined, submitter: HTMLInputElement | HTMLButtonElement | undefined;
    for (const field of fields) {
      if (field instanceof HTMLFieldSetElement) continue;
      if (!(field instanceof HTMLInputElement || field instanceof HTMLButtonElement)) return null;
      if (field.closest('form') !== form || field.matches(':disabled,[form],[formaction],[formmethod],[formenctype],[formtarget],[formnovalidate],[onclick]')) return null;
      if (field.type === 'button') continue;
      if (field.name) {
        const key = field.name.normalize('NFKC').toLowerCase();
        if (key.length > 256 || /[\s\0]/.test(key) || key === '_charset_' || names.has(key)) return null;
        names.add(key);
      } else if (field.type !== 'submit') return null;
      if (field instanceof HTMLInputElement && field.type === 'hidden') {
        if (field.hasAttribute('autocomplete')) return null;
        auxiliary.push(field);
      } else if (field.type === 'submit') {
        if (submitter) return null;
        submitter = field;
      } else {
        if (!(field instanceof HTMLInputElement) || field.readOnly || field.value.length !== 0 || field.multiple) return null;
        const hint = (field.getAttribute('autocomplete') || '').trim().toLowerCase();
        if (field === passwords[0]) {
          if (hint && !/^(?:on|(?:section-\S+\s+)?current-password(?:\s+webauthn)?)$/.test(hint)) return null;
        } else {
          if (username || !['text', 'email', 'tel'].includes(field.type)) return null;
          if (hint && !/^(?:on|(?:section-\S+\s+)?(?:username|email|tel)(?:\s+webauthn)?)$/.test(hint)) return null;
          username = field;
        }
      }
    }
    if (!username || !submitter || username.compareDocumentPosition(passwords[0]) !== Node.DOCUMENT_POSITION_FOLLOWING) return null;
    for (const field of [username, passwords[0], submitter]) {
      if (field.closest('[hidden],[inert],[aria-hidden="true" i],[aria-disabled="true" i]')) return null;
      if (!field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return null;
      const box = field.getBoundingClientRect();
      if (box.width < 8 || box.height < 8) return null;
      let opacity = 1;
      for (let node: Element | null = field; node; node = Reflect.get(Node.prototype, 'parentElement', node)) {
        opacity *= Number(getComputedStyle(node).opacity);
        if (opacity < 0.1) return null;
      }
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      if (!hit || !field.contains(hit)) return null;
    }
    if (submitter.value.length > 4096 || auxiliary.some(field => field.value.length > 4096)) return null;
    return {
      action: action.href, username: username.name, password: passwords[0].name, submitIndex: buttons.indexOf(submitter),
      hidden: auxiliary.map(field => [field.name, field.value]), submit: submitter.name ? [submitter.name, submitter.value] : null
    };
  } catch { return null; }
}
