// CleanConnect USA — account status & approval, company application, insurance, private documents,
// professional résumé, plans and GIH limits. Admin actions are audited.
const crypto = require('crypto');

module.exports = function ext2(ctx) {
  const { store, send, json, readBody, userFrom, authed, str, tooMany, bump, emailKey, userToken } = ctx;
  const today = () => new Date().toISOString().slice(0, 10);
  const ROLES = ['client', 'company', 'indep', 'helper', 'employee'];
  const STATUS = ['incomplete', 'pending_verification', 'pending_approval', 'info_requested', 'approved', 'verified', 'refused', 'suspended'];
  const BADGES = ['business', 'insurance', 'pro'];
  const PLANS = ['bronze', 'silver', 'gold', 'diamond'];
  const GIH_DEFAULT = {
    bronze: { texts: 5, videos: 1, maxSec: 5, narration: false, scheduled: false, autopilot: false, memory: 'basic' },
    silver: { texts: 15, videos: 3, maxSec: 10, narration: true, scheduled: true, autopilot: false, memory: 'full' },
    gold: { texts: 40, videos: 8, maxSec: 15, narration: true, scheduled: true, autopilot: true, memory: 'advanced' },
    diamond: { texts: 100, videos: 20, maxSec: 30, narration: true, scheduled: true, autopilot: true, memory: 'premium' } };
  const locks = new Map();
  async function lock(key, fn) { const prev = locks.get(key) || Promise.resolve(); let done; const p = new Promise(r => (done = r)); locks.set(key, prev.then(() => p)); await prev; try { return await fn(); } finally { done(); if (locks.get(key) === p) locks.delete(key); } }

  /* ---------- user records ---------- */
  async function idxOf(id) { return (await store.get('users', [])).find(x => x.id === id) || null; }
  async function getUser(id) { const i = await idxOf(id); return i ? await store.get(emailKey(i.email), null) : null; }
  async function saveUser(u) {
    await store.set(emailKey(u.email), u);
    await lock('users', async () => { const idx = await store.get('users', []); const i = idx.findIndex(x => x.id === u.id); const row = { id: u.id, email: u.email, name: u.name, role: u.role || '', roles: u.roles || [], phone: u.phone || '', created: u.created, status: u.status || 'incomplete' }; if (i < 0) idx.unshift(row); else idx[i] = row; await store.set('users', idx); });
  }
  function planOf(u) {
    if (u.plan && PLANS.includes(u.plan) && (!u.planUntil || u.planUntil >= today())) return { plan: u.plan, until: u.planUntil || '', trial: false };
    const tEnd = new Date((u.created || Date.now()) + 14 * 864e5).toISOString().slice(0, 10);
    if (tEnd >= today()) return { plan: 'gold', until: tEnd, trial: true };
    return { plan: null, until: '', trial: false };
  }
  async function gihLimits() { const c = await store.get('gih:limits', null) || {}; const o = {}; for (const p of PLANS) o[p] = { ...GIH_DEFAULT[p], ...(c[p] || {}) }; return o; }
  async function audit(target, by, action, note) {
    const e = { ts: Date.now(), target, by, action, note: str(note, 500) };
    await lock('audit', async () => { const a = await store.get('audit', []); a.unshift(e); await store.set('audit', a.slice(0, 5000)); });
  }
  function hist(u, by, action, note) { u.statusHistory = [...(u.statusHistory || []), { ts: Date.now(), by, action, note: str(note, 500) }].slice(-80); }
  function account(u) {
    const pl = planOf(u);
    return { id: u.id, email: u.email, name: u.name, phone: u.phone || '', lang: u.lang || '', photo: u.photo ? '/media/' + u.photo : '', role: u.role || '', roles: u.roles || (u.role ? [u.role] : []),
      status: u.status || 'incomplete', statusNote: u.statusNote || '', badges: u.badges || [], plan: pl.plan, planUntil: pl.until, trial: pl.trial, created: u.created };
  }
  // copy the server-owned public fields into the person's public profile
  async function syncPub(u) {
    const k = 'c:pub:' + u.id; const pub = await store.get(k, null); if (!pub) return;
    const app = await store.get('app:' + u.id, null);
    pub.acctStatus = u.status || 'incomplete'; pub.badges = (u.badges || []).slice(); pub.verified = ['approved', 'verified'].includes(u.status) && (u.badges || []).length > 0;
    pub.insEnd = app && app.insurance && app.insurance.end || ''; pub._ts = Date.now(); await store.set(k, pub);
  }

  /* ---------- private documents (PDF / images) ---------- */
  async function docUpload(req, res, me) {
    const type = String(req.headers['content-type'] || ''); if (!/^(application\/pdf|image\/(jpeg|png|webp))$/.test(type)) return send(res, 415, { error: 'use PDF, JPG, PNG or WebP' });
    if (tooMany('doc' + me)) return send(res, 429, { error: 'too_many' }); bump('doc' + me);
    const kind = str(new URL(req.url, 'http://x').searchParams.get('kind') || 'doc', 20).replace(/[^a-z_]/g, '');
    const name = str(decodeURIComponent(new URL(req.url, 'http://x').searchParams.get('name') || ''), 120);
    const buf = await readBody(req, 10 * 1024 * 1024); const id = crypto.randomUUID();
    await store.putMedia(id, type, buf); await store.set('doc:' + id, { id, owner: me, kind, name, type, size: buf.length, ts: Date.now() });
    return send(res, 200, { doc: { id, kind, name, type, size: buf.length } });
  }
  async function canSeeDoc(d, me, admin) {
    if (admin || d.owner === me) return true;
    if (d.kind === 'resume' && me) { const m = await store.get('mem:' + me + ':' + d.owner, null); return !!m; }
    return false;
  }
  async function docGet(req, res, id, me, admin) {
    const d = await store.get('doc:' + id, null); if (!d || !(await canSeeDoc(d, me, admin))) return send(res, 404, { error: 'not found' });
    const m = await store.getMedia(id); if (!m) return send(res, 404, { error: 'not found' });
    const buf = Buffer.from(m.data); res.writeHead(200, { 'Content-Type': m.type, 'Content-Length': buf.length, 'Cache-Control': 'private, no-store', 'Content-Disposition': 'inline; filename="' + (d.name || 'document').replace(/[^\w.\- ]/g, '') + '"' }); return res.end(buf);
  }

  /* ---------- company / independent application ---------- */
  const s80 = v => str(v, 80), s200 = v => str(v, 200);
  function cleanApp(b, old = {}) {
    const ins = b.insurance || {}; const date = v => /^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : '';
    const docs = (Array.isArray(b.docs) ? b.docs : []).filter(x => x && /^[a-f0-9-]{36}$/.test(x.id)).slice(0, 12).map(x => ({ id: x.id, label: s80(x.label), name: s80(x.name), type: s80(x.type) }));
    return { ...old, legal: s200(b.legal), trade: s80(b.trade), owner: s80(b.owner), email: s80(b.email), phone: str(b.phone, 25), city: s80(b.city), state: str(b.state, 2).toUpperCase(), zip: str(b.zip, 10),
      regions: s200(b.regions), docs, insurance: { insurer: s80(ins.insurer), policy: str(ins.policy, 60), insured: s200(ins.insured), coverage: s80(ins.coverage), start: date(ins.start), end: date(ins.end),
        cert: /^[a-f0-9-]{36}$/.test(ins.cert || '') ? ins.cert : '' },
      founded: str(b.founded, 4), employees: str(b.employees, 6), years: str(b.years, 4), specialties: s200(b.specialties), langs: s80(b.langs), hours: s80(b.hours),
      instagram: str(b.instagram, 40).replace(/[^A-Za-z0-9._]/g, ''), facebook: str(b.facebook, 200), whatsapp: str(b.whatsapp, 20).replace(/[^\d]/g, ''), website: /^https?:\/\/[^\s"'<>]+$/.test(b.website || '') ? str(b.website, 200) : '' };
  }
  function missing(a, role) {
    const need = role === 'indep' ? ['trade', 'owner', 'email', 'phone', 'city', 'state', 'zip', 'regions'] : ['legal', 'trade', 'owner', 'email', 'phone', 'city', 'state', 'zip', 'regions'];
    const m = need.filter(k => !a[k]); const i = a.insurance || {};
    if (role === 'company') { if (!a.docs.length) m.push('docs'); if (!i.insurer || !i.policy || !i.end || !i.cert) m.push('insurance'); }
    return m;
  }

  /* ---------- résumé ---------- */
  const RFIELDS = ['age', 'city', 'state', 'langs', 'summary', 'hcYears', 'prevCompanies', 'hours', 'days', 'payWish', 'car', 'drive', 'asHelper', 'fixed', 'temp', 'maxMiles',
    'resid', 'comm', 'deep', 'airbnb', 'postcon', 'courses', 'refs', 'bio'];
  function cleanResume(b) {
    const o = {}; for (const k of RFIELDS) { const v = b[k]; o[k] = typeof v === 'boolean' ? v : str(v, k === 'bio' || k === 'summary' || k === 'refs' || k === 'courses' || k === 'prevCompanies' ? 1200 : 120); }
    o.pdf = /^[a-f0-9-]{36}$/.test(b.pdf || '') ? b.pdf : ''; o.share = {}; for (const k of [...RFIELDS, 'pdf', 'history']) o.share[k] = !!(b.share || {})[k];
    o.share.age = !!(b.share || {}).age; // age is private unless she chooses to share it
    return o;
  }
  async function verifiedHistory(uid) {
    const mems = (await store.list('mem:')).filter(m => m.user === uid && (m.since || ['active', 'temporary', 'leave', 'inactive', 'unlinked'].includes(m.status)));
    const out = [];
    for (const m of mems) {
      const b = await store.get('biz:' + m.company, null); const owner = await idxOf(m.company);
      const end = m.status === 'unlinked' ? ((m.history || []).filter(h => /left|status_unlinked/.test(h.action)).pop() || {}).ts : null;
      out.push({ company: (b && b.name) || (owner && owner.name) || '', bizId: b ? b.bizId : '', role: m.role, since: m.since || 0, until: end || 0, current: ['active', 'temporary'].includes(m.status) });
    }
    const jobs = (await store.list('c:assign:')).filter(a => a.emp === uid && (a.done || a.endAt)).length;
    const rv = (await store.list('c:reviews:')).filter(r => r.pro === uid);
    return { companies: out, jobsDone: jobs, rating: rv.length ? { avg: +(rv.reduce((a, r) => a + (+r.avg || 0), 0) / rv.length).toFixed(2), n: rv.length } : null };
  }

  /* ---------- routes ---------- */
  async function userRoutes(req, res, p, me) {
    if (p === '/api/auth/refresh' && req.method === 'POST') { const u = await getUser(me); if (!u || u.status === 'suspended') return send(res, 401, { error: 'login_required' }); return send(res, 200, { token: userToken(me) }); }
    if (p === '/api/me/account') {
      const u = await getUser(me); if (!u) return send(res, 401, { error: 'login_required' });
      if (req.method === 'GET') return send(res, 200, { account: account(u), gih: await gihLimits() });
      if (req.method === 'PUT') {
        const b = await json(req);
        return lock('u:' + me, async () => {
          const u2 = await getUser(me);
          if ('name' in b && str(b.name, 80).trim()) u2.name = str(b.name, 80).trim();
          if ('phone' in b) u2.phone = str(b.phone, 25);
          if ('lang' in b && ['en', 'pt', 'es'].includes(b.lang)) u2.lang = b.lang;
          if ('photo' in b && (b.photo === '' || /^[a-f0-9-]{36}$/.test(b.photo))) u2.photo = b.photo;
          if (b.role && ROLES.includes(b.role)) {
            u2.role = b.role; u2.roles = [...new Set([...(u2.roles || []), b.role])];
            if (['client', 'helper', 'employee'].includes(b.role) && ['incomplete'].includes(u2.status || 'incomplete')) { u2.status = 'approved'; hist(u2, 'system', 'basic_ok'); }
          }
          await saveUser(u2); await syncPub(u2); return send(res, 200, { account: account(u2) });
        });
      }
    }
    if (p === '/api/me/application') {
      const u = await getUser(me); if (!u) return send(res, 401, { error: 'login_required' });
      if (req.method === 'GET') return send(res, 200, { app: await store.get('app:' + me, null), account: account(u) });
      if (req.method === 'PUT') {
        const b = await json(req); const cur = await store.get('app:' + me, {}) || {};
        if (['approved', 'verified'].includes(u.status) && cur.submitted && b.insurance && (cur.insurance || {}).policy !== str((b.insurance || {}).policy, 60)) { /* new insurance after approval goes back to review */ cur.insChanged = true; }
        const next = cleanApp(b, cur); next.ts = Date.now(); await store.set('app:' + me, next); await syncPub(u); return send(res, 200, { app: next, missing: missing(next, u.role) });
      }
    }
    if (p === '/api/me/application/submit' && req.method === 'POST') {
      return lock('u:' + me, async () => {
        const u = await getUser(me); const a = await store.get('app:' + me, null); if (!a) return send(res, 400, { error: 'empty' });
        if (!['company', 'indep'].includes(u.role)) return send(res, 400, { error: 'role' });
        const miss = missing(a, u.role); if (miss.length) return send(res, 400, { error: 'missing', missing: miss });
        if (['suspended', 'refused'].includes(u.status) && u.status === 'suspended') return send(res, 403, { error: 'suspended' });
        a.submitted = Date.now(); a.insChanged = false; await store.set('app:' + me, a);
        u.status = 'pending_approval'; u.statusNote = ''; hist(u, me, 'submitted'); await saveUser(u); await syncPub(u); await audit(me, me, 'submitted');
        return send(res, 200, { account: account(u) });
      });
    }
    if (p === '/api/me/resume') {
      if (req.method === 'GET') return send(res, 200, { resume: await store.get('cv:' + me, null), history: await verifiedHistory(me) });
      if (req.method === 'PUT') { const r = cleanResume(await json(req)); r.ts = Date.now(); await store.set('cv:' + me, r); return send(res, 200, { resume: r }); }
    }
    let m = p.match(/^\/api\/resume\/([\w-]{36})$/);
    if (m && req.method === 'GET') {
      const uid = m[1]; const rel = uid === me || !!(await store.get('mem:' + me + ':' + uid, null));
      if (!rel) return send(res, 403, { error: 'forbidden' });
      const r = await store.get('cv:' + uid, null) || { share: {} }; const out = {}; for (const k of [...RFIELDS, 'pdf']) if (uid === me || r.share[k] || (typeof r[k] === 'boolean' && k !== 'age')) out[k] = r[k];
      const u = await getUser(uid);
      return send(res, 200, { resume: out, history: uid === me || r.share.history ? await verifiedHistory(uid) : null, name: u ? u.name : '', photo: u && u.photo ? '/media/' + u.photo : '', badges: u ? u.badges || [] : [] });
    }
    if (p === '/api/docs' && req.method === 'POST') return docUpload(req, res, me);
    m = p.match(/^\/api\/docs\/([a-f0-9-]{36})$/);
    if (m && req.method === 'GET') return docGet(req, res, m[1], me, false);
    if (m && req.method === 'DELETE') { const d = await store.get('doc:' + m[1], null); if (!d || d.owner !== me) return send(res, 404, { error: 'not found' }); await store.delMedia(m[1]); await store.del('doc:' + m[1]); return send(res, 200, { ok: true }); }
    if (p === '/api/gih/limits' && req.method === 'GET') return send(res, 200, { limits: await gihLimits() });
    return false;
  }

  async function adminRoutes(req, res, p) {
    if (p === '/api/admin/accounts' && req.method === 'GET') {
      const idx = await store.get('users', []); const out = [];
      for (const r of idx.slice(0, 3000)) { const a = await store.get('app:' + r.id, null); out.push({ ...r, trade: a ? a.trade : '', submitted: a ? a.submitted || 0 : 0, insEnd: a && a.insurance ? a.insurance.end : '' }); }
      return send(res, 200, { accounts: out, audit: (await store.get('audit', [])).slice(0, 300) });
    }
    let m = p.match(/^\/api\/admin\/accounts\/([\w-]{36})$/);
    if (m && req.method === 'GET') {
      const u = await getUser(m[1]); if (!u) return send(res, 404, { error: 'not found' });
      const app = await store.get('app:' + u.id, null); const docs = (await store.list('doc:')).filter(d => d.owner === u.id);
      return send(res, 200, { account: account(u), statusHistory: u.statusHistory || [], app, docs, resume: await store.get('cv:' + u.id, null), history: await verifiedHistory(u.id), audit: (await store.get('audit', [])).filter(a => a.target === u.id).slice(0, 100) });
    }
    if (m && req.method === 'POST') {
      const b = await json(req);
      return lock('u:' + m[1], async () => {
        const u = await getUser(m[1]); if (!u) return send(res, 404, { error: 'not found' });
        const a = b.action, note = str(b.note, 500);
        const map = { approve: 'approved', verify: 'verified', info: 'info_requested', refuse: 'refused', suspend: 'suspended', unsuspend: 'approved', pending: 'pending_verification' };
        if (map[a]) { u.status = map[a]; u.statusNote = ['info', 'refuse', 'suspend'].includes(a) ? note : ''; if (a === 'refuse' || a === 'suspend') u.badges = []; }
        else if (a === 'badge' && BADGES.includes(b.badge)) { const s = new Set(u.badges || []); b.on ? s.add(b.badge) : s.delete(b.badge); u.badges = [...s]; if (b.on && !['approved', 'verified'].includes(u.status)) u.status = 'approved'; }
        else if (a === 'plan') { u.plan = PLANS.includes(b.plan) ? b.plan : ''; u.planUntil = /^\d{4}-\d{2}-\d{2}$/.test(b.until || '') ? b.until : ''; }
        else return send(res, 400, { error: 'bad_action' });
        hist(u, 'admin', a + (b.badge ? ':' + b.badge + (b.on ? '+' : '-') : '') + (a === 'plan' ? ':' + (u.plan || 'none') : ''), note);
        await saveUser(u); await syncPub(u); await audit(u.id, 'admin', a + (b.badge ? ':' + b.badge + (b.on ? '+' : '-') : '') + (a === 'plan' ? ':' + (u.plan || 'none') + ' ' + u.planUntil : ''), note);
        return send(res, 200, { account: account(u) });
      });
    }
    m = p.match(/^\/api\/admin\/docs\/([a-f0-9-]{36})$/);
    if (m && req.method === 'GET') return docGet(req, res, m[1], null, true);
    if (p === '/api/admin/gih' && req.method === 'GET') return send(res, 200, { limits: await gihLimits() });
    if (p === '/api/admin/gih' && req.method === 'PUT') {
      const b = await json(req); const o = {};
      for (const pl of PLANS) { const x = (b.limits || {})[pl] || {}; o[pl] = { texts: Math.max(0, Math.min(10000, +x.texts || 0)), videos: Math.max(0, Math.min(1000, +x.videos || 0)), maxSec: [5, 10, 15, 20, 30, 60].includes(+x.maxSec) ? +x.maxSec : GIH_DEFAULT[pl].maxSec,
        narration: !!x.narration, scheduled: !!x.scheduled, autopilot: !!x.autopilot, memory: ['basic', 'full', 'advanced', 'premium'].includes(x.memory) ? x.memory : GIH_DEFAULT[pl].memory }; }
      await store.set('gih:limits', o); await audit('gih', 'admin', 'limits'); return send(res, 200, { limits: o });
    }
    return false;
  }

  const route = async function (req, res, p) {
    if (p.startsWith('/api/admin/')) { if (!authed(req)) return false; return adminRoutes(req, res, p); }
    if (p === '/api/gih/limits' && req.method === 'GET') return send(res, 200, { limits: await gihLimits() });
    if (/^\/api\/(auth\/refresh|me\/account|me\/application|me\/resume|resume\/|docs)/.test(p)) {
      const me = userFrom(req); if (!me) return send(res, 401, { error: 'login_required' });
      return userRoutes(req, res, p, me);
    }
    return false;
  };
  route.helpers = { getUser, planOf, gihLimits, account };
  return route;
};
