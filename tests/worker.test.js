/* 中継サーバー(worker.js)のテストです。手元でそのまま動きます:

     node tests/worker.test.js

   npm で入れるものはありません(Node 20 以上)。外への通信はすべて偽物に
   差し替えるので、Yahoo や通知サービスの都合では落ちません。KV も Map で
   作った偽物です。1件でも落ちると終了コード 1 で終わります。

   確かめていること:
     ・中継(これまでの動き)が変わっていないこと
     ・通知の窓口 /push/... の受け答え
     ・差出人の署名(VAPID)と、通知の暗号化(RFC 8291 の aes128gcm)
       — 暗号化は、RFC に載っている見本の値と、Node の別の実装による復号の両方で
     ・アラートの判定(ゴールデンクロス・RSI・価格・ダーバスの箱)
     ・15分ごとの見回り(1度だけ鳴る、同じ日の足では鳴り直さない、など)

   `--embed` を付けると、index.html の中の写し(WORKER_SRC)が worker.js と
   同じかどうかも合否に入れます(付けないときは、違っていれば知らせるだけ)。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const nodeCrypto = require('crypto');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'worker.js'), 'utf8');
const STRICT_EMBED = process.argv.includes('--embed');

/* ---------- 小さなテストの道具 ---------- */
let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('✓ ' + name); }
  catch (e) { fail++; console.log('✗ ' + name + ' — ' + String((e && e.message) || e).split('\n')[0]); }
}
function ok(cond, msg) { if (!cond) throw new Error(msg || '条件が成り立ちません'); }
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg ? msg + ': ' : '') + JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));
}
function same(a, b, msg) { eq(JSON.stringify(a), JSON.stringify(b), msg); }

/* ---------- worker.js を読み込む ----------
   package.json に "type":"module" が無いので、そのままでは import できません。
   一時フォルダに .mjs として写してから読み込みます。 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'kabu-worker-test-'));
async function load(src, name) {
  const file = path.join(TMP, name + '.mjs');
  fs.writeFileSync(file, src);
  return import(pathToFileURL(file).href);
}

/* ---------- 偽物の KV ---------- */
class FakeKV {
  constructor() { this.m = new Map(); this.ops = 0; }
  async get(key, type) {
    this.ops++;
    const v = this.m.get(key);
    if (v === undefined) return null;
    return type === 'json' || (type && type.type === 'json') ? JSON.parse(v) : v;
  }
  async put(key, value) {
    this.ops++;
    if (typeof value !== 'string') throw new Error('put には文字列を渡してください');
    this.m.set(key, value);
  }
  async delete(key) { this.ops++; this.m.delete(key); }
  async list(opt) {
    this.ops++;
    const p = (opt && opt.prefix) || '';
    return {
      keys: [...this.m.keys()].filter(k => k.startsWith(p)).sort().map(name => ({ name })),
      list_complete: true
    };
  }
  /* テストから中をのぞく用(回数には数えません) */
  peek(key) { const v = this.m.get(key); return v === undefined ? null : JSON.parse(v); }
  subKeys() { return [...this.m.keys()].filter(k => k.startsWith('sub:')).sort(); }
}

/* ---------- 偽物の時計 ----------
   登録の新旧(at)や JWT の期限を、決まった値で確かめるためです。 */
const realNow = Date.now;
let clock = Date.UTC(2026, 11, 14, 3, 0, 0);
Date.now = () => clock;
const SLOT = 15 * 60 * 1000;

/* ---------- 偽物の通信 ---------- */
const net = {
  yahoo: new Map(),        /* 銘柄 → 応答(JSON) / 数字(そのステータスで失敗) / 'throw'(つながらない) */
  yahooAny: null,          /* 上に無い銘柄への応答 */
  yahooCalls: [],
  onYahoo: null,           /* Yahoo へ取りにいくたびに呼ぶ(時計を進める用) */
  pushStatus: 201,         /* 数字、または (呼び出し) => 数字 */
  pushCalls: [],
  relay: null,             /* そのほかの相手への応答を作る関数 */
  relayCalls: [],
  total: 0
};
function resetNet() {
  net.yahoo = new Map(); net.yahooAny = null; net.yahooCalls = []; net.onYahoo = null;
  net.pushStatus = 201; net.pushCalls = [];
  net.relay = null; net.relayCalls = []; net.total = 0;
}
const PUSH_HOST_RE = /(^fcm\.googleapis\.com$|\.push\.services\.mozilla\.com$|\.push\.apple\.com$|\.notify\.windows\.com$)/;
globalThis.fetch = async (url, init) => {
  net.total++;
  const u = new URL(String(url));
  init = init || {};
  if (u.hostname === 'query1.finance.yahoo.com' && u.pathname.startsWith('/v8/finance/chart/')) {
    const sym = decodeURIComponent(u.pathname.split('/').pop());
    net.yahooCalls.push({ sym, url: u, init });
    if (net.onYahoo) net.onYahoo(sym);
    const r = net.yahoo.has(sym) ? net.yahoo.get(sym) : net.yahooAny;
    if (r === 'throw' || r == null) throw new Error('つながりません');
    if (typeof r === 'number') return new Response('x', { status: r });
    return new Response(JSON.stringify(r), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (PUSH_HOST_RE.test(u.hostname)) {
    const call = { url: u.href, init, headers: new Headers(init.headers || {}), body: Buffer.from(init.body || []) };
    net.pushCalls.push(call);
    const st = typeof net.pushStatus === 'function' ? net.pushStatus(call) : net.pushStatus;
    if (st === 0) throw new Error('つながりません');
    return new Response(st === 204 ? null : '', { status: st });
  }
  net.relayCalls.push({ url: u.href, init });
  if (net.relay) return net.relay(u, init);
  throw new Error('テストで想定していない通信: ' + u.href);
};

/* ---------- 通知を受け取る側(ブラウザの代わり) ----------
   暗号を解くところは、worker.js とは別に、Node の crypto で RFC 8291 を
   手で書いています(HKDF も HMAC から組み立てています)。同じ実装で確かめても
   「同じまちがい」は見つからないからです。 */
const b64u = buf => Buffer.from(buf).toString('base64url');
function receiver() {
  const ecdh = nodeCrypto.createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = nodeCrypto.randomBytes(16);
  return {
    ecdh, auth,
    sub: endpoint => ({ endpoint, keys: { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) } })
  };
}
const hmac = (key, data) => nodeCrypto.createHmac('sha256', key).update(data).digest();
function openPush(body, rcv) {
  const buf = Buffer.from(body);
  const salt = buf.subarray(0, 16), rs = buf.readUInt32BE(16), idlen = buf[20];
  const asPub = buf.subarray(21, 21 + idlen), sealed = buf.subarray(21 + idlen);
  const uaPub = rcv.ecdh.getPublicKey();
  const secret = rcv.ecdh.computeSecret(asPub);
  const one = Buffer.from([1]);
  const ikm = hmac(hmac(rcv.auth, secret), Buffer.concat([Buffer.from('WebPush: info\0'), uaPub, asPub, one]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0'), one])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0'), one])).subarray(0, 12);
  const d = nodeCrypto.createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  const plain = Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (end < 0 || plain[end] !== 2) throw new Error('最後のレコードの印(0x02)がありません');
  return { salt, rs, idlen, asPub, sealedLen: sealed.length, text: plain.subarray(0, end).toString('utf8') };
}

/* ---------- Yahoo の応答を作る ----------
   rows は 終値だけの数字 / [高値, 安値, 終値] / [始値, 高値, 安値, 終値] / null(空の足)。
   既定では 1日1本、毎日 09:00(日本時間)の足にします。 */
const DAY = 86400;
const T0 = Date.UTC(2026, 5, 1, 0, 0, 0) / 1000;      /* 2026-06-01 09:00 JST */
function yahooJson(rows, opt) {
  opt = opt || {};
  const start = opt.start == null ? T0 : opt.start;
  const ts = opt.ts || rows.map((_, i) => start + i * DAY);
  const q = { open: [], high: [], low: [], close: [], volume: [] };
  for (const r of rows) {
    let o, h, l, c;
    if (r == null) { o = h = l = c = null; }
    else if (typeof r === 'number') { o = h = l = c = r; }
    else if (r.length === 3) { h = r[0]; l = r[1]; c = r[2]; o = c; }
    else { o = r[0]; h = r[1]; l = r[2]; c = r[3]; }
    q.open.push(o); q.high.push(h); q.low.push(l); q.close.push(c); q.volume.push(c == null ? null : 1000);
  }
  const meta = Object.assign({ currency: 'JPY', symbol: 'X', gmtoffset: 32400, exchangeTimezoneName: 'Asia/Tokyo' },
    opt.meta || {});
  return { chart: { result: [{ meta, timestamp: ts, indicators: { quote: [q] } }], error: null } };
}
/* 30本は 900 円、そのあとに好きな終値を続けた応答 */
const flat = (tail, opt) => yahooJson(new Array(30).fill(900).concat(tail), opt);
const dayOf = i => new Date((T0 + i * DAY + 32400) * 1000).toISOString().slice(0, 10).replace(/-/g, '');

