// functions/api/_journey.js
// The shop's own visit stats: what frontend/journey.js sends, how it's stored, the daily
// summaries the dashboard reads, the "things to look at" list and the Monday email.
//
// Stored in D1 (EVENTS_DB, the database event tickets use), in three tables of its own:
//   mm_hits  one row per message from a page: a page view ('v'), or what happened on that
//            page ('e': time, scroll, load time and a short list of events). No IP address,
//            cookie, name, email or anything typed: just a random visit number per tab.
//            Kept RAW_DAYS days, then deleted.
//   mm_roll  daily summaries, one row per day per thing counted. These are what the dashboard
//            and the email read, and they're kept.
//   mm_meta  small notes: each day's first mm_hits id, which days are summed, emails sent.
//
// Cloudflare's free plan shares D1's daily limits with event tickets: 100,000 rows written and
// 5 million read a day, and when they run out the database stops answering (tickets too) until
// 1am Gibraltar time. So, on the busiest possible day, at most:
//   writes: DAY_CAP new rows + the same again deleted from 120 days before, plus each day's
//           summary (at most ~1,500 rows, deleted and written again) for yesterday once and
//           today at most MAX_TODAY_ROLLS times: about 12k + 12k + 2 × 1.5k × 11 = 57k
//   reads:  each summing reads the day's rows about 18 times: 18 × 12k × 11 = 2.4 million
// A normal day is a small fraction of that. mm_hits has no extra index (a day is found by its
// id range instead), and the summing happens inside the database because the free plan allows
// only 10 ms of CPU per request.

import { SITE_URL } from './_shared.js';

export const RAW_DAYS = 120;
export const DAY_CAP = 12000;
export const MAX_TODAY_ROLLS = 10;
export const TZ = 'Europe/Gibraltar';
const SITE = SITE_URL;

// Pages where something is sold (each product has its own page). Their visits make the
// "from visit to paid" funnel. Paths are as journey.js sends them: no ".html", lower case.
export const PRODUCT_PAGES = [
  '/magnets', '/large-magnets', '/frames', '/keyrings', '/bundle', '/christmas-ornaments',
  '/snap-in-magnets', '/bauble-cards', '/magnet-cards', '/colour-and-wipe', '/santa-letter',
  '/valentines', '/mothers-day', '/bingo', '/guest',
];
// Staff and admin pages never count, even if someone sends them
const STAFF_PAGES = /^\/(admin|dashboard|event)(\/|$)/;

// Events a page may send: [name, number, detail]
export const EVENT_NAMES = new Set([
  'pick', 'choose', 'tap', 'out', 'rage', 'dead', 'blocked', 'order', 'order_fail', 'upload', 'upload_fail',
  'checkout', 'checkout_fail', 'voucher', 'paid', 'pay_cancel', 'alert', 'js_error', 'basket_add',
]);

// ── Time ────────────────────────────────────────────────────────────────────
const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const partsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const gibDay = (ms = Date.now()) => dayFmt.format(new Date(ms));
const dayMs = (k) => Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10));
export const addDays = (k, n) => new Date(dayMs(k) + n * 86400000).toISOString().slice(0, 10);
export const isDay = (k) => typeof k === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(k) && !Number.isNaN(dayMs(k)) && addDays(k, 0) === k;
// Seconds Gibraltar is ahead of UTC at midday on that day (+3600 in winter, +7200 in summer)
export function gibOffset(day) {
  const at = dayMs(day) + 12 * 3600000;
  const p = Object.fromEntries(partsFmt.formatToParts(new Date(at)).map(x => [x.type, x.value]));
  const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((local - at) / 1000);
}
// Monday of the week a day is in
export function mondayOf(day) { const wd = (new Date(dayMs(day)).getUTCDay() + 6) % 7; return addDays(day, -wd); }

// ── Cleaning what a page sends ──────────────────────────────────────────────
const PATH_RE = /^\/[a-z0-9\-_/.]{0,59}$/;
export function cleanPath(p) {
  if (typeof p !== 'string') return null;
  let s = p.toLowerCase().replace(/\/index(\.html)?$/, '/').replace(/\.html$/, '');
  if (s.length > 1) s = s.replace(/\/+$/, '');
  if (!PATH_RE.test(s)) return '/(other)';
  return s;
}
// Short text: no control characters, email addresses or long numbers
export function cleanText(v, max = 60) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\S+@\S+/g, '…')
    // no web addresses (so nobody can put a link in the owner's email), order numbers or codes
    .replace(/\b(https?:\/\/|www\.)\S+|\b[\w-]+(\.[\w-]+)+\/\S*|\b[\w-]+\.(com|net|org|co|uk|io|info|biz|xyz|top|site|online|shop|app|me|ly|gi|ru|cn|link|click)\b\S*/gi, '…')
    .replace(/\b(?=[\w-]*\d)[\w-]{10,}/g, '…').replace(/\d{5,}/g, '…')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}
const cleanToken = (v) => cleanText(v, 40).toLowerCase().replace(/[^a-z0-9 ._\-]/g, '').trim();
const int = (v, lo, hi) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };

export function isBot(ua) {
  return !ua || /bot|crawl|spider|slurp|headless|lighthouse|preview|facebookexternalhit|python|curl|wget|httpclient|java\/|go-http|okhttp|node-fetch|axios/i.test(ua);
}

