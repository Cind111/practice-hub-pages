'use strict';
/* Practice hub — one origin, three surfaces.
   Zero dependencies, Node 18+. Serves a portal page, three single-file quizzes
   and a small JSON API.

   /          → portal (three entry cards + admin monitor entry)
   /alchem/   → A Level Chemistry 9701
   /chem/     → IGCSE Chemistry 0620
   /econ/     → IGCSE Economics 0455

   Accounts are shared across the whole hub: one registration / login works on
   every site. Progress stays per-site (each site has its own question bank),
   so a user has one identity and three independent progress files.
*/

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;

const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_BODY = 2 * 1024 * 1024;

/* Admin monitor passphrase. Override with the ADMIN_PASS environment variable. */
const ADMIN_PASS = process.env.ADMIN_PASS || '0712c1nd1';
const ADMIN_COOKIE = 'hub_admin';
const ADMIN_SESSION_MS = 6 * 60 * 60 * 1000;

/* ------------------------------ sites ------------------------------- */
const SITES = [
  { key: 'alchem', prefix: '/alchem', root: path.join(ROOT, 'alchem'), label: 'A Level Chemistry 9701' },
  { key: 'chem', prefix: '/chem', root: path.join(ROOT, 'chem'), label: 'IGCSE Chemistry 0620' },
  { key: 'econ', prefix: '/econ', root: path.join(ROOT, 'econ'), label: 'IGCSE Economics 0455' },
  { key: 'physics', prefix: '/physics', root: path.join(ROOT, 'physics'), label: 'IGCSE Physics 0625' },
];
/* root-level static assets that belong to the portal */
const PORTAL_FILES = new Set(['hub-cover.webp']);

/* ----------------------------- storage ------------------------------ */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return fallback; }
}
let writeChain = Promise.resolve();
function atomicWrite(file, obj) {
  const tmp = file + '.tmp.' + process.pid + '.' + Math.random().toString(36).slice(2);
  writeChain = writeChain.then(() => new Promise((resolve, reject) => {
    fs.writeFile(tmp, JSON.stringify(obj), 'utf8', err => {
      if (err) return reject(err);
      fs.rename(tmp, file, e => e ? reject(e) : resolve());
    });
  })).catch(err => { console.error('[storage] write failed:', err.message); });
  return writeChain;
}

/* ------------------------- shared account store --------------------- */
// One account database and one session table for the whole hub.
const HUB_DATA = path.join(ROOT, 'data');
const HUB_USERS = path.join(HUB_DATA, 'users.json');
const HUB_SESS = path.join(HUB_DATA, 'sessions.json');
const HUB_ADMINS = path.join(HUB_DATA, 'admin-sessions.json');
fs.mkdirSync(HUB_DATA, { recursive: true });

const ACCOUNTS = { users: readJson(HUB_USERS, {}), sessions: readJson(HUB_SESS, {}) };
if (!ACCOUNTS.users || typeof ACCOUNTS.users !== 'object' || Array.isArray(ACCOUNTS.users)) ACCOUNTS.users = {};
if (!ACCOUNTS.sessions || typeof ACCOUNTS.sessions !== 'object' || Array.isArray(ACCOUNTS.sessions)) ACCOUNTS.sessions = {};
{
  const now = Date.now();
  let changed = false;
  for (const k of Object.keys(ACCOUNTS.sessions)) {
    if (!ACCOUNTS.sessions[k] || ACCOUNTS.sessions[k].exp < now) { delete ACCOUNTS.sessions[k]; changed = true; }
  }
  if (changed) atomicWrite(HUB_SESS, ACCOUNTS.sessions);
}

const ADMIN_SESSIONS = readJson(HUB_ADMINS, {});
if (!ADMIN_SESSIONS || typeof ADMIN_SESSIONS !== 'object' || Array.isArray(ADMIN_SESSIONS)) {
  fs.writeFileSync(HUB_ADMINS, '{}');
}
const adminSessions = ADMIN_SESSIONS && typeof ADMIN_SESSIONS === 'object' && !Array.isArray(ADMIN_SESSIONS)
  ? ADMIN_SESSIONS : {};

