import 'dotenv/config';
import express from 'express';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', 1); // Render/Railway gibi servislerin arkasında gerçek kullanıcı IP'sini görmek için
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/ads', express.static(path.join(__dirname, 'data', 'ads')));

const GEMINI_KEY = (process.env.GEMINI_API_KEY || '').trim();
const ANTHROPIC_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();
const OPENAI_KEY = (process.env.OPENAI_API_KEY || '').trim();
const GBASE = 'https://generativelanguage.googleapis.com/v1beta';
const TOKENS = { 'Düşük': 1024, 'Orta': 3072, 'Yüksek': 8192 };
const STYLE = {
  'Düşük': 'Çok kısa ve öz yanıt ver.',
  'Orta': 'Dengeli uzunlukta yanıt ver.',
  'Yüksek': 'Konuyu adım adım düşün ve ayrıntılı, kapsamlı yanıt ver.'
};

/* --- basit istek sınırı: IP başına dakikada 20 istek (anahtarını korur) --- */
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter(t => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > (db.settings.ratePerMin || 20);
}

/* --- görsel/dosya ekleri: her sağlayıcının biçimine çevirir --- */
const hasImg = ms => ms.some(m => m.images?.length);
const oai = ms => ms.map(m => m.images?.length
  ? { role: m.role, content: [{ type: 'text', text: m.content || 'Bu görseli incele.' }, ...m.images.map(u => ({ type: 'image_url', image_url: { url: u } }))] }
  : { role: m.role, content: m.content || ' ' });
const dataParts = u => { const x = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(u); return x ? { mime: x[1], data: x[2] } : null; };
const gparts = m => [{ text: m.content || (m.images?.length ? 'Bu görseli incele.' : ' ') }, ...(m.images || []).map(dataParts).filter(Boolean).map(d => ({ inline_data: { mime_type: d.mime, data: d.data } }))];
const claudeMsgs = ms => ms.map(m => m.images?.length
  ? { role: m.role, content: [...m.images.map(dataParts).filter(Boolean).map(d => ({ type: 'image', source: { type: 'base64', media_type: d.mime, data: d.data } })), { type: 'text', text: m.content || 'Bu görseli incele.' }] }
  : { role: m.role, content: m.content || ' ' });

