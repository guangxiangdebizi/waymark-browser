/**
 * What pages say around a check, by language. Words only say what to look for: a check is something to work or to look at
 * (#437), and `checkParts.js` finds that by what it does. Without backslashes, because the scripts of a page carry these
 * as text.
 */
type Phrases = Record<string, string>;
const any = (...tables: Phrases[]) => tables.flatMap(table => Object.values(table)).join('|');

const PERSON = '(?:verify|confirm|prove|check) (?:that )?you(?: are|.re) (?:a )?(?:human|person|not a (?:ro)?bot)';
/** The names of checks. A page that says one of these may be a check, or only speak of them. */
export const SIGNAL = any({
  en: `captcha|security check|${PERSON}`, zh: '人机验证|安全验证|验证码|完成验证|人機驗證|安全驗證|驗證碼',
  ja: 'セキュリティ(?:確認|チェック)|ロボットではありません|人間ですか', ko: '보안 확인|로봇이 아닙니다|자동 ?입력 ?방지', es: '(?:comprobaci[oó]n|verificaci[oó]n) de seguridad|no soy un robot|que eres (?:humano|una persona)',
  pt: 'verifica[cç][aã]o de seguran[cç]a|n[aã]o sou um rob[oô]', fr: '(?:v[eé]rification|contr[oô]le) de s[eé]curit[eé]|pas un robot', de: 'sicherheits(?:[uü]ber)?pr[uü]fung|kein roboter|bist du ein mensch|sie ein mensch sind',
  it: '(?:controllo|verifica) di sicurezza|non sono un robot', ru: 'проверка безопасности|я не робот|что вы человек'
});

/** Words that ask for a proof, whatever else stands there. */
export const STRONG_SIGNAL = any({
  makers: 'arkose|funcaptcha|turnstile|geetest|hcaptcha|px-captcha',
  en: `human verification|${PERSON}|are you a robot|security check|slide to verify|drag the slider|slide right to|graphic captcha|image captcha|press and hold`,
  zh: '人机验证|安全验证|完成验证|滑动验证|拖动滑块|向右滑动|图形验证码|依次点击|按顺序点击|点击验证|拼图|人機驗證|安全驗證|滑動驗證|拖動滑塊',
  ja: 'セキュリティ(?:確認|チェック)|ロボットではありません|人間ですか|人間であることを確認', ko: '보안 확인|로봇이 아닙니다', es: '(?:comprobaci[oó]n|verificaci[oó]n) de seguridad|no soy un robot|que eres (?:humano|una persona)',
  pt: 'verifica[cç][aã]o de seguran[cç]a|n[aã]o sou um rob[oô]', fr: '(?:v[eé]rification|contr[oô]le) de s[eé]curit[eé]|pas un robot', de: 'sicherheits(?:[uü]ber)?pr[uü]fung|kein roboter|bist du ein mensch|sie ein mensch sind',
  it: '(?:controllo|verifica) di sicurezza|non sono un robot', ru: 'проверка безопасности|я не робот|что вы человек'
});

/** The title of a page that lets the visitor wait while it looks at the browser, in the languages the largest service has it in. */
export const WAIT = any({
  en: 'just a moment', zh: '请稍候|請稍候', ja: 'しばらくお待ちください', ko: '잠시만 기다(?:리십시오|려 ?주세요)', es: 'un momento', pt: '(?:s[oó] )?um momento', fr: 'un instant',
  de: 'nur einen moment|einen moment(?: bitte)?', it: 'un attimo|solo un momento', ru: 'один момент|подождите', nl: 'een moment geduld', tr: 'bir dakika l[uü]tfen', pl: 'jeszcze chwila'
});
/** What such a page says it is doing. A shop that prints a ticket lets people wait as well. */
export const PROVING = any({
  en: 'checking (?:that |if )?(?:you|your)|verifying|(?:you are|you.re) (?:a )?(?:human|person)|review(?:ing)? the security|ray id|ddos', zh: '正在(?:确认|检查|验证|检测|核实|確認|檢查|驗證)|真人|人机|检查.{0,6}(?:浏览器|连接)|cloudflare', ja: '確認(?:しています|中です)|検証(?:しています|中)|人間である|接続の安全',
  ko: '확인(?:하는| ?중)|검토해야|사람인지', es: 'comprobando|verificando|eres (?:humano|una persona)|revisar la seguridad', pt: 'verificando|voc[eê] [eé] (?:humano|uma pessoa)|revisar a seguran', fr: 'v[eé]rifi(?:ons|cation en cours)|[eê]tes (?:un )?humain|examiner la s[eé]curit',
  de: 'wird (?:über|ge)pr[uü]ft|(?:wir )?(?:über)?pr[uü]fen (?:wir|die|ob|ihr|dein)|ein mensch', it: 'verific(?:a in corso|hiamo|ando)|sei umano', ru: 'проверяем|проверка|что вы человек',
  // "The security of your connection", which the largest service has on every such page.
  connection: '连接的安全|連線的安全|接続の(?:セキュリティ|安全)|연결의? ?보안|seguridad de (?:tu|su) conexi|seguran[cç]a da sua conex|s[eé]curit[eé] de votre connexion|sicherheit (?:ihrer|deiner|der) verbindung|sicurezza della (?:tua|sua) connessione|безопасност[ьи] вашего'
});

