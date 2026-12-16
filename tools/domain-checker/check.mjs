#!/usr/bin/env node
/**
 * فاحص توفّر دومينات .com القصيرة (ثلاثية ورباعية) — بدون أي مكتبة خارجية.
 *
 * الفحص على مرحلتين:
 *   ١) DNS: نسأل عن سجلات NS. وجودها يعني أن الدومين محجوز قطعاً، وهذا
 *      سريع ورخيص فيُصفّي الأغلبية الساحقة من القائمة.
 *   ٢) RDAP (سجلّ Verisign الرسمي لـ .com): لما تبقّى فقط. غياب NS لا يكفي
 *      للحكم بالتوفّر — دومينات محجوزة كثيرة موقوفة (clientHold) أو بلا
 *      خوادم أسماء — فالحكم النهائي من السجلّ: 404 = متاح، 200 = محجوز.
 *
 * التشغيل:
 *   node tools/domain-checker/check.mjs --length 3
 *   node tools/domain-checker/check.mjs --pattern CVCV
 *   node tools/domain-checker/check.mjs --length 4 --charset alnum --limit 5000 --shuffle
 *   node tools/domain-checker/check.mjs --file names.txt
 *
 * انظر README.md بجانب هذا الملف لكل الخيارات.
 */

import { promises as dnsPromises } from 'node:dns';
import { createSocket } from 'node:dgram';
import { readFileSync, existsSync, appendFileSync, writeFileSync } from 'node:fs';

/** عنوان RDAP لكل امتداد: com/net من Verisign مباشرة، والباقي من قائمة IANA الرسمية */
const IANA_RDAP = 'https://data.iana.org/rdap/dns.json';

async function rdapBase(tld) {
  if (tld === 'com' || tld === 'net') return `https://rdap.verisign.com/${tld}/v1/domain/`;
  const res = await fetch(IANA_RDAP, { signal: AbortSignal.timeout(20000) });
  const { services } = await res.json();
  const svc = services.find(([tlds]) => tlds.includes(tld));
  if (!svc) die(`No RDAP server is listed for .${tld}`);
  return svc[1][0].replace(/\/?$/, '/') + 'domain/';
}
const wordsFile = (n) => new URL(`./words${n}.txt`, import.meta.url);

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const VOWELS = 'aeiou';
const CONSONANTS = 'bcdfghjklmnpqrstvwxyz';
const DIGITS = '0123456789';

/** رموز النمط: حرف كبير = فئة، وأي حرف صغير أو رقم أو شرطة = نفسه حرفياً */
const CLASSES = {
  L: LETTERS,
  V: VOWELS,
  C: CONSONANTS,
  D: DIGITS,
  A: LETTERS + DIGITS,
  X: LETTERS + DIGITS + '-',
};

const CHARSETS = { letters: 'L', digits: 'D', alnum: 'A', all: 'X' };

/** الأشكال الرباعية المميزة: حروف مكررة، وحرف واحد مع رقم واحد مكررين */
const PREMIUM_SHAPES = [
  'aaaa', 'aaab', 'aaba', 'abaa', 'abbb', 'aabb', 'abab', 'abba',
  'aaa1', 'aa1a', 'a1aa', '1aaa', 'a111', '1a11', '11a1', '111a',
  'aa11', '11aa', 'a1a1', '1a1a', 'a11a', '1aa1',
];

// ───────────────────────── الخيارات ─────────────────────────

