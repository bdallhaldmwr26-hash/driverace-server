'use strict';
// اختبار آلي للسيرفر: node test.js
const assert = require('assert');
process.env.DEV_KEY = 'secret-key';
const { server } = require('./server.js');

function client(port, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const c = { ws, name, inbox: [], waiters: [] };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      const i = c.waiters.findIndex((w) => w.t === m.t);
      if (i >= 0) c.waiters.splice(i, 1)[0].res(m);
      else c.inbox.push(m);
    };
    ws.onopen = () => resolve(c);
    ws.onerror = reject;
    c.send = (o) => ws.send(JSON.stringify(o));
    c.wait = (t, ms = 3000) => {
      const i = c.inbox.findIndex((m) => m.t === t);
      if (i >= 0) return Promise.resolve(c.inbox.splice(i, 1)[0]);
      return new Promise((res, rej) => {
        const w = { t, res };
        c.waiters.push(w);
        setTimeout(() => rej(new Error(`${name}: timeout waiting for ${t}`)), ms);
      });
    };
    c.clear = (t) => { c.inbox = c.inbox.filter((m) => m.t !== t); };
  });
}

(async () => {
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const A = await client(port, 'A');
  const B = await client(port, 'B');
  const C = await client(port, 'C');
  for (const [c, n] of [[A, 'Ahmad'], [B, 'Basel'], [C, 'Cairo']]) c.send({ t: 'hello', name: n, car: 'family_sedan_70s', paint: 1 });
  for (const c of [A, B, C]) await c.wait('welcome');

  // إنشاء غرفة بكلمة سر وحد أقصى 2
  A.send({ t: 'create', name: 'غرفة الاختبار', password: 'abc', max: 2, map: 'alpine', weather: 'snow' });
  const ja = await A.wait('joined');
  assert.equal(ja.room.max, 2);
  assert.equal(ja.room.locked, true);
  assert.equal(ja.room.map, 'alpine');
  const id = ja.room.id;
  assert.equal(id.length, 5);

  // قائمة الغرف + البحث
  C.clear('rooms');
  C.send({ t: 'rooms' });
  let list = await C.wait('rooms');
  while (!list.rooms.find((r) => r.id === id)) list = await C.wait('rooms'); // قد توصل قوائم قديمة قبلها
  assert.ok(list.rooms.find((r) => r.id === id && r.players === 1 && r.locked));
  C.send({ t: 'search', id: id.toLowerCase() });
  assert.equal((await C.wait('search_result')).room.id, id);
  C.send({ t: 'search', id: 'ZZZZZ' });
  assert.equal((await C.wait('search_result')).room, null);

  // كلمة سر غلط / صح
  B.send({ t: 'join', id, password: 'bad' });
  assert.equal((await B.wait('error')).code, 'wrong_password');
  B.send({ t: 'join', id, password: 'abc' });
  const jb = await B.wait('joined');
  assert.equal(jb.room.players.length, 2);

  // ممتلئة
  C.send({ t: 'join', id, password: 'abc' });
  assert.equal((await C.wait('error')).code, 'full');

  // دردشة
  B.send({ t: 'chat', text: 'مرحبا يا شباب' });
  const chat = await A.wait('chat'); // رسالة النظام أو الدردشة
  let msg = chat;
  while (msg.system) msg = await A.wait('chat');
  assert.equal(msg.text, 'مرحبا يا شباب');
  assert.equal(msg.from, 'Basel');

  // ما بيبدأ إلا لما الكل يكون مستعد
  A.send({ t: 'start' });
  assert.equal((await A.wait('error')).code, 'not_ready');
  B.send({ t: 'ready', ready: true });
  await A.wait('room');
  A.clear('room'); B.clear('room'); A.clear('chat'); B.clear('chat');
  A.send({ t: 'start' });
  const pa = await A.wait('race_prepare');
  const pb = await B.wait('race_prepare');
  assert.equal(pa.seed, pb.seed);
  assert.equal(pa.slots.length, 2);
  assert.equal(pa.bots, 14);

  // ما حدا بيقدر يدخل أثناء السباق
  C.send({ t: 'join', id, password: 'abc' });
  assert.ok(['full', 'in_race'].includes((await C.wait('error')).code));

  A.send({ t: 'loaded' });
  B.send({ t: 'loaded' });
  const ga = await A.wait('race_go');
  await B.wait('race_go');
  assert.equal(ga.in_ms, 3000);

  // نقل الحالة
  A.send({ t: 'state', s: 123.5, lat: -1.2, yaw: 0.1, v: 40, st: 0.3 });
  const st = await B.wait('state');
  assert.equal(st.p, ja.you);
  assert.equal(st.s, 123.5);

  // النهاية: A أول، B تاني
  A.send({ t: 'finish' });
  const fa = await B.wait('finished');
  assert.equal(fa.rank, 1);
  B.send({ t: 'finish' });
  const res = await A.wait('results');
  assert.equal(res.list.length, 2);
  assert.equal(res.list[0].name, 'Ahmad');
  assert.equal(res.list[1].rank, 2);
  let rr = await A.wait('room');
  while (!(rr.room.state === 'waiting' && rr.room.players.every((p) => !p.ready))) rr = await A.wait('room');
  assert.equal(rr.room.state, 'waiting');

  // المضيف بيطلع → B بيصير مضيف
  A.send({ t: 'leave' });
  let up = await B.wait('room');
  while (up.room.players.length !== 1) up = await B.wait('room');
  assert.equal(up.room.host, jb.you);

  // آخر واحد بيطلع → الغرفة بتنحذف
  B.send({ t: 'leave' });
  await new Promise((r) => setTimeout(r, 100));
  C.send({ t: 'search', id });
  assert.equal((await C.wait('search_result')).room, null);

  // ping
  C.send({ t: 'ping', ts: 5 });
  assert.equal((await C.wait('pong')).ts, 5);

  // HTTP health
  const res2 = await fetch(`http://127.0.0.1:${port}/`);
  assert.ok((await res2.text()).includes('Drive Race server OK'));

  // ───── بروفايل: ID + صورة + إحصائيات ─────
  const P1 = await client(port, 'P1');
  const P2 = await client(port, 'P2');
  const P3 = await client(port, 'P3');
  P1.send({ t: 'hello', name: 'Ali', uid: '123456789', level: 9, stats: { games: 5, overtakes: 40, races: 2, wins: 1, coins: 9000 } });
  const w1 = await P1.wait('welcome');
  assert.equal(w1.uid, '123456789');
  assert.equal(w1.changed, false);
  P2.send({ t: 'hello', name: 'Omar', uid: '123456789' }); // نفس الـ ID → بيتغيّر
  const w2 = await P2.wait('welcome');
  assert.equal(w2.changed, true);
  assert.notEqual(w2.uid, '123456789');
  assert.match(w2.uid, /^\d{9}$/);
  P3.send({ t: 'hello', name: 'Dev', uid: 'BDALLAH' }); // ID مميز بدون مفتاح → مرفوض
  const w3 = await P3.wait('welcome');
  assert.equal(w3.changed, true);
  P3.send({ t: 'set_id', id: 'BDALLAH', key: 'wrong' });
  assert.equal((await P3.wait('id_result')).code, 'bad_key');
  P3.send({ t: 'set_id', id: 'BDALLAH', key: 'secret-key' });
  const r3 = await P3.wait('id_result');
  assert.equal(r3.ok, true);
  P1.send({ t: 'set_id', id: 'BDALLAH', key: 'secret-key' });
  assert.equal((await P1.wait('id_result')).code, 'taken');
  P2.send({ t: 'set_id', id: '12', key: 'secret-key' });
  assert.equal((await P2.wait('id_result')).code, 'bad_id');

  // غرفة: صورة + بروفايل
  P1.send({ t: 'create', name: 'prof', max: 4 });
  const pj = await P1.wait('joined');
  P2.send({ t: 'join', id: pj.room.id });
  await P2.wait('joined');
  const b64 = Buffer.from('fakejpegdata').toString('base64');
  P1.send({ t: 'avatar_set', data: b64 });
  const ok1 = await P1.wait('avatar_ok');
  assert.equal(ok1.av.length, 8);
  P2.send({ t: 'get_avatar', p: pj.you });
  const av = await P2.wait('avatar');
  assert.equal(av.data, b64);
  P2.send({ t: 'get_profile', p: pj.you });
  const prof = await P2.wait('profile');
  assert.equal(prof.profile.name, 'Ali');
  assert.equal(prof.profile.wins, 1);
  assert.equal(prof.profile.overtakes, 40);
  assert.equal(prof.profile.coins, 9000);
  assert.equal(prof.profile.uid, '123456789');
  // اللي مو بنفس الغرفة ما بيشوف
  P3.send({ t: 'get_profile', p: pj.you });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(P3.inbox.find((m) => m.t === 'profile'), undefined);
  // صورة غير صالحة
  await new Promise((r) => setTimeout(r, 3100));
  P1.send({ t: 'avatar_set', data: '!!!not base64!!!' });
  assert.equal((await P1.wait('error')).code, 'bad_avatar');

  console.log('✅ كل الاختبارات نجحت');
  process.exit(0);
})().catch((e) => { console.error('❌ فشل:', e); process.exit(1); });
