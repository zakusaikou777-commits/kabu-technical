/* ============================================================
   自分専用の中継サーバー (Cloudflare Workers)
   株価テクニカル分析ツール用

   ブラウザから Yahoo Finance などへ直接アクセスすることはできません
   (CORS)。無料の公開中継サーバーでも動きますが、混雑して時間切れに
   なりますし、「どの銘柄を見たか」がその運営者に渡ります。
   これを自分のアカウントに置くと、その両方が解決します。

   もうひとつ、「アプリを閉じていても届くアラート」の見張り役にもなります。
   こちらは使いたい人だけの追加の設定で、手順はこの枠のすぐ下に分けて
   書いてあります。何も設定しなければ、中継だけがこれまでとまったく同じに
   動きます。

   ------------------------------------------------------------
   置きかた(5分・無料枠で十分です)
   ------------------------------------------------------------
   1. https://dash.cloudflare.com/ にログイン
   2. 左メニュー「Workers & Pages」→「Create」→「Start with Hello World!」
      →「Deploy」(名前は何でも構いません。例: ta-relay)
   3. デプロイ後「Edit code」を開き、中身を全部消してこのファイルを貼り付け
   4. 「Deploy」
   5. 表示された URL(例 https://ta-relay.あなた.workers.dev)をコピーし、
      ツールの「通信」欄に貼り付けて「保存」

   ------------------------------------------------------------
   このコードがしていること
   ------------------------------------------------------------
   ・取りにいける先を下の ALLOW だけに限定しています。誰かにURLを
     知られても、他人がこれを使って任意のサイトへ中継することはできません
     (＝「オープンプロキシ」になりません)
   ・ALLOW_ORIGIN を自分の公開URLに書き換えると、そのページからしか
     使えなくなります。空のままでも上の制限は効きますが、書いたほうが安全です
   ・Cookie と認証ヘッダは転送しません
   ・(アラートの通知を使うときだけ)通知のあて先とアラートの条件を、
     自分の KV に置きます。15分ごとに、条件に出てくる銘柄の日足を
     Yahoo Finance から取り、ツールと同じ計算で確かめて、当たったもの
     だけを通知します。通知の中身は、その端末でしか読めない形に
     暗号化して送ります
   ・通知を送る先は、ブラウザ各社の通知サービス(Google・Mozilla・
     Apple・Microsoft)だけに限定しています。こちらも「好きな相手に
     送らせる」ことには使えません
   ・通知サービスには、差出人の連絡先として、ツールを開いているページの
     URLを添えます(通知の仕組みの決まりで、何か1つ名乗る必要があります)。
     銘柄や条件は暗号化されているので、通知サービスには読めません
   ============================================================ */

// ------------------------------------------------------------
// アラートの通知を使うとき(使いたい人だけ・無料枠で足ります)
// ------------------------------------------------------------
// 通知を使わないなら、ここは読み飛ばしてください。下の A〜C をして
// いなくても、中継はこれまでとまったく同じに動きます(通知の窓口が
// 「まだ使えません」と答えるだけで、ほかには何もしません)。
//
// すでに古い worker.js を置いてある場合は、先に「Edit code」で中身を
// このファイルに貼り替えて「Deploy」してください。そのうえで:
//
// A. 記録の置き場所(KV)を作る
//    Cloudflare の画面の「Storage & Databases」→「KV」で、新しい入れ物
//    (namespace)を1つ作ります。名前は何でも構いません(例: ta-alerts)
// B. その入れ物を、この Worker につなぐ
//    この Worker の「Settings」→「Bindings」で「KV namespace」を追加し、
//    変数名(Variable name)を ALERTS にして、A で作った入れ物を選びます。
//    名前は半角の大文字で ALERTS です。ここが違うと通知は動きません
// C. 15分おきに見回らせる
//    同じ「Settings」の「Trigger Events」(画面によっては「Triggers」)で
//    「Cron Triggers」を追加し、式(Cron expression)に次の1行を入れます。
//    15分ごと、という意味です。動きだすまで、最大で15分ほどかかります
//
//        */15 * * * *
//
// D. ツールのアラート欄で、通知をオンにします
//
// ※ Cloudflare の画面の言葉や並びは、ときどき変わります。上の名前どおりで
//    なくても、「KV」「Bindings(バインディング)」「Cron Triggers」に近い
//    ものを探してください。
// ※ この Worker の URL をブラウザで開くと、通知が使える状態かどうかが
//    1行出ます(A と B ができていれば「使えます」)。
// ※ 見回りは15分おきです。条件に当たってから通知が届くまで、最大で
//    15分ほど遅れます。銘柄が20を超えるときは、20銘柄ずつ順番に
//    見回るので、そのぶん遅れます。
// ※ 通知を受けられる端末は5台までです。6台目を登録すると、いちばん
//    古い登録が外れます。

/* ここを自分の公開URLにすると、そのページ専用になります。
   例: const ALLOW_ORIGIN = 'https://xxxx.github.io';
   空文字のままなら、どこからでも使えます(取得先の制限は残ります)。 */
const ALLOW_ORIGIN = '';

/* 公開URLをそのまま貼っても効くように、生成元(https://ホスト名)だけにそろえます。
   ブラウザが送る Origin にはパスも末尾の / も付かないので、
   'https://xxxx.github.io/repo/' のまま比べると、自分のページからでも
   すべて 403 になっていました。 */
const OWN_ORIGIN = (() => {
  if (!ALLOW_ORIGIN) return '';
  try { return new URL(ALLOW_ORIGIN).origin; }
  catch (e) { return String(ALLOW_ORIGIN).trim().replace(/\/+$/, ''); }
})();

/* 中継してよい相手。ツールが使う先だけです。
   ここに載っていないホストは 403 で断ります。 */
const ALLOW = [
  'query1.finance.yahoo.com',
  'query2.finance.yahoo.com',
  'stooq.com',
  'news.google.com',
  'www.jpx.co.jp',
  'jpx.co.jp',
  'www.taisyaku.jp',
  'www.mof.go.jp',
  'indexes.nikkei.co.jp',
  'mof.go.jp',
  'publicreporting.cftc.gov',
  /* 米国株の空売り比率(FINRA Reg SHO 日次ファイル) */
  'cdn.finra.org',
  /* 米国株の決算数値(SEC EDGAR の XBRL API・無料・APIキー不要) */
  'data.sec.gov',
  'www.sec.gov'
];

