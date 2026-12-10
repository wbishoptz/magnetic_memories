// functions/api/_insights.js
// Sales history and customer profiles for the admin dashboard (frontend/dashboard.html).
// These are plain helpers with no KV or fetch, so they can be tested on their own;
// the route that loads the data is admin-insights.js.
//
// Where the numbers come from:
//  - Orders in ORDERS_KV (order:<id>) say what was bought, by whom and how it was delivered.
//    Paid orders are saved with a 30-day expiry (webhook.js) unless they are updated later,
//    so every sold order is also kept in a small archive (insights:archive) that never expires.
//  - Stripe's completed checkouts (cached in insights:stripe) say exactly what was charged,
//    and fill in older sales whose order has gone from KV. Refunds made in Stripe are taken off.
//  - Gift vouchers (voucher:<CODE>) say how much of a voucher each checkout used.
// Money is whole pence everywhere in here.

import {
  VOUCHERS, PROMO_CODES, shopPrice,
  ORNAMENT_DESIGNS, SANTA_LETTER_DESIGNS, SANTA_BAUBLES,
  BAUBLE_CARD_COLOURS, BAUBLE_CARD_CARDS, MAGNET_CARD_DESIGNS,
  COLOUR_WIPE_DESIGNS, SNAP_IN_COLOURS, SNAP_IN_CARDS,
} from './_shared.js';

// Order statuses that mean "paid" (admin moves paid orders on through the rest)
export const SOLD_STATUSES = ['paid', 'printing', 'shipped', 'completed', 'complete'];
const SOLD = new Set(SOLD_STATUSES);
// Saved but never paid (an order is checkout_created as soon as it's saved)
const UNPAID = new Set(['draft', 'checkout_created', 'abandoned']);

// Percentage sale codes that have ended (so are no longer in PROMO_CODES) but are on old orders
const PAST_PROMOS = { SUN20: 20 };
export function promoPct(code) {
  const c = String(code || '').trim().toUpperCase();
  return PROMO_CODES[c] || PAST_PROMOS[c] || 0;
}

export const DELIVERY_PENCE = { uk: 500, local: 300, collect: 0, none: 0 };
export function deliveryOf(method) {
  if (method === 'GB') return 'uk';
  if (method === 'GI_DELIVER') return 'local';
  return 'collect';
}

// ─── Small helpers ──────────────────────────────────────────────────────────