/** Fit a piece into its gap, or slide to prove something: what a grip beside a picture is for. */
export const PUZZLE = any({
  en: '(?:slide|drag|move) .{0,40}(?:puzzle|piece|verify|verification|to fit)', zh: '[拖滑][动動].{0,8}(?:拼图|拼圖|验证|驗證|缺口|最右)|按住.{0,2}(?:滑块|滑塊)|拼图|拼圖', ja: 'パズル', ko: '퍼즐',
  es: '(?:arrastra|desliza|mueve)[a-z]* .{0,40}(?:puzle|puzzle|rompecabezas|pieza|verificar)', pt: '(?:arraste|deslize|mova) .{0,40}(?:quebra-cabe|puzzle|pe[cç]a|verificar)', fr: '(?:glisser|glissez|d[eé]placez) .{0,40}(?:puzzle|pi[eè]ce|v[eé]rifier)',
  de: '(?:zieh|schieb|beweg)[a-z]* .{0,40}(?:puzzle|puzzleteil|best[aä]tigen)', it: '(?:trascina|scorri|sposta)[a-z]* .{0,40}(?:puzzle|pezzo|verificare)', ru: 'пазл|(?:перетащите|сдвиньте|передвиньте|потяните) .{0,40}(?:проверки|фрагмент)',
  others: '(?:versleep|sleep|schuif) .{0,40}(?:puzzel|stuk|plek)|przesu.{0,40}(?:puzzl|układank|element)|(?:yapboz|bulmaca|parça).{0,40}(?:kaydır|sürükle|tamamla)|(?:kéo|trượt) .{0,40}(?:mảnh|ghép|xác minh)|(?:geser|seret) .{0,40}(?:puzzle|teka-teki|potongan|verifikasi)'
});

/** Pull a handle to its end. Only a page that speaks of a check means one by it: rooms are turned and prices are set in the same way. */
export const PULL = any({
  en: '(?:slide|drag|swipe|move) .{0,30}(?:right|end|slider|handle)|slide to', zh: '[拖滑][动動].{0,8}(?:滑块|滑塊|最右|右)|向右[拖滑]|按住.{0,4}(?:滑块|滑塊|滑动|滑動|拖动)', ja: 'スライダー?を|右(?:に|へ).{0,6}(?:スライド|ドラッグ)', ko: '슬라이더를|오른쪽으로.{0,6}(?:밀|끌|드래그)',
  es: '(?:arrastra|desliza|mueve)[a-z]* .{0,40}(?:derecha|control)', pt: '(?:arraste|deslize|mova) .{0,40}(?:direita|controle)', fr: '(?:glisser|glissez|d[eé]placez) .{0,40}(?:droite|curseur)', de: '(?:zieh|schieb|beweg)[a-z]* .{0,40}(?:rechts|regler)', it: '(?:trascina|scorri|sposta)[a-z]* .{0,40}(?:destra|cursore)', ru: '(?:перетащите|сдвиньте|передвиньте|потяните) .{0,40}(?:вправо|ползунок)'
});

/** Things to click one after the other. */
export const IN_ORDER = any({
  en: 'click (?:on )?(?:the )?.{0,40}in (?:this |the following )?order|in the order shown', zh: '依次[点點][击擊]|按[顺順]序[点點][击擊]|[顺順]序[点點][击擊]', ja: '次の順(?:に|番に|番で)|順番にクリック|順にクリック', ko: '순서대로', es: 'en (?:este|el siguiente) orden', pt: '(?:nesta|na seguinte) ordem',
  fr: "dans (?:cet ordre|l.ordre suivant)", de: 'in (?:dieser|der folgenden) reihenfolge|der reihe nach', it: 'in quest.ordine|nell.ordine seguente', ru: 'в (?:этом|следующем|указанном) порядке|по порядку'
});

