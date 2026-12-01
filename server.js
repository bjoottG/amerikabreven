const express = require('express');
const cookieSession = require('cookie-session');
const path = require('path');
const multer = require('multer');
const slakt = require('./slakt/index.js');

const app = express();
const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.SITE_PASSWORD || 'rolf1938';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'alto255';

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
// Släktträdsdata (inkl. levande personer) får aldrig serveras som statiska filer
app.use('/data/slakttrad', (req, res) => res.status(404).end());
app.use('/data', express.static(path.join(__dirname, 'data')));
app.use(express.urlencoded({ extended: true }));
app.use(cookieSession({
  name: 'ab_session',
  secret: process.env.SESSION_SECRET || 'amerikabreven-secret-2024',
  maxAge: 30 * 24 * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: 'lax'
}));

// ── Auth ─────────────────────────────────────────────────────────────────────

function requireAuth(req, res, next) {
  if (!req.session.authenticated) return res.redirect('/login');
  if (!req.session.termsAccepted) return res.redirect('/villkor');
  next();
}

function requireAdmin(req, res, next) {
  if (req.session.admin) return next();
  res.redirect('/admin/login');
}

function getLang(req) {
  return req.query.lang === 'en' ? 'en' : 'sv';
}

// ── Supabase / Persistent storage ─────────────────────────────────────────────

let supabase = null;
if (process.env.SUPABASE_URL && (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY)) {
  const { createClient } = require('@supabase/supabase-js');
  supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
  );
}

// Init Supabase Storage bucket for guestbook images
if (supabase) {
  supabase.storage.createBucket('gastbok-bilder', { public: true }).catch(() => {});
}

// In-memory fallback
const minnesFallback = [];
const minnesLoggar = [];

function genId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

async function sparaInlagg(entry) {
  if (supabase) {
    try {
      const { error } = await supabase.from('gastbok').insert({
        id: entry.id,
        namn: entry.namn,
        epost: entry.epost || null,
        meddelande: entry.meddelande,
        datum: entry.datum,
        godkand: true,
        bilder: entry.bilder || []
      });
      if (error) throw error;
      return;
    } catch (err) {
      console.error('Supabase sparaInlagg fel:', err?.message);
    }
  }
  minnesFallback.unshift({ ...entry, godkand: true });
}

async function hamtaInlagg(allesammans = false) {
  if (supabase) {
    try {
      let q = supabase.from('gastbok').select('*').order('datum', { ascending: false });
      if (!allesammans) q = q.eq('godkand', true);
      const { data, error } = await q;
      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('Supabase hamtaInlagg fel:', err?.message);
    }
  }
  return allesammans ? minnesFallback : minnesFallback.filter(e => e.godkand);
}

async function raderaInlagg(id) {
  if (supabase) {
    try {
      const { data: post } = await supabase.from('gastbok').select('bilder').eq('id', id).single();
      if (post?.bilder?.length) {
        const paths = post.bilder.map(b => b.path).filter(Boolean);
        if (paths.length) await supabase.storage.from('gastbok-bilder').remove(paths);
      }
      const { error } = await supabase.from('gastbok').delete().eq('id', id);
      if (error) throw error;
      return;
    } catch (err) {
      console.error('Supabase raderaInlagg fel:', err?.message);
    }
  }
  const i = minnesFallback.findIndex(e => e.id === id);
  if (i >= 0) minnesFallback.splice(i, 1);
}

async function vaxlaGodkand(id) {
  if (supabase) {
    try {
      const { data, error } = await supabase.from('gastbok').select('godkand').eq('id', id).single();
      if (error) throw error;
      const { error: e2 } = await supabase.from('gastbok').update({ godkand: !data.godkand }).eq('id', id);
      if (e2) throw e2;
      return;
    } catch (err) {
      console.error('Supabase vaxlaGodkand fel:', err?.message);
    }
  }
  const e = minnesFallback.find(e => e.id === id);
  if (e) e.godkand = !e.godkand;
}

// Obfuscate email addresses in a text string (protects against spam scrapers)
function obfusceraMejl(text) {
  return text.replace(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/gi, (mejl) =>
    mejl.split('').map(c => `&#${c.charCodeAt(0)};`).join('')
  );
}
app.locals.obfusceraMejl = obfusceraMejl;

// ── Brev data ─────────────────────────────────────────────────────────────────