function parseArgs(argv) {
  const opts = {
    length: null,
    charset: 'letters',
    pattern: null,
    file: null,
    out: 'domains-results.csv',
    txt: 'available.txt',
    words: false,
    wordLens: [],
    all: false,
    limit: Infinity,
    shuffle: false,
    dnsConcurrency: 40,
    rdapConcurrency: 2,
    rdapDelay: 400,
    rdap: true,
    quiet: false,
    dnsMode: null,
    tld: 'com',
    watch: false,
    repeated: false,
    shape: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) die(`Option ${a} needs a value`);
      return v;
    };
    switch (a) {
      case '--length': case '-l': opts.length = Number(next()); break;
      case '--charset': case '-c': opts.charset = next(); break;
      case '--pattern': case '-p': opts.pattern = next(); break;
      case '--shape': case '-s': opts.shape = next(); break;
      case '--premium': opts.shape = PREMIUM_SHAPES.join(','); break;
      case '--repeated': case '-r': opts.repeated = true; break;
      case '--words': case '-w': opts.words = true; break;
      case '--words5': case '--words6': case '--words7': opts.wordLens.push(Number(a.slice(-1))); break;
      case '--all': case '-a': opts.all = true; break;
      case '--txt': case '-t': opts.txt = next(); break;
      case '--file': case '-f': opts.file = next(); break;
      case '--out': case '-o': opts.out = next(); break;
      case '--limit': opts.limit = Number(next()); break;
      case '--shuffle': opts.shuffle = true; break;
      case '--dns-concurrency': opts.dnsConcurrency = Number(next()); break;
      case '--rdap-concurrency': opts.rdapConcurrency = Number(next()); break;
      case '--rdap-delay': opts.rdapDelay = Number(next()); break;
      case '--tld': opts.tld = next().toLowerCase().replace(/^\./, ''); break;
      case '--watch': opts.watch = true; break;
      case '--system-dns': opts.dnsMode = 'system'; break;
      case '--no-rdap': opts.rdap = false; break;
      case '--quiet': case '-q': opts.quiet = true; break;
      case '--help': case '-h': usage(); process.exit(0);
      default: die(`Unknown option: ${a} (see --help)`);
    }
  }
  // بلا مصدر محدد = البحث الشامل
  if (!opts.pattern && !opts.file && !opts.shape && !opts.length && !opts.words && !opts.wordLens.length) opts.all = true;
  if (opts.length && ![3, 4].includes(opts.length)) {
    console.warn(`Warning: length ${opts.length} — this tool is meant for 3 and 4 characters; the list may be huge.`);
  }
  if (!CHARSETS[opts.charset]) die(`Unknown charset: ${opts.charset} (use: ${Object.keys(CHARSETS).join(', ')})`);
  return opts;
}

function usage() {
  console.log(`Short .com domain availability checker

  (no options)              same as --all
  --all, -a                 everything in one run: meaningful words (3-5 letters),
                            then all 4-letter names with a repeated letter,
                            then all 3-letter names (letters only)
  --words, -w               English words of 3-5 letters (words.txt + words5.txt)
  --words5 / --words6 / --words7
                            English words of exactly 5, 6 or 7 letters (combinable)
  --length, -l <3|4>        name length
  --charset, -c <name>      letters | digits | alnum | all  (all includes hyphen)
  --repeated, -r            only names where some character appears twice or more
                            (e.g. aabc, abca, aaaa)
  --shape, -s <shape>       repetition shape: same letter = same character,
                            different letters = different characters.
                            e.g. aabb (ccdd) | abab (titi) | abba (otto) | aaaa
                            digits in the shape mean a digit: a1a1 (x7x7),
                            aaa1 (zzz9), aa11 (kk55). Several: --shape a1a1,aaa1
  --premium                 all premium 4-character shapes at once: aaaa, aaab,
                            abab, aabb... plus letter/digit mixes like x7x7, zzz9
  --pattern, -p <pattern>   per-position pattern: L letter, V vowel, C consonant,
                            D digit, A letter/digit, X letter/digit/hyphen,
                            * = --charset, anything else is literal.
                            Several patterns: comma-separated (A-AA,AA-A).
                            e.g. CVCV | LLLD | ai**
  --tld <tld>               extension to check (default com), e.g. ai, io, app
  --watch                   watch-list mode for catching drops: re-checks every
                            name each run (no resume) straight from the registry,
                            then reports what is available, dropping (pending
                            delete), in redemption, or expiring within 45 days
  --file, -f <path>         check names from a file (one per line)
  --txt, -t <path>          available domains, one per line (default available.txt)
  --out, -o <path>          results CSV (default domains-results.csv).
                            Re-running resumes: checked names are skipped.
  --limit <n>               max names to check this run
  --shuffle                 random order (useful with --limit)
  --dns-concurrency <n>     parallel DNS lookups (40)
  --rdap-concurrency <n>    parallel RDAP requests (2)
  --rdap-delay <ms>         pause between RDAP requests per worker (400)
  --system-dns              use the computer's DNS instead of querying the
                            .com registry servers directly
  --no-rdap                 DNS only: results are "likely", not confirmed
  --quiet, -q               print available domains only`);
}