/** Type what a picture shows. */
export const READ_PICTURE = any({
  en: '(?:characters?|letters?|digits?|numbers?|code|words?|sum|text (?:in|from|of|shown|you see)) .{0,30}(?:picture|image)|(?:characters?|letters?) (?:that )?you see|(?:characters?|letters?|digits?|text|code) shown (?:above|below|here)', zh: '(?:图片|图中|图形|图像|圖片|圖中|圖形).{0,8}(?:字符|字元|文字|字母|数字|數字|验证码|驗證碼|算式|内容|結果|结果)|(?:字符|文字|字母|数字|算式).{0,6}(?:图片|图中|图像)|看不清', ja: '画像.{0,8}(?:文字|数字|計算|コード)|(?:文字|数字).{0,6}画像', ko: '(?:이미지|그림|사진).{0,8}(?:문자|글자|숫자|코드)',
  es: '(?:caracteres|letras|n[uú]meros|texto de|suma|c[oó]digo) .{0,20}imagen', pt: '(?:caracteres|letras|n[uú]meros|texto da|soma|c[oó]digo) .{0,20}imagem', fr: '(?:caract[eè]res|lettres|chiffres|texte de|code) .{0,30}image', de: '(?:zeichen|buchstaben|ziffern|zahlen|text (?:im|aus|auf)|code) .{0,30}bild', it: '(?:caratteri|lettere|numeri|testo (?:nell|dell)|codice).{0,30}immagine', ru: '(?:символы|буквы|цифры|текст|код) .{0,30}(?:картинк|изображени)'
});

/** Find the pictures that show something. "Select all photos" is what an album offers. */
export const EVERY_PICTURE = any({
  en: '(?:select|click|choose|tap|mark|pick) (?:on )?(?:all|every|each) .{0,20}(?:pictures?|images?|squares?|tiles?|photos?) (?:with|of|that|where|containing|showing)', zh: '(?:选|選|点|點|找).{0,4}(?:所有|全部).{0,4}(?:包含|含有|带有|帶有|有).{0,16}(?:图|圖)', ja: '(?:写って|含まれ|含む).{0,16}(?:すべて|全て)(?:を)?選|の(?:画像|写真|タイル)を(?:すべて|全て)選', ko: '(?:포함된|있는) (?:이미지|사진|그림).{0,4}모두',
  es: 'tod[oa]s l[oa]s (?:im[aá]genes|fotos|cuadros|casillas) (?:con|de|que|donde)', pt: 'tod[oa]s [oa]s (?:imagens|fotos|quadrados) (?:com|de|que|onde)', fr: 'toutes les (?:images|photos|cases) (?:avec|contenant|o[uù]|qui|montrant)', de: 'alle (?:bilder|fotos|felder|kacheln)(?: aus)?,? (?:mit|die|auf denen|in denen)', it: 'tutte le (?:immagini|foto|caselle) (?:con|di|che|contenenti|in cui)', ru: 'все (?:картинки|изображения|фотографии|квадраты),? (?:с|со|где|на которых)'
});

/** What the box says that a person ticks to be let in. */
export const HUMAN_BOX = any({
  en: 'not a (?:ro)?bot|(?:i am|i.m) (?:a )?human|you are (?:a )?human', zh: '不是(?:机器人|機器人)|我是(?:真人|人类|人類)', ja: 'ロボットでは(?:ありません|ない)|人間です', ko: '로봇이 아닙니다|사람입니다', es: 'no soy (?:un )?robot|soy (?:un )?human[oa]', pt: 'n[aã]o sou (?:um )?rob[oô]|sou human[oa]',
  fr: 'pas un robot|suis (?:un )?humain', de: 'kein roboter|bin ein mensch', it: 'non sono un robot|sono uman[oa]', ru: 'не робот|я человек', nl: 'geen robot', pl: 'nie jestem robotem', tr: 'robot de[gğ]ilim', ar: 'لست (?:برنامج )?روبوت',
  others: 'bukan robot|kh[oô]ng ph[aả]i.{0,8}(?:robot|ng[uư][oờ]i m[aá]y)|ไม่ใช่(?:โปรแกรมอัตโนมัติ|หุ่นยนต์)|nejsem robot|inte en robot|ikke en robot|en ole robotti|nem vagyok robot|nu sunt (?:un )?robot|δεν είμαι ρομπότ|לא רובוט|ربات نیستم|रोबोट नहीं'
});

/** What a field for a code is called when its attributes do not say it. */
export const CODE_FIELD = any({
  en: '(?:verification|confirmation|security|authentication|login|sign-in|one-time|sms|(?:[4-8]|six|four)[- ]digit) code|passcode', zh: '验证码|校验码|动态码|動態碼|驗證碼', ja: '(?:認証|確認|セキュリティ)コード|ワンタイム', ko: '인증 ?번호|인증 ?코드|확인 ?코드', es: 'c[oó]digo de (?:verificaci|seguridad|confirmaci|acceso)', pt: 'c[oó]digo de (?:verifica|seguran|confirma|acesso)',
  fr: 'code (?:de (?:v[eé]rification|s[eé]curit|confirmation)|re[cç]u|[aà] usage unique)', de: '(?:best[aä]tigungs|sicherheits|verifizierungs|einmal|anmelde)-?code', it: 'codice di (?:verifica|sicurezza|conferma|accesso)', ru: 'код (?:подтверждения|из)|проверочный код', ar: 'رمز التحقق'
});

/** The languages the lists above speak. Of a page in one of them it means something when none of its words fits. */
export const SPOKEN = '^(?:en|zh|ja|ko|es|pt|fr|de|it|ru)';
