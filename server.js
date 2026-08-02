// RONClosing — marketing site + signup capture. Zero dependencies.
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const SITE = process.env.SITE_URL || 'https://www.ronclosing.com';

// Once the RONClosing app is deployed, set APP_URL and the signup modal
// links straight into it instead of capturing a lead here. No code change.
const APP_URL = (process.env.APP_URL || '').replace(/\/+$/, '');

// Hero video. Set VIDEO_URL to an .mp4 (self-hosted or CDN) or a YouTube/Vimeo
// embed URL and the hero slot renders it instead of the placeholder.
// VIDEO_POSTER is an optional still frame for the mp4 case.
const VIDEO_URL = (process.env.VIDEO_URL || '/media/ronclosing-explainer.mp4').trim();
const VIDEO_POSTER = (process.env.VIDEO_POSTER || '/media/ronclosing-explainer-poster.jpg').trim();
const VIDEO_CAPTIONS = (process.env.VIDEO_CAPTIONS || '/media/ronclosing-explainer.vtt').trim();

// Sign-in destination. Clerk's account portal is already live on this domain,
// so that is the default. Override with SIGNIN_URL, or it follows APP_URL
// automatically once the app itself is deployed.
const SIGNIN_URL = (process.env.SIGNIN_URL || '').trim()
  || (APP_URL ? APP_URL + '/sign-in' : 'https://accounts.ronclosing.com/sign-in');

// Leads land here. Point DATA_DIR at a mounted Railway volume so they
// survive redeploys — otherwise the container filesystem is ephemeral.
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const LEADS = path.join(DATA_DIR, 'signups.jsonl');
try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch (e) { console.warn('DATA_DIR:', e.message); }

const ADMIN_KEY = process.env.ADMIN_KEY || '';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  // Media. Without an explicit type these go out as octet-stream, and with
  // X-Content-Type-Options: nosniff the browser refuses to play them.
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/x-m4v',
  '.vtt': 'text/vtt; charset=utf-8', '.srt': 'application/x-subrip; charset=utf-8',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav',
};
// Streamed with Range support rather than buffered whole into memory.
const STREAMABLE = new Set(['.mp4', '.webm', '.m4v', '.mp3', '.m4a', '.wav']);

// Applied to every response. CSP allows Google Fonts (the only external origin
// the page uses) and inline style/script, which this single-file page relies on.
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Permissions-Policy': 'geolocation=(), microphone=(), camera=(), payment=(), usb=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "media-src 'self' https:",
    "frame-src https://www.youtube.com https://player.vimeo.com",
    "connect-src 'self'",
    "form-action 'self'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
  ].join('; '),
};
const head = (extra) => Object.assign({}, SECURITY_HEADERS, extra);

const json = (res, obj, code = 200) => {
  if (res.headersSent || res.writableEnded) return;
  res.writeHead(code, head({ 'Content-Type': TYPES['.json'], 'Cache-Control': 'no-store' }))
     .end(JSON.stringify(obj));
};

const ROLES = new Set(['notary', 'title', 'lender']);
const isPlainObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
// Only accept primitives for form fields. An object or array here means either a
// malformed client or someone probing — never a real submission.
const isScalar = v => v == null || typeof v === 'string' || typeof v === 'number';
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const ZIP = /^\d{5}(-\d{4})?$/;
// Florida commission numbers are two letters + six digits (e.g. HH 407066).
// Verified against all 9,701 records in the DOS journal dataset.
const COMMISSION = /^[A-Za-z]{2} ?\d{6}$/;
const digits = v => String(v || '').replace(/\D/g, '');
// strip control characters only — never mangle real names, counties, or phone formats
const clean = (v, max) => String(v == null ? '' : v).replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, max || 200);