function die(msg) {
  console.error(msg);
  process.exit(1);
}

// ───────────────────────── توليد الأسماء ─────────────────────────

function patternToSlots(pattern, charset) {
  const any = CLASSES[CHARSETS[charset]];
  return [...pattern].map((ch) => {
    if (ch === '*') return any;
    if (CLASSES[ch]) return CLASSES[ch];
    if (/[a-z0-9-]/.test(ch)) return ch;
    die(`Invalid pattern character: "${ch}"`);
  });
}

function* product(slots, i = 0, prefix = '') {
  if (i === slots.length) { yield prefix; return; }
  for (const ch of slots[i]) yield* product(slots, i + 1, prefix + ch);
}

/**
 * الشكل: الرمز نفسه = الحرف نفسه، والمختلف = مختلف (aabb → ccdd).
 * رمز الحرف يأخذ من charset، ورمز الرقم يأخذ رقماً (a1a1 → x7x7، aaa1 → zzz9).
 */
function* fromShape(shape, chars, i = 0, map = new Map(), prefix = '') {
  if (i === shape.length) { yield prefix; return; }
  const sym = shape[i];
  if (map.has(sym)) { yield* fromShape(shape, chars, i + 1, map, prefix + map.get(sym)); return; }
  const used = new Set(map.values());
  for (const ch of /\d/.test(sym) ? DIGITS : chars) {
    if (used.has(ch)) continue;
    map.set(sym, ch);
    yield* fromShape(shape, chars, i + 1, map, prefix + ch);
    map.delete(sym);
  }
}

/** قواعد .com: حروف/أرقام/شرطة، لا شرطة في البداية أو النهاية، ولا "--" في الموضع 3-4 */
function isValidLabel(name) {
  return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(name) && name.slice(2, 4) !== '--';
}

/** أسماء من ملف: اسم في كل سطر، والأسطر التي تبدأ بـ # تعليقات */
function readList(path) {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((s) => s.trim().toLowerCase().replace(/\.com$/, ''))
    .filter((s) => s && !s.startsWith('#'));
}

const hasRepeat = (n) => new Set(n).size < n.length;

function buildCandidates(opts) {
  // المصادر تُجمع بالترتيب: الأثمن أولاً، والتكرار يُحذف
  const lists = [];
  if (opts.all || opts.words) lists.push(readList(wordsFile('')));
  if (opts.all || opts.words) lists.push(readList(wordsFile(5)));
  for (const n of opts.wordLens) lists.push(readList(wordsFile(n)));
  if (opts.file) lists.push(readList(opts.file));
  if (opts.all) {
    lists.push([...product(patternToSlots('LLLL', 'letters'))].filter(hasRepeat));
    lists.push([...product(patternToSlots('LLL', 'letters'))]);
  }
  if (opts.shape || opts.pattern || opts.length) {
    let gen = opts.shape
      ? opts.shape.toLowerCase().split(',').flatMap((sh) => [...fromShape(sh.trim(), CLASSES[CHARSETS[opts.charset]])])
      : (opts.pattern ?? '*'.repeat(opts.length)).split(',').flatMap((pt) => [...product(patternToSlots(pt.trim(), opts.charset))]);
    if (opts.repeated) gen = gen.filter(hasRepeat);
    lists.push(gen);
  }
  const names = [...new Set(lists.flat())].filter(isValidLabel);
  if (opts.shuffle) {
    for (let i = names.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [names[i], names[j]] = [names[j], names[i]];
    }
  }
  return names;
}

// ───────────────────────── الفحص ─────────────────────────

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * نسأل خوادم سجلّ .com نفسها (a-m.gtld-servers.net) مباشرة لا خادماً وسيطاً:
 * الخادم الوسيط يلاحق خوادم أسماء كل دومين فيتأخر ويفشل تحت الضغط — ثلث
 * الطلبات انتهت مهلتها في التجربة، وكل فاشل يُحال إلى RDAP البطيء.
 * خادم السجلّ يجيب فوراً من ملف المنطقة: NXDOMAIN = غير موجود فيها،
 * وإحالة إلى خوادم أسماء = محجوز. ويكفينا ترويسة الرد، فلا يهم إن جاء مقتطعاً.
 */