/* Per-site store: only progress state lives here. */
function makeStore(site) {
  const dataDir = path.join(site.root, 'data');
  const stateDir = path.join(dataDir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = user => path.join(stateDir, crypto.createHash('sha256').update(user).digest('hex') + '.json');
  return { site, dataDir, stateDir, stateFile };
}
const STORES = {};
for (const s of SITES) STORES[s.key] = makeStore(s);

/* --------------------- question index for the monitor ---------------- */
// Maps question id → { unit, sub } per site, parsed once from each site's
// inlined question bank. Used only by the admin monitor.
function buildQuestionIndex(site) {
  const index = new Map();
  let html;
  try { html = fs.readFileSync(path.join(site.root, 'index.html'), 'utf8'); }
  catch (e) { return index; }
  // Optional display-name tables: chapter names and syllabus sub-topic titles.
  // Sites that ship them show readable topic names in the monitor instead of codes.
  const readObj = name => {
    const m = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=\\s*\\{').exec(html);
    if (!m) return {};
    let i = m.index + m[0].length - 1;
    let depth = 0, inStr = false, esc = false, start = i;
    for (; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { i++; break; } }
    }
    try { return JSON.parse(html.slice(start, i)); } catch (e) { return {}; }
  };
  const units = readObj('UNITS');
  const subnames = readObj('SUBNAMES');
  for (const name of ['BANK', 'SQ']) {
    const m = new RegExp('(?:const|let|var)\\s+' + name + '\\s*=\\s*\\[').exec(html);
    if (!m) continue;
    let i = m.index + m[0].length - 1;
    let depth = 0, inStr = false, esc = false;
    let start = i;
    for (; i < html.length; i++) {
      const ch = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') { inStr = true; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') { depth--; if (depth === 0) { i++; break; } }
    }
    let arr;
    try { arr = JSON.parse(html.slice(start, i)); } catch (e) { continue; }
    for (const q of arr) {
      if (!q || typeof q.id !== 'string') continue;
      const sub = String(q.sub || q.sub_code || '');
      index.set(q.id, {
        unit: units[String(q.unit)] || q.unit,
        sub: subnames[sub] || (sub.endsWith('.0') ? 'General' : sub),
      });
    }
  }
  return index;
}
const QINDEX = {};
for (const s of SITES) QINDEX[s.key] = buildQuestionIndex(s);

/* ------------------------------ crypto ------------------------------ */
const scrypt = (pw, salt) => new Promise((resolve, reject) => {
  crypto.scrypt(pw, salt, 64, (err, key) => err ? reject(err) : resolve(key));
});
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

function parseCookies(header) {
  const out = {};
  String(header || '').split(';').forEach(part => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  });
  return out;
}

const SESSION_COOKIE = 'hub_sid';