/* SEC は「誰が取りにきているか名乗ること」を求めており、名乗らない相手には
   403 を返します。連絡先はご自身のメールアドレスに書き換えてください
   (書き換えなくても動きますが、名乗るのが本来の作法です)。 */
const SEC_UA = 'ta-tool/1.0 (personal stock chart tool; contact: your-address@example.com)';

const MAX_BYTES = 25 * 1024 * 1024;

function allowed(host) {
  host = String(host || '').toLowerCase();
  return ALLOW.some(h => host === h || host.endsWith('.' + h));
}

function cors(origin) {
  return {
    'Access-Control-Allow-Origin': OWN_ORIGIN || origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin'
  };
}

function deny(msg, status, origin) {
  return new Response(msg, {status: status, headers: cors(origin)});
}

/* ============================================================
   ここから「アプリを閉じていても届くアラート」のための部分です。
   KV(変数名 ALERTS)をつないでいなければ、ここは何もせず、
   中継だけがこれまでどおりに動きます。
   ============================================================ */

/* 無料枠に収めるための上限です。1回の実行でできる通信は50回まで、
   計算に使える時間もごく短いので、どれも小さめにしてあります。 */
const MAX_BODY = 64 * 1024;       /* 受け取る本文の大きさ */
const MAX_SUBS = 5;               /* 通知を受ける端末の数 */
const MAX_ALERTS = 60;            /* 1台あたりのアラートの数(ツール側の上限と同じ) */
const MAX_SYMS = 20;              /* 1回の見回りで株価を取りにいく銘柄の数 */
const MAX_PUSH = 20;              /* 1回の見回りで送る通知の数 */
const SUBREQ_BUDGET = 48;         /* 通信と KV の読み書きを合わせた回数(50回の手前で止めます) */
const SLOT_MS = 15 * 60 * 1000;   /* 見回りの間隔(Cron の15分おきと同じ) */
const RUN_MS = 18000;             /* 見回り1回のうち、新しい通信を始めてよい時間(ミリ秒) */
const FETCH_MS = 11000;           /* そのうち、株価を取りにいってよい時間。残りは、通知を送るために取っておきます */
const PUSH_TTL = 43200;           /* 届けられなかった通知を預かってもらう時間(12時間) */
const VAPID_SUB = 'mailto:alerts@example.com';

/* アラートの種類と、通知に出す呼び名(ツールの表示から、かっこの中を除いたもの) */
const KINDS = {
  gc:    'ゴールデンクロス',
  dc:    'デッドクロス',
  rsiHi: 'RSIが上に抜けたら',
  rsiLo: 'RSIが下に抜けたら',
  above: '価格が上に抜けたら',
  below: '価格が下に抜けたら',
  dvUp:  'ダーバスの箱を上に抜けたら',
  dvDn:  'ダーバスの箱を下に割れたら'
};

/* Yahoo の銘柄コードとして受け付ける形。URL に入れるので、きびしめです。 */
const SYM_RE = /^[A-Za-z0-9.^=\-]{1,20}$/;

/* 通知を送ってよい相手。ブラウザ各社の通知サービスだけです。
   ここを絞らないと、「あて先」に好きなURLを登録するだけで、この Worker から
   任意のサイトへ POST させることができてしまいます。 */
const PUSH_HOST = 'fcm.googleapis.com';
const PUSH_SUFFIX = ['.push.services.mozilla.com', '.push.apple.com', '.notify.windows.com'];

const YAHOO_CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const YAHOO_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; ta-relay/1.0)',
  'Accept': 'application/json,*/*',
  'Accept-Language': 'ja,en;q=0.8'
};

const isNum = v => typeof v === 'number' && isFinite(v);
const owns = (o, k) => typeof k === 'string' && Object.prototype.hasOwnProperty.call(o, k);