const GTLD_FALLBACK = [
  '192.5.6.30', '192.33.14.30', '192.26.92.30', '192.31.80.30', '192.12.94.30',
  '192.35.51.30', '192.42.93.30', '192.54.112.30', '192.43.172.30', '192.48.79.30',
  '192.52.178.30', '192.41.162.30', '192.55.83.30',
];

class ZoneClient {
  constructor(servers) {
    this.servers = servers;
    this.next = 0;
    this.pending = new Map();
    this.sock = createSocket('udp4');
    this.sock.on('message', (msg) => this.onMessage(msg));
    this.sock.on('error', () => {});
    this.sock.unref();
  }

  packet(id, name) {
    const qname = Buffer.concat([
      ...name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l, 'ascii')])),
      Buffer.from([0]),
    ]);
    const header = Buffer.alloc(12);
    header.writeUInt16BE(id, 0);
    header.writeUInt16BE(1, 4); // سؤال واحد
    header.writeUInt16BE(1, 10); // سجل EDNS
    const tail = Buffer.from([0, 2, 0, 1, 0, 0, 41, 0x10, 0, 0, 0, 0, 0, 0, 0]); // NS IN + OPT(4096)
    return Buffer.concat([header, qname, tail]);
  }

  onMessage(msg) {
    if (msg.length < 12) return;
    const p = this.pending.get(msg.readUInt16BE(0));
    if (!p) return;
    this.pending.delete(msg.readUInt16BE(0));
    clearTimeout(p.timer);
    const rcode = msg.readUInt16BE(2) & 0xf;
    const records = msg.readUInt16BE(6) + msg.readUInt16BE(8);
    p.resolve(rcode === 3 ? 'nxdomain' : rcode === 0 && records > 0 ? 'taken' : 'unknown');
  }

  once(domain, timeout) {
    return new Promise((resolve) => {
      let id;
      do id = (Math.random() * 65536) | 0; while (this.pending.has(id));
      const server = this.servers[this.next++ % this.servers.length];
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve('unknown');
      }, timeout);
      this.pending.set(id, { resolve, timer });
      this.sock.send(this.packet(id, domain), 53, server);
    });
  }

  async check(domain) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await this.once(domain, 2000 + attempt * 1500);
      if (r !== 'unknown') return r;
    }
    return 'unknown';
  }
}

/**
 * خادم وسيط — احتياط فقط إن حجبت الشبكة الوصول المباشر لخوادم السجلّ.
 * مهلة قصيرة: الافتراضية تصل لعشرين ثانية للطلب الواحد.
 * وSERVFAIL يعني أن الدومين مُحال لخوادم أسماء لا تجيب — أي محجوز.
 */
const sysResolver = new dnsPromises.Resolver({ timeout: 2500, tries: 2 });

async function resolverCheck(domain) {
  try {
    const ns = await sysResolver.resolveNs(domain);
    return ns.length ? 'taken' : 'unknown';
  } catch (e) {
    if (e.code === 'ENOTFOUND') return 'nxdomain';
    if (e.code === 'ESERVFAIL') return 'taken';
    return 'unknown';
  }
}

let dnsCheck = resolverCheck;

async function pickDns(opts) {
  if (opts.dnsMode === 'system') return 'system resolver';
  // خوادم gtld-servers.net تخدم com وnet فقط
  if (opts.tld !== 'com' && opts.tld !== 'net') return 'system resolver';
  let servers = (
    await Promise.all(
      'abcdefghijklm'.split('').map((c) => dnsPromises.resolve4(`${c}.gtld-servers.net`).then((a) => a[0], () => null)),
    )
  ).filter(Boolean);
  if (servers.length < 3) servers = GTLD_FALLBACK;
  const zone = new ZoneClient(servers);
  if ((await zone.check(`google.${opts.tld}`)) === 'taken' && (await zone.check(`zz-not-registered-x9q7.${opts.tld}`)) === 'nxdomain') {
    dnsCheck = (d) => zone.check(d);
    return `.${opts.tld} registry servers directly (${servers.length})`;
  }
  return 'system resolver (registry servers unreachable on this network)';
}

