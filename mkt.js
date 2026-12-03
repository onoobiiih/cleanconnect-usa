// CleanConnect USA — Marketing Studio IA (developed by ONOOBI Technologies). Admin only.
// - OpenAI: marketing chat, captions, scripts, images, bulk plans; spend tracked against a monthly limit.
// - Meta (official Graph API): connect Facebook Pages + Instagram professional accounts, publish, read insights.
// - Server-side scheduler: publishes due posts even when the admin is offline; controlled retries,
//   no duplicates (per-network results are saved before moving on), operation log and error notices.
// Tokens are stored encrypted (AES-256-GCM). Keys only live in environment variables.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
let FFMPEG = 'ffmpeg'; try { FFMPEG = require('ffmpeg-static') || 'ffmpeg'; } catch (e) { /* system ffmpeg */ }

module.exports = function mkt(ctx) {
  const { store, send, json, readBody, authed, str } = ctx;
  const GV = () => process.env.META_GRAPH_VERSION || 'v23.0';
  const API_URL = () => (process.env.PUBLIC_API_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:10000').replace(/\/$/, '');
  const SITE = () => (process.env.SITE_URL || 'https://cleanconnect-usa.onrender.com').replace(/\/$/, '');
  const month = () => new Date().toISOString().slice(0, 7);
  const STATUS = ['draft', 'pending', 'scheduled', 'publishing', 'published', 'canceled', 'failed'];
  const NETS = ['facebook', 'instagram'];
  const TYPES = ['post', 'carousel', 'reel', 'story'];
  const AUD = ['general', 'company', 'client', 'employee', 'helper'];
  const MAX_TRIES = 3;
  const locks = new Map();
  async function lock(key, fn) { const prev = locks.get(key) || Promise.resolve(); let done; const p = new Promise(r => (done = r)); locks.set(key, prev.then(() => p)); await prev; try { return await fn(); } finally { done(); if (locks.get(key) === p) locks.delete(key); } }

  /* ---------- encryption for tokens ---------- */
  const encKey = () => crypto.createHash('sha256').update('cc-mkt:' + (process.env.MKT_ENC_KEY || process.env.TOKEN_SECRET || process.env.ADMIN_PASSWORD || 'dev')).digest();
  function enc(obj) { const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', encKey(), iv); const d = Buffer.concat([c.update(JSON.stringify(obj), 'utf8'), c.final()]); return [iv, c.getAuthTag(), d].map(b => b.toString('base64')).join('.'); }
  function dec(s) { try { const [iv, tag, d] = String(s).split('.').map(x => Buffer.from(x, 'base64')); const c = crypto.createDecipheriv('aes-256-gcm', encKey(), iv); c.setAuthTag(tag); return JSON.parse(Buffer.concat([c.update(d), c.final()]).toString('utf8')); } catch (e) { return null; } }

  /* ---------- settings, brand, log, notices ---------- */
  const DEF_SET = { model: 'gpt-5.4-mini', imageModel: 'gpt-image-1-mini', imageQuality: 'medium', priceIn: 0.75, priceOut: 4.5, imgPriceIn: 2.5, imgPriceOut: 8, monthlyLimit: 20, tz: 'America/New_York', autoApproveMaxPerDay: 3 };
  async function settings() { return { ...DEF_SET, ...(await store.get('mkt:settings', {})) }; }
  const DEF_BRAND = { name: 'Clean Connect USA', developer: 'ONOOBI Technologies', colors: ['#0B0E17', '#E9A0BF', '#9BB8EE', '#F3F1F6'], fonts: 'Plus Jakarta Sans', slogans: ['We connect people and simplify cleaning.', 'Conectamos pessoas e simplificamos a limpeza.', 'Conectamos personas y simplificamos la limpieza.'],
    voice: 'Premium, warm, confident and clear. Minimal, never childish. Short sentences.', style: 'Dark navy background, soft pink and soft blue accents, clean homes, natural light, modern and elegant. No text rendered inside images unless asked.',
    alice: 'ALICE IA — the support and business assistant inside the app: answers questions, organizes the day, suggests actions.', gih: 'GIH IA — the marketing assistant inside the app: creates ad videos (MP4), posts and monthly plans for cleaning companies.',
    about: 'Clean Connect USA is a platform for the US house cleaning market: company owners manage team, schedule, quotes, invoices and growth; clients find and book trusted cleaners; employees follow their schedule and clock in; helpers find new opportunities. Plans for companies: Bronze $19.99, Silver $39.99, Gold $79.99, Diamond $149.99 per month, with a 14-day free trial. Available in English, Portuguese and Spanish.',
    templates: [], logo: '', devLogo: '', images: [] };
  async function brand() { return { ...DEF_BRAND, ...(await store.get('mkt:brand', {})) }; }
  async function log(type, msg, post) { await lock('mkt:log', async () => { const l = await store.get('mkt:log', []); l.unshift({ ts: Date.now(), type, msg: String(msg).slice(0, 400), post: post || '' }); await store.set('mkt:log', l.slice(0, 600)); }); }
  async function notice(msg, post) { await lock('mkt:notes', async () => { const l = await store.get('mkt:notes', []); l.unshift({ id: crypto.randomUUID(), ts: Date.now(), msg: String(msg).slice(0, 400), post: post || '', read: false }); await store.set('mkt:notes', l.slice(0, 200)); }); }

  /* ---------- OpenAI with spend control ---------- */
  async function spend() { return { usd: 0, calls: 0, images: 0, ...(await store.get('mkt:spend:' + month(), {})) }; }
  async function addSpend(usd, img) { await lock('mkt:spend', async () => { const s = await spend(); s.usd = +(s.usd + usd).toFixed(4); s.calls++; if (img) s.images++; await store.set('mkt:spend:' + month(), s); }); }
  async function canSpend() { const [s, st] = await Promise.all([spend(), settings()]); return s.usd < st.monthlyLimit; }
  function aiErr(code, msg) { return Object.assign(new Error(code), { http: code === 'limit_reached' ? 402 : code === 'no_openai' ? 503 : 502, detail: msg || '' }); }
  async function oaChat(messages, { jsonMode = false, max = 1800 } = {}) {
    const key = process.env.OPENAI_API_KEY; if (!key) throw aiErr('no_openai');
    if (!(await canSpend())) throw aiErr('limit_reached');
    const st = await settings();
    const body = { model: st.model, messages, max_completion_tokens: max }; if (jsonMode) body.response_format = { type: 'json_object' };
    const r = await fetch((process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1') + '/chat/completions', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120e3) }).catch(e => { throw aiErr('openai_error', 'sem conexão com a OpenAI (' + e.message + ')'); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('mkt openai', r.status, JSON.stringify(j).slice(0, 300)); throw aiErr(r.status === 401 ? 'openai_key_invalid' : 'openai_error', (j.error && j.error.message) || ''); }
    const u = j.usage || {}; await addSpend(((u.prompt_tokens || 0) * st.priceIn + (u.completion_tokens || 0) * st.priceOut) / 1e6);
    return ((j.choices || [])[0] || {}).message?.content || '';
  }
  const SIZES = { square: '1024x1024', vertical: '1024x1536', horizontal: '1536x1024' };
  async function oaImage(prompt, shape) {
    const key = process.env.OPENAI_API_KEY; if (!key) throw aiErr('no_openai');
    if (!(await canSpend())) throw aiErr('limit_reached');
    const st = await settings(); const b = await brand();
    const full = `${prompt}\n\nBrand style for ${b.name}: ${b.style} Brand colors: ${b.colors.join(', ')}. Professional advertising photo/illustration quality for social media.`;
    const r = await fetch((process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1') + '/images/generations', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ model: st.imageModel, prompt: full.slice(0, 3800), size: SIZES[shape] || SIZES.square, quality: st.imageQuality, n: 1 }), signal: AbortSignal.timeout(180e3) }).catch(e => { throw aiErr('openai_error', 'sem conexão com a OpenAI (' + e.message + ')'); });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { console.error('mkt image', r.status, JSON.stringify(j).slice(0, 300)); throw aiErr(r.status === 401 ? 'openai_key_invalid' : 'openai_error', (j.error && j.error.message) || ''); }
    const u = j.usage || {}; await addSpend(u.output_tokens ? ((u.input_tokens || 0) * st.imgPriceIn + u.output_tokens * st.imgPriceOut) / 1e6 : 0.02, true);
    const b64 = j.data && j.data[0] && j.data[0].b64_json; if (!b64) throw aiErr('openai_error', 'no image returned');
    const id = crypto.randomUUID(); await store.putMedia(id, 'image/png', Buffer.from(b64, 'base64'));
    await addLib({ id, type: 'image/png', name: prompt.slice(0, 60), source: 'ai' }); return id;
  }
  async function systemPrompt() {
    const b = await brand();
    return `You are the Marketing Studio IA of ${b.name}, developed by ${b.developer}. You help the platform administrator with digital marketing for the US house cleaning market.
About the platform: ${b.about}
AI assistants inside the app (keep their names, they are not replaced): ${b.alice} ${b.gih}
Brand voice: ${b.voice}
Visual identity: colors ${b.colors.join(', ')}; font ${b.fonts}; style: ${b.style}
Slogans: ${b.slogans.join(' | ')}
Audiences: company owners (house cleaning business owners), clients (homeowners who book cleanings), employees (cleaners working for a company), helpers (independent helpers looking for work).
Rules: never invent prices, discounts or features that are not listed above; promotions you suggest must be marked as suggestions for the admin to approve. Never promise guaranteed income. Respect Meta advertising policies. Answer in the language the admin writes in (English, Portuguese or Spanish) unless asked otherwise. Be concise and practical. Signup link: ${SITE()}/login/`;
  }

  /* ---------- library ---------- */
  async function addLib(item) { await lock('mkt:lib', async () => { const l = await store.get('mkt:lib', []); l.unshift({ ...item, ts: Date.now() }); await store.set('mkt:lib', l.slice(0, 2000)); }); }

  /* ---------- posts ---------- */
  const pk = id => 'mkt:post:' + id;
  async function allPosts() { return (await store.list('mkt:post:')).filter(Boolean); }
  function cleanPost(b, cur) {
    const p = { ...(cur || {}) };
    if (b.caption !== undefined) p.caption = str(b.caption, 2200);
    if (b.hashtags !== undefined) p.hashtags = str(b.hashtags, 600);
    if (b.type !== undefined) p.type = TYPES.includes(b.type) ? b.type : 'post';
    if (b.networks !== undefined) p.networks = (Array.isArray(b.networks) ? b.networks : []).filter(n => NETS.includes(n));
    if (b.media !== undefined) p.media = (Array.isArray(b.media) ? b.media : []).filter(m => m && /^[a-f0-9-]{36}$/.test(m.id) && /^(image|video)\//.test(m.type)).slice(0, 10).map(m => ({ id: m.id, type: m.type }));
    if (b.at !== undefined) p.at = Number(b.at) || null;
    if (b.audience !== undefined) p.audience = AUD.includes(b.audience) ? b.audience : 'general';
    if (b.lang !== undefined) p.lang = str(b.lang, 20);
    if (b.title !== undefined) p.title = str(b.title, 120);
    if (b.imagePrompt !== undefined) p.imagePrompt = str(b.imagePrompt, 1000);
    if (b.link !== undefined) p.link = !!b.link;
    return p;
  }
  function validate(p, forSchedule) {
    if (!p.caption && !(p.media || []).length) return 'empty_post';
    if (forSchedule) {
      if (!(p.networks || []).length) return 'choose_network';
      if (!p.at) return 'choose_time';
      const imgs = (p.media || []).filter(m => m.type.startsWith('image/')), vids = (p.media || []).filter(m => m.type.startsWith('video/'));
      if (p.networks.includes('instagram') && !(p.media || []).length) return 'instagram_needs_media';
      if (p.type === 'reel' && vids.length !== 1) return 'reel_needs_one_video';
      if (p.type === 'carousel' && (p.media || []).length < 2) return 'carousel_needs_2';
      if (p.type === 'story' && (p.media || []).length !== 1) return 'story_needs_one_media';
      if (p.type === 'post' && imgs.length + vids.length > 1) return 'use_carousel_for_many';
    }
    return '';
  }
  async function savePost(p) { p.updated = Date.now(); await store.set(pk(p.id), p); return p; }
  function hist(p, msg) { p.history = [{ ts: Date.now(), msg }, ...(p.history || [])].slice(0, 40); }
  const fullCaption = p => {
    let c = (p.caption || '').trim(); if (p.link) c += `\n\n${SITE()}/login/?ref=mkt-${p.id.slice(0, 8)}`;
    if (p.hashtags) c += '\n\n' + p.hashtags.trim(); return c.slice(0, 2200);
  };

  /* ---------- Meta Graph API ---------- */
  const graph = async (pathq, opt = {}) => {
    const url = pathq.startsWith('http') ? pathq : `${process.env.META_GRAPH_URL || 'https://graph.facebook.com'}/${GV()}/${pathq}`;
    const r = await fetch(url, { method: opt.method || 'GET', headers: opt.body ? { 'Content-Type': 'application/json' } : {}, body: opt.body ? JSON.stringify(opt.body) : undefined, signal: AbortSignal.timeout(90e3) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) { const e = new Error((j.error && j.error.message) || ('graph ' + r.status)); e.meta = j.error || {}; throw e; }
    return j;
  };
  async function metaConn() { const m = await store.get('mkt:meta', null); if (!m) return null; const s = dec(m.enc); if (!s) return { ...m, broken: true }; return { ...m, secret: s }; }
  const metaReady = () => !!(process.env.META_APP_ID && process.env.META_APP_SECRET);
  const SCOPES = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts', 'read_insights', 'business_management', 'instagram_basic', 'instagram_content_publish', 'instagram_manage_insights'];
  const redirectUri = () => API_URL() + '/api/mkt/meta/callback';

  // public URL Meta can download; Instagram only takes JPEG images, so other formats are converted once
  function run(args) { return new Promise((ok, no) => { const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let e = ''; p.stderr.on('data', d => (e += d).length > 4000 && (e = e.slice(-4000))); const t = setTimeout(() => p.kill('SIGKILL'), 120e3); p.on('close', c => { clearTimeout(t); c === 0 ? ok() : no(new Error('ffmpeg ' + c + ': ' + e.slice(-300))); }); p.on('error', no); }); }
  async function toJpeg(id) {
    const m = await store.getMedia(id); if (!m) throw new Error('media_missing');
    if (m.type === 'image/jpeg') return id;
    const cache = await store.get('mkt:jpg:' + id, null); if (cache) return cache;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mkt-')); try {
      const a = path.join(dir, 'in'), b = path.join(dir, 'out.jpg'); fs.writeFileSync(a, Buffer.from(m.data));
      await run(['-y', '-hide_banner', '-loglevel', 'error', '-i', a, '-frames:v', '1', '-q:v', '3', b]);
      const nid = crypto.randomUUID(); await store.putMedia(nid, 'image/jpeg', fs.readFileSync(b)); await store.set('mkt:jpg:' + id, nid); return nid;
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  const murl = id => API_URL() + '/media/' + id;

  async function igWait(cid, token) {
    for (let i = 0; i < 40; i++) { const s = await graph(`${cid}?fields=status_code,status&access_token=${encodeURIComponent(token)}`); if (s.status_code === 'FINISHED') return; if (s.status_code === 'ERROR' || s.status_code === 'EXPIRED') throw new Error('instagram processing: ' + (s.status || s.status_code)); await new Promise(r => setTimeout(r, 6000)); }
    throw new Error('instagram processing timeout');
  }
  async function igPublish(p, acct) {
    const tk = acct.token, ig = acct.ig.id, cap = fullCaption(p); const q = `access_token=${encodeURIComponent(tk)}`;
    const item = async (m, extra) => m.type.startsWith('video/') ? { video_url: murl(m.id), ...extra } : { image_url: murl(await toJpeg(m.id)), ...extra };
    let cid;
    if (p.type === 'carousel') {
      const kids = [];
      for (const m of p.media) { const it = await item(m, { is_carousel_item: true }); if (it.video_url) it.media_type = 'VIDEO'; const c = await graph(`${ig}/media?${q}`, { method: 'POST', body: it }); if (it.video_url) await igWait(c.id, tk); kids.push(c.id); }
      cid = (await graph(`${ig}/media?${q}`, { method: 'POST', body: { media_type: 'CAROUSEL', children: kids.join(','), caption: cap } })).id;
    } else if (p.type === 'story') {
      const it = await item(p.media[0], { media_type: 'STORIES' }); cid = (await graph(`${ig}/media?${q}`, { method: 'POST', body: it })).id; if (it.video_url) await igWait(cid, tk);
    } else if (p.type === 'reel' || p.media[0].type.startsWith('video/')) {
      cid = (await graph(`${ig}/media?${q}`, { method: 'POST', body: { media_type: 'REELS', video_url: murl(p.media[0].id), caption: cap, share_to_feed: true } })).id; await igWait(cid, tk);
    } else {
      cid = (await graph(`${ig}/media?${q}`, { method: 'POST', body: { image_url: murl(await toJpeg(p.media[0].id)), caption: cap } })).id; await igWait(cid, tk).catch(() => {});
    }
    const pub = await graph(`${ig}/media_publish?${q}`, { method: 'POST', body: { creation_id: cid } });
    let url = ''; try { url = (await graph(`${pub.id}?fields=permalink&${q}`)).permalink || ''; } catch (e) {}
    return { id: pub.id, url, account: acct.ig.username || ig };
  }
  async function fbPublish(p, acct) {
    const tk = acct.token, pg = acct.id, cap = fullCaption(p); const q = `access_token=${encodeURIComponent(tk)}`; const media = p.media || [];
    let id;
    if (p.type === 'story') {
      const m = media[0]; if (m.type.startsWith('video/')) throw new Error('facebook_video_story_not_supported');
      const ph = await graph(`${pg}/photos?${q}`, { method: 'POST', body: { url: murl(m.id), published: false } });
      id = (await graph(`${pg}/photo_stories?${q}`, { method: 'POST', body: { photo_id: ph.id } })).post_id || ph.id;
    } else if (!media.length) id = (await graph(`${pg}/feed?${q}`, { method: 'POST', body: { message: cap } })).id;
    else if (media.length === 1 && media[0].type.startsWith('video/')) id = (await graph(`${pg}/videos?${q}`, { method: 'POST', body: { file_url: murl(media[0].id), description: cap } })).id;
    else if (media.length === 1) id = (await graph(`${pg}/photos?${q}`, { method: 'POST', body: { url: murl(media[0].id), caption: cap } })).post_id;
    else {
      const ids = []; for (const m of media.filter(x => x.type.startsWith('image/'))) ids.push((await graph(`${pg}/photos?${q}`, { method: 'POST', body: { url: murl(m.id), published: false } })).id);
      id = (await graph(`${pg}/feed?${q}`, { method: 'POST', body: { message: cap, attached_media: ids.map(x => ({ media_fbid: x })) } })).id;
    }
    return { id, url: id ? 'https://www.facebook.com/' + id : '', account: acct.name };
  }
  async function targets() { // enabled page and instagram accounts
    const m = await metaConn(); if (!m || m.broken) return null; const on = m.enabled || {};
    const pages = (m.secret.pages || []);
    return { fb: pages.filter(x => on['fb:' + x.id] !== false), ig: pages.filter(x => x.ig && on['ig:' + x.ig.id] !== false) };
  }

  /* ---------- publishing (one post) ---------- */
  async function publish(id) {
    return lock('mkt:pub:' + id, async () => {
      const p = await store.get(pk(id), null); if (!p) return;
      const camp = p.campaign ? await store.get('mkt:camp:' + p.campaign, null) : null;
      if (camp && (camp.paused || camp.status === 'canceled')) { p.status = camp.status === 'canceled' ? 'canceled' : 'scheduled'; await savePost(p); return; }
      if (p.imagePending) { p.at = Date.now() + 10 * 60e3; hist(p, 'Aguardando a imagem da IA ficar pronta'); await savePost(p); return; }
      const t = await targets(); p.results = p.results || {}; p.tries = (p.tries || 0) + 1; p.status = 'publishing'; p.lease = Date.now() + 15 * 60e3; await savePost(p);
      const errs = [];
      if (!t) errs.push('Meta não conectada');
      else for (const net of p.networks || []) {
        const accts = net === 'facebook' ? t.fb : t.ig; if (!accts.length) { errs.push(net + ': nenhuma conta ativa'); continue; }
        for (const a of accts) {
          const key = net + ':' + (net === 'facebook' ? a.id : a.ig.id); if (p.results[key] && p.results[key].id) continue; // never publish twice
          try { const r = net === 'facebook' ? await fbPublish(p, a) : await igPublish(p, a); p.results[key] = { ...r, at: Date.now(), net }; await savePost(p); await log('published', `${net} ${r.account}`, p.id); }
          catch (e) { errs.push(`${net} ${a.name || ''}: ${e.message}`); await log('error', `${net}: ${e.message}`, p.id); }
        }
      }
      delete p.lease;
      if (!errs.length) { p.status = 'published'; p.publishedAt = Date.now(); p.error = ''; hist(p, 'Publicada'); }
      else if (p.tries < MAX_TRIES && t) { p.status = 'scheduled'; p.at = Date.now() + (p.tries === 1 ? 5 : 20) * 60e3; p.error = errs.join(' | '); hist(p, 'Falhou, nova tentativa programada: ' + p.error); }
      else { p.status = 'failed'; p.error = errs.join(' | '); hist(p, 'Falha na publicação: ' + p.error); await notice('Falha ao publicar "' + (p.title || (p.caption || '').slice(0, 40)) + '": ' + p.error, p.id); }
      await savePost(p);
    });
  }

  /* ---------- scheduler ---------- */
  let ticking = false;
  async function tick() {
    if (ticking) return; ticking = true;
    try {
      const now = Date.now(); const posts = await allPosts();
      for (const p of posts) if (p.status === 'publishing' && p.lease && p.lease < now) { p.status = 'scheduled'; delete p.lease; hist(p, 'Retomada após interrupção'); await savePost(p); }
      const due = posts.filter(p => p.status === 'scheduled' && p.at && p.at <= now).sort((a, b) => a.at - b.at).slice(0, 5);
      for (const p of due) await publish(p.id).catch(e => console.error('mkt publish', e));
      const d = new Date().toISOString().slice(0, 10); // daily follower snapshot
      if (!(await store.get('mkt:fol:' + d, null))) await snapshotFollowers(d).catch(() => {});
    } catch (e) { console.error('mkt tick', e); }
    ticking = false;
  }
  async function snapshotFollowers(d) {
    const t = await targets(); if (!t) return; const snap = {};
    for (const a of t.fb) { try { const r = await graph(`${a.id}?fields=followers_count,fan_count&access_token=${encodeURIComponent(a.token)}`); snap['fb:' + a.id] = r.followers_count || r.fan_count || 0; } catch (e) {} }
    for (const a of t.ig) { try { const r = await graph(`${a.ig.id}?fields=followers_count&access_token=${encodeURIComponent(a.token)}`); snap['ig:' + a.ig.id] = r.followers_count || 0; } catch (e) {} }
    await store.set('mkt:fol:' + d, snap);
  }
  setInterval(tick, 30e3); setTimeout(tick, 8e3);

  /* ---------- insights ---------- */
  async function insights(p) {
    const t = await targets(); if (!t) return p; const out = {};
    for (const [key, r] of Object.entries(p.results || {})) {
      const acct = r.net === 'facebook' ? t.fb.find(a => 'facebook:' + a.id === key) : t.ig.find(a => 'instagram:' + a.ig.id === key); if (!acct || !r.id) continue;
      const q = 'access_token=' + encodeURIComponent(acct.token); const m = {};
      if (r.net === 'instagram') {
        try { const f = await graph(`${r.id}?fields=like_count,comments_count&${q}`); m.likes = f.like_count || 0; m.comments = f.comments_count || 0; } catch (e) {}
        for (const met of ['reach', 'views', 'shares', 'saved']) { try { const i = await graph(`${r.id}/insights?metric=${met}&${q}`); m[met] = ((i.data || [])[0] || {}).values?.[0]?.value || 0; } catch (e) {} }
      } else {
        try { const f = await graph(`${r.id}?fields=shares,reactions.summary(total_count),comments.summary(total_count)&${q}`); m.likes = f.reactions?.summary?.total_count || 0; m.comments = f.comments?.summary?.total_count || 0; m.shares = f.shares?.count || 0; } catch (e) {}
        for (const [met, k] of [['post_impressions_unique', 'reach'], ['post_clicks', 'clicks'], ['post_media_view', 'views']]) { try { const i = await graph(`${r.id}/insights?metric=${met}&${q}`); m[k] = ((i.data || [])[0] || {}).values?.[0]?.value || 0; } catch (e) {} }
      }
      out[key] = m;
    }
    p.insights = out; p.insightsAt = Date.now(); await savePost(p); return p;
  }

  /* ---------- timezone helpers for automation ---------- */
  function zoned(dateStr, timeStr, tz) { // wall time in tz -> UTC ms
    const [y, mo, d] = dateStr.split('-').map(Number), [h, mi] = timeStr.split(':').map(Number);
    let guess = Date.UTC(y, mo - 1, d, h, mi);
    for (let i = 0; i < 2; i++) { const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map(x => [x.type, x.value]));
      const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute); guess += Date.UTC(y, mo - 1, d, h, mi) - asUtc; }
    return guess;
  }
  function slots(r, n, tz) {
    const out = []; const days = (r.days && r.days.length ? r.days : [0, 1, 2, 3, 4, 5, 6]).map(Number); const times = (r.times && r.times.length ? r.times : ['10:00']).filter(x => /^\d{2}:\d{2}$/.test(x)).sort();
    const perDay = Math.max(1, Math.min(10, +r.perDay || 1)), perWeek = +r.perWeek || 99, perMonth = +r.perMonth || 999, gap = Math.max(0, +r.intervalHours || 0) * 3600e3;
    const start = new Date((r.start || new Date().toISOString().slice(0, 10)) + 'T12:00:00Z'), end = r.end ? new Date(r.end + 'T12:00:00Z') : new Date(start.getTime() + 365 * 864e5);
    const wk = {}, mo = {}; let last = 0;
    for (let d = new Date(start); d <= end && out.length < n; d = new Date(d.getTime() + 864e5)) {
      if (!days.includes(d.getUTCDay())) continue; const ds = d.toISOString().slice(0, 10); const w = Math.floor((d - start) / (7 * 864e5)), m = ds.slice(0, 7); let today = 0;
      for (const tm of times) {
        if (out.length >= n || today >= perDay || (wk[w] || 0) >= perWeek || (mo[m] || 0) >= perMonth) break;
        const at = zoned(ds, tm, tz); if (at < Date.now() + 5 * 60e3 || at - last < gap) continue;
        out.push(at); last = at; today++; wk[w] = (wk[w] || 0) + 1; mo[m] = (mo[m] || 0) + 1;
      }
    }
    return out;
  }

  /* ---------- campaign generation (bulk) ---------- */
  async function generatePlan(c) {
    const r = c.rules; const n = Math.max(1, Math.min(60, +r.count || 10));
    const mix = Object.entries(r.mix || {}).filter(([k, v]) => AUD.includes(k) && +v > 0).map(([k, v]) => `${v} for ${k}`).join(', ') || `${n} for a general audience`;
    const langs = (r.langs || ['en']).join(' + ');
    const prompt = `Create ${n} social media posts for Clean Connect USA.
Command from the admin: "${c.command}"
Audience split: ${mix}. Content type: ${r.type || 'post'}. Networks: ${(r.networks || []).join(', ')}.
Language(s) of each caption: ${langs}. If more than one language, write the full caption in each language, in that order, separated by a blank line.
Return JSON: {"posts":[{"audience":"company|client|employee|helper|general","title":"short internal title","caption":"caption without hashtags (max 1500 chars)","hashtags":"8-15 relevant hashtags","imagePrompt":"detailed English prompt for a professional brand image, no text in the image"}]} with exactly ${n} items, varied topics, no repeated hooks.`;
    const out = await oaChat([{ role: 'system', content: await systemPrompt() }, { role: 'user', content: prompt }], { jsonMode: true, max: Math.min(16000, 600 + n * 450) });
    let arr = []; try { arr = (JSON.parse(out.match(/\{[\s\S]*\}/)[0]).posts || []); } catch (e) { throw aiErr('openai_error', 'resposta da IA em formato inválido'); }
    return arr.slice(0, n);
  }
  async function buildCampaign(c) { // runs in background
    try {
      const st = await settings(); const list = await generatePlan(c); const at = slots(c.rules, list.length, st.tz);
      const status = c.mode === 'auto' ? 'scheduled' : c.mode === 'semi' ? 'pending' : 'draft';
      const shape = c.rules.type === 'story' || c.rules.type === 'reel' ? 'vertical' : (c.rules.shape || 'square');
      const ids = [];
      for (let i = 0; i < list.length; i++) {
        const x = list[i]; const p = cleanPost({ caption: x.caption, hashtags: x.hashtags, title: x.title, audience: x.audience, imagePrompt: x.imagePrompt, networks: c.rules.networks, type: c.rules.type === 'reel' ? 'post' : (c.rules.type || 'post'), lang: (c.rules.langs || []).join('+'), media: [], link: !!c.rules.link }, {});
        p.id = crypto.randomUUID(); p.created = Date.now(); p.campaign = c.id; p.at = at[i] || null; p.status = p.at ? status : 'draft'; p.imagePending = !!c.rules.images; p.shape = shape; hist(p, 'Criada pela IA (campanha ' + c.name + ')');
        await savePost(p); ids.push(p.id);
      }
      c.posts = ids; c.status = 'active'; c.generated = Date.now(); c.note = at.length < list.length ? `Só havia ${at.length} horários livres nas regras; ${list.length - at.length} ficaram como rascunho.` : '';
      await store.set('mkt:camp:' + c.id, c); await log('campaign', `Campanha "${c.name}": ${ids.length} publicações criadas`);
      if (c.rules.images) for (const id of ids) {
        const p = await store.get(pk(id), null); if (!p || p.status === 'canceled') continue;
        try { const mid = await oaImage(p.imagePrompt || p.caption.slice(0, 300), p.shape); const q = await store.get(pk(id), p); q.media = [{ id: mid, type: 'image/png' }]; q.imagePending = false; hist(q, 'Imagem criada pela IA'); await savePost(q); }
        catch (e) { const q = await store.get(pk(id), p); q.imagePending = false; q.error = 'Imagem não criada: ' + (e.detail || e.message); if (q.status === 'scheduled') q.status = 'pending'; hist(q, q.error); await savePost(q); await log('error', q.error, id); if (e.message === 'limit_reached' || e.message === 'no_openai' || e.message === 'openai_key_invalid') { await notice('Imagens da campanha "' + c.name + '" pararam: ' + e.message); break; } }
      }
    } catch (e) { c.status = 'failed'; c.error = e.detail || e.message; await store.set('mkt:camp:' + c.id, c); await notice('A campanha "' + c.name + '" não foi criada: ' + c.error); await log('error', 'campanha: ' + c.error); }
  }

  /* ---------- routes ---------- */
  const okId = id => /^[a-f0-9-]{36}$/.test(id || '');
  const fail = (res, e) => send(res, e.http || 500, { error: e.message, detail: e.detail || '' });

  async function adminRoutes(req, res, p, url) {
    const M = req.method;
    if (p === '/api/admin/mkt/overview' && M === 'GET') {
      const posts = await allPosts(); const by = {}; for (const s of STATUS) by[s] = 0; for (const x of posts) by[x.status] = (by[x.status] || 0) + 1;
      const m = await metaConn(); const t = m && !m.broken ? m.secret.pages || [] : [];
      return send(res, 200, { by, next: posts.filter(x => x.status === 'scheduled').sort((a, b) => a.at - b.at).slice(0, 5).map(x => ({ id: x.id, at: x.at, title: x.title || (x.caption || '').slice(0, 60), networks: x.networks })),
        failed: posts.filter(x => x.status === 'failed').slice(0, 5).map(x => ({ id: x.id, title: x.title || (x.caption || '').slice(0, 60), error: x.error })),
        openai: !!process.env.OPENAI_API_KEY, metaApp: metaReady(), meta: m ? { name: m.user && m.user.name, broken: !!m.broken, pages: t.length, ig: t.filter(x => x.ig).length, at: m.at } : null,
        spend: await spend(), settings: await settings(), notes: (await store.get('mkt:notes', [])).filter(n => !n.read).slice(0, 10) });
    }
    if (p === '/api/admin/mkt/notes/read' && M === 'POST') { await lock('mkt:notes', async () => { const l = await store.get('mkt:notes', []); l.forEach(n => (n.read = true)); await store.set('mkt:notes', l); }); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/mkt/log' && M === 'GET') return send(res, 200, { log: await store.get('mkt:log', []) });

    // settings & brand
    if (p === '/api/admin/mkt/settings' && M === 'GET') return send(res, 200, { settings: await settings(), spend: await spend(), openai: !!process.env.OPENAI_API_KEY, metaApp: !!process.env.META_APP_ID, metaSecret: !!process.env.META_APP_SECRET, redirect: redirectUri(), graph: GV(), apiUrl: API_URL() });
    if (p === '/api/admin/mkt/settings' && M === 'PUT') {
      const b = await json(req); const cur = await settings(); const n = { ...cur };
      for (const k of ['model', 'imageModel', 'tz']) if (b[k] !== undefined) n[k] = str(b[k], 60) || cur[k];
      if (['low', 'medium', 'high'].includes(b.imageQuality)) n.imageQuality = b.imageQuality;
      for (const k of ['priceIn', 'priceOut', 'imgPriceIn', 'imgPriceOut', 'monthlyLimit']) if (b[k] !== undefined && isFinite(+b[k]) && +b[k] >= 0) n[k] = +b[k];
      try { new Intl.DateTimeFormat('en-US', { timeZone: n.tz }); } catch (e) { n.tz = cur.tz; }
      await store.set('mkt:settings', n); return send(res, 200, { settings: n });
    }
    if (p === '/api/admin/mkt/brand' && M === 'GET') return send(res, 200, { brand: await brand() });
    if (p === '/api/admin/mkt/brand' && M === 'PUT') {
      const b = await json(req); const cur = await brand(); const n = { ...cur };
      for (const k of ['name', 'developer', 'fonts', 'voice', 'style', 'alice', 'gih', 'about']) if (b[k] !== undefined) n[k] = str(b[k], k === 'about' ? 3000 : 800);
      if (Array.isArray(b.colors)) n.colors = b.colors.filter(c => /^#[0-9a-fA-F]{6}$/.test(c)).slice(0, 8);
      if (Array.isArray(b.slogans)) n.slogans = b.slogans.map(s => str(s, 160)).filter(Boolean).slice(0, 12);
      if (Array.isArray(b.templates)) n.templates = b.templates.map(t => ({ name: str(t.name, 60), text: str(t.text, 2000) })).filter(t => t.text).slice(0, 40);
      for (const k of ['logo', 'devLogo']) if (b[k] !== undefined) n[k] = okId(b[k]) ? b[k] : '';
      if (Array.isArray(b.images)) n.images = b.images.filter(okId).slice(0, 60);
      await store.set('mkt:brand', n); return send(res, 200, { brand: n });
    }

    // library
    if (p === '/api/admin/mkt/library' && M === 'GET') return send(res, 200, { items: await store.get('mkt:lib', []) });
    if (p === '/api/admin/mkt/library' && M === 'POST') { const b = await json(req); if (!okId(b.id) || !/^(image|video)\//.test(b.type || '')) return send(res, 400, { error: 'bad media' }); await addLib({ id: b.id, type: b.type, name: str(b.name, 80), source: 'upload' }); return send(res, 200, { ok: true }); }
    if (p.startsWith('/api/admin/mkt/library/') && M === 'DELETE') { const id = p.split('/').pop(); if (!okId(id)) return send(res, 400, { error: 'bad id' });
      const used = (await allPosts()).some(x => x.status !== 'published' && x.status !== 'canceled' && (x.media || []).some(m => m.id === id)); if (used) return send(res, 409, { error: 'in_use' });
      await lock('mkt:lib', async () => { const l = (await store.get('mkt:lib', [])).filter(x => x.id !== id); await store.set('mkt:lib', l); }); await store.delMedia(id); return send(res, 200, { ok: true }); }

    // AI
    if (p === '/api/admin/mkt/ai/chat' && M === 'POST') {
      const b = await json(req); const msgs = (Array.isArray(b.messages) ? b.messages : []).slice(-20).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: str(m.content, 6000) })).filter(m => m.content);
      if (!msgs.length) return send(res, 400, { error: 'empty' });
      try { const text = await oaChat([{ role: 'system', content: await systemPrompt() }, ...msgs], { max: 2500 });
        const id = okId(b.chatId) ? b.chatId : crypto.randomUUID(); const all = [...msgs, { role: 'assistant', content: text }];
        await store.set('mkt:chat:' + id, { id, title: str(msgs[0].content, 80), messages: all.slice(-40), ts: Date.now() }); return send(res, 200, { text, chatId: id, spend: await spend() }); }
      catch (e) { return fail(res, e); }
    }
    if (p === '/api/admin/mkt/ai/chats' && M === 'GET') { const l = await store.list('mkt:chat:'); return send(res, 200, { chats: l.filter(Boolean).sort((a, b) => b.ts - a.ts).slice(0, 50).map(c => ({ id: c.id, title: c.title, ts: c.ts })) }); }
    if (p.startsWith('/api/admin/mkt/ai/chats/')) { const id = p.split('/').pop(); if (!okId(id)) return send(res, 400, { error: 'bad id' });
      if (M === 'GET') return send(res, 200, { chat: await store.get('mkt:chat:' + id, null) }); if (M === 'DELETE') { await store.del('mkt:chat:' + id); return send(res, 200, { ok: true }); } }
    if (p === '/api/admin/mkt/ai/write' && M === 'POST') { // caption + hashtags + image prompt for one post
      const b = await json(req); const langs = (Array.isArray(b.langs) && b.langs.length ? b.langs : ['en']).join(' + ');
      const ask = `Write one ${str(b.type, 20) || 'post'} for ${(b.networks || []).join(' and ') || 'Instagram and Facebook'} aimed at ${AUD.includes(b.audience) ? b.audience : 'general'} audience. Topic/brief: "${str(b.brief, 1500)}". Language(s): ${langs} (full caption in each language, separated by a blank line).
Return JSON {"title":"","caption":"","hashtags":"","imagePrompt":"","bestTimes":["day and time suggestions in US Eastern time"]}`;
      try { const out = await oaChat([{ role: 'system', content: await systemPrompt() }, { role: 'user', content: ask }], { jsonMode: true, max: 2000 }); return send(res, 200, JSON.parse(out.match(/\{[\s\S]*\}/)[0])); }
      catch (e) { return e.http ? fail(res, e) : send(res, 502, { error: 'openai_error', detail: 'resposta inválida' }); }
    }
    if (p === '/api/admin/mkt/ai/image' && M === 'POST') { const b = await json(req); const pr = str(b.prompt, 1500); if (!pr) return send(res, 400, { error: 'empty' });
      try { const id = await oaImage(pr, b.shape); return send(res, 200, { id, type: 'image/png', spend: await spend() }); } catch (e) { return fail(res, e); } }
    if (p === '/api/admin/mkt/ai/analyze' && M === 'POST') {
      const posts = (await allPosts()).filter(x => x.status === 'published' && x.insights).sort((a, b) => (b.publishedAt || 0) - (a.publishedAt || 0)).slice(0, 40)
        .map(x => ({ title: x.title || (x.caption || '').slice(0, 60), type: x.type, audience: x.audience, networks: x.networks, at: new Date(x.publishedAt || x.at).toISOString(), insights: x.insights }));
      if (!posts.length) return send(res, 400, { error: 'no_data' });
      try { const text = await oaChat([{ role: 'system', content: await systemPrompt() }, { role: 'user', content: `Analyze the performance of these published posts (real data from Meta) and give concrete suggestions for the next campaigns: best audiences, formats, times, topics, what to stop. Answer in Portuguese. Data: ${JSON.stringify(posts)}` }], { max: 2500 }); return send(res, 200, { text }); }
      catch (e) { return fail(res, e); }
    }

    // posts
    if (p === '/api/admin/mkt/posts' && M === 'GET') {
      const from = +url.searchParams.get('from') || 0, to = +url.searchParams.get('to') || 0, st = url.searchParams.get('status') || '', camp = url.searchParams.get('campaign') || '';
      let l = await allPosts(); if (from || to) l = l.filter(x => x.at && (!from || x.at >= from) && (!to || x.at < to)); if (st) l = l.filter(x => x.status === st); if (camp) l = l.filter(x => x.campaign === camp);
      return send(res, 200, { posts: l.sort((a, b) => (a.at || 9e15) - (b.at || 9e15)).slice(0, 1000) });
    }
    if (p === '/api/admin/mkt/posts' && M === 'POST') {
      const b = await json(req); const x = cleanPost(b, {}); x.id = crypto.randomUUID(); x.created = Date.now(); x.type = x.type || 'post'; x.networks = x.networks || []; x.media = x.media || [];
      const want = ['draft', 'pending', 'scheduled'].includes(b.status) ? b.status : 'draft';
      const er = validate(x, want !== 'draft'); if (er) return send(res, 400, { error: er });
      x.status = want; hist(x, 'Criada manualmente'); await savePost(x); return send(res, 200, { post: x });
    }
    const mp = p.match(/^\/api\/admin\/mkt\/posts\/([a-f0-9-]{36})(?:\/(\w+))?$/);
    if (mp) {
      const id = mp[1], act = mp[2] || ''; const x = await store.get(pk(id), null); if (!x) return send(res, 404, { error: 'not found' });
      if (!act && M === 'GET') return send(res, 200, { post: x });
      if (!act && M === 'PUT') { if (['published', 'publishing'].includes(x.status)) return send(res, 409, { error: 'already_published' }); const b = await json(req); const n = cleanPost(b, x);
        if (n.status === 'scheduled' || n.status === 'pending') { const er = validate(n, true); if (er) return send(res, 400, { error: er }); } hist(n, 'Editada'); await savePost(n); return send(res, 200, { post: n }); }
      if (!act && M === 'DELETE') { if (x.status === 'publishing') return send(res, 409, { error: 'publishing_now' }); await store.del(pk(id)); return send(res, 200, { ok: true }); }
      if (M === 'POST' && ['approve', 'schedule'].includes(act)) { const er = validate(x, true); if (er) return send(res, 400, { error: er }); if (x.at < Date.now() - 60e3) return send(res, 400, { error: 'time_in_past' }); x.status = 'scheduled'; x.tries = 0; hist(x, act === 'approve' ? 'Aprovada' : 'Programada'); await savePost(x); return send(res, 200, { post: x }); }
      if (M === 'POST' && act === 'pending') { if (['published', 'publishing'].includes(x.status)) return send(res, 409, { error: 'already_published' }); const er = validate(x, true); if (er) return send(res, 400, { error: er }); x.status = 'pending'; hist(x, 'Enviada para aprovação'); await savePost(x); return send(res, 200, { post: x }); }
      if (M === 'POST' && act === 'cancel') { if (['published', 'publishing'].includes(x.status)) return send(res, 409, { error: 'already_published' }); x.status = 'canceled'; hist(x, 'Cancelada'); await savePost(x); return send(res, 200, { post: x }); }
      if (M === 'POST' && act === 'draft') { if (['published', 'publishing'].includes(x.status)) return send(res, 409, { error: 'already_published' }); x.status = 'draft'; hist(x, 'Voltou para rascunho'); await savePost(x); return send(res, 200, { post: x }); }
      if (M === 'POST' && act === 'publish') { if (['published', 'publishing'].includes(x.status)) return send(res, 409, { error: 'already_published' }); const er = validate({ ...x, at: x.at || Date.now() }, true); if (er) return send(res, 400, { error: er }); if (!(await targets())) return send(res, 400, { error: 'meta_not_connected' });
        x.status = 'scheduled'; x.at = Date.now(); x.tries = 0; hist(x, 'Publicar agora'); await savePost(x); await publish(id); return send(res, 200, { post: await store.get(pk(id), x) }); }
      if (M === 'POST' && act === 'retry') { if (x.status !== 'failed') return send(res, 400, { error: 'not_failed' }); x.status = 'scheduled'; x.at = Date.now(); x.tries = 0; hist(x, 'Nova tentativa manual'); await savePost(x); return send(res, 200, { post: x }); }
      if (M === 'POST' && act === 'insights') { if (x.status !== 'published') return send(res, 400, { error: 'not_published' }); try { return send(res, 200, { post: await insights(x) }); } catch (e) { return send(res, 502, { error: e.message }); } }
      if (M === 'POST' && act === 'image') { const b = await json(req).catch(() => ({})); try { const mid = await oaImage(str(b.prompt, 1500) || x.imagePrompt || (x.caption || '').slice(0, 300), b.shape || x.shape || 'square'); x.media = [...(b.add ? x.media || [] : []), { id: mid, type: 'image/png' }]; x.imagePending = false; hist(x, 'Nova imagem da IA'); await savePost(x); return send(res, 200, { post: x, spend: await spend() }); } catch (e) { return fail(res, e); } }
    }

    // campaigns (automation)
    if (p === '/api/admin/mkt/campaigns' && M === 'GET') { const l = (await store.list('mkt:camp:')).filter(Boolean).sort((a, b) => b.created - a.created); const posts = await allPosts();
      return send(res, 200, { campaigns: l.map(c => { const ps = posts.filter(x => x.campaign === c.id); const by = {}; ps.forEach(x => (by[x.status] = (by[x.status] || 0) + 1)); return { ...c, by, total: ps.length }; }) }); }
    if (p === '/api/admin/mkt/campaigns' && M === 'POST') {
      const b = await json(req); const r = b.rules || {};
      const c = { id: crypto.randomUUID(), name: str(b.name, 80) || 'Campanha', command: str(b.command, 3000), mode: ['manual', 'semi', 'auto'].includes(b.mode) ? b.mode : 'semi', created: Date.now(), status: 'generating', paused: false,
        rules: { count: Math.max(1, Math.min(60, +r.count || 10)), mix: r.mix || {}, langs: (r.langs || ['en']).filter(l => ['en', 'pt', 'es'].includes(l)), networks: (r.networks || []).filter(n => NETS.includes(n)), type: TYPES.includes(r.type) ? r.type : 'post', shape: ['square', 'vertical', 'horizontal'].includes(r.shape) ? r.shape : 'square',
          days: (r.days || []).map(Number).filter(d => d >= 0 && d <= 6), times: (r.times || []).filter(t => /^\d{2}:\d{2}$/.test(t)).slice(0, 10), perDay: +r.perDay || 1, perWeek: +r.perWeek || 0, perMonth: +r.perMonth || 0, intervalHours: +r.intervalHours || 0,
          start: /^\d{4}-\d{2}-\d{2}$/.test(r.start) ? r.start : new Date().toISOString().slice(0, 10), end: /^\d{4}-\d{2}-\d{2}$/.test(r.end) ? r.end : '', images: !!r.images, link: !!r.link } };
      if (!c.command) return send(res, 400, { error: 'empty_command' }); if (!c.rules.networks.length) return send(res, 400, { error: 'choose_network' });
      if (!process.env.OPENAI_API_KEY) return send(res, 503, { error: 'no_openai' }); if (!(await canSpend())) return send(res, 402, { error: 'limit_reached' });
      if (c.rules.type === 'reel' || c.rules.type === 'carousel') return send(res, 400, { error: 'automation_supports_post_story' });
      await store.set('mkt:camp:' + c.id, c); buildCampaign(c); return send(res, 200, { campaign: c });
    }
    const mc = p.match(/^\/api\/admin\/mkt\/campaigns\/([a-f0-9-]{36})\/(\w+)$/);
    if (mc && M === 'POST') {
      const c = await store.get('mkt:camp:' + mc[1], null); if (!c) return send(res, 404, { error: 'not found' }); const act = mc[2]; const posts = (await allPosts()).filter(x => x.campaign === c.id);
      if (act === 'pause') { c.paused = true; hist(c, 'Pausada'); }
      else if (act === 'resume') { c.paused = false; hist(c, 'Retomada'); for (const x of posts) if (x.status === 'scheduled' && x.at < Date.now()) { x.at = Date.now() + 2 * 60e3; await savePost(x); } }
      else if (act === 'cancel') { c.status = 'canceled'; for (const x of posts) if (!['published', 'publishing', 'canceled'].includes(x.status)) { x.status = 'canceled'; hist(x, 'Campanha cancelada'); await savePost(x); } }
      else if (act === 'approve') { let n = 0; for (const x of posts) if (x.status === 'pending' && !validate(x, true) && x.at > Date.now()) { x.status = 'scheduled'; hist(x, 'Aprovada (campanha)'); await savePost(x); n++; } c.lastApproved = n; }
      else if (act === 'shift') { const b = await json(req); const days = Math.max(-60, Math.min(365, +b.days || 0)); for (const x of posts) if (['draft', 'pending', 'scheduled'].includes(x.status) && x.at) { x.at += days * 864e5; hist(x, `Reprogramada ${days > 0 ? '+' : ''}${days} dia(s)`); await savePost(x); } }
      else return send(res, 400, { error: 'bad action' });
      await store.set('mkt:camp:' + c.id, c); return send(res, 200, { campaign: c });
    }

    // Meta connection
    if (p === '/api/admin/mkt/meta' && M === 'GET') { const m = await metaConn(); return send(res, 200, { app: metaReady(), redirect: redirectUri(), scopes: SCOPES, connected: !!m, broken: !!(m && m.broken), user: m && m.user, at: m && m.at, enabled: (m && m.enabled) || {},
      pages: m && !m.broken ? (m.secret.pages || []).map(x => ({ id: x.id, name: x.name, ig: x.ig ? { id: x.ig.id, username: x.ig.username } : null })) : [] }); }
    if (p === '/api/admin/mkt/meta/connect' && M === 'POST') {
      if (!metaReady()) return send(res, 400, { error: 'meta_app_missing' });
      const state = crypto.randomBytes(18).toString('hex'); await store.set('mkt:oauth:' + state, { ts: Date.now(), back: str((await json(req).catch(() => ({}))).back, 300) });
      const u = `https://www.facebook.com/${GV()}/dialog/oauth?client_id=${encodeURIComponent(process.env.META_APP_ID)}&redirect_uri=${encodeURIComponent(redirectUri())}&state=${state}&response_type=code&scope=${SCOPES.join(',')}`;
      return send(res, 200, { url: u });
    }
    if (p === '/api/admin/mkt/meta/enable' && M === 'PUT') { const b = await json(req); const m = await store.get('mkt:meta', null); if (!m) return send(res, 400, { error: 'not connected' }); m.enabled = {}; for (const [k, v] of Object.entries(b.enabled || {})) if (/^(fb|ig):\d+$/.test(k)) m.enabled[k] = !!v; await store.set('mkt:meta', m); return send(res, 200, { ok: true }); }
    if (p === '/api/admin/mkt/meta' && M === 'DELETE') { await store.del('mkt:meta'); await log('meta', 'Meta desconectada'); return send(res, 200, { ok: true }); }

    // reports
    if (p === '/api/admin/mkt/reports' && M === 'GET') {
      const posts = (await allPosts()).filter(x => x.status === 'published'); const tot = { reach: 0, views: 0, likes: 0, comments: 0, shares: 0, clicks: 0, saved: 0 };
      const rows = posts.map(x => { const s = { ...tot, ...Object.fromEntries(Object.keys(tot).map(k => [k, 0])) }; for (const m of Object.values(x.insights || {})) for (const k of Object.keys(tot)) s[k] += +m[k] || 0; for (const k of Object.keys(tot)) tot[k] += s[k];
        return { id: x.id, title: x.title || (x.caption || '').slice(0, 60), at: x.publishedAt || x.at, networks: x.networks, audience: x.audience, type: x.type, s, insightsAt: x.insightsAt || 0, url: Object.values(x.results || {}).map(r => r.url).filter(Boolean)[0] || '' }; });
      const fol = []; for (let i = 29; i >= 0; i--) { const d = new Date(Date.now() - i * 864e5).toISOString().slice(0, 10); const s = await store.get('mkt:fol:' + d, null); if (s) fol.push({ d, n: Object.values(s).reduce((a, b) => a + b, 0) }); }
      const users = await store.get('users', []); const refs = {}; for (const u of users) if (u.ref && /^mkt-/.test(u.ref)) refs[u.ref] = (refs[u.ref] || 0) + 1;
      const spends = []; for (let i = 5; i >= 0; i--) { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); const k = d.toISOString().slice(0, 7); const s = await store.get('mkt:spend:' + k, null); spends.push({ m: k, usd: s ? s.usd : 0 }); }
      return send(res, 200, { totals: tot, rows: rows.sort((a, b) => (b.s.reach + b.s.likes * 5) - (a.s.reach + a.s.likes * 5)).slice(0, 100), followers: fol, signups: refs, signupTotal: Object.values(refs).reduce((a, b) => a + b, 0), spends });
    }
    if (p === '/api/admin/mkt/reports/refresh' && M === 'POST') { const posts = (await allPosts()).filter(x => x.status === 'published').sort((a, b) => (a.insightsAt || 0) - (b.insightsAt || 0)).slice(0, 25); let n = 0; for (const x of posts) { try { await insights(x); n++; } catch (e) {} } return send(res, 200, { updated: n }); }
    return send(res, 404, { error: 'not found' });
  }

  async function callback(req, res, url) {
    const back = (q) => { res.writeHead(302, { Location: SITE() + '/admin/marketing/?' + q + '#social' }); res.end(); };
    const state = url.searchParams.get('state') || '', code = url.searchParams.get('code') || '';
    const st = /^[a-f0-9]{36}$/.test(state) ? await store.get('mkt:oauth:' + state, null) : null; if (state) await store.del('mkt:oauth:' + state).catch(() => {});
    if (!st || Date.now() - st.ts > 15 * 60e3) return back('meta=expired');
    if (!code) return back('meta=denied');
    try {
      const id = encodeURIComponent(process.env.META_APP_ID), sec = encodeURIComponent(process.env.META_APP_SECRET);
      const short = await graph(`oauth/access_token?client_id=${id}&redirect_uri=${encodeURIComponent(redirectUri())}&client_secret=${sec}&code=${encodeURIComponent(code)}`);
      const long = await graph(`oauth/access_token?grant_type=fb_exchange_token&client_id=${id}&client_secret=${sec}&fb_exchange_token=${encodeURIComponent(short.access_token)}`);
      const ut = long.access_token || short.access_token;
      const me = await graph(`me?fields=id,name&access_token=${encodeURIComponent(ut)}`);
      const acc = await graph(`me/accounts?fields=id,name,access_token,instagram_business_account{id,username}&limit=100&access_token=${encodeURIComponent(ut)}`);
      const pages = (acc.data || []).map(x => ({ id: x.id, name: x.name, token: x.access_token, ig: x.instagram_business_account ? { id: x.instagram_business_account.id, username: x.instagram_business_account.username || '' } : null }));
      await store.set('mkt:meta', { user: { id: me.id, name: me.name }, at: Date.now(), expires: long.expires_in ? Date.now() + long.expires_in * 1000 : null, enabled: {}, enc: enc({ userToken: ut, pages }) });
      await log('meta', `Meta conectada: ${pages.length} página(s), ${pages.filter(x => x.ig).length} Instagram`); return back('meta=ok');
    } catch (e) { console.error('meta callback', e.message); await log('error', 'Meta: ' + e.message); return back('meta=error&msg=' + encodeURIComponent(e.message.slice(0, 160))); }
  }

  return async function route(req, res, p) {
    if (p === '/api/mkt/meta/callback' && req.method === 'GET') return callback(req, res, new URL(req.url, 'http://x'));
    if (!p.startsWith('/api/admin/mkt/')) return false;
    if (!authed(req)) return send(res, 401, { error: 'login required' });
    return adminRoutes(req, res, p, new URL(req.url, 'http://x'));
  };
};
