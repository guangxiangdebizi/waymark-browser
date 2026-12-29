import { DEEP_DOM_SOURCE } from '../perception/deepDom.js';
import { REFS } from '../perception/refRegistrySource.js';
import { VISIBLE_SOURCE } from '../perception/visibility.js';

/**
 * Which fields of a page ask for an account that somebody already has, read where the page cannot see it (the world of
 * the refs). Nothing here needs a <form>: today's pages often have none. What is found is described by refs, and never
 * decides anything on its own: it takes a saved sign-in of the very origin, and an agent's click on the button.
 */
export interface SignInForm {
  /** account: the page asks for the account first and for the password on its next step. */
  step: 'account' | 'password';
  user?: string;
  password?: string;
  /** The button that goes on; without one, Enter does. */
  submit?: string;
  /** What the account field holds already. It stays in this process. */
  named: string;
  document: string;
}

/** What a page shows of a sign-in that is under way. */
export interface SignInState {
  asksPassword: boolean;
  /** An account field that asks for the first step of a sign-in. */
  asksCode: boolean;
  /** Words of refusal beside the form, or on a page that has little else to say. */
  refuses: boolean;
  /** A password field holds something. */
  filled: boolean;
  origin: string;
  path: string;
  /** Names of storage entries that look like a session, each with a short print of its value. */
  storage: Record<string, string>;
  document: string;
}

const words = (...lists: string[]) => new RegExp(lists.join('|'), 'i').source;
const SIGN_IN = words('log.?in|log.?on|sign.?in|signin|authenticat|passport|sso', '登录|登入|登錄|登陆', 'ログイン|サインイン', '로그인', 'anmeld|einlogg', 'connexion|connecter|identifi', 'iniciar sesi|acceder|ingresar', 'entrar|acessar');
const GO_ON = words('next|continue|proceed|submit', '下一步|下一页|继续|繼續|确定|確定|提交', '次へ|続行|続ける', '다음|계속', 'weiter|fortfahren', 'suivant|continuer|valider', 'siguiente|continuar', 'próxim|avançar');
const SIGN_UP = words('sign.?up|regist|join now|create.{0,14}(account|profile)|subscri|newsletter', '注册|註冊|创建.{0,4}(账|帐|賬)|订阅|訂閱', '新規|アカウント.{0,3}作成', '회원가입|가입', 'konto erstellen|abonnieren', "s'inscrire|créer un compte|abonner", 'crear.{0,8}cuenta|suscrib', 'criar.{0,6}conta|cadastr|inscrev');
const OTHER = words('forgot|reset|recover|show|hide|reveal|google|facebook|apple|github|microsoft|wechat|twitter|passkey|security key|qr|sms|text me|another|other|cancel|close|back\\b|help', '忘记|忘記|找回|显示|隐藏|顯示|隱藏|微信|支付宝|微博|扫码|掃碼|二维码|短信|验证码登录|其他|返回|取消|关闭', '忘れ|表示|キャンセル|戻る', '잊|취소|표시', 'vergessen|anzeigen|abbrechen|zurück', 'oubli|afficher|annuler|retour', 'olvid|mostrar|cancelar|volver', 'esquec|voltar');
const ACCOUNT = words('user|e-?mail|login|account|acct|phone|mobile|identifier|member|handle', '账号|帐号|賬號|帳號|账户|帳戶|用户|用戶|邮箱|郵箱|(电子|電子)?(邮件|郵件)|手机|手機|学号|學號|工号|工號|会员|會員', 'ユーザー|メール|アカウント|会員', '아이디|이메일|계정', 'benutzer|konto', 'utilisateur|identifiant|courriel', 'usuario|correo|cuenta', 'usuário|\\bconta\\b', 'utente');
/** A code that is sent, shown or made up by a device to be typed once: for the person. "Code" alone can be a country's or a shop's, so how it comes has to stand with it. */
const CODE = words('one.?time|otp\\b|2fa|mfa|totp|captcha|passcode|(verif(y|ication)|security|auth|sms|e?-?mail|text|confirm(ation)?|check|valid(ate|ation)?|login|sign.?in).?code\\b|\\bcode\\b.{0,20}\\b(sent|e-?mailed|texted|from|in your)\\b|\\b(sent|digit|e-?mailed|texted)\\b.{0,20}\\bcode\\b',
  '验证码|驗證碼|校验码|校驗碼|确认码|確認碼|动态(码|密码|口令)|動態(碼|密碼|口令)|(短信|簡訊|邮件|郵件|邮箱|郵箱|安全)(码|碼)|(邮件|郵件|邮箱|郵箱|短信|簡訊|收到).{0,8}(代码|代碼)',
  '(認証|確認|セキュリティ).?(コード|番号)|(届いた|送信|記載|桁).{0,8}コード', '인증 ?번호|(인증|확인|보안) ?코드|(전송|보낸|자리).{0,8}코드', '(bestätigungs|sicherheits|prüf|einmal)code|\\bcode\\b.{0,40}(gesendet|geschickt)',
  'code (de (vérification|sécurité|confirmation|validation)|re[cç]u|envoy|à \\d)', 'c[oó]digo(?! (de |do |del |da )?(usu|client|pa[ií]s|postal|[aá]rea|promo|desc|cup))', 'codice (di (verifica|sicurezza|conferma)|inviat|ricevut|otp)', 'код (из|подтвержд|безопасн)|(введите|отправ).{0,20}код');
