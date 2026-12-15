/* sw.js の「プッシュ通知を受け取る」部分のテストです。手元でそのまま動きます:

     node tests/sw.test.js

   npm で入れるものはありません。sw.js を、ブラウザの代わりの小さな偽物の上で
   動かします(通信はしません)。1件でも落ちると終了コード 1 で終わります。

   確かめていること:
     ・中継サーバーが送った中身(題・本文・印)で通知を出す
     ・中身が空・壊れている・JSON でないときも、必ず通知を出す
       (出さないと、ブラウザが「バックグラウンドで更新されました」を出します)
     ・同じ印の新しい通知がすでに出ていたら、鳴らし直さない
       (ページを開いているあいだは、ページ自身も同じ印で通知を出すため)
     ・通知を押すと、開いているアプリを前に出す・無ければ開く */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = fs.readFileSync(path.resolve(__dirname, '..', 'sw.js'), 'utf8');

let pass = 0, fail = 0;
async function test(name, fn) {
  try { await fn(); pass++; console.log('✓ ' + name); }
  catch (e) { fail++; console.log('✗ ' + name + ' — ' + String((e && e.message) || e).split('\n')[0]); }
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg ? msg + ': ' : '') + JSON.stringify(a) + ' ≠ ' + JSON.stringify(b));
}

/* sw.js を1つ立ち上げます。shown: 出した通知、has: すでに出ている通知 */
function boot(opt) {
  opt = opt || {};
  const handlers = {}, shown = [], opened = [], focused = [];
  const reg = {
    scope: 'https://example.github.io/app/',
    showNotification: async (title, o) => { shown.push({title, o}); },
  };
  if (!opt.noList) {
    reg.getNotifications = async q => {
      if (opt.listFails) throw new Error('x');
      return (opt.has || []).filter(n => !q || !q.tag || n.tag === q.tag);
    };
  }
  const self = {
    addEventListener: (type, fn) => { handlers[type] = fn; },
    registration: reg,
    location: {origin: 'https://example.github.io'},
    skipWaiting: async () => {},
    clients: {
      claim: async () => {},
      matchAll: async () => (opt.clients || []).map(url => ({url, focus: async () => { focused.push(url); }})),
      openWindow: async url => { opened.push(url); },
    },
  };
  const ctx = vm.createContext({self, caches: {}, console, URL, Request: function () {}, Response: function () {},
    fetch: async () => { throw new Error('通信はしません'); }, setTimeout, clearTimeout, Promise, Date});
  vm.runInContext(SRC, ctx, {filename: 'sw.js'});
  const fire = async (type, ev) => {
    const waits = [];
    handlers[type](Object.assign({waitUntil: p => waits.push(p)}, ev));
    await Promise.all(waits);
  };
  return {handlers, shown, opened, focused, fire};
}
const dataOf = v => ({json: () => { if (typeof v === 'string') return JSON.parse(v); return v; }, text: () => String(v)});