// Phone / tablet / computer, from the browser's own description (touch helps spot iPads)
export function deviceOf(ua, touch) {
  if (/iPhone|iPod|Windows Phone|Android.+Mobile|Mobile.+Firefox|\bMobi/i.test(ua)) return 'phone';
  if (/iPad|Tablet|Android|Silk|Kindle/i.test(ua) || (touch && /Macintosh/.test(ua))) return 'tablet';
  return 'computer';
}
export function browserOf(ua) {
  if (/Instagram/i.test(ua)) return 'Instagram app';
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(ua)) return 'Facebook app';
  if (/TikTok|musical_ly|BytedanceWebview/i.test(ua)) return 'TikTok app';
  if (/SamsungBrowser/i.test(ua)) return 'Samsung Internet';
  if (/Edg(A|iOS)?\//.test(ua)) return 'Edge';
  if (/OPR\/|Opera/.test(ua)) return 'Opera';
  if (/Firefox|FxiOS/.test(ua)) return 'Firefox';
  if (/CriOS|Chrome\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  return 'Other';
}
export function osOf(ua, touch) {
  if (/iPhone|iPad|iPod/.test(ua) || (touch && /Macintosh/.test(ua))) return 'iPhone/iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Windows/.test(ua)) return 'Windows';
  if (/Macintosh|Mac OS X/.test(ua)) return 'Mac';
  if (/CrOS/.test(ua)) return 'Chromebook';
  if (/Linux/.test(ua)) return 'Linux';
  return 'Other';
}

// Where a visit came from: the link's utm_source if it has one, the app it was opened in,
// or the site that linked here. No referrer at all (typed, bookmarks, WhatsApp, most apps) = Direct.
const SOURCES = [
  [/(^|\.)google\./, 'Google'], [/(^|\.)bing\.com$/, 'Bing'], [/(^|\.)duckduckgo\.com$/, 'DuckDuckGo'],
  [/(^|\.)yahoo\./, 'Yahoo'], [/(^|\.)ecosia\.org$/, 'Ecosia'], [/(^|\.)(facebook\.com|fb\.com|fb\.me)$/, 'Facebook'],
  [/(^|\.)instagram\.com$/, 'Instagram'], [/(^|\.)(whatsapp\.com|wa\.me)$/, 'WhatsApp'], [/(^|\.)tiktok\.com$/, 'TikTok'],
  [/(^|\.)pinterest\./, 'Pinterest'], [/(^|\.)(t\.co|twitter\.com|x\.com)$/, 'X (Twitter)'], [/(^|\.)youtube\.com$/, 'YouTube'],
  [/(^|\.)linkedin\.com$/, 'LinkedIn'], [/(^|\.)reddit\.com$/, 'Reddit'], [/(^|\.)linktr\.ee$/, 'Linktree'],
  [/(^|\.)(mail\.google\.com|outlook\.(live|office)\.com|mail\.yahoo\.com)$/, 'Email'], [/(^|\.)stripe\.com$/, 'Stripe (back from paying)'],
  [/(^|\.)chatgpt\.com$|(^|\.)openai\.com$|(^|\.)perplexity\.ai$|(^|\.)claude\.ai$/, 'AI assistant'],
];
const UTM_NAMES = { ig: 'Instagram', instagram: 'Instagram', fb: 'Facebook', facebook: 'Facebook', wa: 'WhatsApp', whatsapp: 'WhatsApp',
  tiktok: 'TikTok', tt: 'TikTok', google: 'Google', email: 'Email', newsletter: 'Email', qr: 'QR code', flyer: 'QR code' };
export function sourceOf(refHost, utmSource, ua) {
  const u = cleanToken(utmSource);
  if (u) return UTM_NAMES[u] || u.slice(0, 30);
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/FBAN|FBAV|FB_IAB|FBIOS/i.test(ua)) return 'Facebook';
  if (/TikTok|musical_ly/i.test(ua)) return 'TikTok';
  const h = typeof refHost === 'string' ? refHost.toLowerCase().replace(/^www\./, '') : '';
  if (!h || h === '(self)' || !/^[a-z0-9.\-]{1,100}$/.test(h)) return 'Direct';
  for (const [re, name] of SOURCES) if (re.test(h)) return name;
  if (/magnetic-memories|(^|\.)magneticmemories\.org$/.test(h)) return 'Direct'; // the shop's own addresses
  return h.slice(0, 40);
}

// One message from journey.js -> the row to store, or null to ignore it
export function cleanHit(body, { ua = '', country = '', now = Date.now() } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const kind = body.k === 'v' || body.k === 'e' ? body.k : null;
  const vid = typeof body.v === 'string' && /^[a-z0-9]{8,16}$/.test(body.v) ? body.v : null;
  const n = int(body.n, 1, 500);
  const path = cleanPath(body.p);
  if (!kind || !vid || !n || !path || STAFF_PAGES.test(path)) return null;
  const row = {
    day: gibDay(now), ts: Math.floor(now / 3600000) * 3600, vid, n, kind, path, // the hour only
    prev: null, src: null, camp: null, dev: null, br: null, os: null, cc: null, ms: null, sc: null, ld: null, ev: null,
  };
  if (kind === 'v') {
    const touch = body.h === 1;
    row.prev = n > 1 ? cleanPath(body.f) : null;
    if (row.prev && STAFF_PAGES.test(row.prev)) row.prev = null;
    row.dev = deviceOf(ua, touch); row.br = browserOf(ua); row.os = osOf(ua, touch);
    row.cc = /^[A-Z]{2}$/.test(country) && country !== 'XX' && country !== 'T1' ? country : '??';
    if (n === 1) {
      row.src = sourceOf(body.r, body.us, ua);
      const camp = cleanToken(body.uc) || cleanToken(body.um);
      row.camp = camp || '';
    }
    return row;
  }
  row.ms = int(body.t, 0, 3600000) || null;
  row.sc = int(body.s, 0, 100);
  row.ld = int(body.l, 1, 120000);
  if (Array.isArray(body.e) && body.e.length) {
    const evs = [];
    for (const e of body.e.slice(0, 45)) {
      if (!Array.isArray(e) || !EVENT_NAMES.has(e[0])) continue;
      const out = [e[0]];
      const val = int(e[1], 0, 10000000) || 0;
      const detail = cleanText(e[2], 60);
      if (val || detail) out.push(val);
      if (detail) out.push(detail);
      evs.push(out);
    }
    if (evs.length) row.ev = JSON.stringify(evs);
  }
  if (!row.ms && row.sc === null && !row.ld && !row.ev) return null;
  return row;
}