/** Any code at all. A field that asks for one can be an account ("customer code"), but not while a better one stands there. */
const ANY_CODE = words(CODE, 'code\\b|c[oó]digo|codice|код|\\bpin\\b|(?<![号號密])[码碼]|コード|코드');
const REFUSED = words("incorrect|invalid|wrong|not match|doesn.?t match|didn.?t match|fail|denied|try again|not recogni[sz]ed|unknown (user|account)|locked|too many", '错误|錯誤|不正确|不正確|不匹配|失败|失敗|不存在|锁定|鎖定|有误', '正しくありません|違います|間違|できません', '잘못|올바르지|일치하지|실패', 'falsch|ungültig|fehlgeschlagen', 'incorrecte?|invalide|échec|erroné', 'incorrect|inválid|errón|fallid|falló', 'incorret|inválid|falhou');

/**
 * What one field asks for, by its own words: the one answer to which field names the account, for the form that is filled
 * and for the one that is watched (watchScript.ts). The label of a code often names the mailbox or the telephone it went to.
 */
export const FIELD_SOURCE = `
    const re = source => new RegExp(source, 'i');
    const FIELD = { account: re(${JSON.stringify(ACCOUNT)}), code: re(${JSON.stringify(CODE)}), anyCode: re(${JSON.stringify(ANY_CODE)}) };
    const words = text => String(text || '').replace(/\\s+/g, ' ').trim().slice(0, 200);
    const tokens = el => (el.getAttribute('autocomplete') || '').toLowerCase().split(/\\s+/);
    const labelsOf = el => [el.name, el.id, el.getAttribute('aria-label'), el.placeholder, ...Array.from(el.labels || []).map(label => label.textContent)].filter(Boolean).map(words).join(' ');
    const isText = el => el.localName === 'input' && ['text', 'email', 'tel', 'number'].includes(el.type);
    const saysAccount = el => el.type === 'email' || tokens(el).some(token => token === 'username' || token === 'email' || token === 'tel');
    const isCode = el => isText(el) && !saysAccount(el) && (tokens(el).includes('one-time-code') || el.maxLength === 1 || FIELD.code.test(labelsOf(el)));
    const isAccount = el => isText(el) && !isCode(el) && (saysAccount(el) || FIELD.account.test(labelsOf(el)) && !FIELD.anyCode.test(labelsOf(el)));
    // Of the fields before a password: the one that says it is the account, else the nearest that asks for no code.
    const accountAmong = fields => fields.filter(isAccount).pop() || fields.filter(el => !FIELD.anyCode.test(labelsOf(el))).pop() || fields.filter(el => !isCode(el)).pop();`;

/** `K`: the words above and the browser-side readers both questions share. Needs DEEP_DOM_SOURCE and VISIBLE_SOURCE. */
const FIELDS_SOURCE = `${DEEP_DOM_SOURCE}
${VISIBLE_SOURCE}
${FIELD_SOURCE}
    const K = { signIn: re(${JSON.stringify(SIGN_IN)}), goOn: re(${JSON.stringify(GO_ON)}), signUp: re(${JSON.stringify(SIGN_UP)}), other: re(${JSON.stringify(OTHER)}), refused: re(${JSON.stringify(REFUSED)}) };
    const shown = el => visible(el) && !el.closest('[inert],[aria-hidden="true" i]');
    const inputs = deepAll(document, el => el.localName === 'input');
    const passwords = inputs.filter(el => el.type === 'password' && shown(el));
    const codes = inputs.filter(el => (isCode(el) || el.type === 'password' && tokens(el).includes('one-time-code')) && shown(el));`;