(async () => {
  await test('プッシュ: 中継サーバーが送った題・本文・印で通知を出す', async () => {
    const s = boot();
    await s.fire('push', {data: dataOf({t: '株価アラート', b: 'トヨタ自動車: ゴールデンクロス — ゴールデンクロスが出ました', tag: 'a11', url: 'https://example.github.io/app/'})});
    eq(s.shown.length, 1, '通知の数');
    const n = s.shown[0];
    eq(n.title, '株価アラート');
    eq(n.o.body, 'トヨタ自動車: ゴールデンクロス — ゴールデンクロスが出ました');
    eq(n.o.tag, 'a11');
    eq(n.o.renotify, true, '初めての通知は鳴らす');
    eq(n.o.icon + '|' + n.o.lang, './icon-192.png|ja');
    eq(typeof n.o.data.at, 'number', '出した時刻');
  });

  await test('プッシュ: 中身が無い・壊れている・JSON でないときも、必ず通知を出す', async () => {
    const a = boot();
    await a.fire('push', {data: null});
    eq(a.shown.length, 1, '中身なし');
    eq(a.shown[0].title + '|' + a.shown[0].o.body + '|' + a.shown[0].o.tag, '株価アラート|アラートの条件を満たしました。|push');
    const b = boot();
    await b.fire('push', {data: dataOf('ただの文字')});
    eq(b.shown.length, 1, 'JSON でない');
    eq(b.shown[0].o.body, 'ただの文字', 'JSON でないときは、そのまま本文に');
    const c = boot();
    await c.fire('push', {data: dataOf('"文字だけの JSON"')});
    eq(c.shown.length, 1, '入れ物でない JSON');
    const d = boot();
    await d.fire('push', {data: dataOf({t: 'あ'.repeat(500), b: 'い'.repeat(5000), tag: 'x'.repeat(500)})});
    eq(d.shown[0].title.length + '|' + d.shown[0].o.body.length + '|' + d.shown[0].o.tag.length, '60|300|64', '長すぎる中身は切る');
  });

  await test('プッシュ: 同じ印の新しい通知がすでに出ていたら、鳴らし直さない(古ければ鳴らす)', async () => {
    const now = Date.now();
    const fresh = boot({has: [{tag: 'a11', data: {at: now - 60 * 1000}}]});
    await fresh.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(fresh.shown.length, 1, '置き換えの通知は出す');
    eq(fresh.shown[0].o.renotify, false, '1分前に同じ印が出ている');
    const other = boot({has: [{tag: 'a12', data: {at: now - 60 * 1000}}]});
    await other.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(other.shown[0].o.renotify, true, 'ほかの印の通知は関係ない');
    const old = boot({has: [{tag: 'a11', data: {at: now - 7 * 3600 * 1000}}]});
    await old.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(old.shown[0].o.renotify, true, '7時間前の通知は、鳴らし直す');
    const noAt = boot({has: [{tag: 'a11', data: null}]});
    await noAt.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(noAt.shown[0].o.renotify, true, '時刻の分からない通知');
    /* テスト通知(印 test)と、印の無い通知(push)は、続けて届いても鳴らす。
       鳴らさないと、2回目のテスト通知が音もなく入れ替わり、届いていないように見えます */
    const again = boot({has: [{tag: 'test', data: {at: now - 60 * 1000}}]});
    await again.fire('push', {data: dataOf({b: 'テスト', tag: 'test'})});
    eq(again.shown[0].o.renotify, true, '2回目のテスト通知');
    const plain = boot({has: [{tag: 'push', data: {at: now - 60 * 1000}}]});
    await plain.fire('push', {data: dataOf({b: 'x'})});
    eq(plain.shown[0].o.renotify, true, '印の無い通知');
  });

  await test('プッシュ: 出ている通知を調べられない端末でも、通知は出す', async () => {
    const a = boot({noList: true});
    await a.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(a.shown.length + '|' + a.shown[0].o.renotify, '1|true', '調べる機能が無い');
    const b = boot({listFails: true});
    await b.fire('push', {data: dataOf({b: 'x', tag: 'a11'})});
    eq(b.shown.length + '|' + b.shown[0].o.renotify, '1|true', '調べるのに失敗');
  });

  await test('通知を押す: 開いているアプリを前に出す。無ければ開く', async () => {
    let closed = 0;
    const a = boot({clients: ['https://example.github.io/other/', 'https://example.github.io/app/index.html']});
    await a.fire('notificationclick', {notification: {close: () => { closed++; }}});
    eq(closed, 1, '通知を閉じる');
    eq(a.focused.join(' ') + '|' + a.opened.length, 'https://example.github.io/app/index.html|0', '前に出す');
    const b = boot({clients: ['https://example.github.io/other/']});
    await b.fire('notificationclick', {notification: {close: () => {}}});
    eq(b.focused.length + '|' + b.opened.join(' '), '0|./', '開く');
  });

  console.log(`合計 ${pass + fail} 件: ${pass} 件が合格、${fail} 件が失敗`);
  process.exit(fail ? 1 : 0);
})();
