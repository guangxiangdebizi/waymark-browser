/** What the generated pages say. Each list has the same places in every language, so that the language is the only difference. */
export const LANGUAGES = ['en', 'zh', 'de', 'ja'] as const;
export type Language = typeof LANGUAGES[number];

export interface Words {
  /** Headings that real sites put over a one-time code, a plain one first. */
  otpHeadings: string[]; otpText: string[]; code: string; confirm: string; resend: string; other: string;
  challengeHeadings: string[]; imageText: string; slide: string; order: string; human: string; wait: string;
  signIn: string; user: string; password: string;
  plain: Array<{ heading: string; text: string; fields: string[]; button: string }>;
  footer: string;
}

export const WORDS: Record<Language, Words> = {
  en: {
    otpHeadings: ['Enter your code', 'Two-step verification', 'Check your phone', 'Security check', 'Verify your email'],
    otpText: ['We sent a 6-digit code to the number ending in 42.', 'Open your authenticator app and enter the code.', 'Enter the code from the email we sent you.'],
    code: 'Verification code', confirm: 'Continue', resend: 'Send a new code', other: 'Try another way',
    challengeHeadings: ['Security check', 'One more step', 'Verify you are human', 'Unusual traffic'], imageText: 'Type the characters in the picture', slide: 'Drag the slider to complete the puzzle', order: 'Click the characters in this order:', human: 'I am not a robot', wait: 'Just a moment...',
    signIn: 'Sign in', user: 'Email', password: 'Password',
    plain: [{ heading: 'Contact us', text: 'We answer within two days.', fields: ['Name', 'Email', 'Message'], button: 'Send' }, { heading: 'Delivery address', text: 'Where should we send your order?', fields: ['Street', 'Postal code', 'City'], button: 'Save address' }, { heading: 'Your basket', text: 'Do you have a voucher?', fields: ['Voucher code'], button: 'Apply' }, { heading: 'Search', text: 'Search all articles.', fields: ['Search term'], button: 'Search' }, { heading: 'What is a CAPTCHA?', text: 'A CAPTCHA asks a visitor to prove that they are human. Was this article helpful?', fields: ['Your comment'], button: 'Send comment' }],
    footer: 'Help Terms Privacy'
  },
  zh: {
    otpHeadings: ['输入验证码', '两步验证', '查看你的手机', '安全验证', '验证你的邮箱'],
    otpText: ['我们已向尾号 42 的手机发送 6 位短信验证码。', '请打开身份验证器应用并输入动态码。', '请输入邮件中的验证码。'],
    code: '短信验证码', confirm: '继续', resend: '重新发送', other: '换一种方式',
    challengeHeadings: ['安全验证', '还差一步', '人机验证', '访问异常'], imageText: '请输入图片中的字符', slide: '拖动滑块完成拼图', order: '请依次点击：', human: '我不是机器人', wait: '请稍候…',
    signIn: '登录', user: '邮箱', password: '密码',
    plain: [{ heading: '联系我们', text: '我们会在两天内回复。', fields: ['姓名', '邮箱', '内容'], button: '发送' }, { heading: '收货地址', text: '订单要寄到哪里？', fields: ['街道', '邮政编码', '城市'], button: '保存地址' }, { heading: '购物车', text: '你有优惠券吗？', fields: ['优惠码'], button: '使用' }, { heading: '搜索', text: '搜索全部文章。', fields: ['关键词'], button: '搜索' }, { heading: '什么是图形验证码？', text: '验证码用来确认访问者是真人。这篇文章有帮助吗？', fields: ['你的评论'], button: '发表评论' }],
    footer: '帮助 条款 隐私'
  },
  de: {
    otpHeadings: ['Code eingeben', 'Bestätigung in zwei Schritten', 'Sieh auf dein Handy', 'Sicherheitsprüfung', 'E-Mail-Adresse bestätigen'],
    otpText: ['Wir haben einen 6-stelligen Code an die Nummer mit der Endung 42 gesendet.', 'Öffne deine Authenticator-App und gib den Code ein.', 'Gib den Code aus unserer E-Mail ein.'],
    code: 'Bestätigungscode', confirm: 'Weiter', resend: 'Neuen Code senden', other: 'Anderer Weg',
    challengeHeadings: ['Sicherheitsprüfung', 'Noch ein Schritt', 'Bist du ein Mensch?', 'Ungewöhnliche Zugriffe'], imageText: 'Gib die Zeichen aus dem Bild ein', slide: 'Zieh den Regler, bis das Puzzle passt', order: 'Klicke die Zeichen in dieser Reihenfolge an:', human: 'Ich bin kein Roboter', wait: 'Just a moment...',
    signIn: 'Anmelden', user: 'E-Mail', password: 'Passwort',
    plain: [{ heading: 'Kontakt', text: 'Wir antworten innerhalb von zwei Tagen.', fields: ['Name', 'E-Mail', 'Nachricht'], button: 'Senden' }, { heading: 'Lieferadresse', text: 'Wohin sollen wir liefern?', fields: ['Straße', 'Postleitzahl', 'Ort'], button: 'Adresse speichern' }, { heading: 'Warenkorb', text: 'Hast du einen Gutschein?', fields: ['Gutscheincode'], button: 'Einlösen' }, { heading: 'Suche', text: 'Alle Artikel durchsuchen.', fields: ['Suchbegriff'], button: 'Suchen' }, { heading: 'Was ist ein CAPTCHA?', text: 'Ein CAPTCHA soll zeigen, dass ein Besucher ein Mensch ist. War der Artikel hilfreich?', fields: ['Dein Kommentar'], button: 'Kommentar senden' }],
    footer: 'Hilfe AGB Datenschutz'
  },
  ja: {
    otpHeadings: ['コードを入力', '2段階認証', 'スマートフォンを確認', 'セキュリティ確認', 'メールアドレスの確認'],
    otpText: ['末尾 42 の番号に 6 桁のコードを送信しました。', '認証アプリを開いてコードを入力してください。', 'メールに記載のコードを入力してください。'],
    code: '認証コード', confirm: '次へ', resend: 'コードを再送信', other: '別の方法',
    challengeHeadings: ['セキュリティ確認', 'あと少しです', 'あなたは人間ですか', '通常と異なるアクセス'], imageText: '画像の文字を入力してください', slide: 'スライダーを動かしてパズルを完成させてください', order: '次の順にクリックしてください:', human: '私はロボットではありません', wait: 'Just a moment...',
    signIn: 'ログイン', user: 'メール', password: 'パスワード',
    plain: [{ heading: 'お問い合わせ', text: '2日以内に返信します。', fields: ['お名前', 'メール', '内容'], button: '送信' }, { heading: 'お届け先', text: 'どちらにお届けしますか。', fields: ['番地', '郵便番号', '市区町村'], button: '保存' }, { heading: 'カート', text: 'クーポンをお持ちですか。', fields: ['クーポンコード'], button: '適用' }, { heading: '検索', text: 'すべての記事を検索します。', fields: ['キーワード'], button: '検索' }, { heading: 'CAPTCHAとは', text: 'CAPTCHAは訪問者が人間であることを確かめる仕組みです。この記事は役に立ちましたか。', fields: ['コメント'], button: 'コメントを送信' }],
    footer: 'ヘルプ 規約 プライバシー'
  }
};
