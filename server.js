// CleanConnect USA — API (ads, site settings, sales leads, media)
// Storage: Postgres when DATABASE_URL is set, otherwise local files (dev only).
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 10000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SECRET = process.env.TOKEN_SECRET || ADMIN_PASSWORD + '-cc';
const ORIGINS = (process.env.ALLOWED_ORIGINS || '*').split(',').map(s => s.trim());
const MAX_MEDIA = 40 * 1024 * 1024;

let pg = null; try { pg = require('pg'); } catch (e) { /* dev without pg */ }
const DBURL = process.env.DATABASE_URL;
const pool = DBURL && pg ? new pg.Pool({ connectionString: DBURL, ssl: /render\.com/.test(DBURL) ? { rejectUnauthorized: false } : false }) : null;

/* ---------- storage ---------- */
const DATA_DIR = path.join(__dirname, '.data');
const store = {
  async init() {
    if (pool) {
      await pool.query(`create table if not exists kv(key text primary key, val jsonb not null);
        create table if not exists media(id text primary key, type text not null, data bytea not null, created timestamptz default now());`);
    } else fs.mkdirSync(path.join(DATA_DIR, 'media'), { recursive: true });
  },
  async get(key, def) {
    if (pool) { const r = await pool.query('select val from kv where key=$1', [key]); return r.rows[0] ? r.rows[0].val : def; }
    try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, encodeURIComponent(key) + '.json'), 'utf8')); } catch (e) { return def; }
  },
  async set(key, val) {
    if (pool) return pool.query('insert into kv(key,val) values($1,$2) on conflict(key) do update set val=excluded.val', [key, JSON.stringify(val)]);
    fs.writeFileSync(path.join(DATA_DIR, encodeURIComponent(key) + '.json'), JSON.stringify(val));
  },
  async putMedia(id, type, buf) {
    if (pool) return pool.query('insert into media(id,type,data) values($1,$2,$3)', [id, type, buf]);
    fs.writeFileSync(path.join(DATA_DIR, 'media', id), buf); fs.writeFileSync(path.join(DATA_DIR, 'media', id + '.type'), type);
  },
  async getMedia(id) {
    if (pool) { const r = await pool.query('select type,data from media where id=$1', [id]); return r.rows[0] || null; }
    try { return { type: fs.readFileSync(path.join(DATA_DIR, 'media', id + '.type'), 'utf8'), data: fs.readFileSync(path.join(DATA_DIR, 'media', id)) }; } catch (e) { return null; }
  },
  async list(prefix) {
    if (pool) { const r = await pool.query("select val from kv where key like $1 escape '\\'", [prefix.replace(/[\\%_]/g, c => '\\' + c) + '%']); return r.rows.map(x => x.val); }
    const enc = encodeURIComponent; return fs.readdirSync(DATA_DIR).filter(f => f.endsWith('.json') && decodeURIComponent(f.slice(0, -5)).startsWith(prefix)).map(f => { try { return JSON.parse(fs.readFileSync(path.join(DATA_DIR, f), 'utf8')); } catch (e) { return null; } }).filter(Boolean);
  },
  async del(key) {
    if (pool) return pool.query('delete from kv where key=$1', [key]);
    try { fs.unlinkSync(path.join(DATA_DIR, encodeURIComponent(key) + '.json')); } catch (e) {}
  },
  async delMedia(id) {
    if (pool) return pool.query('delete from media where id=$1', [id]);
    try { fs.unlinkSync(path.join(DATA_DIR, 'media', id)); fs.unlinkSync(path.join(DATA_DIR, 'media', id + '.type')); } catch (e) {}
  }
};

