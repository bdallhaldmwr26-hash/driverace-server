'use strict';
/*
 * سيرفر Drive Race أونلاين (غرف + دردشة + سباق).
 * بدون أي مكتبات: بس Node.js 16 أو أحدث.        تشغيل:  node server.js
 * المنفذ: متغيّر البيئة PORT (أو 8080).
 *
 * البروتوكول: WebSocket برسائل JSON  { "t": "نوع_الرسالة", ... }  (شوف README.md)
 */
const http = require('http');
const crypto = require('crypto');

const PORT = parseInt(process.env.PORT || '8080', 10);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MAPS = ['valley', 'alpine', 'desert', 'autumn'];
const WEATHERS = ['clear', 'fog', 'rain', 'snow'];
const TIMES = ['day', 'dusk', 'night'];
const MAX_CLIENTS = 1000;
const MAX_ROOMS = 300;
const LOAD_TIMEOUT_MS = 45000;   // أقصى انتظار لتحميل الكل
const COUNTDOWN_MS = 3000;       // 3 - 2 - 1
const DNF_AFTER_FIRST_MS = 120000; // بعد أول واحد يخلّص: الباقي عندهم دقيقتين
const RACE_BOTS = 14;            // عدد بوتات السباق (ثابت) — اللعبة بتستعمل رقمها الخاص
const RACE_LANES = 3;
const ROOM_ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
// مفتاح المطوّر: بيسمح بـ ID مميز (حروف). بيتحط كمتغيّر بيئة DEV_KEY على الاستضافة. إذا فاضي = ما في IDs مميزة.
const DEV_KEY = process.env.DEV_KEY || '';
const UID_NUM = /^\d{9}$/;
const UID_CUSTOM = /^[A-Za-z0-9_]{3,16}$/;
const MAX_AVATAR_B64 = 60000;

// ───────────────────────── WebSocket بسيط (RFC 6455) ─────────────────────────