// ── Storage ─────────────────────────────────────────────────────────────────
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS mm_hits (id INTEGER PRIMARY KEY, day TEXT NOT NULL, ts INTEGER NOT NULL, vid TEXT NOT NULL,
     n INTEGER NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL, prev TEXT, src TEXT, camp TEXT, dev TEXT, br TEXT, os TEXT,
     cc TEXT, ms INTEGER, sc INTEGER, ld INTEGER, ev TEXT)`,
  `CREATE TABLE IF NOT EXISTS mm_roll (kind TEXT NOT NULL, day TEXT NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL,
     n1 INTEGER, n2 INTEGER, n3 INTEGER, n4 INTEGER, n5 INTEGER, n6 INTEGER, n7 INTEGER, n8 INTEGER, n9 INTEGER, n10 INTEGER,
     PRIMARY KEY (kind, day, a, b)) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS mm_meta (k TEXT PRIMARY KEY, v) WITHOUT ROWID`,
];
let schemaPromise = null; // once per isolate
export function ensureSchema(db) {
  if (!schemaPromise) {
    const p = db.batch(SCHEMA.map(sql => db.prepare(sql))).then(() => true);
    schemaPromise = p;
    p.catch(() => { if (schemaPromise === p) schemaPromise = null; });
  }
  return schemaPromise;
}

// Binds as many of the values as the statement has ?N slots for
function stmt(db, sql, args) {
  let max = 0;
  for (const m of sql.matchAll(/\?(\d+)/g)) max = Math.max(max, +m[1]);
  return db.prepare(sql).bind(...args.slice(0, max));
}

const HIT_COLS = ['day', 'ts', 'vid', 'n', 'kind', 'path', 'prev', 'src', 'camp', 'dev', 'br', 'os', 'cc', 'ms', 'sc', 'ld', 'ev'];
const START_SQL = `INSERT OR IGNORE INTO mm_meta (k, v) SELECT 'start:' || ?1, IFNULL(MAX(id), 0) + 1 FROM mm_hits`;
const INSERT_SQL = `INSERT INTO mm_hits (${HIT_COLS.join(', ')}) SELECT ${HIT_COLS.map((_, i) => '?' + (i + 1)).join(', ')}
  WHERE IFNULL((SELECT MAX(id) FROM mm_hits), 0) - IFNULL((SELECT v FROM mm_meta WHERE k = 'start:' || ?1), 0) < ?${HIT_COLS.length + 1}`;

// Saves one row. -> { saved, newDay } (newDay: the first message of a Gibraltar day, which
// is when yesterday gets summed and old rows are cleared)
export async function recordHit(db, row, cap = DAY_CAP) {
  await ensureSchema(db);
  const [start, ins] = await db.batch([
    db.prepare(START_SQL).bind(row.day),
    db.prepare(INSERT_SQL).bind(...HIT_COLS.map(c => row[c] ?? null), cap),
  ]);
  return { saved: (ins.meta?.changes || 0) > 0, newDay: (start.meta?.changes || 0) > 0 };
}

// ── Daily summaries ─────────────────────────────────────────────────────────
// ?1 lowest id, ?2 highest id, ?3 day, ?4 product pages (JSON), ?5 Gibraltar offset (s)
const H = `h AS (SELECT vid, n, kind, path, prev, src, camp, dev, br, os, cc, ts, IFNULL(ms, 0) ms, sc, ld, IFNULL(ev, '') ev
  FROM mm_hits WHERE id BETWEEN ?1 AND ?2 AND day = ?3)`;
const IS_PROD = `path IN (SELECT value FROM json_each(?4))`;
const STARTED = `(ev LIKE '%["pick"%' OR ev LIKE '%["choose"%' OR ev LIKE '%["tap"%' OR ev LIKE '%["order"%' OR ev LIKE '%["basket_add"%')`;
const V = `v AS (SELECT vid,
    MAX(CASE WHEN kind = 'v' AND n = 1 THEN src END) src, MAX(CASE WHEN kind = 'v' AND n = 1 THEN camp END) camp,
    MAX(CASE WHEN kind = 'v' AND n = 1 THEN path END) land,
    MAX(dev) dev, MAX(br) br, MAX(os) os, MAX(cc) cc, MIN(ts) t0,
    SUM(kind = 'v') views, SUM(ms) ms,
    MAX(kind = 'v' AND ${IS_PROD}) prod, MAX(${IS_PROD} AND ${STARTED}) started,
    MAX(ev LIKE '%["order"%') ordered, MAX(ev LIKE '%["checkout"%') co, MAX(ev LIKE '%["paid"%') paid,
    MAX(ev LIKE '%["basket_add"%') bk
  FROM h GROUP BY vid)`;
const ROLL_COLS = `(kind, day, a, b, n1, n2, n3, n4, n5, n6, n7, n8, n9, n10)`;
// Events that mean something went wrong: their details are kept before the everyday ones
const PROBLEMS = ['alert', 'js_error', 'order_fail', 'upload_fail', 'checkout_fail', 'blocked', 'rage', 'dead', 'pay_cancel', 'voucher'];
const PROBLEM_SQL = PROBLEMS.map(x => `'${x}'`).join(', ');
// Visits split by one thing (where from, device, ...): visits, page views, one-page visits,
// seconds, saw a product, started, made an order, opened checkout, paid, added to basket
const SEG = (kind, a, b) => `WITH ${H}, ${V} INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
  SELECT '${kind}', ?3, ${a}, ${b}, COUNT(*), SUM(views), SUM(views <= 1), SUM(ms) / 1000, SUM(prod), SUM(started),
    SUM(ordered), SUM(co), SUM(paid), SUM(bk) FROM v WHERE views > 0 GROUP BY 3, 4 ORDER BY 5 DESC LIMIT 80`;
const ROLL_SQL = [
  SEG('tot', `''`, `''`),
  SEG('src', `IFNULL(src, '(not known)')`, `IFNULL(camp, '')`),
  SEG('dev', `IFNULL(dev, '(not known)')`, `''`),
  SEG('br', `IFNULL(br, '(not known)')`, `IFNULL(os, '')`),
  SEG('cc', `IFNULL(cc, '??')`, `''`),
  SEG('land', `IFNULL(land, '(not known)')`, `''`),
  SEG('hour', `printf('%02d', ((t0 + ?5) / 3600) % 24)`, `''`),
  // Each page: views, visits, first page of a visit, last page of a visit, seconds, timed
  // views, scroll % added up, views with a scroll %
  `WITH ${H},
    pv AS (SELECT vid, n, path, MAX(kind = 'v') isv, SUM(ms) ms, MAX(sc) sc, MAX(ms > 0) timed FROM h GROUP BY vid, n, path),
    ex AS (SELECT vid, MAX(n) mx FROM h WHERE kind = 'v' GROUP BY vid)
   INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'page', ?3, pv.path, '', SUM(isv), COUNT(DISTINCT CASE WHEN isv THEN pv.vid END), SUM(isv AND pv.n = 1),
     SUM(isv AND pv.n = ex.mx), SUM(pv.ms) / 1000, SUM(timed), SUM(IFNULL(sc, 0)), SUM(sc IS NOT NULL), 0, 0
   FROM pv LEFT JOIN ex USING (vid) GROUP BY pv.path ORDER BY 5 DESC LIMIT 120`,
  // Load time per page and device: loads, ms added up, loads over 4 seconds
  `WITH ${H}, d AS (SELECT vid, MAX(dev) dev FROM h WHERE kind = 'v' GROUP BY vid)
   INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'speed', ?3, h.path, IFNULL(d.dev, '(not known)'), COUNT(*), SUM(h.ld), SUM(h.ld > 4000), 0, 0, 0, 0, 0, 0, 0
   FROM h LEFT JOIN d USING (vid) WHERE h.ld > 0 GROUP BY h.path, 4 ORDER BY 5 DESC LIMIT 120`,
  // Each product page: saw it, started, chose a photo, made an order there, added to basket
  // there, went to pay from there, opened checkout after ordering there, paid after ordering
  // there, chose an iPhone (HEIC) photo, had a problem message
  `WITH ${H}, ${V},
    pp AS (SELECT vid, path, MAX(kind = 'v') seen, MAX(${STARTED}) started, MAX(ev LIKE '%["pick"%') picked,
       MAX(ev LIKE '%["order"%') ordered, MAX(ev LIKE '%["basket_add"%') bk, MAX(ev LIKE '%["checkout"%') co,
       MAX(ev LIKE '%["pick",%heic%') heic,
       MAX(ev LIKE '%["alert"%' OR ev LIKE '%["upload_fail"%' OR ev LIKE '%["order_fail"%' OR ev LIKE '%["checkout_fail"%' OR ev LIKE '%["js_error"%') trouble
     FROM h WHERE ${IS_PROD} GROUP BY vid, path)
   INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'prod', ?3, pp.path, '', SUM(pp.seen), SUM(pp.started), SUM(pp.picked), SUM(pp.ordered), SUM(pp.bk), SUM(pp.co),
     SUM(pp.ordered AND v.co), SUM(pp.ordered AND v.paid), SUM(pp.heic), SUM(pp.trouble)
   FROM pp JOIN v USING (vid) GROUP BY pp.path`,
  // Page to page moves
  `WITH ${H} INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'flow', ?3, prev, path, COUNT(*), 0, 0, 0, 0, 0, 0, 0, 0, 0 FROM h
   WHERE kind = 'v' AND n > 1 AND prev IS NOT NULL AND prev != path GROUP BY prev, path ORDER BY 5 DESC LIMIT 200`,
  // Whole journeys: the first five pages (repeats in a row counted once), how many visits
  // took each, and how many of those opened checkout / paid
  `WITH ${H}, ${V},
    sq AS (SELECT vid, n, path, LAG(path) OVER (PARTITION BY vid ORDER BY n) pr FROM h WHERE kind = 'v'),
    st AS (SELECT vid, path, ROW_NUMBER() OVER (PARTITION BY vid ORDER BY n) rn FROM sq WHERE pr IS NULL OR pr != path),
    j AS (SELECT vid, group_concat(CASE WHEN rn <= 5 THEN path END, ' > ') jp, MAX(rn) steps FROM (SELECT * FROM st ORDER BY vid, rn) GROUP BY vid)
   INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'path', ?3, j.jp || CASE WHEN j.steps > 5 THEN ' > …' ELSE '' END, '', COUNT(*), SUM(v.co), SUM(v.paid), 0, 0, 0, 0, 0, 0, 0
   FROM j JOIN v USING (vid) GROUP BY 3 ORDER BY 5 DESC LIMIT 150`,
  // Events per page: how often, in how many visits, their numbers added up
  `WITH ${H} INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'ev', ?3, h.path, json_extract(j.value, '$[0]'), COUNT(*), COUNT(DISTINCT h.vid), SUM(IFNULL(json_extract(j.value, '$[1]'), 0)), 0, 0, 0, 0, 0, 0, 0
   FROM h, json_each(CASE WHEN h.ev = '' THEN '[]' ELSE h.ev END) j WHERE h.kind = 'e' GROUP BY 3, 4 ORDER BY 5 DESC LIMIT 400`,
  // The same with their detail (which button, which message ...): problems first, then the
  // most common, 400 at most
  `WITH ${H} INSERT OR REPLACE INTO mm_roll ${ROLL_COLS}
   SELECT 'det', ?3, h.path, json_extract(j.value, '$[0]') || '|' || json_extract(j.value, '$[2]'), COUNT(*), COUNT(DISTINCT h.vid),
     SUM(IFNULL(json_extract(j.value, '$[1]'), 0)), 0, 0, 0, 0, 0, 0, 0
   FROM h, json_each(CASE WHEN h.ev = '' THEN '[]' ELSE h.ev END) j
   WHERE h.kind = 'e' AND json_array_length(j.value) >= 3 GROUP BY 3, 4
   ORDER BY json_extract(j.value, '$[0]') IN (${PROBLEM_SQL}) DESC, 5 DESC LIMIT 400`,
];

// The id range holding a day's rows (a few spare ids past the next day's start, for rows
// saved just after midnight that still belong to the day before)
async function dayRange(db, day) {
  const r = await db.prepare(`SELECT (SELECT v FROM mm_meta WHERE k = 'start:' || ?1) lo,
      (SELECT v FROM mm_meta WHERE k > 'start:' || ?1 AND k < 'start:~' ORDER BY k LIMIT 1) nx,
      (SELECT MAX(id) FROM mm_hits) mx`).bind(day).first();
  if (!r || r.lo === null || r.lo === undefined) return null;
  const lo = Number(r.lo), nx = r.nx === null || r.nx === undefined ? null : Number(r.nx);
  return { lo, hi: nx !== null && nx >= lo ? nx + 500 : Number(r.mx || lo) };
}

// Works out one day's summaries again, inside the database. final: the day is over.
export async function rollDay(db, day, final) {
  await ensureSchema(db);
  const range = await dayRange(db, day);
  const mark = db.prepare(`INSERT OR REPLACE INTO mm_meta (k, v) VALUES ('roll:' || ?1, ?2)`).bind(day, final ? 'final' : Math.floor(Date.now() / 1000));
  if (!range) { await mark.run(); return false; }
  const args = [range.lo, range.hi, day, JSON.stringify(PRODUCT_PAGES), gibOffset(day)];
  await db.batch([
    db.prepare(`DELETE FROM mm_roll WHERE day = ?1 AND kind IN ('tot','src','dev','br','cc','land','hour','page','speed','prod','flow','path','ev','det')`).bind(day),
    ...ROLL_SQL.map(sql => stmt(db, sql, args)),
    mark,
  ]);
  return true;
}

// Past days that have rows but no final summary yet (newest first), up to `limit`
async function unrolledDays(db, today, limit) {
  const res = await db.prepare(`SELECT substr(s.k, 7) day FROM mm_meta s
    WHERE s.k >= 'start:' || ?1 AND s.k < 'start:' || ?2
      AND NOT EXISTS (SELECT 1 FROM mm_meta r WHERE r.k = 'roll:' || substr(s.k, 7) AND r.v = 'final')
    ORDER BY s.k DESC LIMIT ?3`).bind(addDays(today, -RAW_DAYS), today, limit).all();
  return (res.results || []).map(r => r.day);
}

// Deletes rows older than RAW_DAYS (their summaries stay), at most once a day
async function cleanUp(db, today) {
  const cut = addDays(today, -RAW_DAYS);
  const first = await db.prepare(`INSERT OR IGNORE INTO mm_meta (k, v) VALUES ('clean:' || ?1, 1)`).bind(today).run();
  if (!(first.meta?.changes > 0)) return;
  await db.batch([
    db.prepare(`DELETE FROM mm_hits WHERE id < IFNULL((SELECT MIN(v) FROM mm_meta WHERE k >= 'start:' || ?1 AND k < 'start:~'), 0)
      AND id < (SELECT MAX(id) FROM mm_hits)`).bind(cut),
    db.prepare(`DELETE FROM mm_meta WHERE (k < 'clean:' || ?1 AND k >= 'clean:') OR (k < 'rolln:' || ?1 AND k >= 'rolln:')
      OR (k < 'start:' || ?2 AND k >= 'start:')`).bind(today, addDays(cut, -7)),
  ]);
}

// Brings the summaries up to date: past days not summed yet (a few per call), and today's if
// it's more than `freshFor` seconds old. -> number of past days still waiting.
export async function bringUpToDate(db, { today = gibDay(), pastLimit = 2, freshFor = 600 } = {}) {
  await ensureSchema(db);
  const past = await unrolledDays(db, today, pastLimit + 1);
  for (const day of past.slice(0, pastLimit)) await rollDay(db, day, true);
  if (freshFor !== null) {
    const m = await db.prepare(`SELECT (SELECT v FROM mm_meta WHERE k = 'roll:' || ?1) at,
      (SELECT v FROM mm_meta WHERE k = 'rolln:' || ?1) times`).bind(today).first();
    const at = Number(m?.at) || 0, times = Number(m?.times) || 0;
    if ((!at || Date.now() / 1000 - at > freshFor) && times < MAX_TODAY_ROLLS) {
      await db.prepare(`INSERT INTO mm_meta (k, v) VALUES ('rolln:' || ?1, 1) ON CONFLICT (k) DO UPDATE SET v = v + 1`).bind(today).run();
      await rollDay(db, today, false);
    }
  }
  return Math.max(0, past.length - pastLimit);
}

// ── Reading the summaries ───────────────────────────────────────────────────
const SUMS = `SUM(n1) n1, SUM(n2) n2, SUM(n3) n3, SUM(n4) n4, SUM(n5) n5, SUM(n6) n6, SUM(n7) n7, SUM(n8) n8, SUM(n9) n9, SUM(n10) n10`;
const nums = (r) => [r.n1, r.n2, r.n3, r.n4, r.n5, r.n6, r.n7, r.n8, r.n9, r.n10].map(x => Number(x) || 0);
const SEG_KEYS = ['visits', 'views', 'onePage', 'secs', 'product', 'started', 'ordered', 'checkout', 'paid', 'basket'];
const segObj = (arr) => Object.fromEntries(SEG_KEYS.map((k, i) => [k, arr[i] || 0]));
const PROD_KEYS = ['visits', 'started', 'picked', 'ordered', 'basket', 'checkoutHere', 'checkout', 'paid', 'heic', 'trouble'];

export async function readStats(db, from, to, pfrom, pto) {
  await ensureSchema(db);
  const q = (sql, ...a) => db.prepare(sql).bind(...a);
  const res = await db.batch([
    q(`SELECT day, n1, n2, n3, n4, n5, n6, n7, n8, n9, n10 FROM mm_roll WHERE kind = 'tot' AND day BETWEEN ?1 AND ?2 ORDER BY day`, from, to),
    q(`SELECT kind, a, b, ${SUMS} FROM mm_roll WHERE kind IN ('src','dev','br','cc','land','hour','page','speed','prod') AND day BETWEEN ?1 AND ?2 GROUP BY kind, a, b`, from, to),
    q(`SELECT kind, a, ${SUMS} FROM mm_roll WHERE kind IN ('tot','prod','src','dev') AND day BETWEEN ?1 AND ?2 GROUP BY kind, a`, pfrom || '0', pto || '0'),
    q(`SELECT a, b, SUM(n1) c FROM mm_roll WHERE kind = 'flow' AND day BETWEEN ?1 AND ?2 GROUP BY a, b ORDER BY c DESC LIMIT 120`, from, to),
    q(`SELECT a, SUM(n1) c, SUM(n2) co, SUM(n3) paid FROM mm_roll WHERE kind = 'path' AND day BETWEEN ?1 AND ?2 GROUP BY a ORDER BY c DESC LIMIT 40`, from, to),
    q(`SELECT a, b, SUM(n1) c, SUM(n2) visits, SUM(n3) total FROM mm_roll WHERE kind = 'ev' AND day BETWEEN ?1 AND ?2 GROUP BY a, b`, from, to),
    q(`SELECT a, b, SUM(n1) c, SUM(n2) visits, SUM(n3) total FROM mm_roll WHERE kind = 'det' AND day BETWEEN ?1 AND ?2 GROUP BY a, b
       ORDER BY substr(b, 1, instr(b, '|') - 1) IN (${PROBLEM_SQL}) DESC, c DESC LIMIT 300`, from, to),
    q(`SELECT MIN(day) first, MAX(day) last FROM mm_roll WHERE kind = 'tot'`),
    q(`SELECT v FROM mm_meta WHERE k = 'mail:off'`),
  ]);
  const rows = (i) => res[i].results || [];
  const days = rows(0).map(r => ({ day: r.day, ...segObj(nums(r)) }));
  const total = segObj(SEG_KEYS.map((_, i) => days.reduce((a, d) => a + d[SEG_KEYS[i]], 0)));
  const out = {
    from, to, total, days,
    sources: [], campaigns: [], devices: [], browsers: [], countries: [], landings: [], hours: [], pages: [], speed: [], products: [],
    prev: null, flows: [], journeys: [], events: [], details: [],
    first: rows(7)[0]?.first || null, last: rows(7)[0]?.last || null,
    weeklyEmail: !rows(8).length,
  };
  const pageObj = (r, n) => ({ path: r.a, views: n[0], visits: n[1], entries: n[2], exits: n[3], secs: n[4], timed: n[5], scrollSum: n[6], scrolled: n[7] });
  const srcMap = new Map();
  for (const r of rows(1)) {
    const n = nums(r);
    if (r.kind === 'src') {
      const s = srcMap.get(r.a) || { name: r.a, ...segObj([]) };
      SEG_KEYS.forEach((k, i) => { s[k] += n[i]; });
      srcMap.set(r.a, s);
      if (r.b) out.campaigns.push({ name: r.b, source: r.a, ...segObj(n) });
    } else if (r.kind === 'dev') out.devices.push({ name: r.a, ...segObj(n) });
    else if (r.kind === 'br') out.browsers.push({ name: r.a, os: r.b, ...segObj(n) });
    else if (r.kind === 'cc') out.countries.push({ name: r.a, ...segObj(n) });
    else if (r.kind === 'land') out.landings.push({ path: r.a, ...segObj(n) });
    else if (r.kind === 'hour') out.hours.push({ hour: +r.a, ...segObj(n) });
    else if (r.kind === 'page') out.pages.push(pageObj(r, n));
    else if (r.kind === 'speed') out.speed.push({ path: r.a, dev: r.b, loads: n[0], ms: n[1], slow: n[2] });
    else if (r.kind === 'prod') out.products.push({ path: r.a, ...Object.fromEntries(PROD_KEYS.map((k, i) => [k, n[i]])) });
  }
  out.sources = [...srcMap.values()];
  const byVisits = (a, b) => b.visits - a.visits;
  for (const k of ['sources', 'campaigns', 'devices', 'browsers', 'countries', 'landings', 'products']) out[k].sort(byVisits);
  out.pages.sort((a, b) => b.views - a.views);
  if (pfrom && pto) {
    const p = { total: segObj([]), products: {}, sources: {}, devices: {} };
    for (const r of rows(2)) {
      const n = nums(r);
      if (r.kind === 'tot') p.total = segObj(n);
      else if (r.kind === 'prod') p.products[r.a] = Object.fromEntries(PROD_KEYS.map((k, i) => [k, n[i]]));
      else if (r.kind === 'src') p.sources[r.a] = segObj(n);
      else if (r.kind === 'dev') p.devices[r.a] = segObj(n);
    }
    out.prev = p;
  }
  out.flows = rows(3).map(r => ({ from: r.a, to: r.b, count: Number(r.c) || 0 }));
  out.journeys = rows(4).map(r => ({ path: r.a, visits: Number(r.c) || 0, checkout: Number(r.co) || 0, paid: Number(r.paid) || 0 }));
  out.events = rows(5).map(r => ({ path: r.a, name: r.b, count: Number(r.c) || 0, visits: Number(r.visits) || 0, total: Number(r.total) || 0 }));
  out.details = rows(6).map(r => {
    const i = String(r.b).indexOf('|');
    return { path: r.a, name: r.b.slice(0, i), detail: r.b.slice(i + 1), count: Number(r.c) || 0, visits: Number(r.visits) || 0, total: Number(r.total) || 0 };
  });
  out.insights = buildInsights(out);
  return out;
}

// ── Things to look at ───────────────────────────────────────────────────────
export const PAGE_NAMES = {
  '/': 'the home page', '/magnets': 'Photo magnets', '/large-magnets': 'Large magnets', '/frames': 'Frames',
  '/keyrings': 'Keyrings', '/bundle': 'Openers & mirrors', '/christmas-ornaments': 'Colour-in ornaments',
  '/snap-in-magnets': 'Snap-in magnets', '/bauble-cards': 'Photo bauble cards', '/magnet-cards': 'Christmas magnet cards',
  '/colour-and-wipe': 'Colour & Wipe sets', '/santa-letter': 'Letter from Santa', '/valentines': "Valentine's",
  '/mothers-day': "Mother's Day", '/bingo': 'Bingo', '/bingo-return': 'the bingo order page', '/return': 'the order status page',
  '/legal': 'Privacy & terms', '/guest': 'the event guest page',
};
export const pageName = (p) => PAGE_NAMES[p] || p;
const pct = (a, b) => (b > 0 ? Math.round((100 * a) / b) : 0);
const pl = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// A short list of plain-English suggestions, the ones touching most visits first. Each has a
// rough score: about how many visits it affected, weighted by how likely it cost a sale.
//   { key, icon, title, text, path? }
export function buildInsights(s) {
  const out = [];
  const add = (score, item) => { if (score > 0) out.push({ score, ...item }); };
  const t = s.total;
  const prodRows = s.products.filter(p => p.visits >= 15);
  const median = (arr) => { const a = [...arr].sort((x, y) => x - y); return a.length ? a[Math.floor(a.length / 2)] : 0; };

  // Product pages people look at but don't start
  if (prodRows.length >= 2) {
    const m = median(prodRows.map(p => p.started / p.visits));
    for (const p of prodRows) {
      const r = p.started / p.visits;
      if (m > 0 && r < m * 0.6) {
        add(p.visits * (m - r) * 0.5, { key: 'start:' + p.path, icon: '👀', path: p.path,
          title: `${pageName(p.path)}: lots of looking, little choosing`,
          text: `${pl(p.visits, 'visit', 'visits')} reached it but only ${pct(p.started, p.visits)}% tapped or chose anything (most product pages get ${Math.round(m * 100)}%). Check the first screen on a phone makes the next step obvious.` });
      }
    }
  }
  // Started but didn't finish choosing
  const fin = s.products.filter(p => p.started >= 10);
  const mf = median(fin.map(p => p.ordered / p.started));
  for (const p of fin) {
    const r = p.ordered / p.started;
    if (r < 0.15 || (mf > 0 && r < mf * 0.6)) {
      add(p.started * (Math.max(mf, 0.15) - r) * 0.8, { key: 'finish:' + p.path, icon: '🧩', path: p.path,
        title: `${pageName(p.path)}: people start but don't finish`,
        text: `${p.started} visits started choosing and ${p.ordered} finished the order (${pct(p.ordered, p.started)}%, against ${Math.round(Math.max(mf, 0.15) * 100)}% on most pages). Something in the steps may be confusing or too long.` });
    }
  }
  // Opened Stripe but didn't pay
  if (t.checkout >= 5 && t.paid / t.checkout < 0.6) {
    const cancels = s.events.filter(e => e.name === 'pay_cancel').reduce((a, e) => a + e.count, 0);
    add(t.checkout - t.paid, { key: 'pay', icon: '💳', title: 'People reach the payment page but don’t pay',
      text: `${t.checkout} visits opened checkout and ${t.paid} paid${cancels ? ` (${cancels} pressed back on the payment page)` : ''}. Check the delivery price and total are clear before the Pay button.` });
  }
  const det = (name) => s.details.filter(d => d.name === name);
  // Pop-up messages, the same message on several pages counted together
  const alerts = new Map();
  for (const d of det('alert')) {
    const a = alerts.get(d.detail) || { detail: d.detail, count: 0, visits: 0, pages: [] };
    a.count += d.count; a.visits += d.visits; a.pages.push(d);
    alerts.set(d.detail, a);
  }
  for (const a of alerts.values()) {
    if (a.count < 3) continue;
    a.pages.sort((x, y) => y.count - x.count);
    const where = a.pages.slice(0, 3).map(x => `${pageName(x.path)} ${x.count}`).join(', ') + (a.pages.length > 3 ? ', …' : '');
    const heic = /open that photo|jpg or png/i.test(a.detail);
    add(a.visits * 0.8, { key: 'alert:' + a.detail, icon: '⚠️', path: a.pages[0].path,
      title: `“${a.detail}” popped up ${a.count} times`,
      text: `For ${pl(a.visits, 'visit', 'visits')} (${where}).${heic ? ' This is usually an iPhone (HEIC) photo the browser can’t read: turning it into a JPG on the page would save these orders.' : ' Worth checking why people hit it.'}` });
  }
  const fails = { upload_fail: 'photo uploads failed', order_fail: 'orders couldn’t be made', checkout_fail: 'checkouts couldn’t open' };
  for (const e of s.events) {
    if (!fails[e.name] || e.count < 2) continue;
    add(e.visits * 1.5, { key: e.name + e.path, icon: '🛑', path: e.path, title: `${e.name === 'upload_fail' ? e.total || e.count : e.count} ${fails[e.name]} on ${pageName(e.path)}`,
      text: `In ${pl(e.visits, 'visit', 'visits')}. Customers may have given up here, so this is worth a look straight away.` });
  }
  for (const e of s.events) {
    if (e.name === 'js_error' && e.count >= 3) {
      const top = det('js_error').find(d => d.path === e.path);
      add(e.visits, { key: 'js' + e.path, icon: '🐞', path: e.path, title: `A page error on ${pageName(e.path)} (${e.count} times)`,
        text: `Something on the page broke for ${pl(e.visits, 'visit', 'visits')}${top ? `: “${top.detail}”` : ''}. Worth getting it looked at.` });
    }
  }
  for (const d of det('blocked')) {
    if (d.count < 5) continue;
    add(d.visits * 0.4, { key: 'blocked:' + d.path + d.detail, icon: '🔒', path: d.path, title: `People tap “${d.detail}” before it’s ready`,
      text: `${d.count} taps on ${pageName(d.path)} (${pl(d.visits, 'visit', 'visits')}) while the button was greyed out. A short note saying what’s still missing would help.` });
  }
  for (const name of ['dead', 'rage']) {
    for (const d of det(name)) {
      if (d.count < 4) continue;
      const what = /\.(jpe?g|png|webp|gif|svg)$/i.test(d.detail) ? `the picture ${d.detail}` : `“${d.detail}”`;
      add(d.visits * 0.3, { key: name + d.path + d.detail, icon: '👆', path: d.path,
        title: name === 'dead' ? `People tap ${what} but nothing happens` : `People tap ${what} again and again`,
        text: `${d.count} times on ${pageName(d.path)}. If it looks tappable, it should open or do something.` });
    }
  }
  // Slow on phones
  for (const r of s.speed) {
    if (r.dev === 'phone' && r.loads >= 10 && r.ms / r.loads > 4000) {
      add(r.loads * 0.25, { key: 'slow' + r.path, icon: '🐢', path: r.path, title: `${pageName(r.path)}: slow on phones`,
        text: `It takes ${(r.ms / r.loads / 1000).toFixed(1)} seconds on average to load on a phone. Smaller pictures would help.` });
    }
  }
  // Phones vs computers
  const dv = Object.fromEntries(s.devices.map(d => [d.name, d]));
  if (dv.phone && dv.computer && dv.phone.visits >= 30 && dv.computer.visits >= 10) {
    const pr = dv.phone.paid / dv.phone.visits, cr = dv.computer.paid / dv.computer.visits;
    if (cr > 0 && pr < cr * 0.6) {
      add(dv.phone.visits * (cr - pr) * 2, { key: 'phones', icon: '📱', title: 'Phones buy less than computers',
        text: `${pct(dv.phone.paid, dv.phone.visits)}% of phone visits paid, against ${pct(dv.computer.paid, dv.computer.visits)}% on a computer, and most visits are on phones. Try the order steps on your own phone.` });
    }
  }
  // Where people leave
  for (const p of s.pages) {
    if (p.views >= 20 && p.exits / p.views > 0.7 && PRODUCT_PAGES.includes(p.path)) {
      add(p.views * (p.exits / p.views - 0.6) * 0.3, { key: 'exit' + p.path, icon: '🚪', path: p.path, title: `Most visits end on ${pageName(p.path)}`,
        text: `${pct(p.exits, p.views)}% of the time people left the site from here. A clearer price or photo near the top may keep them.` });
    }
  }
  // Sources that bring visits but no sales
  for (const src of s.sources) {
    if (src.visits >= 25 && src.paid === 0 && src.name !== '(not known)') {
      add(src.visits * 0.2, { key: 'src' + src.name, icon: '📣', title: `${src.name} brings visits but no orders yet`,
        text: `${src.visits} visits from ${src.name}, ${pct(src.onePage, src.visits)}% left after one page. Make sure those links go straight to the product they show.` });
    }
  }
  // Visits falling
  if (s.prev && s.to < gibDay() && s.prev.total.visits >= 30 && t.visits < s.prev.total.visits * 0.7) { // not for a day still going
    add((s.prev.total.visits - t.visits) * 0.15, { key: 'fall', icon: '📉', title: 'Fewer visits than before',
      text: `${t.visits} visits, down from ${s.prev.total.visits}. A post or story pointing to a product page could bring people back.` });
  }
  out.sort((a, b) => b.score - a.score);
  const top = out.slice(0, 6).map(({ score, ...i }) => i);
  // Something that's going well, to keep doing
  const good = prodRows.filter(p => p.paid > 0).sort((a, b) => b.paid / b.visits - a.paid / a.visits)[0];
  if (good) top.push({ key: 'good', icon: '🌟', path: good.path, good: true, title: `${pageName(good.path)}: working well`,
    text: `${pct(good.paid, good.visits)}% of its visits went on to pay. Whatever it does, it’s worth copying on the other pages.` });
  return top;
}