function isSecure(req) {
  const fwd = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return fwd === 'https' || process.env.FORCE_HTTPS === '1';
}
function setSessionCookie(res, req, token) {
  const parts = [SESSION_COOKIE + '=' + token, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + Math.floor(SESSION_MS / 1000)];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearSessionCookie(res, req) {
  const parts = [SESSION_COOKIE + '=; Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function currentUser(req) {
  const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const key = sha(token);
  const s = ACCOUNTS.sessions[key];
  if (!s) return null;
  if (s.exp < Date.now()) { delete ACCOUNTS.sessions[key]; atomicWrite(HUB_SESS, ACCOUNTS.sessions); return null; }
  return s.user;
}
function newSession(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  ACCOUNTS.sessions[sha(token)] = { user, exp: Date.now() + SESSION_MS };
  atomicWrite(HUB_SESS, ACCOUNTS.sessions);
  return token;
}

/* --------------------------- admin sessions ------------------------- */
function setAdminCookie(res, req, token) {
  const parts = [ADMIN_COOKIE + '=' + token, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + Math.floor(ADMIN_SESSION_MS / 1000)];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function clearAdminCookie(res, req) {
  const parts = [ADMIN_COOKIE + '=; Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (isSecure(req)) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}
function isAdmin(req) {
  const token = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const s = adminSessions[sha(token)];
  if (!s) return false;
  if (s.exp < Date.now()) { delete adminSessions[sha(token)]; atomicWrite(HUB_ADMINS, adminSessions); return false; }
  return true;
}
function newAdminSession() {
  const token = crypto.randomBytes(32).toString('base64url');
  adminSessions[sha(token)] = { exp: Date.now() + ADMIN_SESSION_MS };
  atomicWrite(HUB_ADMINS, adminSessions);
  return token;
}
function dropAdminSession(req) {
  const token = parseCookies(req.headers.cookie)[ADMIN_COOKIE];
  if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) {
    delete adminSessions[sha(token)];
    atomicWrite(HUB_ADMINS, adminSessions);
  }
}

/* --------------------------- rate limiting -------------------------- */
const authAttempts = new Map();
function attemptState(key) {
  const now = Date.now();
  let r = authAttempts.get(key);
  if (!r || r.until < now) { r = { n: 0, until: now + 15 * 60 * 1000 }; authAttempts.set(key, r); }
  return r;
}
function bump(key) { attemptState(key).n++; }
function clearAttempts(key) { authAttempts.delete(key); }

const hits = new Map();
function apiLimited(ip) {
  const now = Date.now();
  let r = hits.get(ip);
  if (!r || r.until < now) { r = { n: 0, until: now + 60000 }; hits.set(ip, r); }
  return ++r.n > 200;
}

/* ------------------------- issue reports -------------------------- */
/* Students report a faulty question straight from the practice screen.
   The question id travels with the report, so the exact paper question
   can be located without the student having to describe it. */
const HUB_REPORTS = path.join(HUB_DATA, 'reports.json');
const REPORTS = readJson(HUB_REPORTS, {});

const REPORT_REASONS = new Set([
  'wrong-answer', 'missing-part', 'unreadable', 'other'
]);
const MAX_REPORTS_PER_USER = 50;

/* Store a report.  Returns the created report or an error message. */
function addReport(user, body) {
  const site = typeof body.site === 'string' ? body.site : '';
  const qid = typeof body.qid === 'string' ? body.qid.slice(0, 80) : '';
  const reason = typeof body.reason === 'string' ? body.reason : '';
  const detail = typeof body.detail === 'string' ? body.detail.slice(0, 2000) : '';
  const screenshot = typeof body.screenshot === 'string' ? body.screenshot : '';

  if (!SITES.some(s => s.key === site)) return { error: 'Unknown site.' };
  if (!qid) return { error: 'Missing question id.' };
  if (!REPORT_REASONS.has(reason)) return { error: 'Unknown reason.' };

  // A screenshot is an inline data URL; keep only images and cap the size.
  let shot = '';
  if (screenshot) {
    const m = /^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(screenshot);
    if (m && m[2].length <= 1_500_000) shot = screenshot;
  }

  const list = Array.isArray(REPORTS[user]) ? REPORTS[user] : [];
  list.push({
    id: crypto.randomBytes(8).toString('hex'),
    site, qid, reason, detail, shot,
    created: Date.now(),
    status: 'open'
  });
  // keep the newest 50 per user
  while (list.length > MAX_REPORTS_PER_USER) list.shift();
  REPORTS[user] = list;
  return { report: list[list.length - 1] };
}

/* Flatten every user's reports into one list for the Monitor. */
function listReports() {
  const out = [];
  for (const user of Object.keys(REPORTS)) {
    const list = Array.isArray(REPORTS[user]) ? REPORTS[user] : [];
    for (const r of list) out.push(Object.assign({ user }, r));
  }
  out.sort((a, b) => (b.created || 0) - (a.created || 0));
  return out;
}

/* ------------------------------ helpers ----------------------------- */
function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0, done = false;
    req.on('data', c => {
      if (done) return;
      len += c.length;
      if (len > MAX_BODY) { done = true; reject(new Error('Payload too large')); req.destroy(); }
      else chunks.push(c);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', () => { if (!done) { done = true; reject(new Error('Request error')); } });
  });
}
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const BLOCK_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
function cloneJson(v, depth) {
  depth = depth || 0;
  if (depth > 8) return undefined;
  if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) return v;
  if (Array.isArray(v)) return v.slice(0, 5000).map(x => cloneJson(x, depth + 1)).filter(x => x !== undefined);
  if (typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).slice(0, 20000)) {
      if (BLOCK_KEYS.has(k) || k.length > 200) continue;
      const c = cloneJson(v[k], depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}
// Chemistry carries only quiz state; Economics additionally keeps revision notes (ns).
function sanitizeState(body, withNotes) {
  const b = isObj(body) ? body : {};
  const out = { s: cloneJson(isObj(b.s) ? b.s : {}, 0) };
  if (withNotes) out.ns = cloneJson(isObj(b.ns) ? b.ns : {}, 0);
  if (!isObj(out.s) || (withNotes && !isObj(out.ns))) throw new Error('Invalid data');
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_BODY) throw new Error('Data too large');
  return out;
}

/* ------------------------------ routing ----------------------------- */
// 返回匹配的站点；都不匹配说明是门户页（root 路径）
function pickSite(pathname) {
  for (const s of SITES) {
    if (pathname === s.prefix) return { site: s, rest: '/' };
    if (pathname.startsWith(s.prefix + '/')) return { site: s, rest: pathname.slice(s.prefix.length) };
  }
  return null;
}

/* --------------------------- admin report --------------------------- */
// Only questions the learner actually answered are counted: MCQ entries need a
// mark in `marks`, structured questions need a submitted score in `sq`.
function buildReport() {
  const users = Object.keys(ACCOUNTS.users).sort();
  const out = [];
  for (const user of users) {
    const rec = ACCOUNTS.users[user] || {};
    const sites = [];
    let totalDone = 0, totalCorrect = 0;
    for (const s of SITES) {
      const st = readJson(STORES[s.key].stateFile(user), null);
      if (!st || !isObj(st.s)) continue;
      const state = st.s;
      const marks = isObj(state.marks) ? state.marks : {};
      const sq = isObj(state.sq) ? state.sq : {};
      const idx = QINDEX[s.key];
      const byTopic = new Map();
      const add = (id, correct) => {
        const meta = idx.get(id) || { unit: null, sub: 'Unknown topic' };
        const key = (meta.unit === null || meta.unit === undefined ? '' : meta.unit + ' · ') + meta.sub;
        let t = byTopic.get(key);
        if (!t) { t = { topic: key, done: 0, correct: 0 }; byTopic.set(key, t); }
        t.done++;
        if (correct) t.correct++;
      };
      for (const id of Object.keys(marks)) {
        const v = marks[id];
        if (v !== 'right' && v !== 'wrong') continue;
        add(id, v === 'right');
      }
      for (const id of Object.keys(sq)) {
        const e = sq[id];
        if (!e || !Array.isArray(e.scores)) continue;   // started but never submitted
        add(id, e.mark === 'right');
      }
      if (!byTopic.size) continue;
      const topics = [...byTopic.values()].sort((a, b) => b.done - a.done || a.topic.localeCompare(b.topic));
      const done = topics.reduce((a, t) => a + t.done, 0);
      const correct = topics.reduce((a, t) => a + t.correct, 0);
      totalDone += done;
      totalCorrect += correct;
      sites.push({
        key: s.key,
        label: s.label,
        done,
        correct,
        rate: done ? Math.round(correct / done * 100) : null,
        updatedAt: st.updatedAt || 0,
        topics,
      });
    }
    out.push({
      user,
      created: rec.created || 0,
      totalDone,
      totalCorrect,
      rate: totalDone ? Math.round(totalCorrect / totalDone * 100) : null,
      lastActive: sites.reduce((a, x) => Math.max(a, x.updatedAt || 0), 0),
      sites,
    });
  }
  out.sort((a, b) => b.totalDone - a.totalDone || a.user.localeCompare(b.user));
  return { ok: true, generatedAt: Date.now(), users: out };
}

/* ------------------------------ server ------------------------------ */
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');

  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }

  /* 站点前缀必须带尾斜杠，否则页面里的相对路径（api/…、img/…）会解析到根目录 */
  for (const s of SITES) {
    if (pathname === s.prefix) {
      const q = req.url.indexOf('?');
      const qs = q >= 0 ? req.url.slice(q) : '';
      res.writeHead(301, { 'Location': s.prefix + '/' + qs });
      return res.end();
    }
  }

  const picked = pickSite(pathname);

  /* ---------------- portal (root) ---------------- */
  if (!picked) {
    /* admin monitor API — lives at the hub root so it can see all three sites */
    if (pathname === '/api/admin/login' && req.method === 'POST') {
      const ip0 = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      const k = ip0 + '|admin';
      if (attemptState(k).n >= 8)
        return json(res, 429, { ok: false, error: 'Too many attempts. Try again in 15 minutes.' });
      let body;
      try { body = await readBody(req); } catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }
      const pass = typeof body.pass === 'string' ? body.pass : '';
      const a = Buffer.from(sha(pass)), b = Buffer.from(sha(ADMIN_PASS));
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        bump(k);
        return json(res, 401, { ok: false, error: 'Wrong passphrase.' });
      }
      clearAttempts(k);
      setAdminCookie(res, req, newAdminSession());
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/logout' && req.method === 'POST') {
      dropAdminSession(req);
      clearAdminCookie(res, req);
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/report' && req.method === 'GET') {
      if (!isAdmin(req)) return json(res, 401, { ok: false, error: 'Not authorised.' });
      return json(res, 200, buildReport());
    }
    /* issue reports collected from the three practice sites */
    if (pathname === '/api/admin/reports' && req.method === 'GET') {
      if (!isAdmin(req)) return json(res, 401, { ok: false, error: 'Not authorised.' });
      return json(res, 200, { ok: true, reports: listReports() });
    }
    if (pathname === '/api/admin/report-status' && req.method === 'POST') {
      if (!isAdmin(req)) return json(res, 401, { ok: false, error: 'Not authorised.' });
      let body;
      try { body = await readBody(req); }
      catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }
      const user = typeof body.user === 'string' ? body.user : '';
      const id = typeof body.id === 'string' ? body.id : '';
      const status = body.status === 'fixed' ? 'fixed' : body.status === 'dismissed' ? 'dismissed' : 'open';
      const list = Array.isArray(REPORTS[user]) ? REPORTS[user] : null;
      if (!list) return json(res, 404, { ok: false, error: 'Report not found.' });
      const rec = list.find(r => r.id === id);
      if (!rec) return json(res, 404, { ok: false, error: 'Report not found.' });
      rec.status = status;
      await atomicWrite(HUB_REPORTS, REPORTS);
      return json(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/delete-user' && req.method === 'POST') {
      if (!isAdmin(req)) return json(res, 401, { ok: false, error: 'Not authorised.' });
      let body;
      try { body = await readBody(req); }
      catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }
      const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
      if (!/^[a-z0-9_]{3,20}$/.test(username))
        return json(res, 400, { ok: false, error: 'Invalid username.' });
      if (!Object.prototype.hasOwnProperty.call(ACCOUNTS.users, username))
        return json(res, 404, { ok: false, error: 'Account not found.' });

      // Remove the shared identity, every login session, and all three progress files.
      delete ACCOUNTS.users[username];
      let sessionsChanged = false;
      for (const key of Object.keys(ACCOUNTS.sessions)) {
        if (ACCOUNTS.sessions[key] && ACCOUNTS.sessions[key].user === username) {
          delete ACCOUNTS.sessions[key];
          sessionsChanged = true;
        }
      }
      await atomicWrite(HUB_USERS, ACCOUNTS.users);
      if (sessionsChanged) await atomicWrite(HUB_SESS, ACCOUNTS.sessions);
      for (const s of SITES) {
        try { await fs.promises.unlink(STORES[s.key].stateFile(username)); }
        catch (e) { if (e.code !== 'ENOENT') console.error('[storage] progress delete failed:', e.message); }
      }
      return json(res, 200, { ok: true, username });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false });
    if (pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (pathname === '/admin' || pathname === '/admin/') {
      res.writeHead(301, { 'Location': '/admin.html' });
      return res.end();
    }
    if (pathname.startsWith('/api/')) return json(res, 404, { ok: false, error: 'Not found' });
    const name = PORTAL_FILES.has(pathname.slice(1)) || pathname === '/admin.html'
      ? pathname.slice(1) : 'index.html';
    const file = path.join(ROOT, name);
    if (!file.startsWith(ROOT + path.sep)) { res.writeHead(403); return res.end(); }
    return fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {
        'Content-Type': name.endsWith('.webp') ? 'image/webp' : 'text/html; charset=utf-8',
        'Content-Length': st.size,
        'Cache-Control': name === 'index.html' || name === 'admin.html' ? 'no-cache' : 'public, max-age=86400'
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  const store = STORES[picked.site.key];
  const rest = picked.rest;

  /* same-origin static question images (high resolution, cached) */
  const imgMatch = /^\/img\/(q|sq|ms|ab)\/([A-Za-z0-9_.-]+\.(?:png|webp))$/.exec(rest);
  if (imgMatch && (req.method === 'GET' || req.method === 'HEAD')) {
    const base = path.join(picked.site.root, 'img', imgMatch[1]);
    const file = path.join(base, imgMatch[2]);
    if (!file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
    return fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); return res.end(); }
      res.writeHead(200, {
        'Content-Type': imgMatch[2].endsWith('.png') ? 'image/png' : 'image/webp',
        'Content-Length': st.size,
        'Cache-Control': 'public, max-age=31536000, immutable'
      });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(file).pipe(res);
    });
  }

  if (rest === '/' || rest === '/index.html') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { ok: false });
    const file = path.join(picked.site.root, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  }
  if (rest === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (!rest.startsWith('/api/')) return json(res, 404, { ok: false });

  const withNotes = picked.site.key === 'econ';

  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  if (apiLimited(ip)) return json(res, 429, { ok: false, error: 'Too many requests. Please try again shortly.' });
  // CSRF protection: SameSite=Lax session cookie + JSON-only API + gateway sharecode.
  // Do NOT compare Origin with Host here: the reverse proxy rewrites Host internally.

  try {
    /* status */
    if (rest === '/api/me' && req.method === 'GET') {
      return json(res, 200, { ok: true, user: currentUser(req) });
    }

    /* register — shared across the whole hub */
    if (rest === '/api/register' && req.method === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      const password = typeof b.password === 'string' ? b.password : '';
      if (!/^[a-z0-9_]{3,20}$/.test(username))
        return json(res, 400, { ok: false, error: 'Username must be 3–20 letters, numbers or underscores.' });
      if (password.length < 6 || password.length > 128)
        return json(res, 400, { ok: false, error: 'Password must be 6–128 characters.' });
      const key = ip + '|' + username + '|reg';
      if (attemptState(key).n >= 10)
        return json(res, 429, { ok: false, error: 'Too many attempts. Try again in 15 minutes.' });
      if (ACCOUNTS.users[username]) {
        bump(key);
        return json(res, 409, { ok: false, error: 'That username is already taken.' });
      }
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = (await scrypt(password, salt)).toString('hex');
      ACCOUNTS.users[username] = { salt, hash, created: Date.now() };
      await atomicWrite(HUB_USERS, ACCOUNTS.users);
      setSessionCookie(res, req, newSession(username));
      clearAttempts(key);
      return json(res, 200, { ok: true, user: username });
    }

    /* login — shared across the whole hub */
    if (rest === '/api/login' && req.method === 'POST') {
      const b = await readBody(req);
      const username = String(b.username || '').trim().toLowerCase();
      const password = typeof b.password === 'string' ? b.password : '';
      if (!/^[a-z0-9_]{3,20}$/.test(username) || password.length < 6 || password.length > 128) {
        bump(ip + '|bad');
        return json(res, 401, { ok: false, error: 'Wrong username or password.' });
      }
      const key = ip + '|' + username + '|login';
      if (attemptState(key).n >= 10)
        return json(res, 429, { ok: false, error: 'Too many attempts. Try again in 15 minutes.' });
      const rec = ACCOUNTS.users[username];
      if (!rec) { bump(key); return json(res, 401, { ok: false, error: 'Wrong username or password.' }); }
      const calc = (await scrypt(password, rec.salt)).toString('hex');
      const a = Buffer.from(calc, 'hex'), bb = Buffer.from(rec.hash, 'hex');
      if (a.length !== bb.length || !crypto.timingSafeEqual(a, bb)) {
        bump(key);
        return json(res, 401, { ok: false, error: 'Wrong username or password.' });
      }
      setSessionCookie(res, req, newSession(username));
      clearAttempts(key);
      return json(res, 200, { ok: true, user: username });
    }

    /* logout — ends the shared session, so all three sites log out together */
    if (rest === '/api/logout' && req.method === 'POST') {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      if (token && /^[A-Za-z0-9_-]{43}$/.test(token)) {
        delete ACCOUNTS.sessions[sha(token)];
        await atomicWrite(HUB_SESS, ACCOUNTS.sessions);
      }
      clearSessionCookie(res, req);
      return json(res, 200, { ok: true });
    }

    /* cloud state — per site, shared identity */
    if (rest === '/api/state' && req.method === 'GET') {
      const user = currentUser(req);
      if (!user) return json(res, 401, { ok: false, error: 'Please log in.' });
      const st = readJson(store.stateFile(user), null);
      const state = st && isObj(st) ? { s: st.s || {} } : null;
      if (withNotes && state) state.ns = st.ns || {};
      return json(res, 200, { ok: true, user, state, updatedAt: st && st.updatedAt ? st.updatedAt : 0 });
    }
    if (rest === '/api/state' && req.method === 'PUT') {
      const user = currentUser(req);
      if (!user) return json(res, 401, { ok: false, error: 'Please log in.' });
      const state = sanitizeState(await readBody(req), withNotes);
      const updatedAt = Date.now();
      const payload = withNotes ? { s: state.s, ns: state.ns, updatedAt } : { s: state.s, updatedAt };
      await atomicWrite(store.stateFile(user), payload);
      return json(res, 200, { ok: true, updatedAt });
    }

    /* issue report — students flag a faulty question from the practice screen.
       Requires a login so a report can be traced and follow-up questions
       can be asked; the question id is attached automatically. */
    if (rest === '/api/report' && req.method === 'POST') {
      const user = currentUser(req);
      if (!user) return json(res, 401, { ok: false, error: 'Please log in to report a problem.' });
      let body;
      try { body = await readBody(req); }
      catch (e) { return json(res, 400, { ok: false, error: 'Bad request' }); }
      const out = addReport(user, body || {});
      if (out.error) return json(res, 400, { ok: false, error: out.error });
      await atomicWrite(HUB_REPORTS, REPORTS);
      return json(res, 200, { ok: true, id: out.report.id });
    }

    return json(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    console.error('[api] error:', err.message);
    return json(res, 400, { ok: false, error: err.message || 'Request failed' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Practice hub listening on http://0.0.0.0:' + PORT +
    '  (A Level Chemistry /alchem/ , IGCSE Chemistry /chem/ , IGCSE Economics /econ/)');
});