class Conn {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.frag = [];
    this.fragOp = 0;
    this.alive = true;
    this.lastSeen = Date.now();
    this.onmessage = null;
    this.onclose = null;
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
    socket.setNoDelay(true);
  }

  _closed() {
    if (!this.alive) return;
    this.alive = false;
    if (this.onclose) this.onclose();
  }

  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    if (this.buf.length > 1 << 20) return this.terminate();
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const op = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        len = Number(b.readBigUInt64BE(2));
        off = 10;
      }
      if (len > 65536) return this.terminate();
      const need = off + (masked ? 4 : 0) + len;
      if (b.length < need) return;
      let payload = b.subarray(off + (masked ? 4 : 0), need);
      if (masked) {
        const mask = b.subarray(off, off + 4);
        const out = Buffer.alloc(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
        payload = out;
      } else {
        payload = Buffer.from(payload);
      }
      this.buf = b.subarray(need);
      this.lastSeen = Date.now();
      this._frame(fin, op, payload);
    }
  }

  _frame(fin, op, payload) {
    if (op === 0x8) { // close
      this._write(0x8, payload.subarray(0, 2));
      this.socket.end();
      return;
    }
    if (op === 0x9) return this._write(0xa, payload); // ping → pong
    if (op === 0xa) return; // pong
    if (op === 0x1 || op === 0x2) {
      if (fin) return this._deliver(op, payload);
      this.frag = [payload];
      this.fragOp = op;
      return;
    }
    if (op === 0x0) {
      this.frag.push(payload);
      if (fin) {
        const all = Buffer.concat(this.frag);
        this.frag = [];
        this._deliver(this.fragOp, all);
      }
    }
  }

  _deliver(op, payload) {
    if (op !== 0x1 || !this.onmessage) return;
    this.onmessage(payload.toString('utf8'));
  }

  _write(op, payload) {
    if (!this.alive || this.socket.destroyed) return;
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | op, len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | op;
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | op;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(Buffer.concat([head, payload]));
  }

  send(obj) {
    this._write(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  ping() {
    this._write(0x9, Buffer.alloc(0));
  }

  terminate() {
    this.socket.destroy();
    this._closed();
  }
}

// ───────────────────────── الحالة ─────────────────────────

const clients = new Map(); // id → client
const rooms = new Map();   // id → room
let nextClientId = 1;

function clean(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function num(v, lo, hi, def) {
  v = Number(v);
  if (!Number.isFinite(v)) return def;
  return Math.min(hi, Math.max(lo, v));
}

function newRoomId() {
  for (let k = 0; k < 100; k++) {
    let id = '';
    for (let i = 0; i < 5; i++) id += ROOM_ID_CHARS[crypto.randomInt(ROOM_ID_CHARS.length)];
    if (!rooms.has(id)) return id;
  }
  return null;
}

function uidInUse(uid, except) {
  for (const c of clients.values()) if (c !== except && c.uid === uid) return true;
  return false;
}

function randomUid() {
  for (;;) {
    const id = String(crypto.randomInt(100000000, 1000000000));
    if (!uidInUse(id, null)) return id;
  }
}

function sanitizeStats(s) {
  s = s && typeof s === 'object' ? s : {};
  const f = (v) => Math.floor(num(v, 0, 1e12, 0));
  return { games: f(s.games), overtakes: f(s.overtakes), races: f(s.races), wins: f(s.wins), coins: f(s.coins) };
}

function playerView(c, room) {
  return {
    id: c.id, name: c.name, car: c.car, paint: c.paint, ready: c.ready, host: room.host === c.id,
    uid: c.uid, level: c.level, av: c.av,
  };
}

function profileView(c) {
  return { id: c.id, uid: c.uid, name: c.name, level: c.level, av: c.av, ...c.stats };
}

function findClient(id) {
  return clients.get(Number(id));
}

function roomView(r) {
  return {
    id: r.id, name: r.name, max: r.max, map: r.map, weather: r.weather, time: r.time,
    locked: !!r.password, state: r.state, host: r.host,
    players: r.members.map((m) => playerView(m, r)),
  };
}

function roomSummary(r) {
  return {
    id: r.id, name: r.name, players: r.members.length, max: r.max, map: r.map, weather: r.weather,
    time: r.time, locked: !!r.password, state: r.state,
  };
}

function sendRoom(r, obj, except) {
  for (const m of r.members) if (m !== except) m.send(obj);
}

function broadcastRoom(r) {
  sendRoom(r, { t: 'room', room: roomView(r) });
}

let listTimer = null;
function scheduleRoomList() {
  if (listTimer) return;
  listTimer = setTimeout(() => {
    listTimer = null;
    const list = [...rooms.values()].map(roomSummary);
    for (const c of clients.values()) if (!c.room && c.hello) c.send({ t: 'rooms', rooms: list });
  }, 300);
}

function system(r, text) {
  sendRoom(r, { t: 'chat', from: '', text, system: true });
}

// ───────────────────────── منطق الغرف ─────────────────────────

function leaveRoom(c, reason) {
  const r = c.room;
  if (!r) return;
  c.room = null;
  c.ready = false;
  c.loaded = false;
  r.members = r.members.filter((m) => m !== c);
  if (r.members.length === 0) {
    clearTimeout(r.loadTimer);
    clearTimeout(r.endTimer);
    rooms.delete(r.id);
    scheduleRoomList();
    return;
  }
  if (r.host === c.id) {
    r.host = r.members[0].id;
    system(r, `${r.members[0].name} صار مضيف الغرفة`);
  }
  system(r, `${c.name} ${reason || 'غادر الغرفة'}`);
  if (r.state === 'loading') checkAllLoaded(r);
  if (r.state === 'racing') checkRaceEnd(r);
  if (r.state === 'waiting' || r.state === 'racing' || r.state === 'loading') broadcastRoom(r);
  scheduleRoomList();
}

function joinRoom(c, r) {
  r.members.push(c);
  c.room = r;
  c.ready = false;
  c.loaded = false;
  c.finished = false;
  c.send({ t: 'joined', room: roomView(r), you: c.id });
  system(r, `${c.name} دخل الغرفة`);
  broadcastRoom(r);
  scheduleRoomList();
}

function startRace(r) {
  r.state = 'loading';
  r.seed = crypto.randomInt(1, 2147483647);
  r.finishCount = 0;
  r.results = [];
  r.startAt = 0;
  const slots = r.members.map((m, i) => {
    m.loaded = false;
    m.finished = false;
    m.finishTime = 0;
    m.inRace = true;
    return { id: m.id, name: m.name, car: m.car, paint: m.paint, lane: i % RACE_LANES, row: Math.floor(i / RACE_LANES) };
  });
  sendRoom(r, {
    t: 'race_prepare', seed: r.seed, map: r.map, weather: r.weather, time: r.time,
    lanes: RACE_LANES, bots: RACE_BOTS, slots,
  });
  broadcastRoom(r);
  r.loadTimer = setTimeout(() => goRace(r), LOAD_TIMEOUT_MS);
  scheduleRoomList();
}

function checkAllLoaded(r) {
  if (r.state !== 'loading') return;
  if (r.members.every((m) => m.loaded || !m.inRace)) goRace(r);
}

function goRace(r) {
  if (r.state !== 'loading') return;
  clearTimeout(r.loadTimer);
  // اللي ما حمّل بالوقت بيطلع من السباق
  for (const m of r.members) {
    if (m.inRace && !m.loaded) {
      m.inRace = false;
      m.send({ t: 'error', code: 'load_timeout', msg: 'تأخّر تحميل السباق' });
    }
  }
  r.state = 'racing';
  r.startAt = Date.now() + COUNTDOWN_MS;
  sendRoom(r, { t: 'race_go', in_ms: COUNTDOWN_MS });
  broadcastRoom(r);
  scheduleRoomList();
  checkRaceEnd(r);
}

function checkRaceEnd(r) {
  if (r.state !== 'racing') return;
  const racers = r.members.filter((m) => m.inRace);
  if (racers.length === 0 || racers.every((m) => m.finished)) endRace(r);
}

function endRace(r) {
  if (r.state !== 'racing' && r.state !== 'loading') return;
  clearTimeout(r.endTimer);
  clearTimeout(r.loadTimer);
  const list = r.results.slice();
  for (const m of r.members) {
    if (m.inRace && !m.finished) list.push({ p: m.id, name: m.name, time: 0, rank: 0 });
  }
  sendRoom(r, { t: 'results', list });
  r.state = 'waiting';
  for (const m of r.members) {
    m.ready = false;
    m.inRace = false;
    m.loaded = false;
  }
  broadcastRoom(r);
  scheduleRoomList();
}

// ───────────────────────── الرسائل ─────────────────────────

function handle(c, msg) {
  switch (msg.t) {
    case 'hello': {
      c.name = clean(msg.name, 20) || `Player${c.id}`;
      c.car = clean(msg.car, 40);
      c.paint = Math.floor(num(msg.paint, 0, 20, 0));
      c.level = Math.floor(num(msg.level, 1, 999, 1));
      c.stats = sanitizeStats(msg.stats);
      // الـ ID: رقمي (9 خانات) لأي لاعب، أو مميز (فيه حروف) بس مع مفتاح المطوّر. ما بيتكرر بين المتصلين.
      let uid = clean(msg.uid, 16);
      let changed = false;
      if (UID_NUM.test(uid)) {
        if (uidInUse(uid, c)) { uid = randomUid(); changed = true; }
      } else if (UID_CUSTOM.test(uid) && /[A-Za-z]/.test(uid) && DEV_KEY && msg.key === DEV_KEY) {
        if (uidInUse(uid, c)) { uid = randomUid(); changed = true; }
      } else {
        uid = randomUid();
        changed = true;
      }
      c.uid = uid;
      c.hello = true;
      c.send({ t: 'welcome', id: c.id, uid, changed, bots: RACE_BOTS });
      c.send({ t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
      return;
    }
    case 'ping':
      return c.send({ t: 'pong', ts: msg.ts });
    case 'profile': {
      if (!c.hello) return;
      c.name = clean(msg.name, 20) || c.name;
      c.level = Math.floor(num(msg.level, 1, 999, c.level));
      c.stats = sanitizeStats(msg.stats);
      if (c.room) broadcastRoom(c.room);
      return;
    }
    case 'avatar_set': {
      if (!c.hello) return;
      const now = Date.now();
      if (now - (c.avatarAt || 0) < 3000) return;
      c.avatarAt = now;
      const data = String(msg.data == null ? '' : msg.data);
      if (data.length > MAX_AVATAR_B64 || !/^[A-Za-z0-9+/=]*$/.test(data)) {
        return c.send({ t: 'error', code: 'bad_avatar', msg: 'الصورة غير صالحة' });
      }
      c.avatar = data;
      c.av = data ? crypto.createHash('md5').update(data).digest('hex').slice(0, 8) : '';
      c.send({ t: 'avatar_ok', av: c.av });
      if (c.room) broadcastRoom(c.room);
      return;
    }
    case 'get_avatar': {
      const t = findClient(msg.p);
      if (!t || !c.room || t.room !== c.room) return;
      return c.send({ t: 'avatar', p: t.id, av: t.av, data: t.avatar });
    }
    case 'get_profile': {
      const t = findClient(msg.p);
      if (!t || !c.room || t.room !== c.room) return;
      return c.send({ t: 'profile', p: t.id, profile: profileView(t) });
    }
    case 'set_id': {
      // تغيير الـ ID لمطوّر اللعبة فقط (مفتاح DEV_KEY)
      if (!c.hello) return;
      const id = clean(msg.id, 16);
      if (!DEV_KEY || msg.key !== DEV_KEY) return c.send({ t: 'id_result', ok: false, code: 'bad_key' });
      if (!UID_CUSTOM.test(id) || !/[A-Za-z]/.test(id)) return c.send({ t: 'id_result', ok: false, code: 'bad_id' });
      if (uidInUse(id, c)) return c.send({ t: 'id_result', ok: false, code: 'taken' });
      c.uid = id;
      c.send({ t: 'id_result', ok: true, id });
      if (c.room) broadcastRoom(c.room);
      return;
    }
    case 'rooms':
      return c.send({ t: 'rooms', rooms: [...rooms.values()].map(roomSummary) });
    case 'search': {
      const r = rooms.get(clean(msg.id, 8).toUpperCase());
      return c.send({ t: 'search_result', room: r ? roomSummary(r) : null });
    }
    case 'create': {
      if (!c.hello || c.room) return;
      if (rooms.size >= MAX_ROOMS) return c.send({ t: 'error', code: 'server_full', msg: 'السيرفر ممتلئ' });
      const id = newRoomId();
      if (!id) return c.send({ t: 'error', code: 'server_full', msg: 'السيرفر ممتلئ' });
      const r = {
        id,
        name: clean(msg.name, 24) || `غرفة ${c.name}`,
        password: clean(msg.password, 16),
        max: Math.floor(num(msg.max, 2, 8, 4)),
        map: MAPS.includes(msg.map) ? msg.map : 'valley',
        weather: WEATHERS.includes(msg.weather) ? msg.weather : 'clear',
        time: TIMES.includes(msg.time) ? msg.time : 'day',
        host: c.id,
        members: [],
        state: 'waiting',
        seed: 0, startAt: 0, finishCount: 0, results: [],
        loadTimer: null, endTimer: null,
      };
      rooms.set(id, r);
      joinRoom(c, r);
      return;
    }
    case 'join': {
      if (!c.hello || c.room) return;
      const r = rooms.get(clean(msg.id, 8).toUpperCase());
      if (!r) return c.send({ t: 'error', code: 'not_found', msg: 'الغرفة غير موجودة' });
      if (r.members.length >= r.max) return c.send({ t: 'error', code: 'full', msg: 'الغرفة ممتلئة' });
      if (r.state !== 'waiting') return c.send({ t: 'error', code: 'in_race', msg: 'السباق جارٍ بهالغرفة' });
      if (r.password && r.password !== clean(msg.password, 16)) {
        return c.send({ t: 'error', code: 'wrong_password', msg: 'كلمة السر غلط' });
      }
      joinRoom(c, r);
      return;
    }
    case 'leave':
      return leaveRoom(c);
    case 'chat': {
      const r = c.room;
      if (!r) return;
      const now = Date.now();
      c.chatTimes = (c.chatTimes || []).filter((x) => now - x < 4000);
      if (c.chatTimes.length >= 5) return;
      c.chatTimes.push(now);
      const text = clean(msg.text, 140);
      if (!text) return;
      sendRoom(r, { t: 'chat', from: c.name, p: c.id, text });
      return;
    }
    case 'ready': {
      const r = c.room;
      if (!r || r.state !== 'waiting') return;
      c.ready = !!msg.ready;
      broadcastRoom(r);
      return;
    }
    case 'start': {
      const r = c.room;
      if (!r || r.host !== c.id || r.state !== 'waiting') return;
      const others = r.members.filter((m) => m !== c);
      if (!others.every((m) => m.ready)) return c.send({ t: 'error', code: 'not_ready', msg: 'مو كل اللاعبين مستعدين' });
      startRace(r);
      return;
    }
    case 'loaded': {
      const r = c.room;
      if (!r || r.state !== 'loading' || !c.inRace) return;
      c.loaded = true;
      checkAllLoaded(r);
      return;
    }
    case 'state': {
      const r = c.room;
      if (!r || r.state !== 'racing' || !c.inRace) return;
      sendRoom(r, {
        t: 'state', p: c.id,
        s: num(msg.s, -100, 100000, 0), lat: num(msg.lat, -50, 50, 0), yaw: num(msg.yaw, -3.2, 3.2, 0),
        v: num(msg.v, 0, 200, 0), st: num(msg.st, -1.2, 1.2, 0),
      }, c);
      return;
    }
    case 'finish': {
      const r = c.room;
      if (!r || r.state !== 'racing' || !c.inRace || c.finished) return;
      c.finished = true;
      const time = Math.max(0, Date.now() - r.startAt);
      c.finishTime = time;
      const rank = ++r.finishCount;
      const entry = { p: c.id, name: c.name, time, rank };
      r.results.push(entry);
      sendRoom(r, { t: 'finished', ...entry });
      if (rank === 1 && !r.endTimer) r.endTimer = setTimeout(() => endRace(r), DNF_AFTER_FIRST_MS);
      checkRaceEnd(r);
      return;
    }
    default:
  }
}

// ───────────────────────── HTTP + upgrade ─────────────────────────

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(`Drive Race server OK — rooms: ${rooms.size}, players: ${clients.size}\n`);
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket' || clients.size >= MAX_CLIENTS) {
    socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  const conn = new Conn(socket);
  const c = conn;
  c.id = nextClientId++;
  c.name = '';
  c.car = '';
  c.paint = 0;
  c.hello = false;
  c.room = null;
  c.ready = false;
  c.loaded = false;
  c.finished = false;
  c.inRace = false;
  c.uid = '';
  c.level = 1;
  c.stats = sanitizeStats({});
  c.avatar = '';
  c.av = '';
  clients.set(c.id, c);
  conn.onmessage = (text) => {
    let msg;
    try { msg = JSON.parse(text); } catch (e) { return; }
    if (msg && typeof msg.t === 'string') {
      try { handle(c, msg); } catch (e) { console.error('handler error', e); }
    }
  };
  conn.onclose = () => {
    clients.delete(c.id);
    leaveRoom(c, 'انقطع اتصاله');
  };
});

// نبض: بنفصل أي اتصال ساكت أكتر من 45 ثانية
setInterval(() => {
  const now = Date.now();
  for (const c of clients.values()) {
    if (now - c.lastSeen > 45000) c.terminate();
    else c.ping();
  }
}, 15000);

if (require.main === module) {
  server.listen(PORT, () => console.log(`Drive Race server listening on :${PORT}`));
}

module.exports = { server };nt-Type', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
  const send = (code, obj) => { res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, cors)); res.end(JSON.stringify(obj)); };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
  if (req.method === 'GET') return send(200, { ok: true, service: 'driverace-social', users: Object.keys(db.users).length });
  if (req.method !== 'POST') return send(405, { ok: false });
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress;
  hits.set(ip, (hits.get(ip) || 0) + 1);
  if (hits.get(ip) > 240) return send(429, { ok: false, code: 'rate_limit' });
  let raw = '';
  req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(raw || '{}'); } catch (e) { return send(400, { ok: false, code: 'bad_json' }); }
    const name = (req.url || '').split('?')[0].replace(/^\/+/, '');
    const fn = routes[name];
    if (!fn) return send(404, { ok: false, code: 'no_route' });
    const u = getUser(body);
    if (!u) return send(401, { ok: false, code: 'bad_uid' });
    if (u._new && name !== 'sync') return send(200, { ok: false, code: 'not_synced' });
    try { send(200, fn(u, body)); } catch (e) { console.error(e); send(500, { ok: false, code: 'server_error' }); }
  });
});

server.listen(PORT, () => console.log('driverace-social on', PORT));
