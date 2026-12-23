// Drive Race — سيرفر اجتماعي (قائمة الصدارة + الأصدقاء + الرسائل + دعوات الغرف)
// HTTP/JSON بدون أي مكتبات خارجية. شغّله: node server.js
// ملاحظة مهمة: البيانات بتنحفظ بملف JSON. على استضافات مجانية مثل Render ملفات القرص بتنمسح مع كل إعادة نشر/تشغيل،
// فلو بدك بيانات دايمة حط DATA_DIR على قرص دائم (Persistent Disk) أو بدّل الحفظ بقاعدة بيانات.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'social.json');
const ONLINE_MS = 70 * 1000;           // اللاعب "أونلاين" لو شفناه آخر 70 ثانية
const INVITE_TTL = 10 * 60 * 1000;     // الدعوة بتنتهي بعد 10 دقايق
const METRICS = ['coins', 'level', 'overtakes', 'games'];

let db = { users: {}, pids: {}, msgs: {}, invites: {} };
try {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(FILE)) db = Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8')));
} catch (e) { console.error('load failed', e.message); }

let saveTimer = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      const tmp = FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(db));
      fs.renameSync(tmp, FILE);
    } catch (e) { console.error('save failed', e.message); }
  }, 2000);
}

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const clampInt = (v, max = 1e12) => Math.max(0, Math.min(max, Math.floor(Number(v) || 0)));
const cleanName = (s) => String(s || 'Player').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20) || 'Player';
const cleanText = (s) => String(s || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);

