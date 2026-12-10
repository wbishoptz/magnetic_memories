// functions/api/admin-insights.js
// Data for the admin dashboard (frontend/dashboard.html): every sale, the customers who made
// them, gift vouchers, event tickets and unpaid checkouts. Admin key only - it holds
// customers' names, emails and phone numbers. Nothing here changes an order.
//
//   GET  /api/admin-insights                    -> the dashboard data (also picks up new
//                                                  Stripe sales, a page or two at a time)
//   POST /api/admin-insights?step=stripe        -> one step of bringing in older Stripe sales
//                                                  (the dashboard repeats it until more: false,
//                                                  and the last step returns the data too)
//   POST /api/admin-insights?forget=1 {email}   -> removes a customer's name, email, phone and
//        (or {ck: 'n:name'} for a customer       town from the saved history, and keeps them
//        only known from orders taken by hand)   out from then on (their sales still count)
//   POST /api/admin-insights?manual=check {file, rows} -> what a spreadsheet of orders taken by
//                                                  hand would add (nothing is saved)
//   POST /api/admin-insights?manual=save {file, rows}  -> keeps them (replacing the last upload)
//   POST /api/admin-insights?manual=remove      -> takes the orders taken by hand out again
//
// KV keys this writes (and nothing else):
//   insights:archive  every sold order, so history outlives the 30-day paid-order expiry
//   insights:stripe   Stripe's completed checkouts and refunds, so each is fetched only once
//   insights:manual   orders taken by hand (Instagram, in person), worked out from the
//                     spreadsheet when it's uploaded (so a load does no more than read them).
//                     They are never orders: admin, printing, emails and Stripe never see them.
//   insights:forget   fingerprints of the emails (and, for orders taken by hand, the names) of
//                     customers who asked to be forgotten. Only a forget writes it, and every
//                     request blanks matching details as it reads the others, so a save racing
//                     a forget is put right next time.
// See _insights.js for how a sale's money is worked out.

import {
  orderRow, mergeArchive, compactSession, compactRefund, voucherIndex, buildSales, isoTime, emailKey,
  cleanManualRow, manualSales, manualSummary, linkByName, nameKey, MANUAL_MAX_ROWS,
} from './_insights.js';