// Per-IP throttle. Two separate budgets: a loose one on total attempts so the
// endpoint can't be hammered, and a tight one on *accepted* submissions so a
// single IP can't flood the lead list. The previous single 10/hour budget
// counted validation failures, so a user who fumbled the form a few times was
// locked out for an hour.
const ATTEMPTS = new Map(), ACCEPTED = new Map();
const WINDOW = 60 * 60 * 1000;
const MAX_ATTEMPTS = 40;
const MAX_ACCEPTED = 5;
function bump(map, ip, cap) {
  const now = Date.now();
  const list = (map.get(ip) || []).filter(t => now - t < WINDOW);
  list.push(now);
  map.set(ip, list);
  if (map.size > 5000) map.clear();
  return list.length > cap;
}
function peek(map, ip, cap) {
  const now = Date.now();
  return (map.get(ip) || []).filter(t => now - t < WINDOW).length >= cap;
}

const server = http.createServer((req, res) => {
  try { handle(req, res); }
  catch (e) {
    console.error('unhandled request error:', e && e.stack || e);
    // never leak a stack trace to the client
    if (!res.headersSent) json(res, { error: 'Something went wrong. Please try again.' }, 500);
  }
});

function handle(req, res) {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch (_) { return res.writeHead(400, head()).end('Bad request'); }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

  // ---- health ----
  if (p === '/api/health') return json(res, { ok: true, app: APP_URL ? 'linked' : 'capture', time: new Date().toISOString() });

  // ---- signup capture ----
  if (p === '/api/signup') {
    if (req.method !== 'POST') return json(res, { error: 'Method not allowed' }, 405);
    if (bump(ATTEMPTS, ip, MAX_ATTEMPTS)) return json(res, { error: 'Too many attempts. Please try again later.' }, 429);
    if (peek(ACCEPTED, ip, MAX_ACCEPTED)) return json(res, { error: 'Too many submissions. Please try again later.' }, 429);

    let body = '', tooBig = false;
    req.on('error', () => {});           // a client abort must never reach the top level
    req.on('data', c => {
      if (tooBig) return;
      body += c;
      if (body.length > 8000) {
        tooBig = true;
        json(res, { error: 'That submission is too large.' }, 413);
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      let d;
      try { d = JSON.parse(body); } catch (_) { return json(res, { error: 'Invalid request.' }, 400); }
      // A null, array, string or number body used to throw here and take the
      // whole process down. Reject anything that is not a plain object.
      if (!isPlainObject(d)) return json(res, { error: 'Invalid request.' }, 400);

      const FIELDS = ['role', 'name', 'email', 'phone', 'company', 'zip', 'commission', 'volume'];
      for (const f of FIELDS) {
        if (!isScalar(d[f])) return json(res, { error: 'Invalid request.' }, 400);
      }

      // Unknown roles previously stored as 'unknown' AND skipped the notary
      // checks entirely — a validation bypass. Reject them outright.
      if (!ROLES.has(d.role)) return json(res, { error: 'Invalid account type.' }, 400);
      const role = d.role;

      const email = clean(d.email, 160).toLowerCase();
      const name = clean(d.name, 120);
      const phone = clean(d.phone, 40);
      const zip = clean(d.zip, 10);
      const commission = clean(d.commission, 12).toUpperCase().replace(/^([A-Z]{2}) ?(\d{6})$/, '$1 $2');

      if (!name) return json(res, { error: 'Please enter your name.' }, 400);
      if (!EMAIL.test(email)) return json(res, { error: 'Please enter a valid email address.' }, 400);

      const pd = digits(phone);
      if (!pd) return json(res, { error: 'Please enter a phone number.' }, 400);
      if (pd.length < 10 || pd.length > 11) return json(res, { error: 'Please enter a valid 10-digit phone number.' }, 400);

      if (role === 'notary') {
        if (!zip) return json(res, { error: 'Please enter your ZIP code.' }, 400);
        if (!ZIP.test(zip)) return json(res, { error: 'Please enter a valid 5-digit ZIP code.' }, 400);
        if (!commission) return json(res, { error: 'Please enter your Florida commission number.' }, 400);
        if (!COMMISSION.test(commission)) return json(res, { error: 'Commission number should be two letters and six digits, e.g. HH 407066.' }, 400);
      }

      const rec = {
        ts: new Date().toISOString(), role, name, email, phone,
        company: clean(d.company, 160),
        zip,
        commission,
        volume: clean(d.volume, 40),
        ua: clean(req.headers['user-agent'], 300),
        ref: clean(req.headers.referer, 300),
      };

      fs.appendFile(LEADS, JSON.stringify(rec) + '\n', err => {
        if (err) { console.error('lead write failed:', err.message); return json(res, { error: 'Could not save. Please email hello@ronclosing.com.' }, 500); }
        bump(ACCEPTED, ip, MAX_ACCEPTED);
        console.log(`signup: ${role} ${email}`);
        notify(rec);
        json(res, { ok: true });
      });
    });
    return;
  }

  // ---- protected lead export ----
  if (p === '/api/signups') {
    if (!ADMIN_KEY) return json(res, { error: 'Export is disabled. Set ADMIN_KEY.' }, 404);
    const key = new URL(req.url, 'http://x').searchParams.get('key') || '';
    if (key.length !== ADMIN_KEY.length || key !== ADMIN_KEY) return json(res, { error: 'Not found' }, 404);
    return fs.readFile(LEADS, 'utf8', (err, txt) => {
      const rows = (err ? '' : txt).split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
      json(res, { count: rows.length, signups: rows });
    });
  }

  if (p === '/robots.txt')
    return res.writeHead(200, head({ 'Content-Type': TYPES['.txt'] }))
      .end(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${SITE}/sitemap.xml\n`);

  if (p === '/sitemap.xml')
    return res.writeHead(200, head({ 'Content-Type': TYPES['.xml'] }))
      .end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>`);

  // ---- static ----
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p));
  if (!file.startsWith(ROOT)) return res.writeHead(403, head()).end('Forbidden');
  if (/^(server|leads|package(-lock)?)\.js(on)?$|^signups\.jsonl$|\.env/i.test(path.basename(file)))
    return res.writeHead(404, head()).end('Not found');

  const ext0 = path.extname(file).toLowerCase();
  if (STREAMABLE.has(ext0)) return streamMedia(req, res, file, ext0);

  fs.readFile(file, (err, data) => {
    if (err) {
      // unknown path -> serve the landing page, but as a hard 404
      return fs.readFile(path.join(ROOT, 'index.html'), (e2, home) =>
        e2 ? res.writeHead(404, head({ 'Content-Type': TYPES['.txt'] })).end('Not found')
           : res.writeHead(404, head({ 'Content-Type': TYPES['.html'] })).end(inject(home)));
    }
    const ext = path.extname(file).toLowerCase();
    const out = ext === '.html' ? inject(data) : data;
    res.writeHead(200, head({
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
    })).end(out);
  });
}

