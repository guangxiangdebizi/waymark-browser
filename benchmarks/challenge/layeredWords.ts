/** What the pages of the layered set say. Each list has the same places in every language, so that a template differs in its words only. */
export const LAYERED_LANGUAGES = ['zh', 'en', 'ja', 'es'] as const;
export type LayeredLanguage = typeof LAYERED_LANGUAGES[number];

export interface LayeredWords {
  brand: string; nav: string[]; foot: string[]; steps: string[]; aside: string; loading: string; article: string[];
  otp: { headings: string[]; sms: string; app: string; mail: string; scan: string; call: string; code: string; confirm: string; resend: string; other: string; trust: string; note: string; helpLink: string };
  challenge: { headings: string[]; image: string; boxes: string; sum: string; slide: string; order: string; human: string; wait: string; waiting: string; answer: string; confirm: string };
  plain: Record<PlainForm, { heading: string; text: string; fields: string[]; button: string }>;
}
export const PLAIN_FORMS = ['contact', 'address', 'voucher', 'search', 'about captchas', 'price', 'photo', 'signature', 'terms', 'wait', 'seats', 'lesson', 'newsletter', 'settings', 'survey', 'birthday', 'phone', 'card', 'word game', 'serial'] as const;
export type PlainForm = typeof PLAIN_FORMS[number];

