// CleanConnect USA — Clean ID, companies, invites, team approvals, shared work data, ALICE AI and support tickets.
// Every permission is checked here on the server; the app only shows what these routes return.
const crypto = require('crypto');

module.exports = function ext(ctx) {
  const { store, send, json, readBody, userFrom, authed, str, tooMany, bump } = ctx;

  /* ---------- small helpers ---------- */
  const locks = new Map();
  async function lock(key, fn) { // serialise read-modify-write on one key
    const prev = locks.get(key) || Promise.resolve(); let done; const p = new Promise(r => (done = r));
    locks.set(key, prev.then(() => p)); await prev;
    try { return await fn(); } finally { done(); if (locks.get(key) === p) locks.delete(key); }
  }
  const six = () => String(crypto.randomInt(100000, 1000000));
  async function newCode(prefix, ns) { for (let i = 0; i < 30; i++) { const c = prefix + six(); if (!(await store.get(ns + c, null))) return c; } throw new Error('id space'); }
  const ip = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0];
  const ROLES_INV = ['employee', 'helper', 'supervisor', 'driver', 'manager'];
  const STATUSES = ['pending', 'offer', 'accepted', 'info', 'active', 'temporary', 'leave', 'inactive', 'unlinked', 'declined', 'refused', 'canceled'];
  const ACCESS = ['active', 'temporary'];
  const PERMS = ['schedule', 'clock', 'messages', 'clients', 'finance', 'team'];

  /* ---------- users & Clean ID ---------- */
  async function userById(id) { const idx = await store.get('users', []); const u = idx.find(x => x.id === id); return u || null; }
  async function ensureCleanId(id) { // permanent: never changes with name, company or role
    let m = await store.get('cidOf:' + id, null); if (m) return m;
    return lock('cid', async () => {
      m = await store.get('cidOf:' + id, null); if (m) return m;
      const c = await newCode('CC-USER-', 'cid:'); await store.set('cid:' + c, id); await store.set('cidOf:' + id, c); return c;
    });
  }
  async function bizOf(owner, create) {
    let b = await store.get('biz:' + owner, null); if (b || !create) return b;
    return lock('biz:' + owner, async () => {
      b = await store.get('biz:' + owner, null); if (b) return b;
      const code = await newCode('CC-BIZ-', 'bizid:'); const u = await userById(owner);
      b = { bizId: code, owner, name: (u && u.name) || '', logo: '', cover: '', created: Date.now() };
      await store.set('bizid:' + code, owner); await store.set('biz:' + owner, b); return b;
    });
  }
  const memKey = (co, u) => 'mem:' + co + ':' + u;
  async function memList(prefixKey) { return store.list(prefixKey); }
  async function membershipsOf(user) { const all = await store.list('mem:'); return all.filter(m => m.user === user); }
  async function hasAccess(user, company) { const m = await store.get(memKey(company, user), null); return !!(m && ACCESS.includes(m.status)); }
  function addHist(m, by, action, note) { m.history = [...(m.history || []), { ts: Date.now(), by, action, note: str(note, 300) }].slice(-60); }

  /* ---------- shared work collections (server-side rules) ---------- */
  const COLS = ['pub', 'assign', 'punches', 'tnotes', 'hphotos', 'reviews'];
  const EMP_FIELDS = ['startAt', 'endAt', 'enotes', 'check', 'ts2', 'done'];
  async function canRead(col, d, me) {
    if (col === 'pub' || col === 'reviews') return true;
    if (col === 'assign') return d.company === me || (d.emp === me && await hasAccess(me, d.company));
    if (col === 'punches') return d.company === me || d.emp === me;
    if (col === 'tnotes' || col === 'hphotos') return d.company === me || await hasAccess(me, d.company);
    return false;
  }
  async function fullUser(id) { const i = await userById(id); return i ? await store.get('user:' + crypto.createHash('sha256').update(String(i.email).trim().toLowerCase()).digest('hex'), null) : null; }
  function pubView(d) { // an expired insurance loses its badge automatically
    if (d && d.badges && d.badges.includes('insurance') && d.insEnd && d.insEnd < new Date().toISOString().slice(0, 10)) return { ...d, badges: d.badges.filter(b => b !== 'insurance'), insExpired: true };
    return d;
  }
  async function colRoutes(req, res, p, me) {
    const m = p.match(/^\/api\/col\/([a-z]+)(?:\/([\w.-]{1,120}))?$/); if (!m || !COLS.includes(m[1])) return send(res, 404, { error: 'not found' });
    const col = m[1], id = m[2], K = 'c:' + col + ':';
    if (req.method === 'GET' && !id) {
      const all = await store.list(K); const out = [];
      const since = +new URL(req.url, 'http://x').searchParams.get('since') || 0;
      for (const d of all) if ((d._ts || 0) > since && await canRead(col, d, me)) out.push(col === 'hphotos' ? { id: d.id, company: d.company, ts: d.ts } : col === 'pub' ? pubView(d) : d);
      return send(res, 200, { docs: col === 'punches' ? out.sort((a, b) => b.ts - a.ts).slice(0, 3000) : out, now: Date.now() });
    }
    if (!id) return send(res, 400, { error: 'id' });
    if (req.method === 'GET') { const d = await store.get(K + id, null); return d && await canRead(col, d, me) ? send(res, 200, { doc: d }) : send(res, 404, { error: 'not found' }); }
    const body = req.method === 'DELETE' ? {} : await json(req); const data = body.data || {};
    return lock(K + id, async () => {
      const cur = await store.get(K + id, null);
      if (req.method === 'DELETE') {
        if (!cur) return send(res, 200, { ok: true });
        const own = col === 'pub' ? id === me : col === 'reviews' ? cur.client === me : cur.company === me;
        if (!own || col === 'punches') return send(res, 403, { error: 'forbidden' });
        await store.del(K + id); await tomb(col, id); return send(res, 200, { ok: true });
      }
      const patch = req.method === 'PATCH'; let next;
      if (col === 'pub') {
        if (id !== me) return send(res, 403, { error: 'forbidden' });
        const base = patch ? (cur || {}) : {}; next = { ...base, ...data };
        { const fu = await fullUser(me); const app = await store.get('app:' + me, null); // server-owned fields: only the admin changes them
          next.acctStatus = (fu && fu.status) || 'incomplete'; next.badges = (fu && fu.badges) || []; next.verified = ['approved', 'verified'].includes(next.acctStatus) && next.badges.length > 0;
          next.insEnd = app && app.insurance ? app.insurance.end || '' : ''; next.suspended = next.acctStatus === 'suspended'; delete next.insured; }
        next.cleanId = await ensureCleanId(me);
        const act = (await membershipsOf(me)).filter(x => ACCESS.includes(x.status)).sort((a, b) => (b.since || 0) - (a.since || 0));
        next.company = act[0] ? act[0].company : ''; next.companies = act.map(x => x.company);
        if (['company', 'indep'].includes(next.role)) { const b = await bizOf(me, true); next.bizId = b.bizId; next.logo = b.logo ? '/media/' + b.logo : ''; }
        delete next.photoData;
      } else if (col === 'assign') {
        if (!cur || cur.company === me) {
          if (patch && !cur) return send(res, 404, { error: 'not found' });
          next = patch ? { ...cur, ...data } : { ...data }; next.company = me;
          if (next.emp && next.emp !== me && !(await hasAccess(next.emp, me))) return send(res, 403, { error: 'not_member' });
        } else if (cur.emp === me && await hasAccess(me, cur.company) && patch) {
          next = { ...cur }; for (const k of EMP_FIELDS) if (k in data) next[k] = data[k];
        } else return send(res, 403, { error: 'forbidden' });
      } else if (col === 'punches') {
        if (cur) return send(res, 403, { error: 'forbidden' });
        if (data.emp !== me || !(await hasAccess(me, data.company))) return send(res, 403, { error: 'not_member' });
        next = { emp: me, company: data.company, type: str(data.type, 10), job: str(data.job, 80), client: str(data.client, 120), ts: Math.min(+data.ts || Date.now(), Date.now() + 60e3) };
      } else if (col === 'tnotes' || col === 'hphotos') {
        if (cur && cur.company !== me) return send(res, 403, { error: 'forbidden' });
        if (col === 'hphotos' && !id.startsWith(me + '_')) return send(res, 403, { error: 'forbidden' });
        next = { ...(patch ? cur || {} : {}), ...data, company: me };
        if (col === 'hphotos' && String(next.d || '').length > 400000) return send(res, 413, { error: 'too large' });
      } else if (col === 'reviews') {
        if (cur && cur.client !== me) return send(res, 403, { error: 'forbidden' });
        next = { ...(patch ? cur || {} : {}), ...data, client: me };
      }
      next.id = id; next._ts = Date.now();
      if (JSON.stringify(next).length > 450000) return send(res, 413, { error: 'too large' });
      await store.set(K + id, next); return send(res, 200, { doc: next });
    });
  }
  async function tomb(col, id) { await store.set('c:_del:' + col + ':' + id, { id, col, _ts: Date.now() }); }

  /* ---------- company, invites, requests, members ---------- */
  async function memberView(mm, full) {
    const u = await userById(mm.user) || {}; const pub = await store.get('c:pub:' + mm.user, null) || {};
    const v = { user: mm.user, cleanId: await ensureCleanId(mm.user), name: u.name || pub.name || '', photo: pub.photo || '', created: u.created || 0, verified: !!pub.verified,
      langs: pub.langs || [], years: pub.years || '', bio: str(pub.bio || '', 400), avail: (pub.helper && pub.helper.avail) || pub.avail || '', role: mm.role, status: mm.status,
      via: mm.via, invite: mm.invite || '', requestedAt: mm.requestedAt, note: mm.note || '', reply: mm.reply || '', since: mm.since || 0 };
    if (full) Object.assign(v, { team: mm.team || '', hireDate: mm.hireDate || '', mode: mm.mode || '', hours: mm.hours || '', days: mm.days || [], rateHour: mm.rateHour || '', rateDay: mm.rateDay || '',
      rateHouse: mm.rateHouse || '', supervisor: mm.supervisor || '', perms: mm.perms || [], payInfo: mm.payInfo || '', history: mm.history || [] });
    return v;
  }
  function cleanInvite(b, old) {
    const exp = /^\d{4}-\d{2}-\d{2}$/.test(b.expires || '') ? b.expires : '';
    return { ...old, kind: b.kind === 'multi' ? 'multi' : 'single', role: ROLES_INV.includes(b.role) ? b.role : 'employee', team: str(b.team, 60), mode: str(b.mode, 40),
      perms: (Array.isArray(b.perms) ? b.perms : ['schedule', 'clock', 'messages']).filter(x => PERMS.includes(x)), expires: exp,
      maxUses: Math.max(1, Math.min(500, b.kind === 'multi' ? (+b.maxUses || 10) : 1)), active: b.active !== false };
  }
  async function invitePublic(inv) {
    const b = await bizOf(inv.company, true); const u = await userById(inv.company) || {}; const pub = await store.get('c:pub:' + inv.company, null) || {};
    const expired = inv.expires && inv.expires < new Date().toISOString().slice(0, 10);
    return { code: inv.code, bizId: b.bizId, bizName: b.name || pub.name || u.name || '', logo: b.logo ? '/media/' + b.logo : '', inviter: inv.byName || u.name || '', role: inv.role, team: inv.team,
      valid: !!inv.active && !expired && inv.uses < inv.maxUses, reason: !inv.active ? 'inactive' : expired ? 'expired' : inv.uses >= inv.maxUses ? 'used' : '' };
  }
  async function bizRoutes(req, res, p, me) {
    const U = await userById(me); if (!U) return send(res, 401, { error: 'login_required' });
    // --- my identity ---
    if (p === '/api/id' && req.method === 'GET') {
      const mems = await membershipsOf(me); const out = [];
      for (const mm of mems) { const b = await bizOf(mm.company, true); out.push({ company: mm.company, bizId: b.bizId, bizName: b.name, logo: b.logo ? '/media/' + b.logo : '', cover: ACCESS.includes(mm.status) && b.cover ? '/media/' + b.cover : '', theme: ACCESS.includes(mm.status) ? b.theme || null : null, status: mm.status, role: mm.role, perms: ACCESS.includes(mm.status) ? mm.perms || [] : [], note: mm.note || '', requestedAt: mm.requestedAt }); }
      const own = await bizOf(me, false);
      return send(res, 200, { cleanId: await ensureCleanId(me), biz: own ? { ...own, logo: own.logo ? '/media/' + own.logo : '', cover: own.cover ? '/media/' + own.cover : '' } : null, memberships: out });
    }
    // --- company profile (logo, cover, name) ---
    if (p === '/api/biz' && req.method === 'PUT') {
      const b = await json(req); await bizOf(me, true);
      return lock('biz:' + me, async () => {
        const cur = await bizOf(me, true); const okMedia = v => v === '' || (/^[a-f0-9-]{36}$/.test(v || '') && true);
        const next = { ...cur }; if ('name' in b) next.name = str(b.name, 80);
        if ('logo' in b && okMedia(b.logo)) next.logo = b.logo; if ('cover' in b && okMedia(b.cover)) next.cover = b.cover;
        if (b.theme && typeof b.theme === 'object') { const hx = v => /^#[0-9a-fA-F]{6}$/.test(v || '') ? v : ''; next.theme = { mode: ['auto', 'manual', 'default'].includes(b.theme.mode) ? b.theme.mode : 'default', c1: hx(b.theme.c1), c2: hx(b.theme.c2) }; }
        await store.set('biz:' + me, next); return send(res, 200, { biz: { ...next, logo: next.logo ? '/media/' + next.logo : '', cover: next.cover ? '/media/' + next.cover : '' } });
      });
    }
    // --- invites ---
    if (p === '/api/biz/invites' && req.method === 'GET') { const all = (await store.list('inv:')).filter(i => i.company === me).sort((a, b) => b.created - a.created); const out = []; for (const i of all) out.push({ ...i, ...(await invitePublic(i)) }); return send(res, 200, { invites: out }); }
    if (p === '/api/biz/invites' && req.method === 'POST') {
      const b = await json(req); if (tooMany('inv' + me)) return send(res, 429, { error: 'too_many' }); bump('inv' + me);
      await bizOf(me, true); const code = await newCode('CC-INV-', 'inv:');
      const inv = cleanInvite(b, { code, company: me, byName: U.name, created: Date.now(), uses: 0 }); await store.set('inv:' + code, inv);
      return send(res, 200, { invite: { ...inv, ...(await invitePublic(inv)) } });
    }
    let m = p.match(/^\/api\/biz\/invites\/(CC-INV-\d{6})$/);
    if (m && (req.method === 'PUT' || req.method === 'DELETE')) {
      return lock('inv:' + m[1], async () => {
        const inv = await store.get('inv:' + m[1], null); if (!inv || inv.company !== me) return send(res, 404, { error: 'not found' });
        const next = req.method === 'DELETE' ? { ...inv, active: false, canceled: true } : cleanInvite({ ...inv, ...(await json(req)) }, inv);
        await store.set('inv:' + m[1], next); return send(res, 200, { invite: { ...next, ...(await invitePublic(next)) } });
      });
    }
    // --- join through invite (candidate side) ---
    m = p.match(/^\/api\/invite\/(CC-INV-\d{6})\/join$/);
    if (m && req.method === 'POST') {
      if (tooMany('join' + me)) return send(res, 429, { error: 'too_many' }); bump('join' + me);
      return lock('inv:' + m[1], async () => {
        const inv = await store.get('inv:' + m[1], null); if (!inv) return send(res, 404, { error: 'invalid_invite' });
        const pv = await invitePublic(inv); if (inv.company === me) return send(res, 400, { error: 'own_company' });
        const k = memKey(inv.company, me);
        return lock(k, async () => {
          const cur = await store.get(k, null);
          if (cur && ['pending', 'info', 'offer', 'accepted', 'active', 'temporary'].includes(cur.status)) return send(res, 200, { status: cur.status, duplicate: true, biz: pv });
          if (!pv.valid) return send(res, 410, { error: 'invite_' + pv.reason });
          const mm = { company: inv.company, user: me, status: 'pending', role: inv.role, team: inv.team, mode: inv.mode, perms: inv.perms, via: 'invite', invite: inv.code, requestedAt: Date.now(), history: cur ? cur.history : [] };
          addHist(mm, me, 'requested', inv.code); await store.set(k, mm);
          inv.uses++; if (inv.uses >= inv.maxUses) inv.active = false; await store.set('inv:' + inv.code, inv);
          return send(res, 200, { status: 'pending', biz: pv });
        });
      });
    }
    // --- look up a professional by Clean ID (owner) ---
    m = p.match(/^\/api\/lookup\/(CC-USER-\d{6})$/);
    if (m && req.method === 'GET') {
      if (tooMany('lk' + me)) return send(res, 429, { error: 'too_many' }); bump('lk' + me);
      const uid = await store.get('cid:' + m[1], null); if (!uid || uid === me) return send(res, 404, { error: 'not_found' });
      const cur = await store.get(memKey(me, uid), null);
      const v = await memberView({ user: uid, status: cur ? cur.status : '', role: cur ? cur.role : '' }, false); const pub = await store.get('c:pub:' + uid, null) || {};
      const rv = (await store.list('c:reviews:')).filter(r => r.pro === uid); const rating = rv.length ? { avg: +(rv.reduce((a, r) => a + (+r.avg || 0), 0) / rv.length).toFixed(2), n: rv.length } : null;
      return send(res, 200, { profile: { ...v, rating, role: pub.role || '' } });
    }
    // --- owner sends a link request by Clean ID; the professional must accept, then the owner confirms ---
    if (p === '/api/biz/offer' && req.method === 'POST') {
      const b = await json(req); const uid = await store.get('cid:' + str(b.cleanId, 20), null); if (!uid || uid === me) return send(res, 404, { error: 'not_found' });
      await bizOf(me, true); const k = memKey(me, uid);
      return lock(k, async () => {
        const cur = await store.get(k, null);
        if (cur && ['pending', 'info', 'offer', 'accepted', 'active', 'temporary'].includes(cur.status)) return send(res, 409, { error: 'already_' + cur.status });
        const mm = { company: me, user: uid, status: 'offer', role: ROLES_INV.includes(b.role) ? b.role : 'employee', team: str(b.team, 60), perms: ['schedule', 'clock', 'messages'], via: 'id', requestedAt: Date.now(), note: str(b.note, 300), history: cur ? cur.history : [] };
        addHist(mm, me, 'offer_sent', b.note); await store.set(k, mm); return send(res, 200, { member: await memberView(mm, true) });
      });
    }
    // --- candidate answers: accept / decline an offer, or reply to "more info" ---
    m = p.match(/^\/api\/me\/memberships\/([\w-]{36})$/);
    if (m && req.method === 'POST') {
      const b = await json(req); const k = memKey(m[1], me);
      return lock(k, async () => {
        const mm = await store.get(k, null); if (!mm) return send(res, 404, { error: 'not found' });
        if (b.action === 'accept' && mm.status === 'offer') { mm.status = 'accepted'; addHist(mm, me, 'offer_accepted'); }
        else if (b.action === 'decline' && ['offer', 'pending', 'info'].includes(mm.status)) { mm.status = mm.status === 'offer' ? 'declined' : 'canceled'; addHist(mm, me, 'declined'); }
        else if (b.action === 'reply' && mm.status === 'info') { mm.reply = str(b.text, 600); mm.status = 'pending'; addHist(mm, me, 'info_sent', mm.reply); }
        else if (b.action === 'leave' && ACCESS.includes(mm.status)) { mm.status = 'unlinked'; addHist(mm, me, 'left'); }
        else return send(res, 400, { error: 'bad_action' });
        await store.set(k, mm); return send(res, 200, { status: mm.status });
      });
    }
    // --- owner: requests & members ---
    if (p === '/api/biz/members' && req.method === 'GET') {
      const all = (await store.list('mem:' + me + ':')); const out = []; for (const mm of all) out.push(await memberView(mm, true));
      return send(res, 200, { members: out.sort((a, b) => (b.requestedAt || 0) - (a.requestedAt || 0)) });
    }
    m = p.match(/^\/api\/biz\/members\/([\w-]{36})$/);
    if (m && req.method === 'POST') {
      const b = await json(req); const k = memKey(me, m[1]);
      return lock(k, async () => {
        const mm = await store.get(k, null); if (!mm) return send(res, 404, { error: 'not found' });
        const a = b.action;
        if (a === 'approve' && ['pending', 'accepted'].includes(mm.status)) { mm.status = 'active'; mm.since = Date.now(); mm.hireDate = mm.hireDate || new Date().toISOString().slice(0, 10); addHist(mm, me, 'approved'); }
        else if (a === 'refuse' && ['pending', 'accepted', 'info'].includes(mm.status)) { mm.status = 'refused'; addHist(mm, me, 'refused', b.note); }
        else if (a === 'info' && ['pending', 'accepted'].includes(mm.status)) { mm.status = 'info'; mm.note = str(b.note, 300); addHist(mm, me, 'info_requested', mm.note); }
        else if (a === 'cancel' && mm.status === 'offer') { mm.status = 'canceled'; addHist(mm, me, 'offer_canceled'); }
        else if (a === 'update' && ['active', 'temporary', 'leave', 'inactive'].includes(mm.status)) {
          const f = b.fields || {};
          if (['active', 'temporary', 'leave', 'inactive', 'unlinked'].includes(f.status) && f.status !== mm.status) { addHist(mm, me, 'status_' + f.status); mm.status = f.status; }
          for (const x of ['team', 'hireDate', 'mode', 'hours', 'supervisor', 'payInfo']) if (x in f) mm[x] = str(f[x], 120);
          if ('role' in f && ROLES_INV.includes(f.role)) mm.role = f.role;
          for (const x of ['rateHour', 'rateDay', 'rateHouse']) if (x in f) mm[x] = Math.max(0, Math.min(100000, +f[x] || 0)) || '';
          if (Array.isArray(f.days)) mm.days = f.days.filter(d => /^[0-6]$/.test(String(d))).map(String);
          if (Array.isArray(f.perms)) mm.perms = f.perms.filter(x => PERMS.includes(x));
          addHist(mm, me, 'updated');
        } else return send(res, 400, { error: 'bad_action' });
        await store.set(k, mm);
        // keep the professional's public company field in step with access
        const pk = 'c:pub:' + m[1]; const pub = await store.get(pk, null);
        if (pub) { const act = (await membershipsOf(m[1])).filter(x => ACCESS.includes(x.status)).sort((x, y) => (y.since || 0) - (x.since || 0)); pub.company = act[0] ? act[0].company : ''; pub.companies = act.map(x => x.company); pub._ts = Date.now(); await store.set(pk, pub); }
        return send(res, 200, { member: await memberView(mm, true) });
      });
    }
    return false;
  }

  /* ---------- uploads by signed-in users (logo, cover, screenshots) ---------- */
  async function upload(req, res, me) {
    const type = String(req.headers['content-type'] || ''); if (!/^image\/(jpeg|png|webp)$/.test(type)) return send(res, 415, { error: 'use PNG, JPG or WebP' });
    if (tooMany('up' + me)) return send(res, 429, { error: 'too_many' }); bump('up' + me);
    const buf = await readBody(req, 5 * 1024 * 1024); const id = crypto.randomUUID(); await store.putMedia(id, type, buf); return send(res, 200, { id, url: '/media/' + id });
  }

  /* ---------- ALICE: knowledge base, AI chat, support tickets ---------- */
  const KB_DEFAULT = require('./alice-kb.json');
  let aiBad = 0;
  async function kb() { return (await store.get('alice:kb', null)) || KB_DEFAULT; }
  async function aliceCfg() { return { personality: '', voice: 'female', dailyLimit: 100, welcome: { en: '', pt: '', es: '' }, ...(await store.get('alice:cfg', {})) }; }
  async function stat(field, n = 1) { const k = 'alice:stats:' + new Date().toISOString().slice(0, 10); await lock(k, async () => { const s = await store.get(k, {}); s[field] = (s[field] || 0) + n; await store.set(k, s); }); }
  const NAV = 'home, agenda, biz (business hub), team (employees & invites), teamReq (join requests), invites, clients, quote, finance, marketing, adsHub (advertising), plans, me (profile), settings, bizBrand (company logo), myId (Clean ID), help (ALICE Support), tickets, deals (Clean Deals), social (Clean Social AI), clock (my time clock), msgs (messages)';
  async function aliceChat(req, res, me) {
    const key = process.env.ANTHROPIC_API_KEY; if (!key) return send(res, 200, { off: true });
    const cfg = await aliceCfg(); if (+req.headers['content-length'] > 6e6) return send(res, 413, { error: 'too large' }); const dk = 'alice:use:' + me + ':' + new Date().toISOString().slice(0, 10);
    const used = await store.get(dk, 0); if (used >= cfg.dailyLimit) return send(res, 429, { error: 'daily_limit' });
    const b = await json(req); const U = await userById(me) || {}; const lang = ['en', 'pt', 'es'].includes(b.lang) ? b.lang : 'en';
    const appMode = b.mode === 'app'; // app features (business assistant, marketing studio…) send their own prompt
    const cleanC = c => Array.isArray(c) ? c.filter(x => x && (x.type === 'text' || (x.type === 'image' && x.source && x.source.type === 'base64'))).map(x => x.type === 'text' ? { type: 'text', text: str(x.text, 20000) } : x) : str(c, appMode ? 20000 : 2000);
    const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-12).map(x => ({ role: x.role === 'assistant' ? 'assistant' : 'user', content: cleanC(x.content) })).filter(x => x.content && x.content.length);
    if (!msgs.length || msgs[msgs.length - 1].role !== 'user') return send(res, 400, { error: 'no_message' });
    if (appMode) {
      const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: b.complex ? (process.env.ALICE_MODEL_COMPLEX || 'claude-sonnet-5-5') : (process.env.ALICE_MODEL || 'claude-haiku-5-5'), max_tokens: b.complex ? 6000 : 1500,
          system: 'You are ALICE (ALICE AI), the assistant inside CleanConnect USA. Never ask for passwords, codes or bank details. Never invent facts, reviews or prices.', messages: msgs }) });
      const j = await r.json().catch(() => ({})); if (!r.ok) { console.error('alice app', r.status, JSON.stringify(j).slice(0, 300)); if (r.status === 401 || r.status === 403) { aiBad = Date.now(); return send(res, 200, { off: true, bad_key: true }); } return send(res, 502, { error: 'ai_error' }); }
      await store.set(dk, used + 1); await stat('appCalls'); await stat('in_tokens', (j.usage && j.usage.input_tokens) || 0); await stat('out_tokens', (j.usage && j.usage.output_tokens) || 0);
      return send(res, 200, { text: (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim(), left: cfg.dailyLimit - used - 1 });
    }
    const K = await kb(); const facts = K.map(e => `Q: ${e.q[lang] || e.q.en}\nA: ${e.a[lang] || e.a.en}${e.open ? ' [screen: ' + e.open + ']' : ''}`).join('\n\n');
    const ctxData = str(b.context ? JSON.stringify(b.context) : '', 6000);
    const system = `You are ALICE (${lang === 'en' ? 'ALICE AI' : 'ALICE IA'}), the official assistant of CleanConnect USA, a platform for cleaning businesses in the USA. Personality: friendly, organized, professional, warm and concise. ${cfg.personality || ''}
Reply in ${{ en: 'English', pt: 'Brazilian Portuguese', es: 'Spanish' }[lang]}. Keep answers short (under 120 words) and practical, for a phone screen.
The person: name ${U.name || ''}; account type: ${str(b.role, 20) || 'unknown'}; screen now: ${str(b.screen, 40)}.
Answer ONLY from the knowledge base and the person's own data below. Never invent features, prices or procedures. If the knowledge base does not cover it, say you are not sure and offer human support.
Never ask for passwords, verification codes, card numbers or bank details.
When a screen of the app would help, end your reply with one line exactly like [[open:SCREEN]] using one of: ${NAV}. Only suggest screens the account type can use (clients don't manage teams; employees don't see company finances).
If the person needs a human (billing problem, bug, something you can't solve), end with [[human]].
KNOWLEDGE BASE:\n${facts}\n\nTHE PERSON'S OWN DATA (authorized, may be empty):\n${ctxData}`;
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.ALICE_MODEL || 'claude-haiku-5-5', max_tokens: 600, system, messages: msgs }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('alice', r.status, JSON.stringify(j).slice(0, 300)); if (r.status === 401 || r.status === 403) { aiBad = Date.now(); return send(res, 200, { off: true, bad_key: true }); } return send(res, 502, { error: 'ai_error' }); }
    await store.set(dk, used + 1); const it = (j.usage && j.usage.input_tokens) || 0, ot = (j.usage && j.usage.output_tokens) || 0;
    await stat('chats'); if (msgs.length === 1) await stat('sessions'); await stat('in_tokens', it); await stat('out_tokens', ot);
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    return send(res, 200, { text, left: cfg.dailyLimit - used - 1 });
  }
  async function ticketRoutes(req, res, p, me) {
    if (p === '/api/tickets' && req.method === 'GET') { const all = (await store.list('tk:')).filter(t => t.user === me).sort((a, b) => b.ts - a.ts); return send(res, 200, { tickets: all }); }
    if (p === '/api/tickets' && req.method === 'POST') {
      if (tooMany('tk' + me)) return send(res, 429, { error: 'too_many' }); bump('tk' + me);
      const b = await json(req); const U = await userById(me) || {}; const id = await newCode('CC-TK-', 'tk:');
      const t = { id, user: me, cleanId: await ensureCleanId(me), name: U.name, email: U.email, role: str(b.role, 20), problem: str(b.problem, 2000), tried: str(b.tried, 2000), tech: str(b.tech, 1000),
        shots: (Array.isArray(b.shots) ? b.shots : []).filter(x => /^[a-f0-9-]{36}$/.test(x)).slice(0, 4), lang: str(b.lang, 5), status: 'open', fromAlice: !!b.fromAlice, ts: Date.now(), replies: [] };
      if (!t.problem) return send(res, 400, { error: 'problem_required' });
      await store.set('tk:' + id, t); await stat('tickets'); if (t.fromAlice) await stat('escalated'); return send(res, 200, { ticket: t });
    }
    const m = p.match(/^\/api\/tickets\/(CC-TK-\d{6})$/);
    if (m && req.method === 'POST') { const b = await json(req); return lock('tk:' + m[1], async () => { const t = await store.get('tk:' + m[1], null); if (!t || t.user !== me) return send(res, 404, { error: 'not found' });
      if (b.text) t.replies.push({ by: 'user', text: str(b.text, 1500), ts: Date.now() }); if (b.close) t.status = 'closed'; else if (b.text) t.status = 'open'; await store.set('tk:' + t.id, t); return send(res, 200, { ticket: t }); }); }
    return false;
  }
  async function adminRoutes(req, res, p) {
    if (p === '/api/admin/alice' && req.method === 'GET') {
      const days = []; for (let i = 0; i < 30; i++) { const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); const s = await store.get('alice:stats:' + d, null); if (s) days.push({ d, ...s }); }
      return send(res, 200, { cfg: await aliceCfg(), kb: await kb(), stats: days, aiOn: !!process.env.ANTHROPIC_API_KEY, aiBadKey: aiBad > Date.now() - 864e5, tickets: (await store.list('tk:')).sort((a, b) => b.ts - a.ts).slice(0, 500) });
    }
    if (p === '/api/admin/alice' && req.method === 'PUT') {
      const b = await json(req);
      if (b.cfg) await store.set('alice:cfg', { personality: str(b.cfg.personality, 1500), voice: ['female', 'male'].includes(b.cfg.voice) ? b.cfg.voice : 'female', dailyLimit: Math.max(1, Math.min(500, +b.cfg.dailyLimit || 100)),
        welcome: { en: str((b.cfg.welcome || {}).en, 300), pt: str((b.cfg.welcome || {}).pt, 300), es: str((b.cfg.welcome || {}).es, 300) } });
      if (Array.isArray(b.kb)) await store.set('alice:kb', b.kb.slice(0, 400).map(e => ({ id: str(e.id || crypto.randomUUID(), 40), tags: str(e.tags, 200), open: str(e.open, 30),
        q: { en: str((e.q || {}).en, 300), pt: str((e.q || {}).pt, 300), es: str((e.q || {}).es, 300) }, a: { en: str((e.a || {}).en, 1500), pt: str((e.a || {}).pt, 1500), es: str((e.a || {}).es, 1500) } })));
      return send(res, 200, { ok: true });
    }
    const m = p.match(/^\/api\/admin\/tickets\/(CC-TK-\d{6})$/);
    if (m && req.method === 'POST') { const b = await json(req); return lock('tk:' + m[1], async () => { const t = await store.get('tk:' + m[1], null); if (!t) return send(res, 404, { error: 'not found' });
      if (b.text) t.replies.push({ by: 'admin', text: str(b.text, 1500), ts: Date.now() }); if (['open', 'answered', 'closed'].includes(b.status)) t.status = b.status; else if (b.text) t.status = 'answered';
      await store.set('tk:' + t.id, t); return send(res, 200, { ticket: t }); }); }
    if (p === '/api/admin/members' && req.method === 'GET') return send(res, 200, { members: (await store.list('mem:')).map(x => ({ company: x.company, user: x.user, status: x.status, role: x.role, history: x.history })) });
    return false;
  }

  /* ---------- router ---------- */
  return async function route(req, res, p) {
    if (p === '/api/kb' && req.method === 'GET') { res.setHeader('Cache-Control', 'public, max-age=60'); const c = await aliceCfg(); return send(res, 200, { kb: await kb(), aiOn: !!process.env.ANTHROPIC_API_KEY, welcome: c.welcome, voice: c.voice }); }
    let m = p.match(/^\/api\/invite\/(CC-INV-\d{6})$/);
    if (m && req.method === 'GET') { if (tooMany('ip' + ip(req))) return send(res, 429, { error: 'too_many' }); const inv = await store.get('inv:' + m[1], null); if (!inv) { bump('ip' + ip(req)); return send(res, 404, { error: 'invalid_invite' }); } return send(res, 200, { invite: await invitePublic(inv) }); }
    if (p.startsWith('/api/admin/')) { if (!authed(req)) return send(res, 401, { error: 'login required' }); return adminRoutes(req, res, p); }
    const me = userFrom(req);
    if (/^\/api\/(col|biz|id|lookup|invite|me\/memberships|upload|alice|tickets)\b/.test(p)) {
      if (!me) return send(res, 401, { error: 'login_required' });
      if (p.startsWith('/api/col/')) return colRoutes(req, res, p, me);
      if (p === '/api/upload' && req.method === 'POST') return upload(req, res, me);
      if (p === '/api/alice' && req.method === 'POST') return aliceChat(req, res, me);
      if (p.startsWith('/api/tickets')) return ticketRoutes(req, res, p, me);
      return bizRoutes(req, res, p, me);
    }
    return false;
  };
};