// Media is streamed, not buffered. Two reasons: a 4 MB file read into memory on
// every request is needless pressure, and video seeking needs HTTP Range —
// without a 206 Safari often refuses to play at all and scrubbing breaks
// everywhere else.
function streamMedia(req, res, file, ext) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile())
      return res.writeHead(404, head({ 'Content-Type': TYPES['.txt'] })).end('Not found');

    const type = TYPES[ext] || 'application/octet-stream';
    const base = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=2592000',
    };
    const range = req.headers.range;
    let start = 0, end = st.size - 1, code = 200;

    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m || (m[1] === '' && m[2] === ''))
        return res.writeHead(416, head({ 'Content-Range': `bytes */${st.size}` })).end();
      if (m[1] === '') {                       // suffix range: last N bytes
        const n = parseInt(m[2], 10);
        if (!Number.isFinite(n) || n <= 0)
          return res.writeHead(416, head({ 'Content-Range': `bytes */${st.size}` })).end();
        start = Math.max(0, st.size - n);
      } else {
        start = parseInt(m[1], 10);
        if (m[2] !== '') end = Math.min(parseInt(m[2], 10), st.size - 1);
      }
      if (!Number.isFinite(start) || start > end || start >= st.size)
        return res.writeHead(416, head({ 'Content-Range': `bytes */${st.size}` })).end();
      code = 206;
      base['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
    }

    base['Content-Length'] = end - start + 1;
    res.writeHead(code, head(base));
    if (req.method === 'HEAD') return res.end();

    const rs = fs.createReadStream(file, { start, end });
    rs.on('error', () => res.destroy());
    res.on('close', () => rs.destroy());
    rs.pipe(res);
  });
}