/* --- Gemini: kullanılabilir modelleri bulur, kotası dolu/kapalı olanı atlayıp sıradakini dener --- */
let modelCache = null;
const good = {};
async function geminiModels() {
  if (modelCache) return modelCache;
  const r = await fetch(`${GBASE}/models?pageSize=200`, { headers: { 'x-goog-api-key': GEMINI_KEY } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error?.message || `Gemini model listesi alınamadı (${r.status})`).split('\n')[0]);
  modelCache = (j.models || [])
    .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
    .map(m => m.name.replace('models/', ''))
    .filter(n => n.startsWith('gemini') && !/(omni|tts|image|live|embedding|audio|robotics|computer|exp)/.test(n))
    .sort().reverse();
  if (!modelCache.length) throw new Error('Bu anahtarla kullanılabilir Gemini modeli bulunamadı');
  return modelCache;
}
function candidates(model, all) {
  const t = n => all.filter(x => x.includes(n) && !/lite/.test(x));
  const lite = all.filter(x => /lite/.test(x));
  const order = model === '1.2 Beta' ? [...t('pro'), ...t('flash'), ...lite] : [...t('flash'), ...lite, ...t('pro')];
  const first = [process.env.GEMINI_MODEL, good[model]].filter(Boolean);
  return [...new Set([...first, ...order])].slice(0, 8);
}
async function callGemini({ messages, model, effort, system }) {
  const all = await geminiModels();
  const contents = messages.map(x => ({
    role: x.role === 'assistant' ? 'model' : 'user',
    parts: gparts(x)
  }));
  let lastErr;
  for (const name of candidates(model, all)) {
    const r = await fetch(`${GBASE}/models/${name}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents,
        generationConfig: { maxOutputTokens: TOKENS[effort] || 2048 }
      })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
      if (text) { good[model] = name; console.log(`[${model}] -> ${name}`); return text; }
      lastErr = new Error('Model boş yanıt döndürdü');
      continue;
    }
    console.log(`${name} çalışmadı (${r.status}), sıradaki deneniyor`);
    lastErr = new Error((j.error?.message || `Gemini hatası (${r.status})`).split('\n')[0]);
    if (![400, 403, 404, 429, 500, 503].includes(r.status)) break;
  }
  throw lastErr || new Error('Gemini yanıt vermedi');
}

/* --- OpenAI: kullanılabilir modeli bulur, çalışmayanı atlayıp sıradakini dener --- */
let oaiCache = null;
const oaiGood = {};
async function openaiModels() {
  if (oaiCache) return oaiCache;
  const r = await fetch('https://api.openai.com/v1/models', { headers: { Authorization: `Bearer ${OPENAI_KEY}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error?.message || `OpenAI model listesi alınamadı (${r.status})`).split('\n')[0]);
  oaiCache = (j.data || []).map(m => m.id)
    .filter(n => /^gpt-/.test(n) && !/(audio|realtime|image|transcribe|tts|search|instruct|codex|embedding|moderation|diarize|chat-latest|\d{4}-\d{2}-\d{2})/.test(n))
    .sort().reverse();
  if (!oaiCache.length) throw new Error('Bu anahtarla kullanılabilir OpenAI modeli bulunamadı');
  return oaiCache;
}
function oaiCandidates(model, all) {
  const mini = all.filter(x => /mini|nano/.test(x)), big = all.filter(x => !/mini|nano/.test(x));
  const order = model === '1.2 Beta' ? [...big, ...mini] : [...mini, ...big];
  return [...new Set([process.env.OPENAI_MODEL, oaiGood[model], ...order].filter(Boolean))].slice(0, 8);
}
async function callOpenAI({ messages, model, effort, system }) {
  const all = await openaiModels();
  const msgs = [{ role: 'system', content: system }, ...oai(messages)];
  let lastErr;
  for (const name of oaiCandidates(model, all)) {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_KEY}` },
      body: JSON.stringify({ model: name, messages: msgs, max_completion_tokens: TOKENS[effort] || 2048 })
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = j.choices?.[0]?.message?.content || '';
      if (text) { oaiGood[model] = name; console.log(`[${model}] -> OpenAI ${name}`); return text; }
      lastErr = new Error('Model boş yanıt döndürdü');
      continue;
    }
    console.log(`OpenAI ${name} çalışmadı (${r.status}), sıradaki deneniyor`);
    lastErr = new Error((j.error?.message || `OpenAI hatası (${r.status})`).split('\n')[0]);
    if (j.error?.code === 'insufficient_quota') break;
    if (![400, 403, 404, 429, 500, 503].includes(r.status)) break;
  }
  throw lastErr || new Error('OpenAI yanıt vermedi');
}

/* --- OpenAI uyumlu ÜCRETSİZ sağlayıcılar: Groq, Cerebras --- */
const GROQ_KEYS = (process.env.GROQ_API_KEY || '').split(/[,\s]+/).filter(Boolean); // birden fazla anahtar: virgülle ayır
const ORCA_KEYS = (process.env.ORCA_API_KEY || '').split(/[,\s]+/).filter(Boolean); // birden fazla anahtar: virgülle ayır
const ORCA_BASE = (process.env.ORCA_BASE_URL || '').trim().replace(/\/+$/, '');
const COMPAT = [
  ...(GROQ_KEYS.length ? GROQ_KEYS : ['']).map((k, i) => ({ ad: i ? 'Groq ' + (i + 1) : 'Groq', key: k, base: 'https://api.groq.com/openai/v1', env: 'GROQ_MODEL', defaults: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'], vision: ['meta-llama/llama-4-scout-17b-16e-instruct', 'meta-llama/llama-4-maverick-17b-128e-instruct'], skip: /(whisper|guard|tts|playai|orpheus|prompt|safeguard)/ })),
  ...ORCA_KEYS.map((k, i) => ({ ad: i ? 'Orca ' + (i + 1) : 'Orca', key: k, base: ORCA_BASE, env: 'ORCA_MODEL', defaults: [], skip: /(whisper|guard|embed|tts)/ })),
  { ad: 'Cerebras', key: (process.env.CEREBRAS_API_KEY || '').trim(), base: 'https://api.cerebras.ai/v1', env: 'CEREBRAS_MODEL', defaults: [], skip: /(whisper|guard|embed)/ },
  { ad: 'OpenRouter', key: (process.env.OPENROUTER_API_KEY || '').trim(), base: 'https://openrouter.ai/api/v1', env: 'OPENROUTER_MODEL', defaults: [], skip: /(embed|whisper)/, only: /:free$/ }
];
const compatCache = {};
async function compatModels(p) {
  if (compatCache[p.ad]) return compatCache[p.ad];
  try {
    const r = await fetch(`${p.base}/models`, { headers: { Authorization: `Bearer ${p.key}` } });
    const j = await r.json();
    compatCache[p.ad] = (j.data || []).map(m => m.id).filter(n => !p.skip.test(n) && (!p.only || p.only.test(n)));
  } catch { compatCache[p.ad] = []; }
  return compatCache[p.ad];
}
function makeCompat(p) {
  return async ({ messages, effort, system }) => {
    const found = await compatModels(p);
    const img = hasImg(messages);
    if (img && !p.vision) throw new Error(p.ad + ' görsel desteklemiyor');
    const list = img ? [...new Set([process.env.GROQ_VISION_MODEL, ...p.vision].filter(Boolean))] : [...new Set([process.env[p.env], ...p.defaults, ...found].filter(Boolean))].slice(0, 8);
    let lastErr;
    for (const name of list) {
      const r = await fetch(`${p.base}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${p.key}` },
        body: JSON.stringify({ model: name, messages: [{ role: 'system', content: system }, ...oai(messages)], max_tokens: TOKENS[effort] || 2048 })
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok) {
        const text = j.choices?.[0]?.message?.content || '';
        if (text) { console.log(`${p.ad} -> ${name}`); return text; }
        lastErr = new Error('Model boş yanıt döndürdü');
        continue;
      }
      console.log(`${p.ad} ${name} çalışmadı (${r.status}), sıradaki deneniyor`);
      lastErr = new Error((j.error?.message || `${p.ad} hatası (${r.status})`).split('\n')[0]);
      if (![400, 403, 404, 429, 500, 503].includes(r.status)) break;
    }
    throw lastErr || new Error(p.ad + ' yanıt vermedi');
  };
}

/* --- Anthropic (Claude): ANTHROPIC_API_KEY eklersen çalışır --- */
async function callClaude({ messages, model, effort, system }) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: /^claude-/.test(model) ? model : 'claude-sonnet-5-5', max_tokens: TOKENS[effort] || 2048, system, messages: claudeMsgs(messages) })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error?.message || `Claude hatası (${r.status})`);
  return (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
}

/* ---------- üyelik, istatistik, yönetici paneli ---------- */
const DB_FILE = path.join(__dirname, 'data', 'db.json');
let db = { secret: '', ads: [], users: [], views: 0, msgs: 0, days: {}, models: {}, provs: {}, logs: [], settings: { announce: '', maintenance: false, dailyLimit: 30, persona: '', registration: true, ratePerMin: 20, maxChars: 8000, announceLevel: 'info', grantHours: 24 } };
try { const o = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); db = { ...db, ...o, settings: { ...db.settings, ...(o.settings || {}) } }; } catch {}
if (!db.secret) db.secret = crypto.randomBytes(32).toString('hex');
let st;
const saveDb = () => { clearTimeout(st); st = setTimeout(() => { try { fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }); fs.writeFileSync(DB_FILE, JSON.stringify(db)); } catch (e) { console.log('Kayıt hatası:', e.message); } }, 1500); };
saveDb();
const today = () => new Date().toISOString().slice(0, 10);
const D = () => db.days[today()] || (db.days[today()] = { v: 0, m: 0, u: 0 });
const mac = s => crypto.createHmac('sha256', db.secret).update(s).digest('base64url');
const sign = (o, ttl) => { const p = Buffer.from(JSON.stringify({ ...o, exp: Date.now() + ttl })).toString('base64url'); return p + '.' + mac(p); };
function auth(req) {
  const [p, m] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!p || !m) return null;
  const a = Buffer.from(mac(p)), b = Buffer.from(m);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { const o = JSON.parse(Buffer.from(p, 'base64url').toString()); return o.exp > Date.now() ? o : null; } catch { return null; }
}
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
const pub = u => ({ id: u.id, first: u.first, last: u.last, name: u.name, email: u.email });
const tries = new Map();
const tooMany = (k, max) => { const n = Date.now(), a = (tries.get(k) || []).filter(t => n - t < 60000); a.push(n); tries.set(k, a); return a.length > max; };
const ADMIN_USER = process.env.ADMIN_USER || 'admin_76', ADMIN_PASS = process.env.ADMIN_PASS || 'admin_76';
const active = new Map();
const GOOGLE_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const cfg = () => ({ announceLevel: db.settings.announceLevel, announce: db.settings.announce, maintenance: db.settings.maintenance, googleClientId: GOOGLE_ID });
const log = e => { db.logs.unshift({ t: Date.now(), ...e }); db.logs.length = Math.min(db.logs.length, 200); };
const me = req => { const x = auth(req); return x?.role === 'user' ? db.users.find(u => u.id === x.u) : null; };
function touch(req) {
  const s = auth(req), vid = String(req.body?.vid || req.ip).slice(0, 40);
  active.set(vid, { t: Date.now(), u: s?.role === 'user' ? s.u : null });
  const u = s && db.users.find(x => x.id === s.u);
  if (u) u.seen = Date.now();
}
app.post('/api/register', (req, res) => {
  if (tooMany('r' + req.ip, 10)) return res.status(429).json({ error: 'Çok fazla deneme, biraz bekle.' });
  if (!db.settings.registration) return res.status(403).json({ error: 'Yeni üye kaydı şu an kapalı.' });
  const { first = '', last = '', email = '', password = '' } = req.body || {};
  const e = String(email).trim().toLowerCase();
  if (String(first).trim().length < 2 || String(last).trim().length < 2) return res.status(400).json({ error: 'Ad ve soyadını yaz.' });
  if (!/^\S+@\S+\.\S+$/.test(e)) return res.status(400).json({ error: 'Geçerli bir e-posta gir.' });
  if (String(password).length < 6) return res.status(400).json({ error: 'Şifre en az 6 karakter olmalı.' });
  if (db.users.some(u => u.email === e)) return res.status(409).json({ error: 'Bu e-posta zaten kayıtlı. Giriş yap.' });
  const salt = crypto.randomBytes(16).toString('hex'), f = String(first).trim().slice(0, 40), l = String(last).trim().slice(0, 40);
  const u = { id: crypto.randomUUID(), first: f, last: l, name: f + ' ' + l, email: e, salt, hash: hashPw(String(password), salt), created: Date.now(), seen: Date.now(), msgs: 0, banned: false };
  db.users.push(u); D().u++; saveDb();
  res.json({ token: sign({ u: u.id, role: 'user' }, 30 * 864e5), user: pub(u) });
});
app.post('/api/login', (req, res) => {
  if (tooMany('l' + req.ip, 10)) return res.status(429).json({ error: 'Çok fazla deneme, biraz bekle.' });
  const e = String(req.body?.email || '').trim().toLowerCase(), u = db.users.find(x => x.email === e);
  if (u && u.google && !u.hash) return res.status(400).json({ error: 'Bu hesap Google ile açılmış. Google ile devam et düğmesini kullan.' });
  if (!u || !safeEq(u.hash, hashPw(String(req.body?.password || ''), u.salt))) return res.status(401).json({ error: 'E-posta veya şifre yanlış.' });
  if (u.banned) return res.status(403).json({ error: 'Hesabın askıya alındı.' });
  u.seen = Date.now(); saveDb();
  res.json({ token: sign({ u: u.id, role: 'user' }, 30 * 864e5), user: pub(u) });
});
app.post('/api/hit', (req, res) => { db.views++; D().v++; touch(req); saveDb(); res.json(cfg()); });
app.post('/api/ping', (req, res) => { touch(req); res.json(cfg()); });
app.get('/admin', (_, r) => r.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.post('/api/admin/login', (req, res) => {
  if (tooMany('a' + req.ip, 5)) return res.status(429).json({ error: 'Çok fazla deneme. 1 dakika bekle.' });
  const { user = '', pass = '' } = req.body || {};
  const okPass = db.admin ? safeEq(db.admin.hash, hashPw(String(pass), db.admin.salt)) : safeEq(pass, ADMIN_PASS);
  if (!(safeEq(user, ADMIN_USER) & okPass)) return res.status(401).json({ error: 'Kullanıcı adı veya şifre yanlış.' });
  res.json({ token: sign({ role: 'admin' }, 8 * 36e5) });
});
const admin = (req, res, next) => (auth(req)?.role === 'admin' ? next() : res.status(401).json({ error: 'Yetkisiz' }));
app.get('/api/admin/stats', admin, (req, res) => {
  const n = Date.now();
  for (const [k, v] of active) if (n - v.t > 90000) active.delete(k);
  const days = [];
  for (let i = 6; i >= 0; i--) { const d = new Date(n - i * 864e5).toISOString().slice(0, 10); days.push({ d, ...(db.days[d] || { v: 0, m: 0, u: 0 }) }); }
  res.json({
    users: db.users.length, active: active.size, activeUsers: new Set([...active.values()].map(a => a.u).filter(Boolean)).size,
    views: db.views, msgs: db.msgs, today: D(), provs: db.provs, logs: db.logs.slice(0, 40), errs: db.logs.filter(l => !l.ok).length,
    avgMs: Math.round(db.logs.filter(l => l.ok).reduce((a, l, _, r) => a + l.ms / r.length, 0)), adminDefault: !db.admin && ADMIN_PASS === 'admin_76', days, models: db.models, banned: db.users.filter(u => u.banned).length, settings: db.settings,
    providers: { OpenAI: !!OPENAI_KEY, ...Object.fromEntries(COMPAT.map(p => [p.ad, !!p.key])), Gemini: !!GEMINI_KEY, Claude: !!ANTHROPIC_KEY },
    list: db.users.slice().sort((a, b) => b.created - a.created).slice(0, 300).map(u => ({ id: u.id, name: u.name, email: u.email, created: u.created, seen: u.seen || 0, msgs: u.msgs || 0, banned: u.banned, plan: planOf(u), until: u.planUntil || 0 }))
  });
});
app.post('/api/admin/user/:id/ban', admin, (req, res) => { const u = db.users.find(x => x.id === req.params.id); if (u) { u.banned = !u.banned; saveDb(); } res.json({ ok: true }); });
app.delete('/api/admin/user/:id', admin, (req, res) => { db.users = db.users.filter(x => x.id !== req.params.id); saveDb(); res.json({ ok: true }); });
app.post('/api/admin/settings', admin, (req, res) => {
  const b = req.body || {};
  db.settings.announce = String(b.announce || '').slice(0, 200);
  db.settings.maintenance = !!b.maintenance;
  db.settings.registration = !!b.registration;
  db.settings.dailyLimit = Math.max(1, Math.min(1000, parseInt(b.dailyLimit) || 30));
  db.settings.persona = String(b.persona || '').slice(0, 1500);
  db.settings.ratePerMin = Math.max(1, Math.min(120, parseInt(b.ratePerMin) || 20));
  db.settings.maxChars = Math.max(200, Math.min(8000, parseInt(b.maxChars) || 8000));
  db.settings.announceLevel = b.announceLevel === 'warn' ? 'warn' : 'info';
  db.settings.grantHours = Math.max(1, Math.min(720, parseInt(b.grantHours) || 24));
  saveDb(); res.json({ ok: true });
});
app.post('/api/admin/password', admin, (req, res) => {
  const { old = '', new: nw = '' } = req.body || {};
  const ok = db.admin ? safeEq(db.admin.hash, hashPw(String(old), db.admin.salt)) : safeEq(old, ADMIN_PASS);
  if (!ok) return res.status(400).json({ error: 'Mevcut şifre yanlış.' });
  if (String(nw).length < 8 || nw === 'admin_76') return res.status(400).json({ error: 'Yeni şifre en az 8 karakter olmalı ve admin_76 olamaz.' });
  const salt = crypto.randomBytes(16).toString('hex');
  db.admin = { salt, hash: hashPw(String(nw), salt) }; saveDb(); res.json({ ok: true });
});
app.get('/api/admin/backup', admin, (req, res) => {
  res.setHeader('Content-Disposition', 'attachment; filename="yedek.json"');
  res.json({ ...db, secret: undefined, admin: undefined, users: db.users.map(({ salt, hash, ...u }) => u) });
});
app.post('/api/admin/logs/clear', admin, (req, res) => { db.logs = []; saveDb(); res.json({ ok: true }); });
app.post('/api/me', (req, res) => {
  const u = me(req); if (!u) return res.status(401).json({ error: 'Oturum yok' });
  const f = String(req.body?.first || '').trim().slice(0, 40), l = String(req.body?.last || '').trim().slice(0, 40);
  if (f.length < 2) return res.status(400).json({ error: 'Ad çok kısa' });
  u.first = f; u.last = l; u.name = (f + ' ' + l).trim(); saveDb(); res.json({ user: pub(u) });
});
app.delete('/api/me', (req, res) => {
  const u = me(req); if (!u) return res.status(401).json({ error: 'Oturum yok' });
  db.users = db.users.filter(x => x.id !== u.id); saveDb(); res.json({ ok: true });
});
app.post('/api/google', async (req, res) => {
  try {
    if (!GOOGLE_ID) return res.status(400).json({ error: 'Google girişi henüz ayarlanmamış.' });
    if (tooMany('g' + req.ip, 10)) return res.status(429).json({ error: 'Çok fazla deneme, biraz bekle.' });
    const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(req.body?.credential || '')));
    const g = await r.json();
    if (!r.ok || g.aud !== GOOGLE_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(g.iss) || String(g.email_verified) !== 'true')
      return res.status(401).json({ error: 'Google doğrulaması başarısız.' });
    const e = String(g.email).toLowerCase();
    let u = db.users.find(x => x.email === e);
    if (!u) {
      if (!db.settings.registration) return res.status(403).json({ error: 'Yeni üye kaydı şu an kapalı.' });
      const f = String(g.given_name || g.name || e.split('@')[0]).slice(0, 40), l = String(g.family_name || '').slice(0, 40);
      u = { id: crypto.randomUUID(), first: f, last: l, name: (f + ' ' + l).trim(), email: e, salt: '', hash: '', google: true, created: Date.now(), seen: Date.now(), msgs: 0, banned: false };
      db.users.push(u); D().u++;
    }
    if (u.banned) return res.status(403).json({ error: 'Hesabın askıya alındı.' });
    u.seen = Date.now(); saveDb();
    res.json({ token: sign({ u: u.id, role: 'user' }, 30 * 864e5), user: pub(u) });
  } catch { res.status(502).json({ error: 'Google doğrulaması yapılamadı.' }); }
});
app.post('/api/skill-import', async (req, res) => {
  if (!me(req)) return res.status(401).json({ error: 'Oturum yok' });
  const src = String(req.body?.repo || '').trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/+$/, '');
  if (src.includes('..') || !/^[\w.-]+\/[\w.-]+(\/[\w.\-\/]+)?$/.test(src)) return res.status(400).json({ error: 'Depo owner/repo biçiminde olmalı.' });
  const [o, r, ...rest] = src.split('/');
  const sub = rest.join('/').replace(/^(tree|blob)\/[^/]+\/?/, '').replace(/\/?(SKILL|README)\.md$/i, '');
  for (const f of ['SKILL.md', 'README.md']) {
    try {
      const x = await fetch(`https://raw.githubusercontent.com/${o}/${r}/HEAD/${sub ? sub + '/' : ''}${f}`, { signal: AbortSignal.timeout(10000) });
      if (!x.ok) continue;
      const t = (await x.text()).slice(0, 12000), h = t.match(/^#\s+(.+)$/m);
      return res.json({ name: (h ? h[1] : r).slice(0, 60), instr: t.slice(0, 3000), source: `github.com/${o}/${r}` });
    } catch {}
  }
  res.status(404).json({ error: 'Depoda SKILL.md ya da README.md bulunamadı (depo herkese açık olmalı).' });
});

