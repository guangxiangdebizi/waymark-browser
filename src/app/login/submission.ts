import type { LoginForm } from '../../browser/login/form.js';
import type { LoginSecret } from '../../core/login/Vault.js';
import type { Target } from './target.js';

export function landing(status: number, location: string, target: Target, entry: LoginSecret) {
  if (status !== 302 && status !== 303) return;
  const url = new URL(location, target.scope.action);
  const decoded = decodeURIComponent(url.pathname).toLowerCase();
  if (url.origin !== target.scope.origin || url.href !== url.origin + url.pathname ||
      url.pathname === target.scope.path || url.pathname.startsWith('//') ||
      [entry.user, entry.secret].some(value => decoded.includes(value.toLowerCase()))) return;
  return url.href;
}

export function formBody(form: LoginForm, entry: LoginSecret) {
  const body = new URLSearchParams(form.hidden);
  body.append(form.username, entry.user);
  body.append(form.password, entry.secret);
  if (form.submit) body.append(...form.submit);
  return body.toString();
}