const ARCHIVE_KEY = 'insights:archive';
const STRIPE_KEY = 'insights:stripe';
const FORGET_KEY = 'insights:forget';
const MANUAL_KEY = 'insights:manual';
const MANUAL_MAX_BYTES = 1500000;
// A checkout can be paid up to 24h after it was opened, so each look for new sales goes back
// a little over a day; refunds go back a week, in case one was still pending.
const SESSION_OVERLAP = 26 * 3600;
const REFUND_OVERLAP = 7 * 24 * 3600;
// When nothing new turns up, the "looked up to here" time is only saved this often, so an
// ordinary visit to the dashboard doesn't write to KV (the shop shares KV's daily limits)
const MARK_EVERY = 6 * 3600;
const STRIPE_TIMEOUT_MS = 10000;
// Stripe calls per request (the free plan allows 50 outside requests per request)
const GET_BUDGET = 4;
const STEP_BUDGET = 12;

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// Compares the key without giving away how much of it matched
async function keyMatches(given, real) {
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

export async function onRequest({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!(await keyMatches(key, env.ADMIN_KEY))) return json({ error: 'Unauthorized' }, 401);
  if (!env.ORDERS_KV) return json({ error: 'Storage missing.' }, 500);

  const url = new URL(request.url);
  try {
    if (request.method === 'POST' && url.searchParams.has('forget')) {
      let body = null;
      try { body = await request.json(); } catch { body = null; }
      const email = emailKey(body && body.email);
      const ck = body && typeof body.ck === 'string' && /^n:/.test(body.ck) ? 'n:' + nameKey(body.ck.slice(2)) : '';
      if (email) return json({ ok: true, ...(await forgetCustomer(env, email)) });
      if (ck.length > 2) return json({ ok: true, ...(await forgetHandName(env, ck)) });
      return json({ error: 'That customer couldn’t be found.' }, 400);
    }
    if (request.method === 'POST' && url.searchParams.has('manual')) return await manualUpload(env, request, url.searchParams.get('manual'));
    const step = request.method === 'POST' && url.searchParams.get('step') === 'stripe';
    if (!step && request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);
    const [archive, cache, forget] = await Promise.all([readArchive(env), readCache(env), readForget(env)]);
    const archiveDirty = blankForgotten(archive && Object.values(archive.rows), forget);
    const cacheDirty = blankForgotten(cache && Object.values(cache.sessions), forget);
    const stripe = await syncStripe(env, cache, step ? STEP_BUDGET : GET_BUDGET, step, forget);
    if (stripe.changed || cacheDirty) await saveCache(env, stripe);
    if (step && stripe.more) return json({ more: true, found: Object.keys(stripe.cache.sessions).length });
    const data = await dashboardData(env, stripe, archive, forget, archiveDirty);
    return json(step ? { more: false, error: stripe.error || undefined, ...data } : data);
  } catch (err) {
    console.error('admin-insights error:', err);
    return json({ error: 'Could not load the dashboard.' }, 500);
  }
}

// A failed save only means fetching those pages again next time
async function saveCache(env, stripe) {
  try {
    await env.ORDERS_KV.put(STRIPE_KEY, JSON.stringify(stripe.cache));
  } catch (err) {
    console.error('admin-insights: Stripe cache save failed', err);
    stripe.more = false; // don't loop on a cache that isn't being saved
    stripe.error = stripe.error || 'save failed';
    stripe.saveFailed = true;
  }
}

// A read that fails throws (so nothing is saved over the archive on a bad day)
async function readArchive(env) {
  const raw = await env.ORDERS_KV.get(ARCHIVE_KEY);
  if (raw === null) return null;
  const a = JSON.parse(raw); // unreadable: stop rather than start the archive again
  if (!a || typeof a !== 'object' || typeof a.rows !== 'object') throw new Error('archive unreadable');
  return a;
}
// The Stripe copy can always be fetched again, so an unreadable one just starts over
async function readCache(env) {
  const raw = await env.ORDERS_KV.get(STRIPE_KEY);
  let c = null;
  try { c = JSON.parse(raw || 'null'); } catch { c = null; }
  const okList = (x) => !!x && typeof x === 'object';
  if (!c || c.v !== 1 || !okList(c.sessions) || !okList(c.refunds) || !okList(c.back) || !okList(c.rback)) return null;
  return c;
}
async function readForget(env) {
  const raw = await env.ORDERS_KV.get(FORGET_KEY);
  if (raw === null) return new Set();
  const f = JSON.parse(raw); // unreadable: stop rather than show forgotten people again
  return new Set(Array.isArray(f?.tags) ? f.tags.filter(t => typeof t === 'string') : []);
}

// Orders taken by hand: null if there are none (or the saved copy can't be read)
async function readManual(env) {
  const raw = await env.ORDERS_KV.get(MANUAL_KEY);
  if (raw === null) return null;
  let m = null;
  try { m = JSON.parse(raw); } catch { m = null; }
  if (!m || m.v !== 1 || !Array.isArray(m.sales)) { console.error('admin-insights: hand-taken orders unreadable'); return null; }
  m.sales = m.sales.filter(s => s && typeof s === 'object' && typeof s.at === 'string' && Array.isArray(s.items));
  if (!m.cats || typeof m.cats !== 'object') m.cats = {};
  return m;
}
const todayInGibraltar = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Gibraltar', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());

// Rows from a spreadsheet: check them (nothing saved), save them, or remove the saved ones
async function manualUpload(env, request, what) {
  if (what === 'remove') {
    await env.ORDERS_KV.delete(MANUAL_KEY);
    return json({ ok: true });
  }
  if (what !== 'check' && what !== 'save') return json({ error: 'Not found' }, 404);
  if (Number(request.headers.get('Content-Length') || 0) > MANUAL_MAX_BYTES) return json({ error: 'That spreadsheet is too big. Please split it into smaller ones.' }, 413);
  const raw = await request.text();
  if (raw.length > MANUAL_MAX_BYTES) return json({ error: 'That spreadsheet is too big. Please split it into smaller ones.' }, 413);
  let body = null;
  try { body = JSON.parse(raw); } catch { body = null; }
  if (!body || !Array.isArray(body.rows)) return json({ error: 'That file couldn’t be read.' }, 400);
  if (body.rows.length > MANUAL_MAX_ROWS) return json({ error: `That’s more than ${MANUAL_MAX_ROWS} rows. Please split it into smaller spreadsheets.` }, 400);
  const rows = body.rows.map(cleanManualRow).filter(Boolean);
  const forget = await readForget(env);
  for (const r of rows) if (r.name && forget.size && forget.has(forgetTag('n:' + nameKey(r.name)))) r.name = '';
  const m = manualSales(rows, todayInGibraltar());
  if (!m.sales.length) return json({ error: 'I couldn’t find any orders in that file.', warnings: m.warnings }, 400);
  const summary = manualSummary(m, m.cats);
  if (what === 'save') {
    const file = typeof body.file === 'string' ? body.file.replace(/[^\w .()&'-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    // Kept as worked out: only rows that counted (a row dated later than today is dropped, not kept for later)
    await env.ORDERS_KV.put(MANUAL_KEY, JSON.stringify({ v: 1, file, savedAt: new Date().toISOString(), rows: m.used, sales: m.sales, cats: m.cats }));
  }
  return json({ ok: true, saved: what === 'save', ...summary });
}

// "Forget me": the person's details go from the saved history, and a short fingerprint of
// their email (not the email) keeps new copies from bringing them back
function forgetTag(email) {
  let a = 0x811c9dc5, b = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < email.length; i++) {
    const c = email.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}
const blank = (x) => { x.email = ''; x.name = ''; x.phone = ''; x.city = ''; };
const isForgotten = (email, forget) => !!email && forget.size > 0 && forget.has(forgetTag(email));
// Blanks saved rows / sessions of forgotten customers; true if any needed it
function blankForgotten(list, forget) {
  if (!list || !forget.size) return false;
  let dirty = false;
  for (const x of list) if (x && isForgotten(x.email, forget)) { blank(x); dirty = true; }
  return dirty;
}

// Orders taken by hand: a forgotten name goes from the saved spreadsheet rows
async function blankHandNames(env, keys) {
  if (!keys.size) return 0;
  try {
    const m = await readManual(env);
    if (!m) return 0;
    let n = 0;
    for (const s of m.sales) if (s.ck && keys.has(s.ck)) { s.name = ''; s.ck = ''; s.email = ''; n++; }
    if (n) await env.ORDERS_KV.put(MANUAL_KEY, JSON.stringify(m));
    return n;
  } catch (err) {
    console.error('admin-insights: forget saved, hand-taken rows will be hidden on each load', err);
    return 0;
  }
}
async function forgetHandName(env, ck) {
  const forget = await readForget(env);
  forget.add(forgetTag(ck));
  await env.ORDERS_KV.put(FORGET_KEY, JSON.stringify({ v: 1, tags: [...forget] }));
  return { rows: await blankHandNames(env, new Set([ck])), sessions: 0 };
}

async function forgetCustomer(env, email) {
  const kv = env.ORDERS_KV;
  const [archive, cache, forget] = await Promise.all([readArchive(env), readCache(env), readForget(env)]);
  const rowsAll = archive ? Object.values(archive.rows).filter(Boolean) : [];
  const sessionsAll = cache ? Object.values(cache.sessions).filter(Boolean) : [];
  // Their orders, and the Stripe checkouts that paid for them (Stripe may have another email)
  const emails = new Set([email]);
  const orderIds = new Set(), sessionIds = new Set();
  for (const r of rowsAll) {
    if (r.email !== email) continue;
    orderIds.add(r.id);
    for (const sid of r.sessions || []) sessionIds.add(sid);
  }
  for (const s of sessionsAll) {
    const md = s.md || {};
    const linked = sessionIds.has(s.id) || orderIds.has(md.orderId) || orderIds.has(md.guestOrderId)
      || String(md.basketOrderIds || '').split(',').some(id => orderIds.has(id.trim()));
    if (linked && s.email) emails.add(s.email);
  }
  // Orders taken by hand only have a name: their full name(s) are forgotten too
  const names = new Set();
  for (const r of rowsAll) if (r.email === email && r.name) names.add(nameKey(r.name));
  for (const s of sessionsAll) if (emails.has(s.email) && s.name) names.add(nameKey(s.name));
  const handKeys = [...names].filter(n => n.includes(' ')).map(n => 'n:' + n);
  // The fingerprints go first: from then on every request blanks these details as it reads
  for (const e of emails) forget.add(forgetTag(e));
  for (const k of handKeys) forget.add(forgetTag(k));
  await kv.put(FORGET_KEY, JSON.stringify({ v: 1, tags: [...forget] }));
  await blankHandNames(env, new Set(handKeys));
  // Then the saved copies, straight away (if a save fails here, the next request does it)
  let rows = 0, sessions = 0;
  for (const r of rowsAll) if (emails.has(r.email)) { blank(r); rows++; }
  for (const s of sessionsAll) if (emails.has(s.email)) { blank(s); sessions++; }
  try {
    if (rows) await kv.put(ARCHIVE_KEY, JSON.stringify({ ...archive, updatedAt: new Date().toISOString() }));
    if (sessions) await kv.put(STRIPE_KEY, JSON.stringify(cache));
  } catch (err) {
    console.error('admin-insights: forget saved, copies will be tidied on the next load', err);
  }
  return { rows, sessions };
}

// Every key with a prefix (KV lists 1000 at a time)
async function listAll(kv, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await kv.list({ prefix, cursor });
    keys.push(...page.keys);
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return keys;
}

// Values for many keys: 100 per bulk read (one KV operation each), or one by one where
// bulk reads aren't available. A key that is gone reads as null; a read that fails throws.
async function getMany(kv, names) {
  const out = new Map();
  for (let i = 0; i < names.length; i += 100) {
    const chunk = names.slice(i, i + 100);
    let got = null;
    try { got = await kv.get(chunk); } catch { got = null; }
    if (got instanceof Map) {
      for (const name of chunk) out.set(name, got.get(name) ?? null);
    } else {
      const values = await Promise.all(chunk.map(n => kv.get(n)));
      chunk.forEach((n, j) => out.set(n, values[j]));
    }
  }
  return out;
}

const parse = (v) => { try { return JSON.parse(v); } catch { return null; } };

async function dashboardData(env, stripe, archive, forget, archiveDirty) {
  const kv = env.ORDERS_KV;
  const nowSec = Math.floor(Date.now() / 1000);

  const [orderKeys, voucherKeys, eventKeys, hand] = await Promise.all([
    listAll(kv, 'order:'), listAll(kv, 'voucher:'), listAll(kv, 'event:meta:'), readManual(env),
  ]);
  const [orderVals, voucherVals, eventVals] = await Promise.all([
    getMany(kv, orderKeys.map(k => k.name)),
    getMany(kv, voucherKeys.map(k => k.name)),
    getMany(kv, eventKeys.map(k => k.name)),
  ]);

  // Orders -> rows; the archive keeps sold ones after KV deletes them
  const liveRows = [];
  const liveIds = new Set();   // orders read from KV just now (the archive follows these)
  const keepIds = new Set();   // in KV but unreadable: keep whatever the archive has
  for (const k of orderKeys) {
    const id = k.name.slice('order:'.length);
    const raw = orderVals.get(k.name);
    // Listed but gone (deleted a moment ago, or just expired): the archive decides
    if (raw === null || raw === undefined) continue;
    const row = orderRow(parse(raw), k.expiration);
    if (!row || row.id !== id) { keepIds.add(id); continue; }
    liveIds.add(id);
    if (isForgotten(row.email, forget)) blank(row);
    liveRows.push(row);
  }
  const merged = mergeArchive(archive, liveRows, liveIds, nowSec, keepIds);
  if (merged.changed || archiveDirty) {
    try {
      await kv.put(ARCHIVE_KEY, JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), rows: merged.rows }));
    } catch (err) {
      console.error('admin-insights: archive save failed', err); // the dashboard still shows what's live
    }
  }
  const archived = Object.values(merged.rows).filter(r => !liveIds.has(r.id));
  if (forget.size) for (const r of archived) if (isForgotten(r.email, forget)) blank(r);
  const rows = [...liveRows, ...archived];

  const vouchers = voucherIndex([...voucherVals.values()].map(parse));
  for (const v of vouchers.list) if (isForgotten(v.by, forget)) v.by = '';
  const cache = stripe.cache;
  const sales = buildSales({
    rows,
    sessions: Object.values(cache?.sessions || {}),
    refunds: Object.values(cache?.refunds || {}),
    vouchers,
  });
  // Only orders still in KV can be opened in admin
  for (const s of sales) for (const it of s.items) if (it.id && liveIds.has(it.id)) it.live = true;

  // Orders taken by hand, filed under the website customer with the same full name
  const handMade = hand ? { sales: hand.sales, cats: hand.cats } : { sales: [], cats: {} };
  if (forget.size) for (const s of handMade.sales) if (s.ck && forget.has(forgetTag(s.ck))) { s.name = ''; s.ck = ''; }
  for (const s of handMade.sales) s.email = ''; // filled in below, from the website customers as they are now
  linkByName(sales, handMade.sales);
  sales.push(...handMade.sales);
  sales.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  // Staff event tickets (paid in person) and unpaid checkouts: counts only, no customer details
  const tickets = rows.filter(r => r.kind === 'ticket' && r.at).map(r => ({ at: r.at, eventId: r.eventId, qty: r.qty }));
  const paidIds = new Set(sales.flatMap(s => s.items.map(i => i.id).filter(Boolean)));
  const unpaid = liveRows
    .filter(r => r.kind === 'unpaid' && !paidIds.has(r.id) && (r.created || r.at))
    .map(r => ({ at: r.created || r.at, cat: r.cat, list: r.list }));
  const events = [...eventVals.values()].map(parse).filter(e => e && typeof e === 'object' && e.id)
    .map(e => ({ id: String(e.id), name: String(e.name || e.id).slice(0, 80), at: isoTime(e.createdAt) }));

  return {
    generatedAt: new Date().toISOString(),
    sales,
    tickets,
    unpaid,
    vouchers: vouchers.list,
    events,
    stripe: {
      connected: stripe.connected,
      ok: !stripe.error,
      saveFailed: !!stripe.saveFailed,
      backfilling: stripe.connected && !stripe.error && !!cache
        && !!(cache.fwdRun || cache.rfwdRun || !cache.back?.done || !cache.rback?.done),
      count: Object.keys(cache?.sessions || {}).length,
      syncedAt: cache?.fwd ? isoTime(cache.fwd) : null,
    },
    archived: archived.length,
    cats: handMade.cats,
    manual: hand ? { file: hand.file || '', savedAt: hand.savedAt || null, orders: handMade.sales.length } : null,
  };
}