function json(obj, status, origin) {
  return new Response(JSON.stringify(obj), {
    status: status,
    headers: Object.assign(
      {'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
      cors(origin))
  });
}

/* KV がつながっているか。同じ名前の「文字の変数」を作ってしまった場合も
   「つながっていない」として扱います(そのまま使うと途中で落ちるため)。 */
function kvOf(env) {
  const kv = env && env.ALERTS;
  return kv && typeof kv.get === 'function' && typeof kv.put === 'function' &&
         typeof kv.list === 'function' && typeof kv.delete === 'function' ? kv : null;
}

/* ---- 文字とバイト列の変換 ---- */
function utf8(s) { return new TextEncoder().encode(String(s)); }

function cat() {
  let n = 0;
  for (let i = 0; i < arguments.length; i++) n += arguments[i].length;
  const out = new Uint8Array(n);
  let at = 0;
  for (let i = 0; i < arguments.length; i++) { out.set(arguments[i], at); at += arguments[i].length; }
  return out;
}

function b64u(buf) {
  const a = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function unb64u(str) {
  if (typeof str !== 'string' || !str || str.length > 4096) throw new Error('bad base64');
  const s = str.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const bin = atob(s + '='.repeat((4 - s.length % 4) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/* 通知に出す文字から、改行などの制御文字を除きます */
function cleanText(v, max) {
  const s = (typeof v === 'string' ? v : '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return Array.from(s).slice(0, max).join('');
}

function timeoutSignal(ms) {
  try { return AbortSignal.timeout(ms); } catch (e) { return undefined; }
}

/* ---- 登録の中身を確かめる ---- */

/* 通知のあて先として受け付けるURLか。https で、PUSH_HOST / PUSH_SUFFIX の
   どれかに当たるものだけ。合えば URL を、合わなければ null を返します。 */
function pushEndpoint(v) {
  if (typeof v !== 'string' || !v || v.length > 2048) return null;
  let u;
  try { u = new URL(v); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  const ok = h === PUSH_HOST || PUSH_SUFFIX.some(s => h.length > s.length && h.endsWith(s));
  return ok ? u : null;
}

/* ブラウザが作った「通知のあて先」(endpoint と、暗号化に使う2つの鍵) */
function cleanSub(s) {
  if (!s || typeof s !== 'object' || !pushEndpoint(s.endpoint)) return {err: 'bad-endpoint'};
  let p, a;
  try { p = unb64u(s.keys && s.keys.p256dh); a = unb64u(s.keys && s.keys.auth); }
  catch (e) { return {err: 'bad-keys'}; }
  if (p.length !== 65 || p[0] !== 4 || a.length !== 16) return {err: 'bad-keys'};
  return {sub: {endpoint: s.endpoint, keys: {p256dh: b64u(p), auth: b64u(a)}}};
}

function cleanAlerts(list) {
  const out = [], seen = new Set();
  if (!Array.isArray(list)) return out;
  for (const a of list) {
    if (out.length >= MAX_ALERTS) break;
    if (!a || typeof a !== 'object') continue;
    if (!isNum(a.id) || seen.has(a.id)) continue;
    if (!owns(KINDS, a.kind)) continue;
    if (typeof a.y !== 'string' || !SYM_RE.test(a.y)) continue;
    if (a.on === false) continue;              /* 止めてあるアラートは見張りません */
    seen.add(a.id);
    out.push({
      id: a.id,
      code: cleanText(a.code, 24) || a.y,
      y: a.y,
      name: cleanText(a.name, 40),
      kind: a.kind,
      v: isNum(a.v) ? a.v : null
    });
  }
  return out;
}

function cleanApp(v) {
  if (typeof v !== 'string' || v.length > 300) return '';
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : '';
  } catch (e) { return ''; }
}

/* KV に置くときの名前。あて先のURLそのものは長く、名前に使えない文字も
   入るので、SHA-256 の先頭32文字(16進)にします。 */
async function subKey(endpoint) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(endpoint)));
  let hex = '';
  for (let i = 0; i < 16; i++) hex += (d[i] < 16 ? '0' : '') + d[i].toString(16);
  return 'sub:' + hex;
}

async function listSubs(kv) {
  const r = await kv.list({prefix: 'sub:'});
  return ((r && r.keys) || []).map(k => k.name);
}

/* 「もう通知したか」の記録(state)のうち、引き継いでよいものだけを返します。
   同じ id で、銘柄・種類・しきい値も変わっていないアラートの分だけです。
   消されたアラートの記録は残しません。条件が書き換えられたアラートは、
   新しいアラートとして最初から見張り直します。 */
function keepState(old, alerts) {
  const out = {};
  const st = old && old.state;
  if (!st || typeof st !== 'object' || !Array.isArray(old.alerts)) return out;
  const was = new Map();
  for (const b of old.alerts) if (b && isNum(b.id)) was.set(b.id, b);
  for (const a of alerts) {
    const b = was.get(a.id), s = st[a.id];
    if (b && s && typeof s === 'object' && b.y === a.y && b.kind === a.kind && b.v === a.v) {
      out[a.id] = {hit: !!s.hit, day: typeof s.day === 'string' ? s.day : ''};
    }
  }
  return out;
}

/* 本文(JSON)を、上限つきで読みます。長さが書かれていない送り方でも
   止められるように、流しながら数えます。 */
async function readJson(request) {
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return {err: 413};
  const chunks = [];
  let seen = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      seen += step.value.byteLength;
      if (seen > MAX_BODY) {
        try { await reader.cancel(); } catch (e) {}
        return {err: 413};
      }
      chunks.push(step.value);
    }
  }
  try {
    const v = JSON.parse(new TextDecoder().decode(cat.apply(null, chunks)));
    return v && typeof v === 'object' ? {v: v} : {err: 400};
  } catch (e) { return {err: 400}; }
}

/* ---- Web Push(通知を送るための署名と暗号化) ----
   どれもブラウザ標準の WebCrypto だけで書いてあります。 */

/* この Worker の「差出人の鍵」(VAPID)。最初に使うときに1度だけ作り、
   KV に置いて、以後は同じものを使います。作り直すと、それまでに登録した
   端末には届かなくなるので、KV の vapid は消さないでください。 */
async function vapidKeys(kv, readOnly) {
  const had = await kv.get('vapid', 'json');
  if (had && typeof had.pub === 'string' && had.jwk && typeof had.jwk.d === 'string') return had;
  /* 通知を送る側(見回り・テスト通知)では、鍵を作りません。KV は、書いた直後しばらく、ほかの場所から
     「まだ無い」と読めることがあります。そこで新しい鍵を作って上書きすると、端末が登録に使った鍵と
     合わなくなり、どの通知も届かなくなります(画面は「入」のまま)。作るのは /push/key だけです。 */
  if (readOnly) return null;
  const pair = await crypto.subtle.generateKey({name: 'ECDSA', namedCurve: 'P-256'}, true, ['sign', 'verify']);
  const pub = b64u(await crypto.subtle.exportKey('raw', pair.publicKey));
  const j = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const made = {pub: pub, jwk: {kty: j.kty, crv: j.crv, x: j.x, y: j.y, d: j.d}, at: Date.now()};
  await kv.put('vapid', JSON.stringify(made));
  return made;
}

function vapidSign(jwk) {
  return crypto.subtle.importKey('jwk', jwk, {name: 'ECDSA', namedCurve: 'P-256'}, false, ['sign']);
}

/* 差出人の証明(JWT・ES256)。aud は通知サービスの生成元、期限は12時間後、
   sub は連絡先(ツールの公開URLが https ならそれ、なければ仮のメールアドレス)。 */
async function vapidJwt(key, endpoint, app, now) {
  const claims = {
    aud: new URL(endpoint).origin,
    exp: Math.floor((isNum(now) ? now : Date.now()) / 1000) + 12 * 3600,
    sub: /^https:\/\//i.test(String(app || '')) ? String(app) : VAPID_SUB
  };
  const head = b64u(utf8(JSON.stringify({typ: 'JWT', alg: 'ES256'})));
  const body = b64u(utf8(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign({name: 'ECDSA', hash: 'SHA-256'}, key, utf8(head + '.' + body));
  return head + '.' + body + '.' + b64u(sig);
}

async function hkdf(salt, ikm, info, len) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    {name: 'HKDF', hash: 'SHA-256', salt: salt, info: info}, key, len * 8));
}

/* 通知の中身を、その端末だけが読める形にします(RFC 8291 / RFC 8188 の aes128gcm)。
   返り値: 先頭86バイトのヘッダ(salt 16 + レコード長 4 + 鍵の長さ 1 + 公開鍵 65)
   に、暗号文を1レコードだけ続けたもの。
   opt.salt と opt.keyPair は、決まった値で確かめるテスト用です。 */