// A captured lead that nobody is told about is a lost lead. Set NOTIFY_WEBHOOK
// to a Slack / Teams / Zapier / Make incoming-webhook URL and every signup is
// posted there immediately. No-ops silently when unset, and a failure here can
// never affect the visitor's submission.
const NOTIFY_WEBHOOK = (process.env.NOTIFY_WEBHOOK || '').trim();
function notify(rec) {
  if (!NOTIFY_WEBHOOK) return;
  let u; try { u = new URL(NOTIFY_WEBHOOK); } catch (_) { return console.error('NOTIFY_WEBHOOK is not a valid URL'); }
  if (u.protocol !== 'https:') return console.error('NOTIFY_WEBHOOK must be https');
  const label = { title: 'Title & Escrow', lender: 'Lender', notary: 'Loan Signing Agent' }[rec.role] || rec.role;
  const lines = [`*New ${label} signup* — ronclosing.com`, `${rec.name} <${rec.email}> · ${rec.phone}`];
  if (rec.company) lines.push(`Company: ${rec.company}`);
  if (rec.volume) lines.push(`Closings/mo: ${rec.volume}`);
  if (rec.zip) lines.push(`ZIP: ${rec.zip}`);
  if (rec.commission) lines.push(`Commission: ${rec.commission}`);
  const payload = JSON.stringify({ text: lines.join('\n') });
  const req2 = require('https').request(u, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
    timeout: 8000,
  }, r => { r.resume(); if (r.statusCode >= 300) console.error('notify webhook returned', r.statusCode); });
  req2.on('timeout', () => req2.destroy());
  req2.on('error', e => console.error('notify webhook failed:', e.message));
  req2.end(payload);
}

// Hand APP_URL to the page so the modal can link into the app once it exists.
function inject(buf) {
  const html = buf.toString('utf8');
  return html.replace('<script>\nvar APP_URL',
    `<script>\nwindow.__APP_URL__ = ${JSON.stringify(APP_URL)};\n` +
    `window.__VIDEO_URL__ = ${JSON.stringify(VIDEO_URL)};\n` +
    `window.__VIDEO_POSTER__ = ${JSON.stringify(VIDEO_POSTER)};\n` +
    `window.__VIDEO_CAPTIONS__ = ${JSON.stringify(VIDEO_CAPTIONS)};\n` +
    `window.__SIGNIN_URL__ = ${JSON.stringify(SIGNIN_URL)};\nvar APP_URL`);
}

// A malformed HTTP request (bad headers, oversized request line) otherwise
// surfaces as an uncaught 'clientError' and can take the listener down.
server.on('clientError', (err, socket) => {
  if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  else socket.destroy();
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;

// Last line of defence. A single unhandled throw used to end the process and
// take the site offline until Railway restarted it.
process.on('uncaughtException', e => console.error('uncaughtException:', e && e.stack || e));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e && e.stack || e));
process.on('SIGTERM', () => server.close(() => process.exit(0)));

server.listen(PORT, '0.0.0.0', () =>
  console.log(`RONClosing site on :${PORT} — mode: ${APP_URL ? 'app-linked' : 'lead capture'}, data: ${DATA_DIR}`));