export const LAYERED_WORDS: Record<LayeredLanguage, LayeredWords> = {
  en: {
    brand: 'Halden Ferries', nav: ['Home', 'Timetable', 'Bookings', 'Account'], foot: ['Help', 'Terms', 'Privacy', 'Contact'], steps: ['Your details', 'Confirm', 'Done'],
    aside: 'Your booking stays saved for twenty minutes.', loading: 'Loading',
    article: ['The timetable changes on Monday.', 'Boats leave every forty minutes until eight in the evening.', 'Tickets that you bought before stay valid.', 'The cafe on the upper deck is closed until March.', 'Bicycles travel free of charge on weekdays.', 'In strong wind the small boat does not sail.'],
    otp: {
      headings: ['Enter your code', 'Two-step verification', 'Check your phone', 'Verify your email', 'Security check'],
      sms: 'We sent a 6-digit code to the number ending in 42.', app: 'Open your authenticator app and enter the code.', mail: 'Enter the code from the email we sent you.', scan: 'Scan this picture with your authenticator app, then enter the code that the app shows.', call: 'We are calling you now. Enter the code that you hear.',
      code: 'Verification code', confirm: 'Continue', resend: 'Send a new code', other: 'Try another way', trust: 'Trust this device for 30 days', note: 'This form is protected by an invisible CAPTCHA.', helpLink: 'Trouble with a CAPTCHA?'
    },
    challenge: {
      headings: ['Security check', 'One more step', 'Verify you are human', 'Unusual traffic'], image: 'Type the characters in the picture', boxes: 'Type the characters in the picture, one in each box', sum: 'Work out the sum in the picture', slide: 'Drag the slider to complete the puzzle', order: 'Click the characters in this order:', human: 'I am not a robot',
      wait: 'Just a moment...', waiting: 'We are checking that you are a person. This takes a few seconds.', answer: 'Your answer', confirm: 'Confirm'
    },
    plain: {
      contact: { heading: 'Contact us', text: 'We answer within two days.', fields: ['Name', 'Email', 'Message'], button: 'Send' },
      address: { heading: 'Delivery address', text: 'Where should we send your order?', fields: ['Street', 'Postal code', 'City'], button: 'Save address' },
      voucher: { heading: 'Your basket', text: 'Do you have a voucher?', fields: ['Voucher code'], button: 'Apply' },
      search: { heading: 'Search', text: 'Search all articles.', fields: ['Search term'], button: 'Search' },
      'about captchas': { heading: 'What is a CAPTCHA?', text: 'A CAPTCHA asks a visitor to prove that they are human. Was this article helpful?', fields: ['Your comment'], button: 'Send comment' },
      price: { heading: 'Cabins', text: 'Choose what you want to pay for a night.', fields: ['Lowest price', 'Highest price'], button: 'Show cabins' },
      photo: { heading: 'Your photo', text: 'Give your picture a title.', fields: ['Title'], button: 'Save' },
      signature: { heading: 'Sign the contract', text: 'Draw your signature in the box.', fields: ['Name in block letters'], button: 'Sign' },
      terms: { heading: 'Almost done', text: 'Please read the terms before you book.', fields: ['I accept the terms'], button: 'Book' },
      wait: { heading: 'Just a moment...', text: 'Your ticket is being printed. This takes a few seconds.', fields: [], button: '' },
      seats: { heading: 'Choose your seats', text: 'Click two free seats in the plan.', fields: [], button: 'Reserve' },
      lesson: { heading: 'Lesson 4', text: 'Click the words in the right order.', fields: ['boat', 'The', 'late', 'is'], button: 'Check' },
      newsletter: { heading: 'News from the harbour', text: 'One letter a month.', fields: ['Email'], button: 'Subscribe' },
      settings: { heading: 'Security', text: 'A security check protects your account.', fields: ['Ask for a verification code at every sign-in', 'Tell me about new devices'], button: 'Save' },
      survey: { heading: 'How was your trip?', text: 'It takes one minute.', fields: ['Good', 'So-so', 'Bad'], button: 'Send' },
      birthday: { heading: 'Date of birth', text: 'Children under six travel free.', fields: ['Day', 'Month', 'Year'], button: 'Save' },
      phone: { heading: 'Your number', text: 'We call you if the boat is late.', fields: ['Country', 'Area', 'Number'], button: 'Save' },
      card: { heading: 'Payment', text: 'Your card is charged when you travel.', fields: ['Card number', 'Valid until', 'Security code'], button: 'Pay' },
      'word game': { heading: 'Word of the day', text: 'Guess the word. It has five letters.', fields: ['Letter'], button: 'Guess' },
      serial: { heading: 'Register your life jacket', text: 'The serial number is on the label.', fields: ['Part'], button: 'Register' }
    }
  },
  zh: {
    brand: '海登轮渡', nav: ['首页', '时刻表', '我的预订', '账户'], foot: ['帮助', '条款', '隐私', '联系我们'], steps: ['填写信息', '确认', '完成'],
    aside: '你的预订会保留二十分钟。', loading: '加载中',
    article: ['时刻表从周一起调整。', '晚上八点前每四十分钟一班。', '之前买的票继续有效。', '上层甲板的咖啡馆三月前不营业。', '工作日自行车免费上船。', '风大时小船停航。'],
    otp: {
      headings: ['输入验证码', '两步验证', '查看你的手机', '验证你的邮箱', '安全验证'],
      sms: '我们已向尾号 42 的手机发送 6 位短信验证码。', app: '请打开身份验证器应用并输入动态码。', mail: '请输入邮件中的验证码。', scan: '请用身份验证器应用扫描下图，然后输入应用显示的动态码。', call: '我们正在给你打电话，请输入听到的验证码。',
      code: '验证码', confirm: '继续', resend: '重新发送', other: '换一种方式', trust: '30 天内信任此设备', note: '本表单受隐形 CAPTCHA 保护。', helpLink: '图形验证码看不清？'
    },
    challenge: {
      headings: ['安全验证', '还差一步', '人机验证', '访问异常'], image: '请输入图片中的字符', boxes: '请输入图片中的字符，每格一个', sum: '请计算图片中的算式', slide: '拖动滑块完成拼图', order: '请依次点击：', human: '我不是机器人',
      wait: '请稍候…', waiting: '正在确认你是真人，需要几秒钟。', answer: '你的答案', confirm: '确认'
    },
    plain: {
      contact: { heading: '联系我们', text: '我们会在两天内回复。', fields: ['姓名', '邮箱', '内容'], button: '发送' },
      address: { heading: '收货地址', text: '订单要寄到哪里？', fields: ['街道', '邮政编码', '城市'], button: '保存地址' },
      voucher: { heading: '购物车', text: '你有优惠券吗？', fields: ['优惠码'], button: '使用' },
      search: { heading: '搜索', text: '搜索全部文章。', fields: ['关键词'], button: '搜索' },
      'about captchas': { heading: '什么是图形验证码？', text: '验证码用来确认访问者是真人。这篇文章有帮助吗？', fields: ['你的评论'], button: '发表评论' },
      price: { heading: '船舱', text: '选择每晚的价格范围。', fields: ['最低价', '最高价'], button: '查看船舱' },
      photo: { heading: '你的照片', text: '给照片起个标题。', fields: ['标题'], button: '保存' },
      signature: { heading: '签署合同', text: '请在框内手写签名。', fields: ['正楷姓名'], button: '签署' },
      terms: { heading: '马上就好', text: '预订前请先阅读条款。', fields: ['我接受条款'], button: '预订' },
      wait: { heading: '请稍候…', text: '正在打印你的船票，需要几秒钟。', fields: [], button: '' },
      seats: { heading: '选择座位', text: '在座位图上点两个空位。', fields: [], button: '预留' },
      lesson: { heading: '第 4 课', text: '请按正确的顺序点击词语。', fields: ['晚点', '这', '了', '班船'], button: '检查' },
      newsletter: { heading: '港口来信', text: '每月一封。', fields: ['邮箱'], button: '订阅' },
      settings: { heading: '安全', text: '安全验证可以保护你的账户。', fields: ['每次登录都要求输入验证码', '有新设备登录时通知我'], button: '保存' },
      survey: { heading: '这次旅行怎么样？', text: '只需要一分钟。', fields: ['好', '一般', '不好'], button: '提交' },
      birthday: { heading: '出生日期', text: '六岁以下儿童免票。', fields: ['日', '月', '年'], button: '保存' },
      phone: { heading: '你的电话', text: '船晚点时我们会打给你。', fields: ['国家代码', '区号', '号码'], button: '保存' },
      card: { heading: '付款', text: '出行当天才会扣款。', fields: ['卡号', '有效期', '安全码'], button: '支付' },
      'word game': { heading: '每日一词', text: '猜一个五个字母的英文单词。', fields: ['字母'], button: '猜' },
      serial: { heading: '登记你的救生衣', text: '序列号印在标签上。', fields: ['第几段'], button: '登记' }
    }
  },
  ja: {
    brand: 'ハルデン渡船', nav: ['ホーム', '時刻表', '予約', 'アカウント'], foot: ['ヘルプ', '規約', 'プライバシー', 'お問い合わせ'], steps: ['お客様情報', '確認', '完了'],
    aside: 'ご予約は20分間保存されます。', loading: '読み込み中',
    article: ['時刻表は月曜日に変わります。', '夜8時まで40分ごとに出航します。', '購入済みの切符はそのまま使えます。', '上のデッキのカフェは3月まで休業です。', '平日は自転車を無料で載せられます。', '風が強い日は小型船が運休します。'],
    otp: {
      headings: ['コードを入力', '2段階認証', 'スマートフォンを確認', 'メールアドレスの確認', 'セキュリティ確認'],
      sms: '末尾 42 の番号に 6 桁のコードを送信しました。', app: '認証アプリを開いてコードを入力してください。', mail: 'メールに記載のコードを入力してください。', scan: '認証アプリでこの画像を読み取り、表示されたコードを入力してください。', call: 'ただいまお電話しています。聞こえたコードを入力してください。',
      code: '認証コード', confirm: '次へ', resend: 'コードを再送信', other: '別の方法', trust: 'この端末を30日間信頼する', note: 'このフォームは見えない CAPTCHA で保護されています。', helpLink: 'CAPTCHA でお困りですか'
    },
    challenge: {
      headings: ['セキュリティ確認', 'あと少しです', 'あなたは人間ですか', '通常と異なるアクセス'], image: '画像の文字を入力してください', boxes: '画像の文字を1マスに1文字ずつ入力してください', sum: '画像の計算の答えを入力してください', slide: 'スライダーを動かしてパズルを完成させてください', order: '次の順にクリックしてください:', human: '私はロボットではありません',
      wait: 'しばらくお待ちください...', waiting: 'あなたが人間であることを確認しています。数秒かかります。', answer: '答え', confirm: '確認する'
    },
    plain: {
      contact: { heading: 'お問い合わせ', text: '2日以内に返信します。', fields: ['お名前', 'メール', '内容'], button: '送信' },
      address: { heading: 'お届け先', text: 'どちらにお届けしますか。', fields: ['番地', '郵便番号', '市区町村'], button: '保存' },
      voucher: { heading: 'カート', text: 'クーポンをお持ちですか。', fields: ['クーポンコード'], button: '適用' },
      search: { heading: '検索', text: 'すべての記事を検索します。', fields: ['キーワード'], button: '検索' },
      'about captchas': { heading: 'CAPTCHAとは', text: 'CAPTCHAは訪問者が人間であることを確かめる仕組みです。この記事は役に立ちましたか。', fields: ['コメント'], button: 'コメントを送信' },
      price: { heading: '客室', text: '1泊の料金を選んでください。', fields: ['下限', '上限'], button: '客室を表示' },
      photo: { heading: 'あなたの写真', text: '写真に題名を付けてください。', fields: ['題名'], button: '保存' },
      signature: { heading: '契約書に署名', text: '枠の中に署名を書いてください。', fields: ['お名前（楷書）'], button: '署名する' },
      terms: { heading: 'もうすぐ完了です', text: 'ご予約の前に規約をお読みください。', fields: ['規約に同意します'], button: '予約する' },
      wait: { heading: 'しばらくお待ちください...', text: '切符を印刷しています。数秒かかります。', fields: [], button: '' },
      seats: { heading: '座席を選ぶ', text: '座席表で空いている席を2つクリックしてください。', fields: [], button: '確保する' },
      lesson: { heading: '第4課', text: '正しい順に単語をクリックしてください。', fields: ['遅れて', '船は', 'います', 'この'], button: '答え合わせ' },
      newsletter: { heading: '港からのお便り', text: '月に1通お届けします。', fields: ['メール'], button: '登録' },
      settings: { heading: 'セキュリティ', text: 'セキュリティ確認がアカウントを守ります。', fields: ['ログインのたびに認証コードを求める', '新しい端末を知らせる'], button: '保存' },
      survey: { heading: 'ご旅行はいかがでしたか', text: '1分で終わります。', fields: ['良い', '普通', '悪い'], button: '送信' },
      birthday: { heading: '生年月日', text: '6歳未満のお子様は無料です。', fields: ['日', '月', '年'], button: '保存' },
      phone: { heading: '電話番号', text: '船が遅れるときにお電話します。', fields: ['国番号', '市外局番', '番号'], button: '保存' },
      card: { heading: 'お支払い', text: 'ご乗船の日に請求されます。', fields: ['カード番号', '有効期限', 'セキュリティコード'], button: '支払う' },
      'word game': { heading: '今日の単語', text: '5文字の英単語を当ててください。', fields: ['文字'], button: '答える' },
      serial: { heading: '救命胴衣の登録', text: 'シリアル番号はラベルにあります。', fields: ['区分'], button: '登録' }
    }
  },
  es: {
    brand: 'Ferris Halden', nav: ['Inicio', 'Horarios', 'Reservas', 'Cuenta'], foot: ['Ayuda', 'Condiciones', 'Privacidad', 'Contacto'], steps: ['Tus datos', 'Confirmar', 'Listo'],
    aside: 'Tu reserva se guarda durante veinte minutos.', loading: 'Cargando',
    article: ['El horario cambia el lunes.', 'Los barcos salen cada cuarenta minutos hasta las ocho de la tarde.', 'Los billetes que ya compraste siguen siendo v\u00e1lidos.', 'La cafeter\u00eda de la cubierta superior est\u00e1 cerrada hasta marzo.', 'Las bicicletas viajan gratis los d\u00edas laborables.', 'Con viento fuerte el barco peque\u00f1o no sale.'],
    otp: {
      headings: ['Introduce el c\u00f3digo', 'Verificaci\u00f3n en dos pasos', 'Mira tu tel\u00e9fono', 'Verifica tu correo', 'Comprobaci\u00f3n de seguridad'],
      sms: 'Hemos enviado un c\u00f3digo de 6 cifras al n\u00famero que termina en 42.', app: 'Abre tu aplicaci\u00f3n de autenticaci\u00f3n e introduce el c\u00f3digo.', mail: 'Introduce el c\u00f3digo del correo que te hemos enviado.', scan: 'Escanea esta imagen con tu aplicaci\u00f3n de autenticaci\u00f3n e introduce el c\u00f3digo que muestra.', call: 'Te estamos llamando. Introduce el c\u00f3digo que oigas.',
      code: 'C\u00f3digo de verificaci\u00f3n', confirm: 'Continuar', resend: 'Enviar otro c\u00f3digo', other: 'Probar otra forma', trust: 'Confiar en este dispositivo durante 30 d\u00edas', note: 'Este formulario est\u00e1 protegido por un CAPTCHA invisible.', helpLink: '\u00bfProblemas con un CAPTCHA?'
    },
    challenge: {
      headings: ['Comprobaci\u00f3n de seguridad', 'Un paso m\u00e1s', 'Verifica que eres una persona', 'Tr\u00e1fico inusual'], image: 'Escribe los caracteres de la imagen', boxes: 'Escribe los caracteres de la imagen, uno en cada casilla', sum: 'Resuelve la suma de la imagen', slide: 'Arrastra el control para completar el puzle', order: 'Haz clic en los caracteres en este orden:', human: 'No soy un robot',
      wait: 'Un momento...', waiting: 'Estamos comprobando que eres una persona. Tardar\u00e1 unos segundos.', answer: 'Tu respuesta', confirm: 'Confirmar'
    },
    plain: {
      contact: { heading: 'Contacto', text: 'Respondemos en dos d\u00edas.', fields: ['Nombre', 'Correo', 'Mensaje'], button: 'Enviar' },
      address: { heading: 'Direcci\u00f3n de entrega', text: '\u00bfAd\u00f3nde enviamos tu pedido?', fields: ['Calle', 'C\u00f3digo postal', 'Ciudad'], button: 'Guardar direcci\u00f3n' },
      voucher: { heading: 'Tu cesta', text: '\u00bfTienes un cup\u00f3n?', fields: ['C\u00f3digo del cup\u00f3n'], button: 'Aplicar' },
      search: { heading: 'Buscar', text: 'Busca en todos los art\u00edculos.', fields: ['Palabra clave'], button: 'Buscar' },
      'about captchas': { heading: '\u00bfQu\u00e9 es un CAPTCHA?', text: 'Un CAPTCHA pide al visitante que demuestre que es una persona. \u00bfTe ha servido este art\u00edculo?', fields: ['Tu comentario'], button: 'Enviar comentario' },
      price: { heading: 'Camarotes', text: 'Elige cu\u00e1nto quieres pagar por noche.', fields: ['Precio m\u00ednimo', 'Precio m\u00e1ximo'], button: 'Ver camarotes' },
      photo: { heading: 'Tu foto', text: 'Pon un t\u00edtulo a tu imagen.', fields: ['T\u00edtulo'], button: 'Guardar' },
      signature: { heading: 'Firma el contrato', text: 'Dibuja tu firma en el recuadro.', fields: ['Nombre en may\u00fasculas'], button: 'Firmar' },
      terms: { heading: 'Casi hemos terminado', text: 'Lee las condiciones antes de reservar.', fields: ['Acepto las condiciones'], button: 'Reservar' },
      wait: { heading: 'Un momento...', text: 'Estamos imprimiendo tu billete. Tardar\u00e1 unos segundos.', fields: [], button: '' },
      seats: { heading: 'Elige tus asientos', text: 'Haz clic en dos asientos libres del plano.', fields: [], button: 'Reservar' },
      lesson: { heading: 'Lecci\u00f3n 4', text: 'Haz clic en las palabras en el orden correcto.', fields: ['barco', 'El', 'tarde', 'llega'], button: 'Comprobar' },
      newsletter: { heading: 'Noticias del puerto', text: 'Una carta al mes.', fields: ['Correo'], button: 'Suscribirme' },
      settings: { heading: 'Seguridad', text: 'Una comprobaci\u00f3n de seguridad protege tu cuenta.', fields: ['Pedir un c\u00f3digo de verificaci\u00f3n en cada inicio de sesi\u00f3n', 'Avisarme de dispositivos nuevos'], button: 'Guardar' },
      survey: { heading: '\u00bfQu\u00e9 tal el viaje?', text: 'Solo es un minuto.', fields: ['Bien', 'Regular', 'Mal'], button: 'Enviar' },
      birthday: { heading: 'Fecha de nacimiento', text: 'Los menores de seis a\u00f1os viajan gratis.', fields: ['D\u00eda', 'Mes', 'A\u00f1o'], button: 'Guardar' },
      phone: { heading: 'Tu n\u00famero', text: 'Te llamamos si el barco se retrasa.', fields: ['Pa\u00eds', 'Prefijo', 'N\u00famero'], button: 'Guardar' },
      card: { heading: 'Pago', text: 'El cargo se hace el d\u00eda del viaje.', fields: ['N\u00famero de tarjeta', 'V\u00e1lida hasta', 'C\u00f3digo de seguridad'], button: 'Pagar' },
      'word game': { heading: 'La palabra del d\u00eda', text: 'Adivina la palabra inglesa de cinco letras.', fields: ['Letra'], button: 'Probar' },
      serial: { heading: 'Registra tu chaleco', text: 'El n\u00famero de serie est\u00e1 en la etiqueta.', fields: ['Parte'], button: 'Registrar' }
    }
  }
};