async function encryptPayload(sub, plain, opt) {
  const uaPub = unb64u(sub.keys.p256dh), auth = unb64u(sub.keys.auth);
  const data = typeof plain === 'string' ? utf8(plain) : plain;
  /* 通知サービスが受け取る本文は4096バイトまで。ヘッダ86・区切り1・認証タグ16を引いた残り */
  if (data.length > 3993) throw new Error('payload too large');
  const salt = (opt && opt.salt) || crypto.getRandomValues(new Uint8Array(16));
  const pair = (opt && opt.keyPair) ||
    await crypto.subtle.generateKey({name: 'ECDH', namedCurve: 'P-256'}, true, ['deriveBits']);
  const asPub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPub, {name: 'ECDH', namedCurve: 'P-256'}, false, []);
  const secret = new Uint8Array(await crypto.subtle.deriveBits({name: 'ECDH', public: uaKey}, pair.privateKey, 256));
  const ikm = await hkdf(auth, secret, cat(utf8('WebPush: info\0'), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, utf8('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, utf8('Content-Encoding: nonce\0'), 12);
  const aes = await crypto.subtle.importKey('raw', cek, {name: 'AES-GCM'}, false, ['encrypt']);
  /* 末尾の 0x02 は「これが最後のレコード」の印 */
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    {name: 'AES-GCM', iv: nonce, tagLength: 128}, aes, cat(data, new Uint8Array([2]))));
  const head = new Uint8Array(21);
  head.set(salt, 0);
  new DataView(head.buffer).setUint32(16, 4096);
  head[20] = asPub.length;
  return cat(head, asPub, sealed);
}

/* 通知を1通送ります。返り値は通知サービスの HTTP ステータス(送れなければ 0)。
   run は1回の実行のあいだ使い回すもの(鍵と、あて先ごとの JWT)。 */
async function sendPush(run, rec, payload) {
  try {
    const ep = pushEndpoint(rec && rec.sub && rec.sub.endpoint);
    if (!ep) return 0;
    if (!run.key) {
      if (run.noKey) return 0;
      run.vapid = await vapidKeys(run.kv, true);
      if (!run.vapid) { run.noKey = true; return 0; }      /* 鍵が読めない: 今回は送らず、次の見回りで試します */
      run.key = await vapidSign(run.vapid.jwk);
    }
    const app = typeof rec.app === 'string' ? rec.app : '';
    const who = ep.origin + ' ' + app;
    let jwt = run.jwts.get(who);
    if (!jwt) {
      jwt = await vapidJwt(run.key, ep.href, app, Date.now());
      run.jwts.set(who, jwt);
    }
    const body = await encryptPayload(rec.sub, JSON.stringify(payload));
    /* 転送には付いていきません(あて先の確認は、上の1回きりなので) */
    const res = await fetch(ep.href, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'Authorization': 'vapid t=' + jwt + ', k=' + run.vapid.pub,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        'TTL': String(PUSH_TTL),
        'Urgency': 'high'
      },
      body: body,
      signal: timeoutSignal(6000)
    });
    try { if (res.body) await res.body.cancel(); } catch (e) {}
    return res.status;
  } catch (e) { return 0; }
}

const pushOk = status => status >= 200 && status < 300;
const pushGone = status => status === 404 || status === 410;   /* その登録はもう無い、という返事 */

/* ---- 指標の計算(ツールの TA.sma / TA.rsi / TA.darvas と同じ式) ---- */
function sma(src, n) {
  const out = new Array(src.length).fill(null);
  let sum = 0, cnt = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (isNum(v)) { sum += v; cnt++; }
    if (i >= n) { const o = src[i - n]; if (isNum(o)) { sum -= o; cnt--; } }
    if (i >= n - 1 && cnt === n) out[i] = sum / n;
  }
  return out;
}

function wilder(src, n) {
  const out = new Array(src.length).fill(null);
  let prev = null, seed = 0, cnt = 0;
  for (let i = 0; i < src.length; i++) {
    const v = src[i];
    if (!isNum(v)) continue;
    if (prev === null) {
      seed += v; cnt++;
      if (cnt === n) { prev = seed / n; out[i] = prev; }
    } else {
      prev = prev + (v - prev) / n;
      out[i] = prev;
    }
  }
  return out;
}

function rsi(close, n) {
  const gain = new Array(close.length).fill(null);
  const loss = new Array(close.length).fill(null);
  for (let i = 1; i < close.length; i++) {
    const d = close[i] - close[i - 1];
    gain[i] = d > 0 ? d : 0;
    loss[i] = d < 0 ? -d : 0;
  }
  const ag = wilder(gain, n), al = wilder(loss, n);
  return close.map((_, i) => {
    if (!isNum(ag[i]) || !isNum(al[i])) return null;
    if (al[i] === 0 && ag[i] === 0) return 50;
    if (al[i] === 0) return 100;
    const rs = ag[i] / al[i];
    return 100 - 100 / (1 + rs);
  });
}

function darvas(h, l, c, conf) {
  conf = conf > 0 ? conf : 3;
  const boxes = [];
  let ph = '', top = null, topI = -1, tn = 0, bot = null, botI = -1, bn = 0, box = null;
  const seek = t => { ph = 'top'; top = h[t]; topI = t; tn = 0; bot = null; botI = -1; bn = 0; };
  for (let t = 0; t < c.length; t++) {
    if (!isNum(h[t]) || !isNum(l[t]) || !isNum(c[t])) continue;
    if (ph === 'box') {
      if (c[t] > box.top || c[t] < box.bot) {
        box.end = t; box.out = c[t] > box.top ? 1 : -1; box = null; seek(t);
      }
      continue;
    }
    if (!ph || h[t] > top) { seek(t); continue; }
    tn++;
    if (bot === null || l[t] < bot) { bot = l[t]; botI = t; bn = 0; } else bn++;
    if (ph === 'top' && tn >= conf) ph = 'bot';
    if (ph === 'bot' && bn >= conf) {
      box = {top: top, topI: topI, bot: bot, botI: botI, setI: t, end: -1, out: 0};
      boxes.push(box);
      ph = 'box';
    }
  }
  const cur = ph === 'top' || ph === 'bot'
    ? {ph: ph, top: top, topI: topI, bot: bot, botI: botI, need: ph === 'top' ? conf - tn : conf - bn} : null;
  return {boxes: boxes, cur: cur, conf: conf};
}