const toPence = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0; };
const int = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : 0; };
const text = (v, max = 120) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const whole = (v) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && n > 0 ? n : 1; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const capital = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
// A colour or style picked on a product page: a few plain words, nothing typed at length
const choice = (v, max = 24) => { const t = text(v, max + 1); return t.length <= max && /^[A-Za-z][A-Za-z0-9 &'-]*$/.test(t) ? t : ''; };

// A customer's email as one key (lower case); '' for none, a broken one or a staff event ticket
// (plain addresses only, so it is also safe to put in a mailto: link)
export function emailKey(v) {
  const s = text(v, 254).toLowerCase();
  if (!/^[a-z0-9._+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return '';
  if (s.endsWith('@event.local')) return '';
  return s;
}

// '00000000' is what the staff event page saves when there's no phone
function phoneText(v) {
  const s = text(v, 40);
  return /^0+$/.test(s.replace(/\D/g, '')) ? '' : s;
}

// ISO time from an ISO string or Stripe's unix seconds; null if it isn't a time
export function isoTime(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = typeof v === 'number' ? v * 1000 : Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// Count of each choice, from a fixed list of names (customer-typed text never goes in)
function named(map, key) {
  return typeof key === 'string' && Object.hasOwn(map, key) ? map[key] : null;
}

// ─── What an order is ───────────────────────────────────────────────────────

// One stored order -> { cat, label, qty, pack, opts }
//   cat:   the product group (the dashboard has a name and unit for each)
//   label: short description, e.g. "6 photo magnets"
//   qty:   pieces made (magnets, letters, cards, ...)
//   pack:  the option it was bought as, for "what people choose" (e.g. "6-pack")
//   opts:  the designs / cards picked, one entry per choice, from the shop's own lists only
//   cols:  the colour of each coloured piece (frames, Heart Buddies, keyring bands, snap-in and
//          Santa Cam baubles, bauble cards), for "most popular colours"
export function describeOrder(o) {
  const cols = [];
  const d = describeOrderParts(o, (v) => { if (v) cols.push(v); });
  d.cols = cols;
  return d;
}
function describeOrderParts(o, col) {
  const ps = o.packSize;
  const n = whole(ps);
  const pt = o.productType || 'standard';
  const ev = o.event || null;
  const opts = [];
  const add = (v) => { if (v) opts.push(v); };

  if (typeof ps === 'string' && ps.startsWith('voucher_')) {
    const v = VOUCHERS[ps]?.price ?? (Number(o.voucherValue) || 0);
    return { cat: 'voucher', label: `£${v} gift voucher`, qty: 1, pack: `£${v}`, opts };
  }
  if (o.source === 'guest') {
    const x = Math.max(0, Math.floor(Number(o.extrasCount) || 0));
    return { cat: 'event_extras', label: `${plural(x, 'extra magnet', 'extra magnets')} at an event`, qty: x, pack: plural(x, 'extra', 'extras'), opts };
  }
  if (ev === 'MANUAL') {
    return { cat: 'event_ticket', label: 'Event ticket', qty: n, pack: plural(n, 'magnet', 'magnets'), opts };
  }
  if (ev === 'BINGO') {
    return { cat: 'bingo', label: `Bingo special · ${plural(n, 'magnet', 'magnets')}`, qty: n, pack: plural(n, 'magnet', 'magnets'), opts };
  }
  if (pt === 'flexi') {
    col(choice(o.flexiColor || o.frameColor));
    return { cat: 'heart_buddy', label: 'Heart Buddy', qty: 1, pack: 'Heart Buddy', opts };
  }
  const isFrame = pt === 'frame' || pt === 'frames' || !!o.frameStyle;
  if (isFrame) {
    const style = capital(choice(o.frameStyle)) || 'Photo';
    const size = whole(o.frameSize);
    col(choice(o.frameColor));
    const withMags = o.includeMagnets ? ' with magnets' : '';
    if (ev === 'MOTHERS_DAY') {
      return { cat: 'mothers_day', label: `Mother's Day ${style} frame${withMags}`, qty: 1, pack: `${style} frame`, opts };
    }
    return { cat: 'frames', label: `${style} frame · ${plural(size, 'slot', 'slots')}${withMags}`, qty: 1, pack: `${style} · ${size}`, opts };
  }
  if (ev === 'MOTHERS_DAY') {
    const box = text(o.mothersPackage, 40) || 'box';
    return { cat: 'mothers_day', label: `Mother's Day ${box}`, qty: 1, pack: box, opts };
  }
  if (ev === 'VALENTINES') {
    return { cat: 'valentines', label: `Valentine's box · ${plural(n, 'magnet', 'magnets')}`, qty: n, pack: plural(n, 'magnet', 'magnets'), opts };
  }
  if (pt === 'keyring') {
    const k = Number(ps) === 2 ? 2 : 1;
    const bands = Array.isArray(o.bandColors) ? o.bandColors.slice(0, k) : (o.bandColor ? [o.bandColor] : []);
    for (const b of bands) col(capital(choice(b)));
    return { cat: 'keyrings', label: plural(k, 'double-sided keyring', 'double-sided keyrings'), qty: k, pack: plural(k, 'keyring', 'keyrings'), opts };
  }
  if (pt === 'bundle') {
    for (const b of Array.isArray(o.bundleItems) ? o.bundleItems : []) {
      const s = String(b || '').toLowerCase();
      add(s.includes('mirror') ? 'Mirror keyring' : s.includes('open') ? 'Bottle opener' : null);
    }
    return { cat: 'bundle', label: 'Any 2: openers & mirrors', qty: 2, pack: 'Any 2', opts };
  }
  if (pt === 'large_magnet') {
    return { cat: 'large_magnets', label: plural(n, 'large magnet', 'large magnets'), qty: n, pack: `${n}-pack`, opts };
  }
  if (pt === 'ornament') {
    for (const d of Array.isArray(o.ornamentDesigns) ? o.ornamentDesigns : []) add(named(ORNAMENT_DESIGNS, d));
    return { cat: 'ornaments', label: plural(n, 'colour-in ornament', 'colour-in ornaments'), qty: n, pack: `${n}-pack`, opts };
  }
  if (pt === 'santa_letter') {
    for (const l of Array.isArray(o.santaLetters) ? o.santaLetters : []) {
      add(named(SANTA_LETTER_DESIGNS, l?.design));
      add(l?.bauble ? (named(SANTA_BAUBLES, l.bauble) ? 'Santa Cam bauble' : null) : 'Santa Cam magnet');
      if (l?.bauble) col(named(SANTA_BAUBLES, l.bauble));
    }
    return { cat: 'santa_letters', label: plural(n, 'letter from Santa', 'letters from Santa'), qty: n, pack: plural(n, 'letter', 'letters'), opts };
  }
  if (pt === 'bauble_card') {
    for (const b of Array.isArray(o.baubleCards) ? o.baubleCards : []) {
      col(named(BAUBLE_CARD_COLOURS, b?.colour));
      const d = named(BAUBLE_CARD_CARDS, b?.card);
      add(d && `${d} card`);
    }
    return { cat: 'bauble_cards', label: plural(n, 'photo bauble card', 'photo bauble cards'), qty: n, pack: `${n}-pack`, opts };
  }
  if (pt === 'magnet_card') {
    let frames = 0;
    for (const c of Array.isArray(o.magnetCards) ? o.magnetCards : []) {
      add(named(MAGNET_CARD_DESIGNS, c?.card));
      if (c?.orientation === 'portrait' || c?.orientation === 'landscape') add(capital(c.orientation));
      if (c?.frame === true) { frames++; add('With a frame'); }
    }
    const f = frames ? ` + ${plural(frames, 'frame', 'frames')}` : '';
    return { cat: 'magnet_cards', label: `${plural(n, 'Christmas magnet card', 'Christmas magnet cards')}${f}`, qty: n, pack: `${n}-pack`, opts };
  }
  if (pt === 'colour_wipe') {
    for (const d of Array.isArray(o.colourWipeDesigns) ? o.colourWipeDesigns : []) add(named(COLOUR_WIPE_DESIGNS, d));
    return { cat: 'colour_wipe', label: plural(n, 'colour & wipe set', 'colour & wipe sets'), qty: n, pack: plural(n, 'set', 'sets'), opts };
  }
  if (pt === 'snap_in') {
    for (const s of Array.isArray(o.snapIns) ? o.snapIns : []) {
      col(named(SNAP_IN_COLOURS, s?.colour));
      add(s?.card === null ? 'No card' : (named(SNAP_IN_CARDS, s?.card) ? `${SNAP_IN_CARDS[s.card]} card` : null));
    }
    return { cat: 'snap_in', label: plural(n, 'snap-in magnet', 'snap-in magnets'), qty: n, pack: plural(n, 'magnet', 'magnets'), opts };
  }
  if (o.packType === 'big_picture') {
    return { cat: 'photo_magnets', label: `Jigsaw picture · ${plural(n, 'magnet', 'magnets')}`, qty: n, pack: `Jigsaw ${n}`, opts };
  }
  return { cat: 'photo_magnets', label: plural(n, 'photo magnet', 'photo magnets'), qty: n, pack: `${n}-pack`, opts };
}

// One stored order -> a compact row for the dashboard (and the archive), or null.
// kind: 'sale' (paid), 'ticket' (staff event ticket, paid in person: no money here),
//       'unpaid' (saved, never paid), 'skip' (a guest upload with no paid extras, cancelled, ...)
// exp: when KV will delete the order (unix seconds, from KV's list), or null.
export function orderRow(o, exp = null) {
  if (!o || typeof o !== 'object' || typeof o.orderId !== 'string' || !o.orderId) return null;
  const status = o.status === 'complete' ? 'completed' : (text(o.status, 30) || 'unknown');
  const d = describeOrder(o);

  let kind = 'skip';
  if (o.source === 'guest') kind = o.extrasPaid === true ? 'sale' : 'skip';
  else if (o.event === 'MANUAL') kind = SOLD.has(o.status) ? 'ticket' : 'skip';
  else if (SOLD.has(o.status)) kind = 'sale';
  else if (UNPAID.has(o.status)) kind = 'unpaid';

  // List price: what it costs before any gift voucher or sale code
  let list = 0;
  if (d.cat === 'voucher') list = toPence(VOUCHERS[o.packSize]?.price ?? o.voucherValue);
  else if (o.source === 'guest') list = o.extrasPaid === true ? toPence(o.extrasAmount) : 0;
  else if (o.event !== 'MANUAL') {
    // A fully voucher-paid order is saved at £0: work its price out again from the price list
    list = toPence(o.price) || toPence(shopPrice(o));
  }

  const addr = (o.customer && typeof o.customer === 'object' && o.customer.address) || {};
  const sessions = [];
  if (typeof o.stripeSessionId === 'string' && o.stripeSessionId) sessions.push(o.stripeSessionId);
  for (const s of [o.extrasSessionId, ...(Array.isArray(o.extrasSessionIds) ? o.extrasSessionIds : [])]) {
    if (typeof s === 'string' && s && !sessions.includes(s)) sessions.push(s);
  }

  return {
    id: o.orderId,
    kind,
    status,
    ...d,
    list,
    at: isoTime(o.paidAt) || isoTime(o.createdAt),
    created: isoTime(o.createdAt),
    del: d.cat === 'voucher' ? 'none' : deliveryOf(o.shippingMethod),
    voucher: text(o.usedVoucher, 40).toUpperCase(),
    sessions,
    email: emailKey(o.email) || emailKey(o.customer?.email),
    name: text(o.customer?.name, 80),
    phone: phoneText(o.phone),
    city: text(addr.city, 60),
    country: text(addr.country, 2).toUpperCase(),
    ev: text(o.event, 20),
    eventId: text(o.eventId, 80),
    refunded: o.extrasRefunded === true,
    // Saved at £0 because a gift voucher paid for all of it (checkout.js / basket-checkout.js)
    covered: !!o.usedVoucher && Number(o.price) === 0 && d.cat !== 'voucher' && o.source !== 'guest',
    exp: Number.isFinite(Number(exp)) && Number(exp) > 0 ? Number(exp) : null,
  };
}

// Keep the archive in step with KV. Sold orders and event tickets are copied in; a row whose
// order has gone from KV stays only if KV deleted it on its expiry date (the 30-day paid-order
// expiry). One that's gone before then was deleted in admin, so it goes from the archive too.
// -> { rows, changed }
export function mergeArchive(archive, liveRows, liveIds, nowSec, keepIds = new Set()) {
  const old = archive && typeof archive === 'object' && archive.rows && typeof archive.rows === 'object' ? archive.rows : {};
  const rows = {};
  let changed = false;
  for (const [id, row] of Object.entries(old)) {
    if (keepIds.has(id)) { rows[id] = row; continue; } // in KV but couldn't be read: no change
    if (liveIds.has(id)) continue; // KV's own copy decides below
    if (row && row.exp && nowSec >= row.exp - 300) rows[id] = row; // expired: keep its history
    else changed = true; // deleted in admin before it expired
  }
  for (const row of liveRows) {
    if (row.kind !== 'sale' && row.kind !== 'ticket') continue;
    rows[row.id] = row;
    if (!changed && !sameRow(old[row.id], row)) changed = true;
  }
  if (!changed) {
    for (const id of Object.keys(old)) if (!rows[id]) { changed = true; break; } // no longer sold
  }
  return { rows, changed };
}
// Rows hold strings, numbers, booleans, nulls and arrays of strings
function sameRow(a, b) {
  if (!a || typeof a !== 'object') return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) {
    const x = a[k], y = b[k];
    if (x === y) continue;
    if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || x.some((v, i) => v !== y[i])) return false;
  }
  return true;
}

// ─── Stripe ─────────────────────────────────────────────────────────────────

const META_KEYS = ['orderId', 'basketOrderIds', 'usedVoucher', 'voucherDiscount', 'isVoucher', 'voucherValue',
  'guestExtras', 'guestOrderId', 'eventId', 'event'];

// A completed Checkout Session -> the little we keep of it
export function compactSession(s) {
  if (!s || typeof s !== 'object' || typeof s.id !== 'string') return null;
  const cd = s.customer_details || {};
  const ship = s.collected_information?.shipping_details || s.shipping_details || null;
  const addr = (ship && ship.address) || cd.address || {};
  const md = {};
  for (const k of META_KEYS) {
    const v = s.metadata?.[k];
    if (v !== undefined && v !== null && v !== '') md[k] = String(v).slice(0, 1000);
  }
  const lines = Array.isArray(s.line_items?.data) ? s.line_items.data.slice(0, 25) : [];
  return {
    id: s.id,
    t: int(s.created),
    total: int(s.amount_total),
    ship: int(s.total_details?.amount_shipping ?? s.shipping_cost?.amount_total),
    cur: text(s.currency, 3).toLowerCase() || 'gbp',
    ps: text(s.payment_status, 30),
    pi: typeof s.payment_intent === 'string' ? s.payment_intent : text(s.payment_intent?.id, 80),
    email: emailKey(cd.email) || emailKey(s.customer_email),
    name: text(cd.name || ship?.name, 80),
    phone: phoneText(cd.phone),
    city: text(addr.city, 60),
    country: text(addr.country, 2).toUpperCase(),
    md,
    li: lines.map(l => [text(l.description || l.price?.product?.name, 120), int(l.amount_total), whole(l.quantity)]),
  };
}

export function compactRefund(r) {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string') return null;
  return {
    id: r.id,
    t: int(r.created),
    amount: int(r.amount),
    pi: typeof r.payment_intent === 'string' ? r.payment_intent : text(r.payment_intent?.id, 80),
    status: text(r.status, 20),
  };
}

// A Stripe line item's name -> product group and how many pieces (for sales whose order is gone)
export function describeLine(name, md = {}) {
  const s = String(name || '');
  const num = (() => {
    const m = s.match(/\((\d+) magnets\)/i) || s.match(/^(?:Order #\d+ - )?(\d+)\s/);
    return m ? whole(m[1]) : 1;
  })();
  // Frames and Heart Buddies name their colour on Stripe: "Bohemian Frame (Olive)"
  const colour = (/^(?!.*message frame).*(?:frame|heart buddy)\s*\(([A-Za-z][A-Za-z '&-]{0,23})\)\s*$/i.exec(s) || [])[1] || '';
  const r = (cat, qty = num) => ({ cat, label: s || 'Stripe payment', qty, pack: '', opts: [], cols: colour && (cat === 'frames' || cat === 'heart_buddy' || cat === 'mothers_day') ? [colour] : [] });
  if (md.guestExtras === 'true') return r('event_extras');
  if (md.isVoucher === 'true' || /gift voucher/i.test(s)) return r('voucher', 1);
  if (/large photo magnets/i.test(s)) return r('large_magnets');
  if (/jigsaw picture|custom photo magnets/i.test(s)) return r('photo_magnets');
  if (/colour-in ornament/i.test(s)) return r('ornaments');
  if (/letters? from santa/i.test(s)) return r('santa_letters');
  if (/bauble card/i.test(s)) return r('bauble_cards');
  if (/magnet card/i.test(s)) return r('magnet_cards');
  if (/colour (&|and) wipe/i.test(s)) return r('colour_wipe');
  if (/snap-in/i.test(s)) return r('snap_in');
  if (/keyring/i.test(s) && !/any 2|bundle/i.test(s)) return r('keyrings');
  if (/any 2|bundle|bottle opener/i.test(s)) return r('bundle', 2);
  if (/heart buddy/i.test(s)) return r('heart_buddy', 1);
  if (/mother'?s day/i.test(s)) return r('mothers_day', 1);
  if (/valentine/i.test(s)) return r('valentines');
  if (/bingo/i.test(s)) return r('bingo');
  if (/frame/i.test(s)) return r('frames', 1);
  return r('other');
}

// ─── Gift vouchers ──────────────────────────────────────────────────────────

// voucher records -> what each checkout used ({ bySession, byOrder } in pence) and a
// code-free list for the dashboard ({ value, balance, created, by })
export function voucherIndex(records) {
  const bySession = new Map();
  const byOrder = new Map();
  const list = [];
  for (const v of records) {
    if (!v || typeof v !== 'object') continue;
    const value = toPence(v.value);
    const balance = v.redeemed ? 0 : (typeof v.balance === 'number' ? Math.max(0, Math.round(v.balance * 100)) : value);
    list.push({ value, balance, created: isoTime(v.createdAt), by: emailKey(v.purchasedBy) });
    for (const r of Array.isArray(v.redemptions) ? v.redemptions : []) {
      if (!r || typeof r !== 'object') continue;
      const amount = r.amount === null || r.amount === undefined ? null : toPence(r.amount);
      if (amount === null) continue; // old checkout that spent "the whole balance": Stripe's total covers it
      if (typeof r.sessionId === 'string' && r.sessionId) bySession.set(r.sessionId, (bySession.get(r.sessionId) || 0) + amount);
      else if (typeof r.orderId === 'string' && r.orderId) byOrder.set(r.orderId, (byOrder.get(r.orderId) || 0) + amount);
    }
  }
  return { bySession, byOrder, list };
}

// ─── Sales ──────────────────────────────────────────────────────────────────

// Split `amount` over items in proportion to `weights` (whole pence, adds up exactly)
// Splits whole pence in proportion to the weights. The parts always add up to `amount`
// and are never negative when it isn't (largest remainders get the spare pennies).
export function share(amount, weights) {
  if (!weights.length) return [];
  if (amount < 0) return share(-amount, weights).map(v => (v ? -v : 0));
  const w = weights.map(x => (Number.isFinite(x) && x > 0 ? x : 0));
  let total = w.reduce((a, b) => a + b, 0);
  if (total <= 0) { w.fill(1); total = w.length; }
  const exact = w.map(x => (amount * x) / total);
  const parts = exact.map(Math.floor);
  let spare = amount - parts.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => [x - parts[i], i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (let k = 0; spare > 0; k = (k + 1) % order.length, spare--) parts[order[k][1]]++;
  return parts;
}

const paidSession = (s) => s && (s.ps === 'paid' || s.ps === 'no_payment_required');

// Rows (orders) + Stripe sessions + refunds + vouchers -> one entry per checkout:
// {
//   id, at, email, name, phone, city, country, eventId,
//   items: [{ id, cat, label, qty, pack, opts, list, net, status }],
//   del: 'collect'|'local'|'uk'|'none', shipP, voucherP, promoP, total, refundP,
//   exact: true when the total is Stripe's own, src: 'site'|'stripe'|'both'
// }
// total = what the customer paid (delivery included, after gift vouchers / sale codes);
// each item's net is its share of that, delivery left out.
export function buildSales({ rows, sessions, refunds, vouchers }) {
  const vIdx = vouchers || { bySession: new Map(), byOrder: new Map() };
  const byId = new Map(rows.map(r => [r.id, r]));
  const paid = sessions.filter(paidSession).sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : 1));
  const sessionById = new Map(paid.map(s => [s.id, s]));

  // Which paid checkout each order belongs to (the first one that names it)
  const orderSession = new Map();
  const claim = (oid, sid) => { if (oid && !orderSession.has(oid)) orderSession.set(oid, sid); };
  for (const s of paid) {
    claim(s.md.orderId, s.id);
    claim(s.md.guestOrderId, s.id);
    for (const b of String(s.md.basketOrderIds || '').split(',')) claim(b.trim(), s.id);
  }

  // Refunds per payment
  const refundByPi = new Map();
  for (const r of refunds || []) {
    if (!r || !r.pi || (r.status !== 'succeeded' && r.status !== 'pending')) continue;
    refundByPi.set(r.pi, (refundByPi.get(r.pi) || 0) + Math.max(0, r.amount));
  }

  // Group the orders into checkouts
  const groups = new Map(); // key -> { session, rows: [] }
  const group = (key, session) => {
    if (!groups.has(key)) groups.set(key, { session, rows: [] });
    return groups.get(key);
  };
  for (const r of rows) {
    let sid = orderSession.get(r.id) || null;
    if (!sid) sid = r.sessions.find(id => sessionById.has(id)) || null;
    // An unpaid order that Stripe says was paid (the webhook never got through) is a sale too
    if (r.kind !== 'sale' && !(r.kind === 'unpaid' && sid)) continue;
    if (sid) { group(sid, sessionById.get(sid)).rows.push(r); continue; }
    // Stripe's copy isn't here (yet): the checkout the order was paid with still groups a basket
    if (r.sessions.length) { group(r.sessions[0], null).rows.push(r); continue; }
    // Paid without Stripe (a gift voucher covered all of it): a basket like that is saved
    // within a moment, with the same voucher, so those go together
    if (r.voucher) {
      const ms = Date.parse(r.at || '') || 0;
      group(`v:${r.voucher}:${r.email}:${Math.floor(ms / 10000)}`, null).rows.push(r);
      continue;
    }
    group(`o:${r.id}`, null).rows.push(r);
  }
  // Stripe checkouts with no order left in KV (or the archive)
  for (const s of paid) {
    if (!groups.has(s.id)) groups.set(s.id, { session: s, rows: [] });
  }

  const sales = [];
  for (const [key, g] of groups) {
    const s = g.session || null;
    let items;
    if (g.rows.length) {
      // Basket order as it was charged
      const order = String(s?.md.basketOrderIds || '').split(',').map(x => x.trim());
      const pos = (id) => { const i = order.indexOf(id); return i < 0 ? 999 : i; };
      const rs = [...g.rows].sort((a, b) => pos(a.id) - pos(b.id));
      items = rs.map(r => ({
        id: r.id, cat: r.cat, label: r.label, qty: r.qty, pack: r.pack, opts: r.opts, cols: Array.isArray(r.cols) ? r.cols : [],
        list: r.list, net: 0, status: r.kind === 'unpaid' ? 'paid' : r.status,
      }));
    } else {
      items = s.li.length
        ? s.li.map(([name, amount, qty]) => {
          const d = describeLine(name, s.md);
          const cols = d.cols.length ? Array.from({ length: Math.max(1, Math.min(25, qty)) }, () => d.cols[0]) : [];
          return { id: null, cat: d.cat, label: d.label, qty: d.cat === 'voucher' ? qty : d.qty * qty, pack: '', opts: [], cols, list: Math.max(0, amount), net: 0, status: null };
        })
        : [{ id: null, ...describeLine('', s.md), list: Math.max(0, s.total - s.ship), net: 0, status: null }];
    }
    const listSum = items.reduce((a, i) => a + i.list, 0);
    const rowsAll = g.rows;
    const first = rowsAll[0] || null;
    const voucherCode = rowsAll.find(r => r.voucher)?.voucher || text(s?.md.usedVoucher, 40).toUpperCase();
    const pct = promoPct(voucherCode);
    const onlyVouchers = items.every(i => i.cat === 'voucher');

    // Delivery
    let del;
    if (onlyVouchers) del = 'none';
    else if (s && s.ship === 500) del = 'uk';
    else if (s && s.ship === 300) del = 'local';
    else if (first) del = rowsAll.find(r => r.del !== 'none')?.del || 'collect';
    else del = s && s.ship > 0 ? 'uk' : 'collect';
    const shipP = s ? Math.max(0, s.ship) : DELIVERY_PENCE[del] || 0;

    // Gift voucher used and sale-code discount
    let voucherP = 0;
    if (s && s.md.voucherDiscount !== undefined) voucherP = toPence(s.md.voucherDiscount);
    else if (s && vIdx.bySession.has(s.id)) voucherP = vIdx.bySession.get(s.id);
    else if (!s) voucherP = (vIdx.bySession.get(key) || 0) + rowsAll.reduce((a, r) => a + (vIdx.byOrder.get(r.id) || 0), 0);
    let promoP = pct ? items.reduce((a, i) => a + Math.round((i.list * pct) / 100), 0) : 0;

    // Stripe-only sales: Stripe's line amounts are after the voucher, so add it back
    if (!g.rows.length && voucherP > 0) {
      const back = share(voucherP, items.map(i => i.list || 1));
      items.forEach((it, i) => { it.list += back[i]; });
    }
    const listAll = items.reduce((a, i) => a + i.list, 0);

    let total;
    if (s) {
      total = Math.max(0, s.total);
    } else {
      // Paid on the site with no Stripe checkout: a gift voucher covered all of it
      if (rowsAll.length && rowsAll.every(r => r.covered)) voucherP = listAll;
      total = Math.max(0, listAll - voucherP - promoP + shipP);
    }
    // Make the parts add up to what was charged (anything unexplained is a discount)
    const gap = listAll + shipP - total - voucherP - promoP;
    if (gap !== 0) {
      if (gap > 0) promoP += gap;
      else if (voucherP + promoP >= -gap) {
        const fromPromo = Math.min(promoP, -gap);
        promoP -= fromPromo;
        voucherP -= (-gap - fromPromo);
      } else {
        // Charged more than the list prices: the extra goes on the items
        const extra = share(-gap - voucherP - promoP, items.map(i => i.list || 1));
        items.forEach((it, i) => { it.list += extra[i]; });
        voucherP = 0; promoP = 0;
      }
    }
    const nets = share(Math.max(0, total - shipP), items.map(i => i.list));
    items.forEach((it, i) => { it.net = nets[i]; });

    let refundP = s && s.pi ? (refundByPi.get(s.pi) || 0) : 0;
    if (!refundP && rowsAll.some(r => r.refunded)) refundP = total;
    refundP = Math.min(refundP, total);

    const atTimes = rowsAll.map(r => Date.parse(r.at || '')).filter(Number.isFinite);
    const at = atTimes.length ? new Date(Math.min(...atTimes)).toISOString() : isoTime(s?.t);
    if (!at) continue;
    const pickRow = (f) => rowsAll.map(r => r[f]).find(Boolean) || '';

    sales.push({
      id: key,
      at,
      email: pickRow('email') || s?.email || '',
      name: s?.name || pickRow('name'),
      phone: pickRow('phone') || s?.phone || '',
      city: s?.city || pickRow('city'),
      country: s?.country || pickRow('country'),
      eventId: pickRow('eventId') || text(s?.md.eventId, 80),
      items,
      del,
      shipP,
      voucherP,
      promoP,
      total,
      refundP,
      exact: !!s,
      src: s && g.rows.length ? 'both' : s ? 'stripe' : 'site',
    });
  }
  sales.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  return sales;
}

// ─── Orders taken by hand ───────────────────────────────────────────────────
// Walter keeps a spreadsheet of orders taken outside the website (Instagram, in person). The
// dashboard reads it in the browser and sends its rows here; they are kept in their own KV key
// (insights:manual), never as orders, so admin, printing, emails and Stripe never see them.
// Each upload replaces the last one. Rows are turned into sales each time the dashboard loads.

export const MANUAL_MAX_ROWS = 2000;
const MANUAL_MAX_PENCE = 1000000; // £10,000 on one row
const MANUAL_MAX_COLOURS = 100;   // colours counted on one row

// A name as one key: lower case, letters, digits, & ' and single spaces
export function nameKey(v) {
  return text(v, 80).normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
    .replace(/[^\p{L}\p{N}&' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

const isDay = (v) => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(v + 'T00:00:00Z');
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v && v >= '2015-01-01';
};

const TOTAL_ROW = /^(grand\s+)?(sub\s*-?\s*)?totals?\b/i;

// One row as the browser sent it -> a clean row, or null for a blank one (or a total)
export function cleanManualRow(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  const qty = Number(x.qty);
  const cost = Number(x.cost);
  const row = {
    row: Math.max(0, Math.min(1000000, int(x.row))),
    date: isDay(x.date) ? x.date : '',
    name: text(x.name, 80),
    item: text(x.item, 80),
    qty: Number.isFinite(qty) && qty >= 1 ? Math.min(10000, Math.round(qty)) : 0, // 0: none given
    cost: x.cost !== null && x.cost !== '' && Number.isFinite(cost) && cost >= 0 ? Math.min(MANUAL_MAX_PENCE, Math.round(cost)) : null,
    part: text(x.part, 40),
    colour: text(x.colour, 80),
    sheet: text(x.sheet, 31),
  };
  // A row with only a price is a total, not an order; so is one called "Total"
  if (!row.name && !row.item) return null;
  if (TOTAL_ROW.test(row.name) || TOTAL_ROW.test(row.item)) return null;
  return row;
}

// Colours as the shop names them, so hand-taken and website orders count together
const KNOWN_COLOURS = ['red', 'green', 'blue', 'yellow', 'pink', 'bronze', 'white', 'black', 'purple', 'orange',
  'gold', 'silver', 'grey', 'gray', 'brown', 'cyan', 'tan', 'natural', 'olive', 'white marble', 'sparkle red',
  'sparkle blue', 'sunflower yellow', 'grass green', 'matte white', 'matte black', 'black walnut', 'silky bronze',
  'love red', 'lilac', 'lavender', 'mint', 'teal', 'navy', 'beige', 'cream', 'rose gold', 'rose', 'coral',
  'turquoise', 'maroon', 'burgundy', 'peach', 'ivory', 'clear', 'transparent', 'rainbow', 'copper', 'magenta',
  'violet', 'lime', 'khaki', 'mustard', 'aqua', 'sky blue', 'light blue', 'dark blue', 'baby blue', 'baby pink',
  'hot pink', 'light pink', 'dark green', 'light green', 'glow', 'glitter', 'marble'];
const COLOUR_ALIAS = { 'marble white': 'white marble', marble: 'white marble', 'yelow': 'yellow' };
const LONGEST_FIRST = [...KNOWN_COLOURS, ...Object.keys(COLOUR_ALIAS)].sort((a, b) => b.length - a.length);
function oneEdit(a, b) { // true if a and b differ by one letter added, removed or changed
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) === 1;
}
const titleCase = (s) => s.replace(/\b[a-z]/g, (c) => c.toUpperCase()); // "White Marble", as the shop pages write it
export function colourName(v) {
  let s = text(v, 30).toLowerCase().replace(/[^a-z '&-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length < 3 || s.length > 24) return '';
  if (Object.hasOwn(COLOUR_ALIAS, s)) s = COLOUR_ALIAS[s];
  if (!KNOWN_COLOURS.includes(s) && s.length >= 4) s = KNOWN_COLOURS.find(k => oneEdit(s, k)) || s; // "bronz"
  return titleCase(s);
}

// "bronze" (every piece), "1 x Green 2 x Red", "2 red, 1 green", "red x2 green x1" -> one colour
// per piece. Colours the shop knows are found anywhere in the text; something else is kept as
// typed only when it's a few plain words with no numbers ("lilac"). [] when it can't be read.
export function manualColours(raw, qty) {
  const s = text(raw, 80).toLowerCase().replace(/[×*]/g, 'x');
  if (!s) return [];
  const every = (name) => Array.from({ length: Math.min(MANUAL_MAX_COLOURS, Math.max(1, qty)) }, () => name);
  // Swap each known colour (longest first, whole words only) for a marker: "§3§"
  const names = [];
  let marked = ` ${s} `;
  for (const k of LONGEST_FIRST) {
    const re = new RegExp(`(?<=[^a-z§])${k.replace(/ /g, '\\s+')}(?=[^a-z§])`, 'g');
    marked = marked.replace(re, () => { names.push(titleCase(COLOUR_ALIAS[k] || k)); return ` §${names.length - 1}§ `; });
  }
  if (!names.length) {
    // A typo of a known colour ("bronz"), or a plain colour name the shop doesn't list ("lilac")
    if (/\d/.test(s) || s.split(' ').length > 3) return [];
    const one = colourName(s);
    return one ? every(one) : [];
  }
  // "2 x red", "2 red", "1x blue" count before; "red x2" counts after
  const tokens = marked.match(/§\d+§|\d+x(?![a-z])|\d+[a-z]+|\d+|x|[a-z]+/g) || [];
  const found = [];
  let num = null;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (/^§\d+§$/.test(t)) {
      let n = num;
      if (tokens[i + 1] === 'x' && /^\d+$/.test(tokens[i + 2] || '')) { n = Number(tokens[i + 2]); i += 2; }
      found.push({ name: names[Number(t.slice(1, -1))], n });
      num = null;
    } else if (/^\d+x?$/.test(t)) num = parseInt(t, 10);
    else if (t !== 'x') num = null;
  }
  if (found.every(f => f.n === null)) return found.length === 1 ? every(found[0].name) : found.map(f => f.name).slice(0, MANUAL_MAX_COLOURS);
  const out = [];
  for (const f of found) for (let j = 0; j < (f.n ?? 1) && out.length < MANUAL_MAX_COLOURS; j++) out.push(f.name);
  return out;
}

// What a typed item is: one of the shop's own products where it plainly is one, otherwise a
// product of its own named as typed ("Halloween colouring kit")
const MANUAL_PRODUCTS = [
  [/\bsnap/, 'snap_in'],
  [/\blarge\b.*\bmagnets?\b/, 'large_magnets'],
  [/\b(card magnets?|magnet cards?)\b/, 'magnet_cards'],
  [/\bbauble cards?\b/, 'bauble_cards'],
  [/\bkey ?rings?\b/, 'keyrings'],
  [/\bheart bud/, 'heart_buddy'],
  [/\bletters? from santa\b|\bsanta letters?\b/, 'santa_letters'],
  [/\bcolou?r (and|&) wipe\b|\bchristmas colou?r(ing)? (packs?|sets?)\b/, 'colour_wipe'],
  [/\bcolou?r[- ]in ornaments?\b/, 'ornaments'],
  [/\b(gift )?vouchers?\b/, 'voucher'],
  [/(?<!monster )\bframes?\b/, 'frames'],                       // monster frames are their own thing
  [/\b50\s*mm\b|(?<!round )\bmagnets?\b/, 'photo_magnets'],     // so are round magnets
  // Last, so "birthday magnets" stay magnets: a booked event
  [/\b(wedding|prom|party|christening|communion|birthday|events?)\b/, 'events'],
];
const singular = (w) => (w.length > 3 && /[^s]s$/.test(w) ? w.slice(0, -1) : w);
const tidy = (s) => capital(text(s, 60));
function ownProduct(item) {
  const words = nameKey(item).split(' ').filter(Boolean).map(singular);
  if (!words.length) return null;
  const key = 'h:' + words.join('-').slice(0, 40);
  const last = words[words.length - 1];
  const unit = /^[a-z]{2,}$/.test(last) ? [last, /(s|x|ch|sh)$/.test(last) ? last + 'es' : last + 's'] : ['item', 'items'];
  const k = words.join(' ');
  const emoji = /halloween|pumpkin/.test(k) ? '🎃' : /santa|christmas/.test(k) ? '🎅' : /frame/.test(k) ? '🖼️'
    : /magnet/.test(k) ? '🧲' : /colou?r|kit|pack|craft/.test(k) ? '🖍️' : '📦';
  return { key, cat: { name: tidy(item), unit, emoji } };
}

// One row -> an item for a sale, and its product (for products the shop doesn't list)
function manualItem(r, qty) {
  const k = nameKey(r.item);
  const found = k ? MANUAL_PRODUCTS.find(([re]) => re.test(k)) : null;
  const cols = manualColours(r.colour, qty);
  const label = r.item ? tidy(r.item) : 'Something taken by hand';
  if (found && found[1] === 'events') {
    // A booked event: one booking (the number on the row stays in its name)
    return { item: { id: null, cat: 'events', label: qty > 1 ? `${label} (${qty})` : label, qty: 1, pack: '', opts: [], cols, list: r.cost || 0, net: 0, status: null } };
  }
  const own = found ? null : ownProduct(r.item) || ownProduct('Other');
  return {
    item: { id: null, cat: found ? found[1] : own.key, label: qty > 1 ? `${qty} × ${label}` : label, qty, pack: '', opts: [], cols, list: r.cost || 0, net: 0, status: null },
    own,
  };
}

const dayText = (d) => { const [y, m, dd] = d.split('-'); return `${Number(dd)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]} ${y}`; };

// Clean rows -> { sales, cats, warnings, used }
//   sales: one per person per day (rows with no name are a sale each), shaped like buildSales'
//   cats:  products the shop doesn't list, { key: { name, unit, emoji } }
//   warnings: [{ row, text }] for anything Walter should check
// today: 'YYYY-MM-DD' (rows dated after it are left out)
export function manualSales(rows, today) {
  const warnings = [];
  const warn = (r, t) => { if (warnings.length < 200) warnings.push({ row: r.row, text: t }); };
  const at = (r) => `Row ${r.row}${r.sheet ? ` on “${r.sheet}”` : ''}`;
  let sheet = null;
  const groups = new Map();
  const cats = {};
  let lastDate = '', used = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue;
    if (r.sheet !== sheet) { sheet = r.sheet; lastDate = ''; }
    let date = r.date;
    if (!date) {
      if (!lastDate) { warn(r, `${at(r)} has no date, so it’s been left out.`); continue; }
      date = lastDate;
      warn(r, `${at(r)} has no date, so I’ve used the one above it (${dayText(date)}).`);
    }
    if (date > today) { warn(r, `${at(r)} is dated ${dayText(date)}, which hasn’t happened yet, so it’s been left out.`); continue; }
    lastDate = date;
    const qty = r.qty || 1;
    if (!r.qty) warn(r, `${at(r)} has no quantity, so I’ve counted 1.`);
    if (r.cost === null) warn(r, `${at(r)} has no price, so it counts as £0.`);
    if (!r.item) warn(r, `${at(r)} doesn’t say what was bought.`);
    if (!r.name) warn(r, `${at(r)} has no name, so it counts in your sales but not under a customer.`);
    const { item, own } = manualItem(r, qty);
    if (r.colour && !item.cols.length) warn(r, `I couldn’t read the colour on ${at(r).replace(/^Row/, 'row')} (“${text(r.colour, 30)}”), so it isn’t counted.`);
    else if (r.colour && item.cat !== 'events' && /\d/.test(r.colour) && item.cols.length !== qty) {
      warn(r, `${at(r)} lists ${item.cols.length} colours for ${qty} ${qty === 1 ? 'item' : 'items'}.`);
    }
    if (own && !cats[own.key]) cats[own.key] = own.cat;
    const who = nameKey(r.name);
    const key = who ? `${date}|${who}` : `${date}|#${r.sheet}#${r.row}`;
    let g = groups.get(key);
    if (!g) { g = { date, name: r.name, who, row: r.row, n: groups.size, items: [] }; groups.set(key, g); }
    g.items.push(item);
    used++;
  }
  const sales = [];
  for (const g of groups.values()) {
    const total = g.items.reduce((a, i) => a + i.list, 0);
    g.items.forEach((it) => { it.net = it.list; });
    sales.push({
      id: `m:${g.date}:${g.n}`,
      at: `${g.date}T00:00:00.000Z`, // the day only (01:00 or 02:00 in Gibraltar)
      email: '', name: g.name, phone: '', city: '', country: '', eventId: '',
      ck: g.who ? 'n:' + g.who : '',
      items: g.items,
      del: 'none', shipP: 0, voucherP: 0, promoP: 0, total, refundP: 0,
      exact: true, src: 'manual',
    });
  }
  sales.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id < b.id ? 1 : -1));
  return { sales, cats, warnings, used };
}

// A hand-taken sale belongs to a website customer when its full name (two words or more) is
// the name on exactly one website customer's orders
export function linkByName(siteSales, handSales) {
  const byName = new Map();
  for (const s of siteSales) {
    if (!s.email || !s.name) continue;
    const k = nameKey(s.name);
    if (!k.includes(' ')) continue;
    if (!byName.has(k)) byName.set(k, new Set());
    byName.get(k).add(s.email);
  }
  let linked = 0;
  for (const s of handSales) {
    const k = s.ck ? s.ck.slice(2) : '';
    const emails = k.includes(' ') ? byName.get(k) : null;
    if (emails && emails.size === 1) { s.email = [...emails][0]; linked++; }
  }
  return linked;
}

// What the dashboard shows before an upload is saved
export function manualSummary(m, cats) {
  const people = new Set(m.sales.map(s => s.ck).filter(Boolean));
  const days = m.sales.map(s => s.at.slice(0, 10)).sort();
  const products = new Map();
  for (const s of m.sales) for (const it of s.items) {
    const p = products.get(it.cat) || { cat: it.cat, qty: 0, total: 0 };
    p.qty += it.qty; p.total += it.list; products.set(it.cat, p);
  }
  return {
    orders: m.sales.length,
    customers: people.size,
    total: m.sales.reduce((a, s) => a + s.total, 0),
    from: days[0] || null,
    to: days[days.length - 1] || null,
    rows: m.used,
    products: [...products.values()].sort((a, b) => b.total - a.total),
    cats,
    warnings: m.warnings,
  };
}