/* ---------- model kataloğu, plan, reklam videoları ---------- */
let CATALOG = { groups: [] };
try { CATALOG = JSON.parse(fs.readFileSync(path.join(__dirname, 'models.json'), 'utf8')); } catch (e) { console.log('models.json okunamadı:', e.message); }
const TIER = {};
CATALOG.groups.forEach(g => g.items.forEach(i => { TIER[i.id] = i.tier || 'Free'; }));
const RANK = { Free: 0, Pro: 1, Ultra: 2 };
const planOf = u => (u && u.plan && u.planUntil > Date.now() ? u.plan : 'Free');
const LIM = { Pro: 3, Ultra: 8 };
const usedSes = new Set();
app.get('/api/models', (_, res) => res.json({ ...CATALOG, grantHours: db.settings.grantHours || 24 }));
app.get('/api/me', (req, res) => {
  const u = me(req); if (!u) return res.status(401).json({ error: 'Oturum yok' });
  res.json({ user: pub(u), plan: planOf(u), until: planOf(u) === 'Free' ? 0 : u.planUntil });
});
app.get('/api/ads/:plan', (req, res) => {
  const u = me(req); if (!u) return res.status(401).json({ error: 'Oturum süresi doldu, tekrar giriş yap.' });
  const plan = { pro: 'Pro', ultra: 'Ultra' }[req.params.plan];
  if (!plan) return res.status(400).json({ error: 'Geçersiz plan.' });
  if (RANK[planOf(u)] > RANK[plan]) return res.status(400).json({ error: 'Zaten daha yüksek bir planın aktif.' });
  const list = db.ads.filter(a => a.plan === plan).slice(0, LIM[plan]);
  if (!list.length) return res.status(404).json({ error: 'Şu an gösterilecek video yok. Biraz sonra tekrar dene.' });
  const session = sign({ u: u.id, plan, ids: list.map(a => a.id), t: Date.now() }, 30 * 60000);
  res.json({ plan, session, ads: list.map(a => ({ id: a.id, title: a.title, url: a.url })) });
});
app.post('/api/ads/complete', (req, res) => {
  const u = me(req); if (!u) return res.status(401).json({ error: 'Oturum süresi doldu, tekrar giriş yap.' });
  const ses = String(req.body?.session || '');
  const s = auth({ headers: { authorization: 'Bearer ' + ses } });
  if (!s || s.u !== u.id || !s.plan) return res.status(400).json({ error: 'Oturum geçersiz, videoları baştan başlat.' });
  if (usedSes.has(ses)) return res.status(400).json({ error: 'Bu oturum zaten kullanıldı.' });
  const watched = Array.isArray(req.body?.watched) ? req.body.watched : [];
  if (!s.ids.every(i => watched.includes(i)) || Date.now() - s.t < s.ids.length * 4000) return res.status(400).json({ error: 'Videoların hepsini sonuna kadar izlemelisin.' });
  usedSes.add(ses);
  const base = planOf(u) === s.plan ? u.planUntil : Date.now();
  u.plan = s.plan; u.planUntil = base + (db.settings.grantHours || 24) * 36e5; saveDb();
  res.json({ plan: u.plan, until: u.planUntil });
});
app.get('/api/admin/ads', admin, (req, res) => res.json({ ads: db.ads, limits: LIM }));
function addAd(res, title, url, plan) {
  if (!LIM[plan]) return res.status(400).json({ error: 'Plan Pro ya da Ultra olmalı.' });
  if (db.ads.filter(a => a.plan === plan).length >= LIM[plan]) return res.status(400).json({ error: `${plan} için en fazla ${LIM[plan]} video eklenebilir.` });
  const ad = { id: crypto.randomBytes(6).toString('hex'), title: String(title || 'Reklam').trim().slice(0, 80) || 'Reklam', url, plan, created: Date.now() };
  db.ads.push(ad); saveDb(); res.json({ ok: true, ad });
}
app.post('/api/admin/ads', admin, (req, res) => {
  const { title = '', url = '', plan = '' } = req.body || {};
  if (!/^https:\/\/\S+$/i.test(String(url).trim())) return res.status(400).json({ error: 'Bağlantı https:// ile başlayan bir video adresi olmalı.' });
  addAd(res, title, String(url).trim(), plan);
});
app.post('/api/admin/ads/upload', admin, express.raw({ type: () => true, limit: '100mb' }), (req, res) => {
  const plan = String(req.query.plan || ''), ext = { 'video/mp4': 'mp4', 'video/webm': 'webm' }[String(req.headers['content-type'] || '').split(';')[0]];
  if (!ext) return res.status(400).json({ error: 'Yalnızca MP4 ya da WebM yüklenebilir.' });
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Dosya boş.' });
  if (!LIM[plan] || db.ads.filter(a => a.plan === plan).length >= LIM[plan]) return res.status(400).json({ error: `${plan} için video sınırı doldu.` });
  const name = crypto.randomBytes(8).toString('hex') + '.' + ext;
  fs.mkdirSync(path.join(__dirname, 'data', 'ads'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'data', 'ads', name), req.body);
  addAd(res, req.query.title, '/ads/' + name, plan);
});
app.delete('/api/admin/ads/:id', admin, (req, res) => {
  const a = db.ads.find(x => x.id === req.params.id);
  if (a && a.url.startsWith('/ads/')) { try { fs.unlinkSync(path.join(__dirname, 'data', 'ads', path.basename(a.url))); } catch {} }
  db.ads = db.ads.filter(x => x.id !== req.params.id); saveDb(); res.json({ ok: true });
});