/* 直近の数本で MA5 が MA25 を抜けたか(ツールの crossState と同じ) */
function crossState(fast, slow, n) {
  for (let i = n; i > Math.max(0, n - 5); i--) {
    if (!isNum(fast[i]) || !isNum(slow[i]) || !isNum(fast[i - 1]) || !isNum(slow[i - 1])) continue;
    if (fast[i - 1] <= slow[i - 1] && fast[i] > slow[i]) return {dir: 1, ago: n - i};
    if (fast[i - 1] >= slow[i - 1] && fast[i] < slow[i]) return {dir: -1, ago: n - i};
  }
  return null;
}

/* いちばん新しい足で、終値がダーバスの箱を抜けたか(ツールの dvBreakNow と同じ) */
function dvBreakNow(D, n) {
  const B = D && D.boxes, z = B && B[B.length - 1];
  return z && z.end === n && z.out ? {dir: z.out, top: z.top, bot: z.bot} : null;
}

/* ---- Yahoo の応答から日足を作る(ツールの fetchYahoo と同じ作り) ---- */

/* その足が、取引所の暦で何日のものか('YYYYMMDD')。Yahoo が返す時差
   (gmtoffset・秒)を足してから日付を読みます。足の時刻そのままでは
   比べません。取引中の足の時刻は、取りにいくたびに変わるからです。 */
function dayKey(sec, off) {
  const d = new Date((sec + off) * 1000);
  const m = d.getUTCMonth() + 1, dd = d.getUTCDate();
  return String(d.getUTCFullYear()) + (m < 10 ? '0' : '') + m + (dd < 10 ? '0' : '') + dd;
}

/* Yahoo の日足は「最後に終わった日」で止まっていて、今日の値は meta の側に
   だけ入っていることがよくあります。ツールと同じく、その値を最後の足に
   足します(ツールの topUpLastBar の、日足の場合と同じ)。 */
function topUp(bars, m, off) {
  const at = isNum(m.regularMarketTime) ? m.regularMarketTime : null;
  const px = isNum(m.regularMarketPrice) ? m.regularMarketPrice : null;
  if (!at || !px || px <= 0) return;
  const last = bars[bars.length - 1];
  if (last.c > 0 && (px / last.c > 1.5 || px / last.c < 0.5)) return;   /* 別物か、壊れた値 */
  const key = dayKey(at, off);
  if (key < last.k) return;                                             /* meta のほうが古い */
  const hi = isNum(m.regularMarketDayHigh) ? m.regularMarketDayHigh : null;
  const lo = isNum(m.regularMarketDayLow) ? m.regularMarketDayLow : null;
  if (key === last.k) {
    if (Math.abs(last.c - px) < 1e-9) return;
    last.c = px;
    last.h = Math.max(last.h, hi !== null ? hi : px);
    last.l = Math.min(last.l, lo !== null ? lo : px);
    return;
  }
  const open = isNum(m.regularMarketOpen) ? m.regularMarketOpen : px;
  bars.push({
    t: at, o: open,
    h: hi !== null ? hi : Math.max(open, px),
    l: lo !== null ? lo : Math.min(open, px),
    c: px, k: key
  });
}

/* 返り値 {bars, day, currency}。使えない応答なら null(=その銘柄は今回は判定しない) */
function parseYahoo(j, sym) {
  const r = j && j.chart && j.chart.result && j.chart.result[0];
  if (!r) return null;
  const ts = r.timestamp || [];
  const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
  const m = r.meta || {};
  const off = isNum(m.gmtoffset) ? m.gmtoffset : 0;
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = q.open && q.open[i], h = q.high && q.high[i], l = q.low && q.low[i], c = q.close && q.close[i];
    if (!isNum(o) || !isNum(h) || !isNum(l) || !isNum(c)) continue;   /* 休場などの空の足は飛ばす */
    if (!isNum(ts[i])) return null;
    const k = dayKey(ts[i], off);
    /* Yahoo は場中に、今日の分を同じ日付の行で2つ返すことがあります。あとの行(新しいほう)だけを使います。
       2つとも足にすると、「きのうと今日」を比べる判定(クロス・箱の抜け)が、同じ日どうしを比べてしまいます。 */
    if (bars.length && bars[bars.length - 1].k === k) bars.pop();
    bars.push({t: ts[i], o: o, h: h, l: l, c: c, k: k});
  }
  if (bars.length < 2) return null;
  topUp(bars, m, off);
  return {
    bars: bars,
    day: bars[bars.length - 1].k,
    currency: /^[A-Z]{3}$/.test(m.currency || '') ? m.currency : (/\.T$/.test(String(sym || '')) ? 'JPY' : 'USD')
  };
}

/* 1銘柄ぶんの「いまの状態」。指標の計算は、銘柄ごとにここで1回だけ。 */
function evalRow(P) {
  const bars = P.bars, n = bars.length - 1;
  const c = bars.map(b => b.c);
  return {
    price: bars[n].c,
    currency: P.currency,
    rsi: rsi(c, 14)[n],
    cross: crossState(sma(c, 5), sma(c, 25), n),
    dv: dvBreakNow(darvas(bars.map(b => b.h), bars.map(b => b.l), c, 3), n),
    day: bars[n].k
  };
}

function fmtPx(v, cur) {
  if (!isNum(v)) return '—';
  const a = Math.abs(v);
  const s = v.toFixed(a >= 1000 ? 1 : a >= 1 ? 2 : 4).replace(/\.?0+$/, '').split('.');
  s[0] = s[0].replace(/\B(?=(\d{3})+$)/g, ',');
  return (cur === 'JPY' ? '¥' : cur === 'USD' ? '$' : '') + s.join('.');
}

/* 条件に当たっていれば理由の文を、当たっていなければ null を返します
   (ツールの alertFires と同じ判定)。 */