// ── The Monday email ────────────────────────────────────────────────────────
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortDay = (k) => new Date(dayMs(k)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function weeklyEmailHtml(s, from, to) {
  const t = s.total, p = s.prev ? s.prev.total : null;
  // Counting began part-way through this week, or the week before: say so, and don't compare
  const partial = !!s.first && s.first > from, prevPartial = !s.first || s.first > addDays(from, -7);
  const change = (a, b) => {
    if (!p || !b || prevPartial) return '';
    const c = Math.round(((a - b) / b) * 100);
    return c === 0 ? ' (same as the week before)' : ` (${c > 0 ? '▲' : '▼'} ${Math.abs(c)}% on the week before)`;
  };
  const row = (k, v) => `<tr><td style="padding:6px 12px 6px 0;color:#555">${esc(k)}</td><td style="padding:6px 0;font-weight:700;text-align:right">${esc(v)}</td></tr>`;
  const funnel = [
    ['Visits', t.visits], ['Looked at a product', t.product], ['Started choosing', t.started],
    ['Made an order', t.ordered], ['Opened checkout', t.checkout], ['Paid', t.paid],
  ];
  const list = (items) => items.length ? `<ol style="padding-left:20px;margin:8px 0">${items.join('')}</ol>` : '<p style="color:#666">Nothing stands out this week.</p>';
  const ideas = s.insights.map(i => `<li style="margin:0 0 12px"><strong>${esc(i.icon)} ${esc(i.title)}</strong><br><span style="color:#444">${esc(i.text)}</span></li>`);
  const topPages = s.pages.slice(0, 6).map(pg => `<li>${esc(pageName(pg.path))}: ${pg.views} views, ${pct(pg.exits, pg.views)}% left from here</li>`);
  const topSrc = s.sources.slice(0, 6).map(x => `<li>${esc(x.name)}: ${x.visits} visits, ${x.paid} paid</li>`);
  const devs = s.devices.map(x => `${esc(x.name)} ${pct(x.visits, t.visits)}%`).join(' · ');
  const prods = s.products.slice(0, 8).map(x => `<tr><td style="padding:4px 10px 4px 0">${esc(pageName(x.path))}</td><td style="text-align:right;padding:4px 6px">${x.visits}</td><td style="text-align:right;padding:4px 6px">${x.started}</td><td style="text-align:right;padding:4px 6px">${x.ordered}</td><td style="text-align:right;padding:4px 0 4px 6px">${x.paid}</td></tr>`).join('');
  return `<div style="font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;max-width:600px;margin:0 auto;color:#1f2430;line-height:1.5">
  <h2 style="margin:0 0 4px">Your week on the website</h2>
  <p style="margin:0 0 16px;color:#666">${esc(shortDay(from))} – ${esc(shortDay(to))}, Gibraltar time</p>
  ${partial ? `<p style="margin:0 0 16px;background:#fff7e0;padding:8px 12px;border-radius:8px">Counting started on ${esc(shortDay(s.first))}, so this is only part of a week.</p>` : ''}
  <p style="font-size:16px;margin:0 0 16px"><strong>${t.visits} visits</strong>${esc(change(t.visits, p && p.visits))}, and <strong>${t.paid} paid</strong>${esc(change(t.paid, p && p.paid))}.</p>
  <h3 style="margin:20px 0 6px">From visit to paid</h3>
  <table style="border-collapse:collapse">${funnel.map(([k, v], i) => row(k, i ? `${v} (${pct(v, funnel[i - 1][1])}%)` : v)).join('')}</table>
  <h3 style="margin:20px 0 6px">Things to look at</h3>
  ${list(ideas)}
  <h3 style="margin:20px 0 6px">Products</h3>
  <table style="border-collapse:collapse;font-size:14px"><tr style="color:#666"><th style="text-align:left;padding:4px 10px 4px 0">Page</th><th style="padding:4px 6px">Visits</th><th style="padding:4px 6px">Started</th><th style="padding:4px 6px">Ordered</th><th style="padding:4px 0 4px 6px">Paid</th></tr>${prods || '<tr><td colspan="5" style="color:#666">No product visits.</td></tr>'}</table>
  <h3 style="margin:20px 0 6px">Busiest pages</h3><ul style="padding-left:20px;margin:6px 0">${topPages.join('')}</ul>
  <h3 style="margin:20px 0 6px">Where visits came from</h3><ul style="padding-left:20px;margin:6px 0">${topSrc.join('')}</ul>
  <p style="margin:12px 0">${devs}</p>
  <p style="margin:24px 0 8px"><a href="${SITE}/dashboard.html#visitors" style="background:#59c9a5;color:#000;padding:10px 16px;border-radius:8px;text-decoration:none;font-weight:700">Open the Visitors dashboard</a></p>
  <p style="color:#888;font-size:12px;margin-top:24px">Counted by the shop’s own website: no cookies, nothing that identifies anyone. “Paid” is visits that came back from Stripe, so it can be a little below your real orders. You can turn this email off on the Visitors dashboard.</p>
  </div>`;
}

// Sends last week's summary (Monday to Sunday) once, to NOTIFY_EMAIL. force: send now even if
// it went already (the dashboard's "Send it now" button).
export async function sendWeeklyEmail(env, { today = gibDay(), force = false } = {}) {
  const db = env.EVENTS_DB;
  const to = addDays(mondayOf(today), -1), from = addDays(to, -6);
  const recipients = String(env.NOTIFY_EMAIL || '').split(/[,;\n]+/).map(x => x.trim()).filter(Boolean);
  if (!env.RESEND_API_KEY || !env.RESEND_FROM_EMAIL || !recipients.length) return { sent: false, why: 'email not set up' };
  if (!force) {
    const off = await db.prepare(`SELECT v FROM mm_meta WHERE k = 'mail:off'`).first();
    if (off) return { sent: false, why: 'turned off' };
    const claim = await db.prepare(`INSERT OR IGNORE INTO mm_meta (k, v) VALUES ('mail:' || ?1, ?2)`).bind(from, Math.floor(Date.now() / 1000)).run();
    if (!(claim.meta?.changes > 0)) return { sent: false, why: 'already sent' };
  }
  const release = () => db.prepare(`DELETE FROM mm_meta WHERE k = 'mail:' || ?1`).bind(from).run(); // try again on the next visit
  let results;
  try {
    const s = await readStats(db, from, to, addDays(from, -7), addDays(from, -1));
    if (!force && !s.total.visits) return { sent: false, why: 'no visits' };
    const html = weeklyEmailHtml(s, from, to);
    const subject = `📈 Your week on the website: ${s.total.visits} visits, ${s.total.paid} paid (${shortDay(from)} – ${shortDay(to)})`;
    results = await Promise.all(recipients.map(r => fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.RESEND_FROM_EMAIL, to: [r], subject, html }),
    }).then(x => x.ok, () => false)));
  } catch (e) {
    if (!force) await release().catch(() => {});
    throw e;
  }
  if (!results.some(Boolean) && !force) await release();
  return { sent: results.some(Boolean), from, to };
}

// What happens once a day, on the first visit of the day: sum the days before, tidy up,
// and on a new week send the email.
export async function dailyJobs(env, today = gibDay()) {
  const db = env.EVENTS_DB;
  try { await bringUpToDate(db, { today, pastLimit: 2, freshFor: null }); } catch (e) { console.log('journey: summing failed', e && e.message); }
  try { await cleanUp(db, today); } catch (e) { console.log('journey: clean-up failed', e && e.message); }
  try { if (today <= addDays(mondayOf(today), 2)) await sendWeeklyEmail(env, { today }); } catch (e) { console.log('journey: weekly email failed', e && e.message); }
}

// Compares the admin key without giving away how much of it matched (as admin-insights.js)
export async function keyMatches(given, real) {
  if (!real || !given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(given)), crypto.subtle.digest('SHA-256', enc.encode(real)),
  ]);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(a, b);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