/* ---------- Hakkımızda, Gizlilik, Şartlar ---------- */
const CONTACT = process.env.CONTACT_EMAIL ? `<a href="mailto:${process.env.CONTACT_EMAIL.replace(/[<>"&]/g, '')}">${process.env.CONTACT_EMAIL.replace(/[<>"&]/g, '')}</a>` : 'site içindeki iletişim kanalları';
const pageHtml = (t, b) => `<!DOCTYPE html><html lang="tr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t} · MadeİnTurkey Ai</title><style>:root{color-scheme:dark light}body{font:16px/1.75 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:32px 20px 60px;background:#151515;color:#e8e8e8}@media(prefers-color-scheme:light){body{background:#fff;color:#161616}}a{color:#ff5a5a}h1{font-size:30px}h2{font-size:19px;margin-top:28px}nav{margin-bottom:24px;font-size:14px}small{opacity:.6}</style></head><body><nav><a href="/">← MadeİnTurkey Ai</a> · <a href="/p/hakkimizda">Hakkımızda</a> · <a href="/p/gizlilik">Gizlilik</a> · <a href="/p/sartlar">Şartlar</a></nav><h1>${t}</h1>${b}</body></html>`;
const PAGES = {
  hakkimizda: ['Hakkımızda', `<p>MadeİnTurkey Ai, Türkçe konuşan kullanıcılar için geliştirilmiş bir yapay zekâ sohbet sitesidir.</p><p>Amacımız, Türkçe konuşan kullanıcılara yapay zekâ asistanını sade ve hızlı bir arayüzle sunmaktır.</p><h2>Yanıtları kim üretiyor?</h2><p>Yanıtlar, sitenin yapılandırmasına göre üçüncü taraf yapay zekâ sağlayıcılarının (örneğin OpenAI, Groq, Cerebras, OpenRouter, Google Gemini ya da Anthropic) modelleri tarafından üretilir. Sitedeki “1.1”, “1.2” ve “1.2 Beta” adları site içi model adlarıdır, kendi eğittiğimiz modeller anlamına gelmez.</p><h2>Önemli</h2><p>Yapay zekâ hata yapabilir. Sağlık, hukuk ve finans gibi konularda önemli kararlardan önce bilgileri mutlaka doğrulayın.</p><p><small>İletişim: ${CONTACT}</small></p>`],
  gizlilik: ['Gizlilik Politikası', `<p><small>Son güncelleme: 25 Kasım 2026</small></p><p>Bu politika, MadeİnTurkey Ai’yi kullanırken kişisel verilerinizin nasıl işlendiğini açıklar.</p><h2>1. Veri sorumlusu</h2><p>MadeİnTurkey Ai işletmecisi. İletişim: ${CONTACT}</p><h2>2. Hangi verileri topluyoruz?</h2><ul><li>Hesap bilgileri: ad, soyad, e-posta. Google ile girişte Google’ın paylaştığı ad ve doğrulanmış e-posta adresi.</li><li>Şifreniz tek yönlü şifrelenmiş (hash) olarak saklanır, düz metin olarak tutulmaz.</li><li>Kullanım bilgileri: kayıt tarihi, son görülme zamanı, mesaj sayısı, sayfa görüntülenme ve aktiflik sayacı, istek kayıtları (zaman, model, sağlayıcı, süre, hata durumu). Mesaj içerikleri bu kayıtlara yazılmaz.</li></ul><h2>3. Sohbet içerikleri</h2><p>Yazdığınız mesajlar, yanıt üretilebilmesi için seçili yapay zekâ sağlayıcısına iletilir. Sunucumuz sohbet içeriklerini kalıcı olarak saklamaz; sohbet geçmişi tarayıcınızın oturumunda tutulur. Şifre, kimlik numarası, kart bilgisi gibi hassas bilgileri sohbete yazmayın.</p><h2>4. Üçüncü taraflar</h2><p>Yapay zekâ sağlayıcıları (OpenAI, Groq, Cerebras, OpenRouter, Google, Anthropic) mesajlarınızı kendi gizlilik politikalarına göre işleyebilir. Google ile giriş kullanırsanız Google’ın hizmet şartları ve gizlilik politikası da geçerlidir.</p><h2>5. Yerel depolama</h2><p>Oturum anahtarınız, tema ve ayarlarınız, eklediğiniz skill’ler ve rastgele bir ziyaretçi kimliği tarayıcınızın yerel depolamasında tutulur. Üçüncü taraf reklam çerezi kullanmıyoruz.</p><h2>6. Haklarınız</h2><p>6698 sayılı KVKK kapsamında verilerinize erişme, düzeltme ve silinmesini isteme hakkına sahipsiniz. Ayarlar &gt; Gizlilik bölümünden verilerinizi indirebilir ve hesabınızı kalıcı olarak silebilirsiniz.</p><h2>7. Çocuklar</h2><p>Hizmet 13 yaş altı çocuklara yönelik değildir.</p><h2>8. Değişiklikler</h2><p>Bu politikayı güncelleyebiliriz. Güncel hâli bu sayfada yayımlanır.</p>`],
  sartlar: ['Kullanım Şartları', `<p><small>Son güncelleme: 25 Kasım 2026</small></p><p>MadeİnTurkey Ai’yi kullanarak aşağıdaki şartları kabul etmiş olursunuz.</p><h2>1. Hizmet</h2><p>Site, yapay zekâ destekli bir sohbet hizmeti sunar. Hizmet “olduğu gibi” sağlanır; kesintisiz ve hatasız çalışacağı garanti edilmez.</p><h2>2. Hesap</h2><p>Hesabınızdaki işlemlerden siz sorumlusunuz. Bilgilerinizin doğru olması ve şifrenizi korumanız gerekir. Günlük mesaj limitleri uygulanabilir.</p><h2>3. Yasaklı kullanım</h2><p>Hizmeti yasa dışı amaçlarla, başkalarına zarar vermek, spam, dolandırıcılık ya da zararlı yazılım üretmek için kullanamazsınız. Hizmeti aşırı yükleyecek otomatik istekler yasaktır.</p><h2>4. Yapay zekâ yanıtları</h2><p>Yanıtlar hatalı, eksik ya da güncel olmayabilir. Tıbbi, hukuki, finansal ve benzeri önemli konularda uzman görüşü alın. Yanıtlara dayanarak aldığınız kararlardan siz sorumlusunuz.</p><h2>5. Askıya alma</h2><p>Şartları ihlal eden hesapları uyarmadan askıya alabilir ya da silebiliriz.</p><h2>6. Değişiklikler ve hukuk</h2><p>Şartlar güncellenebilir. Bu şartlara Türkiye Cumhuriyeti hukuku uygulanır.</p><p><small>İletişim: ${CONTACT}</small></p>`]
};
app.get('/p/:n', (req, res) => { const p = PAGES[req.params.n]; if (!p) return res.status(404).send('Sayfa bulunamadı'); res.type('html').send(pageHtml(p[0], p[1])); });