function judge(a, r) {
  if (!a || !r) return null;
  const px = () => fmtPx(r.price, r.currency);
  switch (a.kind) {
    case 'gc': return r.cross && r.cross.dir > 0 && r.cross.ago === 0 ? 'ゴールデンクロスが出ました' : null;
    case 'dc': return r.cross && r.cross.dir < 0 && r.cross.ago === 0 ? 'デッドクロスが出ました' : null;
    case 'rsiHi': return isNum(r.rsi) && isNum(a.v) && r.rsi >= a.v ? 'RSI ' + r.rsi.toFixed(0) + '(' + a.v + '以上)' : null;
    case 'rsiLo': return isNum(r.rsi) && isNum(a.v) && r.rsi <= a.v ? 'RSI ' + r.rsi.toFixed(0) + '(' + a.v + '以下)' : null;
    case 'above': return isNum(r.price) && isNum(a.v) && r.price >= a.v ? px() + '(' + a.v + '以上)' : null;
    case 'below': return isNum(r.price) && isNum(a.v) && r.price <= a.v ? px() + '(' + a.v + '以下)' : null;
    case 'dvUp': return r.dv && r.dv.dir > 0
      ? px() + '(箱の上限 ' + fmtPx(r.dv.top, r.currency) + ' を終値で超えました)' : null;
    case 'dvDn': return r.dv && r.dv.dir < 0
      ? px() + '(箱の下限 ' + fmtPx(r.dv.bot, r.currency) + ' を終値で割りました)' : null;
  }
  return null;
}

/* 通知の中身(端末側の Service Worker が、この形を読んで表示します) */
function payloadFor(a, why, app) {
  return {
    t: '株価アラート',
    b: (a.name || a.code || a.y) + ': ' + KINDS[a.kind] + ' — ' + why,
    tag: 'a' + a.id,
    url: typeof app === 'string' ? app : ''
  };
}

/* ---- 15分ごとの見回り ---- */

/* 銘柄が MAX_SYMS を超えるときは、決まった順に MAX_SYMS ずつ回します。
   何番目の組かは時刻から決めるので、KV に書く必要がありません。
   MAX_SYMS 以下のときも、取りにいく順を1回ごとに1つずつずらします。Yahoo が遅くて時間切れになる日に、
   いつも同じ(うしろのほうの)銘柄だけが見てもらえない、ということが無いようにです。 */
function pickSymbols(all, when) {
  const slot = Math.floor((isNum(when) ? when : Date.now()) / SLOT_MS);
  if (all.length <= MAX_SYMS) {
    const k = all.length ? slot % all.length : 0;
    return all.slice(k).concat(all.slice(0, k));
  }
  const groups = Math.ceil(all.length / MAX_SYMS);
  const i = slot % groups;
  return all.slice(i * MAX_SYMS, (i + 1) * MAX_SYMS);
}

async function mapLimited(items, limit, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) await fn(items[i++]); };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
}

/* URL と付けるものは、ツールが日足を取るときと同じです。取れなければ null。 */
async function fetchBars(sym) {
  try {
    const res = await fetch(
      YAHOO_CHART + encodeURIComponent(sym) +
      '?range=6mo&interval=1d&includePrePost=false&events=div%2Csplit&_=' + Date.now(),
      {method: 'GET', headers: YAHOO_HEADERS, redirect: 'manual', signal: timeoutSignal(5000)});
    if (res.status !== 200) {
      try { if (res.body) await res.body.cancel(); } catch (e) {}
      return null;
    }
    return parseYahoo(await res.json(), sym);
  } catch (e) { return null; }
}

const alertOk = a => !!a && isNum(a.id) && owns(KINDS, a.kind) && typeof a.y === 'string' && SYM_RE.test(a.y);

/* 見回りの結果を KV に書き戻します。見回りのあいだに、ツールの側から
   登録が消された・書き換えられたときは、そちらを優先します
   (消された登録を復活させない。書き換えられた内容を古いもので上書きしない)。 */
async function writeBack(kv, name, rec, state) {
  const now = await kv.get(name, 'json');
  if (!now) return;
  if (now.at === rec.at) {
    rec.state = state;
    await kv.put(name, JSON.stringify(rec));
    return;
  }
  now.state = keepState({alerts: rec.alerts, state: state}, Array.isArray(now.alerts) ? now.alerts : []);
  await kv.put(name, JSON.stringify(now));
}

/* 見回り1回ぶん。返り値は KV の cron に書いた記録
   {at: 終わった時刻, subs: 登録の数, syms: 株価が取れた銘柄の数,
    sent: 送れた通知の数, errs: 失敗の数(株価の取得 + 通知の送信)}。 */
