#!/usr/bin/env node
/**
 * يتحقق من توفر يوزر أسماء دوميناتك في انستقرام وتيك توك.
 *
 *   node handles.mjs pkgat prmptlab lootedbox
 *   node handles.mjs --file my-domains.txt
 *   node handles.mjs pkgat --open        (يفتح الصفحات في المتصفح بعد الفحص)
 *
 * الملف: سطر لكل دومين، واسم المشروع بعد فاصلة إن أردت التصنيف:
 *   pkgat.com, Pkgat
 *   lootedbox.com, Games
 * الفحص يكمل من حيث توقف (--fresh يبدأ من جديد)، ويعيد فحص UNKNOWN فقط.
 *
 * الفحص يسأل صفحات المنصتين العامة كما يسألها المتصفح، اسماً بعد اسم وبتمهّل.
 * المنصتان تحدّان الطلبات ولا تضمنان الرد: إذا لم يتضح الرد تظهر النتيجة UNKNOWN
 * ومعها الرابط لتتأكد بنفسك. الحد 300 اسم، على دفعات من 20 بينها استراحة.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { spawn } from 'node:child_process';

const MAX_NAMES = 300;     // لدوميناتك أنت، لا لمسح المنصة
const BATCH = 20;          // بعد كل 20 اسماً استراحة
const BATCH_PAUSE_MS = 90_000;
const DELAY_MS = 3000;
const OUT = 'handles-results.csv';
const REPORT = 'handles-report.txt';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, headers = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...headers }, redirect: 'manual', signal: ctrl.signal });
    const body = res.status === 200 ? await res.text() : '';
    return { status: res.status, body, location: res.headers.get('location') || '' };
  } catch (e) {
    return { status: 0, body: '', error: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally {
    clearTimeout(t);
  }
}

// ───── انستقرام ─────
// واجهة الصفحة العامة: 404 = لا يوجد حساب، 200 مع بيانات = محجوز، غير ذلك = حدّ أو طلب دخول
async function instagram(name) {
  const r = await get(`https://www.instagram.com/api/v1/users/web_profile_info/?username=${name}`, {
    'X-IG-App-ID': '936619743392459',
    Accept: 'application/json',
    Referer: `https://www.instagram.com/${name}/`,
  });
  if (r.status === 404) return ['AVAILABLE', 'no account with this name'];
  if (r.status === 200) {
    try {
      const u = JSON.parse(r.body)?.data?.user;
      if (u) return ['TAKEN', `${u.edge_followed_by?.count ?? '?'} followers`];
      if (u === null) return ['AVAILABLE', 'no account with this name'];
    } catch {}
    return ['UNKNOWN', 'unexpected reply'];
  }
  if (r.status === 429) return ['UNKNOWN', 'rate limited, try again later'];
  if (r.status === 401 || r.status === 302 || r.status === 301) return ['UNKNOWN', 'Instagram asked for login'];
  return ['UNKNOWN', r.error || `HTTP ${r.status}`];
}

// ───── تيك توك ─────
// الصفحة تحمل بيانات JSON: statusCode 10202 = لا يوجد، 10221 = محظور، uniqueId = محجوز
async function tiktok(name) {
  const r = await get(`https://www.tiktok.com/@${name}`, { Accept: 'text/html' });
  if (r.status !== 200) {
    if (r.status === 404) return ['AVAILABLE', 'page not found'];
    return ['UNKNOWN', r.error || `HTTP ${r.status}`];
  }
  const b = r.body;
  if (new RegExp(`"uniqueId":"${name}"`, 'i').test(b)) {
    const f = b.match(/"followerCount":(\d+)/);
    return ['TAKEN', f ? `${f[1]} followers` : 'account exists'];
  }
  if (/"statusCode":10221/.test(b)) return ['TAKEN', 'banned account, name not free'];
  if (/"statusCode":10202/.test(b)) return ['AVAILABLE', 'no account with this name'];
  if (/captcha|verify/i.test(b) && b.length < 20000) return ['UNKNOWN', 'TikTok showed a captcha'];
  return ['UNKNOWN', 'could not read the page'];
}

const SITES = [
  { name: 'Instagram', max: 30, check: instagram, url: (n) => `https://www.instagram.com/${n}/` },
  { name: 'TikTok', max: 24, check: tiktok, url: (n) => `https://www.tiktok.com/@${n}` },
];

// ───── الأسماء ─────
const args = process.argv.slice(2);
let open = false, fresh = false;
const raw = []; // [name, project]
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--open') open = true;
  else if (a === '--fresh') fresh = true;
  else if (a === '--file' || a === '-f') {
    for (const l of readFileSync(args[++i], 'utf8').split(/\r?\n/)) {
      if (!l.trim() || l.trim().startsWith('#')) continue;
      const [n, ...p] = l.split(/[,\t;]/);
      raw.push([n, p.join(' ').trim()]);
    }
  } else if (a === '--help' || a === '-h') {
    console.log('Usage: node handles.mjs <name|domain> [...] [--file list.txt] [--open] [--fresh]\nFile lines: domain.com, Project name');
    process.exit(0);
  } else raw.push([a, '']);
}

// pkgat.com → pkgat، والحروف غير المسموحة تُحذف
const clean = (n) => n.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].replace(/\.[a-z]{2,}$/, '').replace(/[^a-z0-9._]/g, '');
const project = new Map();
for (const [n, p] of raw) { const c = clean(n); if (c && !project.has(c)) project.set(c, p || '-'); }
const names = [...project.keys()];
if (!names.length) {
  console.error('Give at least one name, e.g.: node handles.mjs pkgat prmptlab lootedbox');
  process.exit(1);
}
if (names.length > MAX_NAMES) {
  console.error(`Too many names (${names.length}). Max ${MAX_NAMES}; split the file.`);
  process.exit(1);
}

function openUrl(url) {
  const [cmd, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { stdio: 'ignore', detached: true }).unref();
}

// ───── النتائج السابقة ─────
const results = new Map(); // `${name}|${site}` → row
function parseCsvLine(l) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < l.length; i++) {
    const c = l[i];
    if (q) { if (c === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
    else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur); return out;
}
if (!fresh && existsSync(OUT)) {
  const lines = readFileSync(OUT, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines[0]?.startsWith('name,project,')) {
    for (const l of lines.slice(1)) {
      const [name, proj, site, status, note, url] = parseCsvLine(l);
      results.set(`${name}|${site}`, { name, project: proj, site, status, note, url });
    }
  }
}
const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
function saveCsv() {
  const rows = [...results.values()];
  writeFileSync(OUT, ['name,project,site,status,note,url', ...rows.map((r) => [r.name, q(r.project), r.site, r.status, q(r.note), r.url].join(','))].join('\n') + '\n');
}

// ───── الفحص ─────
const todo = names.filter((n) => SITES.some((s) => { const r = results.get(`${n}|${s.name}`); return !r || r.status === 'UNKNOWN'; }));
const skipped = names.length - todo.length;
const mins = Math.ceil((todo.length * SITES.length * DELAY_MS + Math.floor((todo.length - 1) / BATCH) * BATCH_PAUSE_MS) / 60000);
console.log(`Names: ${names.length} | already done: ${skipped} | to check: ${todo.length} (about ${mins} min)\n`);

let first = true;
for (let i = 0; i < todo.length; i++) {
  const name = todo[i];
  if (i > 0 && i % BATCH === 0) {
    console.log(`\n-- pause ${BATCH_PAUSE_MS / 1000}s after ${i} names to avoid blocks --\n`);
    await sleep(BATCH_PAUSE_MS);
  }
  console.log(`[${i + 1}/${todo.length}] ${name}  (${project.get(name)})`);
  for (const site of SITES) {
    const key = `${name}|${site.name}`;
    const old = results.get(key);
    if (old && old.status !== 'UNKNOWN') { console.log(`  ${site.name.padEnd(10)} ${old.status.padEnd(9)} (saved)`); continue; }
    let res;
    if (name.length > site.max) res = ['INVALID', `max ${site.max} characters`];
    else if (/^\.|\.$|\.\./.test(name)) res = ['INVALID', 'dot at start/end or two dots'];
    else {
      if (!first) await sleep(DELAY_MS);
      first = false;
      res = await site.check(name);
    }
    const [status, note] = res;
    console.log(`  ${site.name.padEnd(10)} ${status.padEnd(9)} ${note}`);
    results.set(key, { name, project: project.get(name), site: site.name, status, note, url: site.url(name) });
    saveCsv();
    if (open && status !== 'INVALID') openUrl(site.url(name));
  }
}
saveCsv();

// ───── التصنيف ─────
const st = (n, s) => results.get(`${n}|${s}`)?.status ?? 'UNKNOWN';
const groups = [
  ['AVAILABLE ON BOTH', (ig, tt) => ig === 'AVAILABLE' && tt === 'AVAILABLE'],
  ['INSTAGRAM ONLY', (ig, tt) => ig === 'AVAILABLE' && tt !== 'AVAILABLE' && tt !== 'UNKNOWN'],
  ['TIKTOK ONLY', (ig, tt) => tt === 'AVAILABLE' && ig !== 'AVAILABLE' && ig !== 'UNKNOWN'],
  ['NEED RECHECK (run the same command again later)', (ig, tt) => ig === 'UNKNOWN' || tt === 'UNKNOWN'],
  ['TAKEN ON BOTH', () => true],
];
const placed = new Set();
const lines = [`Handles report  ${new Date().toLocaleString()}`, ''];
for (const [title, test] of groups) {
  const list = names.filter((n) => !placed.has(n) && test(st(n, 'Instagram'), st(n, 'TikTok')));
  list.forEach((n) => placed.add(n));
  lines.push(`${title}: ${list.length}`);
  // داخل كل مجموعة: حسب المشروع
  const byProj = new Map();
  for (const n of list) { const p = project.get(n); byProj.set(p, [...(byProj.get(p) || []), n]); }
  for (const [p, ns] of [...byProj].sort()) lines.push(`  ${p === '-' ? '(no project)' : p}: ${ns.join(', ')}`);
  lines.push('');
}
lines.push('AVAILABLE means no account uses the name now. Confirm in the app before you rely on it:');
lines.push('  Profile > your name at the top > Add account > Create new account > type the username.');
writeFileSync(REPORT, lines.join('\n') + '\n');
console.log('\n' + lines.join('\n'));
console.log(`\nSaved: ${OUT} (all results)  |  ${REPORT} (this report)`);