/* ---------- helpers ---------- */
function cors(req, res) {
  const o = req.headers.origin;
  const ok = ORIGINS.includes('*') || (o && ORIGINS.includes(o));
  res.setHeader('Access-Control-Allow-Origin', ok ? (o || '*') : ORIGINS[0]);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
}
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); }
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', c => { n += c.length; if (n > limit) { reject(Object.assign(new Error('too large'), { code: 413 })); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}
async function json(req) { const b = await readBody(req, 2 * 1024 * 1024); try { return JSON.parse(b.toString('utf8') || '{}'); } catch (e) { throw Object.assign(new Error('bad json'), { code: 400 }); } }
const sign = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
function makeToken() { const p = String(Date.now() + 12 * 3600e3); return p + '.' + sign(p); }
function authed(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, ''); const [p, s] = t.split('.');
  if (!p || !s || !ADMIN_PASSWORD) return false;
  const good = sign(p); if (good.length !== s.length || !crypto.timingSafeEqual(Buffer.from(good), Buffer.from(s))) return false;
  return +p > Date.now();
}
const str = (v, n) => String(v == null ? '' : v).slice(0, n);
const httpsUrl = v => /^https:\/\/[^\s"'<>]+$/.test(v || '') ? str(v, 500) : '';
const today = () => new Date().toISOString().slice(0, 10);
function cleanAd(a) {
  return { id: str(a.id || crypto.randomUUID(), 64), title: str(a.title, 120), text: str(a.text, 600), cta: str(a.cta, 40), link: httpsUrl(a.link),
    media: /^[a-f0-9-]{36}$/.test(a.media || '') ? a.media : '', mediaType: /^(image|video)\/[\w.+-]+$/.test(a.mediaType || '') ? a.mediaType : '',
    youtube: /^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(a.youtube || '') ? str(a.youtube, 300) : '',
    placement: ['top', 'hero', 'section'].includes(a.placement) ? a.placement : 'section', sponsor: str(a.sponsor, 80),
    start: /^\d{4}-\d{2}-\d{2}$/.test(a.start || '') ? a.start : '', end: /^\d{4}-\d{2}-\d{2}$/.test(a.end || '') ? a.end : '', active: !!a.active };
}
function cleanSettings(s) {
  return { whatsapp: str(s.whatsapp, 20).replace(/[^\d]/g, ''), email: /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s.email || '') ? str(s.email, 120) : '',
    announce: str(s.announce, 200), announceLink: httpsUrl(s.announceLink), instagram: str(s.instagram, 40).replace(/[^A-Za-z0-9._]/g, '') };
}

/* ---------- user accounts ---------- */
const scrypt = (pw, salt) => new Promise((ok, no) => crypto.scrypt(pw, salt, 64, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const emailKey = e => 'user:' + crypto.createHash('sha256').update(String(e).trim().toLowerCase()).digest('hex');
const signU = p => crypto.createHmac('sha256', SECRET + ':u').update(p).digest('base64url');
function userToken(id) { const p = Buffer.from(JSON.stringify({ id, exp: Date.now() + 30 * 864e5 })).toString('base64url'); return p + '.' + signU(p); }
function userFrom(req) {
  const t = (req.headers.authorization || '').replace(/^Bearer /, ''); const [p, s] = t.split('.'); if (!p || !s) return null;
  const g = signU(p); if (g.length !== s.length || !crypto.timingSafeEqual(Buffer.from(g), Buffer.from(s))) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o.id : null; } catch (e) { return null; }
}
const authTries = new Map();
function tooMany(k) { const t = authTries.get(k) || { n: 0, at: 0 }; if (Date.now() - t.at > 15 * 60e3) { authTries.set(k, { n: 0, at: Date.now() }); return false; } return t.n >= 10; }
function bump(k) { const t = authTries.get(k) || { n: 0, at: Date.now() }; t.n++; authTries.set(k, t); }
const ROLES = ['client', 'company', 'indep', 'helper', 'employee'];
const SITE_URL = (process.env.SITE_URL || 'https://cleanconnect-usa.onrender.com').replace(/\/$/, '');
const sha = x => crypto.createHash('sha256').update(String(x)).digest('hex');
const esc = x => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function phoneKey(v) { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 && d.length <= 15 ? d.slice(-10) : ''; }
function maskEmail(e) { const [a, d] = e.split('@'); const [h, ...t] = d.split('.'); return a.slice(0, 2) + '•'.repeat(Math.max(2, a.length - 2)) + '@' + h[0] + '•'.repeat(Math.max(2, h.length - 1)) + '.' + t.join('.'); }
/* Email: Brevo (BREVO_API_KEY) or Resend (RESEND_API_KEY); MAIL_FROM is the verified sender address */
const MAIL_FROM = process.env.MAIL_FROM || '';
const mailReady = () => !!(MAIL_FROM && (process.env.BREVO_API_KEY || process.env.RESEND_API_KEY));
async function sendMail(to, subject, html) {
  let r;
  if (process.env.BREVO_API_KEY) r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ sender: { name: 'CleanConnect USA', email: MAIL_FROM }, to: [{ email: to }], subject, htmlContent: html }) });
  else r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { Authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ from: 'CleanConnect USA <' + MAIL_FROM + '>', to: [to], subject, html }) });
  if (!r.ok) throw new Error(r.status + ' ' + (await r.text()).slice(0, 200));
}
const RESET_MAIL = {
  en: { subj: 'Reset your CleanConnect password', hi: 'Hi {n},', body: 'Tap the button below to choose a new password. The link works for 1 hour.', btn: 'Choose new password', foot: "If you didn't ask for this, ignore this email — your password stays the same. Support on WhatsApp: (351) 356-4939" },
  pt: { subj: 'Recupere sua senha do CleanConnect', hi: 'Olá {n},', body: 'Toque no botão abaixo para criar uma nova senha. O link vale por 1 hora.', btn: 'Criar nova senha', foot: 'Se você não pediu isso, ignore este e-mail — sua senha continua a mesma. Suporte no WhatsApp: (351) 356-4939' },
  es: { subj: 'Recupera tu contraseña de CleanConnect', hi: 'Hola {n},', body: 'Toca el botón para crear una nueva contraseña. El enlace vale por 1 hora.', btn: 'Crear nueva contraseña', foot: 'Si no lo pediste, ignora este correo — tu contraseña no cambia. Soporte por WhatsApp: (351) 356-4939' } };