async function runCron(env, when) {
  const kv = kvOf(env);
  if (!kv) return null;
  const t0 = Date.now();
  const stat = {at: t0, subs: 0, syms: 0, sent: 0, errs: 0};
  /* used: この実行で使った「通信 + KV の読み書き」の回数。無料枠の上限(50回)を
     超えると実行ごと止められ、「通知は送ったのに、送った記録が残らない」という
     いちばん困る終わり方になるので、数えながら手前で止めます。 */
  let used = 0, pushes = 0;
  try {
    used++;
    const names = (await listSubs(kv)).slice(0, MAX_SUBS + 3);
    const subs = [];
    for (const name of names) {
      used++;
      const rec = await kv.get(name, 'json');
      if (rec && rec.sub && Array.isArray(rec.alerts)) subs.push({name: name, rec: rec});
    }
    stat.subs = subs.length;

    /* 株価は銘柄ごとに1回だけ取り、指標もそこで1回だけ計算します */
    const want = new Set();
    for (const s of subs) for (const a of s.rec.alerts) if (alertOk(a)) want.add(a.y);
    const rows = new Map();
    await mapLimited(pickSymbols(Array.from(want).sort(), isNum(when) ? when : t0), 3, async sym => {
      /* 取りにいくのは FETCH_MS まで。全部の時間を使い切ると、当たっていても通知を送る時間が残りません。
         時間切れで見られなかった銘柄は、失敗の数に入れます(黙って飛ばしません) */
      if (Date.now() - t0 > FETCH_MS) { stat.errs++; return; }
      used++;
      const P = await fetchBars(sym);
      if (P) { rows.set(sym, evalRow(P)); stat.syms++; } else stat.errs++;
    });

    const run = {kv: kv, vapid: null, key: null, jwts: new Map()};
    let left = subs.length;
    /* canWrite: KV に書けるか(0 まだ確かめていない / 1 書ける / -1 書けない)。
       通知を送ったあとで「送った」の記録が書けないと、次の見回りでも、その次でも、同じ通知を送り続けます
       (無料枠の1日の書き込み回数を使い切ったときなど)。最初の1通の前に1度書いてみて、だめなら今回は送りません。 */
    let canWrite = 0;
    for (const s of subs) {
      const rec = s.rec;
      const state = rec.state && typeof rec.state === 'object' ? rec.state : {};
      let changed = false, gone = false, stop = false;
      try {
        for (const a of rec.alerts) {
          if (!alertOk(a)) continue;
          const r = rows.get(a.y);
          /* 株価が取れなかった銘柄については何も言えません。「条件が外れた」
             扱いにすると、次に取れたときにもう一度通知してしまいます。 */
          if (!r) continue;
          const why = judge(a, r);
          const st = state[a.id];
          if (!why) {
            /* 条件が外れた: 次に当たったらまた知らせる(day は残すので、同じ日の足では鳴りません) */
            if (st && st.hit) { state[a.id] = {hit: false, day: typeof st.day === 'string' ? st.day : ''}; changed = true; }
            continue;
          }
          if (st && (st.hit || st.day === r.day)) continue;      /* もう知らせた */
          /* ここから先は「送る」。送れなかった分は記録を付けないので、次の見回りでもう一度試します。
             残りの回数は、あとで必ず要る書き戻し(登録1件につき読み1+書き1、最後に cron の1)を
             取っておいたうえで数えます。 */
          if (stop || pushes >= MAX_PUSH || Date.now() - t0 > RUN_MS) continue;
          if (canWrite < 0) continue;
          /* 最初の1通は、差出人の鍵を KV から読むぶんと、上の「書けるか」の1回ぶんも */
          const cost = (run.key ? 1 : 3) + (canWrite ? 0 : 1);
          if (used + cost + 2 * left + 1 > SUBREQ_BUDGET) continue;
          if (!canWrite) {
            try { await kv.put('cron', JSON.stringify(Object.assign({}, stat, {at: Date.now()}))); canWrite = 1; }
            catch (e) { canWrite = -1; stat.errs++; used += 1; continue; }
          }
          pushes++;
          used += cost;
          const status = await sendPush(run, rec, payloadFor(a, why, rec.app));
          if (pushOk(status)) {
            state[a.id] = {hit: true, day: r.day};
            changed = true;
            stat.sent++;
          } else if (pushGone(status)) {
            gone = true;                                          /* 端末側で通知が解除されている */
            break;
          } else {
            stat.errs++;
            stop = true;                                          /* この端末あては、次の見回りまで待つ */
          }
        }
        if (gone) { used++; await kv.delete(s.name); }
        else if (changed) { used += 2; await writeBack(kv, s.name, rec, state); }
      } catch (e) { stat.errs++; }
      left--;
    }
  } catch (e) { stat.errs++; }
  stat.at = Date.now();
  try { await kv.put('cron', JSON.stringify(stat)); } catch (e) {}
  return stat;
}