const FILEHELP = 'Kullanıcı bir dosya isterse (HTML sayfası, PDF, ZIP, CSV, TXT, JSON, kod dosyası vb.) dosyayı şu biçimde ver: her dosya için ```dosya:ad.uzantı satırıyla başlayan ayrı bir kod bloğu aç ve içine dosyanın tam içeriğini yaz, sonra ``` ile kapat. Site bu blokları otomatik indirilebilir dosyaya çevirir. PDF istenirse ```dosya:ad.pdf bloğunun içine PDF’in içeriğini tam bir HTML belgesi olarak yaz (başlıklar, paragraflar, tablolar). ZIP istenirse ```dosya:ad.zip bloğunu boş bırak ve zip içindeki her dosyayı ayrı ```dosya:... bloğu olarak ver; site hepsini tek ZIP yapar. Dosyayı gerçekten oluşturabildiğini söyle, “yapamam” deme. Blokların dışında kısa bir açıklama yazabilirsin.';
const PERSONA = 'Bu site (MadeİnTurkey Ai) Muhammet Sevinç tarafından kurulmuştur. Muhammet Sevinç Iğdır’da yaşıyor. Biri siteyi kimin yaptığını, kurucusunu ya da nerede yaşadığını sorarsa bunu söyle. Bunların dışında kurucu hakkında bilmediğin hiçbir şeyi uydurma.';