/** يعيد { status: 'available'|'taken'|'error', detail } */
async function rdapCheck(domain, base) {
  for (let attempt = 0; attempt < 6; attempt++) {
    let res;
    try {
      res = await fetch(base + domain, {
        headers: { accept: 'application/rdap+json' },
        signal: AbortSignal.timeout(15000),
      });
    } catch (e) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (res.status === 404) return { status: 'available', detail: '' };
    if (res.status === 200) {
      const body = await res.json().catch(() => ({}));
      const st = (body.status ?? []).join('|');
      const exp = (body.events ?? []).find((e) => e.eventAction === 'expiration')?.eventDate ?? '';
      return { status: 'taken', detail: [st, exp && `expires ${exp.slice(0, 10)}`].filter(Boolean).join(' ; ') };
    }
    if (res.status === 429 || res.status >= 500) {
      const retry = Number(res.headers.get('retry-after'));
      await sleep(retry > 0 ? retry * 1000 : 2000 * 2 ** attempt);
      continue;
    }
    return { status: 'error', detail: `HTTP ${res.status}` };
  }
  return { status: 'error', detail: 'RDAP unreachable after several retries' };
}

/** يشغّل fn على العناصر بعدد عمّال ثابت */
async function pool(items, concurrency, fn) {
  let i = 0;
  const worker = async () => {
    while (i < items.length) await fn(items[i++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
}

// ───────────────────────── التشغيل ─────────────────────────

function loadDone(out, fresh) {
  const done = new Set();
  if (fresh || !existsSync(out)) {
    writeFileSync(out, 'domain,status,detail,checked_at\n');
    return done;
  }
  for (const line of readFileSync(out, 'utf8').split('\n').slice(1)) {
    const [domain, status] = line.split(',');
    // الأخطاء تُعاد في الجولة التالية
    if (domain && status && status !== 'error') done.add(domain);
  }
  return done;
}

const csv = (s) => (/[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

async function main() {
  const opts = parseArgs(process.argv);
  // المراقبة تعيد فحص كل شيء كل مرة: الحالة هي المطلوبة لا التوفّر فقط
  const done = loadDone(opts.out, opts.watch);
  const all = buildCandidates(opts).map((n) => `${n}.${opts.tld}`);
  const base = opts.rdap || opts.watch ? await rdapBase(opts.tld) : null;
  const queue = all.filter((d) => !done.has(d)).slice(0, opts.limit);

  const skipped = all.filter((d) => done.has(d)).length;
  console.log(`Candidates: ${all.length} | already checked: ${skipped} | this run: ${queue.length}`);
  if (!queue.length) return;

  const stats = { taken: 0, available: 0, likely: 0, error: 0 };
  const results = [];
  const record = (domain, status, detail = '') => {
    stats[status === 'likely-available' ? 'likely' : status]++;
    results.push({ domain, status, detail });
    appendFileSync(opts.out, [domain, status, csv(detail), new Date().toISOString()].join(',') + '\n');
    if (status === 'available') {
      console.log(`AVAILABLE: ${domain}`);
      if (!opts.watch) appendFileSync(opts.txt, domain + '\n'); // المراقبة تكتب في watch-alerts.txt
    }
    else if (status === 'likely-available') console.log(`likely available (DNS only): ${domain}`);
    else if (!opts.quiet && status === 'error') console.log(`  error ${domain}: ${detail}`);
  };

  if (opts.watch) return watchRun(opts, queue, base, record, results);

  console.log(`DNS: ${await pickDns(opts)}`);

  // المرحلة ١: DNS — والفاشل يُعاد بتوازٍ أقل قبل إحالته لـ RDAP
  const toRdap = [];
  let unknown = [];
  let n = 0;
  const t0 = Date.now();
  await pool(queue, opts.dnsConcurrency, async (domain) => {
    const r = await dnsCheck(domain);
    if (r === 'taken') record(domain, 'taken', 'has NS');
    else if (r === 'nxdomain') toRdap.push(domain);
    else unknown.push(domain);
    if (!opts.quiet && ++n % 500 === 0) {
      process.stdout.write(`  DNS: ${n}/${queue.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);
    }
  });
  for (let round = 1; round <= 2 && unknown.length; round++) {
    const retry = unknown;
    unknown = [];
    console.log(`  DNS retry ${round}: ${retry.length} failed lookups...`);
    await pool(retry, Math.max(4, Math.floor(opts.dnsConcurrency / (3 * round))), async (domain) => {
      const r = await dnsCheck(domain);
      if (r === 'taken') record(domain, 'taken', 'has NS');
      else if (r === 'nxdomain') toRdap.push(domain);
      else unknown.push(domain);
    });
  }
  if (!opts.rdap) {
    for (const d of toRdap) record(d, 'likely-available', 'no NS');
    for (const d of unknown) record(d, 'error', 'dns failed');
    toRdap.length = 0;
  } else {
    toRdap.push(...unknown);
  }

  // المرحلة ٢: RDAP — بطيئة عمداً احتراماً لحدود Verisign
  if (opts.rdap && toRdap.length) {
    console.log(`No NS: ${toRdap.length} — confirming with the .${opts.tld} registry...`);
    let m = 0;
    const t1 = Date.now();
    await pool(toRdap, opts.rdapConcurrency, async (domain) => {
      const r = await rdapCheck(domain, base);
      record(domain, r.status, r.detail);
      if (!opts.quiet && ++m % 50 === 0) {
        const left = ((Date.now() - t1) / m) * (toRdap.length - m) / 60000;
        process.stdout.write(`  RDAP: ${m}/${toRdap.length} (~${Math.ceil(left)} min left)\n`);
      }
      await sleep(opts.rdapDelay);
    });
  }

  console.log(
    `\nDone: taken ${stats.taken} | available ${stats.available}` +
      (stats.likely ? ` | likely ${stats.likely}` : '') +
      (stats.error ? ` | errors ${stats.error} (retried on the next run)` : '') +
      `\nResults: ${opts.out}` +
      (stats.available ? `\nAvailable list: ${opts.txt}` : ''),
  );
}

/**
 * المراقبة: قائمة صغيرة من الأسماء المرغوبة تُسأل عن كل واحد منها السجلَّ مباشرة
 * (بلا تصفية DNS، لأن المطلوب تاريخ الانتهاء والحالة حتى للمحجوز)، ثم تقرير
 * بما يستحق التحرك: متاح الآن، قيد الحذف، في الاسترداد، أو ينتهي قريباً.
 */
async function watchRun(opts, queue, base, record, results) {
  console.log(`Watching ${queue.length} names on .${opts.tld} (registry lookup for each)...`);
  let m = 0;
  await pool(queue, opts.rdapConcurrency, async (domain) => {
    const r = await rdapCheck(domain, base);
    record(domain, r.status, r.detail);
    if (!opts.quiet && ++m % 50 === 0) process.stdout.write(`  ${m}/${queue.length}\n`);
    await sleep(opts.rdapDelay);
  });

  const soon = Date.now() + 45 * 864e5;
  const expiry = (d) => d.match(/expires (\d{4}-\d{2}-\d{2})/)?.[1] ?? '';
  const groups = { available: [], 'pending delete': [], redemption: [], 'expires soon': [] };
  for (const r of results) {
    if (r.status === 'available') groups.available.push(r);
    else if (/pending delete/.test(r.detail)) groups['pending delete'].push(r);
    else if (/redemption/.test(r.detail)) groups.redemption.push(r);
    else if (expiry(r.detail) && Date.parse(expiry(r.detail)) < soon) groups['expires soon'].push(r);
  }
  const notes = {
    available: 'register it now',
    'pending delete': 'drops within ~5 days — backorder it',
    redemption: 'may drop in ~1-5 weeks unless the owner restores it',
    'expires soon': 'expires within 45 days — watch it',
  };
  const lines = [];
  for (const [g, list] of Object.entries(groups)) {
    if (!list.length) continue;
    lines.push(`\n${g.toUpperCase()} (${list.length}) — ${notes[g]}`);
    for (const r of list.sort((a, b) => expiry(a.detail).localeCompare(expiry(b.detail)))) {
      lines.push(`  ${r.domain}${expiry(r.detail) ? `  (expires ${expiry(r.detail)})` : ''}`);
    }
  }
  if (!lines.length) lines.push('\nNothing to act on yet — run again tomorrow.');
  console.log(lines.join('\n'));
  if (lines.length > 1) {
    appendFileSync('watch-alerts.txt', `\n=== ${new Date().toISOString().slice(0, 10)} .${opts.tld}${lines.join('\n')}\n`);
    console.log('\nSaved to watch-alerts.txt');
  }
  console.log(`\nFull results: ${opts.out}` + (results.some((r) => r.status === 'error') ? ' (some lookups failed — run again)' : ''));
}

main().catch((e) => die(e.stack ?? String(e)));
