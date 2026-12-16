#!/usr/bin/env node
/**
 * يتحقق من توفر يوزر أسماء دوميناتك في انستقرام وتيك توك.
 *
 *   node handles.mjs pkgat prmptlab lootedbox
 *   node handles.mjs --file my-domains.txt
 *   node handles.mjs pkgat --open        (يفتح الصفحات في المتصفح بعد الفحص)
 *
 * الفحص يسأل صفحات المنصتين العامة كما يسألها المتصفح، اسماً بعد اسم وبتمهّل.
 * المنصتان تحدّان الطلبات ولا تضمنان الرد: إذا لم يتضح الرد تظهر النتيجة UNKNOWN
 * ومعها الرابط لتتأكد بنفسك. والحد 20 اسماً في المرة لأن الأداة لأسمائك أنت.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const MAX_NAMES = 20;
const DELAY_MS = 2500;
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
let open = false;
const raw = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--open') open = true;
  else if (a === '--file' || a === '-f') raw.push(...readFileSync(args[++i], 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#')));
  else if (a === '--help' || a === '-h') {
    console.log('Usage: node handles.mjs <name|domain> [...] [--file list.txt] [--open]');
    process.exit(0);
  } else raw.push(a);
}

// pkgat.com → pkgat، والحروف غير المسموحة تُحذف
const names = [...new Set(raw.map((n) => n.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0].replace(/\.[a-z]{2,}$/, '').replace(/[^a-z0-9._]/g, '')).filter(Boolean))];
if (!names.length) {
  console.error('Give at least one name, e.g.: node handles.mjs pkgat prmptlab lootedbox');
  process.exit(1);
}
if (names.length > MAX_NAMES) {
  console.error(`Too many names (${names.length}). Max ${MAX_NAMES} at a time.`);
  process.exit(1);
}

function openUrl(url) {
  const [cmd, a] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd, a, { stdio: 'ignore', detached: true }).unref();
}

// ───── الفحص ─────
console.log(`Checking ${names.length} name(s) on Instagram and TikTok, slowly to avoid blocks...\n`);
const rows = [];
let first = true;
for (const name of names) {
  console.log(name);
  for (const site of SITES) {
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
    if (status === 'UNKNOWN') console.log(`  ${''.padEnd(10)} check: ${site.url(name)}`);
    rows.push({ name, site: site.name, status, note, url: site.url(name) });
    if (open && status !== 'INVALID') openUrl(site.url(name));
  }
}

const csv = ['name,site,status,note,url', ...rows.map((r) => [r.name, r.site, r.status, `"${r.note.replace(/"/g, '""')}"`, r.url].join(','))].join('\n');
writeFileSync('handles-results.csv', csv + '\n');

const both = names.filter((n) => rows.filter((r) => r.name === n && r.status === 'AVAILABLE').length === SITES.length);
console.log(`\nResults saved: handles-results.csv`);
if (both.length) console.log(`Available on both: ${both.join(', ')}`);
console.log(`
AVAILABLE means no account uses the name now. A name can still be reserved or
blocked by the platform, so confirm in the app before you rely on it:
  Profile > your name at the top > Add account > Create new account > type the username.`);