async function userRoutes(req, res, p) {
  if (p === '/api/auth/signup' && req.method === 'POST') {
    const b = await json(req); const email = str(b.email, 120).trim().toLowerCase(), name = str(b.name, 80).trim(), pw = String(b.password || '');
    if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(email)) return send(res, 400, { error: 'invalid_email' });
    if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'weak_password' });
    if (!name) return send(res, 400, { error: 'name_required' });
    const role = ROLES.includes(b.role) ? b.role : '', phone = phoneKey(b.phone);
    const k = emailKey(email); if (await store.get(k, null)) return send(res, 409, { error: 'email_exists' });
    const salt = crypto.randomBytes(16).toString('hex'); const lang = ['en', 'pt', 'es'].includes(b.lang) ? b.lang : ''; const ref = /^mkt-[a-f0-9]{8}$/.test(b.ref || '') ? b.ref : ''; const u = { id: crypto.randomUUID(), email, name, role, roles: role ? [role] : [], phone, lang, ref, status: 'incomplete', salt, hash: await scrypt(pw, salt), created: Date.now() };
    await store.set(k, u); const idx = await store.get('users', []); idx.unshift({ id: u.id, email, name, role, phone, created: u.created, status: 'incomplete', ref }); await store.set('users', idx.slice(0, 50000));
    return send(res, 200, { token: userToken(u.id), user: { id: u.id, email, name, role, lang } });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    const b = await json(req); const email = str(b.email, 120).trim().toLowerCase(); const ip = (req.headers['x-forwarded-for'] || '').split(',')[0];
    if (tooMany(ip + email)) return send(res, 429, { error: 'too_many' });
    const u = await store.get(emailKey(email), null); const h = u ? await scrypt(String(b.password || ''), u.salt) : '';
    if (!u || !crypto.timingSafeEqual(Buffer.from(h.padEnd(128, '0')), Buffer.from(u.hash.padEnd(128, '0')))) { bump(ip + email); return send(res, 401, { error: 'wrong_login' }); }
    if (u.status === 'suspended') return send(res, 403, { error: 'suspended' });
    return send(res, 200, { token: userToken(u.id), user: { id: u.id, email: u.email, name: u.name, role: u.role || '', lang: u.lang || '' } });
  }
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
  if (p === '/api/auth/forgot' && req.method === 'POST') { // email a one-hour reset link; same answer whether or not the account exists
    const b = await json(req); const email = str(b.email, 120).trim().toLowerCase(); const lang = ['en', 'pt', 'es'].includes(b.lang) ? b.lang : 'en';
    if (tooMany('f' + ip) || tooMany('f' + email)) return send(res, 429, { error: 'too_many' }); bump('f' + ip); bump('f' + email);
    if (!mailReady()) return send(res, 200, { ok: true, mail: false });
    const u = await store.get(emailKey(email), null);
    if (u) { const tok = crypto.randomBytes(32).toString('base64url'); await store.set('reset:' + sha(tok), { k: emailKey(email), exp: Date.now() + 3600e3 });
      const link = SITE_URL + '/login/#reset=' + tok; const m = RESET_MAIL[lang];
      sendMail(u.email, m.subj, `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#253047"><h2 style="color:#D95789">CleanConnect USA</h2><p>${m.hi.replace('{n}', esc(u.name))}</p><p>${m.body}</p><p><a href="${link}" style="display:inline-block;background:#EC78A6;color:#fff;padding:14px 22px;border-radius:12px;text-decoration:none;font-weight:bold">${m.btn}</a></p><p style="color:#788296;font-size:13px">${m.foot}</p></div>`).catch(e => console.error('mail failed', e.message)); }
    return send(res, 200, { ok: true, mail: true });
  }
  if (p === '/api/auth/reset' && req.method === 'POST') {
    const b = await json(req); const key = 'reset:' + sha(String(b.token || '')); const r = await store.get(key, null);
    if (!r || r.exp < Date.now()) return send(res, 400, { error: 'link_expired' });
    const pw = String(b.password || ''); if (pw.length < 8 || pw.length > 200) return send(res, 400, { error: 'weak_password' });
    const u = await store.get(r.k, null); if (!u) return send(res, 400, { error: 'link_expired' });
    u.salt = crypto.randomBytes(16).toString('hex'); u.hash = await scrypt(pw, u.salt); await store.set(r.k, u); await store.set(key, { exp: 0 });
    return send(res, 200, { token: userToken(u.id), user: { id: u.id, email: u.email, name: u.name, role: u.role || '' } });
  }
  if (p === '/api/auth/find-email' && req.method === 'POST') { // shows a masked hint, never the full address
    const b = await json(req); const ph = phoneKey(b.phone); if (!ph) return send(res, 400, { error: 'invalid_phone' });
    if (tooMany('e' + ip)) return send(res, 429, { error: 'too_many' }); bump('e' + ip);
    const hits = (await store.get('users', [])).filter(x => x.phone && x.phone === ph).slice(0, 3).map(x => maskEmail(x.email));
    return send(res, 200, { emails: hits });
  }
  if (p === '/api/me' || p === '/api/state') {
    const id = userFrom(req); if (!id) return send(res, 401, { error: 'login_required' });
    if (p === '/api/me') { const idx = await store.get('users', []); const u = idx.find(x => x.id === id); return u ? send(res, 200, { user: u }) : send(res, 401, { error: 'login_required' }); }
    if (req.method === 'GET') return send(res, 200, { state: await store.get('state:' + id, null) });
    if (req.method === 'PUT') { const raw = await readBody(req, 3 * 1024 * 1024); let st; try { st = JSON.parse(raw.toString('utf8')).state; } catch (e) { return send(res, 400, { error: 'bad json' }); }
      await store.set('state:' + id, { json: JSON.stringify(st || {}).slice(0, 3 * 1024 * 1024), ts: Date.now() }); return send(res, 200, { ok: true }); }
  }
  return false;
}
const loginTries = new Map();
let extRoute = null, ext2Route = null, gihRoute = null, mktRoute = null;