app.post('/api/chat', async (req, res) => {
  try {
    if (limited(req.ip)) return res.status(429).json({ error: 'Çok hızlı gidiyorsun, biraz bekle.' });
    const ses = auth(req), user = ses && ses.role === 'user' ? db.users.find(u => u.id === ses.u) : null;
    if (!user) return res.status(401).json({ error: 'Oturum süresi doldu, tekrar giriş yap.' });
    if (user.banned) return res.status(403).json({ error: 'Hesabın askıya alındı.' });
    if (db.settings.maintenance) return res.status(503).json({ error: 'Site bakımda, biraz sonra tekrar dene.' });
    if (user.today?.d !== today()) user.today = { d: today(), n: 0 };
    if (user.today.n >= db.settings.dailyLimit) return res.status(429).json({ error: `Günlük ${db.settings.dailyLimit} mesaj hakkın doldu. Yarın tekrar gel.` });
    const { model = '1.2', effort = 'Orta', instr = '', proj = '', skills = [] } = req.body || {};
    if ((RANK[TIER[model] || 'Free'] || 0) > RANK[planOf(user)]) return res.status(403).json({ error: `Bu model ${TIER[model]} planı gerektirir. Planlar sayfasından video izleyerek açabilirsin.` });
    let { messages } = req.body || {};
    if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: 'Mesaj yok.' });
    messages = messages.slice(-30).map((m, i, a) => {
      const o = { role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '').slice(0, db.settings.maxChars || 8000) };
      if (o.role === 'user') {
        const imgs = Array.isArray(m.images) ? m.images.filter(x => /^data:image\/(png|jpe?g|webp|gif);base64,/.test(x)).slice(0, 5) : [];
        if (imgs.length && i >= a.length - 3) o.images = imgs;
        if (Array.isArray(m.files)) o.content += m.files.slice(0, 5).map(f => `\n\n[Dosya: ${String(f.name).slice(0, 80)}]\n${String(f.text).slice(0, 15000)}`).join('');
      }
      return o;
    });

    const skillTxt = (Array.isArray(skills) ? skills : []).slice(0, 8).map(k => `[${String(k.name).slice(0, 60)}]\n${String(k.instr).slice(0, 3000)}`).join('\n\n').slice(0, 8000);
    const system = [
      'Sen MadeİnTurkey Ai adlı bir yapay zekâ asistanısın. Kullanıcı hangi dilde yazarsa o dilde yanıt ver, varsayılan Türkçe. Net, yardımsever ve dürüst ol.',
      PERSONA, 'Hangi yapay zekâ modeli olduğunu sorarlarsa MadeİnTurkey Ai asistanı olduğunu söyle; altyapıdaki modelin adını bilmiyorsan tahmin yürütme ya da uydurma.', db.settings.persona || '', 'Kullanıcının adı: ' + user.first,
      skillTxt ? 'Kullanıcının etkinleştirdiği yetenekler (uygun olduğunda bunlara uy):\n' + skillTxt : '',
      STYLE[effort] || '', FILEHELP, req.body?.voice ? 'Şu an SESLİ sohbet modundasın: yanıtın yüksek sesle okunacak. 1-3 kısa, doğal konuşma cümlesiyle yanıt ver; madde işareti, başlık, kod bloğu ve emoji kullanma.' : '',
      proj ? `Kullanıcı şu proje bağlamında çalışıyor: ${String(proj).slice(0, 80)}` : '',
      instr ? `Kullanıcının özel talimatı: ${String(instr).slice(0, 500)}` : ''
    ].filter(Boolean).join('\n');

    const args = { messages, model, effort, system };
    let text, served = '';
    const t0 = Date.now();
    {
      const chain = [];
      if (OPENAI_KEY) chain.push(['OpenAI', callOpenAI]);
      for (const p of COMPAT) if (p.key && p.base) chain.push([p.ad, makeCompat(p)]);
      if (GEMINI_KEY) chain.push(['Gemini', callGemini]);
      if (ANTHROPIC_KEY) chain.push(['Claude', callClaude]);
      chain.sort((a, b) => /^Groq/.test(b[0]) - /^Groq/.test(a[0])); // Groq her zaman önce denenir
      if (/^claude-/.test(model) && ANTHROPIC_KEY) chain.unshift(['Claude', callClaude]); // Claude modeli seçildiyse ve anahtar varsa önce Claude
      if (!chain.length) return res.status(500).json({ error: '.env dosyasında API anahtarı yok.' });
      const errs = [];
      for (const [ad, fn] of chain) {
        try { text = await fn(args); served = ad; break; }
        catch (e) { errs.push(`${ad}: ${e.message}`); console.log(`${ad} başarısız: ${e.message}`); }
      }
      if (!text) throw new Error(errs.join('  ||  '));
    }
    user.today.n++; user.msgs = (user.msgs || 0) + 1; user.seen = Date.now(); db.msgs++; D().m++;
    db.models[model] = (db.models[model] || 0) + 1; db.provs[served] = (db.provs[served] || 0) + 1;
    log({ u: user.name, model, prov: served, ms: Date.now() - t0, ok: true }); saveDb();
    res.json({ text });
  } catch (e) {
    console.error(e);
    log({ ok: false, err: String(e.message || e).slice(0, 140) });
    res.status(502).json({ error: e.message || 'Sunucu hatası' });
  }
});