const brevData = [
  require('./letters/brev1'),
  require('./letters/brev2'),
  require('./letters/brev3'),
  require('./letters/brev4'),
  require('./letters/brev5'),
  require('./letters/brev6'),
  require('./letters/brev7'),
  require('./letters/brev8'),
  require('./letters/brev9'),
  require('./letters/brev10'),
  require('./letters/brev11'),
  require('./letters/brev12'),
  require('./letters/brev13'),
  require('./letters/brev14'),
  require('./letters/brev15'),
  require('./letters/brev16'),
  require('./letters/brev17'),
  require('./letters/brev18'),
  require('./letters/brev19'),
  require('./letters/brev20')
];

function getBrevIndex(lang) {
  return brevData.map(b => ({
    id: b.id,
    datum: lang === 'en' ? b.datumEn : b.datumSv,
    ort: b.ort,
    avsandare: b.avsandare,
    rubrik: lang === 'en' ? b.en.title : b.sv.rubrik,
    ingress: lang === 'en' ? b.en.intro : b.sv.ingress
  }));
}

// ── Login logging ─────────────────────────────────────────────────────────────

function getIP(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd) return fwd.split(',')[0].trim();
  return req.ip || req.socket?.remoteAddress || 'okänd';
}

async function slaUppGeo(ip) {
  if (!ip || ip === '::1' || ip === '127.0.0.1' || ip.startsWith('192.168.') || ip.startsWith('10.') || ip.startsWith('::ffff:127.') || ip.startsWith('::ffff:192.168.')) {
    return 'lokal anslutning';
  }
  try {
    const ctrl = new AbortController();
    const tid = setTimeout(() => ctrl.abort(), 4000);
    const svar = await fetch(`http://ip-api.com/json/${ip}?fields=status,country,city,regionName`, { signal: ctrl.signal });
    clearTimeout(tid);
    const d = await svar.json();
    if (d.status === 'success') {
      return [d.city, d.regionName, d.country].filter(Boolean).join(', ');
    }
  } catch (err) {
    console.error('Geo-uppslag misslyckades:', err?.message);
  }
  return 'okänd plats';
}

function loggaInloggning(req, typ) {
  const ip = getIP(req);
  const datum = new Date().toISOString();
  const id = genId();

  slaUppGeo(ip).then(async (geo) => {
    const entry = { id, typ, ip, datum, geo };
    if (supabase) {
      try {
        await supabase.from('login_loggar').insert(entry);
        return;
      } catch (err) {
        console.error('Supabase loggaInloggning fel:', err?.message);
      }
    }
    minnesLoggar.unshift(entry);
    if (minnesLoggar.length > 200) minnesLoggar.pop();
  }).catch((err) => {
    console.error('loggaInloggning fel:', err?.message);
  });
}

async function hamtaLoggar() {
  if (supabase) {
    try {
      const { data, error } = await supabase
        .from('login_loggar')
        .select('*')
        .order('datum', { ascending: false })
        .limit(200);
      if (error) throw error;
      return data || [];
    } catch (err) {
      console.error('Supabase hamtaLoggar fel:', err?.message);
    }
  }
  return minnesLoggar;
}

// ── Site auth routes ───────────────────────────────────────────────────────────

app.get('/login', (req, res) => {
  if (req.session.authenticated) {
    if (!req.session.termsAccepted) return res.redirect('/villkor');
    return res.redirect('/');
  }
  const lang = req.query.lang === 'en' ? 'en' : 'sv';
  res.render('login', { fel: null, lang });
});

app.post('/login', (req, res) => {
  const lang = req.body.lang === 'en' ? 'en' : 'sv';
  if (req.body.losenord === PASSWORD) {
    req.session.authenticated = true;
    loggaInloggning(req, 'site');
    res.redirect(`/villkor?lang=${lang}`);
  } else {
    const fel = lang === 'en' ? 'Wrong password. Please try again.' : 'Fel lösenord. Försök igen.';
    res.render('login', { fel, lang });
  }
});

app.get('/villkor', (req, res) => {
  if (!req.session.authenticated) return res.redirect('/login');
  const lang = req.query.lang === 'en' ? 'en' : 'sv';
  res.render('villkor', { lang });
});

app.post('/villkor', (req, res) => {
  if (!req.session.authenticated) return res.redirect('/login');
  req.session.termsAccepted = true;
  const lang = req.body.lang === 'en' ? 'en' : 'sv';
  res.redirect(`/?lang=${lang}`);
});

app.get('/logout', (req, res) => {
  req.session = null;
  res.redirect('/login');
});

// ── Letter routes ──────────────────────────────────────────────────────────────

app.get('/', requireAuth, (req, res) => {
  const lang = getLang(req);
  res.render('index', { brev: getBrevIndex(lang), lang, admin: !!req.session.admin, autentiserad: true });
});

app.get('/om', requireAuth, (req, res) => {
  res.render('om', { lang: getLang(req), admin: !!req.session.admin, autentiserad: true });
});