/* 判定のテスト用: [高値, 安値, 終値] の並びから、worker の「1銘柄の状態」を作る */
function rowOf(T, rows) {
  const bars = rows.map((r, i) => typeof r === 'number'
    ? { t: T0 + i * DAY, o: r, h: r, l: r, c: r, k: dayOf(i) }
    : { t: T0 + i * DAY, o: r[2], h: r[0], l: r[1], c: r[2], k: dayOf(i) });
  return T.evalRow({ bars, currency: 'JPY' });
}

const BASE = 'https://ta-relay.example.workers.dev';
const APP = 'https://user.github.io/kabu-technical/';
const EP = n => 'https://fcm.googleapis.com/fcm/send/device-' + n;
function post(route, body, headers) {
  return new Request(BASE + '/push/' + route, {
    method: 'POST',
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}
const alertOf = (id, y, kind, v, name) => ({ id, code: y, y, name: name || '', kind, v: v == null ? null : v });

(async () => {
  const ns = await load(SRC, 'worker');
  const W = ns.default;
  const T = W._test || {};
  const call = async (req, env) => {
    const res = await W.fetch(req, env, {});
    const text = await res.text();
    let j = null;
    try { j = JSON.parse(text); } catch (e) {}
    return { res, status: res.status, text, j };
  };
  const cron = (env, when) => W.scheduled({ scheduledTime: when == null ? clock : when, cron: '*/15 * * * *' }, env, {});
  /* 登録して、KV の中の名前を返す */
  const register = async (env, rcv, endpoint, alerts, app) => {
    /* ツールと同じ順: まず差出人の鍵を受け取り(無ければここで作られます)、それから登録します */
    eq((await call(new Request(BASE + '/push/key'), env)).status, 200, '鍵');
    const r = await call(post('sub', { sub: rcv.sub(endpoint), alerts, app: app === undefined ? APP : app }), env);
    eq(r.status, 200, '登録');
    return T.subKey(endpoint);
  };

  /* ================= 形 ================= */
  await test('worker.js は default だけを書き出し、fetch・scheduled・_test を持つ', async () => {
    same(Object.keys(ns), ['default']);
    ok(typeof W.fetch === 'function' && typeof W.scheduled === 'function' && W._test && typeof W._test === 'object');
  });
  await test('worker.js に、index.html へ写すときに困る文字(バッククォート・${・</script)が無い', async () => {
    ok(SRC.indexOf('`') < 0, 'バッククォートがあります');
    ok(SRC.indexOf('${') < 0, '${ があります');
    ok(!/<\/script/i.test(SRC), '</script があります');
  });

  /* ================= 中継(これまでの動き) ================= */
  await test('中継: URL を開くと 200 で「中継サーバーは動いています」が出る(env なしの古い呼び方でも)', async () => {
    const res = await W.fetch(new Request(BASE + '/'));
    const text = await res.text();
    eq(res.status, 200);
    ok(text.includes('中継サーバーは動いています'), '本文');
    ok(text.includes('このURLをツールの「通信」欄に貼り付けてください。'), '案内');
    ok(text.includes('中継できる取得先: query1.finance.yahoo.com, query2.finance.yahoo.com'), '取得先');
    eq(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  });
  await test('中継: その画面に、通知が使えるかどうかが1行出る(KV なし=まだ使えません / あり=使えます)', async () => {
    const a = await call(new Request(BASE + '/'), {});
    ok(/アラートの通知: まだ使えません/.test(a.text), 'KV なし: ' + a.text);
    const b = await call(new Request(BASE + '/'), { ALERTS: new FakeKV() });
    ok(/アラートの通知: 使えます/.test(b.text), 'KV あり: ' + b.text);
    const c = await call(new Request(BASE + '/'), { ALERTS: 'これは KV ではなく文字の変数' });
    ok(/アラートの通知: まだ使えません/.test(c.text), '文字の変数を KV と見なさない');
  });
  await test('中継: GET 以外は今も 405「GET only」', async () => {
    const r = await call(new Request(BASE + '/?url=' + encodeURIComponent('https://stooq.com/q/'), { method: 'POST', body: 'x' }), {});
    eq(r.status, 405); eq(r.text, 'GET only');
    const d = await call(new Request(BASE + '/', { method: 'DELETE' }), {});
    eq(d.status, 405);
  });
  await test('中継: ALLOW に無い相手は今も 403、https 以外は 400、URL でなければ 400', async () => {
    resetNet();
    const r = await call(new Request(BASE + '/?url=' + encodeURIComponent('https://example.com/a')), {});
    eq(r.status, 403); eq(r.text, 'host not allowed: example.com');
    const h = await call(new Request(BASE + '/?url=' + encodeURIComponent('http://stooq.com/a')), {});
    eq(h.status, 400); eq(h.text, 'https only');
    const b = await call(new Request(BASE + '/?url=nope'), {});
    eq(b.status, 400); eq(b.text, 'bad url');
    eq(net.total, 0, '外へは出ていない');
  });
  await test('中継: ALLOW の相手はそのまま返す。転送先が ALLOW の外なら 403', async () => {
    resetNet();
    net.relay = u => u.hostname === 'stooq.com'
      ? new Response('hello', { status: 200, headers: { 'content-type': 'text/csv' } })
      : new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } });
    const r = await call(new Request(BASE + '/?url=' + encodeURIComponent('https://stooq.com/q/d/l/?s=7203.jp')), {});
    eq(r.status, 200); eq(r.text, 'hello');
    eq(r.res.headers.get('content-type'), 'text/csv');
    eq(r.res.headers.get('cache-control'), 'no-store');
    eq(net.relayCalls[0].init.redirect, 'manual');
    eq(net.relayCalls[0].init.method, 'GET');
    const x = await call(new Request(BASE + '/?url=' + encodeURIComponent('https://news.google.com/rss')), {});
    eq(x.status, 403); eq(x.text, 'redirect not allowed: evil.example');
  });
  await test('中継: OPTIONS は 204。許可するメソッドに POST が加わっている', async () => {
    const r = await call(new Request(BASE + '/push/sub', { method: 'OPTIONS', headers: { Origin: 'https://user.github.io' } }), {});
    eq(r.status, 204);
    eq(r.res.headers.get('access-control-allow-methods'), 'GET,POST,OPTIONS');
    eq(r.res.headers.get('access-control-allow-origin'), 'https://user.github.io');
    eq(r.res.headers.get('access-control-allow-headers'), 'Content-Type');
  });

  /* ================= /push/... の受け答え ================= */
  await test('通知: KV をつないでいなければ、どの窓口も 501 no-kv', async () => {
    for (const env of [{}, undefined, { ALERTS: 'text' }]) {
      const a = await call(new Request(BASE + '/push/key'), env);
      eq(a.status, 501); same(a.j, { ok: false, error: 'no-kv' });
      eq(a.res.headers.get('content-type'), 'application/json; charset=utf-8');
      const b = await call(post('sub', {}), env);
      eq(b.status, 501); same(b.j, { ok: false, error: 'no-kv' });
      const c = await call(new Request(BASE + '/push/nothing'), env);
      eq(c.status, 501);
    }
  });
  await test('通知: KV が無いときの見回りは、何もせずに終わる', async () => {
    resetNet();
    await cron({});
    await cron(undefined);
    eq(net.total, 0);
  });

  const kv = new FakeKV();
  const env = { ALERTS: kv };
  let vapidKey = '';
  await test('通知: /push/key は 65 バイトの公開鍵を返し、2度目も同じ', async () => {
    const a = await call(new Request(BASE + '/push/key', { headers: { Origin: 'https://user.github.io' } }), env);
    eq(a.status, 200); eq(a.j.ok, true); eq(a.j.ver, 2);
    const raw = Buffer.from(a.j.key, 'base64url');
    eq(raw.length, 65); eq(raw[0], 4, '圧縮なしの印');
    ok(!/[+/=]/.test(a.j.key), 'base64url');
    eq(a.res.headers.get('content-type'), 'application/json; charset=utf-8');
    eq(a.res.headers.get('access-control-allow-origin'), 'https://user.github.io');
    eq(a.res.headers.get('access-control-allow-methods'), 'GET,POST,OPTIONS');
    const b = await call(new Request(BASE + '/push/key'), env);
    eq(b.j.key, a.j.key, '2度目');
    const stored = kv.peek('vapid');
    eq(stored.pub, a.j.key); ok(stored.jwk && stored.jwk.d && stored.jwk.crv === 'P-256', 'KV の vapid');
    vapidKey = a.j.key;
  });
  await test('通知: 知らない道は 404 not-found、メソッド違いは 405、壊れた本文は 400、64KB 超は 413', async () => {
    const a = await call(new Request(BASE + '/push/nothing'), env);
    eq(a.status, 404); same(a.j, { ok: false, error: 'not-found' });
    const a2 = await call(post('nothing', {}), env);
    eq(a2.status, 404);
    const b = await call(new Request(BASE + '/push/sub'), env);
    eq(b.status, 405); eq(b.j.ok, false);
    const b2 = await call(post('key', {}), env);
    eq(b2.status, 405);
    const c = await call(post('sub', '{こわれた'), env);
    eq(c.status, 400); same(c.j, { ok: false, error: 'bad-json' });
    const d = await call(post('sub', JSON.stringify({ pad: 'x'.repeat(70 * 1024) })), env);
    eq(d.status, 413); eq(d.j.ok, false);
    const e = await call(post('status', JSON.stringify({ endpoint: EP(1), pad: 'x'.repeat(60 * 1024) })), env);
    eq(e.status, 200, '64KB 以内は通る');
  });
  await test('通知: あて先が通知サービス以外なら 400 bad-endpoint(任意の相手へ POST させない)', async () => {
    const rcv = receiver();
    const bad = [
      'https://evil.example/push', 'http://fcm.googleapis.com/fcm/send/x', 'https://fcm.googleapis.com.evil.example/x',
      'https://fcm.googleapis.com:8443/x', 'https://user:pw@fcm.googleapis.com/x', 'https://evilpush.apple.com/x',
      'https://push.apple.com.evil.example/x', 'https://notify.windows.com/x', 'ftp://web.push.apple.com/x', '', 'x'
    ];
    for (const ep of bad) {
      const r = await call(post('sub', { sub: rcv.sub(ep), alerts: [], app: APP }), env);
      eq(r.status, 400, ep); same(r.j, { ok: false, error: 'bad-endpoint' }, ep);
    }
    const none = await call(post('sub', { alerts: [] }), env);
    eq(none.status, 400);
    eq(kv.subKeys().length, 0, '何も登録されていない');
    for (const ep of [
      'https://fcm.googleapis.com/fcm/send/abc', 'https://updates.push.services.mozilla.com/wpush/v2/abc',
      'https://web.push.apple.com/abc', 'https://wns2-by3p.notify.windows.com/w/?token=abc'
    ]) ok(T.pushEndpoint(ep), ep);
  });
  await test('通知: 鍵の形がおかしい登録は 400 bad-keys', async () => {
    const rcv = receiver();
    const s = rcv.sub(EP('k'));
    const r1 = await call(post('sub', { sub: { endpoint: s.endpoint, keys: { p256dh: 'AAAA', auth: s.keys.auth } }, alerts: [] }), env);
    eq(r1.status, 400); same(r1.j, { ok: false, error: 'bad-keys' });
    const r2 = await call(post('sub', { sub: { endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh } }, alerts: [] }), env);
    eq(r2.status, 400);
    const r3 = await call(post('sub', { sub: { endpoint: s.endpoint }, alerts: [] }), env);
    eq(r3.status, 400);
  });
  await test('通知: 登録。知らない種類・おかしな銘柄・重なった id は落とし、60件で打ち切る', async () => {
    const rcv = receiver();
    const alerts = [
      alertOf(1, '7203.T', 'gc', null, 'トヨタ'),
      alertOf(2, '^N225', 'rsiHi', 70),
      alertOf(3, 'USDJPY=X', 'below', 150.5),
      alertOf(4, 'BRK-B', 'dvUp', null, '  バーク\nシャー\t B  '),
      alertOf(5, '7203.T', 'unknown'),                 /* 知らない種類 */
      alertOf(6, '7203.T', 'constructor'),             /* オブジェクトがもともと持つ名前 */
      alertOf(7, 'BAD SYM', 'gc'),                     /* 空白入り */
      alertOf(8, '../../etc/passwd', 'gc'),
      alertOf(9, 'A'.repeat(21), 'gc'),                /* 長すぎ */
      { id: 10, kind: 'gc' },                          /* 銘柄なし */
      alertOf(1, '6758.T', 'dc'),                      /* id が重なっている */
      { id: 'x', y: '6758.T', kind: 'dc' },            /* id が数字でない */
      Object.assign(alertOf(11, '6758.T', 'dc'), { on: false }),   /* 止めてある */
      null, 'x', 42
    ];
    const r = await call(post('sub', { sub: rcv.sub(EP('v')), alerts, app: APP }), env);
    eq(r.status, 200); same(r.j, { ok: true, n: 4 });
    const key = await T.subKey(EP('v'));
    ok(/^sub:[0-9a-f]{32}$/.test(key), key);
    eq(key, 'sub:' + nodeCrypto.createHash('sha256').update(EP('v')).digest('hex').slice(0, 32), 'SHA-256 の先頭32文字');
    const rec = kv.peek(key);
    same(rec.alerts.map(a => a.id), [1, 2, 3, 4]);
    same(rec.alerts[0], { id: 1, code: '7203.T', y: '7203.T', name: 'トヨタ', kind: 'gc', v: null });
    eq(rec.alerts[2].v, 150.5);
    eq(rec.alerts[3].name, 'バーク シャー B', '名前の改行やタブは空白に');
    eq(rec.app, APP); eq(rec.at, clock); same(rec.state, {});
    same(Object.keys(rec).sort(), ['alerts', 'app', 'at', 'state', 'sub']);
    eq(rec.sub.endpoint, EP('v'));

    const many = [];
    for (let i = 0; i < 70; i++) many.push(alertOf(100 + i, 'S' + i, 'above', 1));
    const r2 = await call(post('sub', { sub: rcv.sub(EP('v')), alerts: many, app: 'javascript:alert(1)' }), env);
    same(r2.j, { ok: true, n: 60 });
    eq(kv.peek(key).app, '', 'https/http 以外の app は捨てる');
    await call(post('unsub', { endpoint: EP('v') }), env);
  });
  await test('通知: /push/status と /push/unsub', async () => {
    const rcv = receiver();
    const before = await call(post('status', { endpoint: EP('s') }), env);
    same(before.j, { ok: true, registered: false, n: 0, cron: null });
    await register(env, rcv, EP('s'), [alertOf(1, '7203.T', 'gc'), alertOf(2, '7203.T', 'dc')]);
    const mid = await call(post('status', { endpoint: EP('s') }), env);
    same(mid.j, { ok: true, registered: true, n: 2, cron: null });
    const bad = await call(post('status', {}), env);
    eq(bad.status, 400); same(bad.j, { ok: false, error: 'bad-endpoint' });
    const un = await call(post('unsub', { endpoint: EP('s') }), env);
    eq(un.status, 200); same(un.j, { ok: true });
    const after = await call(post('status', { endpoint: EP('s') }), env);
    eq(after.j.registered, false); eq(after.j.n, 0);
    eq(kv.subKeys().length, 0);
    const again = await call(post('unsub', { endpoint: EP('s') }), env);
    same(again.j, { ok: true }, '無い登録の解除も ok');
  });
  await test('通知: 6台目を登録すると、いちばん古い登録(at)が外れる', async () => {
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const keys = [];
    for (let i = 1; i <= 5; i++) { clock += 1000; keys.push(await register(e, rcv, EP(i), [alertOf(i, '7203.T', 'gc')])); }
    eq(k.subKeys().length, 5);
    clock += 1000;
    await register(e, rcv, EP(1), [alertOf(1, '7203.T', 'gc')]);        /* 1台目を登録し直す(新しくなる) */
    eq(k.subKeys().length, 5, '登録し直しでは誰も外れない');
    clock += 1000;
    const k6 = await register(e, rcv, EP(6), [alertOf(6, '7203.T', 'gc')]);
    const left = k.subKeys();
    eq(left.length, 5, '5台のまま');
    ok(left.includes(k6), '6台目は入っている');
    ok(left.includes(keys[0]), '登録し直した1台目は残る');
    ok(!left.includes(keys[1]), 'いちばん古い2台目が外れる');
  });

  /* ================= VAPID ================= */
  const verifyJwt = async (jwt, keyB64) => {
    const parts = jwt.split('.');
    eq(parts.length, 3, 'JWT は3つの部分');
    const pub = await crypto.subtle.importKey('raw', Buffer.from(keyB64, 'base64url'),
      { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
    const sig = Buffer.from(parts[2], 'base64url');
    eq(sig.length, 64, '署名は r と s を並べた 64 バイト');
    const good = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, sig, Buffer.from(parts[0] + '.' + parts[1]));
    ok(good, '署名が公開鍵で確かめられない');
    return {
      head: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')),
      claims: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    };
  };
  await test('VAPID: JWT の署名が /push/key の公開鍵で確かめられ、aud・exp・sub が決めたとおり', async () => {
    const v = await T.vapidKeys(kv);
    eq(v.pub, vapidKey);
    const key = await T.vapidSign(v.jwk);
    const now = clock;
    const a = await verifyJwt(await T.vapidJwt(key, 'https://updates.push.services.mozilla.com/wpush/v2/abc?x=1', APP, now), vapidKey);
    same(a.head, { typ: 'JWT', alg: 'ES256' });
    eq(a.claims.aud, 'https://updates.push.services.mozilla.com');
    eq(a.claims.exp, Math.floor(now / 1000) + 12 * 3600, '期限は12時間後');
    eq(a.claims.sub, APP);
    same(Object.keys(a.claims).sort(), ['aud', 'exp', 'sub']);
    const b = await verifyJwt(await T.vapidJwt(key, EP(1), 'http://localhost:8080/', now), vapidKey);
    eq(b.claims.aud, 'https://fcm.googleapis.com');
    eq(b.claims.sub, 'mailto:alerts@example.com', 'https でない app は使わない');
    const c = await verifyJwt(await T.vapidJwt(key, EP(1), '', now), vapidKey);
    eq(c.claims.sub, 'mailto:alerts@example.com');
    /* 別の鍵では通らないこと(確かめ方そのものの確認) */
    const other = b64u(nodeCrypto.createECDH('prime256v1').generateKeys());
    let threw = false;
    try { await verifyJwt(await T.vapidJwt(key, EP(1), APP, now), other); } catch (e) { threw = true; }
    ok(threw, '別の公開鍵でも通ってしまう');
  });

  /* ================= aes128gcm ================= */
  await test('暗号化: RFC 8291 の付録 A の見本と、1バイトも違わない', async () => {
    const asPub = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
    const p = Buffer.from(asPub, 'base64url');
    const jwk = { kty: 'EC', crv: 'P-256', x: b64u(p.subarray(1, 33)), y: b64u(p.subarray(33, 65)), d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw' };
    const keyPair = {
      privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
      publicKey: await crypto.subtle.importKey('raw', p, { name: 'ECDH', namedCurve: 'P-256' }, true, [])
    };
    const out = await T.encryptPayload(
      { keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' } },
      'When I grow up, I want to be a watermelon',
      { salt: new Uint8Array(Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url')), keyPair });
    eq(b64u(out),
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_' +
      'yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });
  await test('暗号化: 受け取る側の別の実装で解くと元の文に戻る。ヘッダは salt 16・rs 4096・鍵 65', async () => {
    const rcv = receiver();
    const text = JSON.stringify({ t: '株価アラート', b: 'トヨタ: ゴールデンクロス — ゴールデンクロスが出ました', tag: 'a1', url: APP });
    const a = await T.encryptPayload(rcv.sub(EP(1)), text);
    ok(a instanceof Uint8Array, 'Uint8Array');
    const got = openPush(a, rcv);
    eq(got.text, text);
    eq(got.salt.length, 16); eq(got.rs, 4096); eq(got.idlen, 65); eq(got.asPub[0], 4);
    eq(a.length, 16 + 4 + 1 + 65 + Buffer.byteLength(text) + 1 + 16, 'ヘッダ86 + 本文 + 区切り1 + タグ16');
    ok(got.sealedLen <= 4096, '1レコードに収まる');
    /* 毎回、新しい salt と使い捨ての鍵 */
    const b = await T.encryptPayload(rcv.sub(EP(1)), text);
    ok(!Buffer.from(a.subarray(0, 16)).equals(Buffer.from(b.subarray(0, 16))), 'salt が同じ');
    ok(!Buffer.from(a.subarray(21, 86)).equals(Buffer.from(b.subarray(21, 86))), '使い捨ての鍵が同じ');
    eq(openPush(b, rcv).text, text);
    /* 別の端末では解けない */
    let threw = false;
    try { openPush(a, receiver()); } catch (e) { threw = true; }
    ok(threw, '別の端末でも解けてしまう');
    /* 大きすぎる中身は送らない */
    let big = false;
    try { await T.encryptPayload(rcv.sub(EP(1)), 'x'.repeat(4000)); } catch (e) { big = true; }
    ok(big, '4096 バイトを超える本文を作ってしまう');
  });

  /* ================= /push/test ================= */
  await test('通知: /push/test は、登録が無ければ 404、あれば今すぐ1通送って 200', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const key0 = (await call(new Request(BASE + '/push/key'), e)).j.key;
    const none = await call(post('test', { endpoint: EP('t') }), e);
    eq(none.status, 404); same(none.j, { ok: false, error: 'not-registered' });
    eq(net.pushCalls.length, 0);
    await register(e, rcv, EP('t'), [alertOf(1, '7203.T', 'gc')]);
    const r = await call(post('test', { endpoint: EP('t') }), e);
    eq(r.status, 200); same(r.j, { ok: true, status: 201 });
    eq(net.pushCalls.length, 1);
    const c = net.pushCalls[0];
    eq(c.url, EP('t')); eq(c.init.method, 'POST'); eq(c.init.redirect, 'manual');
    eq(c.headers.get('content-encoding'), 'aes128gcm');
    eq(c.headers.get('content-type'), 'application/octet-stream');
    eq(c.headers.get('ttl'), '43200');
    eq(c.headers.get('urgency'), 'high');
    const m = /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(c.headers.get('authorization'));
    ok(m, 'Authorization の形: ' + c.headers.get('authorization'));
    eq(m[2], key0, 'k は /push/key と同じ');
    const jwt = await verifyJwt(m[1], key0);
    eq(jwt.claims.aud, 'https://fcm.googleapis.com'); eq(jwt.claims.sub, APP);
    ok(jwt.claims.exp - Math.floor(clock / 1000) <= 12 * 3600 && jwt.claims.exp > Math.floor(clock / 1000), 'exp');
    same(JSON.parse(openPush(c.body, rcv).text),
      { t: '株価アラート', b: 'テストの通知です。この端末に届いています。', tag: 'test', url: APP });
  });
  await test('通知: /push/test で通知サービスに断られたら 502「push <番号>」。410 なら登録も消す', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    await register(e, rcv, EP('t'), []);
    net.pushStatus = 403;
    const a = await call(post('test', { endpoint: EP('t') }), e);
    eq(a.status, 502); same(a.j, { ok: false, error: 'push 403' });
    eq(k.subKeys().length, 1, '403 では消さない');
    net.pushStatus = 0;
    const z = await call(post('test', { endpoint: EP('t') }), e);
    eq(z.status, 502); same(z.j, { ok: false, error: 'push 0' });
    net.pushStatus = 410;
    const b = await call(post('test', { endpoint: EP('t') }), e);
    eq(b.status, 502); same(b.j, { ok: false, error: 'push 410' });
    eq(k.subKeys().length, 0, '410 で消す');
  });

  /* ================= 自分のページ専用(ALLOW_ORIGIN) ================= */
  await test('ALLOW_ORIGIN を書いた場合: /push/ も中継と同じく、ほかの生成元は 403', async () => {
    ok(SRC.includes("const ALLOW_ORIGIN = '';"), 'ALLOW_ORIGIN の行が見つかりません');
    const own = (await load(SRC.replace("const ALLOW_ORIGIN = '';", "const ALLOW_ORIGIN = 'https://me.github.io/repo/';"), 'worker-own')).default;
    const e = { ALERTS: new FakeKV() };
    const go = async (req) => { const res = await own.fetch(req, e, {}); return { status: res.status, text: await res.text(), res }; };
    const a = await go(new Request(BASE + '/push/key', { headers: { Origin: 'https://other.example' } }));
    eq(a.status, 403); eq(JSON.parse(a.text).ok, false);
    eq(a.res.headers.get('content-type'), 'application/json; charset=utf-8');
    const b = await go(new Request(BASE + '/push/key'));
    eq(b.status, 403, 'Origin なしも断る');
    const c = await go(post('status', { endpoint: EP(1) }, { Origin: 'https://other.example' }));
    eq(c.status, 403, 'POST も');
    const d = await go(new Request(BASE + '/push/key', { headers: { Origin: 'https://me.github.io' } }));
    eq(d.status, 200);
    eq(d.res.headers.get('access-control-allow-origin'), 'https://me.github.io');
    const f = await go(post('status', { endpoint: EP(1) }, { Origin: 'https://me.github.io' }));
    eq(f.status, 200);
    const root = await go(new Request(BASE + '/'));
    eq(root.status, 200, '動作確認の画面は Origin なしでも出る');
    const relay = await go(new Request(BASE + '/?url=' + encodeURIComponent('https://stooq.com/a'), { headers: { Origin: 'https://other.example' } }));
    eq(relay.status, 403); eq(relay.text, 'origin not allowed');
  });

  /* ================= 指標と判定 ================= */
  const last = a => a[a.length - 1];
  await test('指標: SMA と RSI がツールの自己テストと同じ値', async () => {
    same(T.sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
    same(T.sma([1, null, 3, 4, 5], 2), [null, null, null, 3.5, 4.5]);
    const up = Array.from({ length: 20 }, (_, i) => i + 1);
    ok(Math.abs(last(T.rsi(up, 14)) - 100) < 1e-9, '上昇一辺倒なら 100');
    ok(Math.abs(last(T.rsi(up.slice().reverse(), 14)) - 0) < 1e-9, '下落一辺倒なら 0');
    ok(Math.abs(last(T.rsi(new Array(40).fill(100), 14)) - 50) < 1e-9, '動かなければ 50');
    eq(T.rsi(up, 14)[13], null, '14本そろうまでは値なし');
    /* ワイルダーの平滑を手で計算した値: 上げ1・下げ1を交互に */
    const zig = [10]; for (let i = 1; i <= 15; i++) zig.push(zig[i - 1] + (i % 2 ? 1 : -1));
    ok(Math.abs(T.rsi(zig, 14)[14] - 50) < 1e-9, '上げ下げ同じなら最初の値は 50');
  });
  const GC = new Array(20).fill(100).concat(new Array(5).fill(99), [110]);
  const DC = new Array(20).fill(100).concat(new Array(5).fill(101), [90]);
  await test('判定: ゴールデンクロス / デッドクロスは「いちばん新しい足で抜けた」ときだけ', async () => {
    const g = rowOf(T, GC), d = rowOf(T, DC);
    same(g.cross, { dir: 1, ago: 0 }); same(d.cross, { dir: -1, ago: 0 });
    eq(T.judge({ kind: 'gc' }, g), 'ゴールデンクロスが出ました');
    eq(T.judge({ kind: 'dc' }, g), null);
    eq(T.judge({ kind: 'dc' }, d), 'デッドクロスが出ました');
    eq(T.judge({ kind: 'gc' }, d), null);
    /* 1本たつと「1本前に抜けた」になり、もう鳴らない */
    const g2 = rowOf(T, GC.concat([110]));
    same(g2.cross, { dir: 1, ago: 1 });
    eq(T.judge({ kind: 'gc' }, g2), null);
    /* MA25 がまだ計算できない長さでは鳴らない */
    eq(T.judge({ kind: 'gc' }, rowOf(T, GC.slice(6))), null);
  });
  await test('判定: RSI が しきい値以上 / 以下', async () => {
    const up = rowOf(T, Array.from({ length: 30 }, (_, i) => 100 + i));
    const dn = rowOf(T, Array.from({ length: 30 }, (_, i) => 200 - i));
    eq(up.rsi, 100); eq(dn.rsi, 0);
    eq(T.judge({ kind: 'rsiHi', v: 70 }, up), 'RSI 100(70以上)');
    eq(T.judge({ kind: 'rsiHi', v: 100 }, up), 'RSI 100(100以上)', 'ちょうども含む');
    eq(T.judge({ kind: 'rsiLo', v: 30 }, up), null);
    eq(T.judge({ kind: 'rsiLo', v: 30 }, dn), 'RSI 0(30以下)');
    eq(T.judge({ kind: 'rsiHi', v: 70 }, dn), null);
    eq(T.judge({ kind: 'rsiHi', v: null }, up), null, 'しきい値が無ければ鳴らない');
    eq(T.judge({ kind: 'rsiHi', v: 70 }, rowOf(T, [1, 2, 3])), null, 'RSI がまだ無ければ鳴らない');
  });
  await test('判定: 価格が しきい値以上 / 以下', async () => {
    const r = rowOf(T, new Array(5).fill(900).concat([1234.5]));
    eq(r.price, 1234.5);
    eq(T.judge({ kind: 'above', v: 1200 }, r), '¥1,234.5(1200以上)');
    eq(T.judge({ kind: 'above', v: 1234.5 }, r), '¥1,234.5(1234.5以上)', 'ちょうども含む');
    eq(T.judge({ kind: 'above', v: 1235 }, r), null);
    eq(T.judge({ kind: 'below', v: 1300 }, r), '¥1,234.5(1300以下)');
    eq(T.judge({ kind: 'below', v: 1200 }, r), null);
    eq(T.judge({ kind: 'above', v: null }, r), null);
    eq(T.judge({ kind: 'above', v: '1200' }, r), null, '数字でないしきい値では鳴らない');
    eq(T.judge({ kind: 'nothing', v: 1 }, r), null);
    eq(T.fmtPx(1234567, 'JPY'), '¥1,234,567'); eq(T.fmtPx(187.456, 'USD'), '$187.46'); eq(T.fmtPx(0.012345, 'EUR'), '0.0123');
  });
  const BOX = [[100, 95, 98], [99, 96, 97], [98, 94, 95], [99, 95, 96], [97, 95, 96], [98, 96, 97], [99, 96, 99],
               [104, 99, 103], [103, 100, 101], [102, 101, 101], [103, 101, 102], [102, 100.5, 101]];
  await test('判定: ダーバスの箱。上限100/下限94 を7本目で上に抜け、次の箱(104/100)が11本目に決まる', async () => {
    const D = T.darvas(BOX.map(r => r[0]), BOX.map(r => r[1]), BOX.map(r => r[2]), 3);
    eq(D.boxes.length, 2);
    same(D.boxes[0], { top: 100, topI: 0, bot: 94, botI: 2, setI: 5, end: 7, out: 1 });
    same(D.boxes[1], { top: 104, topI: 7, bot: 100, botI: 8, setI: 11, end: -1, out: 0 });
    eq(D.cur, null);
    const open = rowOf(T, BOX);
    eq(open.dv, null);
    eq(T.judge({ kind: 'dvUp' }, open), null); eq(T.judge({ kind: 'dvDn' }, open), null);
    /* 抜けた足(7本目)が最新なら上抜け */
    const at7 = rowOf(T, BOX.slice(0, 8));
    same(at7.dv, { dir: 1, top: 100, bot: 94 });
    ok(T.judge({ kind: 'dvUp' }, at7), '7本目で dvUp');
  });
  await test('判定: 箱を終値で割れば dvDn、超えれば dvUp、中にいればどちらも鳴らない', async () => {
    const dn = rowOf(T, BOX.concat([[101, 98, 99]]));
    same(dn.dv, { dir: -1, top: 104, bot: 100 });
    eq(T.judge({ kind: 'dvDn' }, dn), '¥99(箱の下限 ¥100 を終値で割りました)');
    eq(T.judge({ kind: 'dvUp' }, dn), null);
    const up = rowOf(T, BOX.concat([[106, 103, 105]]));
    same(up.dv, { dir: 1, top: 104, bot: 100 });
    eq(T.judge({ kind: 'dvUp' }, up), '¥105(箱の上限 ¥104 を終値で超えました)');
    eq(T.judge({ kind: 'dvDn' }, up), null);
    const mid = rowOf(T, BOX.concat([[103, 101, 102]]));
    eq(mid.dv, null);
    eq(T.judge({ kind: 'dvUp' }, mid), null); eq(T.judge({ kind: 'dvDn' }, mid), null);
    /* 抜けた次の足では、もう鳴らない(最新の足で抜けたときだけ) */
    const later = rowOf(T, BOX.concat([[101, 98, 99], [99, 97, 98]]));
    eq(T.judge({ kind: 'dvDn' }, later), null);
  });
  await test('通知の文: 「名前: 種類 — 理由」。種類の名前はツールの表示からかっこを除いたもの', async () => {
    const p = T.payloadFor({ id: 123, code: '7203.T', y: '7203.T', name: 'トヨタ', kind: 'gc', v: null }, 'ゴールデンクロスが出ました', APP);
    same(p, { t: '株価アラート', b: 'トヨタ: ゴールデンクロス — ゴールデンクロスが出ました', tag: 'a123', url: APP });
    same(Object.keys(p), ['t', 'b', 'tag', 'url']);
    const q = T.payloadFor({ id: 5, code: '7203', y: '7203.T', name: '', kind: 'dvDn', v: null }, 'x', APP);
    eq(q.b, '7203: ダーバスの箱を下に割れたら — x', '名前が無ければコード');
    const labels = { gc: 'ゴールデンクロス', dc: 'デッドクロス', rsiHi: 'RSIが上に抜けたら', rsiLo: 'RSIが下に抜けたら',
                     above: '価格が上に抜けたら', below: '価格が下に抜けたら', dvUp: 'ダーバスの箱を上に抜けたら', dvDn: 'ダーバスの箱を下に割れたら' };
    for (const kind of Object.keys(labels)) {
      eq(T.payloadFor({ id: 1, y: 'X', kind }, 'w', '').b, 'X: ' + labels[kind] + ' — w', kind);
    }
  });

  /* ================= Yahoo の応答の読み方 ================= */
  await test('Yahoo: 4本値のどれかが空の足は飛ばす(ツールと同じ)', async () => {
    const j = yahooJson([100, null, 102, 103, 104]);
    const q = j.chart.result[0].indicators.quote[0];
    q.close[2] = null;                 /* 終値だけ空 */
    q.open[3] = null;                  /* 始値だけ空 */
    const P = T.parseYahoo(j, '7203.T');
    same(P.bars.map(b => b.c), [100, 104]);
    same(P.bars.map(b => b.k), [dayOf(0), dayOf(4)]);
    eq(P.day, dayOf(4)); eq(P.currency, 'JPY');
    eq(T.parseYahoo(yahooJson([100, null, null]), 'X'), null, '2本に満たなければ使わない');
    eq(T.parseYahoo({ chart: { result: null, error: { code: 'Not Found' } } }, 'X'), null);
    eq(T.parseYahoo(null, 'X'), null); eq(T.parseYahoo({}, 'X'), null);
    const noCur = yahooJson([1, 2]); delete noCur.chart.result[0].meta.currency;
    eq(T.parseYahoo(noCur, '7203.T').currency, 'JPY'); eq(T.parseYahoo(noCur, 'AAPL').currency, 'USD');
  });
  await test('Yahoo: 同じ日付の行が2つ続いたら、あとの行だけを足にする(場中に、今日の分が2行で返ることがある)', async () => {
    const j = yahooJson([100, 101, 102, 103]);
    const r = j.chart.result[0], q = r.indicators.quote[0];
    /* 4本目を、3本目と同じ日の2時間あとにする */
    r.timestamp[3] = r.timestamp[2] + 7200;
    const P = T.parseYahoo(j, 'X');
    eq(P.bars.length, 3, '同じ日の足が2本');
    eq(P.bars[2].c, q.close[3], 'あとの行を使う');
    eq(P.bars[2].t, r.timestamp[3]);
    eq(P.bars[1].c, q.close[1], '前の日の足はそのまま');
    eq(P.day, P.bars[2].k);
  });
  await test('Yahoo: 足の日付は、時刻そのままではなく取引所の時差(gmtoffset)で読む', async () => {
    eq(T.dayKey(Date.UTC(2026, 11, 14, 0, 0, 0) / 1000, 32400), '20261214', '東京 09:00');
    eq(T.dayKey(Date.UTC(2026, 11, 13, 23, 0, 0) / 1000, 39600), '20261214', 'シドニー: UTC ではまだ前の日');
    eq(T.dayKey(Date.UTC(2026, 11, 15, 1, 0, 0) / 1000, -18000), '20261214', 'ニューヨーク: UTC ではもう次の日');
    eq(T.dayKey(Date.UTC(2026, 0, 5, 14, 30, 0) / 1000, -18000), '20260105', '1桁の月日は 0 で埋める');
    const ts = [Date.UTC(2026, 11, 10, 23, 0, 0) / 1000, Date.UTC(2026, 11, 13, 23, 0, 0) / 1000];
    const P = T.parseYahoo(yahooJson([10, 11], { ts, meta: { gmtoffset: 39600, currency: 'AUD' } }), 'BHP.AX');
    same(P.bars.map(b => b.k), ['20261211', '20261214']); eq(P.day, '20261214'); eq(P.currency, 'AUD');
    /* 取引中の足は、取りにいくたびに時刻が変わる。日付は変わらない */
    const live = T.parseYahoo(yahooJson([10, 11], { ts: [T0, T0 + DAY + 4321] }), 'X');
    eq(live.day, dayOf(1));
  });
  await test('Yahoo: meta の最新の値を最後の足に足す(ツールの topUpLastBar と同じ)', async () => {
    /* まだ無い日の値 → 1本足す */
    const add = T.parseYahoo(yahooJson([100, 101, 102], { meta: {
      regularMarketTime: T0 + 3 * DAY + 3600, regularMarketPrice: 105, regularMarketOpen: 103,
      regularMarketDayHigh: 106, regularMarketDayLow: 102.5 } }), 'X');
    eq(add.bars.length, 4); eq(add.day, dayOf(3));
    const b = add.bars[3];
    same([b.o, b.h, b.l, b.c, b.k], [103, 106, 102.5, 105, dayOf(3)]);
    /* 同じ日の値で、終値が違う → 最後の足を直す */
    const upd = T.parseYahoo(yahooJson([100, 101, [103, 101, 102]], { meta: {
      regularMarketTime: T0 + 2 * DAY + 7200, regularMarketPrice: 104 } }), 'X');
    eq(upd.bars.length, 3);
    same([upd.bars[2].h, upd.bars[2].l, upd.bars[2].c], [104, 101, 104]);
    /* 同じ値なら何もしない */
    const sameP = T.parseYahoo(yahooJson([100, 101, [103, 101, 102]], { meta: {
      regularMarketTime: T0 + 2 * DAY + 7200, regularMarketPrice: 102, regularMarketDayHigh: 999 } }), 'X');
    eq(sameP.bars[2].h, 103);
    /* meta のほうが古い / 値が半分以下・1.5倍超(別物)→ 使わない */
    const old = T.parseYahoo(yahooJson([100, 101, 102], { meta: { regularMarketTime: T0 + DAY, regularMarketPrice: 90 } }), 'X');
    eq(old.bars.length, 3); eq(old.bars[2].c, 102);
    const odd = T.parseYahoo(yahooJson([100, 101, 102], { meta: { regularMarketTime: T0 + 3 * DAY, regularMarketPrice: 300 } }), 'X');
    eq(odd.bars.length, 3);
  });

  /* ================= 15分ごとの見回り ================= */
  /* 「7203.T が 1000 円以上」のアラートを1つ持つ登録を作る */
  const setup = async (alerts) => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const key = await register(e, rcv, EP('c'), alerts || [alertOf(11, '7203.T', 'above', 1000, 'トヨタ')]);
    return { k, e, rcv, key, state: () => k.peek(key).state };
  };
  const D30 = dayOf(30), D31 = dayOf(31);

  await test('見回り: 条件に当たると1度だけ通知する。中身・あて先・記録が決めたとおり', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    eq(net.yahooCalls.length, 1);
    const y = net.yahooCalls[0];
    eq(y.url.origin + y.url.pathname, 'https://query1.finance.yahoo.com/v8/finance/chart/7203.T');
    eq(y.url.searchParams.get('range'), '6mo'); eq(y.url.searchParams.get('interval'), '1d');
    eq(y.url.searchParams.get('includePrePost'), 'false'); eq(y.url.searchParams.get('events'), 'div,split');
    ok(/ta-relay/.test(y.init.headers['User-Agent']), '中継と同じ名乗り');
    eq(net.pushCalls.length, 1);
    const c = net.pushCalls[0];
    eq(c.url, EP('c'));
    eq(c.headers.get('ttl'), '43200'); eq(c.headers.get('urgency'), 'high');
    eq(c.headers.get('content-encoding'), 'aes128gcm'); eq(c.headers.get('content-type'), 'application/octet-stream');
    ok(/^vapid t=[^,]+, k=[A-Za-z0-9_-]+$/.test(c.headers.get('authorization')), 'Authorization');
    same(JSON.parse(openPush(c.body, s.rcv).text),
      { t: '株価アラート', b: 'トヨタ: 価格が上に抜けたら — ¥1,100(1000以上)', tag: 'a11', url: APP });
    same(s.state(), { 11: { hit: true, day: D30 } });
  });
  await test('見回り: 同じデータでもう一度回しても、何も送らない(足の時刻が変わっていても)', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    const ts = flat([1100]).chart.result[0].timestamp; ts[30] += 1800;       /* 取引中の足は時刻が動く */
    net.yahoo.set('7203.T', flat([1100], { ts }));
    clock += SLOT; await cron(s.e);
    net.yahoo.set('7203.T', flat([1150], { ts }));
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1);
    eq(net.yahooCalls.length, 3, '株価は毎回見ている');
    same(s.state(), { 11: { hit: true, day: D30 } });
  });
  await test('見回り: 条件が外れて、同じ日の足でまた当たっても送らない。日付が変わったら、また送る', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    eq(net.pushCalls.length, 1);
    net.yahoo.set('7203.T', flat([900]));                 /* 外れた */
    clock += SLOT; await cron(s.e);
    same(s.state(), { 11: { hit: false, day: D30 } }, '外れたら hit だけ戻す');
    net.yahoo.set('7203.T', flat([1100]));                /* 同じ日にまた当たった */
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1, '同じ日の足では鳴り直さない');
    same(s.state(), { 11: { hit: false, day: D30 } });
    net.yahoo.set('7203.T', flat([1100, 1100]));          /* 次の日の足 */
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 2, '日付が変われば、また送る');
    same(s.state(), { 11: { hit: true, day: D31 } });
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 2, 'そのあとは静か');
  });
  await test('見回り: 当たり続けている間は、日付が変わっても送り直さない', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    net.yahoo.set('7203.T', flat([1100, 1120]));
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1);
    same(s.state(), { 11: { hit: true, day: D30 } });
  });
  await test('見回り: Yahoo から取れなかった銘柄は、送らないし「外れた」扱いにもしない', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    const before = JSON.stringify(s.state());
    for (const broken of [500, 429, 302, 'throw', { chart: { result: null, error: { code: 'Not Found' } } }, yahooJson([900])]) {
      net.yahoo.set('7203.T', broken);
      clock += SLOT; await cron(s.e);
      eq(JSON.stringify(s.state()), before, '記録が変わった: ' + JSON.stringify(broken).slice(0, 30));
      const st = s.k.peek('cron');
      eq(st.syms, 0); eq(st.errs, 1); eq(st.sent, 0);
    }
    eq(net.pushCalls.length, 1);
    /* 取れるようになっても、同じ条件のままなら送り直さない */
    net.yahoo.set('7203.T', flat([1100]));
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1);
    /* まだ1度も当たっていないアラートも、取れない間は送らない */
    const t = await setup();
    net.yahoo.set('7203.T', 500);
    await cron(t.e);
    eq(net.pushCalls.length, 0); same(t.state(), {});
  });
  await test('見回り: 通知サービスが 410(または 404)を返したら、その登録を消す', async () => {
    for (const code of [410, 404]) {
      const s = await setup([alertOf(11, '7203.T', 'above', 1000), alertOf(12, '7203.T', 'above', 1050)]);
      net.yahoo.set('7203.T', flat([1100]));
      net.pushStatus = code;
      await cron(s.e);
      eq(s.k.peek(s.key), null, code + ' で消す');
      eq(net.pushCalls.length, 1, '消えた登録には続けて送らない');
      const st = s.k.peek('cron');
      eq(st.sent, 0);
      const status = await call(post('status', { endpoint: EP('c') }), s.e);
      eq(status.j.registered, false);
    }
  });
  await test('見回り: 通知サービスが 500 などで失敗したら、記録を付けずに次の回でもう一度送る', async () => {
    for (const code of [500, 429, 403, 0]) {
      const s = await setup();
      net.yahoo.set('7203.T', flat([1100]));
      net.pushStatus = code;
      await cron(s.e);
      eq(net.pushCalls.length, 1);
      same(s.state(), {}, code + ': 記録が付いている');
      ok(s.k.peek(s.key), '登録は残す');
      const st = s.k.peek('cron');
      eq(st.sent, 0); eq(st.errs, 1);
      net.pushStatus = 201;
      clock += SLOT; await cron(s.e);
      eq(net.pushCalls.length, 2, '次の回でもう一度');
      same(s.state(), { 11: { hit: true, day: D30 } });
      eq(s.k.peek('cron').sent, 1);
    }
  });
  await test('見回り: 終わるたびに KV の cron に記録を書く。/push/status で読める', async () => {
    const s = await setup([alertOf(11, '7203.T', 'above', 1000), alertOf(12, '6758.T', 'below', 100), alertOf(13, '9984.T', 'gc')]);
    net.yahoo.set('7203.T', flat([1100]));
    net.yahoo.set('6758.T', flat([950]));
    net.yahoo.set('9984.T', 500);
    clock += SLOT;
    await cron(s.e);
    same(s.k.peek('cron'), { at: clock, subs: 1, syms: 2, sent: 1, errs: 1 });
    const r = await call(post('status', { endpoint: EP('c') }), s.e);
    same(r.j, { ok: true, registered: true, n: 3, cron: { at: clock, subs: 1, syms: 2, sent: 1, errs: 1 } });
    /* 登録が1つも無くても書く */
    const k2 = new FakeKV();
    resetNet();
    await cron({ ALERTS: k2 });
    same(k2.peek('cron'), { at: clock, subs: 0, syms: 0, sent: 0, errs: 0 });
    eq(net.total, 0);
  });
  await test('見回り: 記録が変わらなかった登録は、KV に書き戻さない', async () => {
    const s = await setup();
    await call(new Request(BASE + '/push/key'), s.e);       /* 差出人の鍵は、登録の前に作られているのがふつう */
    net.yahoo.set('7203.T', flat([900]));
    const puts = [];
    const put = s.k.put.bind(s.k);
    s.k.put = async (key, v) => { puts.push(key); return put(key, v); };
    await cron(s.e);
    same(puts, ['cron']);
    net.yahoo.set('7203.T', flat([1100]));
    clock += SLOT; await cron(s.e);
    /* 通知を送る回は、送る前に「KV に書けるか」を cron に1度書いて確かめます */
    same(puts, ['cron', 'cron', s.key, 'cron']);
    clock += SLOT; await cron(s.e);
    same(puts, ['cron', 'cron', s.key, 'cron', 'cron']);
  });
  await test('見回り: KV に書けないときは、通知を送らない(送った記録が残らず、15分ごとに同じ通知を送り続けるのを防ぐ)', async () => {
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    const put = s.k.put.bind(s.k);
    let broken = true;
    s.k.put = async (key, v) => { if (broken) throw new Error('KV の書き込みの上限'); return put(key, v); };
    for (let i = 0; i < 3; i++) { await cron(s.e); clock += SLOT; }
    eq(net.pushCalls.length, 0, '書けないのに送った');
    same(s.state(), {}, '記録');
    /* 書けるようになったら、1度だけ送る */
    broken = false;
    await cron(s.e); clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1, '書けるようになったあと');
    same(s.state(), { 11: { hit: true, day: D30 } });
    eq(s.k.peek('cron').sent, 0, '2回目は送っていない');
  });
  await test('見回り・テスト通知: 送るときに差出人の鍵を作り直さない(KV から読めなければ、送らずに次の回へ)', async () => {
    const s = await setup();
    const had = s.k.peek('vapid');
    ok(had && had.pub, '登録の前に鍵がある');
    /* KV が「まだ無い」と答えた(書いた直後の、ほかの場所からの読み出し) */
    const get = s.k.get.bind(s.k);
    let hide = true;
    s.k.get = async (key, type) => (hide && key === 'vapid' ? null : get(key, type));
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    eq(net.pushCalls.length, 0, '鍵が読めないのに送った');
    same(s.k.peek('vapid'), had, '鍵を作り直した(登録ずみの端末に届かなくなる)');
    same(s.state(), {}, '送っていないのに記録を付けた');
    eq(s.k.peek('cron').errs, 1, '失敗に数える');
    const t = await call(post('test', { endpoint: EP('c') }), s.e);
    eq(t.status, 502); eq(t.j.error, 'push 0');
    same(s.k.peek('vapid'), had, 'テスト通知で鍵を作り直した');
    ok(s.k.peek(s.key), '登録は残す');
    /* 読めるようになれば、次の回で届く */
    hide = false;
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 1);
    ok(net.pushCalls[0].headers.get('authorization').endsWith('k=' + had.pub), '同じ鍵で送る');
  });
  await test('見回り: 同じ銘柄は1度しか取りにいかない。端末が複数でも、それぞれに1通ずつ', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, r1 = receiver(), r2 = receiver();
    await register(e, r1, EP('m1'), [alertOf(1, '7203.T', 'above', 1000, 'トヨタ'), alertOf(2, '7203.T', 'rsiLo', 0), alertOf(3, '7203.T', 'below', 100)]);
    clock += 1;
    await register(e, r2, 'https://web.push.apple.com/abc', [alertOf(1, '7203.T', 'above', 1050, 'トヨタ')], 'http://localhost:8080/');
    net.yahoo.set('7203.T', flat([1100]));
    await cron(e);
    eq(net.yahooCalls.length, 1);
    eq(net.pushCalls.length, 2);
    const fcm = net.pushCalls.find(c => c.url === EP('m1')), apple = net.pushCalls.find(c => c.url.includes('apple'));
    eq(JSON.parse(openPush(fcm.body, r1).text).b, 'トヨタ: 価格が上に抜けたら — ¥1,100(1000以上)');
    same(JSON.parse(openPush(apple.body, r2).text), { t: '株価アラート', b: 'トヨタ: 価格が上に抜けたら — ¥1,100(1050以上)', tag: 'a1', url: 'http://localhost:8080/' });
    const ja = await verifyJwt(/t=([^,]+)/.exec(apple.headers.get('authorization'))[1], k.peek('vapid').pub);
    eq(ja.claims.aud, 'https://web.push.apple.com'); eq(ja.claims.sub, 'mailto:alerts@example.com');
    same(k.peek('cron'), { at: clock, subs: 2, syms: 1, sent: 2, errs: 0 });
  });
  await test('通知: 登録し直すと、残っている id の記録だけを引き継ぐ(条件を変えた id は最初から)', async () => {
    const s = await setup([alertOf(1, '7203.T', 'above', 1000), alertOf(2, '7203.T', 'above', 1050), alertOf(3, '7203.T', 'below', 100)]);
    net.yahoo.set('7203.T', flat([1100]));
    await cron(s.e);
    same(s.state(), { 1: { hit: true, day: D30 }, 2: { hit: true, day: D30 } });
    clock += 5000;
    await register(s.e, s.rcv, EP('c'), [alertOf(2, '7203.T', 'above', 1050), alertOf(4, '7203.T', 'above', 1000)]);
    same(s.state(), { 2: { hit: true, day: D30 } }, '消えた 1 の記録は残さない');
    eq(s.k.peek(s.key).at, clock);
    /* 引き継いだ 2 は鳴らず、新しい 4 だけ鳴る */
    clock += SLOT; await cron(s.e);
    eq(net.pushCalls.length, 3);
    eq(JSON.parse(openPush(net.pushCalls[2].body, s.rcv).text).tag, 'a4');
    /* 同じ id でも、しきい値を変えたら記録は引き継がない */
    await register(s.e, s.rcv, EP('c'), [alertOf(2, '7203.T', 'above', 1080), alertOf(4, '7203.T', 'above', 1000)]);
    same(s.state(), { 4: { hit: true, day: D30 } });
  });
  await test('見回り: 見回りの途中で登録が消された・書き換えられたときは、そちらを優先する', async () => {
    /* 消された: 書き戻して復活させない */
    const s = await setup();
    net.yahoo.set('7203.T', flat([1100]));
    net.onYahoo = () => { s.k.m.delete(s.key); };
    await cron(s.e);
    eq(net.pushCalls.length, 1);
    eq(s.k.peek(s.key), null, '消された登録が復活している');
    /* 書き換えられた: 新しいアラートの並びを残し、今回の記録だけを写す */
    const t = await setup([alertOf(1, '7203.T', 'above', 1000), alertOf(2, '7203.T', 'above', 1050)]);
    net.yahoo.set('7203.T', flat([1100]));
    net.onYahoo = () => {
      const rec = t.k.peek(t.key);
      rec.alerts = [alertOf(2, '7203.T', 'above', 1050), alertOf(9, '6758.T', 'gc')];
      rec.at = rec.at + 1; rec.state = {};
      t.k.m.set(t.key, JSON.stringify(rec));
    };
    await cron(t.e);
    const rec = t.k.peek(t.key);
    same(rec.alerts.map(a => a.id), [2, 9], '新しい並びが残る');
    same(rec.state, { 2: { hit: true, day: D30 } });
  });
  await test('見回り: 銘柄が20を超えても、1回に取りにいくのは20まで。次の回で残りを回る', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const alerts = [];
    for (let i = 1; i <= 30; i++) alerts.push(alertOf(i, 'S' + String(i).padStart(2, '0'), 'above', 1e9));
    await register(e, rcv, EP('many'), alerts);
    net.yahooAny = flat([1100]);
    const t = Math.floor(clock / SLOT) * SLOT;
    await cron(e, t);
    const first = net.yahooCalls.map(c => c.sym);
    ok(first.length <= 20, '1回で ' + first.length + ' 銘柄');
    eq(new Set(first).size, first.length, '同じ銘柄を2度取っていない');
    net.yahooCalls = [];
    await cron(e, t + SLOT);
    const second = net.yahooCalls.map(c => c.sym);
    ok(second.length <= 20, '2回目に ' + second.length + ' 銘柄');
    eq(new Set(first.concat(second)).size, 30, '2回で全部');
    net.yahooCalls = [];
    await cron(e, t + 2 * SLOT);
    same(net.yahooCalls.map(c => c.sym), first, '3回目は1回目と同じ組');
    /* 20以下なら全部。ただし、取りにいく順は1回ごとに1つずつずらす */
    const three = n => T.pickSymbols(['a', 'b', 'c'], n * SLOT).join('');
    same([three(0), three(1), three(2), three(3)], ['abc', 'bca', 'cab', 'abc'], '20以下のとき');
    same(T.pickSymbols([], t), []);
    eq(net.pushCalls.length, 0);
  });
  await test('見回り: 1回の実行で使う通信と KV の読み書きは、合わせて50回以内。送る通知は20通まで', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k };
    const rcvs = [];
    /* 5台 × 12アラート = 60通ぶん、25銘柄。ぜんぶ当たる条件 */
    for (let d = 0; d < 5; d++) {
      const rcv = receiver(); rcvs.push(rcv);
      const alerts = [];
      for (let i = 0; i < 12; i++) alerts.push(alertOf(d * 100 + i, 'S' + String((d * 12 + i) % 25).padStart(2, '0'), 'above', 1));
      clock += 1;
      await register(e, rcv, EP('b' + d), alerts);
    }
    net.yahooAny = flat([1100]);
    const seen = new Set();
    let runs = 0, worst = 0, t = Math.floor(clock / SLOT) * SLOT;
    while (seen.size < 60 && runs < 40) {
      runs++; t += SLOT; clock = t + 5;
      const kv0 = k.ops, net0 = net.total, push0 = net.pushCalls.length, y0 = net.yahooCalls.length;
      await cron(e, t);
      const used = (k.ops - kv0) + (net.total - net0);
      worst = Math.max(worst, used);
      ok(used <= 50, runs + ' 回目に ' + used + ' 回使った');
      ok(net.yahooCalls.length - y0 <= 20, 'Yahoo は20まで');
      ok(net.pushCalls.length - push0 <= 20, '通知は20通まで');
      for (const c of net.pushCalls.slice(push0)) {
        const d = Number(/device-b(\d)/.exec(c.url)[1]);
        const id = c.url + ' ' + JSON.parse(openPush(c.body, rcvs[d]).text).tag;
        ok(!seen.has(id), '同じ通知を2度送った: ' + id);
        seen.add(id);
      }
    }
    eq(seen.size, 60, runs + ' 回まわしても ' + seen.size + ' 通しか届いていない');
    ok(worst > 30, '上限に近いところまで試せていない(' + worst + ' 回)');
  });
  await test('見回り: 時間がかかりすぎたら、残りの銘柄は次の回に回す(記録は必ず書く)', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const alerts = [];
    for (let i = 1; i <= 12; i++) alerts.push(alertOf(i, 'S' + String(i).padStart(2, '0'), 'above', 1e9));
    await register(e, rcv, EP('slow'), alerts);
    net.yahooAny = flat([1100]);
    net.onYahoo = () => { clock += 7000; };            /* 1銘柄に7秒かかる */
    await cron(e);
    ok(net.yahooCalls.length >= 1 && net.yahooCalls.length < 12, net.yahooCalls.length + ' 銘柄を取りにいった');
    const st = k.peek('cron');
    eq(st.syms, net.yahooCalls.length); eq(st.at, clock);
    eq(st.errs, 12 - net.yahooCalls.length, '見られなかった銘柄は、失敗に数える');
  });
  await test('見回り: Yahoo が遅い日でも、取れた銘柄の通知は送る。見られなかった銘柄は、次の回で先に見る', async () => {
    resetNet();
    const k = new FakeKV(), e = { ALERTS: k }, rcv = receiver();
    const alerts = [], syms = [];
    for (let i = 1; i <= 20; i++) { syms.push('S' + String(i).padStart(2, '0')); alerts.push(alertOf(i, syms[i - 1], 'above', 1000)); }
    await register(e, rcv, EP('slow2'), alerts);
    net.yahooAny = flat([1100]);
    net.onYahoo = () => { clock += 2900; };            /* 1銘柄に2.9秒。20銘柄ぶんは待てません */
    const t = Math.floor(clock / SLOT) * SLOT;
    clock = t;
    await cron(e, t);
    const first = net.yahooCalls.map(c => c.sym), n1 = first.length;
    ok(n1 >= 3 && n1 < 20, n1 + ' 銘柄を取りにいった');
    eq(net.pushCalls.length, n1, '取れた銘柄の通知を送っていない(時間を、株価を取るだけで使い切った)');
    const st = k.peek('cron');
    eq(st.sent + '/' + st.syms + '/' + st.errs, n1 + '/' + n1 + '/' + (20 - n1), '記録');
    /* 次の回: 取りにいく順が1つずれる。何回か回せば、どの銘柄も見てもらえる */
    const seen = new Set(first);
    for (let r = 1; r <= 19; r++) {
      net.yahooCalls = [];
      clock = t + r * SLOT;
      await cron(e, clock);
      eq(net.yahooCalls[0].sym, syms[(syms.indexOf(first[0]) + r) % 20], (r + 1) + '回目の最初の銘柄');
      for (const c of net.yahooCalls) seen.add(c.sym);
    }
    eq(seen.size, 20, 'いつまでも見てもらえない銘柄がある');
    eq(net.pushCalls.length, 20, 'どの銘柄も1度ずつ通知');
  });

  /* ================= index.html の中の写し ================= */
  {
    let note = null;
    try {
      const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
      const m = /const WORKER_SRC = `([\s\S]*?)\n`;/.exec(html);
      if (!m) note = 'index.html に WORKER_SRC が見つかりません';
      else if (new Function('return `' + m[1] + '\n`;')() !== SRC) note = 'index.html の中の写し(WORKER_SRC)が worker.js と違います。worker.js を貼り直してください(\\ は \\\\ に)';
    } catch (e) { note = 'index.html の写しを確かめられませんでした: ' + String((e && e.message) || e); }
    if (STRICT_EMBED) await test('index.html の中の写し(WORKER_SRC)が worker.js と同じ', async () => { ok(!note, note); });
    else console.log(note ? '・(合否には入れません)' + note : '・index.html の中の写し(WORKER_SRC)は worker.js と同じです');
  }

  Date.now = realNow;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  console.log('合計 ' + (pass + fail) + ' 件: ' + pass + ' 件が合格、' + fail + ' 件が失敗');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.log('✗ テストを最後まで実行できませんでした — ' + String((e && e.stack) || e));
  process.exit(1);
});