function weekKey(ts) {                  // بداية الأسبوع (الاثنين 00:00 UTC)
  const d = new Date(ts);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

function newPid(hash) {
  let p = hash.slice(0, 6).toUpperCase();
  let i = 6;
  while (db.pids[p]) { p = hash.slice(i, i + 6).toUpperCase(); i = (i + 1) % 58; }
  return p;
}

function getUser(body) {
  const uid = String(body.uid || '');
  if (uid.length < 8 || uid.length > 128) return null;
  const h = sha(uid);
  return db.users[h] || { _new: true, _hash: h };
}

function userByPid(pid) { const h = db.pids[String(pid || '').toUpperCase()]; return h ? db.users[h] : null; }
const pub = (u) => ({ pid: u.pid, name: u.name, level: u.level || 1, online: Date.now() - (u.seen || 0) < ONLINE_MS });
const convKey = (a, b) => [a, b].sort().join('|');

function validInvites(pid) {
  const now = Date.now();
  db.invites[pid] = (db.invites[pid] || []).filter((i) => now - i.ts < INVITE_TTL);
  return db.invites[pid];
}

function unreadFor(u) {
  let n = 0;
  for (const f of u.friends) {
    const list = db.msgs[convKey(u.pid, f)] || [];
    for (const m of list) if (m.to === u.pid && !m.read) n++;
  }
  return n;
}

function notif(u) {
  return { msgs: unreadFor(u), requests: u.reqIn.length, invites: validInvites(u.pid).length };
}

function value(u, metric, scope) {
  if (metric === 'level') return scope === 'week' ? Math.max(0, (u.level || 1) - (u.baseLevel || 1)) : (u.level || 1);
  const t = (u.stats && u.stats[metric]) || 0;
  return scope === 'week' ? Math.max(0, t - ((u.base && u.base[metric]) || 0)) : t;
}

function rollWeek(u) {
  const wk = weekKey(Date.now());
  if (u.week !== wk) {                  // أسبوع جديد: الأرقام الحالية بتصير نقطة البداية
    u.base = Object.assign({}, u.stats);
    u.baseLevel = u.level || 1;
    u.week = wk;
  }
}

const routes = {
  sync(u, b) {
    const stats = b.stats || {};
    const clean = { coins: clampInt(stats.coins), overtakes: clampInt(stats.overtakes), games: clampInt(stats.games), races: clampInt(stats.races), wins: clampInt(stats.wins) };
    if (u._new) {
      const hash = u._hash;
      u = { pid: newPid(hash), name: cleanName(b.name), level: 1, stats: clean, base: Object.assign({}, clean), baseLevel: clampInt(b.level, 999) || 1,
        week: weekKey(Date.now()), friends: [], reqIn: [], reqOut: [], seen: Date.now() };
      db.users[hash] = u;
      db.pids[u.pid] = hash;
    }
    rollWeek(u);
    u.name = cleanName(b.name);
    u.level = Math.max(1, clampInt(b.level, 999));
    u.stats = clean;
    u.seen = Date.now();
    save();
    return { ok: true, pid: u.pid, notif: notif(u) };
  },

  leaderboard(u, b) {
    const metric = METRICS.includes(b.metric) ? b.metric : 'coins';
    const scope = b.scope === 'all' ? 'all' : 'week';
    const rows = Object.values(db.users).map((x) => { rollWeek(x); return { x, v: value(x, metric, scope) }; })
      .filter((r) => r.v > 0)
      .sort((a, c) => c.v - a.v || a.x.name.localeCompare(c.x.name));
    const list = rows.slice(0, 50).map((r, i) => ({ rank: i + 1, pid: r.x.pid, name: r.x.name, level: r.x.level || 1, value: r.v, me: r.x.pid === u.pid, friend: u.friends.includes(r.x.pid) }));
    const idx = rows.findIndex((r) => r.x.pid === u.pid);
    return { ok: true, metric, scope, list, me: { rank: idx >= 0 ? idx + 1 : 0, value: value(u, metric, scope) }, total: rows.length };
  },

  friends(u) {
    const friends = u.friends.map((p) => userByPid(p)).filter(Boolean).map((f) => Object.assign(pub(f), {
      unread: (db.msgs[convKey(u.pid, f.pid)] || []).filter((m) => m.to === u.pid && !m.read).length }));
    const requests = u.reqIn.map((p) => userByPid(p)).filter(Boolean).map(pub);
    return { ok: true, friends, requests, notif: notif(u) };
  },

  people(u, b) {
    const q = String(b.q || '').trim().toLowerCase();
    const stateOf = (x) => u.friends.includes(x.pid) ? 'friend' : u.reqOut.includes(x.pid) ? 'sent' : u.reqIn.includes(x.pid) ? 'incoming' : 'none';
    let pool = Object.values(db.users).filter((x) => x.pid !== u.pid);
    let list;
    if (!q) {                           // أول ما تدخل: ناس عشوائيين
      pool = pool.filter((x) => stateOf(x) === 'none');
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      list = pool.slice(0, 8);
    } else {
      list = pool.filter((x) => x.pid.toLowerCase() === q || x.name.toLowerCase().includes(q)).slice(0, 20);
    }
    return { ok: true, list: list.map((x) => Object.assign(pub(x), { state: stateOf(x) })) };
  },

  friend_request(u, b) {
    const t = userByPid(b.to);
    if (!t || t.pid === u.pid) return { ok: false, code: 'not_found' };
    if (u.friends.includes(t.pid)) return { ok: true, state: 'friend' };
    if (u.reqIn.includes(t.pid)) return routes.friend_accept(u, { from: t.pid });
    if (!u.reqOut.includes(t.pid)) { u.reqOut.push(t.pid); t.reqIn.push(u.pid); save(); }
    return { ok: true, state: 'sent' };
  },

  friend_accept(u, b) {
    const f = userByPid(b.from);
    if (!f || !u.reqIn.includes(f.pid)) return { ok: false, code: 'no_request' };
    u.reqIn = u.reqIn.filter((p) => p !== f.pid);
    f.reqOut = f.reqOut.filter((p) => p !== u.pid);
    if (!u.friends.includes(f.pid)) u.friends.push(f.pid);
    if (!f.friends.includes(u.pid)) f.friends.push(u.pid);
    save();
    return { ok: true, state: 'friend' };
  },

  friend_decline(u, b) {
    const f = userByPid(b.from);
    u.reqIn = u.reqIn.filter((p) => p !== String(b.from).toUpperCase());
    if (f) f.reqOut = f.reqOut.filter((p) => p !== u.pid);
    save();
    return { ok: true };
  },

  friend_remove(u, b) {
    const f = userByPid(b.to);
    const pid = String(b.to || '').toUpperCase();
    u.friends = u.friends.filter((p) => p !== pid);
    if (f) f.friends = f.friends.filter((p) => p !== u.pid);
    delete db.msgs[convKey(u.pid, pid)];
    save();
    return { ok: true };
  },

  dm_send(u, b) {
    const f = userByPid(b.to);
    const text = cleanText(b.text);
    if (!f || !u.friends.includes(f.pid) || !text) return { ok: false, code: 'not_friend' };
    const now = Date.now();
    if (now - (u._last || 0) < 700) return { ok: false, code: 'slow_down' };
    u._last = now;
    const k = convKey(u.pid, f.pid);
    const list = (db.msgs[k] = db.msgs[k] || []);
    list.push({ from: u.pid, to: f.pid, text, ts: now, read: false });
    if (list.length > 200) list.splice(0, list.length - 200);
    save();
    return { ok: true };
  },

  dm_history(u, b) {
    const f = userByPid(b.with);
    if (!f || !u.friends.includes(f.pid)) return { ok: false, code: 'not_friend' };
    const list = db.msgs[convKey(u.pid, f.pid)] || [];
    let changed = false;
    for (const m of list) if (m.to === u.pid && !m.read) { m.read = true; changed = true; }
    if (changed) save();
    return { ok: true, msgs: list.slice(-60).map((m) => ({ mine: m.from === u.pid, text: m.text, ts: m.ts })), notif: notif(u) };
  },

  invite(u, b) {
    const f = userByPid(b.to);
    if (!f || !u.friends.includes(f.pid)) return { ok: false, code: 'not_friend' };
    const room = String(b.room || '').slice(0, 16);
    if (!room) return { ok: false, code: 'no_room' };
    const list = validInvites(f.pid).filter((i) => !(i.from === u.pid && i.room === room));
    list.push({ from: u.pid, name: u.name, room, room_name: cleanName(b.room_name), password: String(b.password || '').slice(0, 24), ts: Date.now() });
    db.invites[f.pid] = list.slice(-10);
    save();
    return { ok: true };
  },

  invite_clear(u, b) {
    const from = String(b.from || '').toUpperCase();
    db.invites[u.pid] = validInvites(u.pid).filter((i) => i.from !== from);
    save();
    return { ok: true };
  },

  inbox(u) {
    u.seen = Date.now();
    return { ok: true, notif: notif(u), invites: validInvites(u.pid) };
  },
};

const hits = new Map();
setInterval(() => hits.clear(), 60 * 1000);

const server = http.createServer((req, res) => {
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'POST, GET, OPTIONS' };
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