app.get('/brev/:id', requireAuth, (req, res) => {
  const lang = getLang(req);
  const brevet = brevData.find(b => b.id === parseInt(req.params.id));
  if (!brevet) return res.redirect('/');
  res.render('brev', { brevet, lang, admin: !!req.session.admin, autentiserad: true });
});

// ── Guestbook routes ───────────────────────────────────────────────────────────

app.get('/gastbok', async (req, res) => {
  const lang = getLang(req);
  const inlagg = await hamtaInlagg(false);
  const autentiserad = !!(req.session && req.session.authenticated && req.session.termsAccepted);
  res.render('gastbok', { inlagg, lang, fel: null, ok: req.query.ok === '1', autentiserad, admin: !!req.session.admin });
});

app.post('/gastbok', requireAuth, bildUploadMiddleware, async (req, res) => {
  const lang = getLang(req);
  const autentiserad = !!(req.session?.authenticated && req.session?.termsAccepted);

  if (req.uploadFel) {
    const fel = req.uploadFel.code === 'LIMIT_FILE_SIZE'
      ? (lang === 'en' ? 'One or more images exceed the 2 MB size limit.' : 'En eller flera bilder överstiger storleksgränsen på 2 MB.')
      : (lang === 'en' ? 'Image upload failed.' : 'Bilduppladdning misslyckades.');
    const inlagg = await hamtaInlagg(false);
    return res.render('gastbok', { inlagg, lang, fel, ok: false, autentiserad, admin: !!req.session.admin });
  }

  const namn = (req.body.namn || '').trim().slice(0, 100);
  const epost = (req.body.epost || '').trim().slice(0, 200);
  const meddelande = (req.body.meddelande || '').trim().slice(0, 400);

  if (!namn || !meddelande) {
    const inlagg = await hamtaInlagg(false);
    const felmeddelande = lang === 'en'
      ? 'Name and message are required.'
      : 'Namn och meddelande är obligatoriska.';
    return res.render('gastbok', { inlagg, lang, fel: felmeddelande, ok: false, autentiserad, admin: !!req.session.admin });
  }

  const entryId = genId();
  const bildtexter = [].concat(req.body.bildtexter || []);
  const bilder = [];

  if (supabase && req.files?.length) {
    for (let i = 0; i < req.files.length; i++) {
      const file = req.files[i];
      const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }[file.mimetype] || 'jpg';
      const storagePath = `${entryId}/${i}.${ext}`;
      const { error } = await supabase.storage
        .from('gastbok-bilder')
        .upload(storagePath, file.buffer, { contentType: file.mimetype });
      if (!error) {
        const { data: urlData } = supabase.storage.from('gastbok-bilder').getPublicUrl(storagePath);
        bilder.push({ url: urlData.publicUrl, bildtext: (bildtexter[i] || '').trim().slice(0, 200), path: storagePath });
      }
    }
  }

  await sparaInlagg({ id: entryId, namn, epost, meddelande, datum: new Date().toISOString(), bilder });
  res.redirect(`/gastbok?lang=${lang}&ok=1`);
});

// ── Admin routes ───────────────────────────────────────────────────────────────

app.get('/admin/login', (req, res) => {
  if (req.session.admin) return res.redirect('/admin/gastbok');
  res.render('admin-login', { fel: null });
});

app.post('/admin/login', (req, res) => {
  if (req.body.losenord === ADMIN_PASSWORD) {
    req.session.admin = true;
    req.session.authenticated = true;
    req.session.termsAccepted = true;
    loggaInloggning(req, 'admin');
    res.redirect('/admin/gastbok');
  } else {
    res.render('admin-login', { fel: 'Fel lösenord.' });
  }
});

app.get('/admin/logout', (req, res) => {
  req.session.admin = false;
  res.redirect('/');
});

app.get('/admin/gastbok', requireAdmin, async (req, res) => {
  const inlagg = await hamtaInlagg(true);
  res.render('admin-gastbok', { inlagg });
});

app.get('/admin/loggar', requireAdmin, async (req, res) => {
  const loggar = await hamtaLoggar();
  res.render('admin-loggar', { loggar });
});

app.get('/admin/status', requireAdmin, async (req, res) => {
  let db = { konfigurerad: false, ansluten: false, meddelande: 'Inga Supabase-variabler satta (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY).' };
  if (supabase) {
    try {
      const { error } = await supabase.from('gastbok').select('id').limit(1);
      db = error
        ? { konfigurerad: true, ansluten: false, meddelande: error.message }
        : { konfigurerad: true, ansluten: true, meddelande: 'Supabase svarar korrekt.' };
    } catch (err) {
      db = { konfigurerad: true, ansluten: false, meddelande: err?.message || 'Okänt fel.' };
    }
  }
  res.json(db);
});

