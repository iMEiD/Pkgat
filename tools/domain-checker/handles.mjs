#!/usr/bin/env node
/**
 * يفتح صفحة كل اسم على انستقرام وX وتيك توك في المتصفح، لتعرف هل اليوزر محجوز.
 * لا يفحص آلياً: هذه المواقع تمنع الفحص الآلي وتعرض صفحة تسجيل الدخول لأي طلب،
 * فالنتيجة الآلية غير موثوقة. افتح الصفحة وانظر بنفسك.
 *
 *   node handles.mjs pkgat prmptlab lootedbox
 *   node handles.mjs --file my-domains.txt
 *   node handles.mjs pkgat --no-open      (يطبع الروابط فقط)
 */
import { readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const SITES = [
  ['Instagram', (n) => `https://www.instagram.com/${n}/`],
  ['X', (n) => `https://x.com/${n}`],
  ['TikTok', (n) => `https://www.tiktok.com/@${n}`],
];
const MAX_NAMES = 10; // كل اسم يفتح 3 تبويبات

const args = process.argv.slice(2);
let open = true;
const names = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--no-open') open = false;
  else if (a === '--file' || a === '-f') {
    names.push(...readFileSync(args[++i], 'utf8').split(/\r?\n/).filter((l) => l.trim() && !l.startsWith('#')));
  } else if (a === '--help' || a === '-h') {
    console.log('Usage: node handles.mjs <name|domain> [...] [--file list.txt] [--no-open]');
    process.exit(0);
  } else names.push(a);
}

// pkgat.com → pkgat
const clean = [...new Set(names.map((n) => n.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('.')[0]).filter(Boolean))];
if (!clean.length) {
  console.error('Give at least one name, e.g.: node handles.mjs pkgat prmptlab');
  process.exit(1);
}
if (clean.length > MAX_NAMES) {
  console.error(`Too many names (${clean.length}). Max ${MAX_NAMES} at a time, each opens 3 tabs.`);
  process.exit(1);
}

function openUrl(url) {
  const [cmd, cmdArgs] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true }).unref();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const name of clean) {
  console.log(`\n${name}`);
  const notes = [];
  if (name.length > 15) notes.push('X allows max 15 chars');
  if (name.length > 30) notes.push('Instagram allows max 30 chars');
  if (name.length > 24) notes.push('TikTok allows max 24 chars');
  if (name.includes('-')) notes.push('hyphen not allowed on any of the three; try _ or remove it');
  for (const [site, url] of SITES) {
    console.log(`  ${site.padEnd(10)} ${url(name)}`);
    if (open) { openUrl(url(name)); await sleep(400); }
  }
  for (const n of notes) console.log(`  ! ${n}`);
}

console.log(`
How to read the page:
  Instagram: "Sorry, this page isn't available"  -> likely free
  X:         "This account doesn't exist"        -> likely free
  TikTok:    "Couldn't find this account"        -> likely free
  A profile shows                                -> taken
Free-looking pages can still be blocked (banned or reserved names). The only
sure test: try to set the username in the app's Edit profile screen.`);