/* ---- ツールからの窓口(/push/...) ---- */
async function handlePush(request, env, here, origin) {
  const out = (obj, status) => json(obj, status, origin);
  /* 中継と同じく、自分のページ専用にしている場合はここで断ります */
  if (OWN_ORIGIN && origin !== OWN_ORIGIN) return out({ok: false, error: 'origin-not-allowed'}, 403);
  const kv = kvOf(env);
  if (!kv) return out({ok: false, error: 'no-kv'}, 501);

  const route = here.pathname.slice('/push/'.length).replace(/\/+$/, '');
  try {
    if (route === 'key') {
      if (request.method !== 'GET') return out({ok: false, error: 'method-not-allowed'}, 405);
      const v = await vapidKeys(kv);
      /* ver: この worker.js の版。ツールは、古ければ「新しい版があります」と知らせます(2 = v80) */
      return out({ok: true, key: v.pub, ver: 2}, 200);
    }
    if (route !== 'sub' && route !== 'unsub' && route !== 'status' && route !== 'test') {
      return out({ok: false, error: 'not-found'}, 404);
    }
    if (request.method !== 'POST') return out({ok: false, error: 'method-not-allowed'}, 405);
    const got = await readJson(request);
    if (got.err) return out({ok: false, error: got.err === 413 ? 'too-large' : 'bad-json'}, got.err);
    const body = got.v;

    if (route === 'sub') {
      const c = cleanSub(body.sub);
      if (c.err) return out({ok: false, error: c.err}, 400);
      const alerts = cleanAlerts(body.alerts);
      const key = await subKey(c.sub.endpoint);
      const old = await kv.get(key, 'json');
      if (!old) {
        /* 新しい端末。5台を超えるぶんは、古い登録から外します */
        const others = (await listSubs(kv)).filter(k => k !== key);
        if (others.length >= MAX_SUBS) {
          const aged = [];
          for (const k of others) {
            const r = await kv.get(k, 'json');
            aged.push({k: k, at: r && isNum(r.at) ? r.at : 0});
          }
          aged.sort((a, b) => a.at - b.at);
          for (const x of aged.slice(0, others.length - MAX_SUBS + 1)) await kv.delete(x.k);
        }
      }
      await kv.put(key, JSON.stringify({
        sub: c.sub, alerts: alerts, app: cleanApp(body.app), at: Date.now(), state: keepState(old, alerts)
      }));
      return out({ok: true, n: alerts.length}, 200);
    }

    /* ここから下は、登録ずみのあて先を1つ指して行うもの */
    if (typeof body.endpoint !== 'string' || !body.endpoint || body.endpoint.length > 2048) {
      return out({ok: false, error: 'bad-endpoint'}, 400);
    }
    const key = await subKey(body.endpoint);

    if (route === 'unsub') {
      await kv.delete(key);
      return out({ok: true}, 200);
    }

    const rec = await kv.get(key, 'json');
    const have = !!(rec && rec.sub);

    if (route === 'status') {
      const cron = await kv.get('cron', 'json');
      return out({
        ok: true, registered: have,
        n: have && Array.isArray(rec.alerts) ? rec.alerts.length : 0,
        cron: cron || null
      }, 200);
    }

    /* test: いますぐ1通送って、届くかどうかを確かめます */
    if (!have) return out({ok: false, error: 'not-registered'}, 404);
    const status = await sendPush({kv: kv, vapid: null, key: null, jwts: new Map()}, rec, {
      t: '株価アラート', b: 'テストの通知です。この端末に届いています。', tag: 'test',
      url: typeof rec.app === 'string' ? rec.app : ''
    });
    if (pushOk(status)) return out({ok: true, status: status}, 200);
    if (pushGone(status)) await kv.delete(key);
    return out({ok: false, error: 'push ' + status}, 502);
  } catch (e) {
    return out({ok: false, error: 'server'}, 500);
  }
}

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, {status: 204, headers: cors(origin)});
    }
    const here = new URL(request.url);

    /* アラートの通知の窓口。中継とは別の道なので、先に分けます
       (ここだけは POST も受けます)。 */
    if (here.pathname.startsWith('/push/')) {
      return handlePush(request, env, here, origin);
    }

    if (request.method !== 'GET') {
      return deny('GET only', 405, origin);
    }

    /* ブラウザで直接開いたときの動作確認用。
       何も中継しないので、ALLOW_ORIGIN の判定より前に置いています。
       アドレス欄から開いた場合 Origin ヘッダは付かないため、後ろに
       置くと「作り方」の手順どおりに確認しただけで 403 になります。 */
    if (!here.searchParams.has('url')) {
      return new Response(
        '中継サーバーは動いています。\n\n' +
        'このURLをツールの「通信」欄に貼り付けてください。\n' +
        '中継できる取得先: ' + ALLOW.join(', ') + '\n' +
        (kvOf(env)
          ? 'アラートの通知: 使えます(KV「ALERTS」がつながっています)。\n'
          : 'アラートの通知: まだ使えません(KV を ALERTS という名前でつなぐと使えます。中継はこのままで動きます)。\n'),
        {status: 200, headers: Object.assign({'Content-Type': 'text/plain; charset=utf-8'}, cors(origin))}
      );
    }

    /* 自分のページ専用にしている場合。
       Origin ヘッダが無い相手(curl・スクリプト・サーバ間)も断ります。
       以前は origin が空だと素通りしていたので、URLさえ知っていれば
       ブラウザ以外からは誰でも使えていました。 */
    if (OWN_ORIGIN && origin !== OWN_ORIGIN) {
      return deny('origin not allowed', 403, origin);
    }

    let target;
    try {
      target = new URL(here.searchParams.get('url'));
    } catch (e) {
      return deny('bad url', 400, origin);
    }
    if (target.protocol !== 'https:') return deny('https only', 400, origin);
    if (!allowed(target.hostname)) return deny('host not allowed: ' + target.hostname, 403, origin);

    /* SEC だけは名乗り方が決まっているので分けます。ほかは、素のfetchだと
       弾く相手がいるので、ふつうのブラウザとして名乗ります。
       転送先はホストが変わりうるので、1ホップごとに作り直します。 */
    const accept = request.headers.get('Accept') || '*/*';
    const headersFor = host => {
      const isSec = /(^|\.)sec\.gov$/i.test(String(host || ''));
      return {
        'User-Agent': isSec ? SEC_UA : 'Mozilla/5.0 (compatible; ta-relay/1.0)',
        'Accept': accept,
        'Accept-Language': isSec ? 'en-US,en;q=0.9' : 'ja,en;q=0.8'
      };
    };

    let upstream;
    try {
      /* follow ではなく manual。ALLOW の判定は fetch の *前* に一度きり
         なので、追跡を任せると「許可ホストが 302 で外部へ飛ばす」だけで
         ALLOW 外の中身がそのまま返り、オープンプロキシになっていました。
         (news.google.com のように転送を持つ相手が1つあれば成立します) */
      upstream = await fetch(target.href, {
        method: 'GET', headers: headersFor(target.hostname), redirect: 'manual',
        cf: {cacheTtl: 20, cacheEverything: false}
      });

      /* 転送先も1ホップずつ ALLOW にかけます */
      for (let hop = 0; upstream.status >= 300 && upstream.status < 400 && hop < 4; hop++) {
        let next = null;
        try { next = new URL(upstream.headers.get('location') || '', upstream.url || target.href); }
        catch (e) { next = null; }
        if (!next) break;
        if (next.protocol !== 'https:' || !allowed(next.hostname)) {
          return deny('redirect not allowed: ' + (next.hostname || '?'), 403, origin);
        }
        upstream = await fetch(next.href, {
          method: 'GET', headers: headersFor(next.hostname), redirect: 'manual',
          cf: {cacheTtl: 20, cacheEverything: false}
        });
      }
    } catch (e) {
      return deny('upstream error', 502, origin);
    }

    const len = Number(upstream.headers.get('content-length') || 0);
    if (len > MAX_BYTES) return deny('too large', 413, origin);

    const headers = new Headers(cors(origin));
    const ct = upstream.headers.get('content-type');
    if (ct) headers.set('Content-Type', ct);
    headers.set('Cache-Control', 'no-store');

    /* content-length が無い応答(chunked・圧縮解除後)では上の判定が効かない
       ので、流しながら数えて打ち切ります。以前は無制限に素通ししていました。 */
    let body = upstream.body;
    if (body) {
      let seen = 0;
      body = body.pipeThrough(new TransformStream({
        transform(chunk, ctrl) {
          seen += chunk.byteLength;
          if (seen > MAX_BYTES) { ctrl.error(new Error('too large')); return; }
          ctrl.enqueue(chunk);
        }
      }));
    }

    return new Response(body, {status: upstream.status, headers: headers});
  },

  /* Cron Triggers(15分おき)から呼ばれる見回り。KV をつないでいなければ何もしません。 */
  async scheduled(event, env, ctx) {
    await runCron(env, event && event.scheduledTime);
  },

  /* テスト(tests/worker.test.js)から中の関数を呼ぶための出口。動作には関係しません。 */
  _test: {
    b64u, unb64u, pushEndpoint, cleanAlerts, keepState, subKey,
    vapidKeys, vapidSign, vapidJwt, encryptPayload,
    sma, rsi, darvas, crossState, dvBreakNow,
    dayKey, parseYahoo, evalRow, judge, fmtPx, payloadFor, pickSymbols, runCron
  }
};