app.post('/admin/gastbok/delete/:id', requireAdmin, async (req, res) => {
  await raderaInlagg(req.params.id);
  res.redirect('/admin/gastbok');
});

app.post('/admin/gastbok/toggle/:id', requireAdmin, async (req, res) => {
  await vaxlaGodkand(req.params.id);
  res.redirect('/admin/gastbok');
});

// ── Släktträd ─────────────────────────────────────────────────────────────────

const uploadGastbok = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => { cb(null, file.mimetype.startsWith('image/')); }
});

function bildUploadMiddleware(req, res, next) {
  uploadGastbok.array('bilder', 5)(req, res, err => {
    if (err) req.uploadFel = err;
    next();
  });
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }
});

// Simpel rate-limit för import (10/timme per IP)
const importRateLimits = new Map();
function rateLimit(ip) {
  const nu = Date.now();
  const timme = 60 * 60 * 1000;
  const poster = (importRateLimits.get(ip) || []).filter(t => nu - t < timme);
  if (poster.length >= 10) return false;
  poster.push(nu);
  importRateLimits.set(ip, poster);
  return true;
}

app.get('/slakt', requireAuth, (req, res) => {
  const lang = getLang(req);
  const startPerson = (req.query.start && /^P\d+$/.test(req.query.start)) ? req.query.start : 'P002';
  const autentiserad = !!(req.session?.authenticated && req.session?.termsAccepted);
  res.render('slakt', { autentiserad, admin: !!req.session.admin, startPerson, lang });
});

app.get('/api/slakt/topola.json', requireAuth, async (req, res) => {
  try {
    const data = await slakt.hamtaTopolaJson('full', supabase);
    if (!data) return res.status(503).json({ error: 'JSON ej tillgänglig.' });
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/slakt/export.xlsx', requireAuth, async (req, res) => {
  try {
    const buf = await slakt.hamtaKanoniskXlsx(supabase);
    const datum = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="slaktrad_${datum}.xlsx"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get('/admin/slakt', requireAdmin, async (req, res) => {
  let statistik = { personer: 0, familjer: 0, levande: 0, uppdaterad: null };
  let supabaseFel = null;

  if (!supabase) {
    supabaseFel = 'Supabase är inte konfigurerat (saknar miljövariabler). Import fungerar inte i produktion.';
  } else {
    // Kontrollera att tabellerna finns
    const { error: e1 } = await supabase.from('slakt_json').select('typ').limit(1);
    const { error: e2 } = await supabase.from('slakt_revisionslogg').select('id').limit(1);
    if (e1 || e2) {
      supabaseFel = 'Tabellerna saknas i Supabase – kör SQL-koden nedan i Supabase SQL Editor, sedan fungerar import.';
    }
  }

  try {
    const full = await slakt.hamtaTopolaJson('full', supabase);
    if (full) {
      statistik.personer = full.indis?.length || 0;
      statistik.familjer = full.fams?.length || 0;
    }
    if (supabase && !supabaseFel) {
      const { data } = await supabase
        .from('slakt_revisionslogg')
        .select('datum')
        .order('id', { ascending: false })
        .limit(1)
        .single();
      if (data?.datum) {
        statistik.uppdaterad = new Date(data.datum).toLocaleDateString('sv-SE', {
          year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit'
        });
      }
    }
  } catch (_) {}

  res.render('admin-slakt', { statistik, supabaseFel });
});

app.get('/api/admin/slakt/export.xlsx', requireAdmin, async (req, res) => {
  try {
    const buf = await slakt.hamtaKanoniskXlsx(supabase);
    const datum = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="slaktrad_komplett_${datum}.xlsx"`);
    res.send(buf);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/slakt/import', requireAdmin, upload.single('fil'), async (req, res) => {
  const ip = getIP(req);
  if (!rateLimit(ip)) {
    return res.status(429).json({ ok: false, fel: ['För många importer. Vänta en timme och försök igen.'] });
  }
  if (!req.file) {
    return res.status(400).json({ ok: false, fel: ['Ingen fil bifogad.'] });
  }

  const buf = req.file.buffer;
  const filnamn = req.file.originalname || 'slaktrad.xlsx';

  try {
    const resultat = await slakt.importeraXlsx(buf, filnamn, supabase);
    res.json(resultat);
  } catch (err) {
    res.status(500).json({ ok: false, fel: [`Serverfel: ${err.message}`] });
  }
});

// ─────────────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`Amerikabreven körs på port ${PORT}`);
});

module.exports = app;
