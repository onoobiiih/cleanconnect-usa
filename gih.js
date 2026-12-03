// CleanConnect USA — GIH AI: marketing video studio.
// Real MP4s are rendered here with ffmpeg from the scenes the app draws (backgrounds, photos, phone clips,
// text overlays), with original synthesized music and optional narration (recorded voice or AI voice).
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
let FFMPEG = 'ffmpeg'; try { FFMPEG = require('ffmpeg-static') || 'ffmpeg'; } catch (e) { /* system ffmpeg */ }

module.exports = function gih(ctx) {
  const { store, send, json, readBody, userFrom, authed, str, tooMany, bump, helpers } = ctx;
  const month = () => new Date().toISOString().slice(0, 7);
  const FORMATS = { '9:16': [720, 1280], '1:1': [720, 720], '16:9': [1280, 720], '4:5': [720, 900] };
  const MUSIC = ['elegant', 'upbeat', 'calm', 'promo', 'none'];
  const upCount = new Map();
  const FREE_REDOS = 3; // edits of the same video don't use a new credit, up to 3 versions
  const locks = new Map();
  async function lock(key, fn) { const prev = locks.get(key) || Promise.resolve(); let done; const p = new Promise(r => (done = r)); locks.set(key, prev.then(() => p)); await prev; try { return await fn(); } finally { done(); if (locks.get(key) === p) locks.delete(key); } }

  /* ---------- plan limits & monthly usage ---------- */
  async function limitsFor(uid) {
    const u = await helpers.getUser(uid); if (!u) return null; const pl = helpers.planOf(u); const L = await helpers.gihLimits();
    return pl.plan ? { plan: pl.plan, ...L[pl.plan] } : { plan: null, texts: 0, videos: 0, maxSec: 5, narration: false, scheduled: false, autopilot: false, memory: 'basic' };
  }
  const useKey = uid => 'gih:use:' + uid + ':' + month();
  async function usage(uid) { return { texts: 0, videos: 0, ...(await store.get(useKey(uid), {})) }; }
  async function addUse(uid, field, n) { return lock(useKey(uid), async () => { const u = await usage(uid); u[field] = Math.max(0, (u[field] || 0) + n); await store.set(useKey(uid), u); return u; }); }
  async function stat(field, n = 1) { const k = 'gih:stats:' + month(); await lock(k, async () => { const s = await store.get(k, {}); s[field] = (s[field] || 0) + n; await store.set(k, s); }); }

  /* ---------- AI helpers (Anthropic for writing, OpenAI for the voice) ---------- */
  async function claude(system, user, max = 1800) {
    const key = process.env.ANTHROPIC_API_KEY; if (!key) return null;
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: process.env.GIH_MODEL || process.env.ALICE_MODEL_COMPLEX || 'claude-sonnet-5-5', max_tokens: max, system, messages: [{ role: 'user', content: user }] }) });
    const j = await r.json().catch(() => ({})); if (r.status === 401 || r.status === 403) { console.error('gih ai', r.status, 'invalid ANTHROPIC_API_KEY'); return null; } if (!r.ok) throw new Error('ai_error');
    await stat('ai_in', (j.usage || {}).input_tokens || 0); await stat('ai_out', (j.usage || {}).output_tokens || 0);
    return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  }
  const TTS_VOICES = { female: { professional: 'sage', friendly: 'nova', commercial: 'coral', animated: 'shimmer', elegant: 'alloy' }, male: { professional: 'onyx', friendly: 'echo', commercial: 'ash', animated: 'verse', elegant: 'onyx' } };
  async function tts(text, gender, tone, lang) {
    const key = process.env.OPENAI_API_KEY; if (!key) throw new Error('tts_off');
    const voice = (TTS_VOICES[gender] || TTS_VOICES.female)[tone] || 'nova';
    const r = await fetch('https://api.openai.com/v1/audio/speech', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: process.env.TTS_MODEL || 'gpt-4o-mini-tts', voice, input: str(text, 1200), response_format: 'mp3',
        instructions: `Speak in ${{ en: 'American English', pt: 'Brazilian Portuguese', es: 'US Spanish' }[lang] || 'American English'}. Tone: ${tone || 'friendly'}, clear, for a short commercial.` }) });
    if (!r.ok) throw new Error('tts_error'); await stat('tts_chars', text.length); return Buffer.from(await r.arrayBuffer());
  }

  /* ---------- original music, synthesized by ffmpeg (no third-party recordings) ---------- */
  function musicExpr(style) {
    const i = 'floor(mod(t,8)/2)';
    const ch = (a, b, c, d) => `if(eq(${i},0),${a},if(eq(${i},1),${b},if(eq(${i},2),${c},${d})))`;
    const f1 = ch(261.63, 196.0, 220.0, 174.61), f2 = ch(329.63, 246.94, 261.63, 220.0), f3 = ch(392.0, 293.66, 329.63, 261.63);
    const pad = `0.06*(sin(2*PI*${f1}*t)+sin(2*PI*${f2}*t)+sin(2*PI*${f3}*t))*(0.75+0.25*sin(2*PI*0.25*t))`;
    const step = style === 'elegant' || style === 'calm' ? 0.5 : 0.25;
    const n = `floor(mod(t/${step},3))`;
    const arp = `0.11*sin(2*PI*2*if(eq(${n},0),${f1},if(eq(${n},1),${f2},${f3}))*t)*exp(-7*mod(t,${step}))`;
    const bass = `0.09*sin(2*PI*${f1}/2*t)`;
    const kick = `0.28*sin(2*PI*52*mod(t,0.5))*exp(-16*mod(t,0.5))`;
    const hat = `0.025*sin(2*PI*7000*t+12*sin(2*PI*1300*t))*exp(-40*mod(t+0.25,0.5))`;
    if (style === 'calm') return pad;
    if (style === 'elegant') return `${pad}+${arp}+0.6*${bass}`;
    if (style === 'promo') return `${pad}*0.7+${arp}+${bass}+${kick}+${hat}`;
    return `${pad}*0.8+${arp}+${bass}+${kick}`; // upbeat
  }

  /* ---------- rendering ---------- */
  function run(args, timeoutMs) {
    return new Promise((ok, no) => { const p = spawn(FFMPEG, args, { stdio: ['ignore', 'ignore', 'pipe'] }); let err = '';
      const to = setTimeout(() => { p.kill('SIGKILL'); no(new Error('timeout')); }, timeoutMs);
      p.stderr.on('data', d => { err = (err + d).slice(-4000); }); p.on('error', e => { clearTimeout(to); no(e); });
      p.on('close', c => { clearTimeout(to); c === 0 ? ok() : no(new Error('ffmpeg ' + c + ': ' + (err.split('\n').filter(l => /error|invalid|no such|unable|not found|failed|unrecogni/i.test(l)).slice(0, 6).join(' | ') || err.slice(-600)))); }); });
  }
  const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac' };
  async function dump(dir, id, name) { const m = await store.getMedia(id); if (!m) throw new Error('missing media'); const f = path.join(dir, name + '.' + (EXT[m.type] || 'bin')); fs.writeFileSync(f, Buffer.from(m.data)); return f; }
  // Low-memory render: each scene is encoded on its own (fade in/out), then the parts are joined
  // without re-encoding and the audio is added. Peak memory stays small on a 512 MB server.
  const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2', '-x264-params', 'rc-lookahead=10:threads=2'];
  async function render(job) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gih-')); const [W, H] = FORMATS[job.format]; const FPS = 30, FADE = 0.5;
    try {
      const sc = job.scenes; const parts = [];
      for (let k = 0; k < sc.length; k++) {
        const s = sc[k]; const D = Math.max(1, s.dur - (k < sc.length - 1 ? FADE : 0));
        const args = ['-y', '-hide_banner', '-loglevel', 'error', '-filter_threads', '1']; const fl = []; let n = 0;
        if (s.clip) { args.push('-i', await dump(dir, s.clip, 'c' + k));
          fl.push(`[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},fps=${FPS},setsar=1,tpad=stop_mode=clone:stop_duration=${D},trim=0:${D},setpts=PTS-STARTPTS[b]`); }
        else { args.push('-i', await dump(dir, s.bg, 'b' + k)); const fr = Math.round(D * FPS); const zin = k % 2 === 0;
          fl.push(`[0:v]scale=${Math.round(W * 1.5 / 2) * 2}:${Math.round(H * 1.5 / 2) * 2}:force_original_aspect_ratio=increase,crop=${Math.round(W * 1.5 / 2) * 2}:${Math.round(H * 1.5 / 2) * 2},zoompan=z='${zin ? `min(1+0.10*on/${fr},1.10)` : `max(1.10-0.10*on/${fr},1.0)`}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${fr}:s=${W}x${H}:fps=${FPS},setsar=1,trim=0:${D},setpts=PTS-STARTPTS[b]`); }
        n = 1; let v = '[b]';
        if (s.ov) { args.push('-loop', '1', '-t', String(D), '-i', await dump(dir, s.ov, 'o' + k));
          fl.push(`[1:v]scale=${W}:${H},format=rgba,fade=in:st=0.15:d=0.45:alpha=1[o]`, `[b][o]overlay=0:0:shortest=1[v]`); v = '[v]'; n = 2; }
        const fades = [k > 0 ? `fade=t=in:st=0:d=${FADE / 2}` : '', k < sc.length - 1 ? `fade=t=out:st=${(D - FADE / 2).toFixed(3)}:d=${FADE / 2}` : ''].filter(Boolean);
        fl.push(`${v}fps=${FPS},format=yuv420p${fades.length ? ',' + fades.join(',') : ''},settb=AVTB[vout]`);
        const part = path.join(dir, `p${k}.mp4`);
        args.push('-filter_complex', fl.join(';'), '-map', '[vout]', '-an', ...X264, '-r', String(FPS), '-t', D.toFixed(3), part);
        await run(args, 4 * 60e3); parts.push(part);
        try { for (const f of fs.readdirSync(dir)) if (/^[bco]\d+\./.test(f)) fs.rmSync(path.join(dir, f)); } catch (e) {}
      }
      const list = path.join(dir, 'list.txt'); fs.writeFileSync(list, parts.map(f => `file '${f}'`).join('\n'));
      const total = sc.reduce((a, s) => a + s.dur, 0) - FADE * (sc.length - 1);
      const args = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list]; const fl = []; const aud = []; let n = 1;
      if (job.music.style !== 'none') { args.push('-f', 'lavfi', '-t', total.toFixed(2), '-i', `aevalsrc='${musicExpr(job.music.style)}':s=44100:c=stereo`);
        fl.push(`[${n}:a]aecho=0.8:0.6:70|140:0.25|0.15,lowpass=f=5000,volume=${(job.music.vol * 2).toFixed(2)},afade=t=in:d=0.8,afade=t=out:st=${Math.max(0, total - 1.6).toFixed(2)}:d=1.5[am]`); aud.push('[am]'); n++; }
      if (job.voiceFile) { args.push('-i', job.voiceFile); fl.push(`[${n}:a]aresample=44100,adelay=350|350,volume=${(job.voiceVol * 1.6).toFixed(2)},apad,atrim=0:${total.toFixed(2)}[av]`); aud.push('[av]'); n++; }
      if (aud.length === 2) fl.push(`[am][av]amix=inputs=2:duration=first:normalize=0[aout]`);
      else if (aud.length === 1) fl.push(`${aud[0]}anull[aout]`);
      const out = path.join(dir, 'out.mp4');
      if (fl.length) args.push('-filter_complex', fl.join(';'), '-map', '0:v', '-map', '[aout]', '-c:a', 'aac', '-b:a', '128k'); else args.push('-map', '0:v');
      args.push('-c:v', 'copy', '-t', total.toFixed(2), '-movflags', '+faststart', out);
      await run(args, 4 * 60e3);
      return fs.readFileSync(out);
    } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
  }

  /* ---------- job queue (one at a time; small server) ---------- */
  const queue = []; let busy = false;
  async function pump() {
    if (busy) return; const id = queue.shift(); if (!id) return; busy = true;
    const k = 'gih:job:' + id; const job = await store.get(k, null);
    try {
      if (!job) throw new Error('gone');
      if ((job.tries || 0) >= 2) throw new Error('too_many_tries'); job.tries = (job.tries || 0) + 1; job.status = 'rendering'; job.started = Date.now(); await store.set(k, job);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gihv-'));
      try {
        if (job.voice && job.voice.media) job.voiceFile = await dump(dir, job.voice.media, 'voice');
        else if (job.voice && job.voice.tts) { const b = await tts(job.voice.tts.text, job.voice.tts.gender, job.voice.tts.tone, job.lang); job.voiceFile = path.join(dir, 'voice.mp3'); fs.writeFileSync(job.voiceFile, b); }
        job.voiceVol = job.voice ? job.voice.vol : 1;
        const buf = await render(job); const mid = crypto.randomUUID(); await store.putMedia(mid, 'video/mp4', buf);
        delete job.voiceFile; job.status = 'done'; job.video = mid; job.size = buf.length; job.done = Date.now(); await stat('videos'); await stat('seconds', Math.round(job.total));
      } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} }
    } catch (e) {
      console.error('gih render', id, e.message);
      if (job) { delete job.voiceFile; job.status = 'failed'; job.error = /tts/.test(e.message) ? e.message : 'render_failed'; job.done = Date.now(); if (job.charged) { await addUse(job.owner, 'videos', -1); job.charged = false; } await stat('failed'); }
    }
    if (job) await store.set(k, job);
    busy = false; setImmediate(pump);
  }
  // jobs interrupted by a restart are retried
  setTimeout(async () => { try { for (const j of await store.list('gih:job:')) if (j.status === 'queued' || j.status === 'rendering') { j.status = 'queued'; await store.set('gih:job:' + j.id, j); queue.push(j.id); } pump(); } catch (e) {} }, 3000);

  /* ---------- routes ---------- */
  function cleanPlan(p) { try { const s = JSON.stringify(p || {}); return s.length < 30000 ? JSON.parse(s) : {}; } catch (e) { return {}; } }
  const isId = v => /^[a-f0-9-]{36}$/.test(v || '');
  async function userRoutes(req, res, p, me) {
    if (p === '/api/gih/me' && req.method === 'GET') return send(res, 200, { limits: await limitsFor(me), usage: await usage(me), ai: !!process.env.ANTHROPIC_API_KEY, tts: !!process.env.OPENAI_API_KEY });
    if (p === '/api/gih/upload' && req.method === 'POST') { // scenes drawn by the app, phone clips and recorded voice
      const type = String(req.headers['content-type'] || '').split(';')[0];
      if (!/^(image\/(jpeg|png|webp)|video\/(mp4|quicktime|webm)|audio\/(mpeg|mp4|webm|ogg|wav|x-m4a|aac))$/.test(type)) return send(res, 415, { error: 'use an image, MP4/MOV video or an audio file' });
      const hk = 'gu:' + me + ':' + Math.floor(Date.now() / 3600e3); const c = (upCount.get(hk) || 0) + 1; upCount.set(hk, c); if (c > 300) return send(res, 429, { error: 'too_many' });
      if (upCount.size > 5000) upCount.clear();
      const buf = await readBody(req, 60 * 1024 * 1024); const id = crypto.randomUUID(); await store.putMedia(id, type, buf); return send(res, 200, { id });
    }
    if (p === '/api/gih/text' && req.method === 'POST') { // counts one ad text against the plan
      const L = await limitsFor(me); const u = await usage(me); if (u.texts >= L.texts) return send(res, 402, { error: 'text_limit', limits: L, usage: u });
      const b = await json(req); let text = null;
      if (b.prompt && process.env.ANTHROPIC_API_KEY) text = await claude('You are GIH (GIH AI), the creative marketing assistant of CleanConnect USA for US cleaning businesses. Creative, warm, persuasive, honest: never invent reviews, awards, prices, discounts or claims the owner did not give.', str(b.prompt, 4000), 900);
      return send(res, 200, { text, usage: await addUse(me, 'texts', 1), limits: L });
    }
    if (p === '/api/gih/plan' && req.method === 'POST') { // GIH turns a request (or an edit) into a video plan
      if (!process.env.ANTHROPIC_API_KEY) return send(res, 200, { off: true });
      if (tooMany('gp' + me)) return send(res, 429, { error: 'too_many' }); bump('gp' + me);
      const b = await json(req); const L = await limitsFor(me);
      const sys = `You are GIH (GIH AI), the creative video director of CleanConnect USA. You turn a cleaning-business owner's request into a short ad video plan.
Return ONLY JSON: {"title":string,"format":"9:16"|"1:1"|"16:9"|"4:5","duration":number,"lang":"en"|"pt"|"es","style":"elegant"|"professional"|"cinematic"|"minimal"|"emotional"|"modern"|"luxury"|"fun"|"promo"|"beforeafter","music":"elegant"|"upbeat"|"calm"|"promo"|"none",
"scenes":[{"title":string,"sub":string,"visual":"logo"|"photo"|"kitchen"|"bathroom"|"living"|"bedroom"|"sparkle"|"team"|"clip","photo":number|null}],
"narration":string,"voice":{"gender":"female"|"male","tone":"professional"|"friendly"|"commercial"|"animated"|"elegant"},"showPhone":bool,"showInstagram":bool,"showWebsite":bool,"cta":string,"caption":string,"hashtags":[string]}
Rules: duration is at most ${L.maxSec} seconds (the owner's plan limit) and one of 5,10,15,20,30,60; 1 scene per ~3-5 seconds; short on-screen text (max 6 words title, 10 words sub);
narration must fit the duration (about 2.3 words per second) in the chosen language; use ONLY facts, offers and discounts the owner gave — never invent prices, discounts, reviews or awards;
"photo" is the index of one of the owner's photos (0-based) when a real photo fits, else null; when editing, keep everything the owner did not ask to change.
BRAND (authorized): ${str(JSON.stringify(b.brand || {}), 3000)}`;
      const user = b.current ? `CURRENT PLAN:\n${str(JSON.stringify(b.current), 12000)}\n\nCHANGE REQUESTED: ${str(b.prompt, 1500)}` : `REQUEST: ${str(b.prompt, 1500)}`;
      const out = await claude(sys, user, 2000); if (out === null) return send(res, 200, { off: true }); const m = (out || '').match(/\{[\s\S]*\}/); let plan; try { plan = JSON.parse(m ? m[0] : out); } catch (e) { return send(res, 502, { error: 'ai_error' }); }
      await stat('plans'); return send(res, 200, { plan });
    }
    if (p === '/api/gih/videos' && req.method === 'GET') {
      const all = (await store.list('gih:job:')).filter(j => j.owner === me).sort((a, b) => b.ts - a.ts).map(j => ({ id: j.id, project: j.project, version: j.version, title: j.title, caption: j.caption, format: j.format, total: j.total, status: j.status, error: j.error || '', video: j.video ? '/media/' + j.video : '', ts: j.ts, plan: j.plan }));
      return send(res, 200, { videos: all, usage: await usage(me), limits: await limitsFor(me) });
    }
    if (p === '/api/gih/videos' && req.method === 'POST') {
      const b = await json(req); const L = await limitsFor(me);
      if (!FORMATS[b.format]) return send(res, 400, { error: 'format' });
      const scenes = (Array.isArray(b.scenes) ? b.scenes : []).slice(0, 15).map(s => ({ bg: isId(s.bg) ? s.bg : '', clip: isId(s.clip) ? s.clip : '', ov: isId(s.ov) ? s.ov : '', dur: Math.max(1.5, Math.min(20, +s.dur || 3)) }));
      if (!scenes.length || scenes.some(s => !s.bg && !s.clip)) return send(res, 400, { error: 'scenes' });
      const total = scenes.reduce((a, s) => a + s.dur, 0) - 0.5 * (scenes.length - 1);
      if (total > L.maxSec + 0.6) return send(res, 400, { error: 'too_long', maxSec: L.maxSec });
      let voice = null;
      if (b.voice && isId(b.voice.media)) voice = { media: b.voice.media, vol: Math.max(0, Math.min(1.5, +b.voice.vol || 1)) };
      else if (b.voice && b.voice.tts && str(b.voice.tts.text, 1200).trim()) {
        if (!L.narration) return send(res, 402, { error: 'narration_plan' }); if (!process.env.OPENAI_API_KEY) return send(res, 400, { error: 'tts_off' });
        voice = { tts: { text: str(b.voice.tts.text, 1200), gender: b.voice.tts.gender === 'male' ? 'male' : 'female', tone: str(b.voice.tts.tone, 20) }, vol: Math.max(0, Math.min(1.5, +b.voice.vol || 1)) };
      }
      return lock('gihv:' + me, async () => {
        // a new version of an existing video is free up to FREE_REDOS times
        let project = str(b.project, 40), version = 1, charge = true;
        if (project) { const prev = (await store.list('gih:job:')).filter(j => j.owner === me && j.project === project); if (!prev.length) project = ''; else { version = Math.max(...prev.map(j => j.version)) + 1; charge = version > FREE_REDOS + 1; } }
        if (!project) project = crypto.randomUUID();
        const u = await usage(me); if (charge && u.videos >= L.videos) return send(res, 402, { error: 'video_limit', limits: L, usage: u });
        const id = crypto.randomUUID();
        const job = { id, owner: me, project, version, title: str(b.title, 120), caption: str(b.caption, 2200), format: b.format, scenes, total, lang: ['en', 'pt', 'es'].includes(b.lang) ? b.lang : 'en',
          music: { style: MUSIC.includes((b.music || {}).style) ? b.music.style : 'elegant', vol: Math.max(0, Math.min(1.5, +((b.music || {}).vol) || 0.6)) }, voice, plan: cleanPlan(b.plan), status: 'queued', charged: charge, ts: Date.now() };
        if (charge) await addUse(me, 'videos', 1);
        await store.set('gih:job:' + id, job); queue.push(id); pump();
        return send(res, 200, { video: { id, project, version, status: 'queued', charged: charge }, usage: await usage(me), limits: L });
      });
    }
    const m = p.match(/^\/api\/gih\/videos\/([a-f0-9-]{36})$/);
    if (m && req.method === 'DELETE') { const j = await store.get('gih:job:' + m[1], null); if (!j || j.owner !== me) return send(res, 404, { error: 'not found' }); if (j.video) await store.delMedia(j.video); await store.del('gih:job:' + m[1]); return send(res, 200, { ok: true }); }
    if (p === '/api/gih/calendar') {
      if (req.method === 'GET') return send(res, 200, { cal: await store.get('gih:cal:' + me, { mode: 'manual', paused: false, items: [] }) });
      if (req.method === 'PUT') { const L = await limitsFor(me); const b = await json(req);
        const items = (Array.isArray(b.items) ? b.items : []).slice(0, 200).map(x => ({ id: str(x.id || crypto.randomUUID(), 40), when: str(x.when, 20), kind: ['post', 'video', 'story', 'reel'].includes(x.kind) ? x.kind : 'post', platform: str(x.platform, 20), lang: str(x.lang, 2), topic: str(x.topic, 200), caption: str(x.caption, 2200), video: str(x.video, 40), status: ['draft', 'approved', 'published', 'skipped'].includes(x.status) ? x.status : 'draft' }));
        if (items.some(x => x.when) && !L.scheduled) return send(res, 402, { error: 'schedule_plan' });
        const cal = { mode: ['manual', 'semi'].includes(b.mode) ? b.mode : 'manual', paused: !!b.paused, items, rules: str(JSON.stringify(b.rules || {}), 2000) };
        await store.set('gih:cal:' + me, cal); return send(res, 200, { cal });
      }
    }
    if (p === '/api/gih/autopilot' && req.method === 'POST') { // GIH writes a content calendar; nothing is published by itself
      const L = await limitsFor(me); if (!L.autopilot) return send(res, 402, { error: 'autopilot_plan' }); if (!process.env.ANTHROPIC_API_KEY) return send(res, 200, { off: true });
      const b = await json(req);
      const out = await claude('You are GIH, the marketing planner of CleanConnect USA. Plan honest social content for a cleaning business. Never invent discounts, prices or reviews. Return ONLY JSON {"items":[{"when":"YYYY-MM-DDTHH:MM","kind":"post"|"video"|"story"|"reel","platform":"instagram"|"facebook"|"whatsapp","lang":"en"|"pt"|"es","topic":string,"caption":string}]}',
        `Today is ${new Date().toISOString().slice(0, 10)}. Rules from the owner: ${str(JSON.stringify(b.rules || {}), 2000)}. Brand: ${str(JSON.stringify(b.brand || {}), 2000)}. Max 60 items.`, 6000);
      if (out === null) return send(res, 200, { off: true });
      const mm = (out || '').match(/\{[\s\S]*\}/); try { return send(res, 200, JSON.parse(mm ? mm[0] : out)); } catch (e) { return send(res, 502, { error: 'ai_error' }); }
    }
    return false;
  }
  async function adminRoutes(req, res, p) {
    if (p === '/api/admin/gih/stats' && req.method === 'GET') {
      const jobs = await store.list('gih:job:'); const mo = month();
      return send(res, 200, { stats: await store.get('gih:stats:' + mo, {}), month: mo, ai: !!process.env.ANTHROPIC_API_KEY, tts: !!process.env.OPENAI_API_KEY,
        recent: jobs.sort((a, b) => b.ts - a.ts).slice(0, 60).map(j => ({ id: j.id, owner: j.owner, title: j.title, status: j.status, total: j.total, format: j.format, ts: j.ts, error: j.error || '', video: j.video ? '/media/' + j.video : '', size: j.size || 0 })) });
    }
    return false;
  }
  return async function route(req, res, p) {
    if (p.startsWith('/api/admin/gih/')) { if (!authed(req)) return false; return adminRoutes(req, res, p); }
    if (!p.startsWith('/api/gih/') || p === '/api/gih/limits') return false;
    const me = userFrom(req); if (!me) return send(res, 401, { error: 'login_required' });
    return userRoutes(req, res, p, me);
  };
};