/* ---------- routes ---------- */
async function route(req, res) {
  cors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  const u = new URL(req.url, 'http://x'); const p = u.pathname;
  if (p === '/' || p === '/api/health') return send(res, 200, { ok: true, db: !!pool });

  if (p === '/api/public' && req.method === 'GET') {
    const ads = (await store.get('ads', [])).filter(a => a.active && (!a.start || a.start <= today()) && (!a.end || a.end >= today()));
    res.setHeader('Cache-Control', 'public, max-age=30');
    return send(res, 200, { ads, settings: await store.get('settings', {}) });
  }
  if (p.startsWith('/media/') && req.method === 'GET') {
    const id = p.slice(7); if (!/^[a-f0-9-]{36}$/.test(id)) return send(res, 404, { error: 'not found' });
    if (await store.get('doc:' + id, null)) return send(res, 404, { error: 'not found' });
    const m = await store.getMedia(id); if (!m) return send(res, 404, { error: 'not found' });
    const buf = Buffer.from(m.data); const range = req.headers.range;
    const head = { 'Content-Type': m.type, 'Cache-Control': 'public, max-age=86400', 'Accept-Ranges': 'bytes' };
    if (range) { // video seeking on iPhone needs range requests
      const [a, b] = range.replace('bytes=', '').split('-'); const start = +a || 0; const end = b ? Math.min(+b, buf.length - 1) : buf.length - 1;
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 }); return res.end(buf.subarray(start, end + 1));
    }
    res.writeHead(200, { ...head, 'Content-Length': buf.length }); return res.end(buf);
  }
  { const r = await mktRoute(req, res, p); if (r !== false) return; }
  { const r = await gihRoute(req, res, p); if (r !== false) return; }
  { const r = await ext2Route(req, res, p); if (r !== false) return; }
  { const r = await extRoute(req, res, p); if (r !== false) return; }
  if (p.startsWith('/api/auth/') || p === '/api/me' || p === '/api/state') { const r = await userRoutes(req, res, p); if (r !== false) return; }
  if (p === '/api/lead' && req.method === 'POST') {
    const b = await json(req); const lead = { id: crypto.randomUUID(), name: str(b.name, 80), contact: str(b.contact, 120), company: str(b.company, 120), msg: str(b.msg, 1000), lang: str(b.lang, 5), ts: Date.now(), done: false };
    if (!lead.name || !lead.contact) return send(res, 400, { error: 'name and contact required' });
    const leads = await store.get('leads', []); leads.unshift(lead); await store.set('leads', leads.slice(0, 2000)); return send(res, 200, { ok: true });
  }
  if (p === '/api/login' && req.method === 'POST') {
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0]; const t = loginTries.get(ip) || { n: 0, at: 0 };
    if (t.n >= 8 && Date.now() - t.at < 15 * 60e3) return send(res, 429, { error: 'too many attempts, wait 15 minutes' });
    const b = await json(req); const ok = ADMIN_PASSWORD && typeof b.password === 'string' && b.password.length === ADMIN_PASSWORD.length && crypto.timingSafeEqual(Buffer.from(b.password), Buffer.from(ADMIN_PASSWORD));
    if (!ok) { loginTries.set(ip, { n: t.n + 1, at: Date.now() }); return send(res, 401, { error: 'wrong password' }); }
    loginTries.delete(ip); return send(res, 200, { token: makeToken() });
  }
  if (p.startsWith('/api/admin/')) {
    if (!authed(req)) return send(res, 401, { error: 'login required' });
    if (p === '/api/admin/data' && req.method === 'GET') return send(res, 200, { ads: await store.get('ads', []), settings: await store.get('settings', {}), leads: await store.get('leads', []), users: await store.get('users', []) });
    if (p === '/api/admin/ads' && req.method === 'PUT') { const b = await json(req); const ads = (Array.isArray(b.ads) ? b.ads : []).slice(0, 100).map(cleanAd); await store.set('ads', ads); return send(res, 200, { ads }); }
    if (p === '/api/admin/settings' && req.method === 'PUT') { const s = cleanSettings(await json(req)); await store.set('settings', s); return send(res, 200, { settings: s }); }
    if (p === '/api/admin/leads' && req.method === 'PUT') { const b = await json(req); await store.set('leads', (b.leads || []).slice(0, 2000)); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/userpass' && req.method === 'POST') { const b = await json(req); const k = emailKey(b.email); const u = await store.get(k, null); if (!u) return send(res, 404, { error: 'user not found' });
      const pw = String(b.password || ''); if (pw.length < 8) return send(res, 400, { error: 'weak_password' }); u.salt = crypto.randomBytes(16).toString('hex'); u.hash = await scrypt(pw, u.salt); await store.set(k, u); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/media' && req.method === 'POST') {
      const type = String(req.headers['content-type'] || ''); if (!/^(image\/(jpeg|png|webp|gif)|video\/(mp4|webm|quicktime))$/.test(type)) return send(res, 415, { error: 'use JPG, PNG, WEBP, GIF, MP4, WEBM or MOV' });
      const buf = await readBody(req, MAX_MEDIA); const id = crypto.randomUUID(); await store.putMedia(id, type, buf); return send(res, 200, { id, type, size: buf.length });
    }
    if (p.startsWith('/api/admin/media/') && req.method === 'DELETE') { const id = p.split('/').pop(); if (/^[a-f0-9-]{36}$/.test(id)) await store.delMedia(id); return send(res, 200, { ok: true }); }
  }
  send(res, 404, { error: 'not found' });
}

store.init().then(() => {
  extRoute = require('./ext')({ store, send, json, readBody, userFrom, authed, str, tooMany, bump });
  ext2Route = require('./ext2')({ store, send, json, readBody, userFrom, authed, str, tooMany, bump, emailKey, userToken });
  mktRoute = require('./mkt')({ store, send, json, readBody, authed, str });
  gihRoute = require('./gih')({ store, send, json, readBody, userFrom, authed, str, tooMany, bump, helpers: ext2Route.helpers });
  http.createServer((req, res) => route(req, res).catch(e => { console.error(e); if (!res.headersSent) send(res, e.code === 413 ? 413 : e.code === 400 ? 400 : 500, { error: e.message }); }))
    .listen(PORT, () => console.log('CleanConnect API on', PORT, pool ? '(postgres)' : '(files)'));
}).catch(e => { console.error('startup failed', e); process.exit(1); });