/** The sign-in form of the page, or null where there is none, or more than one could be meant. */
export const FIND_SIGN_IN_SOURCE = `(() => {
    if (window !== top || location.protocol !== 'https:') return null;
${FIELDS_SOURCE}
    const refs = ${REFS};
    if (!refs) return null;
    const ready = el => shown(el) && !el.disabled && !el.readOnly;
    // Two passwords, or one that is to be made up, belong to a sign-up or a change of password.
    if (passwords.length > 1 || passwords.some(el => tokens(el).includes('new-password') || tokens(el).includes('one-time-code') || el.value)) return null;
    // A code or a captcha is for the person.
    if (codes.length) return null;
    const password = passwords[0];
    if (password && !ready(password)) return null;
    const accounts = inputs.filter(el => isText(el) && shown(el) && !tokens(el).some(token => /^(cc-|new-|given|family|address|postal|street|bday|organization|url)/.test(token)));
    const buttonsIn = root => deepAll(root, el => el.matches('button,input[type="submit" i],input[type="button" i],input[type="image" i],[role="button"]')).filter(shown);
    const follows = (a, b) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const textOf = el => words(el.innerText || el.value || el.getAttribute('aria-label') || el.title || el.alt);
    /** The smallest part of the page around a field that also holds a button after it. */
    const around = field => {
      const form = closestDeep(field, 'form');
      if (form && buttonsIn(form).length) return form;
      for (let el = composedParent(field), n = 0; el && n < 14; el = composedParent(el), n++) if (buttonsIn(el).some(button => follows(field, button) && !K.other.test(textOf(button)))) return el;
      return form || document.body;
    };
    const goOnButton = (field, root) => {
      const score = el => {
        const text = textOf(el), submits = (el.localName === 'button' || el.localName === 'input') && (el.type === 'submit' || el.type === 'image') && el.form;
        if (K.signUp.test(text)) return -1;
        return (K.signIn.test(text) ? 4 : 0) + (K.goOn.test(text) ? 3 : 0) + (submits ? 2 : 0) + (follows(field, el) ? 1 : -2) - (K.other.test(text) ? 5 : 0);
      };
      const best = buttonsIn(root).map(el => ({ el, score: score(el) })).filter(item => item.score > 1).sort((a, b) => b.score - a.score)[0];
      return best && best.el;
    };
    const said = (step, user, field) => {
      const root = around(field), form = closestDeep(field, 'form'), button = goOnButton(field, root), text = button ? textOf(button) : '';
      const about = [form && form.id, form && form.getAttribute('name'), form && form.getAttribute('action')].filter(value => typeof value === 'string').join(' ');
      if (step === 'password' && K.signUp.test(about) && !K.signIn.test(about)) return null;
      if (step === 'account') {
        const place = [location.hostname, location.pathname, document.title, about, text, ...deepAll(root, el => /^h[1-3]$/.test(el.localName)).map(textOf)].join(' ');
        if (!button || !(K.goOn.test(text) || K.signIn.test(text)) || !K.signIn.test(place) || K.signUp.test(text + ' ' + about)) return null;
      }
      const ref = el => el ? refs.of.get(el) : undefined;
      return { step, user: user && !user.readOnly && !user.disabled ? ref(user) : undefined, password: password ? ref(password) : undefined, submit: ref(button),
        named: user ? user.value : '', document: String(performance.timeOrigin) };
    };
    if (password) {
      const root = around(password), before = accounts.filter(el => inside(root, el) && follows(el, password));
      const user = accountAmong(before);
      // The account may stand there out of sight, for password managers.
      const hidden = user ? undefined : inputs.find(el => tokens(el).includes('username') && el.value && !shown(el));
      const found = said('password', user, password);
      return found && hidden ? { ...found, named: hidden.value } : found;
    }
    const candidates = accounts.filter(isAccount);
    return candidates.length === 1 && ready(candidates[0]) && !K.signUp.test(labelsOf(candidates[0])) ? said('account', candidates[0], candidates[0]) : null;
  })()`;

/** Names that cookies and storage entries of a signed-in session tend to have. */
export const SESSION_NAME = /sess|sid|auth|token|jwt|login|logged|remember|user|account|identity|credential/i;

/** A short print of what a value is, so that a change shows and the value does not. */
export const PRINT_SOURCE = `
    const print = text => { let h = 5381; for (let i = 0; i < text.length; i++) h = (h * 33 ^ text.charCodeAt(i)) >>> 0; return text.length + ':' + h.toString(36); };
    const storagePrints = () => {
      const found = {};
      for (const [mark, get] of [['l', () => localStorage], ['s', () => sessionStorage]]) {
        try {
          const store = get();
          for (let i = 0; i < Math.min(store.length, 300); i++) { const key = store.key(i); if (${SESSION_NAME}.test(key)) found[mark + ':' + key.slice(0, 80)] = print(String(store.getItem(key))); }
        } catch { /* a page may have none */ }
      }
      return found;
    };`;

export const SIGN_IN_STATE_SOURCE = `(() => {
${FIELDS_SOURCE}
${PRINT_SOURCE}
    const alerts = deepAll(document, el => el.matches('[role="alert"],[aria-live="assertive"],[aria-invalid="true"],[class*="error" i],[class*="invalid" i]')).filter(shown).slice(0, 20);
    const text = document.body ? String(document.body.innerText || '') : '';
    const refuses = alerts.some(el => el.getAttribute('aria-invalid') === 'true' || K.refused.test(words(el.innerText))) || text.length < 600 && K.refused.test(text);
    return { asksPassword: passwords.length > 0, asksCode: codes.length > 0, refuses, filled: passwords.some(el => el.value), origin: location.origin, path: location.pathname, storage: storagePrints(), document: String(performance.timeOrigin) };
  })()`;