app.get('/api/health', (_, res) => res.json({ ok: true, version: '3.1', openai: !!OPENAI_KEY, gemini: !!GEMINI_KEY, claude: !!ANTHROPIC_KEY }));

app.get('/api/test', async (req, res) => {
  if (!['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(req.ip)) return res.status(404).end();
  const args = { messages: [{ role: 'user', content: 'Sadece "tamam" yaz.' }], model: '1.2', effort: 'Düşük', system: 'Çok kısa yanıt ver.' };
  const out = {};
  for (const [ad, key, fn] of [['OpenAI', OPENAI_KEY, callOpenAI], ...COMPAT.map(p => [p.ad, p.key, makeCompat(p)]), ['Gemini', GEMINI_KEY, callGemini], ['Claude', ANTHROPIC_KEY, callClaude]]) {
    if (!key) { out[ad] = 'anahtar yok'; continue; }
    try { out[ad] = 'ÇALIŞIYOR: ' + (await fn(args)).slice(0, 40); }
    catch (e) { out[ad] = 'HATA: ' + e.message; }
  }
  res.json(out);
});

const mask = k => (k ? k.slice(0, 7) + '... (' + k.length + ' karakter)' : 'YOK');
console.log('=== MadeİnTurkey Ai SÜRÜM 3.0 ===');
console.log('OpenAI anahtarı :', mask(OPENAI_KEY));
console.log('Gemini anahtarı :', mask(GEMINI_KEY));
console.log('Claude anahtarı :', mask(ANTHROPIC_KEY));
COMPAT.forEach(p => console.log((p.ad + ' anahtarı').padEnd(15) + ':', mask(p.key)));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`MadeİnTurkey Ai çalışıyor: http://localhost:${PORT}`));
