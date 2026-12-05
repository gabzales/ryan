const express = require('express');
const cookieSession = require('cookie-session');
const expressLayouts = require('express-ejs-layouts');
const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const https = require('https');
const multer = require('multer');
const crypto = require('crypto');
const ghostSellerApi = require('./ghostseller-api');
const vipBestModsApi = require('./vipbestmods-api');
const thanhubApi = require('./thanhub-api');
const dripApi = require('./drip-api');

// ── Intro pembuka (th-intro.js): konfigurasi dari Admin > Pengaturan > Intro Pembuka ──
const INTRO_DEFAULTS = { enabled: true, name: '', lead: '', sub: 'DIGITAL STORE', from: '#ff3ea5', to: '#d02bff', bg: '#07040f', leadColor: '#ffffff', once: 'session', speed: 1 };
const hexRgb = (h) => { const m = /^#([0-9a-f]{6})$/i.exec(String(h || '')); if (!m) return null; const n = parseInt(m[1], 16); return [n >> 16, (n >> 8) & 255, n & 255]; };
function introConfig(settings, preview) {
  const c = { ...INTRO_DEFAULTS, ...((settings && settings.intro) || {}) };
  if (c.enabled === false && !preview) return null;
  const site = String((settings && settings.siteName) || 'RyanStore').trim();
  const name = String(c.name || site).replace(/\s+/g, '').slice(0, 24).toUpperCase();
  if (!name) return null;
  let lead = String(c.lead || '').replace(/\s+/g, '').toUpperCase();
  if (!lead && !c.name) {
    const words = site.split(/\s+/);
    if (words.length > 1) lead = words[0].toUpperCase();
    else if (/store$/i.test(site) && site.length > 5) lead = site.slice(0, -5).toUpperCase();
  }
  const from = hexRgb(c.from) || [255, 62, 165], to = hexRgb(c.to) || [208, 43, 255];
  return {
    name, lead, from: from.join(','), to: to.join(','),
    bg: hexRgb(c.bg) ? c.bg : '#07040f', leadcolor: hexRgb(c.leadColor) ? c.leadColor : '#ffffff',
    sub: String(c.sub || '').slice(0, 30), once: (preview || c.once === 'always') ? 'always' : 'session',
    speed: Math.min(2, Math.max(0.5, parseFloat(c.speed) || 1))
  };
}

// Sumber stok 'auto' (key dipesan live ke provider): ghostseller, vipbestmods & thanhub -> dianggap unlimited.
const isAutoStockSource = (v) => v === 'ghostseller' || v === 'vipbestmods' || v === 'thanhub' || v === 'drip';
// reseller-api.js (vipibmstore) dicabut total -- file-nya udah dihapus dari
// repo. Auto-restock sekarang cuma lewat GhostSeller (ghostseller-api.js).

// Load .env FIRST before anything reads process.env
require('dotenv').config();

// PENTING — KEAMANAN: session cookie ditandatangani (signed) pakai secret ini.
// Sebelumnya ada fallback string HARDCODED di source code
// ('ghostseller-fallback-secret-2024-xK9mP3qR' (nama proyek asal contoh ini)). Itu lubang keamanan serius:
// siapa pun yang baca source code ini (termasuk lewat zip project ini) bisa
// tahu secret-nya, lalu memalsukan cookie session sendiri — termasuk bikin
// cookie isAdmin:true atau menyamar jadi reseller manapun untuk menguras
// saldo wallet mereka — TANPA perlu password sama sekali.
// Sekarang: kalau SESSION_SECRET tidak di-set, generate secret acak yang
// unik per kali server nyala (bukan string tetap yang bisa dibaca orang).
// Konsekuensinya session akan ke-reset tiap restart server kalau kamu belum
// set SESSION_SECRET — supaya aman SEKALIGUS stabil di production, WAJIB
// set SESSION_SECRET di environment variables (Vercel/hosting kamu).
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

// Production warning tapi JANGAN exit — Vercel kadat lambat inject env
if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
  console.warn('⚠️  SESSION_SECRET belum di-set! Pakai secret acak sementara (reset tiap restart server).');
  console.warn('⚠️  WAJIB set SESSION_SECRET di environment variables untuk keamanan & session yang stabil.');
}

// Load DB module AFTER dotenv so env vars are available
const db = require('./supabase');

const app = express();
const PORT = process.env.PORT || 3000;

// Rate limiting untuk QR Code
const qrRateLimit = new Map();
const QR_RATE_LIMIT = 30;
const QR_RATE_WINDOW = 60000;

// Rate limiting untuk login (brute force protection)
const loginFailMap = new Map();
const LOGIN_MAX_FAIL = 5;
const LOGIN_WINDOW_MS = 15 * 60 * 1000; // 15 menit

const checkLoginBlocked = (ip) => {
  const rec = loginFailMap.get(ip);
  if (!rec) return { blocked: false };
  if (Date.now() > rec.resetAt) { loginFailMap.delete(ip); return { blocked: false }; }
  return { blocked: rec.count >= LOGIN_MAX_FAIL, wait: Math.ceil((rec.resetAt - Date.now()) / 60000) };
};

const recordLoginFail = (ip) => {
  const now = Date.now();
  const rec = loginFailMap.get(ip);
  if (!rec || now > rec.resetAt) loginFailMap.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  else { rec.count++; loginFailMap.set(ip, rec); }
};

const clearLoginFail = (ip) => loginFailMap.delete(ip);

// ── Cloudflare Turnstile verification ────────────────────────────────────────
async function verifyTurnstile(token) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return true; // Turnstile tidak dikonfigurasi, skip verifikasi

  return new Promise((resolve) => {
    const body = JSON.stringify({
      secret,
      response: token,
    });

    const options = {
      hostname: 'challenges.cloudflare.com',
      path: '/turnstile/v0/siteverify',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          resolve(json.success === true);
        } catch {
          resolve(false);
        }
      });
    });

    req.on('error', () => resolve(false));
    req.write(body);
    req.end();
  });
}
// ─────────────────────────────────────────────────────────────────────────────

// Invoice rate limiting (cegah brute force order code enumeration)
const invoiceRateMap = new Map();
const INVOICE_RATE_LIMIT = 10;
const INVOICE_RATE_WINDOW = 5 * 60 * 1000;

const checkInvoiceRateLimit = (ip) => {
  const now = Date.now();
  const rec = invoiceRateMap.get(ip);
  if (!rec || now > rec.resetAt) {
    invoiceRateMap.set(ip, { count: 1, resetAt: now + INVOICE_RATE_WINDOW });
    return true;
  }
  if (rec.count >= INVOICE_RATE_LIMIT) return false;
  rec.count++;
  return true;
};

// API rate limiting untuk endpoint publik
const apiRateMap = new Map();
const checkApiRateLimit = (ip, limit = 60, windowMs = 60000) => {
  const now = Date.now();
  const rec = apiRateMap.get(ip);
  if (!rec || now > rec.resetAt) {
    apiRateMap.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (rec.count >= limit) return false;
  rec.count++;
  return true;
};

// ── RATE LIMIT KHUSUS PEMBAYARAN (kebijakan wajib GensPay per 15 Agustus 2026) ──
// GensPay memblokir IP yang melakukan polling/generate QRIS berlebihan
// ("high-frequency request") dan mewajibkan merchant membatasi maksimal
// 30 request / 3 menit PER PENGGUNA untuk endpoint create-order &
// check-payment. Dibatasi per user ID (bukan per IP) karena endpoint ini
// sudah requireAuth — lebih akurat dan tidak mengganggu user lain yang
// kebetulan satu jaringan/NAT dengan user yang memang sedang di-throttle.
const paymentRateMap = new Map();
const PAYMENT_RATE_LIMIT = 30;
const PAYMENT_RATE_WINDOW = 3 * 60 * 1000;
const checkPaymentRateLimit = (userId) => {
  const now = Date.now();
  const rec = paymentRateMap.get(userId);
  if (!rec || now > rec.resetAt) {
    paymentRateMap.set(userId, { count: 1, resetAt: now + PAYMENT_RATE_WINDOW });
    return true;
  }
  if (rec.count >= PAYMENT_RATE_LIMIT) return false;
  rec.count++;
  return true;
};
// Bersihkan entry basi tiap 10 menit supaya Map tidak numpuk terus di memory.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of paymentRateMap) if (now > v.resetAt) paymentRateMap.delete(k);
}, 10 * 60 * 1000).unref();

// Lock set untuk mencegah race condition pada alokasi key
const processingOrders = new Set();

// Ring-buffer log webhook masuk (in-memory, reset tiap restart server) --
// dipakai buat diagnosis "auto-send masih ga jalan": tanpa ini tidak bisa
// tahu apakah GensPay/Pakasir SEBENARNYA sudah pernah kirim webhook ke
// server ini sama sekali (Webhook URL belum keisi di dashboard gateway),
// atau webhook masuk tapi gagal diproses (invalid_signature, event tidak
// dikenali, dll). Lihat via /debug/genspay?secret=...&webhookLog=1.
const webhookLog = [];
function logWebhook(gateway, entry) {
  const item = { gateway, time: new Date().toISOString(), ...entry };
  webhookLog.unshift(item);
  if (webhookLog.length > 30) webhookLog.length = 30;
  // Log webhook AutoGopay juga disimpan permanen (maks 60 terakhir) supaya panel admin bisa
  // menampilkannya walau webhook mendarat di instance Vercel yang berbeda. Dikembalikan
  // sebagai Promise supaya `await logWebhook(...)` menunggu tulisannya selesai.
  if (gateway === 'autogopay') {
    return (async () => {
      try {
        const cur = await readFresh('webhook_autogopay_log.json');
        const list = Array.isArray(cur) ? cur : [];
        list.unshift(item);
        if (list.length > 60) list.length = 60;
        await writeDB('webhook_autogopay_log.json', list);
      } catch (e) { /* diagnosis best-effort */ }
    })();
  }
}

// Lock per-user untuk operasi wallet (beli pakai saldo). Tanpa ini, dua
// request /wallet/buy yang nyaris bersamaan (double-click, atau script abuse)
// bisa sama-sama baca saldo & stok key SEBELUM salah satu sempat nulis balik
// — hasilnya: saldo cuma kepotong sekali tapi key kekirim dua kali (double-spend).
const walletLocks = new Set();

const checkQrRateLimit = (ip) => {
  const now = Date.now();
  const record = qrRateLimit.get(ip);
  if (record) {
    const windowStart = now - QR_RATE_WINDOW;
    const recentRequests = record.filter(ts => ts > windowStart);
    if (recentRequests.length >= QR_RATE_LIMIT) {
      return false;
    }
    recentRequests.push(now);
    qrRateLimit.set(ip, recentRequests);
  } else {
    qrRateLimit.set(ip, [now]);
  }
  return true;
};

// HEMAT Vercel: scanner/bot (wp-admin, .env, .git, backup.zip, dll) dulunya
// menembus ke middleware DB + render halaman 404 = invocation & CPU terbuang.
// Tolak paling awal, sebelum body parser / settings / cek DB. (vercel.json juga
// punya rute 404 yang sama supaya function bahkan tidak dijalankan.)
const JUNK_PATH_RE = /(^\/(wp-|wordpress|xmlrpc|phpmyadmin|cgi-bin|vendor\/|\.git|\.env|\.aws|\.ssh|backup|admin\.html|orders\.html|key\.html))|(\.(php\d?|asp|aspx|jsp|env|sql|bak|zip|tar|gz|rar|7z|old|orig|swp|ini|log|map|git)(\?|$))/i;
app.use((req, res, next) => {
  if (JUNK_PATH_RE.test(req.path)) {
    res.setHeader('Cache-Control', 'public, s-maxage=3600');
    return res.status(404).type('text/plain').send('Not found');
  }
  next();
});

// HEMAT Fast Origin Transfer: tiap halaman HTML ~100KB mentah (tw.css di-inline + script),
// padahal hasil gzip cuma ~20KB. Kompres body respons (HTML/JSON) di origin, ASYNC (zlib
// threadpool) supaya event loop tidak ke-block. Aset statis tidak lewat sini (di-cache edge).
const zlib = require('zlib');
const COMPRESSIBLE_CT = /^(text\/|application\/(json|javascript|xml)|image\/svg)/i;
app.use((req, res, next) => {
  if (req.method === 'HEAD' || !/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next();
  const origSend = res.send.bind(res);
  res.send = function (body) {
    try {
      if (res.headersSent || res.getHeader('Content-Encoding') || res.statusCode === 204 || res.statusCode === 304) return origSend(body);
      const buf = typeof body === 'string' ? Buffer.from(body) : (Buffer.isBuffer(body) ? body : null);
      if (!buf || buf.length < 1024) return origSend(body);
      let ct = String(res.getHeader('Content-Type') || '');
      if (!ct && typeof body === 'string') { ct = 'text/html; charset=utf-8'; res.setHeader('Content-Type', ct); }
      if (!COMPRESSIBLE_CT.test(ct)) return origSend(body);
      zlib.gzip(buf, { level: 5 }, (err, out) => {
        if (err || res.headersSent) return origSend(body);
        res.setHeader('Content-Encoding', 'gzip');
        res.vary('Accept-Encoding');
        origSend(out);
      });
      return res;
    } catch (e) { return origSend(body); }
  };
  next();
});

// Middleware
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.set('layout', 'layout');
app.set('trust proxy', 1);
app.use(expressLayouts);
// `verify` di sini nyimpen raw body string ke req.rawBody -- dibutuhkan
// khusus buat verifikasi signature webhook GensPay (lihat app.post('/webhook/genspay')),
// karena signature dihitung dari string JSON MENTAH persis seperti yang
// dikirim GensPay, bukan dari object hasil re-serialize (urutan key bisa
// beda kalau di-JSON.stringify ulang dari object yang sudah di-parse).
app.use(express.json({
  verify: (req, res, buf) => { req.rawBody = buf.toString('utf8'); }
}));
app.use(express.urlencoded({ extended: true }));
// HEMAT Fast Origin Transfer + Active CPU Vercel: aset statis dulunya dikirim
// tanpa cache (max-age=0), jadi tiap page view = download ulang dari function
// (logo 1MB di SETIAP halaman). Sekarang browser cache 1 hari dan CDN Vercel
// cache 7 hari (s-maxage), jadi request berikutnya dilayani edge, bukan function.
const staticCacheOpts = {
  maxAge: '1d',
  etag: true,
  setHeaders: (res) => {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
  }
};
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads'), staticCacheOpts));
app.use(express.static(path.join(__dirname, 'public'), staticCacheOpts));

// Fallback eksplisit untuk /uploads/logo-gn.png dan /uploads/banner-reseller.jpg.
// SEBELUMNYA route ini redirect ke Supabase Storage (bucket product-images),
// yang MENGHARUSKAN file itu di-upload manual ke Supabase dulu — kalau lupa,
// hasilnya logo/banner rusak (404) walau file-nya sudah ada di project.
// File-file ini adalah aset statis yang ikut ke-bundle oleh Vercel (lihat
// "includeFiles" di vercel.json), jadi paling aman langsung baca & kirim
// dari disk — tidak bergantung ke Supabase Storage sama sekali.
app.get('/uploads/logo-gn.png', (req, res) => {
  const filePath = path.join(__dirname, 'public/uploads/logo-gn.png');
  if (fs.existsSync(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
    return res.sendFile(filePath);
  }
  // Fallback terakhir kalau file benar-benar hilang dari bundle
  res.setHeader('Content-Type', 'image/svg+xml');
  res.send('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40" viewBox="0 0 40 40"><rect width="40" height="40" rx="8" fill="#2563eb"/><text x="50%" y="55%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-size="14" font-weight="bold">GN</text></svg>');
});
app.get('/uploads/banner-reseller.jpg', (req, res) => {
  const filePath = path.join(__dirname, 'public/uploads/banner-reseller.jpg');
  if (fs.existsSync(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400');
    return res.sendFile(filePath);
  }
  res.status(404).send('Banner not found');
});

app.use(cookieSession({
  name: 'vpr_session',
  secret: SESSION_SECRET,
  maxAge: 7 * 24 * 60 * 60 * 1000,
  httpOnly: true,
  sameSite: 'lax',
  secure: process.env.NODE_ENV === 'production',
}));

// ── FIX: Regenerate session object tiap request (cookie-session quirk) ──
app.use((req, res, next) => {
  // Pastikan session object tidak null
  if (!req.session) req.session = {};
  next();
});

// Versi cache-busting untuk /tw.css (CSS statis hasil build Tailwind)
let CSS_VER = '1';
let TW_CSS = '';
try {
  const _twp = path.join(__dirname, 'public/tw.css');
  CSS_VER = String(Math.floor(require('fs').statSync(_twp).mtimeMs));
  TW_CSS = require('fs').readFileSync(_twp, 'utf8').replace(/<\/style/gi, '<\\/style'); // di-inline ke <head>: tidak ada request CSS yang memblokir render
} catch (e) { /* belum dibuild */ }

// Simpan ?ref=KODE dari link ajakan ke session (dipakai saat daftar / login Google pertama).
app.use((req, res, next) => {
  const r = req.query && req.query.ref;
  if (typeof r === 'string' && /^[A-Za-z0-9]{4,12}$/.test(r) && req.session) req.session.ref = r.toUpperCase();
  next();
});

// Inject settings + isAdmin ke semua view otomatis
app.use(async (req, res, next) => {
  // Kalau cache settings kosong, fetch dari Supabase dulu
  let settings = readDB('settings.json');
  if (!settings || Object.keys(settings).length === 0) {
    settings = await db.readFresh('settings.json').catch(() => ({}));
  }
  // Migrasi sekali: link Channel WA dulu hardcoded di buy.ejs. Sekarang diambil dari
  // settings.contact.waChannel (bisa diubah di Admin > Kontak). Kalau masih kosong atau masih
  // link lama, isi dengan link channel yang benar.
  if (!global.__waChannelMigrated) {
    global.__waChannelMigrated = true;
    const NEW_CH = 'https://whatsapp.com/channel/0029VbCdvbcCsU9LfoktIE40';
    const OLD_CH = 'https://whatsapp.com/channel/0029Vb8EeCfIHphCA9Tacm1u';
    const cur = settings && settings.contact && settings.contact.waChannel;
    if (settings && Object.keys(settings).length && !settings.waChannelMigrated && (!cur || cur === OLD_CH)) {
      try {
        const fresh = await readFresh('settings.json');
        fresh.contact = fresh.contact || {};
        if (!fresh.waChannelMigrated && (!fresh.contact.waChannel || fresh.contact.waChannel === OLD_CH)) {
          fresh.contact.waChannel = NEW_CH;
          fresh.waChannelMigrated = true; // sekali saja -- kalau admin kosongkan lagi, tidak diisi ulang
          await writeDB('settings.json', fresh);
          settings = fresh;
        }
      } catch (e) { console.error('[migrasi waChannel] gagal:', e.message); global.__waChannelMigrated = false; }
    }
  }
  // Migrasi sekali: rebrand RYAN NEW ERA -> RyanStore (siteName, gamePanelName, about)
  if (!global.__brandRsMigrated) {
    global.__brandRsMigrated = true;
    if (settings && Object.keys(settings).length && !settings.brandRyanStore) {
      try {
        const fresh = await readFresh('settings.json');
        if (fresh && Object.keys(fresh).length && !fresh.brandRyanStore) {
          const rep = (v) => String(v || '').replace(/RYAN\s*NEW\s*ERA|RYANEWERA/gi, 'RyanStore');
          if (!fresh.siteName || /ryan\s*new\s*era|ryanewera/i.test(fresh.siteName)) fresh.siteName = 'RyanStore';
          if (!fresh.gamePanelName || /ryan\s*new\s*era|ryanewera/i.test(fresh.gamePanelName)) fresh.gamePanelName = 'RyanStore';
          if (fresh.about) fresh.about = rep(fresh.about);
          if (fresh.marqueeText) fresh.marqueeText = rep(fresh.marqueeText);
          if (!fresh.logoUrl || /logo-gn/.test(fresh.logoUrl)) fresh.logoUrl = '/uploads/logo-ryanstore.png';
          fresh.brandRyanStore = true;
          await writeDB('settings.json', fresh);
          settings = fresh;
        }
      } catch (e) { console.error('[migrasi brand] gagal:', e.message); global.__brandRsMigrated = false; }
    }
  }
  res.locals.settings = settings || {};
  res.locals.introCfg = /^\/(admin|vpr-secure|api)/.test(req.path || '') ? null : introConfig(settings, req.query && req.query.intro_preview === '1');
  res.locals.isAdmin = !!(req.session?.isAdmin || req.session?.userId === 'admin');
  res.locals.reqPath = req.path || '/';
  res.locals.googleEnabled = googleAuthConfigured(res.locals.settings);
  res.locals.cssVer = CSS_VER;
  res.locals.twCss = TW_CSS;
  res.locals.user = getSessionUser(req);
  next();
});

// Setup upload — gunakan /tmp di Vercel (satu-satunya writable path)
const isVercel = process.env.VERCEL === '1' || process.env.NOW_REGION;
const uploadsBase = isVercel ? '/tmp' : path.join(__dirname, 'public', 'uploads');
const uploadsDir = isVercel ? '/tmp/products' : path.join(__dirname, 'public', 'uploads', 'products');

// Buat direktori lokal hanya jika bukan Vercel
if (!isVercel) {
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = isVercel ? '/tmp/products' : path.join(__dirname, 'public', 'uploads', 'products');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    const uniqueName = `${Date.now()}-${uuidv4()}${mimeToSafeExt(file.mimetype)}`;
    cb(null, uniqueName);
  }
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = ['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Hanya file gambar yang diizinkan'), false);
  }
};

// ── SECURITY: ekstensi file HARUS ditentukan dari mimetype yang sudah
// divalidasi di atas, JANGAN dari file.originalname (nama file dikirim
// client dan gampang dipalsukan — mimetype juga bisa dipalsukan, tapi
// setidaknya ini menutup celah "upload shell.php dengan Content-Type
// image/jpeg" supaya file tidak ikut tersimpan dengan ekstensi .php dll).
const mimeToSafeExt = (mimetype) => ({
  'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
  'image/gif': '.gif', 'image/webp': '.webp'
}[mimetype] || '.jpg');

const upload = multer({
  storage: storage,
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: fileFilter
});

// Database helpers (Supabase)
const dbPath = path.join(__dirname, 'database');
if (!isVercel && !fs.existsSync(dbPath)) fs.mkdirSync(dbPath, { recursive: true });

const readDB = db.readDB;
const writeDB = db.writeDB;
const readFresh = db.readFresh;

// Banner lama (seed default "Open Reseller") tersimpan tanpa field `id` dan
// pakai key `url` bukan `imageUrl` — akibatnya tombol "Hapus"/"Toggle" di
// admin panel selalu gagal mencocokkan banner tersebut (id undefined !== id
// yang dikirim dari client) sehingga banner itu seolah tidak bisa dihapus.
// Banner default ini memang tidak diperlukan, jadi begitu terbaca langsung
// dibuang otomatis. Banner lain yang memang tidak punya `id` (kasus lama
// lainnya) tetap dipertahankan, hanya dibenahi id & imageUrl-nya.
function normalizeBanners(settings) {
  if (!Array.isArray(settings.banners)) return false;
  let changed = false;
  const isLegacyDefaultReseller = b => !b.id && b.url === '/uploads/banner-reseller.jpg' && b.title === 'Open Reseller' && b.link === '/reseller';
  const filtered = settings.banners.filter(b => !isLegacyDefaultReseller(b));
  if (filtered.length !== settings.banners.length) { settings.banners = filtered; changed = true; }
  settings.banners.forEach(b => {
    if (!b.id) { b.id = uuidv4(); changed = true; }
    if (!b.imageUrl && b.url) { b.imageUrl = b.url; changed = true; }
  });
  return changed;
}
const readSmart = db.readSmart; // TTL-based: auto-refresh jika cache >8 detik
const refreshForWrite = (...files) => Promise.all(files.map(f => db.refreshFromDB(f)));

// Initialize database files with defaults (only if truly missing)
const initDB = async () => {
  // JANGAN hardcode username/password admin di source code (ini yang
  // sebelumnya bocor lewat GitHub). Kalau env var tidak diset, generate
  // password random tiap kali server start dari nol, dan print SEKALI ke
  // log server (bukan ke kode) supaya bisa langsung dipakai lalu diganti.
  const crypto = require('crypto');
  const fallbackUsername = process.env.INITIAL_ADMIN_USERNAME || 'admin';
  // PENTING: JANGAN pernah taruh password default tetap di sini (mis. string
  // hardcoded) — itu persis penyebab kebocoran sebelumnya lewat repo publik.
  // Kalau INITIAL_ADMIN_PASSWORD tidak diset, generate password RANDOM tiap
  // kali initDB jalan dari nol, lalu print SEKALI ke log server (bukan ke
  // kode) supaya bisa langsung dipakai lalu WAJIB diganti dari Admin Panel.
  const fallbackPassword = process.env.INITIAL_ADMIN_PASSWORD || crypto.randomBytes(9).toString('base64url');
  if (!process.env.INITIAL_ADMIN_PASSWORD) {
    console.log(`🔐 Admin default (SEKALI TAMPIL, dicatat di log server): username="${fallbackUsername}" / password="${fallbackPassword}"`);
    console.log('   Segera login & ganti password ini dari Admin Panel. Set INITIAL_ADMIN_PASSWORD di env untuk kontrol penuh.');
  }
  const defaultSettings = {
    siteName: 'RyanStore',
    gamePanelName: 'RyanStore',
    about: 'RyanStore menyediakan layanan topup games dan key mod aplikasi premium terbaik #1 indonesia.',
    marqueeText: 'LAYANAN GAME MOD MENU PREMIUM - PROSES CEPAT & AMAN',
    contact: {
      // Placeholder -- isi kontak asli lewat Admin Panel > Settings sebelum go-live.
      whatsapp: '',
      telegram: '',
      email: '',
      waChannel: '',
      waGroup: '',
    },
    fonnteToken: '',
    genspay: { apiKey: '', baseUrl: 'https://genspay.my.id/api/v1' },
    pakasir: { apiKey: '', project: '', apiBaseUrl: 'app.pakasir.com' },
    adminUsername: fallbackUsername,
    adminPassword: bcrypt.hashSync(fallbackPassword, 12),
    logoUrl: '/uploads/logo-ryanstore.png',
    categories: ['freefire', 'mlbb', 'pubgm', 'sertifikat'],
    categoryLabels: { freefire: 'FREE FIRE', mlbb: 'MOBILE LEGENDS', pubgm: 'PUBG MOBILE', sertifikat: 'SERTIFIKAT' },
    resellerEnabled: true,
    resellerPrice: 50000,
    resellerDiscount: 20,
    resellerNote: 'Dapatkan diskon eksklusif untuk semua produk!',
    resellerMinDeposit: 100000,
    popularProductIds: [],
    banners: [],
    // Batas jumlah produk yang ditampilkan di grid halaman utama (dashboard
    // publik). Ditambahkan supaya halaman utama tidak lag kalau produk sudah
    // ratusan — sisanya bisa dilihat di halaman "/produk" (lihat semua).
    homeProductsLimit: 10
  };

  const arrayFiles = ['users.json', 'products.json', 'transactions.json', 'testimonials.json', 'notifications.json', 'keyspool.json', 'vouchers.json', 'resetkeys.json', 'restocknotify.json'];

  // Seed arrays only if they don't exist at all
  for (const filename of arrayFiles) {
    const current = readDB(filename);
    if (!Array.isArray(current)) {
      await writeDB(filename, []);
    }
  }

  // Settings: merge defaults + existing. Jangan overwrite data yang sudah ada.
  const currentSettings = readDB('settings.json');
  if (!currentSettings || Object.keys(currentSettings).length === 0) {
    // Supabase kosong — push default penuh
    await writeDB('settings.json', defaultSettings);
    console.log('✅ Settings seeded with defaults');
  } else {
    // Merge: tambah field yang belum ada, jangan overwrite yang sudah ada
    let dirty = false;
    for (const [k, v] of Object.entries(defaultSettings)) {
      if (currentSettings[k] === undefined || currentSettings[k] === null) {
        currentSettings[k] = v;
        dirty = true;
      }
    }
    if (dirty) {
      await writeDB('settings.json', currentSettings);
      console.log('✅ Settings merged missing fields');
    }
  }
};

// Vercel: export app langsung (Vercel tidak pakai app.listen)
// Lokal: jalankan server setelah DB siap
if (isVercel) {
  // ── VERCEL FIX: pastikan DB init selesai sebelum request diproses ──
  let dbReady = false;
  let dbInitPromise = null;

  const ensureDBReady = async () => {
    if (dbReady) return;
    if (!dbInitPromise) {
      dbInitPromise = db.initializeDB().then(() => initDB()).then(() => { dbReady = true; });
    }
    await dbInitPromise;
  };

  // Middleware: block request sampai DB siap (max 8 detik)
  app.use(async (req, res, next) => {
    try {
      await Promise.race([
        ensureDBReady(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('DB init timeout')), 8000))
      ]);
    } catch (e) {
      console.error('[DB] Init failed or timeout:', e.message);
      // Lanjut saja, pakai local fallback
    }
    next();
  });

  module.exports = app;
} else {
  // Lokal / VPS: tunggu DB siap baru listen
  db.initializeDB().then(() => {
    initDB(); // seed defaults only if missing
    app.listen(PORT, () => {
      console.log(`✅ Server berjalan di http://localhost:${PORT}`);
      console.log(`📁 Database: ${dbPath}`);
      console.log(`🔐 Admin: /admin`);
    });
  }).catch(err => {
    console.error('Fatal: Failed to initialize database:', err);
    process.exit(1);
  });
  module.exports = app;
}

// Helper: dapatkan user dari session (support admin yang tidak ada di users.json)
const getSessionUser = (req) => {
  if (req.session?.isAdmin) {
    const s = readDB('settings.json');
    return { id: 'admin', username: s.adminUsername || 'Admin', isAdmin: true, photo: null, role: 'admin', is_reseller: false };
  }
  if (req.session?.userId) return readDB('users.json').find(u => u.id === req.session.userId) || null;
  return null;
};

// Auth middleware
const requireAuth = (req, res, next) => {
  if (!req.session?.userId) {
    if (req.xhr || req.headers['content-type']?.includes('application/json')) {
      return res.json({ success: false, message: 'Silakan login terlebih dahulu', redirect: '/login' });
    }
    return res.redirect('/login?redirect=' + encodeURIComponent(req.originalUrl));
  }
  next();
};

const requireAdmin = async (req, res, next) => {
  if (!req.session?.isAdmin && req.session?.userId !== 'admin') {
    // Balas 404 bukan 403 agar penyerang tidak tahu route admin ada
    return res.status(404).send('Not found');
  }

  // ── Single-Device Admin Lock (opsional, lihat settings.singleDeviceAdminLogin) ──
  // Mencegah 2 orang (mis: web dev + client) login admin bersamaan di
  // device berbeda. Login bersamaan menyebabkan race condition saat
  // keduanya baca-ubah-simpan data produk di waktu hampir sama, sehingga
  // perubahan salah satu pihak tertimpa / produk "berubah-ubah" saat refresh.
  //
  // Default toggle ini MATI → admin BOLEH login di banyak perangkat sekaligus.
  // Kalau admin nyalakan toggle "1 perangkat saja" di panel admin, baru
  // enforcement di bawah ini aktif.
  //
  // PENTING: pakai readFresh (bukan readDB/res.locals.settings) di sini.
  // Vercel menjalankan banyak instance serverless yang TIDAK berbagi memori
  // — kalau pakai cache lokal, satu instance bisa "telat tahu" kalau toggle
  // atau device lain baru saja berubah, dan tetap meloloskan device yang
  // seharusnya sudah diblokir. Ini satu-satunya pengecekan yang wajib selalu fresh.
  const settingsFresh = await db.readFresh('settings.json').catch(() => ({}));
  if (settingsFresh?.singleDeviceAdminLogin === true) {
    const lock = await db.readFresh('admin-lock.json');
    if (isLockActive(lock) && lock.sessionId !== req.session.adminSessionId) {
      req.session = null; // paksa logout sesi yang sudah digantikan
      if (ADMIN_PAGE_ROUTES.has(req.path)) {
        return res.redirect('/vpr-secure-panel-8x?kicked=1');
      }
      return res.status(401).json({
        success: false,
        sessionRevoked: true,
        message: `Sesi admin Anda diakhiri karena ada login dari perangkat lain (${lock.device || 'perangkat lain'}).`
      });
    }

    // Sesi ini pemegang lock yang sah → perpanjang heartbeat (di-throttle,
    // supaya tidak nulis ke Supabase di setiap request)
    touchAdminLock(req.session.adminSessionId, lock);
  }

  next();
};

// Halaman admin yang dimuat lewat navigasi browser biasa (bukan fetch/XHR)
// → kalau lock-nya hilang, redirect ke halaman login, bukan balas JSON.
const ADMIN_PAGE_ROUTES = new Set(['/admin', '/admin/product-edit', '/admin/theme-settings']);

// Lock dianggap kosong/expired kalau tidak ada heartbeat selama ini
// (mis: tab ditutup / koneksi putus tanpa logout resmi).
const ADMIN_LOCK_TIMEOUT_MS = 6 * 60 * 1000; // 6 menit

const parseDeviceLabel = (ua = '') => {
  let browser = 'Browser';
  if (/edg/i.test(ua)) browser = 'Edge';
  else if (/chrome/i.test(ua)) browser = 'Chrome';
  else if (/firefox/i.test(ua)) browser = 'Firefox';
  else if (/safari/i.test(ua)) browser = 'Safari';
  let os = 'Unknown';
  if (/android/i.test(ua)) os = 'Android';
  else if (/iphone|ipad|ios/i.test(ua)) os = 'iOS';
  else if (/windows/i.test(ua)) os = 'Windows';
  else if (/mac os/i.test(ua)) os = 'Mac';
  else if (/linux/i.test(ua)) os = 'Linux';
  return `${browser} · ${os}`;
};

const isLockActive = (lock) => {
  if (!lock || !lock.sessionId || !lock.lastSeen) return false;
  return (Date.now() - new Date(lock.lastSeen).getTime()) < ADMIN_LOCK_TIMEOUT_MS;
};

// Klaim lock untuk sesi admin yang baru login. Dipanggil SETELAH password
// terverifikasi & lock lama dipastikan kosong/expired (lihat route login).
const acquireAdminLock = async (req) => {
  const sessionId = uuidv4();
  await writeDB('admin-lock.json', {
    sessionId,
    ip: req.ip,
    device: parseDeviceLabel(req.headers['user-agent'] || ''),
    loginAt: new Date().toISOString(),
    lastSeen: new Date().toISOString()
  });
  return sessionId;
};

// Lepas lock saat logout resmi — supaya device lain bisa langsung login
// tanpa harus menunggu timeout.
const releaseAdminLock = async (sessionId) => {
  if (!sessionId) return;
  try {
    const lock = await db.readFresh('admin-lock.json');
    if (lock && lock.sessionId === sessionId) await writeDB('admin-lock.json', {});
  } catch {}
};

// Heartbeat di-throttle per sessionId supaya tidak nulis ke Supabase di
// setiap request admin (cukup tiap ≥60 detik aktivitas). `lock` di sini
// sudah hasil readFresh dari requireAdmin, jadi tidak perlu baca ulang.
const lastHeartbeatAt = new Map();
const touchAdminLock = (sessionId, lock) => {
  if (!sessionId || !lock || lock.sessionId !== sessionId) return;
  const now = Date.now();
  if (now - (lastHeartbeatAt.get(sessionId) || 0) < 60000) return;
  lastHeartbeatAt.set(sessionId, now);
  writeDB('admin-lock.json', { ...lock, lastSeen: new Date().toISOString() }).catch(() => {});
};

// Helper functions
const generateOrderCode = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = 'VR-';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  code += '-';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
};

// FIX BUG "jam transaksi tidak sesuai waktu nyata": sebelumnya fungsi ini
// pakai d.getDate()/getHours()/dst, yang berarti komponen jam & tanggal
// diambil dari TIMEZONE SERVER tempat proses Node berjalan (mis. Vercel
// default ke UTC), BUKAN waktu Indonesia. Efeknya jam yang tersimpan/
// ditampilkan di panel admin bisa selisih beberapa jam (WIB = UTC+7) dari
// jam asli transaksi terjadi. Sekarang komponen tanggal/jam diambil lewat
// Intl dengan timeZone 'Asia/Jakarta' eksplisit, jadi hasilnya konsisten
// WIB di server manapun aplikasi ini di-deploy.
const formatDate = (date = new Date()) => {
  const d = new Date(date);
  const parts = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit', month: '2-digit', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: false
  }).formatToParts(d).reduce((acc, p) => { acc[p.type] = p.value; return acc; }, {});
  // 'hour: 24' dari Intl kadang mengembalikan "24" untuk tengah malam, bukan "00"
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return `${parts.day}/${parts.month}/${parts.year} ${hour}:${parts.minute}`;
};

// ── Gabungkan base URL (yang mungkin punya subpath, mis. https://host.com/api/v1) dengan path tambahan
// tanpa menghapus subpath tersebut — beda dari new URL(path, base) yang selalu absolute dari root.
function joinUrlPath(baseUrl, extraPath) {
  const base = baseUrl.replace(/\/+$/, '');
  const extra = extraPath.replace(/^\/+/, '');
  return `${base}/${extra}`;
}

// ══════════════════════════════════════════════════════════════════
// PAYMENT GATEWAY DISPATCHER
// Metode pembayaran yang bisa dipilih admin di panel (settings.qrisMode):
//   'static'  → QRIS gambar statis, dikonfirmasi manual oleh admin
//   'pakasir' → PakKasir API (app.pakasir.com)
//   'genspay' → GensPay API (genspay.my.id) — 📖 Dokumentasi: https://genspay.my.id/docs
//   'stenly'  → stenly.id API
//   'autogopay' → AutoGopay API (autogopay.net, QRIS dinamis GoPay Merchant)
// createQRISPayment() dan checkPaymentStatus() di bawah ini cuma me-routing
// ke implementasi yang sesuai berdasarkan settings.qrisMode, supaya semua
// caller (reseller join, wallet topup, buy) tidak perlu tahu/peduli gateway
// mana yang aktif — tinggal panggil createQRISPayment(orderId, amount, settings)
// seperti biasa.
// ══════════════════════════════════════════════════════════════════
const createQRISPayment = (orderId, amount, settings) => {
  const mode = settings.qrisMode || 'static';
  if (mode === 'pakasir') return createQRISPaymentPakasir(orderId, amount, settings);
  if (mode === 'stenly') return createQRISPaymentStenly(orderId, amount, settings);
  if (mode === 'autogopay') return createQRISPaymentAutogopay(orderId, amount, settings);
  return createQRISPaymentGenspay(orderId, amount, settings);
};

// gatewayOverride: kalau diisi ('pakasir'/'genspay'), dipakai APA ADANYA
// tanpa peduli settings.qrisMode saat ini — dipakai oleh /check-payment untuk
// selalu verifikasi ke gateway yang SAMA dengan yang dipakai saat transaksi
// ini dibuat (transaction.paymentGateway), bukan gateway yang sedang aktif
// sekarang di panel admin. Tanpa ini, transaksi lama yang dibuat pakai
// Pakasir bisa salah dicek ke GensPay (atau sebaliknya) kalau admin sempat
// ganti mode pembayaran di tengah jalan — akibatnya status selalu gagal
// match dan key tidak pernah terkirim walau sudah dibayar.
const checkPaymentStatus = (orderId, amount, settings, gatewayOverride, txHint) => {
  const mode = gatewayOverride || settings.qrisMode || 'static';
  if (mode === 'pakasir') return checkPaymentStatusPakasir(orderId, amount, settings);
  if (mode === 'stenly') return checkPaymentStatusStenly(orderId, amount, settings);
  if (mode === 'autogopay') return checkPaymentStatusAutogopay(orderId, amount, settings, txHint);
  return checkPaymentStatusGenspay(orderId, amount, settings);
};

// ── PakKasir API (app.pakasir.com) ──
const createQRISPaymentPakasir = (orderId, amount, settings) => {
  return new Promise((resolve, reject) => {
    const apiKey = settings.pakasir?.apiKey?.trim() || '';
    const project = settings.pakasir?.project?.trim() || '';
    if (!apiKey || !project) return reject(new Error('API Key atau Project PakKasir belum dikonfigurasi'));
    // FIX BUG: apiBaseUrl yang diisi admin di panel sebelumnya TIDAK PERNAH
    // dipakai — hostname selalu hardcode 'app.pakasir.com' walau field ini
    // ada di form settings dan kelihatan seperti bisa diubah. Sekarang
    // benar-benar dipakai, dengan fallback ke default resmi Pakasir kalau
    // kosong/belum diisi, supaya instalasi lama yang belum punya field ini
    // tetap jalan seperti biasa.
    const hostname = (settings.pakasir?.apiBaseUrl?.trim() || 'app.pakasir.com').replace(/^https?:\/\//, '').replace(/\/+$/, '');

    const body = JSON.stringify({ project, order_id: orderId, amount, api_key: apiKey });
    const req = https.request({
      hostname, port: 443,
      path: '/api/transactioncreate/qris', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          const qr = r.payment?.payment_number || r.payment_number || r.qr_string || r.data?.payment_number;
          if (!qr) return reject(new Error(r.message || `Pakasir error: ${data.slice(0,100)}`));
          resolve({ qr_string: qr, total_payment: r.payment?.total_payment || amount, expired_at: r.payment?.expired_at || null });
        } catch(e) { reject(new Error('Gagal parse response PakKasir')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('PakKasir timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    req.write(body); req.end();
  });
};

const checkPaymentStatusPakasir = (orderId, amount, settings) => {
  return new Promise((resolve, reject) => {
    const apiKey = settings.pakasir?.apiKey?.trim() || '';
    const project = settings.pakasir?.project?.trim() || '';
    if (!apiKey || !project) return reject(new Error('API Key PakKasir belum dikonfigurasi'));

    const q = `project=${encodeURIComponent(project)}&amount=${parseInt(amount)}&order_id=${encodeURIComponent(orderId)}&api_key=${encodeURIComponent(apiKey)}`;
    // Konsisten dengan createQRISPaymentPakasir: hostname API diambil dari
    // settings.pakasir.apiBaseUrl (fallback ke default resmi Pakasir), bukan
    // hardcode — supaya create & check status selalu hit host yang sama.
    const hostname = (settings.pakasir?.apiBaseUrl?.trim() || 'app.pakasir.com').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const req = https.request({
      hostname, port: 443,
      path: `/api/transactiondetail?${q}`, method: 'GET', timeout: 10000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        // FIX BUG: sebelumnya HTTP status code dari Pakasir tidak pernah dicek —
        // kalau Pakasir balas 4xx/5xx (mis. project/api_key salah, order_id tidak
        // ditemukan, rate limit), body error-nya tetap coba di-parse sebagai JSON
        // sukses. Sekarang HTTP non-2xx ditolak eksplisit sebagai error.
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`PakKasir HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
        try {
          const parsed = JSON.parse(data);
          // Lapis validasi tambahan: pastikan response memang milik order_id
          // yang kita minta — kalau field ini ada di response tapi tidak
          // cocok, tolak daripada percaya begitu saja.
          const tx = parsed.transaction || parsed;
          if (tx && tx.order_id && tx.order_id !== orderId) {
            return reject(new Error('PakKasir response order_id tidak cocok'));
          }
          resolve(parsed);
        }
        catch(e) { reject(new Error('Gagal parse response status')); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('PakKasir status timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    req.end();
  });
};

// ── GensPay API (genspay.my.id) ──
// 📖 Dokumentasi Integrasi: https://genspay.my.id/docs
// Base URL API: https://genspay.my.id/api/v1
// Cara pakai (SESUAI dokumentasi resmi yang dikonfirmasi 16 Agu 2026):
//   1. Buat project di Dashboard → menu Project → dapat API Key
//   2. Kirim API Key di header X-API-Key pada SETIAP request
//   3. POST /transaction/create untuk generate QRIS (body wajib include
//      payment_method: "qris")
//   4. TIDAK ADA endpoint GET status manual / cancel -- status transaksi
//      HANYA dikirim lewat webhook (event "transaction.updated", lihat
//      app.post('/webhook/genspay')). Komentar lama di sini yang bilang
//      "endpoint create/status/cancel" sudah tidak akurat, dihapus.
const createQRISPaymentGenspay = (orderId, amount, settings) => {
  return new Promise((resolve, reject) => {
    const baseUrl = (settings.genspay?.baseUrl || process.env.GENSPAY_BASE_URL || 'https://genspay.my.id/api/v1').trim();
    const apiKey = (settings.genspay?.apiKey || process.env.GENSPAY_API_KEY || '').trim();
    if (!apiKey) return reject(new Error('API Key GensPay belum dikonfigurasi'));

    let url;
    try { url = new URL(joinUrlPath(baseUrl, '/transaction/create')); } catch (e) { return reject(new Error('Base URL GensPay tidak valid')); }

    // FIX sesuai dokumentasi resmi GensPay (genspay.my.id/docs): body wajib
    // menyertakan payment_method: "qris" -- sebelumnya field ini tidak
    // dikirim sama sekali, cuma {amount, order_id}.
    const body = JSON.stringify({ amount, order_id: orderId, payment_method: 'qris' });
    const req = https.request({
      hostname: url.hostname, port: url.port || 443,
      path: url.pathname + url.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': apiKey, 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          const qr = r.data?.qr_string;
          if (!r.success || !qr) return reject(new Error(r.error || r.message || `GensPay error (HTTP ${res.statusCode}): ${data.slice(0,150)}`));
          resolve({ qr_string: qr, total_payment: r.data?.amount || amount, expired_at: r.data?.expiry_time || null });
        } catch(e) { reject(new Error(`Gagal parse response GensPay (HTTP ${res.statusCode}): ${data.slice(0,200) || '(response kosong)'}`)); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('GensPay timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    req.write(body); req.end();
  });
};

// ── stenly.id (stenly.id/docs) ──
// Kredensial DUA jenis dan terpisah (lihat tabel "Autentikasi & Format
// Keys" di dokumentasi mereka): Secret Key (sk_live_...) buat auth
// panggilan API biasa (create charge, cek status), dan Webhook Secret
// (whsec_...) yang KHUSUS buat verifikasi signature callback -- dua-duanya
// disimpan terpisah di settings.stenly, jangan tertukar.
const createQRISPaymentStenly = (orderId, amount, settings) => {
  return new Promise((resolve, reject) => {
    const baseUrl = (settings.stenly?.baseUrl || process.env.STENLY_BASE_URL || 'https://stenly.id/api/v1').trim();
    const apiKey = (settings.stenly?.apiKey || process.env.STENLY_API_KEY || '').trim();
    if (!apiKey) return reject(new Error('Secret Key stenly.id belum dikonfigurasi'));

    let url;
    try { url = new URL(joinUrlPath(baseUrl, '/charge')); } catch (e) { return reject(new Error('Base URL stenly.id tidak valid')); }

    const body = JSON.stringify({ order_id: orderId, gross_amount: amount });
    const req = https.request({
      hostname: url.hostname, port: url.port || 443,
      path: url.pathname + url.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'Content-Length': Buffer.byteLength(body) },
      timeout: 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          const qr = r.data?.qr_string;
          if (r.status !== 'success' || !qr) return reject(new Error(r.message || `stenly.id error (HTTP ${res.statusCode}): ${data.slice(0,150)}`));
          resolve({ qr_string: qr, total_payment: r.data?.gross_amount || amount, expired_at: r.data?.expires_at || null });
        } catch(e) { reject(new Error(`Gagal parse response stenly.id (HTTP ${res.statusCode}): ${data.slice(0,200) || '(response kosong)'}`)); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('stenly.id timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    req.write(body); req.end();
  });
};

// Dipakai buat debug/manual re-check saja -- webhook (/webhook/stenly) tetap
// satu-satunya jalur yang boleh men-settle transaksi otomatis, sama seperti
// pola GensPay/Pakasir di file ini.
const checkPaymentStatusStenly = (orderId, amount, settings) => {
  return new Promise((resolve, reject) => {
    const baseUrl = (settings.stenly?.baseUrl || process.env.STENLY_BASE_URL || 'https://stenly.id/api/v1').trim();
    const apiKey = (settings.stenly?.apiKey || process.env.STENLY_API_KEY || '').trim();
    if (!apiKey) return reject(new Error('Secret Key stenly.id belum dikonfigurasi'));
    let url;
    try { url = new URL(joinUrlPath(baseUrl, `/status/${encodeURIComponent(orderId)}`)); } catch (e) { return reject(new Error('Base URL stenly.id tidak valid')); }
    const req = https.request({
      hostname: url.hostname, port: url.port || 443,
      path: url.pathname + url.search, method: 'GET',
      headers: { 'x-api-key': apiKey },
      timeout: 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const r = JSON.parse(data);
          if (r.status !== 'success' || !r.data?.status) return reject(new Error(r.message || `stenly.id error (HTTP ${res.statusCode})`));
          resolve({ status: r.data.status });
        } catch(e) { reject(new Error(`Gagal parse response stenly.id (HTTP ${res.statusCode})`)); }
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('stenly.id timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    req.end();
  });
};

// ── AutoGopay — DUA varian, otomatis dipilih dari Base URL ──
//
// [A] autogopay.net  (varian "net")   — https://autogopay.net/documentation
//     Base URL https://autogopay.net · auth header X-API-Key (iak_...)
//     POST /api/v1/payment/create  {amount, reference}  → data.{qris_string, expired_at, amount}
//     GET  /api/v1/payment/status/{reference}           → status pending/success/failed/expired
//     Webhook: body field `signature` = HMAC-SHA256(Webhook Secret, payload tanpa `signature`),
//     body {event:'payment.updated', reference, amount, status}. `reference` = orderId kita.
//
// [B] autogopay.site (varian "site")  — https://autogopay.site/docs
//     Base URL https://v1-gateway.autogopay.site · auth Authorization: Bearer (agp_...)
//     POST /qris/generate {amount} → data.{transaction_id, order_id, qr_string, expiry_time}
//     POST /qris/status {transaction_id} → pending/settlement/expire/cancel
//     order_id/transaction_id dibuat AutoGopay (tidak bisa kirim reference) → disimpan di
//     transaksi lokal sebagai `gatewayRef` dan dipakai buat cek status + cocokin webhook.
//     Webhook: header X-Signature = HMAC-SHA256(RAW body, API KEY); tidak ada Webhook Secret terpisah.
//
// Varian ditentukan dari hostname Base URL: *.autogopay.net → "net", selain itu → "site".
const AUTOGOPAY_DEFAULT_BASE_URL = 'https://autogopay.net';
const AUTOGOPAY_SITE_GATEWAY_URL = 'https://v1-gateway.autogopay.site';

function autogopayVariantOf(baseUrl) {
  try { return /(^|\.)autogopay\.net$/i.test(new URL(baseUrl).hostname) ? 'net' : 'site'; }
  catch (e) { return 'net'; }
}

// Base URL = domain saja. Suffix /api/v1 dibuang; domain autogopay.site /
// www.autogopay.site (halaman dashboard/docs) otomatis jadi gateway-nya.
function normalizeAutogopayBaseUrl(raw) {
  let v = String(raw || '').trim();
  if (!v) return AUTOGOPAY_DEFAULT_BASE_URL;
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try {
    if (/^(www\.)?autogopay\.site$/i.test(new URL(v).hostname)) return AUTOGOPAY_SITE_GATEWAY_URL;
  } catch (e) { return AUTOGOPAY_DEFAULT_BASE_URL; }
  return v.replace(/\/+$/, '').replace(/\/api(\/v\d+)?(\/payment.*)?$/i, '').replace(/\/+$/, '');
}

function getAutogopayCreds(settings) {
  const baseUrl = normalizeAutogopayBaseUrl(settings.autogopay?.baseUrl || process.env.AUTOGOPAY_BASE_URL);
  return {
    baseUrl,
    variant: autogopayVariantOf(baseUrl),
    apiKey: String(settings.autogopay?.apiKey || process.env.AUTOGOPAY_API_KEY || '').trim()
  };
}

// Satu helper request untuk semua endpoint. Selalu resolve dengan
// { statusCode, json, raw } — yang memutuskan error/tidak adalah pemanggil.
function autogopayRequest(creds, method, apiPath, bodyObj, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (!creds.apiKey) return reject(new Error('API Key AutoGopay belum dikonfigurasi'));
    let url;
    try { url = new URL(joinUrlPath(creds.baseUrl, apiPath)); } catch (e) { return reject(new Error('Base URL AutoGopay tidak valid')); }
    if (url.protocol !== 'https:') return reject(new Error('Base URL AutoGopay harus https://'));

    const headers = { 'Accept': 'application/json' };
    if (creds.variant === 'site') headers['Authorization'] = 'Bearer ' + creds.apiKey;
    else headers['X-API-Key'] = creds.apiKey;
    const body = bodyObj ? JSON.stringify(bodyObj) : null;
    if (body) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(body); }

    const req = https.request({
      hostname: url.hostname, port: url.port || 443,
      path: url.pathname + url.search, method, headers, timeout: timeoutMs || 15000
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        let json = null;
        try { json = data ? JSON.parse(data) : null; } catch (e) { json = null; }
        resolve({ statusCode: res.statusCode, json, raw: data });
      });
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('AutoGopay timeout')); });
    req.on('error', e => reject(new Error('Network error: ' + e.message)));
    if (body) req.write(body);
    req.end();
  });
}

// "2026-03-27 20:49:00" (WIB tanpa zona) → ISO +07:00; ISO yang sudah ber-zona dibiarkan.
function autogopayParseTime(v) {
  if (!v) return null;
  const s = String(v).trim();
  const iso = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(s) ? s.replace(' ', 'T') + '+07:00' : s;
  const t = Date.parse(iso);
  return isNaN(t) ? null : new Date(t).toISOString();
}

const createQRISPaymentAutogopay = async (orderId, amount, settings) => {
  const creds = getAutogopayCreds(settings);
  if (creds.variant === 'site') {
    const r = await autogopayRequest(creds, 'POST', '/qris/generate', { amount: Math.round(Number(amount)) });
    const d = r.json?.data;
    if (!(r.statusCode >= 200 && r.statusCode < 300) || r.json?.success === false || !d?.qr_string || !d?.transaction_id) {
      throw new Error(r.json?.message || r.json?.error || `AutoGopay error (HTTP ${r.statusCode}): ${String(r.raw || '').slice(0, 150) || '(response kosong)'}`);
    }
    const total = Number(d.amount);
    return {
      qr_string: d.qr_string,
      total_payment: total > 0 ? total : amount,
      expired_at: autogopayParseTime(d.expiry_time),
      gateway_ref: { transactionId: String(d.transaction_id), orderId: d.order_id ? String(d.order_id) : null, checkoutUrl: d.checkout_url || null }
    };
  }
  // varian net
  const r = await autogopayRequest(creds, 'POST', '/api/v1/payment/create', {
    amount: Number(amount),
    reference: String(orderId)
  });
  const d = r.json?.data;
  if (!(r.statusCode >= 200 && r.statusCode < 300) || !r.json?.success || !d?.qris_string) {
    throw new Error(r.json?.message || `AutoGopay error (HTTP ${r.statusCode}): ${String(r.raw || '').slice(0, 150) || '(response kosong)'}`);
  }
  const total = Number(d.amount);
  return { qr_string: d.qris_string, total_payment: total > 0 ? total : amount, expired_at: autogopayParseTime(d.expired_at) };
};

// Status check (cadangan webhook; dipakai /check-payment dan /debug). Dinormalisasi
// ke kosakata /check-payment: paid → 'success'/'settlement'; 'expired'; 'cancelled'.
// txHint = transaksi yang sudah dimuat pemanggil (hemat 1x baca DB per polling).
const checkPaymentStatusAutogopay = async (orderId, amount, settings, txHint) => {
  const creds = getAutogopayCreds(settings);
  if (creds.variant === 'site') {
    let tx = txHint && txHint.orderId === orderId ? txHint : null;
    if (!tx) { const transactions = await readFresh('transactions.json'); tx = transactions.find(t => t.orderId === orderId); }
    const gwId = tx?.gatewayRef?.transactionId;
    if (!gwId) throw new Error(`AutoGopay: transaction_id untuk order ${orderId} tidak tersimpan (transaksi dibuat sebelum update API / lewat varian lain)`);
    const r = await autogopayRequest(creds, 'POST', '/qris/status', { transaction_id: gwId }, 8000);
    const j = r.json || {};
    const d = j.data || j;
    const raw = d.transaction_status || d.status || j.status;
    if (!(r.statusCode >= 200 && r.statusCode < 300) || j.success === false || !raw) {
      throw new Error(j.message || j.error || `AutoGopay error (HTTP ${r.statusCode}): ${String(r.raw || '').slice(0, 120)}`);
    }
    if (d.transaction_id && String(d.transaction_id) !== String(gwId)) {
      throw new Error(`AutoGopay: transaction_id respons (${d.transaction_id}) tidak cocok dengan order ${orderId}`);
    }
    let status = String(raw).toLowerCase();
    if (status === 'expire') status = 'expired';
    else if (status === 'cancel') status = 'cancelled';
    return { status };
  }
  // varian net
  const r = await autogopayRequest(creds, 'GET', `/api/v1/payment/status/${encodeURIComponent(orderId)}`, null, 8000);
  const d = r.json?.data;
  if (!(r.statusCode >= 200 && r.statusCode < 300) || !r.json?.success || !d?.status) {
    throw new Error(r.json?.message || `AutoGopay error (HTTP ${r.statusCode})`);
  }
  if (d.reference && String(d.reference) !== String(orderId)) {
    throw new Error(`AutoGopay: reference respons (${d.reference}) tidak cocok dengan order ${orderId}`);
  }
  let status = String(d.status).toLowerCase();
  if (status === 'failed') status = 'cancelled';
  return { status };
};

// Test koneksi TANPA bikin invoice.
//  net : tanya status reference acak → 404 "tidak ditemukan" = normal (key diterima).
//  site: POST /transactions → 2xx = key diterima.
const testAutogopayConnection = async (settings) => {
  const creds = getAutogopayCreds(settings);
  if (creds.variant === 'site') {
    const r = await autogopayRequest(creds, 'POST', '/transactions', {});
    if (r.statusCode >= 200 && r.statusCode < 300 && r.json?.success !== false) return true;
    const msg = String(r.json?.message || r.json?.error || '');
    if (r.statusCode === 401 || r.statusCode === 403) throw new Error(msg || 'API Key AutoGopay tidak valid / tidak punya izin (' + r.statusCode + ')');
    if (r.statusCode === 404) throw new Error(`Endpoint AutoGopay tidak ditemukan ("${msg.slice(0, 80)}"). Base URL harus https://v1-gateway.autogopay.site. URL yang dipanggil: ${joinUrlPath(creds.baseUrl, '/transactions')}`);
    throw new Error(msg || `AutoGopay membalas HTTP ${r.statusCode}: ${String(r.raw || '').slice(0, 120)}`);
  }
  const r = await autogopayRequest(creds, 'GET', `/api/v1/payment/status/test-ping-${Date.now()}`);
  if (r.statusCode === 404) {
    const msg = String(r.json?.message || r.json?.error || r.raw || '');
    if (/endpoint|route|path|cannot (get|post)/i.test(msg)) {
      throw new Error(`Endpoint AutoGopay tidak ditemukan ("${msg.slice(0, 80)}"). Kalau API Key kamu dari autogopay.site, isi Base URL https://v1-gateway.autogopay.site; kalau dari autogopay.net, isi https://autogopay.net (tanpa /api/v1). URL yang dipanggil: ${joinUrlPath(creds.baseUrl, '/api/v1/payment/status/...')}`);
    }
    return true;
  }
  if (r.statusCode >= 200 && r.statusCode < 300) return true;
  if (r.statusCode === 401) throw new Error(r.json?.message || 'API Key AutoGopay tidak valid / dinonaktifkan (401)');
  if (r.statusCode === 403) throw new Error(r.json?.message || 'Akun AutoGopay tidak berlangganan / tidak punya izin (403)');
  throw new Error(r.json?.message || `AutoGopay membalas HTTP ${r.statusCode}: ${String(r.raw || '').slice(0, 120)}`);
};


// Kirim notifikasi WhatsApp otomatis ke admin via Fonnte (jika token dikonfigurasi)
const sendWhatsAppNotif = (target, message, settings) => {
  return new Promise((resolve) => {
    const token = settings?.fonnteToken?.trim() || '';
    if (!token || !target) return resolve(false);
    const body = `target=${encodeURIComponent(target)}&message=${encodeURIComponent(message)}`;
    const req = https.request({
      hostname: 'api.fonnte.com', port: 443,
      path: '/send', method: 'POST',
      headers: {
        'Authorization': token,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 10000
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve(true));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.write(body); req.end();
  });
};

// ══════════════════════════════════════════════════════════════
// FITUR: peringatan saldo provider, varian habis otomatis, notif stok kembali
// ══════════════════════════════════════════════════════════════
const BAL_COOLDOWN_MS = 6 * 3600 * 1000;
const PROVIDER_LABEL = { vipbestmods: 'VIPBestMods', thanhub: 'Thanhub', drip: 'Drip' };

// Dipanggil setelah tiap order provider (saldo terbaru) / saat saldo habis.
// Saldo <= batas -> WA ke admin via Fonnte (maks 1x per 6 jam per provider).
async function checkProviderBalance(provider, balance, { force = false } = {}) {
  const usd = provider === 'drip'; // saldo Drip dalam USD, batas terpisah (balanceAlert.thresholdUsd, default 3)
  try {
    const bal = Number(balance);
    if (balance === null || balance === undefined || !Number.isFinite(bal)) return;
    const settings = await readSmart('settings.json');
    const cfg = settings.balanceAlert || {};
    if (cfg.enabled === false) return;
    const threshold = usd ? (Number.isFinite(Number(cfg.thresholdUsd)) ? Number(cfg.thresholdUsd) : 3) : (Number.isFinite(Number(cfg.threshold)) ? Number(cfg.threshold) : 50000);
    if (!force && bal > threshold) return;
    const last = Number(settings.balanceAlertState?.[provider]?.at || 0);
    if (Date.now() - last < (force ? 30 * 60 * 1000 : BAL_COOLDOWN_MS)) return;
    const fresh = await readFresh('settings.json');
    fresh.balanceAlertState = { ...(fresh.balanceAlertState || {}), [provider]: { at: Date.now(), balance: bal } };
    await writeDB('settings.json', fresh);
    const label = PROVIDER_LABEL[provider] || provider;
    const msg = `[PERINGATAN SALDO]\nSaldo reseller ${label} tinggal ${usd ? '$' + bal.toFixed(2) : 'Rp ' + bal.toLocaleString('id-ID')} (batas ${usd ? '$' + threshold : 'Rp ' + threshold.toLocaleString('id-ID')}).\nSegera topup supaya order pembeli tidak gagal terkirim.`;
    await Promise.race([
      sendWhatsAppNotif(fresh.contact?.whatsapp, msg, fresh),
      new Promise(r => setTimeout(r, 6000))
    ]);
  } catch (e) { console.error('[balance-alert]', e.message); }
}

// Ketersediaan varian di provider (katalog di-cache 3 menit di modul provider,
// timeout 2.5 detik, gagal = anggap tersedia supaya toko tidak ikut mati).
// Hasil: { [indexPricingOptions]: true } untuk varian yang kosong / produk maintenance.
async function providerAvailability(product, settings) {
  const out = {};
  try {
    const opts = Array.isArray(product?.pricingOptions) ? product.pricingOptions : [];
    const needTh = opts.some(o => o.stockSource === 'thanhub');
    const needVip = opts.some(o => o.stockSource === 'vipbestmods');
    const needDrip = opts.some(o => o.stockSource === 'drip');
    if (!needTh && !needVip && !needDrip) return out;
    const withTimeout = (p) => Promise.race([p, new Promise(r => setTimeout(() => r(null), 2500))]);
    const [th, vip, drip] = await Promise.all([
      needTh ? withTimeout(thanhubApi.getVariants(settings)) : null,
      needVip ? withTimeout(vipBestModsApi.getProducts(settings)) : null,
      needDrip ? withTimeout(dripApi.getVariants(settings)) : null
    ]);
    const dripMap = new Map(); if (drip && drip.success) drip.data.forEach(v => dripMap.set(String(v.id), v));
    const thMap = new Map(); if (th && th.success) th.data.forEach(v => thMap.set(Number(v.id), v));
    const vipMap = new Map(); if (vip && vip.success) vip.data.forEach(v => vipMap.set(Number(v.id), v));
    opts.forEach((o, i) => {
      if (o.stockSource === 'thanhub' && o.thanhubVariantId) {
        const v = thMap.get(Number(o.thanhubVariantId));
        if (v && (v.offline || v.available === false || v.stock === 0)) out[i] = true;
      }
      if (o.stockSource === 'drip' && o.dripSku) {
        const v = dripMap.get(String(o.dripSku));
        if (v && (v.offline || v.available === false || v.stock === 0)) out[i] = true;
      }
      if (o.stockSource === 'vipbestmods' && o.vipItemId) {
        const v = vipMap.get(Number(o.vipItemId));
        if (v && ((v.status && v.status !== 'active') || (typeof v.stock === 'number' && v.stock <= 0 && v.stock_mode === 'manual'))) out[i] = true;
      }
    });
  } catch (e) { /* fail-open */ }
  return out;
}
async function isVariantProviderOut(product, days, unit, settings) {
  const opt = findPricingOpt(product, days, unit);
  if (!opt || (opt.stockSource !== 'thanhub' && opt.stockSource !== 'vipbestmods' && opt.stockSource !== 'drip')) return false;
  const map = await providerAvailability(product, settings);
  return !!map[product.pricingOptions.indexOf(opt)];
}

// Notif stok kembali: pembeli titip nomor WA di varian yang habis.
const normalizeWa = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  else if (d.startsWith('8')) d = '62' + d;
  return (d.length >= 10 && d.length <= 15 && d.startsWith('62')) ? d : null;
};
// Cek semua permintaan yang menunggu untuk 1 produk; kirim WA bila varian-nya sudah ada stok.
async function notifyRestockForProduct(productId, preloaded) {
  try {
    const rows = await readFresh('restocknotify.json');
    const waiting = (Array.isArray(rows) ? rows : []).filter(r => r.productId === productId && !r.notifiedAt);
    if (!waiting.length) return 0;
    const settings = await readFresh('settings.json');
    if (!settings.fonnteToken) return 0;
    const products = preloaded || await readFresh('products.json');
    const product = products.find(p => p.id === productId);
    if (!product || product.status !== 'active') return 0;
    const pub = toPublicProduct(product);
    const out = await providerAvailability(product, settings);
    let sent = 0;
    for (const r of waiting) {
      const idx = Array.isArray(product.pricingOptions) ? product.pricingOptions.findIndex(o => o.days === r.days && unitOf(o) === r.unit) : -1;
      const opt = idx >= 0 ? product.pricingOptions[idx] : null;
      let inStock;
      if (opt && isAutoStockSource(opt.stockSource)) inStock = !out[idx];
      else {
        const tagged = (pub.taggedKeyCounts || {})[`${r.days}:${r.unit}`] || 0;
        inStock = (tagged + (pub.genericKeyCount || 0)) > 0;
      }
      if (!inStock) continue;
      const msg = `Halo! Stok ${product.name} (${r.label}) di ${settings.siteName || 'toko kami'} sudah tersedia lagi.\nBeli sekarang sebelum habis: ${r.origin || ''}/buy/${product.id}`;
      const ok = await sendWhatsAppNotif(r.wa, msg, settings);
      if (ok) { r.notifiedAt = new Date().toISOString(); sent++; }
    }
    if (sent) {
      const all = await readFresh('restocknotify.json');
      const byId = new Map(waiting.map(w => [w.id, w]));
      (Array.isArray(all) ? all : []).forEach(x => { const w = byId.get(x.id); if (w && w.notifiedAt) x.notifiedAt = w.notifiedAt; });
      await writeDB('restocknotify.json', all);
    }
    return sent;
  } catch (e) { console.error('[restock-notify]', e.message); return 0; }
}

// PENTING: dokumentasi resmi GensPay (genspay.my.id/docs) TIDAK menyediakan
// endpoint GET untuk cek status transaksi -- GensPay sepenuhnya mengandalkan
// WEBHOOK (POST ke Webhook URL project kamu, event "transaction.updated")
// buat kasih tau perubahan status. Endpoint /transaction/:id/status yang
// dipanggil fungsi ini SEBELUMNYA itu bukan endpoint resmi (kemungkinan
// endpoint lama yang sudah dihapus GensPay), makanya selalu dapat 401
// "Signature required" -- itu akar masalah "auto-send masih gagal" selama
// ini. Fungsi ini sekarang reject dengan jelas supaya /check-payment polling
// tidak diam-diam gagal terus tanpa penjelasan; finalize order untuk GensPay
// HARUS lewat webhook (lihat app.post('/webhook/genspay') di bawah).
const checkPaymentStatusGenspay = (orderId, amount, settings) => {
  return Promise.reject(new Error(
    'GensPay tidak menyediakan endpoint cek status manual -- status transaksi HANYA dikirim via webhook. ' +
    'Pastikan Webhook URL sudah didaftarkan di dashboard GensPay (Settings project).'
  ));
};

// Routes - Public
// ══════════════════════════════════════════════════════════════════
// SETUP ENDPOINT — Reset admin password + push semua settings
// Akses: /ryanewera-setup?secret=SETUP_SECRET (dari env var)
// Set SETUP_SECRET di Vercel env vars, lalu akses URL-nya via browser.
// Setelah berhasil, HAPUS SETUP_SECRET dari env Vercel untuk keamanan.
// ══════════════════════════════════════════════════════════════════
app.get('/ryanewera-setup', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || !safeSecretEq(req.headers['x-debug-secret'] || req.query.secret, secret)) {
    return res.status(403).send('❌ Akses ditolak. Set SETUP_SECRET di env Vercel dulu.');
  }

  // Endpoint ini reset password admin — WAJIB pakai kredensial dari env var,
  // bukan fallback tertulis di source code (source code ini akan tersebar
  // lewat zip/GitHub, jadi fallback tetap = password admin bocor ke siapa saja
  // yang baca file ini, persis kasus kebocoran sebelumnya).
  if (!process.env.INITIAL_ADMIN_USERNAME || !process.env.INITIAL_ADMIN_PASSWORD) {
    return res.status(400).send(
      '❌ Set env var INITIAL_ADMIN_USERNAME dan INITIAL_ADMIN_PASSWORD di Vercel dulu sebelum jalanin setup ini ' +
      '(supaya kredensial admin tidak pernah nongol di source code). Setelah itu, akses ulang endpoint ini.'
    );
  }

  try {
    const currentSettings = await db.readFresh('settings.json') || {};

    const newUsername = process.env.INITIAL_ADMIN_USERNAME;
    const newPassword = process.env.INITIAL_ADMIN_PASSWORD;
    const newHash     = bcrypt.hashSync(newPassword, 12);

    const updatedSettings = {
      ...currentSettings,
      siteName:      'RyanStore',
      gamePanelName: 'RyanStore',
      about:         'RyanStore menyediakan layanan key mod aplikasi premium terbaik #1 indonesia.',
      marqueeText:   'LAYANAN GAME MOD MENU PREMIUM - PROSES CEPAT & AMAN',
      contact: {
        ...(currentSettings.contact || {}),
        // Placeholder -- isi kontak asli lewat Admin Panel > Settings sebelum go-live.
        whatsapp:  currentSettings.contact?.whatsapp || '',
        telegram:  currentSettings.contact?.telegram || '',
        email:     currentSettings.contact?.email || '',
        waChannel: currentSettings.contact?.waChannel || '',
        waGroup:   currentSettings.contact?.waGroup || '',
      },
      adminUsername: newUsername,
      adminPassword: newHash,
      logoUrl: '/uploads/logo-ryanstore.png',
    };

    await db.writeDB('settings.json', updatedSettings);

    // Verify
    const saved   = await db.readFresh('settings.json');
    const verify  = bcrypt.compareSync(newPassword, saved.adminPassword);

    res.send(`
      <!DOCTYPE html><html><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Setup Result</title>
      <style>body{font-family:monospace;background:#09040f;color:#e2e8f0;padding:24px;max-width:500px;margin:0 auto;}
      .ok{color:#4ade80;} .err{color:#f87171;} .box{background:#170c22;border:1px solid rgba(124,47,214,.3);border-radius:10px;padding:20px;margin:16px 0;}
      h2{color:#c084fc;} a{color:#c084fc;}</style></head><body>
      <h2>${verify ? '✅ SETUP BERHASIL' : '❌ SETUP GAGAL'}</h2>
      <div class="box">
        <p class="ok">✅ adminUsername : <strong>${saved.adminUsername}</strong></p>
        <p class="${verify?'ok':'err'}">${verify?'✅':'❌'} password hash  : ${verify?'MATCH — password benar':'TIDAK MATCH — ada masalah!'}</p>
        <p class="ok">✅ whatsapp      : ${saved.contact?.whatsapp}</p>
        <p class="ok">✅ telegram      : ${saved.contact?.telegram}</p>
        <p class="ok">✅ waChannel     : ${saved.contact?.waChannel}</p>
        <p class="ok">✅ waGroup       : ${saved.contact?.waGroup}</p>
      </div>
      <div class="box">
        <p>🔐 <strong>Login Admin:</strong></p>
        <p>URL&nbsp;&nbsp;&nbsp;&nbsp;: <a href="/vpr-secure-panel-8x">/vpr-secure-panel-8x</a></p>
        <p>Username: <strong>${newUsername}</strong></p>
        <p>Password: <strong>${newPassword}</strong></p>
      </div>
      <p style="color:rgba(148,163,184,.5);font-size:11px;">⚠️ Setelah berhasil login, HAPUS SETUP_SECRET dari env Vercel!</p>
      </body></html>
    `);
  } catch (err) {
    res.status(500).send(`❌ Error: ${err.message}`);
  }
});

// ══════════════════════════════════════════════════════════════════
// FIX BUG "Leaderboard Top Pembelian": sebelumnya 3 tempat berbeda
// (homepage, /leaderboard, /api/leaderboard) masing-masing menghitung
// leaderboard sendiri-sendiri dengan filter `t.status === 'done' && t.userId`
// SAJA. Filter itu ikut menghitung transaksi yang BUKAN pembelian produk:
//   - type 'deposit'      -> top up saldo reseller
//   - type 'reseller'     -> upgrade akun jadi reseller
//   - type 'gacha'        -> main arcade (TIDAK PUNYA field `price` sama
//                            sekali -> totalSpent += undefined -> NaN,
//                            jadi user yang pernah gacha nongol dengan
//                            "Rp NaN" di podium/list)
//   - type 'adjustment' / 'coin-adjustment' -> saldo/koin dikasih manual
//                            oleh admin, bukan hasil belanja user
// Akibatnya ranking "top pembeli" ke-inflate oleh aktivitas yang bukan
// belanja, dan beberapa user tampil dengan total belanja rusak (NaN).
// Pembeda paling stabil untuk "ini transaksi pembelian produk beneran":
// field `productId` HANYA diisi di 2 alur checkout produk (QRIS & saldo
// wallet) -- lihat transactions.push() untuk deposit/reseller/gacha/
// adjustment, tidak satupun yang set productId. Helper ini dipakai di
// ketiga tempat supaya logikanya konsisten & gampang dirawat satu pintu.
function computeLeaderboard(transactions, users, limit = null, opts = {}) {
  // opts.monthly = true -> hanya transaksi bulan berjalan (zona WIB), seperti leaderboard Thanhub
  let from = 0, to = Infinity;
  if (opts.monthly) { const r = lbMonthRange(); from = r.start; to = r.end; }
  const userStats = {};
  transactions.forEach(t => {
    if (t.status === 'done' && t.userId && t.productId) {
      if (opts.monthly) {
        const at = Date.parse(t.paidAt || t.createdAt || '') || 0;
        if (at < from || at >= to) return;
      }
      if (!userStats[t.userId]) userStats[t.userId] = { userId: t.userId, totalTransactions: 0, totalSpent: 0, totalQty: 0 };
      userStats[t.userId].totalTransactions++;
      userStats[t.userId].totalQty += Math.max(1, parseInt(t.qty) || 1);
      userStats[t.userId].totalSpent += (Number(t.price) || 0);
    }
  });
  const entries = Object.values(userStats).map(stat => {
    const u = users.find(u => u.id === stat.userId);
    return {
      userId: stat.userId,
      username: u?.username || 'User',
      handle: lbMaskHandle(u?.username || 'user'),
      photo: u?.photo || null,
      isReseller: !!(u && u.is_reseller),
      totalTransactions: stat.totalTransactions,
      totalQty: stat.totalQty,
      totalSpent: stat.totalSpent
    };
  });
  if (opts.monthly) entries.sort((a, b) => b.totalSpent - a.totalSpent || b.totalQty - a.totalQty);
  else entries.sort((a, b) => b.totalTransactions - a.totalTransactions || b.totalSpent - a.totalSpent);
  entries.forEach((item, i) => { item.rank = i + 1; });
  return limit ? entries.slice(0, limit) : entries;
}
// Awal & akhir bulan berjalan (WIB) dalam ms.
function lbMonthRange(now = Date.now()) {
  const W = 7 * 3600 * 1000, d = new Date(now + W), y = d.getUTCFullYear(), m = d.getUTCMonth();
  return { start: Date.UTC(y, m, 1) - W, end: Date.UTC(y, m + 1, 1) - W };
}
// "@dhan****do": tidak membuka identitas pembeli.
function lbMaskHandle(name) {
  const l = String(name || '').replace(/[^a-z0-9]/gi, '') || 'user';
  if (l.length <= 6) return '@' + l.slice(0, 2) + '****';
  return '@' + l.slice(0, 4) + '****' + l.slice(-2);
}

// Perbandingan secret constant-time (hindari timing attack pada ?secret=).
const safeSecretEq = (provided, expected) => {
  if (!provided || !expected) return false;
  const h = (v) => require('crypto').createHash('sha256').update(String(v)).digest();
  return require('crypto').timingSafeEqual(h(provided), h(expected));
};

// ── SECURITY: sanitizer produk untuk semua halaman/respons publik ──
// product.keys = stok license key asli. Objek produk mentah TIDAK BOLEH
// masuk template/JSON publik (cukup 1 JSON.stringify/<%- product %> yang
// salah dan semua key bocor ke browser). Yang dikirim ke view cuma jumlah.
const toPublicProduct = (p) => {
  const { keys, resellerItemId, ...rest } = p || {};
  const list = Array.isArray(keys) ? keys : [];
  const taggedKeyCounts = {};
  let genericKeyCount = 0;
  for (const k of list) {
    const t = parseKeyTag(k);
    if (t.days !== null) { const kk = `${t.days}:${t.unit}`; taggedKeyCounts[kk] = (taggedKeyCounts[kk] || 0) + 1; }
    else genericKeyCount++;
  }
  if (Array.isArray(rest.pricingOptions)) {
    rest.pricingOptions = rest.pricingOptions.map(({ resellerItemId: _r, ...o }) => o);
  }
  return { ...rest, flash: activeFlash(p), keyCount: list.length, taggedKeyCounts, genericKeyCount };
};

// Opsi "kelompokkan per kategori": urutan kategori ikut Admin > Kategori, urutan produk di dalam kategori ikut posisi produk.
const sortByCategoryOrder = (list, settings) => {
  if (!settings || !settings.groupByCategory) return list;
  const idx = {}; (settings.categories || []).forEach((c, i) => { idx[c] = i; });
  const rank = (p) => (p.category in idx ? idx[p.category] : 9999);
  return list.map((p, i) => [p, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
};

app.get('/', async (req, res) => {
  // FIX (egress): homepage dipanggil SEMUA visitor termasuk bot/crawler tanpa
  // rate limit. readFresh() bypass cache dan selalu hit Supabase — di traffic
  // reguler ini jadi penyumbang cached egress terbesar. readSmart() pakai
  // cache 8 detik dulu, cukup segar untuk listing produk publik.
  const products = (await readSmart('products.json')).filter(p => p.status === 'active');

  // Hemat resource: leaderboard/testimoni/rating tidak dipakai lagi di beranda (UI baru),
  // jadi tidak dibaca/dihitung di sini.
  const leaderboardEntries = [], testimonialsForHome = [], avgRating = '4.9', ratingCounts = {1:0,2:0,3:0,4:0,5:0}, totalSold = 0;
  // Pakai res.locals.settings yang sudah di-fetch oleh middleware (readFresh fallback)
  const settings = res.locals.settings || readDB('settings.json');
  const user = res.locals.user || getSessionUser(req);

  // Popular products: if admin configured popularProductIds, use those; else show all products
  const popularProductIds = settings.popularProductIds || [];
  let popularProducts;
  if (popularProductIds.length > 0) {
    popularProducts = products.filter(p => popularProductIds.includes(p.id));
    // Append any active products not in the popular list
    const remaining = products.filter(p => !popularProductIds.includes(p.id));
    popularProducts = [...popularProducts, ...remaining];
  } else {
    popularProducts = [...products].sort((a, b) => (b.sold || 0) - (a.sold || 0));
  }

  // SECURITY: strip keys sebelum dikirim ke view — home.ejs embed popularProducts
  // ke dalam <script> via JSON.stringify, jadi keys harus dihapus dari sini.
  // stockCount dianggap unlimited HANYA untuk varian GhostSeller (auto
  // restock beneran). vipibmstore ('auto') sudah dicabut total -- kalau ada
  // data lama yang masih ke-tag stockMode/stockSource 'auto', itu SENGAJA
  // tidak lagi dianggap unlimited di sini (dulu ini penyebab produk yang
  // sebenarnya sudah rusak/tanpa kredensial tetap kelihatan "tersedia" di
  // toko, customer bayar, baru ketauan gagal pas checkout).
  //
  // PAKAI 999999 (bukan Infinity!): nilai ini dikirim ke browser lewat
  // JSON.stringify(popularProducts) di <script> home.ejs. JSON tidak kenal
  // Infinity -- JSON.stringify(Infinity) === "null" -- jadi kalau dipaksa
  // Infinity di sini, begitu sampai di browser jadi stockCount:null, lalu
  // `!(null>0)` = true = dianggap HABIS. Ini bug nyata yang bikin carousel
  // "Produk Populer" SELALU nampilin "Habis" untuk produk unlimited-stock,
  // dari dulu (termasuk pas masih vipibmstore) sampai ketauan baru sekarang.
  const UNLIMITED_STOCK_SENTINEL = 999999;
  // Payload ke browser cukup id+nama 12 produk (untuk notifikasi pembelian), jauh lebih ringan.
  const popularProductsSafe = popularProducts.slice(0, 12).map(p => ({ id: p.id, name: p.name }));

  // Batasi grid "SEMUA PRODUK" di halaman utama supaya tidak lag kalau
  // produk sudah banyak (ratusan+) — server cuma kirim N produk pertama ke
  // view, sisanya baru dimuat kalau user buka /produk (lihat semua produk).
  // N-nya bisa diatur admin lewat settings.homeProductsLimit.
  const homeProductsLimit = parseInt(settings.homeProductsLimit) || 10;
  const totalActiveProducts = products.length;
  const productsForHome = sortByCategoryOrder(products, settings).slice(0, homeProductsLimit).map(toPublicProduct);

  res.render('pages/home', {
    products: productsForHome,
    totalActiveProducts,
    homeProductsLimit,
    popularProducts: popularProductsSafe,
    settings,
    user,
    categories: settings.categories || [],
    categoryLabels: settings.categoryLabels || {},
    resellerSettings: {
      enabled: settings.resellerEnabled !== false,
      price: settings.resellerPrice || 50000,
      discount: settings.resellerDiscount || 20
    },
    leaderboardEntries,
    testimonialsForHome,
    avgRating,
    ratingCounts,
    totalSold
  });
});

// ── HALAMAN "LIHAT SEMUA PRODUK" ──
// Terpisah dari halaman utama supaya halaman utama tetap ringan (cuma kirim
// homeProductsLimit produk pertama). Di sini semua produk aktif ditampilkan
// dengan pagination server-side, jadi tetap ringan walau produk ratusan.
app.get('/produk', async (req, res) => {
  const settings = res.locals.settings || readDB('settings.json');
  // FIX (egress): sama seperti homepage — listing publik, pakai cache dulu.
  let allProducts = (await readSmart('products.json')).filter(p => p.status === 'active');

  const category = (req.query.category || '').trim();
  if (category && category !== 'all') {
    allProducts = allProducts.filter(p => p.category === category);
  }

  const pageSize = parseInt(settings.homeProductsLimit) || 10;
  const totalProducts = allProducts.length;
  const totalPages = Math.max(1, Math.ceil(totalProducts / pageSize));
  let page = parseInt(req.query.page) || 1;
  if (page < 1) page = 1;
  if (page > totalPages) page = totalPages;

  allProducts = sortByCategoryOrder(allProducts, settings);
  const startIdx = (page - 1) * pageSize;
  const productsPage = allProducts.slice(startIdx, startIdx + pageSize).map(toPublicProduct);
  const user = res.locals.user || getSessionUser(req);

  res.render('pages/produk', {
    products: productsPage,
    settings,
    user,
    categories: settings.categories || [],
    categoryLabels: settings.categoryLabels || {},
    activeCategory: category || 'all',
    page,
    totalPages,
    totalProducts,
    pageSize
  });
});

// Auth routes
app.get('/login', (req, res) => {
  if (req.session?.userId) return res.redirect('/');
  res.render('pages/login', {
    error: null,
    redirect: req.query.redirect || '/',
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
  });
});

app.post('/login', async (req, res) => {
  const ip = req.ip;
  const { blocked, wait } = checkLoginBlocked(ip);
  if (blocked) {
    return res.render('pages/login', {
      error: `Terlalu banyak percobaan login. Coba lagi dalam ${wait} menit.`,
      redirect: req.body.redirect || '/',
      turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
    });
  }

  // ── Verifikasi Cloudflare Turnstile ─────────────────────────────────────
  if (process.env.TURNSTILE_SECRET_KEY) {
    const token = req.body['cf-turnstile-response'];
    if (!token) {
      return res.render('pages/login', {
        error: 'Verifikasi keamanan diperlukan. Mohon selesaikan captcha.',
        redirect: req.body.redirect || '/',
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
      });
    }
    const valid = await verifyTurnstile(token);
    if (!valid) {
      return res.render('pages/login', {
        error: 'Verifikasi keamanan gagal. Coba lagi.',
        redirect: req.body.redirect || '/',
        turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
      });
    }
  }
  // ────────────────────────────────────────────────────────────────────────

  const { username, password } = req.body;
  const settings = readDB('settings.json');

  // Admin login diblokir dari /login — gunakan halaman khusus
  if (username === settings.adminUsername) {
    recordLoginFail(ip);
    return res.render('pages/login', {
      error: 'Username atau password salah.',
      redirect: req.body.redirect || '/',
      turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
    });
  }

  // Check user
  const users = readDB('users.json');
  const user = users.find(u => u.username === username);

  if (user && await bcrypt.compare(password, user.password)) {
    clearLoginFail(ip);
    req.session.userId = user.id;
    req.session.isAdmin = (user.role === 'admin');
    return res.redirect(req.body.redirect || (req.session.isAdmin ? '/admin' : '/'));
  }

  recordLoginFail(ip);
  const remaining = LOGIN_MAX_FAIL - (loginFailMap.get(ip)?.count || 0);
  const errMsg = remaining > 0
    ? `Username atau password salah. Sisa percobaan: ${remaining}`
    : `Terlalu banyak percobaan login. Coba lagi dalam 15 menit.`;
  res.render('pages/login', {
    error: errMsg,
    redirect: req.body.redirect || '/',
    turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null,
  });
});

app.get('/register', (req, res) => {
  if (req.session?.userId) return res.redirect('/');
  res.render('pages/register', { error: null });
});

app.post('/register', async (req, res) => {
  const { username, password, confirmPassword, wa } = req.body;

  if (!username || !password || !wa) {
    return res.render('pages/register', { error: 'Semua field wajib diisi' });
  }

  if (confirmPassword && password !== confirmPassword) {
    return res.render('pages/register', { error: 'Konfirmasi password tidak cocok' });
  }

  if (username === 'Abdurahman Mulvi') {
    return res.render('pages/register', { error: 'Username tidak diizinkan' });
  }

  // FIX KEAMANAN: sebelumnya username TIDAK divalidasi sama sekali --
  // user bisa daftar pakai username berisi tanda kutip/tag HTML, misalnya
  // x'); alert(document.cookie); //  atau  <script>...</script>. Username
  // itu lalu ditempel APA ADANYA di banyak tombol onclick="...('...')" di
  // panel admin (toggleReseller, adjustBalance, deleteUser -- lihat
  // views/pages/admin.ejs) dan di beberapa tempat lain tanpa di-escape.
  // Kalau username-nya berisi tanda kutip/kode, itu bisa memutus syntax
  // JS di tombol tersebut atau -- lebih parah -- nyuntik & menjalankan
  // JavaScript sendiri di browser ADMIN begitu admin buka tab Users.
  // Dibatasi ke huruf/angka/spasi/underscore/dash/titik supaya nggak ada
  // karakter yang bisa memutus HTML attribute atau syntax JS.
  if (!/^[a-zA-Z0-9 _.-]{3,32}$/.test(username)) {
    return res.render('pages/register', { error: 'Username hanya boleh huruf, angka, spasi, titik, underscore (_), atau strip (-), panjang 3-32 karakter' });
  }

  const users = readDB('users.json');

  if (users.find(u => u.username === username)) {
    return res.render('pages/register', { error: 'Username sudah digunakan' });
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  const newUser = {
    id: uuidv4(),
    username,
    password: hashedPassword,
    wa,
    photo: null,
    balance: 0,
    createdAt: new Date().toISOString()
  };
  newUser.refCode = genRefCode(users);
  attachReferrer(newUser, req, users, readDB('settings.json'));

  users.push(newUser);
  await writeDB('users.json', users);

  req.session.userId = newUser.id;
  req.session.isAdmin = false;

  res.redirect('/');
});

// ── GOOGLE LOGIN (OAuth 2.0 authorization code, tanpa dependency tambahan) ──
// Kredensial: env GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, atau diisi di admin
// (settings.googleAuth). Redirect URI yang didaftarkan di Google Cloud Console:
//   https://DOMAIN-KAMU/auth/google/callback
function googleAuthCfg(settings) {
  const g = (settings && settings.googleAuth) || {};
  return {
    clientId: String(process.env.GOOGLE_CLIENT_ID || g.clientId || '').trim(),
    clientSecret: String(process.env.GOOGLE_CLIENT_SECRET || g.clientSecret || '').trim()
  };
}
function googleAuthConfigured(settings) {
  const c = googleAuthCfg(settings);
  return Boolean(c.clientId && c.clientSecret);
}
function googleRedirectUri(req) {
  if (process.env.GOOGLE_REDIRECT_URI) return process.env.GOOGLE_REDIRECT_URI;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
  return `${proto}://${host}/auth/google/callback`;
}
const safeLocalPath = (p) => (typeof p === 'string' && /^\/(?!\/)[^\r\n\\]*$/.test(p)) ? p : '/';

app.get('/auth/google', async (req, res) => {
  const settings = res.locals.settings || readDB('settings.json');
  if (!googleAuthConfigured(settings)) return res.redirect('/login');
  const state = crypto.randomBytes(16).toString('hex');
  req.session.gState = state;
  req.session.gRedirect = safeLocalPath(req.query.redirect);
  const q = new URLSearchParams({
    client_id: googleAuthCfg(settings).clientId,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state,
    prompt: 'select_account'
  });
  res.redirect('https://accounts.google.com/o/oauth2/v2/auth?' + q.toString());
});

app.get('/auth/google/callback', async (req, res) => {
  const fail = (msg) => res.render('pages/login', { error: msg, redirect: '/', turnstileSiteKey: process.env.TURNSTILE_SITE_KEY || null });
  try {
    const settings = await readFresh('settings.json');
    const cfg = googleAuthCfg(settings);
    const { code, state, error } = req.query;
    const expected = req.session && req.session.gState;
    const back = safeLocalPath(req.session && req.session.gRedirect);
    if (req.session) { req.session.gState = null; req.session.gRedirect = null; }
    if (error) return fail('Login Google dibatalkan.');
    if (!cfg.clientId || !cfg.clientSecret) return fail('Login Google belum diaktifkan.');
    if (!code || !state || !expected || state !== expected) return fail('Sesi login Google tidak valid. Coba lagi.');

    const tokRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code), client_id: cfg.clientId, client_secret: cfg.clientSecret,
        redirect_uri: googleRedirectUri(req), grant_type: 'authorization_code'
      }).toString(),
      signal: AbortSignal.timeout(10000)
    });
    const tok = await tokRes.json().catch(() => ({}));
    if (!tokRes.ok || !tok.access_token) {
      console.error('[google-auth] token gagal:', tok.error, tok.error_description);
      return fail('Login Google gagal. Coba lagi.');
    }
    const infoRes = await fetch('https://openidconnect.googleapis.com/v1/userinfo', {
      headers: { Authorization: 'Bearer ' + tok.access_token }, signal: AbortSignal.timeout(10000)
    });
    const info = await infoRes.json().catch(() => ({}));
    if (!infoRes.ok || !info.sub || !info.email) return fail('Gagal membaca data akun Google.');
    if (info.email_verified === false) return fail('Email Google belum terverifikasi.');

    const email = String(info.email).toLowerCase();
    const users = await readFresh('users.json');
    let user = users.find(u => u.googleSub === info.sub) || users.find(u => u.email && String(u.email).toLowerCase() === email);
    if (user && user.role === 'admin') return fail('Akun ini tidak bisa login lewat Google.');
    if (user) {
      let dirty = false;
      if (!user.googleSub) { user.googleSub = info.sub; dirty = true; }
      if (!user.email) { user.email = email; dirty = true; }
      if (dirty) await writeDB('users.json', users);
    } else {
      // username unik dari nama Google / bagian depan email (sesuai aturan /register)
      let base = String(info.name || email.split('@')[0]).replace(/[^a-zA-Z0-9 _.-]/g, '').trim().slice(0, 26);
      if (base.length < 3) base = (email.split('@')[0].replace(/[^a-zA-Z0-9_.-]/g, '') + 'user').slice(0, 26);
      let username = base, n = 0;
      const taken = (nm) => users.some(u => u.username === nm) || nm === settings.adminUsername;
      while (taken(username)) { n++; username = base.slice(0, 26) + (Math.floor(Math.random() * 9000) + 1000); if (n > 20) break; }
      user = {
        id: uuidv4(), username, email, googleSub: info.sub,
        password: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10),
        wa: '', photo: null, balance: 0, createdAt: new Date().toISOString()
      };
      user.refCode = genRefCode(users);
      attachReferrer(user, req, users, settings);
      users.push(user);
      await writeDB('users.json', users);
    }
    req.session.userId = user.id;
    req.session.isAdmin = false;
    res.redirect(back);
  } catch (e) {
    console.error('[google-auth] error:', e.message);
    fail('Login Google gagal. Coba lagi.');
  }
});

app.post('/admin/settings/google-auth', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = settings.googleAuth || {};
    const { clientId, clientSecret } = req.body;
    settings.googleAuth = {
      clientId: clientId !== undefined ? String(clientId).trim() : (old.clientId || ''),
      clientSecret: (clientSecret !== undefined && String(clientSecret).trim() !== '') ? String(clientSecret).trim() : (old.clientSecret || '')
    };
    await writeDB('settings.json', settings);
    res.json({ success: true, message: 'Pengaturan Google Login disimpan.', enabled: googleAuthConfigured(settings), redirectUri: googleRedirectUri(req) });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.get('/logout', async (req, res) => {
  if (req.session?.isAdmin && req.session?.adminSessionId) {
    await releaseAdminLock(req.session.adminSessionId);
  }
  req.session = null;
  res.redirect('/');
});

// ══ RyanStore: ADMIN SECRET LOGIN GATE (hidden from public) ══
app.get('/vpr-secure-panel-8x', (req, res) => {
  if (req.session?.isAdmin) return res.redirect('/admin');
  const kicked = req.query.kicked === '1';
  res.render('pages/admin-login', {
    error: kicked ? 'Anda logout otomatis karena ada login admin dari perangkat lain.' : null,
    lockedInfo: null,
    username: ''
  });
});

app.post('/vpr-secure-panel-8x', async (req, res) => {
  const ip = req.ip;
  const { blocked, wait } = checkLoginBlocked(ip);
  if (blocked) {
    return res.render('pages/admin-login', {
      error: `Terlalu banyak percobaan. Coba lagi dalam ${wait} menit.`,
      lockedInfo: null, username: ''
    });
  }
  const { username, password, forceTakeover } = req.body;

  // ── FIX: readFresh() ambil langsung dari Supabase, bypass cache ──
  // Ini penting karena di Vercel tiap instance punya cache kosong
  const settings = await db.readFresh('settings.json');

  if (!settings || !settings.adminUsername || !settings.adminPassword) {
    return res.render('pages/admin-login', {
      error: 'Konfigurasi admin belum tersedia. Coba beberapa saat lagi.',
      lockedInfo: null, username: ''
    });
  }

  if (username === settings.adminUsername) {
    const match = await bcrypt.compare(password, settings.adminPassword).catch(() => false);
    if (match) {
      // ── Single-Device Lock (opsional): cek apakah panel sedang dipakai ──
      // device lain. Hanya aktif kalau admin nyalakan toggle di Settings;
      // default-nya mati, jadi admin boleh login di banyak perangkat sekaligus.
      const singleDeviceMode = settings?.singleDeviceAdminLogin === true;
      if (singleDeviceMode) {
        const currentLock = await db.readFresh('admin-lock.json');
        if (isLockActive(currentLock) && forceTakeover !== '1') {
          const minutesAgo = Math.max(1, Math.round((Date.now() - new Date(currentLock.lastSeen).getTime()) / 60000));
          return res.render('pages/admin-login', {
            error: null,
            username,
            lockedInfo: {
              device: currentLock.device || 'Perangkat tidak diketahui',
              minutesAgo
            }
          });
        }
      }
      clearLoginFail(ip);
      req.session.userId = 'admin';
      req.session.isAdmin = true;
      req.session.adminSessionId = singleDeviceMode ? await acquireAdminLock(req) : null;
      return res.redirect('/admin');
    }
  }
  recordLoginFail(ip);
  const remaining = LOGIN_MAX_FAIL - (loginFailMap.get(ip)?.count || 0);
  res.render('pages/admin-login', {
    error: remaining > 0
      ? `Username atau password salah. Sisa percobaan: ${remaining}`
      : 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.',
    lockedInfo: null, username: ''
  });
});


// ── Peringatan saldo provider (admin) ──
let _balCache = { at: 0, data: null };
app.get('/admin/provider-balances', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const cfg = settings.balanceAlert || {};
    const threshold = Number.isFinite(Number(cfg.threshold)) ? Number(cfg.threshold) : 50000;
    let providers;
    if (_balCache.data && Date.now() - _balCache.at < 30000 && req.query.refresh !== '1') providers = _balCache.data;
    else {
      providers = [];
      if (vipBestModsApi.isConfigured(settings)) {
        const r = await vipBestModsApi.getBalance(settings);
        const d = r.data;
        const n = r.success ? Number(d && typeof d === 'object' ? (d.balance ?? d.available_balance ?? d.saldo) : d) : null;
        providers.push({ key: 'vipbestmods', label: 'VIPBestMods', balance: Number.isFinite(n) ? n : null, error: r.success ? null : `${r.code}: ${String(r.message || '').slice(0, 80)}` });
      }
      if (thanhubApi.isConfigured(settings)) {
        const r = await thanhubApi.getBalance(settings);
        const n = r.success ? Number(r.data && r.data.balance) : null;
        providers.push({ key: 'thanhub', label: 'Thanhub', balance: Number.isFinite(n) ? n : null, error: r.success ? null : `${r.code}: ${String(r.message || '').slice(0, 80)}` });
      }
      if (dripApi.isConfigured(settings)) {
        const r = await dripApi.getBalance(settings);
        const n = r.success ? Number(r.data && r.data.balance) : null;
        providers.push({ key: 'drip', label: 'Drip', unit: 'usd', balance: Number.isFinite(n) ? n : null, error: r.success ? null : `${r.code}: ${String(r.message || '').slice(0, 80)}` });
      }
      _balCache = { at: Date.now(), data: providers };
    }
    const rows = await readFresh('restocknotify.json');
    res.json({
      success: true,
      enabled: cfg.enabled !== false,
      threshold,
      fonnte: !!settings.fonnteToken,
      pendingRestock: (Array.isArray(rows) ? rows : []).filter(r => !r.notifiedAt).length,
      thresholdUsd: Number.isFinite(Number(cfg.thresholdUsd)) ? Number(cfg.thresholdUsd) : 3,
      providers: providers.map(p => ({ ...p, low: p.balance !== null && p.balance <= (p.unit === 'usd' ? (Number.isFinite(Number(cfg.thresholdUsd)) ? Number(cfg.thresholdUsd) : 3) : threshold) }))
    });
  } catch (e) { res.json({ success: false, message: e.message }); }
});
app.post('/admin/settings/balance-alert', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const t = parseInt(req.body.threshold);
    if (!Number.isFinite(t) || t < 0) return res.json({ success: false, message: 'Batas saldo tidak valid.' });
    const tu = parseFloat(req.body.thresholdUsd);
    settings.balanceAlert = { enabled: req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === 'on', threshold: t, thresholdUsd: (Number.isFinite(tu) && tu >= 0) ? tu : (Number.isFinite(Number(settings.balanceAlert?.thresholdUsd)) ? Number(settings.balanceAlert.thresholdUsd) : 3) };
    await writeDB('settings.json', settings);
    _balCache = { at: 0, data: null };
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// ── Notif stok kembali (pembeli titip nomor WA di varian yang habis) ──
app.post('/api/restock-notify', requireAuth, async (req, res) => {
  try {
    const { productId, idx } = req.body;
    const wa = normalizeWa(req.body.wa);
    if (!wa) return res.json({ success: false, message: 'Nomor WhatsApp tidak valid.' });
    const products = await readSmart('products.json');
    const product = products.find(p => p.id === productId && p.status === 'active');
    if (!product) return res.json({ success: false, message: 'Produk tidak ditemukan.' });
    const i = parseInt(idx);
    const po = Array.isArray(product.pricingOptions) ? product.pricingOptions[i] : null;
    const item = Array.isArray(product.items) ? product.items[i] : null;
    let days, unit, label;
    if (po) { days = po.days; unit = unitOf(po); label = item ? item.l : `${po.days} ${unit}`; }
    else if (item) { const pl = parseItemLabel(item.l); days = pl.days; unit = pl.unit; label = item.l; }
    else return res.json({ success: false, message: 'Varian tidak ditemukan.' });
    const rowsAll = await readFresh('restocknotify.json');
    const rows = Array.isArray(rowsAll) ? rowsAll : [];
    if (rows.some(r => r.wa === wa && r.productId === productId && r.days === days && r.unit === unit && !r.notifiedAt)) {
      return res.json({ success: true, message: 'Sudah tercatat. Kami kabari lewat WhatsApp begitu stok tersedia.' });
    }
    if (rows.filter(r => r.userId === req.session.userId && !r.notifiedAt).length >= 10) {
      return res.json({ success: false, message: 'Batas 10 permintaan menunggu tercapai.' });
    }
    const proto = (req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
    const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim();
    rows.push({
      id: uuidv4(), userId: req.session.userId, productId, productName: product.name,
      days, unit, label, wa, origin: `${proto}://${host}`,
      createdAt: new Date().toISOString(), notifiedAt: null
    });
    await writeDB('restocknotify.json', rows.slice(-3000));
    res.json({ success: true, message: 'Siap! Kami kabari lewat WhatsApp begitu stok tersedia.' });
  } catch (e) { res.json({ success: false, message: 'Gagal menyimpan permintaan.' }); }
});

// ── RESET KEY ──
// Pembeli minta reset key (HWID dll) yang DIA BELI di toko ini. Provider
// belum punya API reset, jadi permintaan masuk antrian dan diproses admin
// (tombol Selesai / Tolak di tab "Reset Key"). Key yang tidak ada di riwayat
// pembelian akun yang login langsung ditolak ("tidak dijual di situs ini").
const NON_PRODUCT_TX = ['deposit', 'reseller', 'gacha', 'adjustment'];
const wibDay = () => new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
function resetQuota(rows, userId, settings) {
  const limit = Math.max(1, parseInt(settings.resetKeyDailyLimit) || 2);
  const today = wibDay();
  const used = rows.filter(r => r.userId === userId && r.day === today && r.status !== 'rejected').length;
  return { limit, used, left: Math.max(0, limit - used) };
}
function userBoughtKeys(transactions, userId) {
  const out = [];
  for (const t of transactions) {
    if (t.userId !== userId || t.status !== 'done' || !t.key || NON_PRODUCT_TX.includes(t.type)) continue;
    String(t.key).split(/[\s,;\n]+/).filter(Boolean).forEach(k => out.push({ key: k, productName: t.productName || '-', code: t.code || '', at: t.createdAt }));
  }
  return out;
}

// ═══════════════════════════════════════════════════════════════
// FITUR: Key Saya · Flash Sale · Referral · Status Layanan
// ═══════════════════════════════════════════════════════════════

// ── Flash sale ──
// product.flash = { enabled, percent (1-90), endsAt (ISO) }. Aktif selama belum lewat endsAt.
function activeFlash(p) {
  const f = p && p.flash;
  if (!f || !f.enabled) return null;
  const pct = parseInt(f.percent, 10);
  const end = Date.parse(f.endsAt);
  if (!(pct >= 1 && pct <= 90) || !Number.isFinite(end) || end <= Date.now()) return null;
  return { percent: pct, endsAt: new Date(end).toISOString() };
}
function flashPriceOf(p, price) {
  const f = activeFlash(p);
  return f ? Math.max(0, Math.round(Number(price) * (100 - f.percent) / 100)) : null;
}

// ── Referral ──
const refCfg = (settings) => {
  const c = (settings && settings.referral) || {};
  return {
    enabled: c.enabled === true,
    bonus: Math.max(0, parseInt(c.bonus, 10) || 2000),
    minPurchase: Math.max(0, parseInt(c.minPurchase, 10) || 0)
  };
};
function genRefCode(users) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let n = 0; n < 30; n++) {
    let c = '';
    for (let i = 0; i < 6; i++) c += chars[crypto.randomInt(chars.length)];
    if (!users.some(u => u.refCode === c)) return c;
  }
  return crypto.randomBytes(4).toString('hex').toUpperCase();
}
// Dipanggil saat membuat user baru: kalau session membawa kode referral valid, simpan referredBy.
function attachReferrer(newUser, req, users, settings) {
  try {
    if (!refCfg(settings).enabled) return;
    const code = String(req.session?.ref || '').toUpperCase();
    if (!/^[A-Z0-9]{4,12}$/.test(code)) return;
    const owner = users.find(u => u.refCode === code);
    if (owner && owner.id !== newUser.id) newUser.referredBy = owner.id;
  } catch (e) { /* abaikan */ }
}
// Setelah pembelian produk sukses: bonus ke pengajak, sekali per user yang diajak.
async function awardReferral(buyerId, amount) {
  try {
    const settings = await readSmart('settings.json');
    const cfg = refCfg(settings);
    if (!cfg.enabled || !buyerId) return;
    if (Number(amount) < cfg.minPurchase) return;
    const users = await readFresh('users.json');
    const buyer = users.find(u => u.id === buyerId);
    if (!buyer || !buyer.referredBy || buyer.referralRewarded) return;
    const owner = users.find(u => u.id === buyer.referredBy);
    buyer.referralRewarded = true;
    if (owner && cfg.bonus > 0) {
      owner.balance = (owner.balance || 0) + cfg.bonus;
      owner.refEarned = (owner.refEarned || 0) + cfg.bonus;
    }
    await writeDB('users.json', users);
  } catch (e) { console.error('[referral]', e.message); }
}

app.get('/referral', requireAuth, async (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  const settings = res.locals.settings || readDB('settings.json');
  let users = await readFresh('users.json');
  const me = users.find(u => u.id === req.session.userId);
  if (!me) return res.redirect('/login');
  if (!me.refCode) { me.refCode = genRefCode(users); await writeDB('users.json', users); }
  const invited = users.filter(u => u.referredBy === me.id);
  const base = (process.env.SITE_URL || ('https://' + req.get('host'))).replace(/\/$/, '');
  res.render('pages/referral', {
    settings, user: res.locals.user || me,
    cfg: refCfg(settings),
    code: me.refCode,
    link: base + '/register?ref=' + me.refCode,
    earned: me.refEarned || 0,
    invited: invited.map(u => ({ name: u.username.slice(0, 2) + '***' + u.username.slice(-1), rewarded: !!u.referralRewarded, at: u.createdAt })).reverse().slice(0, 30),
    invitedCount: invited.length
  });
});

app.post('/admin/settings/referral', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const bonus = parseInt(req.body.bonus, 10), minPurchase = parseInt(req.body.minPurchase, 10);
    settings.referral = {
      enabled: req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === 'on',
      bonus: Number.isFinite(bonus) && bonus >= 0 ? bonus : 2000,
      minPurchase: Number.isFinite(minPurchase) && minPurchase >= 0 ? minPurchase : 0
    };
    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// ── Key Saya ──
app.get('/key-saya', requireAuth, async (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  const transactions = await readFresh('transactions.json');
  const orders = transactions
    .filter(t => t.userId === req.session.userId && t.status === 'done' && t.key && !NON_PRODUCT_TX.includes(t.type))
    .map(t => ({
      code: t.code || '', productName: t.productName || '-', duration: t.duration || '',
      keys: String(t.key).split(/[\s,;\n]+/).filter(Boolean),
      at: t.createdAt || t.paidAt || '', time: t.time || '', partial: !!t.partial
    }))
    .reverse().slice(0, 100);
  res.render('pages/key-saya', { settings: res.locals.settings || readDB('settings.json'), user: res.locals.user || getSessionUser(req), orders });
});

// ── Status layanan (publik) ──
let _statusCache = { at: 0, data: null };
async function buildStatusData() {
  const [products, settings] = await Promise.all([readSmart('products.json'), readSmart('settings.json')]);
  const rows = [];
  for (const p of products.filter(x => x.status === 'active')) {
    const opts = Array.isArray(p.pricingOptions) ? p.pricingOptions : [];
    const out = await providerAvailability(p, settings);
    const keys = p.keys || [];
    const generic = keys.filter(k => !String(k).includes(':')).length;
    const variants = opts.map((o, i) => {
      const unit = unitOf(o);
      let st = 'normal';
      if (isAutoStockSource(o.stockSource)) { if (out[i]) st = 'habis'; }
      else {
        const tagged = keys.filter(k => { const t = parseKeyTag(k); return t.days === o.days && t.unit === unit; }).length;
        if (tagged + generic === 0) st = 'habis';
      }
      return { label: o.days + ' ' + ({ hari: 'Hari', jam: 'Jam', menit: 'Menit' }[unit] || 'Hari'), status: st };
    });
    let overall = (p.operationalStatus === 'offline') ? 'offline' : 'normal';
    if (overall === 'normal' && variants.length && variants.every(v => v.status === 'habis')) overall = 'habis';
    else if (overall === 'normal' && variants.some(v => v.status === 'habis')) overall = 'sebagian';
    rows.push({ id: p.id, name: p.name, image: p.image || p.bannerUrl || '', category: p.category || '', overall, variants });
  }
  return rows;
}
app.get('/status', async (req, res) => {
  try {
    if (!_statusCache.data || Date.now() - _statusCache.at > 60000) {
      _statusCache = { at: Date.now(), data: await buildStatusData() };
    }
    const rows = _statusCache.data;
    const count = (k) => rows.filter(r => r.overall === k).length;
    res.render('pages/status', {
      settings: res.locals.settings || readDB('settings.json'),
      user: res.locals.user || getSessionUser(req),
      rows, summary: { normal: count('normal'), sebagian: count('sebagian'), habis: count('habis'), offline: count('offline') },
      updatedAt: _statusCache.at
    });
  } catch (e) {
    console.error('[status]', e.message);
    res.status(500).send('Gagal memuat status.');
  }
});

// ═══════════════════════════════════════════════════════════════
// RESELLER API v1 — web lain bisa jual produk toko ini secara otomatis.
// Auth: Authorization: Bearer rk_live_xxx (key per reseller, dikelola di /reseller/api).
// Envelope: sukses { data } · gagal { error: { code, message } }. Uang: Rupiah (integer).
// Order: wajib header Idempotency-Key; potong saldo reseller; harga = harga reseller.
// ═══════════════════════════════════════════════════════════════
const API_UNIT_CHAR = { hari: 'd', jam: 'h', menit: 'm' };
const API_CHAR_UNIT = { d: 'hari', h: 'jam', m: 'menit' };
const API_MAX_QTY = 20;
const apiRate = new Map(); // keyHash -> { n, reset }
const apiSku = (p, o) => `${p.id}.${o.days}${API_UNIT_CHAR[unitOf(o)] || 'd'}`;
const hashApiKey = (k) => crypto.createHash('sha256').update(String(k)).digest('hex');
const apiErr = (res, status, code, message) => res.status(status).json({ error: { code, message } });

function parseApiSku(sku) {
  const m = String(sku || '').match(/^(.+)\.(\d{1,6})([dhm])$/);
  return m ? { productId: m[1], days: parseInt(m[2], 10), unit: API_CHAR_UNIT[m[3]] } : null;
}
// Harga unit untuk reseller (aturan sama dengan /wallet/buy: harga reseller manual / diskon global, lalu flash sale kalau lebih murah).
function apiUnitPrice(product, opt, settings) {
  let price = opt.price;
  if (opt.reseller_price != null && opt.reseller_price >= 0) price = opt.reseller_price;
  else price = Math.round(price * (1 - (settings.resellerDiscount || 20) / 100));
  const fp = flashPriceOf(product, opt.price);
  return fp != null ? Math.min(price, fp) : price;
}

async function resellerApiAuth(req, res, next) {
  try {
    const settings = await readSmart('settings.json');
    if (settings.resellerApi && settings.resellerApi.enabled === false) return apiErr(res, 403, 'FORBIDDEN', 'Reseller API sedang dinonaktifkan.');
    const m = String(req.headers.authorization || '').match(/^Bearer\s+(rk_live_[a-f0-9]{48})$/);
    if (!m) return apiErr(res, 401, 'UNAUTHORIZED', 'API key tidak ada atau tidak valid.');
    const h = hashApiKey(m[1]);
    const now = Date.now();
    let r = apiRate.get(h);
    if (!r || r.reset < now) { r = { n: 0, reset: now + 60000 }; apiRate.set(h, r); }
    if (++r.n > 120) return apiErr(res, 429, 'BUSY', 'Terlalu banyak request, coba lagi sebentar.');
    if (apiRate.size > 2000) for (const [k, v] of apiRate) if (v.reset < now) apiRate.delete(k);
    const users = await readSmart('users.json');
    const u = users.find(x => x.apiKeyHash === h);
    if (!u) return apiErr(res, 401, 'UNAUTHORIZED', 'API key tidak ada atau tidak valid.');
    if (!u.is_reseller) return apiErr(res, 403, 'FORBIDDEN', 'Akun ini bukan reseller aktif.');
    req.apiUserId = u.id;
    req.apiKeyHash = h;
    next();
  } catch (e) { console.error('[api] auth:', e.message); apiErr(res, 500, 'INTERNAL', 'Terjadi gangguan sistem.'); }
}

app.get('/api/v1/me', resellerApiAuth, async (req, res) => {
  const u = (await readSmart('users.json')).find(x => x.id === req.apiUserId);
  res.json({ data: { username: u.username, role: 'RESELLER', currency: 'IDR', keyPrefix: u.apiKeyPrefix || null, rateLimitRpm: 120, maxQuantity: API_MAX_QTY } });
});

app.get('/api/v1/balance', resellerApiAuth, async (req, res) => {
  const u = (await readFresh('users.json')).find(x => x.id === req.apiUserId);
  res.json({ data: { balance: u.balance || 0, currency: 'IDR' } });
});

async function apiCatalog(settings) {
  const products = await readSmart('products.json');
  const items = [];
  for (const p of products.filter(x => x.status === 'active' && Array.isArray(x.pricingOptions) && x.pricingOptions.length)) {
    const out = await providerAvailability(p, settings);
    const offline = p.operationalStatus === 'offline';
    p.pricingOptions.forEach((o, i) => {
      const unit = unitOf(o);
      const auto = isAutoStockSource(o.stockSource);
      const stock = auto ? null : countManualKeys(p, o.days, unit);
      const inStock = !offline && (auto ? !out[i] : stock > 0);
      items.push({
        apiCode: apiSku(p, o), name: `${p.name} — ${o.days} ${({ hari: 'Hari', jam: 'Jam', menit: 'Menit' })[unit]}`,
        product: p.name, productApiCode: p.id, category: p.category || '',
        label: `${o.days} ${({ hari: 'Hari', jam: 'Jam', menit: 'Menit' })[unit]}`, days: o.days, unit,
        price: apiUnitPrice(p, o, settings), currency: 'IDR',
        stock, inStock, is_maintenance: offline
      });
    });
  }
  return items;
}
app.get('/api/v1/products', resellerApiAuth, async (req, res) => {
  try {
    const settings = await readSmart('settings.json');
    res.json({ data: { currency: 'IDR', priceTier: 'reseller', items: await apiCatalog(settings) } });
  } catch (e) { console.error('[api] products:', e.message); apiErr(res, 500, 'INTERNAL', 'Terjadi gangguan sistem.'); }
});
app.get('/api/v1/stock', resellerApiAuth, async (req, res) => {
  try {
    const settings = await readSmart('settings.json');
    const it = (await apiCatalog(settings)).find(x => x.apiCode === String(req.query.sku || ''));
    if (!it) return apiErr(res, 404, 'UNKNOWN_SKU', 'SKU tidak dikenal. Panggil GET /api/v1/products.');
    res.json({ data: { apiCode: it.apiCode, stock: it.stock, inStock: it.inStock, is_maintenance: it.is_maintenance } });
  } catch (e) { apiErr(res, 500, 'INTERNAL', 'Terjadi gangguan sistem.'); }
});

const apiOrderView = (t) => ({
  id: t.id, code: t.code, status: t.partial ? 'PARTIAL' : 'FULFILLED', sku: t.apiSku, quantity: t.qty || 1,
  price: t.price, currency: 'IDR', keys: String(t.key || '').split('\n').filter(Boolean), createdAt: t.createdAt
});

app.post('/api/v1/orders', resellerApiAuth, async (req, res) => {
  const uid = req.apiUserId;
  const idem = String(req.headers['idempotency-key'] || '').trim();
  if (!idem || idem.length > 100) return apiErr(res, 400, 'IDEMPOTENCY_REQUIRED', 'Header Idempotency-Key wajib diisi (maks 100 karakter).');
  const sku = parseApiSku(req.body && req.body.sku);
  if (!sku) return apiErr(res, 400, 'DURATION_REQUIRED', 'Isi sku dengan items[].apiCode dari GET /api/v1/products.');
  let qty = req.body.quantity === undefined ? 1 : Number(req.body.quantity);
  if (!Number.isInteger(qty) || qty < 1 || qty > API_MAX_QTY) return apiErr(res, 400, 'INVALID_QTY', `quantity harus 1-${API_MAX_QTY}.`);

  // Satu order per reseller sekaligus (lock lokal + lock atomik Supabase), mencegah double-spend.
  const lockId = 'api_' + uid;
  if (walletLocks.has(lockId)) return apiErr(res, 409, 'PURCHASE_PENDING', 'Order sebelumnya masih diproses. Ulangi dengan Idempotency-Key yang sama.');
  walletLocks.add(lockId);
  const gotLock = await db.acquireLock(lockId);
  if (!gotLock) { walletLocks.delete(lockId); return apiErr(res, 409, 'PURCHASE_PENDING', 'Order sebelumnya masih diproses. Ulangi dengan Idempotency-Key yang sama.'); }
  try {
    const idemKey = `${uid}:${idem}`;
    const txAll = await readFresh('transactions.json');
    const dup = txAll.find(t => t.apiIdem === idemKey);
    if (dup) {
      if (dup.apiSku !== req.body.sku) return apiErr(res, 422, 'IDEMPOTENCY_MISMATCH', 'Idempotency-Key ini sudah dipakai untuk SKU lain.');
      return res.json({ data: apiOrderView(dup) });
    }

    const settings = await readFresh('settings.json');
    const users = await readFresh('users.json');
    const user = users.find(u => u.id === uid);
    if (!user || !user.is_reseller) return apiErr(res, 403, 'FORBIDDEN', 'Akun ini bukan reseller aktif.');
    const products = await readFresh('products.json');
    const product = products.find(p => p.id === sku.productId && p.status === 'active');
    const opt = product && findPricingOpt(product, sku.days, sku.unit);
    if (!opt) return apiErr(res, 404, 'UNKNOWN_SKU', 'SKU tidak dikenal. Panggil GET /api/v1/products.');
    if (product.operationalStatus === 'offline') return apiErr(res, 400, 'PRODUCT_MAINTENANCE', 'Produk sedang maintenance.');

    const src = resolveStockSourceForDays(product, sku.days, sku.unit);
    if (!isAutoStockSource(src) && countManualKeys(product, sku.days, sku.unit) < qty) return apiErr(res, 409, 'BUSY', 'Stok tidak cukup.');
    if (await isVariantProviderOut(product, sku.days, sku.unit, settings)) return apiErr(res, 409, 'BUSY', 'Stok sedang habis.');

    const unit = apiUnitPrice(product, opt, settings);
    const total = unit * qty;
    const balance = user.balance || 0;
    if (balance < total) return apiErr(res, 402, 'INSUFFICIENT_BALANCE', `Saldo tidak cukup. Butuh Rp ${total.toLocaleString('id-ID')}, saldo Rp ${balance.toLocaleString('id-ID')}.`);

    const target = typeof req.body.target === 'string' ? req.body.target.slice(0, 80) : undefined;
    const keysRes = await resolveProductKeys(product, sku.days, settings, {
      selectedUnit: sku.unit, customerReference: target || user.username, target, idempotencyKey: `api-${uid}-${idem}`
    }, qty);
    if (!keysRes.keys.length) return apiErr(res, 409, 'BUSY', keysRes.error || 'Stok sedang habis.');
    const got = keysRes.keys.length;
    const charge = got < qty ? Math.round(total * got / qty) : total;

    user.balance = balance - charge;
    product.sold = (product.sold || 0) + got;
    await writeDB('users.json', users);
    await writeDB('products.json', products);
    const tx = {
      id: uuidv4(), orderId: `API-${Date.now()}`, code: generateOrderCode(),
      userId: uid, productId: product.id, productName: product.name,
      duration: buildItemLabel(product.name, sku.days, sku.unit), selectedDays: sku.days, selectedUnit: sku.unit, qty: got,
      price: charge, totalPayment: charge, paymentMethod: 'api', source: 'api',
      customerName: target || user.username, wa: user.wa,
      status: 'done', key: keysRes.keys.join('\n'), paidAt: new Date().toISOString(),
      createdAt: new Date().toISOString(), time: formatDate(), apiIdem: idemKey, apiSku: req.body.sku,
      partial: got < qty ? true : undefined, deliveredQty: got < qty ? got : undefined
    };
    txAll.push(tx);
    await writeDB('transactions.json', txAll);
    res.json({ data: { ...apiOrderView(tx), unitPrice: unit, balance: user.balance } });
  } catch (e) {
    console.error('[api] order:', e.message);
    apiErr(res, 500, 'INTERNAL', 'Terjadi gangguan sistem.');
  } finally {
    walletLocks.delete(lockId);
    await db.releaseLock(lockId);
  }
});

app.get('/api/v1/orders', resellerApiAuth, async (req, res) => {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1), limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
  const mine = (await readFresh('transactions.json')).filter(t => t.userId === req.apiUserId && t.source === 'api').reverse();
  res.json({ data: { page, limit, total: mine.length, hasMore: page * limit < mine.length,
    items: mine.slice((page - 1) * limit, page * limit).map(t => { const v = apiOrderView(t); return { id: v.id, code: v.code, status: v.status, sku: v.sku, quantity: v.quantity, price: v.price, keysCount: v.keys.length, createdAt: v.createdAt }; }) } });
});
app.get('/api/v1/orders/:id', resellerApiAuth, async (req, res) => {
  const t = (await readFresh('transactions.json')).find(x => x.userId === req.apiUserId && x.source === 'api' && (x.id === req.params.id || x.code === req.params.id));
  if (!t) return apiErr(res, 404, 'NOT_FOUND', 'Order tidak ditemukan.');
  res.json({ data: apiOrderView(t) });
});
app.use('/api/v1', (req, res) => apiErr(res, 404, 'NOT_FOUND', 'Endpoint tidak ditemukan. Lihat /docs/api.'));

// ── Kelola API key (dashboard reseller) + dokumentasi publik ──
app.get('/reseller/api', requireAuth, async (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  const u = (await readFresh('users.json')).find(x => x.id === req.session.userId);
  if (!u) return res.redirect('/login');
  const settings = res.locals.settings || readDB('settings.json');
  res.render('pages/reseller-api', { settings, user: res.locals.user || u, me: u, enabled: !(settings.resellerApi && settings.resellerApi.enabled === false), base: (process.env.SITE_URL || ('https://' + req.get('host'))).replace(/\/$/, '') + '/api/v1' });
});
app.post('/reseller/api/rotate', requireAuth, async (req, res) => {
  try {
    if (req.session.isAdmin) return res.json({ success: false, message: 'Khusus reseller.' });
    const users = await readFresh('users.json');
    const u = users.find(x => x.id === req.session.userId);
    if (!u || !u.is_reseller) return res.json({ success: false, message: 'Akun kamu belum reseller aktif.' });
    const key = 'rk_live_' + crypto.randomBytes(24).toString('hex');
    u.apiKeyHash = hashApiKey(key);
    u.apiKeyPrefix = key.slice(0, 12) + '…' + key.slice(-4);
    u.apiKeyAt = new Date().toISOString();
    await writeDB('users.json', users);
    res.json({ success: true, key, prefix: u.apiKeyPrefix });
  } catch (e) { res.json({ success: false, message: e.message }); }
});
app.post('/reseller/api/revoke', requireAuth, async (req, res) => {
  try {
    const users = await readFresh('users.json');
    const u = users.find(x => x.id === req.session.userId);
    if (!u) return res.json({ success: false, message: 'User tidak ditemukan' });
    delete u.apiKeyHash; delete u.apiKeyPrefix; delete u.apiKeyAt;
    await writeDB('users.json', users);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});
app.post('/admin/settings/reseller-api', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    settings.resellerApi = { enabled: req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === 'on' };
    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});
app.get('/docs/api', (req, res) => {
  res.render('pages/docs-api', { settings: res.locals.settings || readDB('settings.json'), user: res.locals.user || getSessionUser(req), base: (process.env.SITE_URL || ('https://' + req.get('host'))).replace(/\/$/, '') + '/api/v1', maxQty: API_MAX_QTY });
});

// ── Reset Key OTOMATIS via API reseller Drip ──
const RESET_PROVIDERS = {
  drip:     { label: 'Drip Client',  fields: [{ name: 'key', label: 'License Key' }] },
  phantom:  { label: 'Phantom',      fields: [{ name: 'username', label: 'License Key' }] },
  rezzx:    { label: 'Rezzx Mods',   fields: [{ name: 'username', label: 'License Key' }] },
  fluorite: { label: 'Fluorite',     fields: [{ name: 'key', label: 'License Key' }] },
  brmod:    { label: 'BR Mods',      fields: [{ name: 'username', label: 'Username' }, { name: 'password', label: 'Password akun', type: 'password' }], note: 'Password hanya dipakai untuk satu permintaan ini dan tidak disimpan.' },
  velora:   { label: 'Velora iOS',   fields: [{ name: 'username', label: 'Username / License Key' }], note: 'Reset memindahkan key Velora ke perangkat baru.' }
};
function resetAutoCfg(settings) {
  const c = (settings && settings.dripReset) || {};
  const apis = {};
  for (const k of Object.keys(RESET_PROVIDERS)) apis[k] = !(c.apis && c.apis[k] === false);
  const hasToken = !!dripApi.getResetConfig(settings).token;
  return { enabled: c.enabled !== false && hasToken, hasToken, ownKeysOnly: c.ownKeysOnly !== false, apis };
}
function resetClean(m) {
  const t = String(m || '').slice(0, 220);
  if (/batas reset|cap|lifetime|tercapai|3x/i.test(t)) return 'Key ini sudah mencapai batas reset (maksimal 3x seumur key). Hubungi admin untuk bantuan.';
  if (/cloudflare|allowlist|token|api key|IP server|breaker|rate.?limit|timeout|koneksi|bukan JSON|error 5\d\d|HTTP 5|network|NOT_CONFIGURED/i.test(t)) return 'Server reset sedang sibuk. Coba lagi beberapa saat lagi atau kirim permintaan ke admin.';
  return t.replace(/drip\s*store|dripclient\w*(\.\w+)?|dripstore\w*(\.\w+)?/gi, 'server').trim();
}
const resetBusy = new Set();
const resetHits = new Map(); // userId -> [timestamps]
function resetRateOk(uid) {
  const now = Date.now(), arr = (resetHits.get(uid) || []).filter(t => now - t < 10 * 60 * 1000);
  if (arr.length >= 12) { resetHits.set(uid, arr); return false; }
  arr.push(now); resetHits.set(uid, arr); return true;
}

app.get('/reset-key', requireAuth, async (req, res) => {
  if (req.session.isAdmin) return res.redirect('/admin');
  const [transactions, rows] = await Promise.all([readFresh('transactions.json'), readFresh('resetkeys.json')]);
  const settings = res.locals.settings || readDB('settings.json');
  const user = res.locals.user || getSessionUser(req);
  const mine = (Array.isArray(rows) ? rows : []).filter(r => r.userId === req.session.userId);
  const _ac = resetAutoCfg(settings);
  res.render('pages/reset-key', {
    settings, user,
    auto: { enabled: _ac.enabled, providers: _ac.enabled ? Object.keys(RESET_PROVIDERS).filter(k => _ac.apis[k]).map(k => ({ id: k, ...RESET_PROVIDERS[k] })) : [] },
    keys: userBoughtKeys(transactions, req.session.userId).slice(-30).reverse(),
    quota: resetQuota(mine, req.session.userId, settings),
    history: mine.slice(-8).reverse()
  });
});

app.post('/reset-key', requireAuth, async (req, res) => {
  try {
    if (req.session.isAdmin) return res.json({ success: false, message: 'Admin tidak perlu reset key.' });
    if (req.body.api) return await performAutoReset(req, res);
    const key = String(req.body.key || '').trim().slice(0, 200);
    if (!key) return res.json({ success: false, message: 'Isi key dulu.' });
    const uid = req.session.userId;
    const transactions = await readFresh('transactions.json');
    const found = userBoughtKeys(transactions, uid).find(k => k.key === key);
    if (!found) return res.json({ success: false, message: 'Key ini tidak dibeli di situs ini (atau bukan dari akunmu), jadi tidak bisa direset di sini.' });
    const settings = await readFresh('settings.json');
    const rowsAll = await readFresh('resetkeys.json');
    const rows = Array.isArray(rowsAll) ? rowsAll : [];
    if (rows.some(r => r.userId === uid && r.key === key && r.status === 'pending')) {
      return res.json({ success: false, message: 'Permintaan reset untuk key ini masih diproses admin.' });
    }
    const q = resetQuota(rows.filter(r => r.userId === uid), uid, settings);
    if (q.left <= 0) return res.json({ success: false, message: `Jatah reset hari ini habis (${q.limit}/${q.limit}). Coba lagi besok.`, quota: q });
    const users = readDB('users.json');
    const u = users.find(x => x.id === uid);
    rows.push({
      id: uuidv4(), userId: uid, username: u?.username || '-', wa: u?.wa || '',
      key, productName: found.productName, orderCode: found.code,
      status: 'pending', note: '', day: wibDay(),
      createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('resetkeys.json', rows);
    res.json({ success: true, message: 'Permintaan reset terkirim. Admin akan memproses secepatnya.', quota: { limit: q.limit, used: q.used + 1, left: q.left - 1 } });
  } catch (e) {
    res.json({ success: false, message: 'Gagal mengirim permintaan: ' + e.message });
  }
});

async function performAutoReset(req, res) {
  const uid = req.session.userId;
  if (resetBusy.has(uid)) return res.json({ success: false, message: 'Permintaan sebelumnya masih diproses, tunggu sebentar.' });
  if (!resetRateOk(uid)) return res.json({ success: false, message: 'Terlalu banyak percobaan reset. Tunggu beberapa menit lalu coba lagi.' });
  resetBusy.add(uid);
  try {
    const settings = await readFresh('settings.json');
    const cfg = resetAutoCfg(settings);
    const api = String(req.body.api || '');
    const prov = RESET_PROVIDERS[api];
    if (!cfg.enabled || !prov || !cfg.apis[api]) return res.json({ success: false, message: 'Reset otomatis untuk produk ini belum tersedia. Kirim permintaan ke admin.' });
    const fields = {};
    for (const f of prov.fields) {
      const v = String(req.body[f.name] == null ? '' : req.body[f.name]).trim().slice(0, 200);
      if (!v) return res.json({ success: false, message: `${f.label} wajib diisi.` });
      fields[f.name] = v;
    }
    const rowsAll = await readFresh('resetkeys.json');
    const rows = Array.isArray(rowsAll) ? rowsAll : [];
    const q = resetQuota(rows.filter(r => r.userId === uid), uid, settings);
    if (q.left <= 0) return res.json({ success: false, message: `Jatah reset hari ini habis (${q.limit}/${q.limit}). Coba lagi besok.`, quota: q });
    if ((api === 'drip' || api === 'fluorite') && cfg.ownKeysOnly) {
      const transactions = await readFresh('transactions.json');
      if (!userBoughtKeys(transactions, uid).some(k => k.key === fields.key)) {
        return res.json({ success: false, message: 'Key ini tidak ditemukan di riwayat pembelianmu. Kalau yakin dibeli di sini, kirim permintaan ke admin.' });
      }
    }
    const r = await dripApi.resetKey(settings, api, fields);
    if (!r.success) {
      console.error('[reset-key auto]', api, r.code, r.message);
      return res.json({ success: false, message: resetClean(r.code === 'LIFETIME_CAP' ? 'batas reset' : r.message) || 'Reset gagal, coba lagi atau kirim permintaan ke admin.' });
    }
    const users = readDB('users.json');
    const u = users.find(x => x.id === uid);
    const fresh = await readFresh('resetkeys.json');
    const list = Array.isArray(fresh) ? fresh : [];
    list.push({
      id: uuidv4(), userId: uid, username: u?.username || '-', wa: u?.wa || '',
      key: fields.key || fields.username, productName: prov.label, orderCode: '',
      status: 'done', mode: 'auto', note: 'Reset otomatis', day: wibDay(),
      createdAt: new Date().toISOString(), time: formatDate(), processedAt: new Date().toISOString()
    });
    await writeDB('resetkeys.json', list.slice(-3000));
    res.json({ success: true, message: resetClean(r.message) || 'Reset berhasil. Silakan login lagi di aplikasinya.', quota: { limit: q.limit, used: q.used + 1, left: q.left - 1 } });
  } catch (e) {
    res.json({ success: false, message: 'Reset gagal, coba lagi atau kirim permintaan ke admin.' });
  } finally { resetBusy.delete(uid); }
}

app.post('/admin/settings/intro', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const hex = (v, def) => (hexRgb(v) ? String(v).toLowerCase() : def);
    const settings = await readFresh('settings.json');
    settings.intro = {
      enabled: b.enabled === true || b.enabled === 'true',
      name: String(b.name || '').replace(/\s+/g, '').slice(0, 24),
      lead: String(b.lead || '').replace(/\s+/g, '').slice(0, 24),
      sub: String(b.sub || '').slice(0, 30),
      from: hex(b.from, INTRO_DEFAULTS.from), to: hex(b.to, INTRO_DEFAULTS.to),
      bg: hex(b.bg, INTRO_DEFAULTS.bg), leadColor: hex(b.leadColor, INTRO_DEFAULTS.leadColor),
      once: b.once === 'always' ? 'always' : 'session',
      speed: Math.min(2, Math.max(0.5, parseFloat(b.speed) || 1))
    };
    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/settings/drip-reset', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = settings.dripReset || {};
    const b = req.body || {};
    const apis = {};
    for (const k of Object.keys(RESET_PROVIDERS)) apis[k] = !!(b.apis && b.apis[k]);
    settings.dripReset = {
      enabled: !!b.enabled,
      ownKeysOnly: !!b.ownKeysOnly,
      token: (b.token !== undefined && String(b.token).trim() !== '') ? String(b.token).trim() : (old.token || ''),
      baseUrl: String(b.baseUrl || '').trim() ? dripApi.normalizeResetBase(b.baseUrl) : '',
      apis
    };
    await writeDB('settings.json', settings);
    res.json({ success: true, hasToken: !!dripApi.getResetConfig(settings).token });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.get('/admin/reset-keys', requireAdmin, async (req, res) => {
  const rows = await readFresh('resetkeys.json');
  const settings = await readFresh('settings.json');
  res.json({ success: true, data: (Array.isArray(rows) ? rows : []).slice(-300).reverse(), limit: Math.max(1, parseInt(settings.resetKeyDailyLimit) || 2) });
});
app.post('/admin/reset-keys/limit', requireAdmin, async (req, res) => {
  const n = parseInt(req.body.limit);
  if (!n || n < 1 || n > 50) return res.json({ success: false, message: 'Batas harus 1-50.' });
  const settings = await readFresh('settings.json');
  settings.resetKeyDailyLimit = n;
  await writeDB('settings.json', settings);
  res.json({ success: true });
});
app.post('/admin/reset-keys/:id', requireAdmin, async (req, res) => {
  const status = req.body.status === 'rejected' ? 'rejected' : 'done';
  const rows = await readFresh('resetkeys.json');
  const r = (Array.isArray(rows) ? rows : []).find(x => x.id === req.params.id);
  if (!r) return res.json({ success: false, message: 'Permintaan tidak ditemukan.' });
  r.status = status;
  r.note = String(req.body.note || '').slice(0, 200);
  r.processedAt = new Date().toISOString();
  await writeDB('resetkeys.json', rows);
  res.json({ success: true });
});

// ── RESELLER ──
app.get('/reseller', (req, res) => {
  // Pakai res.locals.settings yang sudah di-fetch oleh middleware (readFresh fallback)
  const settings = res.locals.settings || readDB('settings.json');
  const user = res.locals.user || getSessionUser(req);
  res.render('pages/reseller', { layout: false, settings, user });
});

app.post('/reseller/join', requireAuth, async (req, res) => {
  try {
    if (req.session.isAdmin) return res.json({ success: false, message: 'Admin tidak perlu join reseller' });
    // Kebijakan wajib GensPay (15 Agu 2026): maks 30 request/3 menit per
    // pengguna untuk generate QRIS -- lihat checkPaymentRateLimit di atas.
    if (!checkPaymentRateLimit(req.session.userId)) {
      return res.json({ success: false, message: 'Terlalu banyak percobaan transaksi. Coba lagi dalam beberapa menit.' });
    }
    const users = readDB('users.json');
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });
    if (user.is_reseller) return res.json({ success: false, message: 'Kamu sudah menjadi Reseller VIP!' });

    const settings = readDB('settings.json');
    const price = settings.resellerPrice || 50000;
    const orderId = `RES-${Date.now()}`;
    const refId = uuidv4();
    const orderCode = generateOrderCode();
    const qrisMode = settings.qrisMode || 'static';

    let qrString = null, isStatic = false, gatewayRef = null;

    if (qrisMode === 'static') {
      if (!settings.qrisStaticImage) return res.json({ success: false, message: 'Admin belum mengatur QRIS. Hubungi admin.' });
      isStatic = true;
    } else {
      try {
        const r = await createQRISPayment(orderId, price, settings);
        qrString = r.qr_string;
        gatewayRef = r.gateway_ref || null;
      } catch (e) {
        // Tidak lagi diam-diam pindah ke QRIS statis; pembeli diberi tahu jujur, penyebab asli ada di log.
        return res.json({ success: false, message: 'Pembayaran QRIS sedang gangguan. Coba lagi sebentar, atau hubungi admin.' });
      }
    }

    const transactions = readDB('transactions.json');
    transactions.push({
      id: refId, orderId, code: orderCode,
      userId: user.id, type: 'reseller',
      productName: 'Upgrade Reseller VIP',
      customerName: user.username, wa: user.wa,
      price, totalPayment: price, qrString, isStatic,
      paymentGateway: isStatic ? null : qrisMode,
      gatewayRef,
      status: 'pending', key: null,
      createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('transactions.json', transactions);

    res.json({ success: true, refId, orderId, qrString, orderCode, isStatic,
      qrisStaticImage: isStatic ? settings.qrisStaticImage : null });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// ── WALLET (SALDO RESELLER) ──
// Reseller top-up saldo via QRIS. Setelah dibayar & dikonfirmasi (lihat
// /check-payment/:refId), saldo otomatis bertambah dan bisa langsung dipakai
// untuk beli key tanpa scan QRIS lagi (lihat /wallet/buy).
// Minimal top up saldo: reseller pakai resellerMinDeposit, pembeli biasa pakai depositMin (default Rp10.000).
const depositMinFor = (user, settings) => user && user.is_reseller
  ? (parseInt(settings.resellerMinDeposit) || 100000)
  : (parseInt(settings.depositMin) || 10000);

app.post('/wallet/topup', requireAuth, async (req, res) => {
  try {
    if (req.session.isAdmin) return res.json({ success: false, message: 'Admin tidak memiliki wallet' });
    // Kebijakan wajib GensPay (15 Agu 2026): maks 30 request/3 menit per
    // pengguna untuk generate QRIS -- lihat checkPaymentRateLimit di atas.
    if (!checkPaymentRateLimit(req.session.userId)) {
      return res.json({ success: false, message: 'Terlalu banyak percobaan transaksi. Coba lagi dalam beberapa menit.' });
    }
    const users = readDB('users.json');
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });

    // Top up saldo terbuka untuk SEMUA pembeli (bukan cuma reseller). Reseller tetap
    // pakai minimal sendiri (resellerMinDeposit), pembeli biasa pakai depositMin.
    const settings = readDB('settings.json');
    if (settings.depositEnabled === false) return res.json({ success: false, message: 'Top up saldo sedang ditutup. Silakan beli langsung via QRIS.' });
    const minDeposit = depositMinFor(user, settings);
    const amount = parseInt(req.body.amount);
    if (isNaN(amount) || amount < minDeposit) {
      return res.json({ success: false, message: `Minimal top up Rp ${minDeposit.toLocaleString('id-ID')}` });
    }
    if (amount > 10000000) return res.json({ success: false, message: 'Maksimal top up Rp 10.000.000 per transaksi.' });

    const orderId = `DEP-${Date.now()}`;
    const refId = uuidv4();
    const orderCode = generateOrderCode();
    const qrisMode = settings.qrisMode || 'static';

    let qrString = null, isStatic = false, gatewayRef = null, totalPayment = amount, expiredAt = null, fallbackReason = null;

    if (qrisMode === 'static') {
      if (!settings.qrisStaticImage) return res.json({ success: false, message: 'Admin belum mengatur QRIS. Hubungi admin.' });
      isStatic = true;
    } else {
      try {
        const r = await createQRISPayment(orderId, amount, settings);
        qrString = r.qr_string;
        gatewayRef = r.gateway_ref || null;
        // total_payment dari GensPay = amount + fee mereka (kalau ada). Ini
        // CUMA buat ditampilkan ke user biar nominal yang ditampilkan sama
        // persis dengan yang diminta di QR code-nya. Saldo yang dikreditkan
        // tetap pakai `amount` asli (lihat field `amount` di transaksi di
        // bawah) supaya fee GensPay tidak ikut numpang masuk ke saldo user.
        totalPayment = r.total_payment || amount;
        expiredAt = r.expired_at || null;
      } catch (e) {
        // PENTING: kalau createQRISPayment gagal (mis. IP server sedang
        // diblokir gateway, API key invalid, gateway down), sistem
        // SEBELUMNYA diam-diam jatuh ke QRIS statis tanpa jejak apapun --
        // transaksi jadi butuh konfirmasi manual admin terus-menerus dan
        // KELIHATAN seperti "auto payment masih bug" padahal akar masalahnya
        // adalah gateway API gagal dipanggil. Sekarang errornya dicatat di
        // console + ditandai di transaksi (fallbackReason) supaya kelihatan
        // jelas saat admin cek /debug/genspay atau riwayat transaksi.
        console.warn(`[wallet/topup] createQRISPayment (${qrisMode}) gagal, fallback ke static:`, e.message);
        // Tidak lagi diam-diam pindah ke QRIS statis; pembeli diberi tahu jujur, penyebab asli ada di log.
        return res.json({ success: false, message: 'Pembayaran QRIS sedang gangguan. Coba lagi sebentar, atau hubungi admin.' });
      }
    }

    const transactions = readDB('transactions.json');
    transactions.push({
      id: refId, orderId, code: orderCode,
      userId: user.id, type: 'deposit',
      productName: user.is_reseller ? 'Top Up Saldo Reseller' : 'Top Up Saldo',
      amount,
      customerName: user.username, wa: user.wa,
      price: amount, totalPayment, expiredAt, qrString, isStatic,
      paymentGateway: isStatic ? null : qrisMode,
      gatewayRef,
      fallbackReason,
      status: 'pending', key: null,
      createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('transactions.json', transactions);

    res.json({ success: true, refId, orderId, qrString, orderCode, isStatic, totalPayment, expiredAt,
      qrisStaticImage: isStatic ? settings.qrisStaticImage : null });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Beli key langsung pakai saldo wallet (khusus reseller) — tanpa scan QRIS,
// saldo langsung terpotong dan key langsung diberikan.
// ══════════════════════════════════════════════════════════════════
// RESOLVE PRODUCT KEY — titik tunggal pengambilan key produk, dipakai di
// SEMUA jalur pengiriman key (/wallet/buy, finalizeConfirmedPayment yang
// menangani webhook + polling, dan konfirmasi manual admin). Mendukung 2
// mode lewat stockSource per-varian (lihat resolveStockSourceForDays):
//
//   - 'manual' (default): ambil dari product.keys (stok yang diupload
//     admin), match by tag durasi KEY:DAYS kalau selectedDays diminta.
//   - 'ghostseller': generate key langsung dari GhostSeller Partner API
//     (ghostseller-api.js) memakai ghostSellerProductId/ghostSellerDurationId
//     per-varian. Tidak butuh product.keys sama sekali — stok dianggap
//     unlimited selama saldo akun partner di GhostSeller masih cukup.
//
// vipibmstore.com pernah jadi provider 'auto' ketiga di sini, tapi sudah
// DICABUT TOTAL (Sep 2026) -- akun vipibmstore memang tidak pernah ada,
// dan produk yang kepasang 'auto' tanpa kredensial jadi sumber insiden
// nyata (customer bayar, key gagal terkirim). reseller-api.js sudah
// dihapus dari repo.
//
// ctx.idempotencyKey WAJIB diisi caller dan HARUS STABIL untuk order yang
// sama (pakai id transaksi, bukan random tiap panggilan) — supaya kalau
// fungsi ini kepanggil ulang untuk order yang sama (retry jaringan, race
// antara webhook & polling browser) provider tidak generate 2 key /
// motong saldo reseller 2x untuk 1 pembayaran yang sama.
// ══════════════════════════════════════════════════════════════════
// Tentukan sumber stok untuk 1 varian/paket spesifik (bukan lagi 1
// pengaturan global per produk -- lihat dokumentasi klien: tiap varian hari
// provider punya product_item_id BEDA, jadi mode Manual/Auto pun harus bisa
// beda per-varian, bukan dipukul rata untuk seluruh produk).
// Prioritas:
//   1. pricingOptions[i].stockSource -- field baru, per-varian eksplisit.
//   2. Kalau varian tidak ketemu di pricingOptions ATAU field stockSource
//      belum ada (produk lama sebelum redesign ini), fallback ke
//      product.stockMode top-level (backward compat penuh).
function resolveStockSourceForDays(product, selectedDays, selectedUnit) {
  // vipibmstore ('auto') dicabut total dari sini (lihat CHANGELOG git) --
  // sekarang cuma ada 2 sumber stok: 'ghostseller' (eksplisit) atau
  // manual (default untuk apa pun selain itu, termasuk data lama yang
  // masih ke-tag 'auto' dari sebelum pencabutan ini -- daripada nyoba
  // manggil provider yang udah gak ada kodenya, lebih aman jatuh ke
  // manual: hasilnya "stok habis" yang jelas, bukan crash atau error
  // "API key belum diatur" yang membingungkan admin).
  if (selectedDays && Array.isArray(product.pricingOptions)) {
    const opt = findPricingOpt(product, selectedDays, selectedUnit);
    if (opt && isAutoStockSource(opt.stockSource)) return opt.stockSource;
  }
  return 'manual';
}

// Ambil key dari respons order Thanhub (bentuk apa pun: keys[{key}], keys[str], codes[], key).
function extractThanhubKey(result) {
  const d0 = result && result.data;
  const d = (d0 && d0.data && typeof d0.data === 'object' && !Array.isArray(d0.data)) ? d0.data : d0;
  if (!d) return null;
  const pick = v => {
    if (!v) return null;
    if (typeof v === 'string') return v.trim() || null;
    if (typeof v === 'object') return pick(v.key || v.code || v.license || v.value);
    return null;
  };
  const arrs = [d.keys, d.codes, d.items, d.licenses].filter(Array.isArray);
  const found = [];
  for (const a of arrs) for (const v of a) { const k = pick(v); if (k) found.push(k); }
  if (found.length) return found.join('\n');
  return pick(d.key) || pick(d.code) || null;
}
async function resolveProductKey(product, selectedDays, settings, ctx = {}) {
  const selectedUnit = ctx.selectedUnit || 'hari';
  const stockSource = resolveStockSourceForDays(product, selectedDays, selectedUnit);

  // ── Mode 'ghostseller' — auto restock: generate key live dari
  // Partner API GhostSeller (ghostseller-api.js), pakai mapping
  // ghostSellerProductId/ghostSellerDurationId per-varian. Stok
  // dianggap unlimited selama saldo akun partner di GhostSeller masih
  // cukup. Ini SATU-SATUNYA jalur "auto" yang tersisa sejak vipibmstore
  // dicabut -- semua produk yang butuh auto-restock sekarang lewat sini.
  if (stockSource === 'ghostseller') {
    const opt = findPricingOpt(product, selectedDays, selectedUnit);
    const productId = (opt && opt.ghostSellerProductId) || product.ghostSellerProductId || null;
    const durationId = opt && opt.ghostSellerDurationId;
    if (!productId || !durationId) {
      return { key: null, outOfStock: true, error: 'Varian ini belum di-mapping ke GhostSeller (isi GhostSeller Product ID & Duration ID di Edit Produk).' };
    }
    const result = await ghostSellerApi.orderKey(settings, {
      productId,
      durationId,
      idempotencyKey: ctx.idempotencyKey
    });
    if (result.success) {
      const key = result.data?.codes?.[0] || null;
      return { key, outOfStock: !key, error: key ? null : 'GhostSeller tidak mengembalikan key' };
    }
    return { key: null, outOfStock: true, error: result.message || 'Gagal auto-restock key dari GhostSeller', code: result.code };
  }

  // ── Mode 'vipbestmods' — auto restock live dari Reseller API V2 VIPBestMods.
  // Mapping per-varian: vipItemId (ANGKA) + vipStockMode ('v2'|'manual').
  // idempotencyKey stabil (id transaksi) mencegah saldo provider terpotong 2x.
  if (stockSource === 'vipbestmods') {
    const opt = findPricingOpt(product, selectedDays, selectedUnit);
    const itemId = opt && opt.vipItemId;
    if (itemId === null || itemId === undefined || itemId === '') {
      return { key: null, outOfStock: true, error: 'Varian ini belum di-mapping ke VIPBestMods (pilih item di Edit Produk).' };
    }
    const result = await vipBestModsApi.orderKey(settings, {
      itemId,
      stockMode: opt.vipStockMode || 'v2',
      idempotencyKey: ctx.idempotencyKey,
      reference: ctx.customerReference
    });
    if (result.success) {
      const key = result.data?.codes?.[0] || null;
      await checkProviderBalance('vipbestmods', result.data?.balance_after);
      return { key, outOfStock: !key, error: key ? null : 'VIPBestMods tidak mengembalikan key' };
    }
    console.error('[vipbestmods] order gagal:', result.code, result.message);
    if (result.code === 'INSUFFICIENT_BALANCE') { console.error('[vipbestmods] SALDO RESELLER HABIS -- topup di dashboard VIPBestMods'); await checkProviderBalance('vipbestmods', 0, { force: true }); }
    return { key: null, outOfStock: true, error: vipBestModsApi.customerMessage(result.code, result.message), code: result.code };
  }

  // ── Mode 'thanhub' — auto restock live dari Thanhub Reseller API v1.
  // Mapping per-varian: thanhubVariantId (ANGKA dari GET /products).
  // ref = id transaksi (stabil) -> retry tidak pernah memotong saldo 2x.
  if (stockSource === 'thanhub') {
    const opt = findPricingOpt(product, selectedDays, selectedUnit);
    const variantId = opt && opt.thanhubVariantId;
    if (variantId === null || variantId === undefined || variantId === '') {
      return { key: null, outOfStock: true, error: 'Varian ini belum di-mapping ke Thanhub (pilih varian di Edit Produk).' };
    }
    let result = await thanhubApi.orderKey(settings, { variantId, idempotencyKey: ctx.idempotencyKey });
    // ref_in_progress (409): order dgn ref sama masih diproses Thanhub -> tunggu & ulang (ref sama = aman, tidak potong saldo 2x)
    for (let t = 0; t < 3 && result && !result.success && result.code === 'ref_in_progress'; t++) {
      await new Promise(r => setTimeout(r, 1500));
      result = await thanhubApi.orderKey(settings, { variantId, idempotencyKey: ctx.idempotencyKey });
    }
    if (result && result.success) {
      // Respons asli Thanhub: data.keys = [{key, expires_at}]. Parser lama cuma baca data.codes
      // sehingga key tidak terbaca -> "bayar sukses tapi key kosong". Sekarang terima semua bentuk.
      const key = extractThanhubKey(result);
      await checkProviderBalance('thanhub', (result.data && result.data.balance) ?? (result.data && result.data.data && result.data.data.balance));
      if (!key) console.error('[thanhub] sukses tapi key kosong, raw:', JSON.stringify(result).slice(0, 500));
      return { key, outOfStock: !key, error: key ? null : 'Thanhub tidak mengembalikan key (cek order di dashboard Thanhub)' };
    }
    result = result || { success: false, code: 'no_response', message: 'tidak ada respons' };
    console.error('[thanhub] order gagal:', result.code, result.message);
    if (result.code === 'insufficient_balance') { console.error('[thanhub] SALDO RESELLER HABIS -- topup di Thanhub'); await checkProviderBalance('thanhub', 0, { force: true }); }
    return { key: null, outOfStock: true, error: `${thanhubApi.customerMessage(result.code)} [thanhub:${result.code || 'error'}${result.message ? ' - ' + String(result.message).slice(0, 120) : ''}]`, code: result.code };
  }

  // ── Mode 'drip' — auto restock live dari Drip Platform API v1 (model SKU).
  // Mapping per-varian: dripSku (items[].apiCode dari GET /products).
  // Idempotency-Key = id transaksi (+ indeks) -> retry tidak pernah memotong saldo 2x.
  if (stockSource === 'drip') {
    const opt = findPricingOpt(product, selectedDays, selectedUnit);
    const sku = opt && opt.dripSku;
    if (!sku) return { key: null, outOfStock: true, error: 'Varian ini belum di-mapping ke Drip (pilih SKU di Edit Produk).' };
    const result = await dripApi.orderKeys(settings, { sku, quantity: 1, idempotencyKey: ctx.idempotencyKey });
    if (result.success) {
      const key = result.data?.codes?.[0] || null;
      try {
        const b = await Promise.race([dripApi.getBalance(settings), new Promise(r => setTimeout(() => r(null), 2500))]);
        if (b && b.success) await checkProviderBalance('drip', b.data.balance);
      } catch (e) { /* abaikan */ }
      return { key, outOfStock: !key, error: key ? null : 'Drip tidak mengembalikan key' };
    }
    console.error('[drip] order gagal:', result.code, result.message);
    if (result.code === 'INSUFFICIENT_BALANCE') { console.error('[drip] SALDO HABIS -- topup di Drip'); await checkProviderBalance('drip', 0, { force: true }); }
    return { key: null, outOfStock: true, error: dripApi.customerMessage(result.code), code: result.code };
  }

  // ── Mode manual (untuk varian ini spesifik) — logika lama, TIDAK diubah ──
  if (!product.keys || product.keys.length === 0) return { key: null, outOfStock: true };
  let key = null;
  const allKeys = product.keys;
  if (selectedDays) {
    const idx = allKeys.findIndex(k => {
      const t = parseKeyTag(k);
      return t.days === selectedDays && t.unit === selectedUnit;
    });
    if (idx !== -1) {
      key = parseKeyTag(allKeys.splice(idx, 1)[0]).key;
    } else {
      const genericIdx = allKeys.findIndex(k => !k.includes(':'));
      if (genericIdx !== -1) key = allKeys.splice(genericIdx, 1)[0];
    }
  } else {
    const idx = allKeys.findIndex(k => !k.includes(':'));
    if (idx !== -1) key = allKeys.splice(idx, 1)[0];
    else key = allKeys.shift();
  }
  return { key, outOfStock: !key };
}


// ── Beli banyak sekaligus (qty) ─────────────────────────────────────────
const MAX_QTY_HARD = 20;
function parseQty(v, settings) {
  let n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 1) n = 1;
  const cap = Math.min(MAX_QTY_HARD, Math.max(1, parseInt(settings && settings.maxQtyPerOrder, 10) || 10));
  return Math.min(n, cap);
}
// Hitung stok manual yang bisa dipakai varian ini (tag cocok + generik).
function countManualKeys(product, days, unit) {
  const ks = product.keys || [];
  let tagged = 0, generic = 0;
  for (const k of ks) {
    if (!k.includes(':')) { generic++; continue; }
    const t = parseKeyTag(k);
    if (days && t.days === days && t.unit === unit) tagged++;
  }
  return days ? tagged + generic : generic + (ks.length - generic - tagged);
}
// Ambil qty key. Return { keys, error }. Berhenti di kegagalan pertama.
// Ref ke provider max ~64 char. Id panjang (wallet-<user>-<produk>-<uuid>) dulu DIPOTONG sehingga bagian unik (uuid) di ujung
// hilang -> semua order user yg sama utk produk yg sama punya ref sama -> provider (idempotent) balikin KEY YG SAMA.
// Sekarang id panjang di-hash (stabil, tetap unik), bukan dipotong.
function shortRef(id) {
  const str = String(id == null ? '' : id);
  if (str.length <= 40) return str;
  return 'h' + require('crypto').createHash('sha256').update(str).digest('hex').slice(0, 39);
}
async function resolveProductKeys(product, selectedDays, settings, ctx, qty) {
  const keys = [];
  let error = null;
  const base = shortRef(ctx.idempotencyKey);
  for (let i = 0; i < qty; i++) {
    const r = await resolveProductKey(product, selectedDays, settings, {
      ...ctx,
      idempotencyKey: qty > 1 ? `${base}-${i + 1}` : base
    });
    if (!r.key) { error = r.error || 'Stok habis'; break; }
    // jaga-jaga: provider balikin key yg sama dgn unit sebelumnya -> coba ulang dgn ref baru (maks 2x)
    let kk = r.key, tries = 0;
    while (qty > 1 && keys.includes(kk) && tries < 2) {
      tries++;
      const r2 = await resolveProductKey(product, selectedDays, settings, { ...ctx, idempotencyKey: `${base}-${i + 1}-r${tries}-${Date.now().toString(36)}` });
      if (!r2.key) { error = r2.error || 'Stok habis'; kk = null; break; }
      kk = r2.key;
    }
    if (!kk) break;
    keys.push(kk);
  }
  return { keys, error };
}

app.post('/wallet/buy', requireAuth, async (req, res) => {
  // Cegah race condition double-spend: tolak request kedua kalau request
  // sebelumnya dari user yang sama masih diproses (lihat komentar di
  // deklarasi walletLocks).
  if (walletLocks.has(req.session.userId)) {
    return res.json({ success: false, message: 'Transaksi sebelumnya masih diproses, tunggu sebentar...' });
  }
  walletLocks.add(req.session.userId);
  // walletLocks di atas cuma proteksi dalam 1 instance lambda. Tambahan lock
  // atomik di Supabase supaya double-tap / retry jaringan yang mendarat di
  // 2 instance Vercel berbeda tetap tidak bisa dobel-potong key & saldo yang
  // sama (root cause sama seperti bug double-key di /check-payment).
  const gotWalletLock = await db.acquireLock(`wallet_${req.session.userId}`);
  if (!gotWalletLock) {
    walletLocks.delete(req.session.userId);
    return res.json({ success: false, message: 'Transaksi sebelumnya masih diproses, tunggu sebentar...' });
  }
  try {
    if (req.session.isAdmin) return res.json({ success: false, message: 'Admin tidak bisa membeli produk' });
    const { productId, duration, customerName, wa, voucherCode } = req.body;
    const qty = parseQty(req.body.qty, readDB('settings.json'));

    const users = await readFresh('users.json');
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });
    // FITUR: beli pakai saldo sekarang terbuka untuk SEMUA user, tidak cuma
    // Reseller VIP — soalnya customer biasa juga bisa dapat saldo dari hasil
    // gacha Arcade Center (lihat GACHA_PRIZES/rollGachaPrize) dan itu harus
    // bisa langsung dipakai buat beli key, bukan cuma nganggur di akun.

    const products = await readFresh('products.json');
    const product = products.find(p => p.id === productId);
    if (!product || product.status !== 'active') return res.json({ success: false, message: 'Produk tidak ditemukan' });
    // Produk dengan stockSource 'ghostseller' (per-varian, lihat
    // resolveStockSourceForDays) tidak pakai product.keys -- key
    // digenerate on-demand, dianggap unlimited. Selain itu (termasuk
    // data lama yang masih ke-tag stockMode/stockSource 'auto' dari
    // vipibmstore yang sudah dicabut total) WAJIB ada product.keys,
    // supaya order tidak lolos untuk produk yang sebenarnya sudah rusak
    // (ini persis insiden Sep 2026: order tetap lolos ke tahap bayar
    // untuk produk 'auto' yang kredensial vipibmstore-nya kosong).
    //
    // BUG (ditemukan & fix Sep 2026): cek ini SEBELUMNYA dipasang di sini,
    // sebelum `selectedDays` numerik selesai dihitung -- jadi yang dicek
    // ke resolveStockSourceForDays() adalah `duration` MENTAH dari body
    // request, yaitu LABEL teks ("1 HARI"), bukan angka hari (1).
    // resolveStockSourceForDays mencocokkan lewat `o.days === selectedDays`
    // (angka === angka) -- dibandingkan dengan label teks, itu tidak akan
    // PERNAH cocok. Akibatnya SEMUA varian GhostSeller (mapping benar
    // ataupun tidak) selalu jatuh ke 'manual', dan karena varian GhostSeller
    // memang sengaja tidak punya key manual, langsung "Stok habis" --
    // padahal mapping-nya sudah benar. Sekarang cek ini dipindah ke BAWAH,
    // setelah selectedDays numerik benar-benar selesai di-resolve.

    // Resolusi harga paket — logika sama seperti /create-order
    // Varian = (angka, satuan) -- lihat resolveVariant().
    const variant = resolveVariant(product, duration);
    if (!variant) return res.json({ success: false, message: 'Durasi tidak valid' });
    let price = variant.price;
    const selectedDays = variant.selectedDays, selectedUnit = variant.selectedUnit;

    if (!isAutoStockSource(resolveStockSourceForDays(product, selectedDays, selectedUnit)) && (!product.keys || product.keys.length === 0)) {
      return res.json({ success: false, message: 'Stok habis' });
    }
    if (!isAutoStockSource(resolveStockSourceForDays(product, selectedDays, selectedUnit)) && countManualKeys(product, selectedDays, selectedUnit) < qty) {
      return res.json({ success: false, message: `Stok tidak cukup untuk ${qty} key. Kurangi jumlah beli.` });
    }
    if (await isVariantProviderOut(product, selectedDays, selectedUnit, res.locals.settings || await readFresh('settings.json'))) {
      return res.json({ success: false, message: 'Stok habis' });
    }


    const settings = readDB('settings.json');
    // Diskon reseller CUMA berlaku kalau user memang reseller — samakan
    // logikanya persis dengan /create-order. Sebelumnya blok ini jalan tanpa
    // syarat karena endpoint ini dulu memang reseller-only; sekarang user
    // biasa juga bisa masuk sini (beli pakai saldo gacha), jadi harus dicegah
    // supaya mereka tidak ikut kebagian harga diskon reseller.
    if (user.is_reseller) {
      // Prioritas harga: reseller_price manual per-produk → global diskon %
      const matchedItem = findItemByDuration(product, duration);
      const matchedOpt = findPricingOpt(product, selectedDays, selectedUnit);
      const manualResellerPrice = matchedItem?.reseller_price ?? matchedOpt?.reseller_price ?? null;
      if (manualResellerPrice != null && manualResellerPrice >= 0) {
        price = manualResellerPrice;
      } else {
        const disc = settings.resellerDiscount || 20;
        price = Math.round(price * (1 - disc / 100));
      }
    }

    if (variant.flashPrice != null) price = Math.min(price, variant.flashPrice);
    const unitPrice = price;
    price = unitPrice * qty;

    // Terapkan voucher (setelah diskon reseller) — opsional, sama seperti /create-order
    let voucherDiscount = 0, appliedVoucher = null, originalPrice = price;
    if (voucherCode && voucherCode.trim()) {
      const vResult = await validateVoucher(voucherCode, price, req.session.userId);
      if (vResult.valid) {
        voucherDiscount = vResult.discount;
        price = vResult.finalPrice;
        appliedVoucher = vResult.voucher;
      } else {
        return res.json({ success: false, message: 'Voucher: ' + vResult.error });
      }
    }

    const balance = user.balance || 0;
    if (balance < price) {
      return res.json({ success: false, message: 'insufficient_balance', shortfall: price - balance,
        needed: price, balance, plainMessage: `Saldo tidak cukup. Kurang Rp ${(price - balance).toLocaleString('id-ID')}, top up dulu yuk!` });
    }

    // Ambil key — mode manual (stok lokal, duration-specific KEY:DAYS
    // fallback generic seperti sebelumnya) ATAU mode auto (generate
    // on-demand dari Reseller API). Lihat resolveProductKey() untuk detail.
    const keysRes = await resolveProductKeys(product, selectedDays, settings, {
      selectedUnit,
      customerReference: customerName || user.username,
      target: wa || undefined,
      idempotencyKey: `wallet-${req.session.userId}-${productId}-${uuidv4()}`
    }, qty);
    if (!keysRes.keys.length) {
      return res.json({ success: false, message: keysRes.error || 'Stok habis' });
    }
    const gotQty = keysRes.keys.length;
    const key = keysRes.keys.join('\n');
    // Kalau cuma sebagian key yang berhasil didapat, bayar proporsional.
    if (gotQty < qty) price = Math.max(0, Math.round(price * gotQty / qty));

    // Potong saldo & catat transaksi — lakukan setelah key berhasil diambil
    user.balance = balance - price;
    // Fitur Game Koin: 1 order sukses = 1 koin (lihat juga /check-payment untuk jalur QRIS)
    user.coins = (user.coins || 0) + gotQty;
    product.sold = (product.sold || 0) + gotQty;
    await writeDB('users.json', users);
    await writeDB('products.json', products);

    const refId = uuidv4();
    const orderCode = generateOrderCode();
    const transactions = await readFresh('transactions.json');
    transactions.push({
      id: refId, orderId: `WLT-${Date.now()}`, code: orderCode,
      userId: user.id, productId: product.id, productName: product.name,
      duration, selectedDays, selectedUnit, qty: gotQty,
      originalPrice: voucherDiscount > 0 ? originalPrice * qty : undefined,
      voucherCode: appliedVoucher ? appliedVoucher.code : undefined,
      voucherDiscount: voucherDiscount > 0 ? voucherDiscount : undefined,
      price, totalPayment: price, paymentMethod: 'wallet',
      customerName: customerName || user.username, wa: wa || user.wa,
      status: 'done', key, paidAt: new Date().toISOString(),
      createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('transactions.json', transactions);

    if (appliedVoucher) {
      const vouchers = await readFresh('vouchers.json');
      const v = vouchers.find(v => v.id === appliedVoucher.id);
      if (v) {
        v.usedCount = (v.usedCount || 0) + 1;
        v.usages = v.usages || [];
        v.usages.push({ userId: req.session.userId, usedAt: new Date().toISOString(), orderId: refId });
        await writeDB('vouchers.json', vouchers);
      }
    }

    const notifs = readDB('notifications.json');
    notifs.unshift({ id: uuidv4(), type: 'purchase', buyerName: customerName || user.username,
      buyerPhoto: user.photo || null, productName: product.name,
      price, time: new Date().toISOString(), timeStr: formatDate() });
    await writeDB('notifications.json', notifs.slice(0, 50));

    await awardReferral(req.session.userId, price);
    res.json({ success: true, key, qty: gotQty, requestedQty: qty, partial: gotQty < qty, code: orderCode, balance: user.balance, voucherDiscount: voucherDiscount || undefined });
  } catch (e) {
    console.error('[wallet/buy] error:', e.message);
    res.json({ success: false, message: 'Terjadi kesalahan: ' + e.message });
  } finally {
    walletLocks.delete(req.session.userId);
    await db.releaseLock(`wallet_${req.session.userId}`);
  }
});

// ── PROFILE PHOTO ──
const avatarUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = isVercel ? '/tmp/avatars' : path.join(__dirname, 'public', 'uploads', 'avatars');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, `${req.session.userId}-${Date.now()}${mimeToSafeExt(file.mimetype)}`);
    }
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg','image/jpg','image/png','image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('Format harus JPEG/PNG/WebP'));
  }
});

app.post('/profile/photo', requireAuth, avatarUpload.single('photo'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, message: 'File tidak valid' });

    // Admin tidak punya entry di users.json
    if (req.session.userId === 'admin') {
      return res.json({ success: false, message: 'Admin tidak bisa ganti foto profil dari sini' });
    }

    const users = readDB('users.json');
    const user  = users.find(u => u.id === req.session.userId);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });

    // Hapus foto lama jika ada
    if (user.photo) {
      const oldPath = path.join(__dirname, 'public', user.photo.replace(/^\//, ''));
      if (fs.existsSync(oldPath)) fs.unlinkSync(oldPath);
    }

    if (!isVercel) { user.photo = `/uploads/avatars/${req.file.filename}`; }
    else { try { user.photo = await db.uploadImage(require('fs').readFileSync(req.file.path), req.file.originalname, req.file.mimetype); } catch (e) { return res.json({ success: false, message: 'Upload gagal: ' + e.message }); } }
    await writeDB('users.json', users);
    res.json({ success: true, photo: user.photo });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// ── BANNER CAROUSEL ──
const bannerCarouselUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = isVercel ? '/tmp/banners' : path.join(__dirname, 'public', 'uploads', 'banners');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, `banner-${Date.now()}${mimeToSafeExt(file.mimetype)}`);
    }
  }),
  limits: { fileSize: 4 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg','image/jpg','image/png','image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('Format harus JPEG/PNG/WebP'));
  }
});

app.get('/api/banners', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
  const settings = await readSmart('settings.json');
  if (normalizeBanners(settings)) await writeDB('settings.json', settings);
  res.json((settings.banners || []).filter(b => b.active !== false));
});

app.post('/admin/banners/add', requireAdmin, bannerCarouselUpload.single('bannerImg'), async (req, res) => {
  try {
    const { title, subtitle, link, imageUrl } = req.body;
    const settings = await readFresh('settings.json');
    if (!settings.banners) settings.banners = [];
    let imgSrc = imageUrl?.trim() || '';
    if (req.file) {
      if (!isVercel) {
        imgSrc = `/uploads/banners/${req.file.filename}`;
      } else {
        try {
          imgSrc = await db.uploadImage(require('fs').readFileSync(req.file.path), req.file.originalname, req.file.mimetype);
        } catch {
          // Fallback: simpan sebagai base64 data URL agar muncul tanpa storage eksternal
          const buf = require('fs').readFileSync(req.file.path);
          imgSrc = `data:${req.file.mimetype};base64,${buf.toString('base64')}`;
        }
      }
    }
    if (!imgSrc) return res.json({ success: false, message: 'Gambar banner wajib diisi' });
    settings.banners.push({
      id: uuidv4(),
      imageUrl: imgSrc,
      title: title?.trim() || '',
      subtitle: subtitle?.trim() || '',
      link: link?.trim() || '/',
      active: true,
      createdAt: new Date().toISOString()
    });
    await writeDB('settings.json', settings);
    res.json({ success: true, banners: settings.banners });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/banners/delete/:id', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = (settings.banners || []).find(b => b.id === req.params.id);
    if (old?.imageUrl?.startsWith('/uploads/banners/')) {
      const fp = path.join(__dirname, 'public', old.imageUrl);
      if (fs.existsSync(fp)) fs.unlinkSync(fp);
    }
    settings.banners = (settings.banners || []).filter(b => b.id !== req.params.id);
    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/banners/toggle/:id', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const b = (settings.banners || []).find(b => b.id === req.params.id);
    if (b) b.active = !b.active;
    await writeDB('settings.json', settings);
    res.json({ success: true, active: b?.active });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// ── QRIS STATIS UPLOAD ──
const qrisUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      const dir = isVercel ? '/tmp' : path.join(__dirname, 'public', 'uploads');
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => {
      cb(null, `qris-static${mimeToSafeExt(file.mimetype)}`);
    }
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (['image/jpeg','image/jpg','image/png','image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('Format harus JPEG/PNG/WebP'));
  }
});

app.post('/admin/qris/upload', requireAdmin, qrisUpload.single('qrisImage'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, message: 'File tidak valid' });
    const settings = await readFresh('settings.json');
    if (!isVercel) {
      settings.qrisStaticImage = `/uploads/${req.file.filename}`;
    } else {
      try { settings.qrisStaticImage = await db.uploadImage(require('fs').readFileSync(req.file.path), req.file.originalname, req.file.mimetype); } catch (e) { return res.json({ success: false, message: e.message }); }
    }
    await writeDB('settings.json', settings);
    res.json({ success: true, path: settings.qrisStaticImage });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.get('/profile/me', requireAuth, (req, res) => {
  if (req.session.isAdmin) {
    const s = readDB('settings.json');
    return res.json({ success: true, user: { id: 'admin', username: s.adminUsername || 'Admin', isAdmin: true, is_reseller: false, photo: null } });
  }
  const users = readDB('users.json');
  const user  = users.find(u => u.id === req.session.userId);
  if (!user) return res.json({ success: false });
  const { password: _, ...safe } = user;
  res.json({ success: true, user: safe });
});

// ── User Dashboard ──
app.get('/dashboard', requireAuth, async (req, res) => {
  // readFresh: histori pembelian & key harus data terbaru dari Supabase,
  // bukan cache basi instance lambda ini (lihat catatan di /check-payment).
  const transactions = await readFresh('transactions.json');
  const user = getSessionUser(req);
  const settings = readDB('settings.json');

  // Filter transaksi milik user ini
  const myTransactions = transactions.filter(t => t.userId === req.session.userId);
  const totalOrders = myTransactions.length;
  const successOrders = myTransactions.filter(t => t.status === 'done').length;
  const pendingOrders = myTransactions.filter(t => t.status === 'pending').length;
  const totalSpent = myTransactions.filter(t => t.status === 'done').reduce((s, t) => s + (t.price || 0), 0);
  const doneTransactions = myTransactions.filter(t => t.status === 'done').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  const recentTransactions = myTransactions.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 20);

  res.render('pages/dashboard', {
    user, settings,
    stats: { totalOrders, successOrders, pendingOrders, totalSpent },
    doneTransactions,
    transactions: recentTransactions,
    walletTransactions: myTransactions.filter(t => t.type === 'deposit' || t.type === 'adjustment').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 15)
  });
});

// ── ARCADE CENTER (Fitur Game Koin) ──────────────────────────────────────
// Setiap 1 order sukses (QRIS maupun bayar pakai saldo) otomatis kasih 1
// koin (lihat /wallet/buy dan /check-payment). Koin dipakai sebagai tiket
// buat main game di Arcade Center — hadiahnya saldo wallet atau voucher.
const GACHA_PRIZES = [
  { id: 'zonk',      label: 'Zonk, coba lagi!',        type: 'zonk',    weight: 45 },
  { id: 'saldo1k',   label: 'Saldo Rp 1.000',           type: 'saldo',   value: 1000,  weight: 20 },
  { id: 'saldo2k',   label: 'Saldo Rp 2.000',           type: 'saldo',   value: 2000,  weight: 12 },
  { id: 'saldo5k',   label: 'Saldo Rp 5.000',           type: 'saldo',   value: 5000,  weight: 8  },
  { id: 'voucher5',  label: 'Voucher Diskon 5%',        type: 'voucher', value: 5,     weight: 8  },
  { id: 'saldo10k',  label: 'Saldo Rp 10.000',          type: 'saldo',   value: 10000, weight: 4  },
  { id: 'voucher10', label: 'Voucher Diskon 10%',       type: 'voucher', value: 10,    weight: 3  },
];
const GACHA_GAMES = { wheel: 'Roda Keberuntungan', dice: 'Kocok Dadu', box: 'Peti Rahasia' };

const rollGachaPrize = (prizeTable) => {
  const table = (Array.isArray(prizeTable) && prizeTable.length) ? prizeTable : GACHA_PRIZES;
  const totalWeight = table.reduce((s, p) => s + p.weight, 0);
  let r = Math.random() * totalWeight;
  for (const p of table) {
    r -= p.weight;
    if (r <= 0) return p;
  }
  return table[0];
};

app.get('/arcade', requireAuth, (req, res) => {
  const user = getSessionUser(req);
  if (!user || user.isAdmin) return res.redirect('/');
  const settings = readDB('settings.json');
  const history = readDB('transactions.json')
    .filter(t => t.type === 'gacha' && t.userId === req.session.userId)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice(0, 15);

  const rawPrizeTable = (settings.gacha && Array.isArray(settings.gacha.prizes) && settings.gacha.prizes.length)
    ? settings.gacha.prizes : GACHA_PRIZES;
  const products = readDB('products.json');
  // Sama seperti /arcade/play: hadiah key yang stok product-nya kosong jangan
  // ikut ditampilkan di roda, biar tidak menjanjikan hadiah yang gak ada.
  const prizeTable = rawPrizeTable.filter(p => {
    if (p.type !== 'key') return true;
    const prod = products.find(pr => pr.id === p.productId);
    return !!(prod && Array.isArray(prod.keys) && prod.keys.length > 0);
  });

  res.render('pages/arcade', { user, settings, coins: user.coins || 0, history, prizeTable: prizeTable.length ? prizeTable : GACHA_PRIZES });
});

app.post('/arcade/play', requireAuth, async (req, res) => {
  if (walletLocks.has(req.session.userId)) {
    return res.json({ success: false, message: 'Masih ada transaksi diproses, tunggu sebentar...' });
  }
  walletLocks.add(req.session.userId);
  const gotArcadeLock = await db.acquireLock(`arcade_${req.session.userId}`);
  if (!gotArcadeLock) {
    walletLocks.delete(req.session.userId);
    return res.json({ success: false, message: 'Masih ada transaksi diproses, tunggu sebentar...' });
  }
  try {
    const { game } = req.body;
    if (!GACHA_GAMES[game]) return res.json({ success: false, message: 'Game tidak dikenal' });

    const users = await readFresh('users.json');
    const user = users.find(u => u.id === req.session.userId);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });
    const coins = user.coins || 0;
    if (coins < 1) return res.json({ success: false, message: 'Koin kamu habis. Order dulu yuk buat dapat koin (1 order = 1 koin)!' });

    user.coins = coins - 1;

    const settings = await readFresh('settings.json');
    const rawPrizeTable = (settings.gacha && Array.isArray(settings.gacha.prizes) && settings.gacha.prizes.length)
      ? settings.gacha.prizes : GACHA_PRIZES;

    const products = await readFresh('products.json');
    // Hadiah tipe 'key' yang product-nya sudah habis stok jangan ikut diundi —
    // supaya user tidak dijanjikan key yang ternyata gak ada.
    let activePrizeTable = rawPrizeTable.filter(p => {
      if (p.type !== 'key') return true;
      const prod = products.find(pr => pr.id === p.productId);
      return !!(prod && Array.isArray(prod.keys) && prod.keys.length > 0);
    });
    if (!activePrizeTable.length) activePrizeTable = [{ id: 'zonk', label: 'Zonk, coba lagi!', type: 'zonk', weight: 1 }];

    let prize = rollGachaPrize(activePrizeTable);
    let voucherCode = null;
    let wonKey = null;
    let wonProductName = null;

    if (prize.type === 'saldo') {
      user.balance = (user.balance || 0) + prize.value;
    } else if (prize.type === 'voucher') {
      voucherCode = 'GACHA-' + crypto.randomBytes(3).toString('hex').toUpperCase();
      const vouchers = await readFresh('vouchers.json');
      vouchers.push({
        id: uuidv4(), code: voucherCode, type: 'percent', value: prize.value,
        active: true, maxUses: 1, usedCount: 0, perUserLimit: 1, minPurchase: 0,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        source: 'gacha', ownerId: user.id, usages: [],
        createdAt: new Date().toISOString()
      });
      await writeDB('vouchers.json', vouchers);
    } else if (prize.type === 'key') {
      const product = products.find(pr => pr.id === prize.productId);
      if (product?.keys?.length > 0) {
        // Prioritaskan key generic (tanpa format "KEY:DAYS"); kalau tidak ada,
        // ambil apa saja dan buang penanda durasinya karena gacha tidak
        // punya konsep durasi seperti pembelian biasa.
        const idx = product.keys.findIndex(k => !k.includes(':'));
        const raw = idx !== -1 ? product.keys.splice(idx, 1)[0] : product.keys.shift();
        wonKey = raw.split(':')[0];
        wonProductName = product.name;
        product.sold = (product.sold || 0) + 1;
        await writeDB('products.json', products);
      } else {
        // Race condition: stok habis tepat saat mau diambil (2 user gacha
        // bersamaan). Jangan biarkan user rugi koin tanpa dapat apa-apa —
        // kasih saldo pengganti kecil.
        user.balance = (user.balance || 0) + 2000;
        prize = { ...prize, type: 'saldo', value: 2000, label: `Saldo Rp 2.000 (pengganti, stok key "${prize.label}" habis)` };
      }
    }

    await writeDB('users.json', users);

    const transactions = await readFresh('transactions.json');
    transactions.push({
      id: uuidv4(), type: 'gacha', userId: user.id, game, gameLabel: GACHA_GAMES[game],
      prizeId: prize.id, prizeLabel: prize.label, prizeType: prize.type,
      prizeValue: prize.value || 0, voucherCode, wonKey, wonProductName,
      status: 'done', createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('transactions.json', transactions);

    res.json({
      success: true,
      prize: { label: prize.label, type: prize.type, value: prize.value || 0, voucherCode, key: wonKey, productName: wonProductName },
      coins: user.coins, balance: user.balance || 0
    });
  } catch (e) {
    console.error('[arcade/play] error:', e.message);
    res.json({ success: false, message: 'Terjadi kesalahan: ' + e.message });
  } finally {
    walletLocks.delete(req.session.userId);
    await db.releaseLock(`arcade_${req.session.userId}`);
  }
});

// Product routes
app.get('/buy/:id', requireAuth, async (req, res) => {
  // PENTING — FIX BUG: sebelumnya pakai readDB() (baca cache in-memory
  // proses ini doang, TANPA cek apakah masih fresh), bukan readFresh().
  // Di Vercel (serverless multi-instance), kalau admin edit harga produk,
  // update itu tersimpan benar ke Supabase — tapi instance lain yang sedang
  // melayani request customer di /buy/:id ini masih punya cache LAMA di
  // memorinya sendiri, dan readDB() tidak pernah tahu cache itu sudah basi.
  // Akibatnya: harga baru yang diedit admin tidak pernah muncul ke customer
  // sampai instance itu kebetulan cold-start ulang. readFresh() selalu ambil
  // data terbaru langsung dari Supabase, jadi update harga langsung akurat.
  // Tampilan halaman beli cukup pakai cache 8 detik (readSmart) -- jauh lebih cepat daripada
  // tarik seluruh products.json dari Supabase tiap buka halaman. Harga & stok TETAP diverifikasi ulang
  // pakai readFresh saat checkout (/create-order, /wallet/buy), jadi tidak ada risiko salah harga.
  const products = await readSmart('products.json');
  const product = products.find(p => p.id === req.params.id);

  if (!product || product.status !== 'active') {
    return res.redirect('/');
  }

  // Pakai res.locals.settings yang sudah di-fetch oleh middleware (readFresh fallback)
  const settings = res.locals.settings || await readFresh('settings.json');
  const user = res.locals.user || getSessionUser(req);

  const isReseller = !!(user?.is_reseller);
  const resellerDiscount = settings.resellerDiscount || 20;
  const allKeys = product.keys || [];
  const genericKeys = allKeys.filter(k => !k.includes(':'));
  if (product.items) {
    product.items = product.items.map(item => {
      // FIX: pakai parseItemLabel() yang terima format baru ("1 JAM"/"1
      // HARI"/"1 MENIT") maupun lama ("1 DAYS") -- sebelumnya regex di sini
      // cuma cari suffix "DAYS", jadi label baru "1 JAM" gagal match dan
      // days jadi null (stok/harga match jadi salah untuk produk yang sudah
      // dipakai fitur unit Jam/Menit).
      const { days, unit } = parseItemLabel(item.l);
      // BUG FIX: sebelumnya "stok" di sini SELALU dihitung dari product.keys
      // (stok manual) doang, nggak peduli sama sekali stockSource/stockMode
      // per-varian. Akibatnya produk mode 'auto' (key digenerate on-demand
      // dari Reseller API, keys manual memang sengaja kosong) selalu kehitung
      // stok=0 di sini. buy.ejs versi terbaru sudah nggak baca field `stok`
      // ini lagi (dia hitung sendiri dari pricingOptions[idx].stockSource),
      // jadi bug ini sebenarnya sudah "netral" di tampilan sekarang -- tapi
      // field ini tetap dikirim ke view/JS lain, jadi tetap disamakan
      // logikanya dengan resolveStockSourceForDays() di atas biar konsisten
      // & nggak jadi jebakan buat kode lain yang mungkin masih baca `item.stok`.
      // vipibmstore ('auto') dicabut total -- cuma 'ghostseller' yang dianggap
      // unlimited di sini sekarang.
      const stockOpt = days ? findPricingOpt(product, days, unit) : null;
      const variantStockSource = isAutoStockSource(stockOpt?.stockSource) ? stockOpt.stockSource : 'manual';
      let stok;
      if (isAutoStockSource(variantStockSource)) {
        stok = Infinity;
      } else if (days) {
        const tagged = allKeys.filter(k => {
          const t = parseKeyTag(k);
          return t.days === days && t.unit === unit;
        }).length;
        stok = tagged > 0 ? tagged : genericKeys.length;
      } else {
        stok = genericKeys.length;
      }
      // Prioritas harga reseller: 1) harga manual per-produk jika ada,
      // 2) harga dari pricingOptions, 3) fallback ke global diskon %
      let computedResellerPrice = null;
      if (isReseller) {
        if (item.reseller_price != null && item.reseller_price >= 0) {
          computedResellerPrice = item.reseller_price;
        } else {
          // Cek di pricingOptions
          const pOpt = findPricingOpt(product, days, unit);
          if (pOpt?.reseller_price != null && pOpt.reseller_price >= 0) {
            computedResellerPrice = pOpt.reseller_price;
          } else {
            computedResellerPrice = Math.round(item.p * (1 - resellerDiscount / 100));
          }
        }
      }
      return { ...item, stok, reseller_price: computedResellerPrice, flash_price: flashPriceOf(product, item.p) };
    });
  }

  // Cek apakah user sudah pernah membeli (transaksi sukses) produk ini
  const transactions = await readSmart('transactions.json'); // cuma buat flag hasPurchased (UI) -> cache 30 dtk cukup, hemat download blob besar
  const hasPurchased = transactions.some(t =>
    t.userId === user?.id &&
    t.productId === product.id &&
    t.status === 'done'
  );

  // Varian provider yang kosong / maintenance -> tampil "Habis" (tanpa mengubah cache produk).
  const providerOut = await providerAvailability(product, settings);
  const productView = Array.isArray(product.pricingOptions) && Object.keys(providerOut).length
    ? { ...product, pricingOptions: product.pricingOptions.map((o, i) => ({ ...o, providerOut: !!providerOut[i] })) }
    : product;
  // Ada yang menunggu stok produk ini & sekarang ready -> kabari (jarang terjadi, hanya bila ada antrean).
  try {
    const waitRows = await readSmart('restocknotify.json');
    if ((Array.isArray(waitRows) ? waitRows : []).some(r => r.productId === product.id && !r.notifiedAt)) {
      await notifyRestockForProduct(product.id);
    }
  } catch (e) { /* abaikan */ }

  res.render('pages/buy', { product: toPublicProduct(productView), settings, user, isReseller, hasPurchased });
});

app.post('/create-order', requireAuth, async (req, res) => {
  try {
    // Kebijakan wajib GensPay (15 Agu 2026): maks 30 request/3 menit per
    // pengguna untuk generate QRIS -- lihat checkPaymentRateLimit di atas.
    if (!checkPaymentRateLimit(req.session.userId)) {
      return res.json({ success: false, message: 'Terlalu banyak percobaan transaksi. Coba lagi dalam beberapa menit.' });
    }
    const { productId, duration, customerName, wa, voucherCode } = req.body;
    const products = await readFresh('products.json');
    const product = products.find(p => p.id === productId);
    const qty = parseQty(req.body.qty, await readFresh('settings.json'));

    if (!product || product.status !== 'active') return res.json({ success: false, message: 'Produk tidak ditemukan' });
    // Produk dengan stockSource 'ghostseller' (per-varian) generate key
    // on-demand saat pembayaran dikonfirmasi (lihat finalizeConfirmedPayment)
    // — tidak butuh product.keys, jadi lewati cek stok lokal untuk varian
    // itu. Selain itu (termasuk data lama yang masih ke-tag 'auto' dari
    // vipibmstore yang sudah dicabut total) WAJIB ada product.keys — lihat
    // catatan identik di /wallet/buy soal kenapa ini penting.
    //
    // BUG (ditemukan & fix Sep 2026): sama persis kejadiannya kayak di
    // /wallet/buy -- cek ini sebelumnya jalan pakai `duration` MENTAH
    // (label teks "1 HARI"), bukan `selectedDays` numerik, jadi
    // resolveStockSourceForDays() SELALU gagal cocok dan varian GhostSeller
    // manapun (walau mapping-nya sudah benar) selalu dianggap "Stok habis".
    // Dipindah ke bawah, setelah selectedDays numerik selesai di-resolve.

    // Support pricingOptions (deem style: {days,price}) dan items (lama: {l,p})
    // Varian = (angka, satuan) -- lihat resolveVariant().
    const variant = resolveVariant(product, duration);
    if (!variant) return res.json({ success: false, message: 'Durasi tidak valid' });
    let price = variant.price;
    const selectedDays = variant.selectedDays, selectedUnit = variant.selectedUnit;

    if (!isAutoStockSource(resolveStockSourceForDays(product, selectedDays, selectedUnit)) && (!product.keys || product.keys.length === 0)) {
      return res.json({ success: false, message: 'Stok habis' });
    }
    if (!isAutoStockSource(resolveStockSourceForDays(product, selectedDays, selectedUnit)) && countManualKeys(product, selectedDays, selectedUnit) < qty) {
      return res.json({ success: false, message: `Stok tidak cukup untuk ${qty} key. Kurangi jumlah beli.` });
    }
    if (await isVariantProviderOut(product, selectedDays, selectedUnit, res.locals.settings || await readFresh('settings.json'))) {
      return res.json({ success: false, message: 'Stok habis' });
    }


    // FIX: pakai readFresh (bukan readDB) — settings ini dipakai untuk
    // menghitung harga FINAL transaksi (diskon reseller %), jadi harus
    // selalu data terbaru dari Supabase, bukan cache in-memory instance ini
    // yang bisa saja masih menyimpan angka diskon lama.
    const settings = await readFresh('settings.json');
    // Terapkan harga reseller: gunakan harga manual per-produk jika ada,
    // fallback ke global diskon % jika tidak ada
    const orderUser = getSessionUser(req);
    if (orderUser?.is_reseller) {
      // Cari item yang sesuai untuk cek reseller_price manual
      const matchedItem = findItemByDuration(product, duration);
      const matchedOpt = findPricingOpt(product, selectedDays, selectedUnit);
      const manualResellerPrice = matchedItem?.reseller_price ?? matchedOpt?.reseller_price ?? null;
      if (manualResellerPrice != null && manualResellerPrice >= 0) {
        price = manualResellerPrice;
      } else {
        const disc = settings.resellerDiscount || 20;
        price = Math.round(price * (1 - disc / 100));
      }
    }

    if (variant.flashPrice != null) price = Math.min(price, variant.flashPrice);
    price = price * qty;

    // Terapkan voucher (setelah diskon reseller)
    let voucherDiscount = 0, appliedVoucher = null, originalPrice = price;
    if (voucherCode && voucherCode.trim()) {
      const vResult = await validateVoucher(voucherCode, price, req.session.userId);
      if (vResult.valid) {
        voucherDiscount = vResult.discount;
        price = vResult.finalPrice;
        appliedVoucher = vResult.voucher;
      } else {
        return res.json({ success: false, message: 'Voucher: ' + vResult.error });
      }
    }

    const qrisMode = settings.qrisMode || 'static';
    const orderId = `VR-${Date.now()}`;
    const refId = uuidv4();
    const orderCode = generateOrderCode();

    let qrString = null, isStatic = false, gatewayRef = null, totalPayment = price, expiredAt = null, fallbackReason = null;

    if (qrisMode === 'static') {
      if (!settings.qrisStaticImage) return res.json({ success: false, message: 'Upload gambar QRIS di admin panel terlebih dahulu.' });
      isStatic = true;
    } else {
      try {
        const r = await createQRISPayment(orderId, price, settings);
        qrString = r.qr_string;
        gatewayRef = r.gateway_ref || null;
        totalPayment = r.total_payment || price;
        expiredAt = r.expired_at || null;
      } catch (error) {
        // Sama seperti /wallet/topup: kalau createQRISPayment gagal (IP
        // diblokir gateway, dsb), sebelumnya diam-diam jatuh ke static tanpa
        // jejak -- transaksi jadi butuh konfirmasi manual terus dan
        // kelihatan seperti "auto payment masih bug". Sekarang dicatat.
        console.warn(`[create-order] createQRISPayment (${qrisMode}) gagal, fallback ke static:`, error.message);
        // Tidak lagi diam-diam pindah ke QRIS statis; pembeli diberi tahu jujur, penyebab asli ada di log.
        return res.json({ success: false, message: 'Pembayaran QRIS sedang gangguan. Coba lagi sebentar, atau hubungi admin.' });
      }
    }

    const transactions = await readFresh('transactions.json');

    // Cegah transaksi duplikat: tolak jika ada pending untuk produk yang sama dalam 30 menit
    const existingPending = transactions.find(t =>
      t.userId === req.session.userId &&
      t.productId === productId &&
      t.status === 'pending' &&
      (Date.now() - new Date(t.createdAt).getTime()) < 30 * 60 * 1000
    );
    if (existingPending) {
      return res.json({ success: false, message: 'Kamu masih memiliki pesanan pending untuk produk ini. Selesaikan pembayaran atau tunggu 30 menit.' });
    }

    transactions.push({
      id: refId, orderId, code: orderCode,
      userId: req.session.userId, productId: product.id, productName: product.name,
      duration, selectedDays, selectedUnit, qty,
      originalPrice: voucherDiscount > 0 ? originalPrice : undefined,
      voucherCode: appliedVoucher ? appliedVoucher.code : undefined,
      voucherDiscount: voucherDiscount > 0 ? voucherDiscount : undefined,
      price, totalPayment,
      customerName, wa, qrString, isStatic,
      paymentGateway: isStatic ? null : qrisMode,
      gatewayRef,
      fallbackReason,
      status: 'pending', key: null,
      createdAt: new Date().toISOString(), time: formatDate()
    });
    await writeDB('transactions.json', transactions);

    // Catat pemakaian voucher jika dipakai
    if (appliedVoucher) {
      const vouchers = await readFresh('vouchers.json');
      const v = vouchers.find(v => v.id === appliedVoucher.id);
      if (v) {
        v.usedCount = (v.usedCount || 0) + 1;
        v.usages = v.usages || [];
        v.usages.push({ userId: req.session.userId, usedAt: new Date().toISOString(), orderId: refId });
        await writeDB('vouchers.json', vouchers);
      }
    }

    res.json({ success: true, refId, orderId, qrString, orderCode, isStatic, totalPayment, expiredAt,
      voucherDiscount: voucherDiscount || undefined,
      qrisStaticImage: isStatic ? settings.qrisStaticImage : null });
  } catch (error) {
    console.error('[create-order] error:', error.message);
    res.json({ success: false, message: 'Terjadi kesalahan: ' + error.message });
  }
});

// Proses order yang statusnya SUDAH dipastikan paid=true: kirim key / tambah
// saldo / upgrade reseller. Diekstrak jadi fungsi terpisah supaya bisa dipakai
// dari 2 jalur:
//   1) /check-payment  → dipanggil polling dari browser pembeli
//   2) /webhook/genspay → dipanggil server-to-server oleh GensPay
// Sebelumnya HANYA jalur (1) yang ada. Kalau pembeli menutup tab/app setelah
// bayar (sangat umum — orang bayar lewat app bank/e-wallet lalu langsung
// keluar), polling browser berhenti dan tidak ada apapun di server yang
// memproses ulang → key tidak pernah terkirim walau uang sudah masuk. Ini
// akar penyebab bug "banyak yang gak ke-send otomatis". Webhook menutup celah
// itu karena jalan di server, tidak bergantung pembeli membuka halaman.
async function finalizeConfirmedPayment(refId) {
  // LOCK LINTAS-INSTANCE (fix bug "2 key terkirim, 1 hasilnya ikut kebawa"):
  // processingOrders di route /check-payment cuma proteksi DALAM 1 instance
  // lambda saja. Di Vercel, 2 request nyaris bersamaan (polling browser +
  // webhook GensPay, atau 2 polling dari 2 instance berbeda) bisa mendarat di
  // instance SERVERLESS BERBEDA — instance B tidak tahu instance A sedang
  // memproses, jadi keduanya lolos readFresh + splice key sendiri-sendiri,
  // hasilnya 2 key kepotong dari stok padahal pembayarannya cuma 1. Fix-nya:
  // rebut lock atomik di tabel Supabase (unique constraint = atomic di level
  // DB, beda instance/proses tetap saling kenal) SEBELUM masuk ke bagian
  // kirim key / tambah saldo / upgrade reseller.
  const gotLock = await db.acquireLock(`order_${refId}`);
  if (!gotLock) {
    // Instance/proses lain sedang menyelesaikan order ini — jangan ikut
    // proses, cukup balas pending; pemanggil berikutnya bakal lihat 'done'.
    return { success: true, status: 'pending' };
  }
  try {
    // Re-ambil transaksi paling fresh sekali lagi tepat sebelum diproses —
    // mengecilkan window race kalau ada 2 pemanggil nyaris bersamaan.
    const transactionsRecheck = await readFresh('transactions.json');
    const freshTx = transactionsRecheck.find(t => t.id === refId);
    if (!freshTx) return { success: false, message: 'Transaksi tidak ditemukan' };
    const idxTx = transactionsRecheck.findIndex(t => t.id === refId);

    // Jika transaksi reseller, upgrade status user
    if (freshTx.type === 'reseller') {
      if (freshTx.status === 'done') return { success: true, status: 'done', type: 'reseller' };
      const users = await readFresh('users.json');
      const u = users.find(u => u.id === freshTx.userId);
      if (u) {
        u.is_reseller = true;
        u.role = 'reseller';
        u.reseller_since = new Date().toISOString();
        u.reseller_code = 'RSL-' + u.username.toUpperCase().slice(0, 4) + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
        await writeDB('users.json', users);
      }
      freshTx.status = 'done';
      freshTx.paidAt = new Date().toISOString();
      if (idxTx !== -1) transactionsRecheck[idxTx] = freshTx;
      await writeDB('transactions.json', transactionsRecheck);
      return { success: true, status: 'done', type: 'reseller' };
    }

    // Jika transaksi top up saldo wallet, kreditkan saldo user
    if (freshTx.type === 'deposit') {
      if (freshTx.status === 'done') {
        const uAlready = (await readFresh('users.json')).find(u => u.id === freshTx.userId);
        return { success: true, status: 'done', type: 'deposit', balance: uAlready?.balance || 0 };
      }
      const users = await readFresh('users.json');
      const u = users.find(u => u.id === freshTx.userId);
      if (u) {
        u.balance = (u.balance || 0) + (freshTx.amount || freshTx.price || 0);
        await writeDB('users.json', users);
      }
      freshTx.status = 'done';
      freshTx.paidAt = new Date().toISOString();
      if (idxTx !== -1) transactionsRecheck[idxTx] = freshTx;
      await writeDB('transactions.json', transactionsRecheck);
      return { success: true, status: 'done', type: 'deposit', balance: u?.balance || 0 };
    }

    if (freshTx.status === 'done') {
      return { success: true, status: 'done', key: freshTx.key, code: freshTx.code, outOfStock: !freshTx.key && !!freshTx.outOfStock, stockError: freshTx.stockError || null };
    }

    const products = await readFresh('products.json');
    const product = products.find(p => p.id === freshTx.productId);
    let key = null;
    let outOfStock = false;
    let keyError = null;
    let gotKeys = 0, partialMsg = null;

    if (product) {
      // idempotencyKey = freshTx.id (STABIL per transaksi) — penting untuk
      // produk stockMode 'auto': kalau fungsi ini somehow terpanggil ulang
      // untuk refId yang sama (di luar acquireLock di atas), Reseller API
      // akan mengenali Idempotency-Key yang sama dan me-return response yang
      // sama persis alih-alih generate key baru / motong saldo reseller lagi.
      const settingsForKey = await readFresh('settings.json');
      const wantQty = Math.max(1, parseInt(freshTx.qty, 10) || 1);
      const keysRes = await resolveProductKeys(product, freshTx.selectedDays, settingsForKey, {
        selectedUnit: txUnit(freshTx),
        customerReference: freshTx.customerName || freshTx.code,
        target: freshTx.wa || undefined,
        idempotencyKey: freshTx.id
      }, wantQty);
      gotKeys = keysRes.keys.length;
      key = gotKeys ? keysRes.keys.join('\n') : null;
      outOfStock = !key;
      keyError = keysRes.error || null;
      if (key && gotKeys < wantQty) partialMsg = `Hanya ${gotKeys} dari ${wantQty} key terkirim. ${keyError || ''}`.trim();
    }

    if (key) {
      product.sold = (product.sold || 0) + gotKeys;
      await writeDB('products.json', products);
      // Fitur Game Koin: 1 order sukses = 1 koin
      const usersForCoin = await readFresh('users.json');
      const buyerForCoin = usersForCoin.find(u => u.id === freshTx.userId);
      if (buyerForCoin) {
        buyerForCoin.coins = (buyerForCoin.coins || 0) + gotKeys;
        await writeDB('users.json', usersForCoin);
      }
      await awardReferral(freshTx.userId, Number(freshTx.totalPayment || freshTx.price || 0));
    } else {
      // Stok habis — jangan kirim key palsu. Tandai transaksi & beri tahu admin via WA.
      outOfStock = true;
    }

    freshTx.status = 'done';
    freshTx.key = key;
    freshTx.outOfStock = outOfStock;
    // Simpan alasan spesifik (kalau ada, mis. error dari Reseller API) supaya
    // admin bisa lihat detail penyebabnya di panel, bukan cuma tahu "gagal"
    // tanpa konteks. Dipakai badge "❌ Gagal (Stok Habis)" di admin.ejs.
    freshTx.stockError = outOfStock ? (keyError || 'Stok habis - tidak ada key tersedia untuk produk ini') : (partialMsg || null);
    if (key && gotKeys < (freshTx.qty || 1)) { freshTx.deliveredQty = gotKeys; freshTx.partial = true; }
    freshTx.paidAt = new Date().toISOString();
    if (idxTx !== -1) transactionsRecheck[idxTx] = freshTx;
    await writeDB('transactions.json', transactionsRecheck);

    if (outOfStock || partialMsg) {
      const settingsForNotif = await readFresh('settings.json');
      const reasonLine = (partialMsg || keyError) ? `Alasan: ${partialMsg || keyError}\n\n` : '\n';
      const waMsg = `⚠️ ${partialMsg ? 'STOK KURANG (PARSIAL)' : 'STOK HABIS'} - Pesanan butuh diproses manual!\n\n` +
        (freshTx.qty > 1 ? `Qty: ${freshTx.qty}\n` : '') +
        `Order: ${freshTx.code}\n` +
        `Produk: ${freshTx.productName}\n` +
        `Customer: ${freshTx.customerName} (${freshTx.wa || '-'})\n` +
        `Total: Rp ${Number(freshTx.price).toLocaleString('id-ID')}\n\n` +
        reasonLine +
        `Pembayaran sudah masuk tapi key belum terkirim. Segera proses key manual ke pembeli.`;
      sendWhatsAppNotif(settingsForNotif.contact?.whatsapp, waMsg, settingsForNotif).catch(() => {});
    }

    const notifs = await readFresh('notifications.json');
    const buyer = (await readFresh('users.json')).find(u => u.id === freshTx.userId);
    notifs.unshift({ id: uuidv4(), type: 'purchase', buyerName: freshTx.customerName,
      buyerPhoto: buyer?.photo || null, productName: freshTx.productName,
      price: freshTx.price, time: freshTx.paidAt, timeStr: formatDate(new Date(freshTx.paidAt)) });
    await writeDB('notifications.json', notifs.slice(0, 50));

    return { success: true, status: 'done', key, code: freshTx.code, outOfStock };
  } finally {
    // Selalu lepas lock, baik sukses maupun error, supaya order ini bisa
    // dicoba lagi di pemanggilan berikutnya kalau tadi gagal di tengah jalan.
    await db.releaseLock(`order_${refId}`);
  }
}

// ══════════════════════════════════════════════════════════════════
// WEBHOOK PAKASIR — dipanggil server-to-server oleh Pakasir begitu
// pembayaran QRIS sukses & dana masuk, TANPA bergantung pembeli membuka
// atau tetap membuka halaman pembayaran.
//
// CARA AKTIFKAN: buka dashboard Pakasir → pilih proyek → "Edit Proyek" →
// isi kolom "Webhook URL" dengan:
//   https://domainkamu.com/webhook/pakasir
// ══════════════════════════════════════════════════════════════════
app.post('/webhook/pakasir', async (req, res) => {
  try {
    const { order_id, project, status, amount } = req.body || {};
    if (!order_id) return res.status(400).json({ success: false, message: 'order_id kosong' });

    const settings = await readFresh('settings.json');
    // Pastikan webhook ini memang untuk project Pakasir kita sendiri, bukan
    // request nyasar/di-spoof orang lain yang menebak URL webhook.
    if (project && settings.pakasir?.project && project !== settings.pakasir.project) {
      return res.status(400).json({ success: false, message: 'Project tidak cocok' });
    }

    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.orderId === order_id);
    if (!transaction) return res.status(404).json({ success: false, message: 'Transaksi tidak ditemukan' });

    if (transaction.status === 'done') return res.json({ success: true, status: 'already_done' });
    if (transaction.isStatic) return res.json({ success: true, status: 'ignored_static' });

    // FIX BUG KEAMANAN: sebelumnya kalau body webhook mengaku status=completed
    // TAPI amount-nya tidak cocok dengan transaction.price, itu tetap lolos
    // sebagai fallback saat API re-verifikasi gagal — celah spoofing kalau
    // endpoint webhook ini ketebak orang lain (kirim POST manual order_id lama
    // + status completed). Sekarang, kalau body menyertakan amount, WAJIB
    // cocok persis dengan transaction.price sebelum dianggap kandidat 'paid'.
    // FIX BUG "key gak ke-kirim otomatis walau sudah bayar": sebelumnya
    // amount dari body webhook HANYA dibandingkan ke transaction.price (harga
    // dasar produk). Padahal Pakasir menambahkan KODE UNIK ke nominal QRIS
    // supaya tiap transaksi bisa dibedakan (mis. harga dasar Rp13.000 tapi
    // yang harus ditransfer & dilaporkan Pakasir di webhook Rp13.341) — nilai
    // ini sudah kita simpan sendiri sebagai transaction.totalPayment saat
    // order dibuat (lihat /create-order). Karena amount webhook (totalPayment)
    // hampir tidak pernah sama persis dengan transaction.price, validasi lama
    // SELALU gagal untuk transaksi ber-kode-unik → webhook menolak memproses
    // padahal pembayarannya sah, dan kalau pembeli sudah menutup tab (polling
    // browser berhenti), key tidak pernah terkirim sama sekali walau uang
    // sudah masuk. Sekarang: terima kalau amount cocok salah satu dari
    // transaction.price ATAU transaction.totalPayment.
    const bodyAmount = amount !== undefined ? parseInt(amount) : null;
    const expectedAmounts = [parseInt(transaction.price), parseInt(transaction.totalPayment ?? transaction.price)];
    const amountMatches = bodyAmount === null || expectedAmounts.includes(bodyAmount);
    if (!amountMatches) {
      console.error(`[webhook-pakasir] amount body (${bodyAmount}) tidak cocok dengan transaction.price/totalPayment (${expectedAmounts.join(' atau ')}) untuk order ${order_id} — ditolak`);
      return res.status(400).json({ success: false, message: 'Amount tidak cocok' });
    }

    // Pakasir sendiri menyarankan tidak percaya body webhook mentah-mentah —
    // re-verifikasi ke API transactiondetail pakai amount ASLI (transaction.price).
    // PENTING: pakai checkPaymentStatusPakasir LANGSUNG (bukan dispatcher),
    // supaya webhook ini selalu konsisten verifikasi ke Pakasir apapun
    // qrisMode yang aktif sekarang di panel admin.
    let paid = false;
    let verifiedByApi = false;
    try {
      const r = await checkPaymentStatusPakasir(transaction.orderId, transaction.price, settings);
      const st = (r.transaction?.status || r.status || '').toLowerCase();
      paid = ['completed','success','paid','settlement','capture','complete','authorize','accepted'].includes(st);
      verifiedByApi = true;
    } catch (e) {
      console.error(`[webhook-pakasir] Gagal re-verifikasi order ${order_id} ke API PakKasir, pakai status dari body webhook:`, e.message);
      // Kalau re-verifikasi API gagal (mis. network), tetap lanjut pakai status
      // dari body webhook sebagai fallback — TAPI amount di body sudah wajib
      // cocok (dicek di atas), jadi fallback ini tidak lagi bisa dipicu cuma
      // dengan menebak order_id + kirim status completed tanpa amount benar.
      paid = String(status || '').toLowerCase() === 'completed';
    }

    if (!paid) return res.json({ success: true, status: 'not_paid_yet' });
    if (!verifiedByApi) {
      console.warn(`[webhook-pakasir] order ${order_id} di-finalize dari fallback body webhook (API re-verifikasi gagal), bukan dari API PakKasir langsung`);
    }

    const result = await finalizeConfirmedPayment(transaction.id);
    return res.json(result);
  } catch (error) {
    console.error('[webhook-pakasir] error:', error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// ══════════════════════════════════════════════════════════════════
// WEBHOOK GENSPAY — dipanggil server-to-server oleh GensPay begitu
// pembayaran QRIS sukses & dana masuk, TANPA bergantung pembeli membuka
// atau tetap membuka halaman pembayaran. ← FIX bug utama "key gak
// ke-send otomatis": sebelumnya satu-satunya jalur konfirmasi cuma
// polling dari browser pembeli di /check-payment, yang otomatis berhenti
// begitu pembeli tutup tab/app setelah bayar.
//
// CARA AKTIFKAN: buka dashboard GensPay → pilih project → isi kolom
// "Webhook URL" dengan:
//   https://domainkamu.com/webhook/genspay
//
// 📖 Dokumentasi Integrasi: https://genspay.my.id/docs (Swagger API)
// Base URL API: https://genspay.my.id/api/v1
// ══════════════════════════════════════════════════════════════════
app.post('/webhook/genspay', async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const apiKey = (settings.genspay?.apiKey || process.env.GENSPAY_API_KEY || '').trim();
    const signatureHeader = req.headers['x-genspay-signature'];
    if (!apiKey || !signatureHeader) { logWebhook('genspay', { result: 'no_apikey_or_signature' }); return res.status(401).send('Unauthorized'); }

    // FIX: pakai req.rawBody (string mentah, lihat opsi `verify` di
    // express.json() setup di atas) -- BUKAN JSON.stringify(req.body) ulang.
    // req.body adalah hasil PARSE dari raw body; re-serialize objek yang
    // sudah di-parse tidak dijamin menghasilkan string yang identik persis
    // dengan raw body asli (urutan key bisa berubah), jadi hash yang dihitung
    // dari situ TIDAK PERNAH match signature asli dari GensPay. Ini salah
    // satu penyebab webhook GensPay selalu ditolak sebagai "invalid signature"
    // walau body-nya sebenarnya sah.
    if (!req.rawBody) { logWebhook('genspay', { result: 'no_raw_body' }); return res.status(401).send('Unauthorized: Raw body tidak tersedia'); }
    const computedSignature = crypto.createHash('sha256')
      .update(req.rawBody + apiKey)
      .digest('hex');

    // Perbandingan tahan timing-attack
    const sigA = Buffer.from(String(signatureHeader));
    const sigB = Buffer.from(computedSignature);
    if (sigA.length !== sigB.length || !crypto.timingSafeEqual(sigA, sigB)) {
      logWebhook('genspay', { result: 'invalid_signature', orderId: req.body?.data?.order_id || null });
      return res.status(401).send('Unauthorized: Invalid Signature');
    }

    // FIX BUG BESAR: sebelumnya event dicek === 'payment.success', TAPI
    // dokumentasi resmi GensPay (genspay.my.id/docs bagian "7. WEBHOOK
    // NOTIFIKASI") jelas menyatakan event-nya adalah "transaction.updated" --
    // "payment.success" TIDAK PERNAH dikirim GensPay sama sekali. Akibatnya
    // SEMUA webhook yang masuk selama ini langsung di-skip di baris ini,
    // walau signature-nya valid dan pembayaran beneran sukses. Ini akar
    // utama laporan "auto-send masih gagal" / "masih bug" berulang kali.
    const { event, data } = req.body || {};
    if (event !== 'transaction.updated' || !data?.order_id) { logWebhook('genspay', { result: 'event_not_matched', event, orderId: data?.order_id || null }); return res.status(200).send('OK'); }

    const order_id = data.order_id;
    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.orderId === order_id);
    if (!transaction) { logWebhook('genspay', { result: 'transaction_not_found', orderId: order_id }); return res.status(200).send('OK'); }

    if (transaction.status === 'done') { logWebhook('genspay', { result: 'already_done', orderId: order_id }); return res.status(200).send('OK'); }
    if (transaction.isStatic) { logWebhook('genspay', { result: 'is_static', orderId: order_id }); return res.status(200).send('OK'); }

    // FIX: dokumentasi resmi GensPay TIDAK menyediakan endpoint GET cek
    // status manual (lihat catatan panjang di checkPaymentStatusGenspay di
    // atas) -- fungsi itu sekarang SELALU reject kalau dipanggil. Signature
    // body webhook ini SUDAH diverifikasi di atas, jadi data.status di body
    // ini sudah bisa dipercaya sebagai sumber kebenaran satu-satunya,
    // sesuai instruksi resmi: status "SUCCESS" (huruf besar) = lunas.
    const status = (data.status || '').toUpperCase();
    const paid = status === 'SUCCESS';
    if (!paid && (status === 'EXPIRED' || status === 'FAILED')) {
      transaction.status = 'expired';
      await writeDB('transactions.json', transactions);
    }

    if (paid) {
      await finalizeConfirmedPayment(transaction.id);
      logWebhook('genspay', { result: 'finalized', orderId: order_id });
    } else {
      logWebhook('genspay', { result: 'not_paid', orderId: order_id, statusFromWebhook: status || '(kosong)' });
    }
    res.status(200).send('OK');
  } catch (error) {
    console.error('[webhook-genspay] error:', error.message);
    res.status(200).send('OK'); // tetap 200 biar GensPay tidak retry terus akibat error internal kita
  }
});

// ══════════════════════════════════════════════════════════════════
// WEBHOOK STENLY — dipanggil server-to-server oleh stenly.id begitu
// pembayaran QRIS sukses (event "payment.status_updated"). Signature
// HMAC-SHA256 pakai Webhook Secret (whsec_...) yang TERPISAH dari Secret
// Key -- lihat dokumentasi resmi stenly.id, tabel "Autentikasi & Format
// Keys". Docs mereka juga bilang "Retry otomatis belum tersedia", beda
// dari GensPay (retry 5x) -- kalau handler ini gagal, TIDAK ada percobaan
// ulang dari sisi mereka.
// ══════════════════════════════════════════════════════════════════
app.post('/webhook/stenly', async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const webhookSecret = (settings.stenly?.webhookSecret || process.env.STENLY_WEBHOOK_SECRET || '').trim();
    const signatureHeader = req.headers['x-stenly-signature'];
    if (!webhookSecret || !signatureHeader) { logWebhook('stenly', { result: 'no_secret_or_signature' }); return res.status(401).json({ received: false }); }
    if (!req.rawBody) { logWebhook('stenly', { result: 'no_raw_body' }); return res.status(401).json({ received: false }); }

    const computedSignature = crypto.createHmac('sha256', webhookSecret).update(req.rawBody).digest('hex');
    const sigA = Buffer.from(String(signatureHeader));
    const sigB = Buffer.from(computedSignature);
    if (sigA.length !== sigB.length || !crypto.timingSafeEqual(sigA, sigB)) {
      logWebhook('stenly', { result: 'invalid_signature', orderId: req.body?.data?.order_id || null });
      return res.status(401).json({ received: false });
    }

    const { event, data } = req.body || {};
    if (event !== 'payment.status_updated' || !data?.order_id) { logWebhook('stenly', { result: 'event_not_matched', event, orderId: data?.order_id || null }); return res.status(200).json({ received: true }); }

    const order_id = data.order_id;
    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.orderId === order_id);
    if (!transaction) { logWebhook('stenly', { result: 'transaction_not_found', orderId: order_id }); return res.status(200).json({ received: true }); }

    if (transaction.status === 'done') { logWebhook('stenly', { result: 'already_done', orderId: order_id }); return res.status(200).json({ received: true }); }
    if (transaction.isStatic) { logWebhook('stenly', { result: 'is_static', orderId: order_id }); return res.status(200).json({ received: true }); }

    const status = (data.status || '').toLowerCase();
    const paid = status === 'paid';
    if (!paid && (status === 'expired' || status === 'cancelled')) {
      transaction.status = 'expired';
      await writeDB('transactions.json', transactions);
    }

    if (paid) {
      await finalizeConfirmedPayment(transaction.id);
      logWebhook('stenly', { result: 'finalized', orderId: order_id });
    } else {
      logWebhook('stenly', { result: 'not_paid', orderId: order_id, statusFromWebhook: status || '(kosong)' });
    }
    res.status(200).json({ received: true });
  } catch (error) {
    console.error('[webhook-stenly] error:', error.message);
    res.status(200).json({ received: true });
  }
});

// ══════════════════════════════════════════════════════════════════
// WEBHOOK AUTOGOPAY — server-to-server. Mendukung dua varian (lihat blok integrasi):
//  net : body field `signature` = HMAC-SHA256(Webhook Secret, payload JSON TANPA `signature`);
//        body {event, invoice, reference, amount, status: success|failed|expired}.
//        Hasil hash bergantung serialisasi JSON mereka (contoh resmi PHP json_encode: "/"→"\/",
//        non-ASCII→\uXXXX) → dicocokkan ke beberapa bentuk serialisasi yang wajar.
//  site: header X-Signature = HMAC-SHA256(RAW body, API Key);
//        body {event, transaction:{transaction_id, order_id, amount, status:'PAID'}}.
// Wajib balas HTTP 200 cepat. /check-payment (polling API) tetap jadi cadangan.
// ══════════════════════════════════════════════════════════════════
function autogopaySignatureCandidates(rawBody, parsed) {
  const out = [];
  const { signature, ...rest } = parsed;
  const compact = JSON.stringify(rest);
  out.push(compact);
  out.push(compact.replace(/\//g, '\\/').replace(/[\u0080-￿]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')));
  const sigField = /,\s*"signature"\s*:\s*"[^"]*"/;
  const sigFirst = /"signature"\s*:\s*"[^"]*"\s*,\s*/;
  if (sigField.test(rawBody)) out.push(rawBody.replace(sigField, ''));
  else if (sigFirst.test(rawBody)) out.push(rawBody.replace(sigFirst, ''));
  return out;
}

function hmacMatches(secret, payload, signatureHex) {
  const sigA = Buffer.from(signatureHex);
  const sigB = Buffer.from(crypto.createHmac('sha256', secret).update(payload).digest('hex'));
  return sigA.length === sigB.length && crypto.timingSafeEqual(sigA, sigB);
}

app.post('/webhook/autogopay', async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const creds = getAutogopayCreds(settings);
    const webhookSecret = String(settings.autogopay?.webhookSecret || process.env.AUTOGOPAY_WEBHOOK_SECRET || '').trim();
    const body = req.body || {};
    if (!req.rawBody) { await logWebhook('autogopay', { result: 'no_raw_body' }); return res.status(200).json({ success: true, message: 'ignored' }); }

    // Varian dikenali dari bentuk webhook-nya (bukan dari setting) supaya tetap jalan
    // walau admin baru saja pindah Base URL dan masih ada transaksi varian lama.
    const headerSig = String(req.get('X-Signature') || '').trim().toLowerCase();
    const bodySig = typeof body.signature === 'string' ? body.signature.trim().toLowerCase() : '';
    let variant, signatureOk = false;
    if (bodySig) {
      variant = 'net';
      if (webhookSecret) signatureOk = autogopaySignatureCandidates(req.rawBody, body).some(p => hmacMatches(webhookSecret, p, bodySig));
    } else if (headerSig) {
      variant = 'site';
      if (creds.apiKey) signatureOk = hmacMatches(creds.apiKey, req.rawBody, headerSig);
    } else {
      // Tanpa signature = bukan webhook pembayaran (mis. ping verifikasi URL dari dashboard AutoGopay).
      // Tidak ada yang diproses; balas JSON {success:true} supaya verifikasi callback lolos.
      await logWebhook('autogopay', { result: 'no_secret_or_signature' });
      return res.status(200).json({ success: true, message: 'ignored' });
    }
    // Signature tidak cocok (mis. serialisasi JSON mereka beda dari yang kita duga) TIDAK
    // boleh bikin pembayaran nyangkut. Webhook tetap diterima kalau pembayarannya terbukti
    // lunas lewat API AutoGopay (diautentikasi API Key kita) — payload webhook tidak dipercaya.
    if (!signatureOk) {
      let apiVerified = false, hadCandidate = false;
      try {
        const txs = await readFresh('transactions.json');
        const cand = variant === 'net'
          ? txs.find(t => t.orderId === body.reference)
          : txs.find(t => t.gatewayRef?.transactionId && t.gatewayRef.transactionId === String(body.transaction?.transaction_id || ''));
        hadCandidate = !!cand;
        if (cand && !cand.isStatic && cand.status !== 'done' && (!cand.paymentGateway || cand.paymentGateway === 'autogopay')) {
          const chk = await checkPaymentStatusAutogopay(cand.orderId, cand.price, settings, cand);
          apiVerified = ['success', 'settlement', 'paid'].includes(chk.status);
        }
      } catch (e) {
        console.error('[webhook-autogopay] verifikasi API gagal:', e.message);
      }
      if (!apiVerified) {
        await logWebhook('autogopay', { result: 'invalid_signature', variant, orderId: body?.reference || body?.transaction?.order_id || null, hasWebhookSecret: !!webhookSecret, bodyPreview: String(req.rawBody).slice(0, 300) });
        // Tanpa transaksi yang cocok = ping/tes (tidak ada yang diproses) -> 200 supaya verifikasi URL lolos.
        if (!hadCandidate) return res.status(200).json({ success: true, message: 'ignored' });
        return res.status(401).json({ success: false, message: 'Invalid signature' });
      }
      await logWebhook('autogopay', { result: 'signature_mismatch_but_api_verified', variant, orderId: body?.reference || body?.transaction?.order_id || null });
    }

    const transactions = await readFresh('transactions.json');
    let transaction, status, webhookAmount, logId;
    if (variant === 'net') {
      logId = body.reference;
      if (!logId || typeof logId !== 'string') { await logWebhook('autogopay', { result: 'no_reference', event: body.event || null }); return res.status(200).json({ success: true }); }
      transaction = transactions.find(t => t.orderId === logId);
      status = String(body.status || '').toLowerCase();
      webhookAmount = body.amount;
    } else {
      const trx = body.transaction || {};
      const gwTrxId = trx.transaction_id ? String(trx.transaction_id) : null;
      const gwOrderId = trx.order_id ? String(trx.order_id) : null;
      logId = gwOrderId || gwTrxId;
      if (!logId) { await logWebhook('autogopay', { result: 'no_reference', event: body.event || null }); return res.status(200).json({ success: true }); }
      transaction = transactions.find(t =>
        (gwTrxId && t.gatewayRef?.transactionId === gwTrxId) ||
        (gwOrderId && t.gatewayRef?.orderId === gwOrderId));
      const st = String(trx.status || '').toLowerCase();
      status = ['paid', 'success', 'settlement'].includes(st) ? 'success' : (['expire', 'expired', 'cancel', 'cancelled', 'failed'].includes(st) ? 'expired' : st);
      webhookAmount = trx.amount;
    }
    if (!transaction) { await logWebhook('autogopay', { result: 'transaction_not_found', variant, orderId: logId }); return res.status(200).json({ success: true }); }
    const order_id = transaction.orderId;

    if (transaction.status === 'done') { await logWebhook('autogopay', { result: 'already_done', orderId: order_id }); return res.status(200).json({ success: true }); }
    if (transaction.isStatic) { await logWebhook('autogopay', { result: 'is_static', orderId: order_id }); return res.status(200).json({ success: true }); }
    if (transaction.paymentGateway && transaction.paymentGateway !== 'autogopay') {
      await logWebhook('autogopay', { result: 'gateway_mismatch', orderId: order_id, txGateway: transaction.paymentGateway });
      return res.status(200).json({ success: true });
    }

    if (status === 'success') {
      const paidAmount = Number(webhookAmount);
      if (webhookAmount !== undefined && webhookAmount !== null &&
          paidAmount !== Number(transaction.price) && paidAmount !== Number(transaction.totalPayment)) {
        await logWebhook('autogopay', { result: 'amount_mismatch', orderId: order_id, webhookAmount, price: transaction.price, totalPayment: transaction.totalPayment });
        console.error(`[webhook-autogopay] amount tidak cocok untuk ${order_id}: webhook=${webhookAmount} price=${transaction.price} total=${transaction.totalPayment} — TIDAK di-finalize, cek manual`);
        return res.status(200).json({ success: true });
      }
      await finalizeConfirmedPayment(transaction.id);
      await logWebhook('autogopay', { result: 'finalized', orderId: order_id });
    } else if (status === 'failed' || status === 'expired') {
      transaction.status = 'expired';
      await writeDB('transactions.json', transactions);
      await logWebhook('autogopay', { result: 'not_paid', orderId: order_id, statusFromWebhook: status });
    } else {
      await logWebhook('autogopay', { result: 'status_not_handled', orderId: order_id, statusFromWebhook: status || '(kosong)' });
    }
    res.status(200).json({ success: true });
  } catch (error) {
    console.error('[webhook-autogopay] error:', error.message);
    res.status(200).json({ success: true });
  }
});

// ══════════════════════════════════════════════════════════════════
// DIAGNOSA & SINKRON AUTOGOPAY (panel admin → Transaksi)
// Kode hasil diagnosa:
//   AGP-OK   transaksi sudah selesai
//   AGP-S01  QRIS statis (tidak pernah lewat AutoGopay — biasanya karena gagal bikin QR saat order)
//   AGP-G01  transaksi dibuat lewat gateway lain
//   AGP-C01  API Key AutoGopay kosong
//   AGP-C02  varian autogopay.site tapi transaksi tidak punya gatewayRef (order lama / dibuat lewat varian lain)
//   AGP-A01  API Key ditolak (401/403)
//   AGP-N01  gagal menghubungi AutoGopay (jaringan/timeout)
//   AGP-N02  AutoGopay: transaksi tidak ditemukan (404)
//   AGP-N03  AutoGopay membalas error lain / format respons tak dikenali
//   AGP-P01  AutoGopay bilang SUDAH LUNAS tapi lokal masih pending  → bisa diproses dari panel
//   AGP-P02  sudah lunas di AutoGopay tapi NOMINAL beda dari pesanan → cek manual, proses paksa opsional
//   AGP-X01  AutoGopay bilang expired/dibatalkan
//   AGP-W02  masih pending di AutoGopay + ada webhook ditolak (signature) untuk order ini
//   AGP-U01  masih pending di AutoGopay, belum lewat masa berlaku (belum dibayar / belum terdeteksi)
//   AGP-U02  masih pending di AutoGopay padahal lewat masa berlaku → AutoGopay tidak mendeteksi pembayaran
// ══════════════════════════════════════════════════════════════════
function clipText(v, n) { const t = typeof v === 'string' ? v : JSON.stringify(v); return String(t || '').slice(0, n || 700); }

async function autogopayRawStatus(creds, tx) {
  if (creds.variant === 'site') {
    const gwId = tx.gatewayRef?.transactionId;
    if (!gwId) return null;
    const r = await autogopayRequest(creds, 'POST', '/qris/status', { transaction_id: gwId }, 8000);
    return { r, request: `POST ${joinUrlPath(creds.baseUrl, '/qris/status')}  {"transaction_id":"${gwId}"}` };
  }
  const r = await autogopayRequest(creds, 'GET', `/api/v1/payment/status/${encodeURIComponent(tx.orderId)}`);
  return { r, request: `GET ${joinUrlPath(creds.baseUrl, '/api/v1/payment/status/' + encodeURIComponent(tx.orderId))}` };
}

function autogopayParseRaw(r) {
  const j = r.json || {};
  const d = j.data || j;
  const raw = String(d.transaction_status || d.status || j.status || '').toLowerCase();
  let status = 'unknown';
  if (['success', 'settlement', 'paid'].includes(raw)) status = 'paid';
  else if (['pending'].includes(raw)) status = 'pending';
  else if (['expired', 'expire'].includes(raw)) status = 'expired';
  else if (['failed', 'cancel', 'cancelled'].includes(raw)) status = 'cancelled';
  const amount = Number(d.amount);
  return { raw, status, amount: amount > 0 ? amount : null };
}

async function autogopayDiagnose(tx, settings, creds, host) {
  const ageMin = Math.round((Date.now() - new Date(tx.createdAt || Date.now()).getTime()) / 60000);
  const diag = {
    tx: { id: tx.id, code: tx.code, orderId: tx.orderId, type: tx.type, status: tx.status, price: tx.price, totalPayment: tx.totalPayment, paymentGateway: tx.paymentGateway || null, isStatic: !!tx.isStatic, createdAt: tx.createdAt, ageMinutes: ageMin, expiredAt: tx.expiredAt || null, gatewayRef: tx.gatewayRef || null, fallbackReason: tx.fallbackReason || null },
    config: { variant: creds.variant, baseUrl: creds.baseUrl, hasApiKey: !!creds.apiKey, hasWebhookSecret: !!String(settings.autogopay?.webhookSecret || process.env.AUTOGOPAY_WEBHOOK_SECRET || '').trim(), webhookUrl: `https://${host}/webhook/autogopay` },
    api: null, parsed: null, webhook: [], verdict: null
  };

  // Log webhook untuk order ini (persisten + memori)
  try {
    const persisted = await readFresh('webhook_autogopay_log.json');
    const all = [...(Array.isArray(persisted) ? persisted : []), ...webhookLog.filter(w => w.gateway === 'autogopay')];
    const seen = new Set();
    const gwIds = [tx.gatewayRef?.orderId, tx.gatewayRef?.transactionId].filter(Boolean);
    diag.webhook = all.filter(w => {
      const key = w.time + '|' + w.result;
      if (seen.has(key)) return false; seen.add(key);
      return w.orderId && (w.orderId === tx.orderId || gwIds.includes(w.orderId));
    }).slice(0, 8);
    diag.webhookRecentAll = all.filter(w => !seen.has('x')).slice(0, 5).map(w => ({ time: w.time, result: w.result, orderId: w.orderId || null }));
    diag.webhookInvalidSigRecent = all.filter(w => w.result === 'invalid_signature' && Date.now() - new Date(w.time).getTime() < 24 * 3600 * 1000).length;
  } catch (e) { /* abaikan */ }

  const V = (code, title, detail, extra) => { diag.verdict = { code, title, detail, canFinalize: false, canForce: false, ...(extra || {}) }; return diag; };

  if (tx.status === 'done') return V('AGP-OK', 'Transaksi sudah selesai', 'Tidak ada yang perlu diproses.');
  if (tx.isStatic) return V('AGP-S01', 'QRIS statis — tidak lewat AutoGopay', `QR otomatis gagal dibuat saat order, jadi jatuh ke QRIS statis (konfirmasi manual). Penyebab: ${tx.fallbackReason || 'tidak tercatat'}. Setelah dicek di mutasi, pakai "Konfirmasi Bayar".`);
  if (tx.paymentGateway && tx.paymentGateway !== 'autogopay') return V('AGP-G01', 'Dibuat lewat gateway lain', `Transaksi ini memakai gateway "${tx.paymentGateway}", bukan AutoGopay.`);
  if (!creds.apiKey) return V('AGP-C01', 'API Key AutoGopay kosong', 'Isi API Key di Pengaturan → AutoGopay.');

  let raw;
  try { raw = await autogopayRawStatus(creds, tx); }
  catch (e) { return V('AGP-N01', 'Gagal menghubungi AutoGopay', e.message + ' — cek koneksi server / Base URL (' + creds.baseUrl + ').'); }
  if (!raw) return V('AGP-C02', 'transaction_id AutoGopay tidak tersimpan', 'Order ini dibuat sebelum update / lewat varian lain (tidak punya gatewayRef), jadi status tidak bisa ditanyakan ke API. Cek manual di dashboard AutoGopay lalu pakai "Konfirmasi Bayar" kalau sudah lunas.');

  const { r } = raw;
  diag.api = { request: raw.request, httpStatus: r.statusCode, body: clipText(r.json ?? r.raw) };
  if (r.statusCode === 401 || r.statusCode === 403) return V('AGP-A01', 'API Key ditolak (' + r.statusCode + ')', clipText(r.json?.message || 'API Key tidak valid / akun tidak berlangganan.', 200));
  if (r.statusCode === 404) return V('AGP-N02', 'AutoGopay: transaksi tidak ditemukan (404)', 'Order ini tidak tercatat di AutoGopay (' + (creds.variant === 'net' ? 'reference ' + tx.orderId : 'transaction_id') + '). Kemungkinan dibuat dengan akun/API Key lain atau Base URL berubah.');
  if (!(r.statusCode >= 200 && r.statusCode < 300)) return V('AGP-N03', 'AutoGopay membalas HTTP ' + r.statusCode, clipText(r.json?.message || r.raw, 200));

  const p = autogopayParseRaw(r);
  diag.parsed = p;
  if (p.status === 'unknown') return V('AGP-N03', 'Format status tidak dikenali', `Status mentah dari AutoGopay: "${p.raw || '(kosong)'}". Kirim isi "Respons API" ke developer.`);

  if (p.status === 'paid') {
    const mism = p.amount !== null && p.amount !== Number(tx.price) && p.amount !== Number(tx.totalPayment);
    if (mism) return V('AGP-P02', 'Lunas di AutoGopay, tapi nominal beda', `Nominal terbayar Rp ${p.amount} vs pesanan Rp ${tx.price} (total ${tx.totalPayment}). Cek manual; kalau yakin benar, proses paksa.`, { canFinalize: false, canForce: true });
    return V('AGP-P01', 'SUDAH LUNAS di AutoGopay, tapi lokal masih pending', `AutoGopay melaporkan status "${p.raw}". Webhook tidak/gagal memproses dan polling pembeli terlewat. Klik "Proses Sekarang" untuk menyelesaikan (kirim key / tambah saldo).`, { canFinalize: true });
  }
  if (p.status === 'expired' || p.status === 'cancelled') return V('AGP-X01', 'Expired / dibatalkan di AutoGopay', `Status AutoGopay: "${p.raw}". Pembayaran tidak masuk sebelum waktu habis. Kalau pembeli mengaku sudah bayar, minta bukti & cek mutasi GoPay Merchant, lalu "Konfirmasi Bayar" manual.`);

  // pending di AutoGopay
  const badSig = diag.webhook.find(w => w.result === 'invalid_signature');
  if (badSig) return V('AGP-W02', 'Webhook masuk tapi signature ditolak', 'Webhook Secret di panel kemungkinan beda dengan yang di dashboard AutoGopay. (Versi ini sebenarnya tetap memproses bila API membuktikan lunas — di sini API masih bilang pending.)');
  const expiredLocal = tx.expiredAt && Date.now() > new Date(tx.expiredAt).getTime();
  if (expiredLocal || ageMin > 20) return V('AGP-U02', 'Lewat masa berlaku, AutoGopay masih "pending"', 'AutoGopay tidak mendeteksi pembayaran untuk QR ini. Penyebab umum: pembeli belum bayar, nominal yang dibayar tidak persis sama, atau sinkron akun GoPay Merchant di AutoGopay bermasalah/terlambat. Cek mutasi GoPay Merchant dan dashboard AutoGopay; kalau memang masuk, hubungi support AutoGopay.' + (diag.webhookInvalidSigRecent ? ` Catatan: ada ${diag.webhookInvalidSigRecent} webhook ditolak (signature) 24 jam terakhir.` : ''));
  return V('AGP-U01', 'Masih menunggu pembayaran', `Baru ${ageMin} menit dan AutoGopay masih "pending" — belum dibayar atau belum terdeteksi.`);
}

// Tandai selesai MANUAL: key sudah diberikan admin lewat WA, jadi JANGAN ambil key dari stok
// lagi. Hanya untuk transaksi produk (reseller/deposit harus lewat "Konfirmasi Bayar" supaya
// upgrade/saldo ikut diproses). Transaksi 'done' otomatis dilewati Sinkron AutoGopay.
app.post('/admin/transaction/mark-manual/:id', requireAdmin, async (req, res) => {
  try {
    const transactions = await readFresh('transactions.json');
    const t = transactions.find(x => x.id === req.params.id);
    if (!t) return res.json({ success: false, message: 'Transaksi tidak ditemukan' });
    if (t.status === 'done') return res.json({ success: false, message: 'Transaksi sudah selesai' });
    if (t.type === 'reseller' || t.type === 'deposit') {
      return res.json({ success: false, message: 'Untuk upgrade reseller / top up saldo pakai "Konfirmasi Bayar" supaya diproses otomatis.' });
    }
    t.status = 'done';
    t.manualDelivered = true;
    t.paidAt = t.paidAt || new Date().toISOString();
    t.updatedBy = 'admin-manual';
    t.updatedAt = new Date().toISOString();
    await writeDB('transactions.json', transactions);
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/transaction/autogopay-check/:id', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const transactions = await readFresh('transactions.json');
    const tx = transactions.find(t => t.id === req.params.id);
    if (!tx) return res.json({ success: false, message: 'Transaksi tidak ditemukan' });
    const creds = getAutogopayCreds(settings);
    const diag = await autogopayDiagnose(tx, settings, creds, req.get('host'));

    const wantFinalize = req.body?.finalize === true;
    const wantForce = req.body?.force === true;
    if (wantFinalize && ((diag.verdict.code === 'AGP-P01') || (wantForce && diag.verdict.code === 'AGP-P02'))) {
      if (tx.status === 'expired') { tx.status = 'pending'; await writeDB('transactions.json', transactions); }
      const result = await finalizeConfirmedPayment(tx.id);
      diag.finalize = { success: !!result?.success, status: result?.status || null, message: result?.message || null, outOfStock: !!result?.outOfStock, key: result?.key || null };
      await logWebhook('autogopay', { result: 'admin_finalized', orderId: tx.orderId, by: 'admin-panel', code: diag.verdict.code });
    }
    res.json({ success: true, diag });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Sinkron massal: cek semua transaksi AutoGopay yang masih pending (maks 30 terbaru) ke API,
// proses yang ternyata sudah lunas, tandai yang expired.
app.post('/admin/autogopay/sync', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const creds = getAutogopayCreds(settings);
    if (!creds.apiKey) return res.json({ success: false, message: 'API Key AutoGopay belum diisi' });
    const transactions = await readFresh('transactions.json');
    const dayAgo = Date.now() - 24 * 3600 * 1000;
    const targets = transactions
      .filter(t => (t.status === 'pending' || t.status === 'expired') && !t.isStatic && t.paymentGateway === 'autogopay' && new Date(t.createdAt || 0).getTime() > dayAgo)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 30);
    const report = { checked: 0, finalized: [], expired: 0, stillPending: 0, errors: [] };
    let dirty = false;
    for (const t of targets) {
      report.checked++;
      try {
        const raw = await autogopayRawStatus(creds, t);
        if (!raw) { report.errors.push(`${t.code || t.orderId}: tidak ada gatewayRef`); continue; }
        if (!(raw.r.statusCode >= 200 && raw.r.statusCode < 300)) { report.errors.push(`${t.code || t.orderId}: HTTP ${raw.r.statusCode}`); continue; }
        const p = autogopayParseRaw(raw.r);
        if (p.status === 'paid') {
          if (p.amount !== null && p.amount !== Number(t.price) && p.amount !== Number(t.totalPayment)) { report.errors.push(`${t.code || t.orderId}: lunas tapi nominal beda (Rp ${p.amount})`); continue; }
          if (t.status === 'expired') { t.status = 'pending'; await writeDB('transactions.json', transactions); }
          const result = await finalizeConfirmedPayment(t.id);
          if (result?.success) report.finalized.push(t.code || t.orderId); else report.errors.push(`${t.code || t.orderId}: ${result?.message || 'gagal diproses'}`);
        } else if (p.status === 'expired' || p.status === 'cancelled') {
          if (t.status === 'pending') { t.status = 'expired'; dirty = true; report.expired++; }
        } else if (p.status === 'pending') {
          report.stillPending++;
        } else {
          report.errors.push(`${t.code || t.orderId}: status tidak dikenali "${p.raw}"`);
        }
      } catch (e) { report.errors.push(`${t.code || t.orderId}: ${e.message}`); }
    }
    if (dirty) { const fresh = await readFresh('transactions.json'); for (const t of targets) { const f = fresh.find(x => x.id === t.id); if (f && f.status === 'pending' && t.status === 'expired') f.status = 'expired'; } await writeDB('transactions.json', fresh); }
    res.json({ success: true, report });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.get('/check-payment/:refId', requireAuth, async (req, res) => {
  const refId = req.params.refId;
  // Kebijakan wajib GensPay (15 Agu 2026): maks 30 request/3 menit per
  // pengguna untuk cek status transaksi -- endpoint ini sebelumnya tidak
  // dibatasi sama sekali, salah satu penyebab IP server bisa kena flag
  // "high-frequency request" dan diblokir GensPay. Kalau limit kena, jangan
  // gagalkan keras -- balas "pending" apa adanya supaya polling di browser
  // pembeli otomatis melambat sendiri, tanpa error yang membingungkan.
  if (!checkPaymentRateLimit(req.session.userId)) {
    return res.json({ success: true, status: 'pending' });
  }
  // Cegah race condition: jika transaksi sedang diproses, kembalikan pending
  if (processingOrders.has(refId)) {
    return res.json({ success: true, status: 'pending' });
  }
  processingOrders.add(refId);
  try {
    // PENTING: pakai readFresh (bukan readDB) di sini. readDB cuma baca cache
    // in-memory instance lambda ini sendiri — di Vercel, tiap instance punya
    // cache terpisah. Kalau order dibuat di instance A lalu dicek dari instance
    // B, instance B bisa saja belum tahu transaksi itu ada / masih lihat stok
    // key yang belum berkurang, akibatnya key tidak pernah dikirim ke user
    // meskipun pembayaran sudah sukses. readFresh selalu ambil data terbaru
    // langsung dari Supabase supaya konsisten di semua instance.
    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.id === refId);
    if (!transaction) return res.json({ success: false, message: 'Transaksi tidak ditemukan' });

    // SECURITY: cegah IDOR — pastikan transaksi ini benar milik user yang login
    // (tanpa ini, siapa saja yang login bisa lihat key/saldo orang lain kalau
    // tahu/tebak refId-nya)
    if (transaction.userId !== req.session.userId && !req.session.isAdmin) {
      return res.status(403).json({ success: false, message: 'Tidak diizinkan mengakses transaksi ini' });
    }

    if (transaction.status === 'done') {
      if (transaction.type === 'reseller') return res.json({ success: true, status: 'done', type: 'reseller' });
      if (transaction.type === 'deposit') {
        const u = (await readFresh('users.json')).find(u => u.id === transaction.userId);
        return res.json({ success: true, status: 'done', type: 'deposit', balance: u?.balance || 0 });
      }
      return res.json({ success: true, status: 'done', key: transaction.key, code: transaction.code, outOfStock: !transaction.key && !!transaction.outOfStock, stockError: transaction.stockError || null });
    }

    // Static QRIS: tunggu konfirmasi manual admin
    if (transaction.isStatic) return res.json({ success: true, status: 'pending_static' });

    const settings = await readFresh('settings.json');
    // PENTING: selalu verifikasi ke gateway yang SAMA dengan yang dipakai
    // saat transaksi ini dibuat (transaction.paymentGateway), BUKAN
    // settings.qrisMode yang sedang aktif sekarang — supaya transaksi lama
    // tetap benar dicek walau admin sudah ganti metode pembayaran di panel.
    // Fallback ke settings.qrisMode untuk transaksi lama sebelum field ini
    // ada (paymentGateway masih undefined).
    const gateway = transaction.paymentGateway || settings.qrisMode || 'genspay';

    // GensPay TIDAK punya endpoint cek status manual (lihat catatan panjang
    // di checkPaymentStatusGenspay) -- satu-satunya sumber kebenaran soal
    // status transaksi GensPay adalah webhook (app.post('/webhook/genspay')).
    // Jangan panggil checkPaymentStatus untuk gateway ini sama sekali,
    // supaya tidak spam error 401 ke log tiap kali browser polling. Balas
    // "pending" apa adanya -- kalau webhook sudah masuk & finalize,
    // transaction.status di database sudah 'done' duluan dan ke-tangkep
    // oleh pengecekan status di atas sebelum sampai sini.
    if (gateway === 'genspay') {
      return res.json({ success: true, status: 'pending' });
    }

    let paid = false;
    try {
      const r = await checkPaymentStatus(transaction.orderId, transaction.price, settings, gateway, transaction);
      // Normalize status dari berbagai kemungkinan bentuk response Pakasir
      const status = (r.transaction?.status || r.data?.status || r.status || '').toLowerCase();
      paid = ['completed','success','paid','settlement','capture','complete','authorize','accepted'].includes(status);
      if (!paid && !['expired','canceled','cancelled','pending',''].includes(status)) {
        // Status nggak match daftar di atas tapi juga bukan pending/expired — log biar kelihatan di server log kalau gateway balikin status baru yang belum kita tangani
        console.warn(`[check-payment] Status tidak dikenali untuk order ${transaction.orderId} (gateway=${gateway}): "${status}" | raw response:`, JSON.stringify(r).slice(0, 300));
      }
      if (['expired','canceled','cancelled'].includes(status)) {
        transaction.status = 'expired';
        await writeDB('transactions.json', transactions);
        return res.json({ success: true, status: 'expired' });
      }
    } catch(e) {
      // Sebelumnya error di sini ditelan total tanpa jejak (komentar doang).
      // Sekarang dicatat ke log server supaya kalau status macet pending
      // terus, gampang ketahuan apakah penyebabnya error koneksi/API,
      // bukan cuma nebak-nebak.
      console.error(`[check-payment] Gagal cek status order ${transaction.orderId}:`, e.message);
    }

    if (paid) {
      const result = await finalizeConfirmedPayment(refId);
      return res.json(result);
    }

    res.json({ success: true, status: transaction.status });
  } catch (error) {
    console.error('[check-payment] error:', error.message);
    res.json({ success: false, message: error.message });
  } finally {
    processingOrders.delete(refId);
  }
});

app.get('/invoice', async (req, res) => {
  if (!checkInvoiceRateLimit(req.ip)) {
    return res.render('pages/invoice', { transaction: null, error: 'Terlalu banyak pencarian. Coba lagi dalam 5 menit.' });
  }
  const { code } = req.query;
  if (code) {
    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.code === code.toUpperCase());
    return res.render('pages/invoice', { transaction: transaction || null, error: transaction ? null : 'Pesanan tidak ditemukan' });
  }
  res.render('pages/invoice', { transaction: null, error: null });
});

app.post('/invoice', async (req, res) => {
  if (!checkInvoiceRateLimit(req.ip)) {
    return res.render('pages/invoice', { transaction: null, error: 'Terlalu banyak pencarian. Coba lagi dalam 5 menit.' });
  }
  const { code } = req.body;
  const transactions = await readFresh('transactions.json');
  const transaction = transactions.find(t => t.code === code.toUpperCase());

  if (!transaction) {
    return res.render('pages/invoice', { transaction: null, error: 'Pesanan tidak ditemukan' });
  }

  res.render('pages/invoice', { transaction, error: null });
});

// Admin routes
// Heartbeat dari tab admin yang masih terbuka — requireAdmin di atasnya
// sudah otomatis menolak (sessionRevoked) kalau lock sudah diambil device
// lain, dan otomatis memperpanjang lastSeen kalau masih sah.
app.post('/admin/session/heartbeat', requireAdmin, (req, res) => {
  res.json({ success: true });
});

// Status koneksi Supabase, dipakai widget "Status Database" di Settings.
// BUG SEBELUMNYA: frontend sudah fetch('/admin/db-status') tapi route ini
// belum pernah didaftarkan → selalu 404 → ketangkep catch(e){} kosong di
// frontend → teks "Memeriksa koneksi..." nyangkut selamanya, padahal
// koneksi Supabase-nya sendiri sebenarnya baik-baik saja.
app.get('/admin/db-status', requireAdmin, async (req, res) => {
  try {
    const status = await db.getDbStatus();
    res.json(status);
  } catch (e) {
    res.json({ connected: false, errorMsg: e.message });
  }
});

// ══════════════════════════════════════════════════════════════════
// DEBUG ENDPOINT KOMPREHENSIF — cek SEMUA komponen yang bisa jadi
// penyebab "pembayaran sudah lunas tapi macet pending selamanya" dalam
// SATU response, supaya tidak perlu bolak-balik test satu-satu:
//   1. Koneksi Supabase (client, URL, key)
//   2. Tabel keyvalue_store (tempat semua data app disimpan)
//   3. Tabel order_locks + apakah insert/delete berhasil (mutex lock)
//   4. Ringkasan transaksi pending terbaru (biar kelihatan langsung
//      mana yang nyangkut, tanpa perlu buka Supabase manual)
//   5. (opsional) test langsung ke GensPay kalau ?orderId= disertakan
//
// Akses: /debug/payment-health?secret=SETUP_SECRET
// Opsional tambahan: &orderId=VR-xxx (atau refId/code) untuk sekalian
// cek status pembayaran order tertentu ke GensPay.
// ══════════════════════════════════════════════════════════════════
app.get('/debug/payment-health', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || !safeSecretEq(req.headers['x-debug-secret'] || req.query.secret, secret)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Set SETUP_SECRET di env Vercel dan pakai ?secret=...' });
  }

  const report = { checkedAt: new Date().toISOString() };

  // ── 1 & 2: Koneksi Supabase + tabel keyvalue_store ──
  try {
    report.supabaseConnection = await db.getDbStatus();
  } catch (e) {
    report.supabaseConnection = { error: e.message };
  }

  // ── 3: Tabel order_locks (mutex) ──
  const testLockId = 'debugtest_' + Date.now();
  try {
    const lockResult = await db.acquireLockDebug(testLockId);
    if (lockResult.ok) await db.releaseLock(testLockId);
    report.orderLocksTable = {
      accessible: lockResult.ok === true,
      reason: lockResult.reason || null,
      errorDetail: lockResult.detail || null,
      impact: lockResult.ok
        ? 'OK — finalizeConfirmedPayment() bisa ambil lock dengan normal, auto-approve tidak akan macet karena ini.'
        : 'BERMASALAH — finalizeConfirmedPayment() SELALU gagal ambil lock, sehingga SELALU balas status pending walau pembayaran sudah terverifikasi lunas di gateway. Ini kandidat #1 penyebab bug "sudah bayar tapi stuck pending".'
    };
  } catch (e) {
    report.orderLocksTable = { accessible: false, error: e.message };
  }

  // ── 4: Ringkasan transaksi pending ──
  try {
    const settings = await readFresh('settings.json');
    const transactions = await readFresh('transactions.json');
    const pendingTx = transactions
      .filter(t => t.status === 'pending' && !t.isStatic)
      .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
      .slice(0, 10)
      .map(t => ({
        orderId: t.orderId, id: t.id, code: t.code,
        type: t.type, price: t.price, paymentGateway: t.paymentGateway || '(kosong — pakai settings.qrisMode saat ini sebagai fallback)',
        createdAt: t.createdAt,
        ageMinutes: Math.round((Date.now() - new Date(t.createdAt).getTime()) / 60000)
      }));
    report.activeQrisMode = settings.qrisMode || 'static';
    report.pendingNonStaticTransactions = {
      count: pendingTx.length,
      note: 'Transaksi non-statis (Pakasir/GensPay) yang masih pending, terbaru 10. Kalau ada yang umurnya sudah lama (ageMinutes besar) padahal user sudah bayar, itu kandidat transaksi yang stuck.',
      transactions: pendingTx
    };
  } catch (e) {
    report.pendingNonStaticTransactions = { error: e.message };
  }

  // ── 5: Opsional — test status GensPay untuk order tertentu ──
  if (req.query.orderId) {
    try {
      const settings = await readFresh('settings.json');
      const transactions = await readFresh('transactions.json');
      const tx = transactions.find(t => t.orderId === req.query.orderId)
        || transactions.find(t => t.id === req.query.orderId)
        || transactions.find(t => t.code === req.query.orderId);
      const gateway = tx?.paymentGateway || settings.qrisMode || 'genspay';
      const orderIdToQuery = tx ? tx.orderId : req.query.orderId;
      const amount = tx ? tx.price : parseInt(req.query.amount || '0');
      const r = await checkPaymentStatus(orderIdToQuery, amount, settings, gateway, tx);
      const parsedStatus = (r.transaction?.status || r.data?.status || r.status || '').toLowerCase();
      const wouldBeMarkedPaid = ['completed','success','paid','settlement','capture','complete','authorize','accepted'].includes(parsedStatus);
      report.orderSpecificCheck = {
        foundLocalTransaction: !!tx,
        localStatus: tx?.status,
        localPaymentGateway: tx?.paymentGateway,
        queriedGateway: gateway,
        queriedOrderId: orderIdToQuery,
        rawResponse: r,
        parsedStatus,
        wouldBeMarkedPaid,
        conclusion: !tx
          ? 'Order tidak ketemu di data lokal — cek lagi orderId/refId/code yang dipakai.'
          : (tx.status === 'done'
              ? 'Transaksi ini statusnya SUDAH done di data lokal.'
              : (wouldBeMarkedPaid
                  ? 'Gateway bilang SUDAH LUNAS tapi data lokal masih pending — berarti checkPaymentStatus/parsing OK, kemungkinan macet di acquireLock (lihat orderLocksTable di atas) atau proses finalize error lain.'
                  : `Gateway masih bilang belum lunas (status: "${parsedStatus}"). Kalau menurutmu sudah bayar, coba cek lagi di dashboard GensPay apakah transaksi order_id ${orderIdToQuery} benar sudah completed.`))
      };
    } catch (e) {
      report.orderSpecificCheck = { error: e.message };
    }
  } else {
    report.orderSpecificCheck = 'Tidak dicek — tambahkan parameter &orderId=VR-xxx (atau refId/code) ke URL untuk cek order tertentu.';
  }

  // ── Kesimpulan otomatis ──
  const problems = [];
  if (report.supabaseConnection?.errorMsg) problems.push(`Koneksi Supabase: ${report.supabaseConnection.errorMsg}`);
  if (report.orderLocksTable?.accessible === false) problems.push('Tabel order_locks tidak bisa diakses (lihat orderLocksTable.errorDetail)');
  report.summary = problems.length
    ? { status: 'ADA MASALAH', problems }
    : { status: 'Semua komponen inti OK', note: 'Kalau masih ada transaksi stuck, cek orderSpecificCheck dengan &orderId= untuk order itu spesifik.' };

  res.json(report);
});

// ══════════════════════════════════════════════════════════════════
// DEBUG ENDPOINT — Cek apakah tabel order_locks ada & bisa diakses.
// Kalau tabel ini BELUM DIBUAT di Supabase, acquireLock() akan SELALU
// gagal (insert error → catch → return false), yang artinya
// finalizeConfirmedPayment() SELALU balas {status:'pending'} walaupun
// pembayaran sudah lunas — persis gejala "sudah bayar tapi macet
// pending selamanya, key tidak pernah otomatis terkirim".
// Akses: /debug/order-locks?secret=SETUP_SECRET
// ══════════════════════════════════════════════════════════════════
// Tes mutex pembayaran dari web (admin harus login): /admin/setup-order-locks
// Tabel order_locks tidak wajib lagi — kalau tidak ada, lock otomatis pakai keyvalue_store.
app.get('/admin/setup-order-locks', requireAdmin, async (req, res) => {
  try {
    const t = 'setuptest_' + Date.now();
    const ok = await db.acquireLock(t);
    const second = ok ? await db.acquireLock(t) : null; // harus false (lock sudah dipegang)
    if (ok) await db.releaseLock(t);
    res.json({ success: ok === true && second === false, acquired: ok, secondAcquireBlocked: second === false,
      message: ok && second === false ? 'Mutex pembayaran berfungsi. Klik "Sinkron" di panel admin untuk memproses transaksi pending.' : 'Mutex belum berfungsi, lihat log Vercel ([supabase] acquireLock...).' });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.get('/debug/order-locks', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || !safeSecretEq(req.headers['x-debug-secret'] || req.query.secret, secret)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Set SETUP_SECRET di env Vercel dan pakai ?secret=...' });
  }
  const testLockId = 'debugtest_' + Date.now();
  try {
    const result = await db.acquireLockDebug(testLockId);
    if (result.ok) await db.releaseLock(testLockId);
    res.json({
      success: true,
      tableAccessible: result.ok === true,
      reason: result.reason || null,
      errorDetail: result.detail || null,
      message: result.ok
        ? 'Tabel order_locks OK — bisa insert & delete normal. Auto-approve pembayaran seharusnya jalan tanpa hambatan.'
        : 'GAGAL acquire lock! Lihat errorDetail di atas untuk pesan error ASLI dari Supabase (permission denied / tabel tidak ada / client gagal connect / dll).'
    });
  } catch (e) {
    res.json({ success: false, tableAccessible: false, message: 'Error saat test lock: ' + e.message });
  }
});

app.get('/admin', requireAdmin, async (req, res) => {
  try {
    // ── FIX: readFresh() bypass cache per-instance Vercel ──
    // Sebelumnya pakai readDB (cache lokal tiap instance), jadi setelah
    // tambah/edit produk di satu instance, refresh halaman bisa nyasar ke
    // instance lain yang cache-nya masih lama → produk kelihatan hilang/berubah.
    let [products, transactions, users, settings] = await Promise.all([
      readFresh('products.json'),
      readFresh('transactions.json'),
      readFresh('users.json'),
      readFresh('settings.json')
    ]);
    // Guard: kalau salah satu file ternyata bukan array/object (data korup /
    // belum ke-seed), jangan langsung crash — pakai default kosong.
    if (!Array.isArray(products)) products = [];
    if (!Array.isArray(transactions)) transactions = [];
    if (!Array.isArray(users)) users = [];
    if (!settings || typeof settings !== 'object') settings = {};

    if (normalizeBanners(settings)) await writeDB('settings.json', settings);

    const stats = {
      totalProducts: products.length,
      activeProducts: products.filter(p => p.status === 'active').length,
      totalTransactions: transactions.length,
      pendingTransactions: transactions.filter(t => t.status === 'pending').length,
      doneTransactions: transactions.filter(t => t.status === 'done').length,
      totalUsers: users.length,
      totalResellers: users.filter(u => u.is_reseller).length,
      totalRevenue: transactions.filter(t => t.status === 'done').reduce((sum, t) => sum + (t.price || 0), 0)
    };

    // FIX "ANTI-LAG": sebelumnya SEMUA produk dikirim & dirender EJS sekaligus
    // ke HTML (plus dobel lagi di window.__gnProducts sebagai JSON inline) --
    // begitu jumlah produk tembus ratusan/ribuan, ukuran HTML + waktu render
    // EJS + waktu parsing DOM di browser naik linear dan bikin panel admin
    // kerasa berat/delay, khususnya di HP. Sekarang initial render cuma
    // ambil PAGE_SIZE produk pertama; sisanya dimuat on-demand lewat
    // infinite-scroll (GET /admin/products?offset=&limit=&search=, lihat
    // renderProductCard()/loadMoreProducts() di admin.ejs). Total asli tetap
    // dikirim terpisah (productsTotalCount) supaya label counter akurat.
    const PRODUCTS_PAGE_SIZE = 30;
    const productsTotalCount = products.length;
    const productsPage = products.slice(0, PRODUCTS_PAGE_SIZE);
    const productsHasMore = products.length > PRODUCTS_PAGE_SIZE;
    const categoryCounts = {};
    products.forEach(p => { categoryCounts[p.category || ''] = (categoryCounts[p.category || ''] || 0) + 1; });

    // Data chart: 7 hari terakhir
    const chartData = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const dateStr = d.toISOString().slice(0, 10);
      const dayTrx = transactions.filter(t => t.status === 'done' && typeof t.createdAt === 'string' && t.createdAt.slice(0, 10) === dateStr);
      chartData.push({
        date: d.toLocaleDateString('id-ID', { weekday: 'short', day: 'numeric', month: 'short' }),
        count: dayTrx.length,
        revenue: dayTrx.reduce((s, t) => s + (t.price || 0), 0)
      });
    }

    res.render('pages/admin', {
      layout: false,
      products,
      productsPage,
      categoryCounts,
      productsTotalCount,
      productsHasMore,
      transactions: transactions.slice(-20).reverse(),
      users,
      settings,
      stats,
      chartData,
      gachaPrizes: (settings.gacha && Array.isArray(settings.gacha.prizes) && settings.gacha.prizes.length) ? settings.gacha.prizes : GACHA_PRIZES
    });
  } catch (e) {
    console.error('[GET /admin] error:', e.stack || e);
    res.status(500).send('Gagal memuat panel admin: ' + e.message);
  }
});

// Helper: parse pricingOptions
// `unit` ('hari'/'jam'/'menit') CUMA metadata tampilan — angka `days` yang
// diinput admin TETAP disimpan apa adanya (integer, tidak dikonversi ke
// pecahan). Ini sengaja supaya seluruh logic existing yang bergantung pada
// `days` sebagai integer (key tag "KEY:N", matching item saat checkout,
// resolveStockSourceForDays, dst — lihat komentar-komentar terkait di
// server.js) tidak perlu disentuh sama sekali. Kalau admin bikin paket
// "1 Jam", value days=1 tersimpan sama seperti sebelumnya, unit='jam' cuma
// dipakai buat render label "1 Jam" balik di UI admin & (opsional) invoice.
function parsePricingOptions(days, prices, resellerPrices, units) {
  const da = Array.isArray(days) ? days : (days ? [days] : []);
  const pa = Array.isArray(prices) ? prices : (prices ? [prices] : []);
  const rpa = Array.isArray(resellerPrices) ? resellerPrices : (resellerPrices ? [resellerPrices] : []);
  const ua = Array.isArray(units) ? units : (units ? [units] : []);
  const opts = []; const seen = new Set();
  for (let i = 0; i < da.length; i++) {
    const d = parseInt(da[i]), p = parseInt(pa[i]);
    const unit = ['hari','jam','menit'].includes(ua[i]) ? ua[i] : 'hari';
    // FIX BUG "1 Jam ketuker/dobel jadi 1 DAYS": dedup sebelumnya cuma
    // ngecek angka `d` doang (mis. days=1), jadi paket "1 Jam" dan "1 Hari"
    // dianggap SAMA dan salah satunya diam-diam kebuang di sini walau
    // adminnya niat bikin dua varian beda. Sekarang key dedup ikutkan unit
    // juga, supaya "1 jam" dan "1 hari" dianggap dua opsi yang beda.
    const dedupKey = `${d}:${unit}`;
    if (d > 0 && p >= 0 && !seen.has(dedupKey)) {
      seen.add(dedupKey);
      const rp = rpa[i] !== undefined && rpa[i] !== '' ? parseInt(rpa[i]) : null;
      opts.push({ days: d, price: p, reseller_price: (rp !== null && !isNaN(rp) && rp >= 0) ? rp : null, unit });
    }
  }
  // Urut berdasarkan lama waktu SEBENARNYA (konversi ke menit), bukan angka
  // mentah -- supaya "1 Hari" (1440 menit) muncul setelah "12 Jam" (720
  // menit), bukan sebelum "3 Jam" cuma karena 1 < 3.
  const toMinutes = (o) => o.unit === 'jam' ? o.days * 60 : o.unit === 'menit' ? o.days : o.days * 1440;
  return opts.sort((a, b) => toMinutes(a) - toMinutes(b));
}

// Label satuan durasi untuk unit tertentu, dipakai bikin teks "N Jam" dsb
// di tempat yang perlu tampilkan durasi asli ke user (mis. invoice/produk).
const UNIT_LABEL = { hari: 'Hari', jam: 'Jam', menit: 'Menit' };

// FIX BUG "Ghost NewEra: 1 Jam ketuker/dobel jadi 1 DAYS": sebelumnya SEMUA
// label item selalu di-hardcode suffix " DAYS" apapun unit aslinya (lihat
// laporan "Analisa_Bug_Varian_Waktu_GHOST_NEWERA.md") -- jadi paket "1 Jam"
// dan "1 Hari" yang harusnya beda malah tampil sebagai dua tombol
// "BALA MODS 1 DAYS" yang identik di frontend. Fungsi ini jadi SATU-SATUNYA
// tempat label item digenerate, supaya konsisten di semua endpoint.
// Format baru: "<NAMA> <N> <UNIT>" mis. "BALA MODS 1 JAM" / "BALA MODS 1 HARI"
// -- suffix unit dalam Bahasa Indonesia (bukan "DAYS") sesuai rekomendasi di
// laporan bug. Suffix "HARI" (bukan "DAYS") untuk unit hari supaya konsisten
// dgn Jam/Menit; regex parsing di bawah tetap terima "DAYS" untuk kompatibel
// dgn data produk lama yang labelnya belum di-generate ulang.
function buildItemLabel(productName, days, unit) {
  const u = ['hari','jam','menit'].includes(unit) ? unit : 'hari';
  return `${(productName||'PRODUK').toUpperCase()} ${days} ${UNIT_LABEL[u].toUpperCase()}`;
}

// Ambil { days, unit } dari label item lama/baru. Terima suffix "DAYS"
// (data lama, sebelum fix ini) maupun "HARI"/"JAM"/"MENIT" (format baru).
// unit default 'hari' kalau match "DAYS"/"HARI" atau tidak match sama sekali
// (fallback aman untuk label custom yang tidak mengikuti pola).
function parseItemLabel(label) {
  const m = (label || '').match(/(\d+)\s+(DAYS|HARI|JAM|MENIT)\b/i);
  if (!m) return { days: null, unit: 'hari' };
  const unitRaw = m[2].toUpperCase();
  const unit = unitRaw === 'JAM' ? 'jam' : unitRaw === 'MENIT' ? 'menit' : 'hari';
  return { days: parseInt(m[1]), unit };
}

// ── Varian = (angka, satuan), BUKAN angka saja ─────────────────────────────
// FIX BUG "beli 1 hari, key yang dibuat malah 1 jam": paket "1 Jam" dan
// "1 Hari" sama-sama days=1 (beda cuma unit). Semua pencocokan lama pakai
// `o.days === selectedDays` (angka saja), jadi find() selalu menemukan varian
// PERTAMA yang days-nya 1 -- kalau "1 Jam" lebih dulu, pembelian "1 Hari"
// memakai mapping GhostSeller / stok key milik "1 Jam". Sekarang semua
// pencocokan ikut memakai unit.
// Tag key manual: "KEY:N" = N hari (format lama tetap valid),
// "KEY:N:jam" / "KEY:N:menit" untuk satuan lain.
const VARIANT_UNITS = ['hari', 'jam', 'menit'];
const unitOf = (o) => (o && VARIANT_UNITS.includes(o.unit) ? o.unit : 'hari');
function findPricingOpt(product, days, unit) {
  if (!Array.isArray(product?.pricingOptions) || !days) return null;
  const u = VARIANT_UNITS.includes(unit) ? unit : 'hari';
  return product.pricingOptions.find(o => o.days === days && unitOf(o) === u) || null;
}
// Item dari label yang dikirim browser: cocok persis dulu, baru "mengandung"
// (supaya "1 JAM" tidak salah ambil "11 JAM").
function findItemByDuration(product, duration) {
  const items = product?.items || [];
  return items.find(i => i.l === duration) || items.find(i => i.l.includes(duration)) || null;
}
// Pecah tag key manual -> { key, days, unit }. days=null berarti key generik.
// Unit varian dari transaksi: field baru selectedUnit, atau (transaksi lama)
// ditebak dari label durasi yang tersimpan ("... 1 JAM").
function txUnit(tx) {
  if (tx && VARIANT_UNITS.includes(tx.selectedUnit)) return tx.selectedUnit;
  return parseItemLabel((tx && tx.duration) || '').unit || 'hari';
}
function parseKeyTag(k) {
  const str = String(k);
  const parts = str.split(':');
  if (parts.length < 2) return { key: str, days: null, unit: null };
  const last = parts[parts.length - 1].trim().toLowerCase();
  if (VARIANT_UNITS.includes(last) && parts.length >= 3 && /^\d+$/.test(parts[parts.length - 2].trim())) {
    return { key: parts.slice(0, -2).join(':'), days: parseInt(parts[parts.length - 2]), unit: last };
  }
  if (/^\d+$/.test(last)) return { key: parts.slice(0, -1).join(':'), days: parseInt(last), unit: 'hari' };
  return { key: str, days: null, unit: null };
}
// Tentukan varian yang dibeli dari label/durasi yang dikirim browser.
// Mengembalikan { price, selectedDays, selectedUnit } atau null kalau tidak valid.
function resolveVariant(product, duration) {
  const v = resolveVariantRaw(product, duration);
  if (v) { const fp = flashPriceOf(product, v.price); if (fp != null) v.flashPrice = fp; }
  return v;
}
function resolveVariantRaw(product, duration) {
  if (product.pricingOptions?.length) {
    const itemMatch = findItemByDuration(product, duration);
    if (itemMatch) {
      const parsed = parseItemLabel(itemMatch.l);
      let opt = parsed.days ? findPricingOpt(product, parsed.days, parsed.unit) : null;
      if (!opt) opt = product.pricingOptions.find(o => o.price === itemMatch.p) || null;
      if (opt) return { price: opt.price, selectedDays: opt.days, selectedUnit: unitOf(opt) };
      const m = String(duration).match(/(\d+)/);
      return { price: itemMatch.p, selectedDays: parsed.days || (m ? parseInt(m[1]) : null), selectedUnit: parsed.unit || 'hari' };
    }
    const days = parseInt(duration);
    const opt = findPricingOpt(product, days, 'hari') || product.pricingOptions.find(o => o.days === days);
    if (!opt) return null;
    return { price: opt.price, selectedDays: days, selectedUnit: unitOf(opt) };
  }
  const item = (product.items || []).find(i => i.l === duration) || (product.items || []).find(i => i.l.includes(duration));
  if (!item) return null;
  const parsed = parseItemLabel(item.l);
  const m = String(duration).match(/(\d+)/);
  return { price: item.p, selectedDays: parsed.days || (m ? parseInt(m[1]) : null), selectedUnit: parsed.unit || 'hari' };
}

// Helper: validasi URL gambar (cegah XSS via javascript:/data: protocol)
const isValidImageUrl = (url) => {
  if (!url) return true;
  const lower = url.toLowerCase().trim();
  return !lower.startsWith('javascript:') && !lower.startsWith('data:') && !lower.startsWith('vbscript:');
};

app.post('/admin/product/add', requireAdmin, (req, res, next) => {
  upload.single('image')(req, res, err => {
    if (err) return res.json({ success: false, message: 'Upload error: ' + err.message });
    next();
  });
}, async (req, res) => {
  try {
    const {name,category,description,imageUrl:imgUrl,pricingDays,pricingPrices,pricingResellerPrices,pricingUnits,keys,status,operationalStatus,stockMode}=req.body;
    if(!name)return res.json({success:false,message:'Nama produk wajib diisi'});
    if(imgUrl && !isValidImageUrl(imgUrl)) return res.json({success:false,message:'URL gambar tidak valid'});
    const products=await readFresh('products.json');
    const pricingOptions=parsePricingOptions(pricingDays,pricingPrices,pricingResellerPrices,pricingUnits);
    if(!pricingOptions.length)return res.json({success:false,message:'Tambahkan minimal 1 opsi harga'});
    const keyArray=keys?keys.split('\n').map(k=>k.trim()).filter(k=>k):[];
    // Default Mode Stok untuk produk BARU = 'manual'. Dulu default-nya
    // 'auto' (vipibmstore, auto-match by nama produk+hari) -- itu sumber
    // bug nyata: produk baru dibuat, admin lupa/gak sadar defaultnya auto,
    // vipibmstore gak pernah dikonfigurasi sama sekali, customer bayar
    // tapi generate key gagal total ("API Key/Secret belum diatur").
    // vipibmstore sendiri sudah dicabut total dari sistem ini -- lihat
    // resolveProductKey(). Kalau butuh auto-restock sekarang pakai
    // GhostSeller (set manual dulu di sini, baru pilih GhostSeller per
    // varian di halaman Edit Produk).
    const resolvedStockMode = isAutoStockSource(stockMode) ? stockMode : 'manual';
    let image = imgUrl?.trim() || '';
    if (req.file) {
      if (!isVercel) {
        image = `/uploads/products/${req.file.filename}`;
      } else {
        try {
          image = await db.uploadImage(require('fs').readFileSync(req.file.path), req.file.originalname, req.file.mimetype);
        } catch { image = imgUrl?.trim() || '/images/placeholder.jpg'; }
      }
    }
    if (!image) image = '/images/placeholder.jpg';
    const items=pricingOptions.map(o=>({l:buildItemLabel(name,o.days,o.unit),p:o.price,reseller_price:o.reseller_price}));
    // Status operasional produk (online/offline/unknown) — badge titik warna
    // yang ditampilkan di card produk, terpisah dari `status` (active/inactive
    // yang mengatur produk itu terlihat/dijual atau tidak sama sekali).
    const validOpStatuses = ['online', 'offline', 'unknown'];
    const opStatus = validOpStatuses.includes(operationalStatus) ? operationalStatus : 'online';
    const newProduct={id:uuidv4(),name,category:category||'freefire',description:description||'',image,pricingOptions,items,status:status==='inactive'?'inactive':'active',operationalStatus:opStatus,keys:keyArray,sold:0,createdAt:new Date().toISOString(),stockMode:resolvedStockMode};
    products.push(newProduct);await writeDB('products.json',products);
    res.json({success:true,product:newProduct});
  }catch(error){res.json({success:false,message:error.message});}
});

app.post('/admin/product/edit/:id', requireAdmin, (req, res, next) => {
  upload.single('image')(req, res, err => {
    if (err) return res.json({ success: false, message: 'Upload error: ' + err.message });
    next();
  });
}, async (req, res) => {
  try {
    const {name,category,description,imageUrl:imgUrl,pricingDays,pricingPrices,pricingResellerPrices,pricingUnits,keys,keysMode,status,operationalStatus}=req.body;
    const products=await readFresh('products.json');
    const product=products.find(p=>p.id===req.params.id);
    if(!product)return res.json({success:false,message:'Produk tidak ditemukan'});
    if(imgUrl && !isValidImageUrl(imgUrl)) return res.json({success:false,message:'URL gambar tidak valid'});
    if(name)product.name=name;if(category)product.category=category;
    if(description!==undefined)product.description=description;if(status)product.status=status;
    if(operationalStatus && ['online','offline','unknown'].includes(operationalStatus)) product.operationalStatus=operationalStatus;
    // FIX BUG "harga gak kehitung setelah edit": sebelumnya kalau parsePricingOptions
    // menghasilkan array KOSONG (misal karena salah satu field harga terkirim
    // string kosong dan parseInt-nya jadi NaN), kode ini diam-diam TIDAK
    // mengupdate product.pricingOptions/items SAMA SEKALI, tapi tetap
    // membalas {success:true} — jadi dari sisi admin kelihatan "berhasil
    // disimpan" padahal harga sebenarnya tidak berubah apa-apa.
    // Sekarang: kalau pricingDays dikirim tapi hasil parse-nya kosong,
    // balas error yang jelas supaya admin tahu ada input yang tidak valid.
    if(pricingDays){
      const opts=parsePricingOptions(pricingDays,pricingPrices,pricingResellerPrices,pricingUnits);
      if(opts.length){
        product.pricingOptions=opts;
        product.items=opts.map(o=>({l:buildItemLabel(product.name,o.days,o.unit),p:o.price,reseller_price:o.reseller_price}));
      } else {
        return res.json({success:false,message:'Gagal simpan harga: pastikan Durasi dan Harga Normal diisi angka valid (≥0) di setiap baris pricing.'});
      }
    }
    // FIX BUG "key jadi double": dedup exact-match saat append, konsisten
    // dengan /admin/product/keys/:id — cegah submit ganda dari modal Edit
    // Produk ini menggandakan key yang sudah ada.
    if(keys!==undefined&&keys!==null){
      const nk=keys.split('\n').map(k=>k.trim()).filter(k=>k);
      if(keysMode==='append'){
        const existing=new Set(product.keys||[]);
        const toAdd=nk.filter(k=>!existing.has(k));
        product.keys=[...(product.keys||[]),...toAdd];
      } else {
        product.keys=nk;
      }
    }
    if (req.file) {
      if (!isVercel) product.image=`/uploads/products/${req.file.filename}`;
      else { try { product.image = await db.uploadImage(require('fs').readFileSync(req.file.path), req.file.originalname, req.file.mimetype); } catch {} }
    }
    else if(imgUrl?.trim()) product.image=imgUrl.trim();
    await writeDB('products.json',products);res.json({success:true,product});
  }catch(error){res.json({success:false,message:error.message});}
});

app.post('/admin/product/keys/:id', requireAdmin, async (req, res) => {
  try {
    const{keys,mode,duration}=req.body;const products=await readFresh('products.json');
    const product=products.find(p=>p.id===req.params.id);
    if(!product)return res.json({success:false,message:'Produk tidak ditemukan'});
    // Kalau admin pilih durasi di modal (bukan generic), tag otomatis tiap
    // baris yang belum punya ":N" sendiri — supaya admin tidak perlu ketik
    // format KEY:HARI manual (sumber bug "beli 1 hari dikirim 10 hari" kalau
    // salah ketik/lupa tag). Baris yang sudah ditag manual tidak disentuh.
    // duration dari admin: "N" (hari) atau "N:jam" / "N:menit" -> tag "KEY:N[:unit]"
    // (satuan ikut di tag, supaya key "1 jam" tidak terambil saat beli "1 hari").
    const dm = String(duration || '').trim().match(/^(\d+)(?::(hari|jam|menit))?$/i);
    const d = dm ? parseInt(dm[1]) : null;
    const dUnit = dm && dm[2] ? dm[2].toLowerCase() : 'hari';
    const tag = d ? (dUnit === 'hari' ? `${d}` : `${d}:${dUnit}`) : null;
    const nk=(keys||'').split('\n').map(k=>k.trim()).filter(k=>k)
      .map(k => (tag && !k.includes(':')) ? `${k}:${tag}` : k);
    // FIX BUG "key jadi double pas restock, key yang udah ada jadi double":
    // tombol Simpan di modal Kelola Keys sebelumnya tidak didisable saat
    // proses submit, jadi klik ganda (koneksi lemot / tidak ada indikasi
    // loading) bisa mengirim 2 request nyaris bersamaan. Kalau request kedua
    // sempat baca state SETELAH request pertama selesai menyimpan, key yang
    // sama ke-append dua kali. Sekarang dedup exact-match di sini sebagai
    // lapis pertahanan backend (independen dari fix tombol di admin.ejs) —
    // key yang PERSIS SAMA dengan yang sudah ada di stok tidak ditambah lagi.
    if (mode === 'replace') {
      product.keys = nk;
    } else {
      const existing = new Set(product.keys || []);
      const toAdd = nk.filter(k => !existing.has(k));
      product.keys = [...(product.keys || []), ...toAdd];
    }
    await writeDB('products.json',products);await notifyRestockForProduct(product.id, products);res.json({success:true,keyCount:product.keys.length});
  }catch(e){res.json({success:false,message:e.message});}
});

// Pindah urutan produk (tampil di toko mengikuti urutan array products.json).
// dir: 'top' = paling atas; 'up'/'down' = tukar posisi dengan produk tetangga
// (neighborId dikirim client supaya tetap benar saat daftar sedang difilter).
app.post('/admin/product/move/:id', requireAdmin, async (req, res) => {
  try {
    const { dir, neighborId } = req.body || {};
    const products = await readFresh('products.json');
    const i = products.findIndex(p => p.id === req.params.id);
    if (i === -1) return res.json({ success: false, message: 'Produk tidak ditemukan' });
    if (dir === 'top') {
      const [it] = products.splice(i, 1); products.unshift(it);
    } else if (dir === 'bottom') {
      const [it] = products.splice(i, 1); products.push(it);
    } else if (dir === 'up' || dir === 'down') {
      const j = products.findIndex(p => p.id === neighborId);
      if (j === -1) return res.json({ success: false, message: 'Produk tetangga tidak ditemukan, muat ulang halaman' });
      if ((dir === 'up' && j > i) || (dir === 'down' && j < i)) return res.json({ success: false, message: 'Urutan sudah berubah, muat ulang halaman' });
      const [it] = products.splice(i, 1);
      const j2 = products.findIndex(p => p.id === neighborId);
      products.splice(dir === 'up' ? j2 : j2 + 1, 0, it);
    } else return res.json({ success: false, message: 'Arah tidak valid' });
    await writeDB('products.json', products);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// Pindah kategori 1 produk (tanpa buka Edit Produk). position: 'top' = taruh paling atas di kategori tujuan.
app.post('/admin/product/category/:id', requireAdmin, async (req, res) => {
  try {
    const category = String((req.body || {}).category || '').trim();
    const settings = await readFresh('settings.json');
    if (!(settings.categories || []).includes(category)) return res.json({ success: false, message: 'Kategori tidak ada' });
    const products = await readFresh('products.json');
    const i = products.findIndex(p => p.id === req.params.id);
    if (i === -1) return res.json({ success: false, message: 'Produk tidak ditemukan' });
    products[i].category = category;
    await writeDB('products.json', products);
    res.json({ success: true, category, label: (settings.categoryLabels || {})[category] || category });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// Manajer kategori: urutan, nama tampilan, tambah, hapus (+ pindahkan produknya).
// body: { list: [{ key|null, label }], remove: [{ key, moveTo }], groupByCategory }
//   key null = kategori baru (id dibuat otomatis dari label). key lama tidak pernah berubah saat rename.
app.post('/admin/categories/save', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const list = Array.isArray(b.list) ? b.list : [];
    const remove = Array.isArray(b.remove) ? b.remove : [];
    if (!list.length) return res.json({ success: false, message: 'Minimal 1 kategori diperlukan' });
    const settings = await readFresh('settings.json');
    const products = await readFresh('products.json');
    const oldKeys = new Set(settings.categories || []);
    const used = new Set();
    const cats = [], labels = {};
    for (const it of list) {
      const label = String(it.label || '').trim().slice(0, 40);
      if (!label) return res.json({ success: false, message: 'Nama kategori tidak boleh kosong' });
      let key = it.key && oldKeys.has(it.key) ? it.key : null;
      if (!key) {
        const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'kategori';
        key = base; let n = 2;
        while (used.has(key) || oldKeys.has(key)) key = `${base}-${n++}`;
      }
      if (used.has(key)) return res.json({ success: false, message: 'Kategori ganda terdeteksi' });
      used.add(key); cats.push(key); labels[key] = label;
    }
    // Kategori yang dihapus: produknya wajib dipindah ke kategori yang masih ada.
    const moveMap = {};
    for (const key of oldKeys) {
      if (used.has(key)) continue;
      const rm = remove.find(r => r && r.key === key);
      const hasProducts = products.some(p => p.category === key);
      if (hasProducts) {
        if (!rm || !used.has(rm.moveTo)) return res.json({ success: false, message: `Pilih tujuan pemindahan produk dari kategori "${(settings.categoryLabels || {})[key] || key}"` });
        moveMap[key] = rm.moveTo;
      }
    }
    let moved = 0;
    for (const p of products) if (moveMap[p.category]) { p.category = moveMap[p.category]; moved++; }
    settings.categories = cats;
    settings.categoryLabels = labels;
    if (b.groupByCategory !== undefined) settings.groupByCategory = b.groupByCategory === true || b.groupByCategory === 'true';
    if (moved) await writeDB('products.json', products);
    await writeDB('settings.json', settings);
    res.json({ success: true, moved, categories: cats.map(k => ({ key: k, label: labels[k] })) });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/product/delete/:id', requireAdmin, async (req, res) => {
  try {
    let products = await readFresh('products.json');
    products = products.filter(p => p.id !== req.params.id);
    await writeDB('products.json', products);
    res.json({ success: true, message: 'Produk berhasil dihapus' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/user/delete/:id', requireAdmin, async (req, res) => {
  try {
    let users = await readFresh('users.json');
    users = users.filter(u => u.id !== req.params.id);
    await writeDB('users.json', users);
    res.json({ success: true, message: 'User berhasil dihapus' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/transaction/delete/:id', requireAdmin, async (req, res) => {
  try {
    let transactions = await readFresh('transactions.json');
    transactions = transactions.filter(t => t.id !== req.params.id);
    await writeDB('transactions.json', transactions);
    res.json({ success: true, message: 'Transaksi berhasil dihapus' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/transaction/status/:id', requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    const transactions = await readFresh('transactions.json');
    const trx = transactions.find(t => t.id === req.params.id);
    if (!trx) return res.json({ success: false, message: 'Transaksi tidak ditemukan' });
    trx.status = status;
    trx.updatedBy = 'admin';
    trx.updatedAt = new Date().toISOString();
    await writeDB('transactions.json', transactions);
    res.json({ success: true, message: 'Status berhasil diubah' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/product/toggle/:id', requireAdmin, async (req, res) => {
  try {
    const products = await readFresh('products.json');
    const product = products.find(p => p.id === req.params.id);

    if (!product) {
      return res.json({ success: false, message: 'Produk tidak ditemukan' });
    }

    product.status = product.status === 'active' ? 'inactive' : 'active';
    await writeDB('products.json', products);

    res.json({ success: true, message: 'Status produk berhasil diubah', status: product.status });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Endpoint /admin/product/bulk-set-auto DIHAPUS TOTAL (bukan sekadar
// dinonaktifkan). Ini kemungkinan besar AKAR MASALAH insiden Sep 2026:
// tombolnya di admin.ejs cuma bilang "Set Semua ke Auto" tanpa peringatan
// apapun soal vipibmstore harus dikonfigurasi dulu -- sekali klik, SEMUA
// produk (termasuk yang gak ada hubungannya sama vipibmstore sama sekali)
// keubah ke stockSource/stockMode 'auto'. Karena kredensial vipibmstore
// emang gak pernah diisi, semua produk yang kena diam-diam berhenti bisa
// dibeli (customer bayar, generate key gagal). vipibmstore sendiri sudah
// dicabut total dari sistem ini, jadi endpoint ini juga gak relevan lagi.

app.post('/admin/product/add-keys/:id', requireAdmin, async (req, res) => {
  try {
    const { keys } = req.body;
    const products = await readFresh('products.json');
    const product = products.find(p => p.id === req.params.id);

    if (!product) {
      return res.json({ success: false, message: 'Produk tidak ditemukan' });
    }

    const newKeys = keys.split('\n').map(k => k.trim()).filter(k => k);
    product.keys = product.keys || [];
    product.keys.push(...newKeys);

    await writeDB('products.json', products);
    await notifyRestockForProduct(product.id, products);
    res.json({ success: true, message: `${newKeys.length} key berhasil ditambahkan`, keyCount: product.keys.length });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/settings/update', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { siteName, gamePanelName, about, marqueeText, whatsapp, telegram, email, downloadUrl, waChannel, setupChannel, adminUsername, categories, categoryLabels, logoUrl, fonnteToken, singleDeviceAdminLogin, showPopularSection, homeProductsLimit } = req.body;

    if (siteName)      settings.siteName      = siteName;
    if (gamePanelName) settings.gamePanelName = gamePanelName;
    if (about !== undefined) settings.about   = about;
    if (marqueeText)   settings.marqueeText   = marqueeText;
    if (adminUsername) settings.adminUsername = adminUsername;
    if (logoUrl !== undefined) settings.logoUrl = logoUrl;
    if (fonnteToken !== undefined) settings.fonnteToken = fonnteToken;
    // Toggle login admin 1 perangkat vs banyak perangkat (default: banyak/false)
    if (singleDeviceAdminLogin !== undefined) {
      settings.singleDeviceAdminLogin = (singleDeviceAdminLogin === 'true' || singleDeviceAdminLogin === true);
    }
    // Toggle tampil/sembunyi section "Produk Populer" di halaman utama (default: tampil/true)
    if (showPopularSection !== undefined) {
      settings.showPopularSection = (showPopularSection === 'true' || showPopularSection === true);
    }
    // Batas jumlah produk di grid halaman utama / per-halaman di "/produk"
    if (homeProductsLimit !== undefined && homeProductsLimit !== '') {
      const n = parseInt(homeProductsLimit);
      if (!isNaN(n) && n >= 1) settings.homeProductsLimit = Math.min(n, 100);
    }

    settings.contact = settings.contact || {};
    if (whatsapp !== undefined) settings.contact.whatsapp = whatsapp;
    if (telegram !== undefined) settings.contact.telegram = telegram;
    if (email    !== undefined) settings.contact.email    = email;
    if (downloadUrl !== undefined) settings.contact.downloadUrl = downloadUrl.trim();
    if (waChannel !== undefined) settings.contact.waChannel = String(waChannel).trim();
    if (setupChannel !== undefined) settings.contact.setupChannel = String(setupChannel).trim();

    // Handle categories update from JSON string or array
    if (categories) {
      try {
        settings.categories = JSON.parse(categories);
      } catch(e) {
        if (Array.isArray(categories)) settings.categories = categories;
      }
    }
    if (categoryLabels) {
      try {
        settings.categoryLabels = JSON.parse(categoryLabels);
      } catch(e) {
        if (typeof categoryLabels === 'object') settings.categoryLabels = categoryLabels;
      }
    }

    await writeDB('settings.json', settings);
    res.json({ success: true, message: 'Pengaturan berhasil diupdate' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── Pakasir Settings ──
app.post('/admin/settings/pakasir', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { apiKey, project, apiBaseUrl, qrisMode } = req.body;

    settings.pakasir = {
      apiKey: apiKey !== undefined ? apiKey : (settings.pakasir?.apiKey || ''),
      project: project !== undefined ? project : (settings.pakasir?.project || ''),
      apiBaseUrl: apiBaseUrl !== undefined ? apiBaseUrl : (settings.pakasir?.apiBaseUrl || 'app.pakasir.com')
    };

    if (qrisMode) settings.qrisMode = qrisMode;

    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ══════════════════════════════════════════════════════════════════
// DEBUG ENDPOINT — Cek project & API key Pakasir yang lagi aktif
// Akses: /debug/pakasir?secret=SETUP_SECRET (env var yang sama dgn setup)
// ══════════════════════════════════════════════════════════════════
app.get('/debug/pakasir', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || !safeSecretEq(req.headers['x-debug-secret'] || req.query.secret, secret)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Set SETUP_SECRET di env Vercel dan pakai ?secret=...' });
  }

  try {
    const settings = await readFresh('settings.json');
    const p = settings.pakasir || {};
    const apiKey = p.apiKey || '';
    const maskedKey = apiKey ? (apiKey.slice(0, 4) + '****' + apiKey.slice(-4)) : '(kosong)';

    res.json({
      success: true,
      project: p.project || '(kosong)',
      apiKeyMasked: maskedKey,
      apiKeyLength: apiKey.length,
      apiBaseUrl: p.apiBaseUrl || 'app.pakasir.com'
    });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── GensPay Settings ──
// 📖 Dokumentasi Integrasi: https://genspay.my.id/docs (Swagger API)
// Base URL API: https://genspay.my.id/api/v1
// Cara pakai:
//   1. Buat project di Settings → dapat API Key
//   2. Kirim API Key di header X-API-Key
//   3. Gunakan endpoint create/status/cancel
// Ada kendala? Hubungi admin.
app.post('/admin/settings/genspay', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { apiKey, baseUrl, qrisMode } = req.body;

    settings.genspay = {
      apiKey: apiKey !== undefined ? apiKey : (settings.genspay?.apiKey || ''),
      baseUrl: baseUrl !== undefined ? baseUrl : (settings.genspay?.baseUrl || 'https://genspay.my.id/api/v1')
    };

    if (qrisMode) settings.qrisMode = qrisMode;

    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── stenly.id Settings ──
// 📖 Dokumentasi: https://stenly.id/docs
// Dua kredensial TERPISAH (jangan disatukan): Secret Key (sk_live_...) buat
// panggilan API biasa, Webhook Secret (whsec_...) khusus verifikasi
// signature callback (lihat app.post('/webhook/stenly') di atas).
app.post('/admin/settings/stenly', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { apiKey, webhookSecret, baseUrl, qrisMode } = req.body;

    settings.stenly = {
      apiKey: apiKey !== undefined ? apiKey : (settings.stenly?.apiKey || ''),
      webhookSecret: webhookSecret !== undefined ? webhookSecret : (settings.stenly?.webhookSecret || ''),
      baseUrl: baseUrl !== undefined ? baseUrl : (settings.stenly?.baseUrl || 'https://stenly.id/api/v1')
    };

    if (qrisMode) settings.qrisMode = qrisMode;

    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── AutoGopay Settings ──
// Dua kredensial TERPISAH: API Key (iak_...) buat panggilan API, Webhook
// Secret buat verifikasi signature callback (lihat app.post('/webhook/autogopay')).
// Field yang tidak dikirim (undefined) TIDAK menimpa nilai tersimpan — jadi
// tombol switch mode cukup kirim { qrisMode } tanpa menyentuh kredensial.
const VALID_QRIS_MODES = ['static', 'pakasir', 'genspay', 'stenly', 'autogopay'];
app.post('/admin/settings/autogopay', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { apiKey, webhookSecret, baseUrl, qrisMode } = req.body;

    if (qrisMode !== undefined && !VALID_QRIS_MODES.includes(qrisMode)) {
      return res.json({ success: false, message: 'Mode pembayaran tidak valid' });
    }

    const cur = settings.autogopay || {};
    const clean = (v, fallback) => (typeof v === 'string' ? v.trim() : fallback);
    settings.autogopay = {
      apiKey: clean(apiKey, cur.apiKey || ''),
      webhookSecret: clean(webhookSecret, cur.webhookSecret || ''),
      baseUrl: normalizeAutogopayBaseUrl(clean(baseUrl, cur.baseUrl || AUTOGOPAY_DEFAULT_BASE_URL) || AUTOGOPAY_DEFAULT_BASE_URL)
    };

    if (qrisMode) {
      // Jangan biarkan switch ke AutoGopay kalau API Key belum ada — semua
      // transaksi baru pasti gagal bikin QR (dan diam-diam jatuh ke statis).
      if (qrisMode === 'autogopay' && !getAutogopayCreds(settings).apiKey) {
        return res.json({ success: false, message: 'Isi API Key AutoGopay dulu sebelum mengaktifkannya.' });
      }
      settings.qrisMode = qrisMode;
    }

    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Reseller API (vipibmstore) dicabut total: endpoint
// /admin/settings/reseller-api, /admin/reseller-api/test, dan
// /admin/reseller-api/products yang dulu ada di sini sudah dihapus --
// tidak ada lagi produk yang boleh bergantung ke vipibmstore, semua
// auto-restock sekarang lewat GhostSeller Partner API di bawah.

// ── GhostSeller Auto-Restock Settings ──
// Fitur: varian produk dengan stockSource='ghostseller' generate key
// LIVE dari akun partner di GhostSeller (ghostseller.my.id) setiap ada
// order, jadi stok manual tidak pernah habis selama saldo akun partner
// di sana masih cukup. Lihat ghostseller-api.js untuk detail integrasi.
// Cara pakai:
//   1. Di proyek GhostSeller: /dashboard/admin/settings/partner-api →
//      pilih akun reseller yang jadi "akun partner" RyanStore, lalu
//      Generate/Regenerate API Key.
//   2. Tempel API Key itu di sini (Base URL biasanya tidak perlu diubah).
//   3. Di Edit Produk, set salah satu varian ke Stock Source
//      "GhostSeller (Auto Restock)" lalu isi Product ID + Duration ID
//      GhostSeller-nya (lihat tombol "Lihat Katalog GhostSeller").
// Simpan + langsung test koneksi dalam SATU langkah, dan catat hasilnya
// permanen di settings (lastTestStatus/lastTestAt/lastTestMessage) --
// supaya statusnya kelihatan tiap kali halaman ini dibuka lagi, TANPA
// admin harus inget-inget/klik Test manual tiap kali. Ini gantiin pola
// lama (2 tombol terpisah: Simpan & Test) yang bikin bingung "yang
// keliatan di layar" vs "yang beneran ke-test" bisa beda kalau salah
// urutan klik atau field-nya kena autofill browser (lihat insiden
// Sep 2026 di CHANGELOG).
app.post('/admin/settings/ghostseller-api', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const { apiKey, baseUrl } = req.body;

    const nextApiKey = apiKey !== undefined ? apiKey : (settings.ghostSellerApi?.apiKey || '');
    const nextBaseUrl = baseUrl !== undefined ? baseUrl : (settings.ghostSellerApi?.baseUrl || 'https://www.ghostseller.my.id/api/v1/partner');

    // Test pakai nilai yang BARU AJA mau disimpan ini juga (bukan baca
    // ulang dari settings.json) -- jadi dijamin 100% nguji nilai yang
    // sama persis dengan yang bakal kesimpen sebentar lagi.
    const testResult = await ghostSellerApi.getProducts({ ghostSellerApi: { apiKey: nextApiKey, baseUrl: nextBaseUrl } });

    settings.ghostSellerApi = {
      apiKey: nextApiKey,
      baseUrl: nextBaseUrl,
      lastTestStatus: testResult.success ? 'ok' : 'failed',
      lastTestAt: new Date().toISOString(),
      lastTestMessage: testResult.success ? null : (testResult.message || 'Koneksi gagal')
    };
    await writeDB('settings.json', settings);

    res.json({
      success: true, // nyimpennya berhasil, terlepas dari hasil test
      testSuccess: testResult.success,
      testMessage: testResult.message,
      testCode: testResult.code,
      testStatus: testResult.status,
      productCount: testResult.success ? (Array.isArray(testResult.data?.data) ? testResult.data.data.length : 0) : undefined
    });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── VIPBestMods Reseller API V2 — simpan kredensial + tes koneksi (saldo + katalog) ──
// apiSecret tidak pernah dikirim balik ke browser; kosong saat simpan = pakai yang lama.
app.post('/admin/settings/vipbestmods-api', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = settings.vipBestModsApi || {};
    const { apiKey, apiSecret, baseUrl } = req.body;
    const next = {
      apiKey: apiKey !== undefined ? String(apiKey).trim() : (old.apiKey || ''),
      apiSecret: (apiSecret !== undefined && String(apiSecret).trim() !== '') ? String(apiSecret).trim() : (old.apiSecret || ''),
      baseUrl: vipBestModsApi.normalizeBaseUrl(baseUrl !== undefined && String(baseUrl).trim() ? baseUrl : (old.baseUrl || ''))
    };
    const tmp = { vipBestModsApi: next };
    const steps = [];
    let ok = true;
    if (!next.apiKey || !next.apiSecret) {
      steps.push({ step: 'config', ok: false, message: 'API Key / API Secret belum lengkap.' });
      ok = false;
    } else {
      steps.push({ step: 'config', ok: true, message: 'Konfigurasi terisi.' });
      const bal = await vipBestModsApi.getBalance(tmp);
      steps.push({ step: 'balance', ok: bal.success, message: bal.success ? `Saldo reseller: Rp ${Number(bal.data?.balance || 0).toLocaleString('id-ID')}` : vipBestModsApi.customerMessage(bal.code, bal.message) + ` (${bal.code})`, balance: bal.success ? Number(bal.data?.balance || 0) : undefined });
      if (!bal.success) ok = false;
      const prods = await vipBestModsApi.getProducts(tmp, { force: true });
      steps.push({ step: 'products', ok: prods.success, message: prods.success ? `${prods.data.length} item di katalog.` : vipBestModsApi.customerMessage(prods.code, prods.message) + ` (${prods.code})` });
      if (!prods.success) ok = false;
    }
    settings.vipBestModsApi = {
      ...next,
      lastTestStatus: ok ? 'ok' : 'failed',
      lastTestAt: new Date().toISOString(),
      lastTestMessage: ok ? null : (steps.find(x => !x.ok)?.message || 'Koneksi gagal')
    };
    await writeDB('settings.json', settings);
    res.json({ success: true, testSuccess: ok, steps, baseUrl: next.baseUrl });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Katalog VIPBestMods untuk dropdown mapping di Edit Produk (cache 3 menit).
app.get('/admin/vipbestmods-api/products', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const result = await vipBestModsApi.getProducts(settings, { force: req.query.refresh === '1' });
    if (!result.success) return res.json({ success: false, message: vipBestModsApi.customerMessage(result.code, result.message), code: result.code });
    res.json({ success: true, products: result.data || [] });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── Thanhub Reseller API v1 — simpan kredensial + tes koneksi (saldo + katalog) ──
// apiKey tidak pernah dikirim balik ke browser; kosong saat simpan = pakai yang lama.
app.post('/admin/settings/thanhub-api', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = settings.thanhubApi || {};
    const { apiKey, baseUrl } = req.body;
    const next = {
      apiKey: (apiKey !== undefined && String(apiKey).trim() !== '') ? String(apiKey).trim() : (old.apiKey || ''),
      baseUrl: thanhubApi.normalizeBaseUrl(baseUrl !== undefined && String(baseUrl).trim() ? baseUrl : (old.baseUrl || ''))
    };
    const tmp = { thanhubApi: next };
    const steps = [];
    let ok = true;
    if (!next.apiKey || !next.baseUrl) {
      steps.push({ step: 'config', ok: false, message: 'Base URL / API Key belum lengkap.' });
      ok = false;
    } else {
      steps.push({ step: 'config', ok: true, message: 'Konfigurasi terisi.' });
      const bal = await thanhubApi.getBalance(tmp);
      steps.push({ step: 'balance', ok: bal.success, message: bal.success ? `Saldo reseller: Rp ${Number(bal.data?.balance || 0).toLocaleString('id-ID')}${bal.data?.name ? ' (' + bal.data.name + ')' : ''}` : thanhubApi.customerMessage(bal.code) + ` (${bal.code}${bal.code === 'ip_not_allowed' ? ': IP server belum di-allowlist di Thanhub, hapus batasan IP' : ''})` });
      if (!bal.success) ok = false;
      const prods = await thanhubApi.getVariants(tmp, { force: true });
      steps.push({ step: 'products', ok: prods.success, message: prods.success ? `${prods.data.length} varian di katalog.` : thanhubApi.customerMessage(prods.code) + ` (${prods.code})` });
      if (!prods.success) ok = false;
    }
    settings.thanhubApi = {
      ...next,
      lastTestStatus: ok ? 'ok' : 'failed',
      lastTestAt: new Date().toISOString(),
      lastTestMessage: ok ? null : (steps.find(x => !x.ok)?.message || 'Koneksi gagal')
    };
    await writeDB('settings.json', settings);
    res.json({ success: true, testSuccess: ok, steps, baseUrl: next.baseUrl });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Katalog varian Thanhub untuk dropdown mapping di Edit Produk (cache 3 menit).
// ── Drip Platform API v1 — simpan kredensial + tes koneksi (saldo + katalog) ──
app.post('/admin/settings/drip-api', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const old = settings.dripApi || {};
    const { apiKey, baseUrl } = req.body;
    const next = {
      apiKey: (apiKey !== undefined && String(apiKey).trim() !== '') ? String(apiKey).trim() : (old.apiKey || ''),
      baseUrl: dripApi.normalizeBaseUrl(baseUrl !== undefined && String(baseUrl).trim() ? baseUrl : (old.baseUrl || ''))
    };
    const tmp = { dripApi: next };
    const steps = [];
    let ok = true;
    if (!next.apiKey) {
      steps.push({ step: 'config', ok: false, message: 'API Key belum diisi.' });
      ok = false;
    } else {
      steps.push({ step: 'config', ok: true, message: 'Konfigurasi terisi.' });
      const bal = await dripApi.getBalance(tmp);
      steps.push({ step: 'balance', ok: bal.success, message: bal.success ? `Saldo Drip: $${Number(bal.data?.balance || 0).toFixed(2)}` : dripApi.customerMessage(bal.code) + ` (${bal.code})` });
      if (!bal.success) ok = false;
      const prods = await dripApi.getVariants(tmp, { force: true });
      steps.push({ step: 'products', ok: prods.success, message: prods.success ? `${prods.data.length} SKU di katalog.` : dripApi.customerMessage(prods.code) + ` (${prods.code})` });
      if (!prods.success) ok = false;
    }
    settings.dripApi = { ...next, lastTestStatus: ok ? 'ok' : 'failed', lastTestAt: new Date().toISOString(), lastTestMessage: ok ? null : (steps.find(x => !x.ok)?.message || 'Koneksi gagal') };
    await writeDB('settings.json', settings);
    res.json({ success: true, testSuccess: ok, steps, baseUrl: next.baseUrl });
  } catch (error) { res.json({ success: false, message: error.message }); }
});
app.get('/admin/drip-api/products', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const result = await dripApi.getVariants(settings, { force: req.query.refresh === '1' });
    if (!result.success) return res.json({ success: false, message: dripApi.customerMessage(result.code), code: result.code });
    res.json({ success: true, variants: result.data || [] });
  } catch (error) { res.json({ success: false, message: error.message }); }
});

// Debug: tampilkan JSON MENTAH katalog Thanhub (filter ?q=nama) supaya bentuk
// field stok bisa dicek langsung.
app.get('/admin/thanhub-api/raw', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const r = await thanhubApi.request_raw(settings, '/products');
    if (!r.success) return res.json(r);
    const list = Array.isArray(r.data) ? r.data : (r.data && (r.data.products || r.data.items || r.data.data)) || [];
    const q = String(req.query.q || '').toLowerCase();
    res.json({ success: true, count: list.length, products: q ? list.filter(p => JSON.stringify(p).toLowerCase().includes(q)).slice(0, 5) : list.slice(0, 3) });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.get('/admin/thanhub-api/products', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const result = await thanhubApi.getVariants(settings, { force: req.query.refresh === '1' });
    if (!result.success) return res.json({ success: false, message: thanhubApi.customerMessage(result.code), code: result.code });
    res.json({ success: true, variants: result.data || [] });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Test koneksi GhostSeller Partner API — pakai nilai dari form (belum
// tentu sudah disimpan), sama pola dengan /admin/reseller-api/test.
// Dipertahankan buat kompatibilitas, tapi alur utama sekarang lewat
// endpoint gabungan di atas.
app.post('/admin/ghostseller-api/test', requireAdmin, async (req, res) => {
  try {
    const { apiKey, baseUrl } = req.body;
    const tempSettings = { ghostSellerApi: { apiKey, baseUrl } };
    const result = await ghostSellerApi.getProducts(tempSettings);
    if (!result.success) {
      return res.json({ success: false, message: result.message, code: result.code, status: result.status });
    }
    res.json({ success: true, productCount: Array.isArray(result.data?.data) ? result.data.data.length : 0 });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// List produk dari GhostSeller Partner API — dipakai di halaman Edit
// Produk untuk bantu admin lihat Product ID/Duration ID yang valid tanpa
// perlu buka dashboard GhostSeller terpisah.
app.get('/admin/ghostseller-api/products', requireAdmin, async (req, res) => {
  try {
    const settings = await readFresh('settings.json');
    const result = await ghostSellerApi.getProducts(settings);
    if (!result.success) return res.json({ success: false, message: result.message });
    res.json({ success: true, products: result.data?.data || [] });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ══════════════════════════════════════════════════════════════════
// DEBUG ENDPOINT — Cek API key GensPay yang lagi aktif
// Akses: /debug/genspay?secret=SETUP_SECRET (env var yang sama dgn setup)
// Set SETUP_SECRET di Vercel env vars dulu. HAPUS endpoint ini / SETUP_SECRET
// setelah selesai dipakai supaya tidak jadi celah keamanan permanen.
// ══════════════════════════════════════════════════════════════════
app.get('/debug/genspay', async (req, res) => {
  const secret = process.env.SETUP_SECRET;
  if (!secret || !safeSecretEq(req.headers['x-debug-secret'] || req.query.secret, secret)) {
    return res.status(403).json({ success: false, message: 'Akses ditolak. Set SETUP_SECRET di env Vercel dan pakai ?secret=...' });
  }

  try {
    const settings = await readFresh('settings.json');
    const p = settings.genspay || {};
    const apiKey = p.apiKey || process.env.GENSPAY_API_KEY || '';
    const maskedKey = apiKey ? (apiKey.slice(0, 4) + '****' + apiKey.slice(-4)) : '(kosong)';

    // Kalau ?orderId=VR-xxxx disertakan, coba cek status manual ke GensPay.
    // CATATAN: dokumentasi resmi GensPay (genspay.my.id/docs) TIDAK
    // menyediakan endpoint GET cek status transaksi -- checkPaymentStatusGenspay
    // di atas SELALU reject dengan pesan yang menjelaskan ini. Satu-satunya
    // sumber kebenaran status transaksi GensPay adalah webhook
    // (app.post('/webhook/genspay')) -- kalau mau tahu kenapa transaksi
    // tertentu belum auto-selesai, cek /debug/genspay?secret=...&webhookLog=1
    // (lihat parameter baru di bawah) buat lihat riwayat webhook yang masuk,
    // bukan lewat orderId di sini.
    const transactions = await readFresh('transactions.json');
    // Info diagnostik soal transactions.json ITU SENDIRI — supaya kelihatan
    // jelas apakah masalahnya "data transaksi gagal ke-load dari Supabase"
    // (transactionsLoaded akan false / totalTransactions 0 padahal harusnya
    // banyak) VERSUS "orderId yang dimasukkan salah/tidak match" (data
    // transaksi lain tetap kebaca normal, cuma orderId ini yang tidak ada).
    const diag = {
      transactionsIsArray: Array.isArray(transactions),
      totalTransactions: Array.isArray(transactions) ? transactions.length : null,
      last5OrderIds: Array.isArray(transactions) ? transactions.slice(-5).map(t => ({ orderId: t.orderId, id: t.id, status: t.status, code: t.code })) : null
    };

    let rawStatusCheck = null;
    if (req.query.orderId) {
      // Cari exact match dulu; kalau gagal, coba juga match by refId (id) atau
      // by kode order (code) — kadang yang dikasih user bukan orderId asli
      // tapi refId/kode, jadi ini bantu ketahuan salah field mana yang dipakai.
      const tx = transactions.find(t => t.orderId === req.query.orderId)
        || transactions.find(t => t.id === req.query.orderId)
        || transactions.find(t => t.code === req.query.orderId);
      try {
        const amount = tx ? tx.price : parseInt(req.query.amount || '0');
        const orderIdToQuery = tx ? tx.orderId : req.query.orderId;
        const r = await checkPaymentStatusGenspay(orderIdToQuery, amount, settings);
        rawStatusCheck = {
          queriedOrderId: orderIdToQuery,
          queriedAmount: amount,
          foundLocalTransaction: !!tx,
          matchedBy: tx ? (tx.orderId === req.query.orderId ? 'orderId' : (tx.id === req.query.orderId ? 'refId' : 'code')) : null,
          localStatus: tx?.status,
          localPaymentGateway: tx?.paymentGateway,
          rawResponse: r
        };
      } catch (e) {
        rawStatusCheck = { error: e.message };
      }
    }

    res.json({
      success: true,
      apiKeyMasked: maskedKey,
      apiKeyLength: apiKey.length,
      baseUrl: p.baseUrl || process.env.GENSPAY_BASE_URL || 'https://genspay.my.id/api/v1',
      docs: 'https://genspay.my.id/docs',
      diag,
      rawStatusCheck,
      // Riwayat 30 webhook terakhir yang masuk -- ini sumber kebenaran
      // paling langsung buat lihat kenapa transaksi belum auto-selesai
      // (kosong = webhook belum pernah masuk sama sekali; ada entry tapi
      // result bukan "finalized" = webhook masuk tapi ditolak/di-skip,
      // lihat field result-nya buat tahu kenapa).
      webhookLog: webhookLog.slice(0, 30)
    });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// Test koneksi — mendukung Pakasir DAN GensPay, tergantung parameter `gateway`
// yang dikirim frontend ('pakasir' atau 'genspay').
app.post('/admin/qris/test', requireAdmin, async (req, res) => {
  try {
    const { gateway, apiKey, project, apiBaseUrl, baseUrl, webhookSecret } = req.body;
    let testSettings;
    if (gateway === 'pakasir') {
      testSettings = { qrisMode: 'pakasir', pakasir: { apiKey, project, apiBaseUrl: apiBaseUrl || 'app.pakasir.com' } };
    } else if (gateway === 'stenly') {
      testSettings = { qrisMode: 'stenly', stenly: { apiKey, webhookSecret, baseUrl: baseUrl || 'https://stenly.id/api/v1' } };
    } else if (gateway === 'autogopay') {
      // Beda dari gateway lain: test AutoGopay tidak membuat invoice sungguhan
      // (lihat testAutogopayConnection).
      try {
        await testAutogopayConnection({ qrisMode: 'autogopay', autogopay: { apiKey, baseUrl } });
        return res.json({ success: true });
      } catch (e) {
        return res.json({ success: false, message: e.message });
      }
    } else {
      testSettings = { qrisMode: 'genspay', genspay: { apiKey, baseUrl: baseUrl || 'https://genspay.my.id/api/v1' } };
    }
    try {
      await createQRISPayment('test-' + Date.now(), 1000, testSettings);
      res.json({ success: true });
    } catch (e) {
      res.json({ success: false, message: e.message });
    }
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

// ── Kredensial Supabase di admin panel (service role butuh password admin lagi) ──
app.get('/admin/settings/supabase', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, url: (process.env.SUPABASE_URL || '').trim(), hasKey: !!process.env.SUPABASE_SERVICE_ROLE_KEY });
});

app.post('/admin/settings/supabase/reveal', requireAdmin, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const origin = req.get('origin');
    if (origin && origin.replace(/^https?:\/\//, '') !== (req.get('x-forwarded-host') || req.get('host'))) {
      return res.status(403).json({ success: false, message: 'Permintaan ditolak.' });
    }
    const limitKey = 'reveal:' + req.ip;
    const { blocked, wait } = checkLoginBlocked(limitKey);
    if (blocked) return res.status(429).json({ success: false, message: `Terlalu banyak percobaan. Coba lagi dalam ${wait} menit.` });
    const settings = await readFresh('settings.json');
    const match = await bcrypt.compare(String(req.body.password || ''), settings.adminPassword || '').catch(() => false);
    if (!match) {
      recordLoginFail(limitKey);
      return res.json({ success: false, message: 'Password admin salah.' });
    }
    clearLoginFail(limitKey);
    res.json({ success: true, key: (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim() });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/settings/password', requireAdmin, async (req, res) => {
  try {
    const { newPassword } = req.body;

    if (!newPassword || newPassword.length < 6) {
      return res.json({ success: false, message: 'Password minimal 6 karakter' });
    }

    const settings = await readFresh('settings.json');
    settings.adminPassword = await bcrypt.hash(newPassword, 12);

    await writeDB('settings.json', settings);
    res.json({ success: true, message: 'Password admin berhasil diubah' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/settings/popular-products', requireAdmin, async (req, res) => {
  try {
    const { popularProductIds } = req.body;
    const settings = await readFresh('settings.json');
    settings.popularProductIds = Array.isArray(popularProductIds) ? popularProductIds : [];
    await writeDB('settings.json', settings);
    res.json({ success: true, popularProductIds: settings.popularProductIds });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.post('/admin/settings/reseller', requireAdmin, async (req, res) => {
  try {
    const { resellerEnabled, resellerPrice, resellerDiscount, resellerNote, resellerMinDeposit, depositEnabled, depositMin } = req.body;
    const settings = await readFresh('settings.json');
    settings.resellerEnabled = resellerEnabled === 'true' || resellerEnabled === true;
    if (resellerPrice !== undefined && resellerPrice !== '') {
      const price = parseInt(resellerPrice);
      if (isNaN(price) || price < 0) return res.json({ success: false, message: 'Harga reseller tidak valid' });
      settings.resellerPrice = price;
    }
    if (resellerDiscount !== undefined && resellerDiscount !== '') {
      const discount = parseInt(resellerDiscount);
      if (isNaN(discount) || discount < 0 || discount > 100) return res.json({ success: false, message: 'Diskon harus antara 0-100%' });
      settings.resellerDiscount = discount;
    }
    if (resellerMinDeposit !== undefined && resellerMinDeposit !== '') {
      const minDep = parseInt(resellerMinDeposit);
      if (isNaN(minDep) || minDep < 0) return res.json({ success: false, message: 'Minimal deposit tidak valid' });
      settings.resellerMinDeposit = minDep;
    }
    if (depositEnabled !== undefined) settings.depositEnabled = depositEnabled === 'true' || depositEnabled === true;
    if (depositMin !== undefined && depositMin !== '') {
      const dm = parseInt(depositMin);
      if (isNaN(dm) || dm < 1000) return res.json({ success: false, message: 'Minimal top up pembeli minimal Rp 1.000' });
      settings.depositMin = dm;
    }
    if (resellerNote !== undefined) settings.resellerNote = resellerNote;
    await writeDB('settings.json', settings);
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.post('/admin/user/toggle-reseller/:id', requireAdmin, async (req, res) => {
  try {
    const users = await readFresh('users.json');
    const user = users.find(u => u.id === req.params.id);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });
    user.is_reseller = !user.is_reseller;
    user.role = user.is_reseller ? 'reseller' : 'user';
    if (user.is_reseller) {
      user.reseller_since = user.reseller_since || new Date().toISOString();
      user.reseller_code = user.reseller_code || ('RSL-' + user.username.toUpperCase().slice(0, 4) + '-' + crypto.randomBytes(2).toString('hex').toUpperCase());
    }
    await writeDB('users.json', users);
    res.json({ success: true, is_reseller: user.is_reseller });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Admin koreksi/tambah saldo wallet user secara manual (mis. transfer di luar QRIS)
app.post('/admin/user/adjust-balance/:id', requireAdmin, async (req, res) => {
  try {
    const amount = parseInt(req.body.amount);
    if (isNaN(amount) || amount === 0) return res.json({ success: false, message: 'Nominal tidak valid' });

    const users = await readFresh('users.json');
    const user = users.find(u => u.id === req.params.id);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });

    const newBalance = (user.balance || 0) + amount;
    if (newBalance < 0) return res.json({ success: false, message: 'Saldo tidak boleh minus' });
    user.balance = newBalance;
    await writeDB('users.json', users);

    const transactions = await readFresh('transactions.json');
    transactions.push({
      id: uuidv4(), orderId: `ADJ-${Date.now()}`, code: generateOrderCode(),
      userId: user.id, type: 'adjustment', productName: amount > 0 ? 'Penambahan Saldo (Admin)' : 'Pengurangan Saldo (Admin)',
      amount, price: Math.abs(amount), customerName: user.username, wa: user.wa,
      status: 'done', paidAt: new Date().toISOString(),
      createdAt: new Date().toISOString(), time: formatDate(), confirmedBy: 'admin'
    });
    await writeDB('transactions.json', transactions);

    res.json({ success: true, balance: user.balance });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// ── ARCADE: admin kasih koin ke user pilihan ──
app.post('/admin/arcade/give-coin/:id', requireAdmin, async (req, res) => {
  try {
    const amount = parseInt(req.body.amount);
    if (isNaN(amount) || amount === 0) return res.json({ success: false, message: 'Jumlah koin tidak valid' });

    const users = await readFresh('users.json');
    const user = users.find(u => u.id === req.params.id);
    if (!user) return res.json({ success: false, message: 'User tidak ditemukan' });

    const newCoins = (user.coins || 0) + amount;
    if (newCoins < 0) return res.json({ success: false, message: 'Koin tidak boleh minus' });
    user.coins = newCoins;
    await writeDB('users.json', users);

    const transactions = await readFresh('transactions.json');
    transactions.push({
      id: uuidv4(), type: 'coin-adjustment', userId: user.id,
      productName: amount > 0 ? 'Penambahan Koin Arcade (Admin)' : 'Pengurangan Koin Arcade (Admin)',
      amount, status: 'done', createdAt: new Date().toISOString(), time: formatDate(), confirmedBy: 'admin'
    });
    await writeDB('transactions.json', transactions);

    res.json({ success: true, coins: user.coins, username: user.username });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// ── ARCADE: admin simpan konfigurasi hadiah gacha (support tambah/hapus, termasuk hadiah tipe "key") ──
app.post('/admin/arcade/save-prizes', requireAdmin, async (req, res) => {
  try {
    const { prizes } = req.body; // [{ id, label, type, value?, productId?, weight }]
    if (!Array.isArray(prizes) || !prizes.length) return res.json({ success: false, message: 'Data hadiah tidak valid' });

    const products = await readFresh('products.json');
    const cleaned = [];
    for (const p of prizes) {
      const weight = parseInt(p.weight);
      if (isNaN(weight) || weight < 0) {
        return res.json({ success: false, message: `Bobot tidak valid untuk hadiah "${p.label || p.id || ''}"` });
      }
      if (!['zonk', 'saldo', 'voucher', 'key'].includes(p.type)) {
        return res.json({ success: false, message: `Tipe hadiah tidak dikenal: ${p.type}` });
      }

      if (p.type === 'zonk') {
        cleaned.push({ id: p.id || 'zonk', label: p.label || 'Zonk, coba lagi!', type: 'zonk', weight });
        continue;
      }

      if (p.type === 'key') {
        const product = products.find(pr => pr.id === p.productId);
        if (!product) return res.json({ success: false, message: 'Pilih product untuk hadiah key terlebih dahulu' });
        cleaned.push({
          id: (p.id && String(p.id).trim()) ? p.id : uuidv4(),
          label: `Free Key: ${product.name}`,
          type: 'key',
          productId: product.id,
          weight
        });
        continue;
      }

      // saldo / voucher
      const value = parseInt(p.value);
      if (isNaN(value) || value < 0) {
        return res.json({ success: false, message: `Nilai tidak valid untuk hadiah "${p.label || p.id || ''}"` });
      }
      cleaned.push({
        id: (p.id && String(p.id).trim()) ? p.id : uuidv4(),
        label: p.type === 'saldo' ? `Saldo Rp ${value.toLocaleString('id-ID')}` : `Voucher Diskon ${value}%`,
        type: p.type,
        value,
        weight
      });
    }

    const settings = await readFresh('settings.json');
    settings.gacha = { prizes: cleaned };
    await writeDB('settings.json', settings);
    res.json({ success: true, prizes: cleaned });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});
app.post('/admin/transaction/confirm/:id', requireAdmin, async (req, res) => {
  try {
    const transactions = await readFresh('transactions.json');
    const transaction = transactions.find(t => t.id === req.params.id);
    if (!transaction) return res.json({ success: false, message: 'Transaksi tidak ditemukan' });
    // Transaksi yang sudah 'done' TAPI outOfStock (key belum pernah terkirim)
    // harus tetap bisa di-retry dari sini setelah admin restock -- sebelumnya
    // guard ini menolak duluan dengan "Transaksi sudah selesai" walau key
    // sebenarnya belum pernah dikirim ke pembeli sama sekali.
    if (transaction.status === 'done' && !(transaction.outOfStock && !transaction.key)) {
      return res.json({ success: false, message: 'Transaksi sudah selesai' });
    }

    // Jika transaksi reseller, upgrade user
    if (transaction.type === 'reseller') {
      const users = await readFresh('users.json');
      const u = users.find(u => u.id === transaction.userId);
      if (u) {
        u.is_reseller = true;
        u.role = 'reseller';
        u.reseller_since = u.reseller_since || new Date().toISOString();
        u.reseller_code = u.reseller_code || ('RSL-' + u.username.toUpperCase().slice(0, 4) + '-' + crypto.randomBytes(2).toString('hex').toUpperCase());
        await writeDB('users.json', users);
      }
      transaction.status = 'done';
      transaction.paidAt = new Date().toISOString();
      await writeDB('transactions.json', transactions);
      return res.json({ success: true, type: 'reseller' });
    }

    // Jika transaksi top up saldo wallet, kreditkan saldo user
    if (transaction.type === 'deposit') {
      const users = await readFresh('users.json');
      const u = users.find(u => u.id === transaction.userId);
      if (u) {
        u.balance = (u.balance || 0) + (transaction.amount || transaction.price || 0);
        await writeDB('users.json', users);
      }
      transaction.status = 'done';
      transaction.paidAt = new Date().toISOString();
      await writeDB('transactions.json', transactions);
      return res.json({ success: true, type: 'deposit', balance: u?.balance || 0 });
    }

    // Transaksi produk biasa: ambil key
    // PENTING: kalau durasi diminta (days ada) tapi tidak ada key bertag
    // durasi itu, JANGAN jatuh ke "ambil apa saja" — key tersisa bisa saja
    // bertag durasi lain, dan itu penyebab bug "beli 1 hari malah dikirim
    // yang 10 hari". Fallback ke generic (tanpa tag) tetap boleh, karena
    // generic memang tidak diklaim untuk durasi manapun.
    // FIX: readFresh (bukan readDB) — fungsi ini MEMBACA products.json lalu
    // MENULIS BALIK (writeDB) hasil pengurangan stok key. Kalau baca data
    // basi (instance lain baru saja nambah/kurangi stok key produk ini),
    // write-back di sini bisa overwrite perubahan itu dan bikin stok key
    // salah hitung / hilang diam-diam.
    const products = await readFresh('products.json');
    const product = products.find(p => p.id === transaction.productId);
    let key = null;
    let keyError = null;
    if (product) {
      const settingsForKey = await readFresh('settings.json');
      // idempotencyKey = transaction.id (stabil) — supaya kalau admin klik
      // konfirmasi 2x karena double-tap, produk mode 'auto' tidak generate
      // 2 key / motong saldo reseller 2x untuk transaksi yang sama.
      const wantQty = Math.max(1, parseInt(transaction.qty, 10) || 1);
      const keysRes = await resolveProductKeys(product, transaction.selectedDays, settingsForKey, {
        selectedUnit: txUnit(transaction),
        customerReference: transaction.customerName || transaction.code,
        target: transaction.wa || undefined,
        idempotencyKey: transaction.id
      }, wantQty);
      key = keysRes.keys.length ? keysRes.keys.join('\n') : null;
      keyError = keysRes.error || null;
      if (key) {
        product.sold = (product.sold || 0) + keysRes.keys.length;
        await writeDB('products.json', products);
        await awardReferral(transaction.userId, Number(transaction.totalPayment || transaction.price || 0));
        if (keysRes.keys.length < wantQty) {
          transaction.partial = true;
          transaction.deliveredQty = keysRes.keys.length;
          keyError = `Hanya ${keysRes.keys.length} dari ${wantQty} key terkirim. ${keyError || ''}`.trim();
        }
      }
    }

    transaction.status = 'done';
    transaction.key = key;
    transaction.outOfStock = !key;
    transaction.stockError = key ? (transaction.partial ? keyError : null) : (keyError || 'Stok habis - tidak ada key tersedia untuk produk ini');
    transaction.paidAt = new Date().toISOString();
    transaction.confirmedBy = 'admin';
    await writeDB('transactions.json', transactions);

    if (!key) {
      return res.json({ success: true, key: null, outOfStock: true, warning: transaction.stockError });
    }
    res.json({ success: true, key, outOfStock: false });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// Leaderboard route
app.get('/leaderboard', (req, res) => {
  const transactions = readDB('transactions.json');
  const users = readDB('users.json');
  const settings = readDB('settings.json');

  // Calculate leaderboard (hanya transaksi pembelian produk beneran, lihat
  // computeLeaderboard() untuk detail kenapa deposit/reseller/gacha/
  // adjustment tidak boleh ikut dihitung)
  const leaderboard = computeLeaderboard(transactions, users, 100, { monthly: true });

  const user = getSessionUser(req);
  let me = null;
  if (user && !user.isAdmin) {
    const hit = leaderboard.find(x => x.userId === user.id);
    me = hit ? { rank: hit.rank, spent: hit.totalSpent, qty: hit.totalQty, next: hit.rank > 1 ? Math.max(0, Math.ceil(leaderboard[hit.rank - 2].totalSpent - hit.totalSpent) + 1) : 0 } : { rank: null };
  }

  res.render('pages/leaderboard', {
    leaderboard,
    settings,
    user,
    me,
    endsAt: lbMonthRange().end
  });
});

// API endpoints
app.get('/api/products', async (req, res) => {
  if (!checkApiRateLimit(req.ip)) return res.status(429).json({ success: false, message: 'Terlalu banyak permintaan. Coba lagi nanti.' });
  res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
  const products = (await readSmart('products.json'))
    .filter(p => p.status === 'active')
    // SECURITY: jangan kirim keys ke publik — keys hanya dikirim setelah pembayaran sukses
    // stockCount unlimited HANYA untuk GhostSeller (lihat catatan lengkap di
    // popularProductsSafe atas, termasuk kenapa 999999 bukan Infinity --
    // endpoint ini juga JSON.stringify lewat res.json(), masalah yang sama
    // persis berlaku di sini).
    .map(({ keys, ...safe }) => ({ ...safe, stockCount: (isAutoStockSource(safe.stockMode) || safe.stockMode === 'mixed' || (Array.isArray(safe.pricingOptions) && safe.pricingOptions.some(o => isAutoStockSource(o.stockSource)))) ? 999999 : (keys || []).length }));
  res.json(products);
});

// ── Helper: validasi & hitung diskon voucher ──
const validateVoucher = async (code, price, userId) => {
  if (!code) return { valid: false, error: 'Kode kosong' };
  const vouchers = await readFresh('vouchers.json');
  const v = vouchers.find(v => v.code.toUpperCase() === code.trim().toUpperCase());
  if (!v) return { valid: false, error: 'Kode voucher tidak ditemukan' };
  if (!v.active) return { valid: false, error: 'Voucher tidak aktif' };
  if (v.expiresAt && new Date(v.expiresAt) < new Date()) return { valid: false, error: 'Voucher sudah kadaluarsa' };
  if (v.maxUses > 0 && v.usedCount >= v.maxUses) return { valid: false, error: 'Voucher sudah habis digunakan' };
  if (v.minPurchase > 0 && price < v.minPurchase) return { valid: false, error: `Minimal pembelian Rp ${v.minPurchase.toLocaleString('id-ID')}` };
  // Cegah reseller double-discount: kalau voucher punya flag excludeReseller,
  // tolak pemakaian oleh akun reseller (mereka sudah dapat diskon harga reseller).
  if (v.excludeReseller && userId) {
    const users = readDB('users.json');
    const u = users.find(u => u.id === userId);
    if (u?.is_reseller) return { valid: false, error: 'Voucher ini tidak berlaku untuk akun Reseller' };
  }
  if (v.perUserLimit > 0 && userId) {
    const userUses = (v.usages || []).filter(u => u.userId === userId).length;
    if (userUses >= v.perUserLimit) return { valid: false, error: 'Kamu sudah pernah memakai voucher ini' };
  }
  const discount = v.type === 'percent'
    ? Math.round(price * v.value / 100)
    : Math.min(v.value, price);
  const finalPrice = Math.max(price - discount, 0);
  return { valid: true, voucher: v, discount, finalPrice };
};

app.get('/api/stats', async (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
  const products = await readSmart('products.json');
  const testimonials = await readSmart('testimonials.json');
  const users = await readSmart('users.json');
  const active = products.filter(p => p.status === 'active');
  const totalSold = products.reduce((s, p) => s + (p.sold || 0), 0);
  const avgRating = testimonials.length
    ? (testimonials.reduce((s, t) => s + (t.rating || 0), 0) / testimonials.length).toFixed(1)
    : '0.0';
  res.json({
    totalSold,
    totalActiveProducts: active.length,
    totalUsers: users.length,
    avgRating: parseFloat(avgRating)
  });
});

// Cek voucher (user)
app.post('/api/voucher/check', requireAuth, async (req, res) => {
  const { code, price } = req.body;
  if (!code || !price) return res.json({ valid: false, error: 'Data tidak lengkap' });
  const result = await validateVoucher(code, parseInt(price), req.session.userId);
  if (!result.valid) return res.json({ valid: false, error: result.error });
  res.json({
    valid: true,
    code: result.voucher.code,
    type: result.voucher.type,
    value: result.voucher.value,
    description: result.voucher.description || '',
    discount: result.discount,
    finalPrice: result.finalPrice
  });
});

app.get('/api/transactions', requireAdmin, (req, res) => {
  const transactions = readDB('transactions.json');
  res.json(transactions);
});

app.get('/api/testimonials', async (req, res) => {
  if (!checkApiRateLimit(req.ip)) return res.status(429).json({ success: false, message: 'Terlalu banyak permintaan.' });
  res.setHeader('Cache-Control', 'public, max-age=30, s-maxage=60, stale-while-revalidate=300');
  const testimonials = await readSmart('testimonials.json');
  const users = await readSmart('users.json');
  const featured = req.query.featured === 'true';
  const verifiedOnly = req.query.verified === 'true';
  const productId = req.query.product;

  let filtered = testimonials;

  if (featured) {
    filtered = filtered.filter(t => t.featured && t.verified);
  } else if (verifiedOnly) {
    filtered = filtered.filter(t => t.verified);
  }

  if (productId) {
    filtered = filtered.filter(t => t.product === productId || t.productName === productId);
  }

  // Sort by date descending
  filtered.sort((a, b) => new Date(b.date) - new Date(a.date));

  // Attach user photo if available
  filtered = filtered.map(t => {
    const u = users.find(u => u.username === t.username);
    return { ...t, photo: u?.photo || null };
  });

  // Pad with fake entries so page always looks alive
  const fakeTestimonials = [
    { id:'fake1', username:'Rizky F.',    name:'Rizky F.',    rating:5, text:'Mod FF-nya mantap, udah 3 bulan pakai dan aman-aman aja. Fitur lengkap dari ESP sampai fly hack. CS juga responsif banget!', product:'ff',         productName:'FREE FIRE MAX',      date:'2025-05-20', verified:true },
    { id:'fake2', username:'Andi S.',     name:'Andi S.',     rating:5, text:'ML mod-nya lengkap banget! Map hack, drone view, sampai skin all hero ada. Auto update jadi nggak perlu repot tiap update.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-05-18', verified:true },
    { id:'fake3', username:'Dimas P.',    name:'Dimas P.',    rating:5, text:'Support fast response! Pas ada masalah langsung dibantu sampai beres. PUBG mod-nya juga smooth, nggak lag sama sekali.', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-05-15', verified:true },
    { id:'fake4', username:'farhan99',    name:'farhan',      rating:5, text:'Beli sertifikat anti-banned udah 2x dan alhamdulillah akun tetap aman. Worth it banget harganya segitu.', product:'sertifikat', productName:'SERTIFIKAT', date:'2025-05-10', verified:true },
    { id:'fake5', username:'gamer_mlbb',  name:'Wanda M.',    rating:4, text:'Produknya bagus, pengiriman key cepet banget. Cuma kadang agak lag di device lama tapi overall oke lah.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-05-08', verified:true },
    { id:'fake6', username:'ACA XITERZ', name:'ACA',          rating:5, text:'Udah lama langganan di sini, belum pernah kecewa. Proses beli gampang, bayar QRIS langsung dapat key. Recommended!', product:'ff',       productName:'FREE FIRE MAX',      date:'2025-05-05', verified:true },
    { id:'fake7', username:'bintang_07',  name:'bintang',     rating:5, text:'Lifetime PUBGM worth it banget. Udah 6 bulan masih lancar jaya, fitur no recoil-nya mantul.', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-04-28', verified:true },
    { id:'fake8', username:'rizky_ff',    name:'Rizky',       rating:4, text:'Kalau FF mod-nya top. Pernah ada issue tapi langsung di-handle sama admin. Keep up the good work!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-04-20', verified:true },
    { id:'fake9', username:'keymaster',   name:'Kevin',       rating:5, text:'CODM mod anti-recoil smooth banget. Rank dari Silver langsung naik ke Platinum dalam seminggu haha.', product:'codm',     productName:'CODM',    date:'2025-04-15', verified:true },
    { id:'fake10',username:'abil',        name:'abil',        rating:5, text:'Ini toko mod menu terpercaya yang pernah aku coba. Transaksi aman, key langsung masuk, CS ramah.', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-04-10', verified:true },
    { id:'fake11',username:'Hergi',       name:'Hergi',       rating:5, text:'Valorant ESP-nya akurat banget. Sudah 2 bulan pake dan belum ada masalah sama sekali. Pelayanan top!', product:'val',      productName:'VALORANT', date:'2025-04-05', verified:true },
    { id:'fake12',username:'rehan',       name:'rehan',       rating:5, text:'HOK mod-nya mantap, map hack dan skin unlock semua ada. Proses beli cepet dan key langsung terkirim.', product:'hok',     productName:'HOK',     date:'2025-03-28', verified:true },
    { id:'fake13',username:'Saell',       name:'Saell',       rating:5, text:'Beli Free Fire MAX bundle, prosesnya cepet banget! Cuma 2 menit key langsung masuk. Akun aman sampai sekarang.', product:'ff',         productName:'FREE FIRE MAX',      date:'2025-03-25', verified:true },
    { id:'fake14',username:'GamerKing99', name:'GamerKing99', rating:5, text:'MLBB mod-nya juara! Skin all hero gratis, map hack jalan mulus. Adminnya juga friendly, fast respon.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-03-20', verified:true },
    { id:'fake15',username:'SkyyFire',    name:'SkyyFire',    rating:5, text:'PUBG mod smooth banget di HP kentang sekalipun. No lag, no crash. Harga juga affordable banget!', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-03-15', verified:true },
    { id:'fake16',username:'ShadowX',     name:'ShadowX',     rating:5, text:'Udah 4x beli di sini, selalu puas. Key original, legit, dan awet. Best store for mod menu!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-03-10', verified:true },
    { id:'fake17',username:'NightWolf',   name:'NightWolf',   rating:4, text:'PUBGM no recoil mantap, tapi kadang auto aim agak delay. Overall masih oke sih, worth the price.', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-03-05', verified:true },
    { id:'fake18',username:'LunarKing',   name:'LunarKing',   rating:5, text:'MLBB dron view works perfectly! Enemy location always visible. Rank naik terus dari season kemarin.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-02-28', verified:true },
    { id:'fake19',username:'NeonVibes',   name:'NeonVibes',   rating:5, text:'FF aimbot-nya smooth, headshot mulus. UDAH 3 BULAN pakai dan belum pernah kena ban. Mantap!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-02-20', verified:true },
    { id:'fake20',username:'StormRider',  name:'StormRider',  rating:4, text:'Produk bagus, cuma pengiriman key agak lama pas weekend. Tapi overall puas, CS-nya ramah.', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-02-15', verified:true },
    { id:'fake21',username:'GhostByte',   name:'GhostByte',   rating:5, text:'FF wallhack jernih, bisa lihat musuh tembus dinding. Gameplay jadi lebih seru dan menang terus!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-02-10', verified:true },
    { id:'fake22',username:'CyberRush',   name:'CyberRush',   rating:5, text:'MLBB skin all hero unlocked, effect skill keliatan keren banget! Teman-teman pada kaget.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-02-05', verified:true },
    { id:'fake23',username:'AlphaGod',    name:'AlphaGod',    rating:5, text:'PUBG mod versi terbaru udah support map Livik juga. Smooth, nggak ada glitch. Top banget!', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-01-28', verified:true },
    { id:'fake24',username:'IronPhoenix', name:'IronPhoenix', rating:5, text:'FF mod ini yang paling stabil dari semua yang pernah aku coba. Langganan bulanan, worth it!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-01-20', verified:true },
    { id:'fake25',username:'TurboAce',    name:'TurboAce',    rating:4, text:'MLBB drone view bagus, tapi agak boros battery. Overall recommend buat yang mau rank push.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2025-01-15', verified:true },
    { id:'fake26',username:'NovaStar',    name:'NovaStar',    rating:5, text:'FF ESP wallhack akurat, bisa lihat posisi semua musuh. Combo sama aimbot auto winner!', product:'ff',        productName:'FREE FIRE MAX',      date:'2025-01-10', verified:true },
    { id:'fake27',username:'DragonByte',  name:'DragonByte',  rating:5, text:'PUBG no recoil + auto headshot combo mantap! Rank naik dari Gold ke Diamond dalam 2 minggu.', product:'pubgm',     productName:'PUBG MOBILE',   date:'2025-01-05', verified:true },
    { id:'fake28',username:'MegaBoss',    name:'MegaBoss',    rating:5, text:'Beli mod menu di sini gampang banget, bayar pakai QRIS langsung dapat key. Nggak ribet!', product:'ff',        productName:'FREE FIRE MAX',      date:'2024-12-28', verified:true },
    { id:'fake29',username:'PulseWave',   name:'PulseWave',   rating:4, text:'MLBB mod oke, tapi perlu update manual tiap patch baru. Harusnya auto update sih.', product:'ml',        productName:'MOBILE LEGENDS',    date:'2024-12-20', verified:true },
    { id:'fake30',username:'HyperCore',   name:'HyperCore',   rating:5, text:'PUBG speed hack works! Movement jadi cepat, musuh nggak bisa ngejar. Asik banget!', product:'pubgm',     productName:'PUBG MOBILE',   date:'2024-12-15', verified:true },
  ];

  // Filter fake by product if requested
  let finalFake = fakeTestimonials;
  if (productId) {
    finalFake = fakeTestimonials.filter(f => f.product === productId || f.productName === productId);
  }

  // Only add fake entries that don't duplicate real usernames
  const realUsernames = new Set(filtered.map(t => (t.username||'').toLowerCase()));
  const paddedFake = finalFake.filter(f => !realUsernames.has((f.username||'').toLowerCase()));

  // Merge: real first, then fake (capped so total stays reasonable)
  const maxDisplay = 30;
  const combined = [...filtered, ...paddedFake].slice(0, maxDisplay);

  res.json(combined);
});

app.post('/api/testimonials', requireAuth, async (req, res) => {
  try {
    const { productId, productName, rating, text } = req.body;
    if (!productId || !rating || !text) return res.json({ success: false, message: 'Data tidak lengkap' });
    const ratingNum = parseInt(rating);
    if (ratingNum < 1 || ratingNum > 5) return res.json({ success: false, message: 'Rating tidak valid' });
    if (!text.trim()) return res.json({ success: false, message: 'Ulasan tidak boleh kosong' });
    if (text.trim().length > 500) return res.json({ success: false, message: 'Ulasan maksimal 500 karakter' });

    // Hanya user yang sudah membeli (transaksi sukses/done) produk ini yang boleh kirim testimoni
    const transactions = readDB('transactions.json');
    const hasPurchased = transactions.some(t =>
      t.userId === req.session.userId &&
      t.productId === productId &&
      t.status === 'done'
    );
    if (!hasPurchased) {
      return res.json({ success: false, message: 'Hanya pembeli produk ini yang bisa memberikan rating/testimoni' });
    }

    const users = readDB('users.json');
    const user = users.find(u => u.id === req.session.userId);
    const testimonials = readDB('testimonials.json');

    testimonials.unshift({
      id: uuidv4(),
      product: productId,
      productName: productName || '',
      username: user?.username || 'Pengguna',
      rating: ratingNum,
      text: text.trim(),
      date: new Date().toISOString(),
      verified: true,
      featured: false
    });

    await writeDB('testimonials.json', testimonials);
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.post('/admin/testimonial/add', requireAdmin, async (req, res) => {
  try {
    const { name, username, rating, text, product, verified, featured } = req.body;
    const testimonials = await readFresh('testimonials.json');

    const newTestimonial = {
      id: `testi-${Date.now()}`,
      name,
      username: username || null,
      rating: parseInt(rating) || 5,
      text,
      product: product || null,
      date: new Date().toISOString(),
      verified: verified === true || verified === 'true',
      featured: featured === true || featured === 'true'
    };

    testimonials.push(newTestimonial);
    await writeDB('testimonials.json', testimonials);

    res.json({ success: true, message: 'Testimoni berhasil ditambahkan' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/testimonial/delete/:id', requireAdmin, async (req, res) => {
  try {
    let testimonials = await readFresh('testimonials.json');
    testimonials = testimonials.filter(t => t.id !== req.params.id);
    await writeDB('testimonials.json', testimonials);
    res.json({ success: true, message: 'Testimoni berhasil dihapus' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/testimonial/toggle-featured/:id', requireAdmin, async (req, res) => {
  try {
    const testimonials = await readFresh('testimonials.json');
    const testi = testimonials.find(t => t.id === req.params.id);
    if (!testi) return res.json({ success: false, message: 'Testimoni tidak ditemukan' });

    testi.featured = !testi.featured;
    await writeDB('testimonials.json', testimonials);
    res.json({ success: true, message: 'Status featured berhasil diubah' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.post('/admin/testimonial/toggle-verified/:id', requireAdmin, async (req, res) => {
  try {
    const testimonials = await readFresh('testimonials.json');
    const testi = testimonials.find(t => t.id === req.params.id);
    if (!testi) return res.json({ success: false, message: 'Testimoni tidak ditemukan' });

    testi.verified = !testi.verified;
    await writeDB('testimonials.json', testimonials);
    res.json({ success: true, message: testi.verified ? 'Testimoni berhasil diverifikasi' : 'Verifikasi dicabut' });
  } catch (error) {
    res.json({ success: false, message: error.message });
  }
});

app.get('/api/notifications', (req, res) => {
  if (!checkApiRateLimit(req.ip)) return res.status(429).json({ success: false, message: 'Terlalu banyak permintaan.' });
  // Data sama untuk semua pengunjung -> cache di edge Vercel 60 dtk, jadi ratusan
  // pengunjung cuma memicu ~1 invocation/menit, bukan 1 per pengunjung.
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=120');
  const notifs = readDB('notifications.json').slice(0, 20);
  // SECURITY: anonimkan nama pembeli — hanya tampilkan initial agar tidak bocor daftar username asli
  const anonymize = (name = '') => {
    if (!name) return '***';
    return name[0] + '*'.repeat(Math.max(name.length - 1, 2));
  };
  const enriched = notifs.map(({ id, type, productName, price, timeStr, buyerName }) => ({
    id, type, productName, price, timeStr,
    buyerName: anonymize(buyerName),
    buyerPhoto: null
  }));
  res.json(enriched);
});

app.get('/api/leaderboard', (req, res) => {
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=120, stale-while-revalidate=300');
  const transactions = readDB('transactions.json');
  const users = readDB('users.json');
  const data = computeLeaderboard(transactions, users, 10, { monthly: true }).map(e => ({ ...e, username: e.handle, isReal: true }));
  res.json({ success: true, data });
});

// ═══════════════════════════════════════════════════════════
// ADMIN ROUTES
// ═══════════════════════════════════════════════════════════

// Admin Product Edit Page
app.get('/admin/product-edit', requireAdmin, async (req, res) => {
  const [products, settings] = await Promise.all([readFresh('products.json'), readFresh('settings.json')]);
  const productId = req.query.id;
  const product = productId ? products.find(p => p.id === productId) : null;
  res.render('pages/admin-product-edit', { product, products, settings });
});

// Admin Theme Settings Page
app.get('/admin/theme-settings', requireAdmin, async (req, res) => {
  const settings = await readFresh('settings.json');
  res.render('pages/admin-theme', { settings });
});

// Admin Product Management
// FIX "ANTI-LAG": endpoint ini sekarang dukung ?search=, ?offset=, ?limit=
// supaya panel admin bisa infinite-scroll / cari produk tanpa perlu
// nge-render SEMUA produk sekaligus ke DOM (yang jadi penyebab utama lag
// begitu jumlah produk sudah ratusan+ — lihat juga GET /admin yang sekarang
// cuma kirim halaman pertama saat render awal, lihat catatan di sana).
// Tanpa query param sama sekali, tetap balikin semua produk (backward
// compat untuk kode lama yang masih panggil endpoint ini apa adanya).
app.get('/admin/products', requireAdmin, async (req, res) => {
  let products = await readFresh('products.json');
  if (!Array.isArray(products)) products = [];

  const catFilter = String(req.query.category || '').trim();
  if (catFilter) products = products.filter(p => (p.category || '') === catFilter);
  const search = (req.query.search || '').trim().toLowerCase();
  if (search) {
    products = products.filter(p =>
      (p.name || '').toLowerCase().includes(search) ||
      (p.category || '').toLowerCase().includes(search)
    );
  }

  const total = products.length;
  const hasPaging = req.query.offset !== undefined || req.query.limit !== undefined;
  if (hasPaging) {
    const offset = Math.max(0, parseInt(req.query.offset) || 0);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 30));
    const page = products.slice(offset, offset + limit);
    return res.json({ success: true, data: page, total, hasMore: offset + limit < total });
  }
  res.json({ success: true, data: products, total, hasMore: false });
});

// Admin Get Single Product
app.get('/admin/product/:id', requireAdmin, async (req, res) => {
  const products = await readFresh('products.json');
  const product = products.find(p => p.id === req.params.id);
  if (!product) return res.json({ success: false, message: 'Produk tidak ditemukan' });
  res.json({ success: true, data: product });
});

// Admin Update Product (image, status, keys)
app.post('/admin/product/:id', requireAdmin, async (req, res) => {
  try {
    const { items, bannerUrl, status, keys, keysMode, platforms, operationalStatus, stockMode, resellerItemId, name, flash } = req.body;
    const products = await readFresh('products.json');
    const productIndex = products.findIndex(p => p.id === req.params.id);

    if (productIndex === -1) return res.json({ success: false, message: 'Produk tidak ditemukan' });
    const p = products[productIndex];

    // Flash sale: { enabled, percent 1-90, endsAt ISO }. Dikirim null/enabled=false -> dimatikan.
    if (flash !== undefined) {
      const pct = parseInt(flash && flash.percent, 10);
      const end = Date.parse(flash && flash.endsAt);
      if (flash && flash.enabled && pct >= 1 && pct <= 90 && Number.isFinite(end)) {
        p.flash = { enabled: true, percent: pct, endsAt: new Date(end).toISOString() };
      } else if (flash && flash.enabled) {
        return res.json({ success: false, message: 'Flash sale: isi diskon 1-90% dan waktu berakhir yang valid.' });
      } else {
        delete p.flash;
      }
    }

    // Rename produk (tanpa hapus + tambah ulang). Label paket (p.items[].l)
    // dibangun dari nama, jadi ikut dibangun ulang dari pricingOptions.
    if (typeof name === 'string' && name.trim() && name.trim() !== p.name) {
      p.name = name.trim().slice(0, 120);
      if (Array.isArray(p.pricingOptions) && p.pricingOptions.length) {
        p.items = p.pricingOptions.map(o => ({ l: buildItemLabel(p.name, o.days, unitOf(o)), p: o.price, reseller_price: o.reseller_price }));
      }
    }

    // Simpan ke image (yang dibaca frontend) DAN bannerUrl
    if (bannerUrl && bannerUrl.trim()) {
      p.image    = bannerUrl.trim();
      p.bannerUrl = bannerUrl.trim();
    }

    if (status) p.status = status;
    if (operationalStatus && ['online','offline','unknown'].includes(operationalStatus)) p.operationalStatus = operationalStatus;
    if (Array.isArray(platforms)) p.platforms = platforms;

    // Mode stok: 'manual' (default, stok dari product.keys) atau
    // 'ghostseller' (key di-generate on-demand dari GhostSeller Partner
    // API -- lihat resolveProductKey & ghostseller-api.js). vipibmstore
    // ('auto') sudah dicabut total dari sistem ini (lihat CHANGELOG git),
    // jadi p.resellerItemId di bawah ini murni peninggalan data lama yang
    // tidak lagi dibaca oleh resolveProductKey -- disimpan apa adanya kalau
    // masih dikirim client, tapi tidak berpengaruh ke apapun.
    if (isAutoStockSource(stockMode) || stockMode === 'manual' || stockMode === 'mixed') p.stockMode = stockMode;
    if (resellerItemId !== undefined) {
      const rid = parseInt(resellerItemId);
      p.resellerItemId = (!isNaN(rid) && rid > 0) ? rid : null;
    }

    // Kelola harga / pricing options
    // BUG SEBELUMNYA: rebuild p.items/p.pricingOptions di sini tidak pernah
    // menyertakan field reseller_price sama sekali, jadi setiap kali produk
    // disimpan lewat halaman Edit Produk ini, harga reseller manual yang
    // sudah diset (misal saat create produk) hilang/ke-reset diam-diam —
    // reseller jadi lihat harga yang sama (hasil diskon global %) di semua
    // paket, bukan harga custom yang sudah ditentukan per paket.
    const { pricingOptions } = req.body;
    if (Array.isArray(pricingOptions) && pricingOptions.length > 0) {
      const validOpts = pricingOptions
        .map(o => {
          const days = parseInt(o.days);
          const price = parseInt(o.price);
          let resellerPrice = null;
          if (o.reseller_price !== undefined && o.reseller_price !== null && o.reseller_price !== '') {
            const rp = parseInt(o.reseller_price);
            if (!isNaN(rp) && rp >= 0) resellerPrice = rp;
          } else {
            // Field reseller_price tidak dikirim (mis. form lama belum di-refresh)
            // -> jangan hapus, coba pertahankan nilai lama berdasarkan hari yang sama.
            const rowUnit = ['hari','jam','menit'].includes(o.unit) ? o.unit : 'hari';
            const existing = (p.pricingOptions || []).find(e => e.days === days && unitOf(e) === rowUnit)
              || (p.items || []).find(it => { const pl = parseItemLabel(it.l); return pl.days === days && pl.unit === rowUnit; });
            if (existing && existing.reseller_price != null && existing.reseller_price >= 0) {
              resellerPrice = existing.reseller_price;
            }
          }
          // Mapping GhostSeller (auto restock) per-varian -- ID string,
          // lihat ghostseller-api.js dan resolveProductKey() untuk
          // pemakaiannya. vipibmstore ('auto', resellerItemId per-varian)
          // sudah dicabut total -- tidak ada lagi field itu di sini.
          const ghostSellerProductId = (typeof o.ghostSellerProductId === 'string' && o.ghostSellerProductId.trim())
            ? o.ghostSellerProductId.trim() : null;
          const ghostSellerDurationId = (typeof o.ghostSellerDurationId === 'string' && o.ghostSellerDurationId.trim())
            ? o.ghostSellerDurationId.trim() : null;
          // stockSource per baris: 'ghostseller' eksplisit, selain itu
          // SELALU 'manual' (termasuk data lama yang mungkin masih kirim
          // 'auto' dari cache browser lama -- jangan pernah diloloskan,
          // ini justru sumber insiden Sep 2026).
          const rowStockSource = isAutoStockSource(o.stockSource) ? o.stockSource : 'manual';
          // Mapping VIPBestMods: id item WAJIB angka (kalau bukan angka -> null).
          const vipIdNum = Number(o.vipItemId);
          const vipItemId = (o.vipItemId !== null && o.vipItemId !== undefined && o.vipItemId !== '' && Number.isFinite(vipIdNum) && vipIdNum > 0) ? vipIdNum : null;
          const vipStockMode = o.vipStockMode === 'manual' ? 'manual' : 'v2';
          // Mapping Thanhub: id varian WAJIB angka.
          const thNum = Number(o.thanhubVariantId);
          const thanhubVariantId = (o.thanhubVariantId !== null && o.thanhubVariantId !== undefined && o.thanhubVariantId !== '' && Number.isFinite(thNum) && thNum > 0) ? thNum : null;
          // Mapping Drip: SKU = string apiCode dari katalog.
          const dripSku = (typeof o.dripSku === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(o.dripSku.trim())) ? o.dripSku.trim() : null;
          const unit = ['hari','jam','menit'].includes(o.unit) ? o.unit : 'hari';
          return { days, price, reseller_price: resellerPrice, ghostSellerProductId, ghostSellerDurationId, vipItemId, vipStockMode, thanhubVariantId, dripSku, stockSource: rowStockSource, unit };
        })
        .filter(o => o.days > 0 && o.price >= 0);
      // FIX BUG "1 Jam ketuker/dobel jadi 1 DAYS": dedup per (days, unit) --
      // endpoint ini sebelumnya TIDAK dedup sama sekali, jadi kalau admin
      // sempat submit ganda atau baris ke-generate duplikat di frontend,
      // dua opsi "1 jam" bisa lolos jadi 2 entry beda di pricingOptions.
      const seenDedup = new Set();
      const dedupedOpts = validOpts.filter(o => {
        const key = `${o.days}:${o.unit}`;
        if (seenDedup.has(key)) return false;
        seenDedup.add(key); return true;
      });
      if (dedupedOpts.length > 0) {
        p.pricingOptions = dedupedOpts;
        p.items = dedupedOpts.map(o => ({ l: buildItemLabel(p.name, o.days, o.unit), p: o.price, reseller_price: o.reseller_price }));
      }
    }

    // Kelola keys
    // FIX BUG "key jadi double": dedup exact-match saat append, konsisten
    // dengan endpoint keys lainnya.
    if (keys !== undefined && keys !== null) {
      const newKeys = String(keys).split('\n').map(k => k.trim()).filter(k => k);
      if (newKeys.length > 0) {
        if (keysMode === 'replace') {
          p.keys = newKeys;
        } else {
          const existing = new Set(p.keys || []);
          const toAdd = newKeys.filter(k => !existing.has(k));
          p.keys = [...(p.keys || []), ...toAdd];
        }
      }
    }

    await writeDB('products.json', products);
    res.json({ success: true, message: 'Produk berhasil diupdate', data: p });
  } catch (error) {
    res.json({ success: false, message: 'Error: ' + error.message });
  }
});

// Admin Upload Banner — di Vercel upload ke Supabase Storage, lokal ke filesystem
app.post('/admin/upload-banner', requireAdmin, multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024 }, fileFilter }).single('banner'), async (req, res) => {
  try {
    if (!req.file) return res.json({ success: false, message: 'Tidak ada file diupload' });

    if (isVercel) {
      // Vercel: upload ke Supabase Storage
      try {
        const url = await db.uploadImage(req.file.buffer, req.file.originalname, req.file.mimetype);
        return res.json({ success: true, bannerUrl: url });
      } catch (e) {
        return res.json({ success: false, message: e.message });
      }
    }

    // Lokal: simpan di filesystem
    const bannersDir = path.join(__dirname, 'public', 'uploads', 'banners');
    if (!fs.existsSync(bannersDir)) fs.mkdirSync(bannersDir, { recursive: true });
    const filename = `${Date.now()}-${uuidv4()}${mimeToSafeExt(req.file.mimetype)}`;
    fs.writeFileSync(path.join(bannersDir, filename), req.file.buffer);
    res.json({ success: true, bannerUrl: `/uploads/banners/${filename}` });
  } catch (error) {
    res.json({ success: false, message: 'Error: ' + error.message });
  }
});

// Admin Get Theme Settings
app.get('/admin/theme', requireAdmin, async (req, res) => {
  const settings = await readFresh('settings.json');
  res.json({ success: true, data: settings.theme || {} });
});

// Admin Update Theme Settings
app.post('/admin/theme', requireAdmin, async (req, res) => {
  try {
    const { primaryColor, secondaryColor, accentColor, backgroundColor, cardBackground, borderColor, glowColor } = req.body;
    const settings = await readFresh('settings.json');

    const prevTheme = settings.theme || {};
    settings.theme = {
      primaryColor: primaryColor || prevTheme.primaryColor || '#7b2cbf',
      secondaryColor: secondaryColor || prevTheme.secondaryColor || '#9d4edd',
      accentColor: accentColor || prevTheme.accentColor || '#c77dff',
      backgroundColor: backgroundColor || prevTheme.backgroundColor || '#0a0a0a',
      cardBackground: cardBackground || prevTheme.cardBackground || '#151520',
      borderColor: borderColor || prevTheme.borderColor || 'rgba(157,78,221,.15)',
      glowColor: glowColor || prevTheme.glowColor || 'rgba(157, 78, 221, 0.1)'
    };

    await writeDB('settings.json', settings);
    res.json({ success: true, message: 'Tema berhasil diupdate', data: settings.theme });
  } catch (error) {
    res.json({ success: false, message: 'Error: ' + error.message });
  }
});

// ═══════════════════════════════════════════════════════════
// KEY POOL SYSTEM — Format: CODE - X Hari
// ═══════════════════════════════════════════════════════════

// User: halaman aktifkan key
app.get('/activate-key', requireAuth, (req, res) => {
  const user = getSessionUser(req);
  const settings = readDB('settings.json');
  res.render('pages/activate-key', { user, settings, result: null, error: null, code: '' });
});

app.post('/activate-key', requireAuth, async (req, res) => {
  const user = getSessionUser(req);
  const settings = readDB('settings.json');
  const code = (req.body.code || '').trim().toUpperCase();

  if (!code) return res.render('pages/activate-key', { user, settings, result: null, error: 'Masukkan kode key terlebih dahulu', code: '' });

  const keyspool = readDB('keyspool.json');
  const key = keyspool.find(k => k.code.toUpperCase() === code);

  if (!key) return res.render('pages/activate-key', { user, settings, result: null, error: 'Key tidak ditemukan atau tidak valid', code });
  if (key.used) return res.render('pages/activate-key', { user, settings, result: null, error: 'Key sudah pernah digunakan', code });

  key.used = true;
  key.usedBy = user.id;
  key.usedByUsername = user.username;
  key.usedAt = new Date().toISOString();
  await writeDB('keyspool.json', keyspool);

  res.render('pages/activate-key', {
    user, settings, code,
    result: { code: key.code, duration: key.duration, label: key.label || `${key.duration} Hari`, note: key.note || '' },
    error: null
  });
});

// Admin: lihat semua key pool
app.get('/admin/keyspool', requireAdmin, async (req, res) => {
  res.json({ success: true, data: await readFresh('keyspool.json') });
});

// Admin: tambah key baru
app.post('/admin/keyspool/add', requireAdmin, async (req, res) => {
  try {
    const { code, duration, label, note } = req.body;
    if (!code || !duration) return res.json({ success: false, message: 'Kode dan durasi wajib diisi' });
    const d = parseInt(duration);
    if (isNaN(d) || d <= 0) return res.json({ success: false, message: 'Durasi tidak valid (harus > 0 hari)' });
    const keyspool = await readFresh('keyspool.json');
    if (keyspool.find(k => k.code.toUpperCase() === code.trim().toUpperCase())) {
      return res.json({ success: false, message: 'Kode key sudah ada' });
    }
    keyspool.push({
      id: uuidv4(),
      code: code.trim().toUpperCase(),
      duration: d,
      label: label?.trim() || `${d} Hari`,
      used: false, usedBy: null, usedByUsername: null, usedAt: null,
      note: note?.trim() || '',
      createdAt: new Date().toISOString()
    });
    await writeDB('keyspool.json', keyspool);
    res.json({ success: true, data: keyspool });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// Admin: generate key otomatis (bulk)
app.post('/admin/keyspool/generate', requireAdmin, async (req, res) => {
  try {
    const { count, duration, prefix, label } = req.body;
    const n = Math.min(parseInt(count) || 1, 100);
    const d = parseInt(duration);
    if (isNaN(d) || d <= 0) return res.json({ success: false, message: 'Durasi tidak valid' });
    const keyspool = await readFresh('keyspool.json');
    const pref = (prefix || 'KEY').toUpperCase();
    const added = [];
    for (let i = 0; i < n; i++) {
      const code = `${pref}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      keyspool.push({
        id: uuidv4(), code, duration: d,
        label: label?.trim() || `${d} Hari`,
        used: false, usedBy: null, usedByUsername: null, usedAt: null,
        note: '', createdAt: new Date().toISOString()
      });
      added.push(code);
    }
    await writeDB('keyspool.json', keyspool);
    res.json({ success: true, generated: added.length, codes: added, data: keyspool });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// Admin: hapus key
app.post('/admin/keyspool/delete/:id', requireAdmin, async (req, res) => {
  try {
    let keyspool = await readFresh('keyspool.json');
    keyspool = keyspool.filter(k => k.id !== req.params.id);
    await writeDB('keyspool.json', keyspool);
    res.json({ success: true });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

// ═══════════════════════════════════════════════════════════
// VOUCHER SYSTEM
// ═══════════════════════════════════════════════════════════

app.get('/admin/vouchers', requireAdmin, async (req, res) => {
  res.json({ success: true, data: await readFresh('vouchers.json') });
});

app.post('/admin/vouchers/add', requireAdmin, async (req, res) => {
  try {
    const { code, type, value, minPurchase, maxUses, perUserLimit, expiresAt, description, excludeReseller } = req.body;
    if (!code || !type || value === undefined) return res.json({ success: false, message: 'Kode, tipe, dan nilai wajib diisi' });
    const val = parseFloat(value);
    if (isNaN(val) || val <= 0) return res.json({ success: false, message: 'Nilai voucher tidak valid' });
    if (type === 'percent' && val > 100) return res.json({ success: false, message: 'Persentase diskon maksimal 100%' });
    const vouchers = await readFresh('vouchers.json');
    if (vouchers.find(v => v.code.toUpperCase() === code.trim().toUpperCase())) {
      return res.json({ success: false, message: 'Kode voucher sudah ada' });
    }
    const newV = {
      id: uuidv4(),
      code: code.trim().toUpperCase(),
      type,
      value: val,
      minPurchase: parseInt(minPurchase) || 0,
      maxUses: parseInt(maxUses) || 0,
      perUserLimit: parseInt(perUserLimit) || 1,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      description: description?.trim() || '',
      excludeReseller: excludeReseller === true || excludeReseller === 'true',
      active: true,
      usedCount: 0,
      usages: [],
      createdAt: new Date().toISOString()
    };
    vouchers.push(newV);
    await writeDB('vouchers.json', vouchers);
    res.json({ success: true, data: vouchers });
  } catch (e) { res.json({ success: false, message: e.message }); }
});

app.post('/admin/vouchers/toggle/:id', requireAdmin, async (req, res) => {
  try {
    const vouchers = await readFresh('vouchers.json');
    const v = vouchers.find(v => v.id === req.params.id);
    if (!v) return res.json({ success: false, message: 'Voucher tidak ditemukan' });
    v.active = !v.active;
    await writeDB('vouchers.json', vouchers);
    res.json({ success: true, active: v.active });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

app.post('/admin/vouchers/delete/:id', requireAdmin, async (req, res) => {
  try {
    let vouchers = await readFresh('vouchers.json');
    vouchers = vouchers.filter(v => v.id !== req.params.id);
    await writeDB('vouchers.json', vouchers);
    res.json({ success: true });
  } catch (e) {
    res.json({ success: false, message: e.message });
  }
});

// ── Global error handler (safety net) ──
// Sebelumnya tidak ada sama sekali, jadi kalau ada route yang throw
// (misal readFresh/render gagal di tengah jalan), request-nya cuma
// nge-hang atau balikin "Internal Server Error" polos tanpa info apapun.
// Sekarang error-nya ke-log jelas di server + user dapat pesan yang masuk akal.
app.use((err, req, res, next) => {
  console.error('[UNCAUGHT ROUTE ERROR]', req.method, req.originalUrl, '\n', err.stack || err);
  if (res.headersSent) return next(err);
  if (req.xhr || req.headers['content-type']?.includes('application/json') || req.originalUrl.startsWith('/admin/')) {
    return res.status(500).json({ success: false, message: 'Terjadi kesalahan di server: ' + (err.message || 'unknown error') });
  }
  res.status(500).send('Internal Server Error: ' + (err.message || 'unknown error'));
});

// Tangkap juga promise yang reject tanpa .catch (async route tanpa try/catch)
// supaya server tidak diam-diam gantung / crash tanpa jejak di log.
process.on('unhandledRejection', (reason) => {
  console.error('[UNHANDLED REJECTION]', reason);
});
