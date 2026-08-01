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
const VIDEO_URL = (process.env.VIDEO_URL || '').trim();
const VIDEO_POSTER = (process.env.VIDEO_POSTER || '').trim();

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
};

const json = (res, obj, code = 200) =>
  res.writeHead(code, { 'Content-Type': TYPES['.json'] }).end(JSON.stringify(obj));

const ROLES = new Set(['notary', 'title', 'lender']);
const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i;
const ZIP = /^\d{5}(-\d{4})?$/;
// Florida commission numbers are two letters + six digits (e.g. HH 407066).
// Verified against all 9,701 records in the DOS journal dataset.
const COMMISSION = /^[A-Za-z]{2} ?\d{6}$/;
const digits = v => String(v || '').replace(/\D/g, '');
// strip control characters only — never mangle real names, counties, or phone formats
const clean = (v, max) => String(v == null ? '' : v).replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, max || 200);

// crude per-IP throttle so the form can't be hammered
const hits = new Map();
function throttled(ip) {
  const now = Date.now(), win = 60 * 60 * 1000;
  const list = (hits.get(ip) || []).filter(t => now - t < win);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 10;
}

const server = http.createServer((req, res) => {
  let p;
  try { p = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch (_) { return res.writeHead(400).end('Bad request'); }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '';

  // ---- health ----
  if (p === '/api/health') return json(res, { ok: true, app: APP_URL ? 'linked' : 'capture', time: new Date().toISOString() });

  // ---- signup capture ----
  if (p === '/api/signup') {
    if (req.method !== 'POST') return json(res, { error: 'Method not allowed' }, 405);
    if (throttled(ip)) return json(res, { error: 'Too many submissions. Please try again later.' }, 429);

    let body = '';
    req.on('data', c => { body += c; if (body.length > 8000) req.destroy(); });
    req.on('end', () => {
      let d;
      try { d = JSON.parse(body); } catch (_) { return json(res, { error: 'Invalid request.' }, 400); }

      const email = clean(d.email, 160).toLowerCase();
      const name = clean(d.name, 120);
      const role = ROLES.has(d.role) ? d.role : 'unknown';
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
        console.log(`signup: ${role} ${email}`);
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
    return res.writeHead(200, { 'Content-Type': TYPES['.txt'] })
      .end(`User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${SITE}/sitemap.xml\n`);

  if (p === '/sitemap.xml')
    return res.writeHead(200, { 'Content-Type': TYPES['.xml'] })
      .end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${SITE}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n</urlset>`);

  // ---- static ----
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(ROOT, path.normalize(p));
  if (!file.startsWith(ROOT)) return res.writeHead(403).end('Forbidden');
  if (/^(server|leads|package(-lock)?)\.js(on)?$|^signups\.jsonl$|\.env/i.test(path.basename(file)))
    return res.writeHead(404).end('Not found');

  fs.readFile(file, (err, data) => {
    if (err) {
      // unknown path -> serve the landing page, but as a hard 404
      return fs.readFile(path.join(ROOT, 'index.html'), (e2, home) =>
        e2 ? res.writeHead(404, { 'Content-Type': TYPES['.txt'] }).end('Not found')
           : res.writeHead(404, { 'Content-Type': TYPES['.html'] }).end(inject(home)));
    }
    const ext = path.extname(file).toLowerCase();
    const out = ext === '.html' ? inject(data) : data;
    res.writeHead(200, {
      'Content-Type': TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    }).end(out);
  });
});

// Hand APP_URL to the page so the modal can link into the app once it exists.
function inject(buf) {
  const html = buf.toString('utf8');
  return html.replace('<script>\nvar APP_URL',
    `<script>\nwindow.__APP_URL__ = ${JSON.stringify(APP_URL)};\n` +
    `window.__VIDEO_URL__ = ${JSON.stringify(VIDEO_URL)};\n` +
    `window.__VIDEO_POSTER__ = ${JSON.stringify(VIDEO_POSTER)};\n` +
    `window.__SIGNIN_URL__ = ${JSON.stringify(SIGNIN_URL)};\nvar APP_URL`);
}

server.listen(PORT, '0.0.0.0', () =>
  console.log(`RONClosing site on :${PORT} — mode: ${APP_URL ? 'app-linked' : 'lead capture'}, data: ${DATA_DIR}`));
