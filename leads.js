// Lead export. Run from the Railway console (already authenticated by your
// Railway login) — no shared secret, no public endpoint exposing PII.
//
//   npm run leads          → readable table
//   npm run leads -- --csv → CSV, paste straight into Sheets/Excel
//   npm run leads -- --json
//   npm run leads -- --role notary
//   npm run leads -- --since 2026-08-01
//
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DATA_DIR, 'signups.jsonl');

const argv = process.argv.slice(2);
const flag = n => argv.includes(`--${n}`);
const val = n => { const i = argv.indexOf(`--${n}`); return i > -1 ? argv[i + 1] : null; };

let rows = [];
try {
  rows = fs.readFileSync(FILE, 'utf8').split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch (_) { return null; } }).filter(Boolean);
} catch (e) {
  console.log(e.code === 'ENOENT' ? `No signups yet (${FILE} does not exist).` : `Could not read ${FILE}: ${e.message}`);
  process.exit(0);
}

const role = val('role');
const since = val('since');
if (role) rows = rows.filter(r => r.role === role);
if (since) rows = rows.filter(r => r.ts >= since);
rows.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));

const COLS = ['ts', 'role', 'name', 'email', 'phone', 'company', 'zip', 'commission', 'volume'];

if (flag('json')) {
  console.log(JSON.stringify(rows, null, 2));
} else if (flag('csv')) {
  // A cell starting with = + - @ tab or CR is executed as a formula by Excel and
  // Sheets. Someone can put =cmd|'/c calc'!A1 in the name field and it runs when
  // you open the export. Prefix with an apostrophe to neutralise it.
  const esc = v => {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  console.log(COLS.join(','));
  rows.forEach(r => console.log(COLS.map(c => esc(r[c])).join(',')));
} else {
  if (!rows.length) { console.log('No signups yet.'); process.exit(0); }
  const by = {};
  rows.forEach(r => (by[r.role] = (by[r.role] || 0) + 1));
  console.log(`\n${rows.length} signup${rows.length === 1 ? '' : 's'}  ·  ` +
    Object.entries(by).map(([k, v]) => `${k}: ${v}`).join('  ·  ') + '\n');
  rows.forEach(r => {
    console.log(`${r.ts.slice(0, 16).replace('T', ' ')}  [${r.role}]  ${r.name} <${r.email}>`);
    const extra = [r.phone && `phone ${r.phone}`, r.company && `company ${r.company}`,
      r.zip && `zip ${r.zip}`, r.commission && `commission ${r.commission}`,
      r.volume && `volume ${r.volume}`].filter(Boolean);
    if (extra.length) console.log(`                     ${extra.join('  ·  ')}`);
  });
  console.log('');
}