// ─── Stripe: completed checkouts and refunds, fetched once and kept ─────────

function emptyCache() {
  return { v: 1, sessions: {}, refunds: {}, fwd: null, back: { done: false, cursor: null }, rfwd: null, rback: { done: false, cursor: null } };
}

async function stripeGet(env, path, params) {
  const res = await fetch(`https://api.stripe.com/v1/${path}?${params.toString()}`, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  });
  if (!res.ok) { const e = new Error(`Stripe ${path} ${res.status}`); e.status = res.status; throw e; }
  const body = await res.json();
  if (!body || !Array.isArray(body.data)) throw new Error(`Stripe ${path}: unexpected reply`);
  return body;
}

// Same content? (compacted sessions and refunds hold plain values, arrays and small objects)
const same = (a, b) => !!a && JSON.stringify(a) === JSON.stringify(b);

// Brings the cache up to date within `budget` Stripe calls.
//  1. New checkouts / refunds since the last look (with an overlap, see above). A look that
//     runs out of calls carries on from the same place next time.
//  2. With backfill: older ones, newest first, carrying on from where the last step stopped
// `changed` is only set when something worth saving changed, so most visits don't write.
// -> { cache, changed, more, connected, error }
async function syncStripe(env, cached, budget, backfill, forget = new Set()) {
  if (!env.STRIPE_SECRET_KEY) return { cache: cached, changed: false, more: false, connected: false, error: null };
  const cache = cached && cached.v === 1 ? cached : emptyCache();
  let changed = cache !== cached;
  let calls = 0;
  let error = null;
  const now = Math.floor(Date.now() / 1000);

  const addSessions = (list) => {
    for (const s of list) {
      if (s.status && s.status !== 'complete') continue;
      const c = compactSession(s);
      if (c && isForgotten(c.email, forget)) blank(c);
      if (c && !same(cache.sessions[c.id], c)) { cache.sessions[c.id] = c; changed = true; }
    }
  };
  const addRefunds = (list) => {
    for (const r of list) {
      const c = compactRefund(r);
      if (c && !same(cache.refunds[c.id], c)) { cache.refunds[c.id] = c; changed = true; }
    }
  };

  // Walks pages of a Stripe list; false if it ran out of calls before the end
  const walk = async (path, params, after, add, onPage) => {
    while (calls < budget) {
      const p = new URLSearchParams(params);
      if (after) p.set('starting_after', after);
      const page = await stripeGet(env, path, p);
      calls++;
      add(page.data);
      const last = page.data[page.data.length - 1];
      if (!page.has_more || !last) { onPage(null); return true; }
      after = last.id;
      onPage(after);
    }
    return false;
  };
  const sessionParams = () => {
    const p = new URLSearchParams({ status: 'complete', limit: '100' });
    p.append('expand[]', 'data.line_items');
    return p;
  };

  // New since the last look. cache[mark] = when the last complete look started;
  // cache[mark + 'Run'] = a look still in progress { since, start, after }.
  const forward = async (path, mark, overlap, params, add) => {
    if (!cache[mark]) { cache[mark] = now; changed = true; return; } // first time: the backfill covers the past
    const runKey = mark + 'Run';
    const run = cache[runKey] || { since: cache[mark] - overlap, start: now, after: null };
    const p = params();
    p.set('created[gte]', String(run.since));
    const done = await walk(path, p, run.after, add, (after) => { run.after = after; });
    if (!done) { cache[runKey] = run; changed = true; return; }
    const hadRun = !!cache[runKey];
    delete cache[runKey];
    // Saving anyway (or it's been a while): move the mark on
    if (hadRun || changed || now - cache[mark] >= MARK_EVERY) { cache[mark] = run.start; changed = true; }
  };

  try {
    // 1. New since last time
    await forward('checkout/sessions', 'fwd', SESSION_OVERLAP, sessionParams, addSessions);
    if (calls < budget) await forward('refunds', 'rfwd', REFUND_OVERLAP, () => new URLSearchParams({ limit: '100' }), addRefunds);

    // 2. Older history
    if (backfill && !cache.back.done) {
      await walk('checkout/sessions', sessionParams(), cache.back.cursor, addSessions, (after) => {
        if (after) cache.back.cursor = after; else cache.back.done = true;
        changed = true;
      });
    }
    if (backfill && !cache.rback.done) {
      await walk('refunds', new URLSearchParams({ limit: '100' }), cache.rback.cursor, addRefunds, (after) => {
        if (after) cache.rback.cursor = after; else cache.rback.done = true;
        changed = true;
      });
    }
  } catch (err) {
    console.error('admin-insights: Stripe sync stopped', err);
    error = String(err.message || err);
    // Stripe doesn't know a place we saved (say, after a change of Stripe account): those
    // lists start again next time rather than getting stuck
    if (err.status === 400 || err.status === 404) {
      delete cache.fwdRun; delete cache.rfwdRun;
      if (cache.back.cursor) cache.back = { done: false, cursor: null };
      if (cache.rback.cursor) cache.rback = { done: false, cursor: null };
      changed = true;
    }
  }

  const more = !error && backfill && !!(cache.fwdRun || cache.rfwdRun || !cache.back.done || !cache.rback.done);
  return { cache, changed, more, connected: true, error };
}
