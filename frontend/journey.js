// Magnetic Memories: our own visit stats, shown on the admin dashboard. Nothing goes to anyone else.
// It counts pages, where visits come from and the steps people take (photo or option chosen,
// order made, checkout, paid), so we can see where they stop. No cookies, and nothing that
// recognises anyone next time: a random visit number lives in this browser tab only, until
// it closes or sits unused for 30 minutes. It never reads what people type or their photos.
// It stays off when the browser asks not to be tracked, or after "Turn off" on /legal.
(function () {
  'use strict';
  var w = window, d = document, nav = navigator, loc = location;
  if (w.mmJourney) return;
  w.mmJourney = function () {};
  try {
    if (nav.globalPrivacyControl || nav.doNotTrack === '1' || w.doNotTrack === '1') return;
    if (nav.webdriver && !w.mmJourneyTest) return;
    if (/bot|crawl|spider|slurp|headless|lighthouse|preview/i.test(nav.userAgent || '')) return;
  } catch (e) { return; }
  try { if (localStorage.getItem('mm_no_stats') === '1') return; } catch (e) {}

  var URL_ = '/api/journey', MAX_Q = 40, IDLE = 30 * 60000;
  var send0 = w.fetch && w.fetch.bind(w);
  var page = String(loc.pathname || '/').toLowerCase().replace(/\/index(\.html)?$/, '/').replace(/\.html$/, '').slice(0, 60) || '/';
  // The address the page was opened with: some pages tidy ?paid=1 etc. out of it before this runs
  var opened = loc.href, navType = '';
  try { var ne = performance.getEntriesByType('navigation')[0]; if (ne) { opened = ne.name || opened; navType = ne.type || ''; } } catch (e) {}
  function params() { try { return new URL(opened).searchParams; } catch (e) { return new URLSearchParams(loc.search); } }

  // ── This tab's visit ──────────────────────────────────────────────────────
  var st = null, now = Date.now();
  try { st = JSON.parse(sessionStorage.getItem('mm_visit') || 'null'); } catch (e) {}
  if (!st || typeof st.v !== 'string' || !(now - st.t < IDLE)) st = { v: rid(), n: 0 };
  var last = now; // last time something happened or was sent
  function idle() { return Date.now() - last > IDLE; }
  // A tab left alone for 30 minutes starts a new visit, with a new random number
  function renew() { st = { v: rid(), n: 0 }; last = Date.now(); view(); }
  function save() { st.t = Date.now(); try { sessionStorage.setItem('mm_visit', JSON.stringify(st)); } catch (e) {} }
  function rid() {
    var s = '', a = new Uint8Array(12);
    try { crypto.getRandomValues(a); } catch (e) { for (var j = 0; j < 12; j++) a[j] = Math.random() * 256; }
    for (var i = 0; i < 12; i++) s += (a[i] % 36).toString(36);
    return s;
  }

  function send(o) {
    try { if (localStorage.getItem('mm_no_stats') === '1') return; } catch (e) {}
    var body = JSON.stringify(o);
    try { if (nav.sendBeacon && nav.sendBeacon(URL_, body)) return; } catch (e) {}
    try { if (send0) send0(URL_, { method: 'POST', body: body, keepalive: true, credentials: 'omit' }).catch(function () {}); } catch (e) {}
  }

  // Short, tidy text for a button or message: no email addresses, long numbers or prices
  function tidy(s) {
    return String(s == null ? '' : s).replace(/\S+@\S+/g, '…').replace(/\s*\([^)]*\d[^)]*\)/g, '')
      .replace(/\b(https?:\/\/|www\.)\S+|\b[\w-]+(\.[\w-]+)+\/\S*|\b[\w-]+\.(com|net|org|co|uk|io|info|biz|xyz|top|site|online|shop|app|me|ly|gi|ru|cn|link|click)\b\S*/gi, '…').replace(/\b(?=[\w-]*\d)[\w-]{10,}/g, '…')
      .replace(/£\s?\d[\d,.]*|\b\d+p\b/g, ' ').replace(/\d{5,}/g, '…').replace(/\s+/g, ' ').trim().slice(0, 60);
  }

  // ── Events on this page, sent in one go when the page is hidden or left ───
  var q = [], once = {}, counts = {}, shown = d.visibilityState !== 'hidden', since = Date.now(), vis = 0, scroll = 0, loadSent = false;
  function push(name, val, detail) {
    if (idle()) { if (q.length || ups || upFails) flush(); renew(); }
    last = Date.now();
    if (q.length >= MAX_Q) return;
    var e = [name];
    detail = detail ? tidy(detail) : '';
    if (val || detail) e.push(Math.round(+val || 0));
    if (detail) e.push(detail);
    q.push(e);
    if (q.length >= 25) flush(); else arm();
  }
  // Also send while the page is still open, a few seconds after something happens (then less
  // often), because a message sent as a page closes doesn't always arrive
  var tmr = 0, timed = 0, WAITS = [5000, 15000, 30000, 60000, 120000, 240000];
  function arm() {
    if (tmr || timed >= WAITS.length) return;
    tmr = setTimeout(function () { tmr = 0; timed++; if (q.length || ups || upFails) flush(); }, WAITS[timed]);
  }
  function pushOnce(name, detail, max) {
    var k = name + '|' + detail;
    counts[name] = counts[name] || 0;
    if (once[k] || counts[name] >= (max || 15)) return;
    once[k] = 1; counts[name]++;
    push(name, 0, detail);
  }
  function loadMs() {
    try {
      var t = performance.getEntriesByType('navigation')[0];
      var v = t && (t.loadEventEnd || t.domContentLoadedEventEnd);
      return v > 0 ? Math.min(Math.round(v), 120000) : 0;
    } catch (e) { return 0; }
  }
  var ups = 0, upFails = 0, upStatus = 0;
  function flush() {
    if (tmr) { clearTimeout(tmr); tmr = 0; }
    if (shown) { vis += Date.now() - since; since = Date.now(); }
    if (idle() && !q.length && !ups && !upFails) { vis = 0; return; } // nothing since the visit ended
    if (ups) { q.push(['upload', ups]); ups = 0; }
    if (upFails) { q.push(['upload_fail', upFails, String(upStatus)]); upFails = 0; }
    var o = { k: 'e', v: st.v, n: st.n, p: page };
    if (vis >= 1000) o.t = Math.min(vis, 3600000);
    if (scroll) o.s = scroll;
    if (!loadSent) { var l = loadMs(); if (l) { o.l = l; loadSent = true; } }
    if (q.length) o.e = q;
    if (!o.e && !o.t && !o.l) return;
    vis = 0; q = []; last = Date.now();
    save();
    send(o);
  }

  function view() {
    st.n = (st.n || 0) + 1;
    var o = { k: 'v', v: st.v, n: st.n, p: page };
    try { if (nav.maxTouchPoints > 0) o.h = 1; } catch (e) {}
    if (st.n > 1 && st.p) o.f = st.p;
    if (st.n === 1) {
      try {
        if (d.referrer) { var r = new URL(d.referrer); o.r = r.host === loc.host ? '(self)' : r.hostname; }
        var sp = params();
        ['utm_source', 'utm_medium', 'utm_campaign'].forEach(function (k, i) { var v = sp.get(k); if (v) o['us um uc'.split(' ')[i]] = v.slice(0, 40); });
      } catch (e) {}
    }
    st.p = page;
    save();
    send(o);
  }

  // ── What people do ────────────────────────────────────────────────────────
  var CHOICE = '[role=radio],[role=option],[role=checkbox],[role=switch],[aria-pressed],input[type=radio],input[type=checkbox]';
  function label(el) {
    var s = el.getAttribute('data-track') || el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || '';
    if (!s && el.tagName === 'IMG') {
      var src = el.currentSrc || el.src || '';
      s = /^(blob|data):/.test(src) ? 'your photo' : src.split('?')[0].split('/').pop();
    }
    if (!s && el.tagName !== 'IMG') s = el.innerText || el.textContent || '';
    if (!tidy(s) && el.id) s = '#' + el.id;
    return tidy(s) || el.tagName.toLowerCase();
  }
  // For taps on pictures or text: only what the page's own code calls it, never the words shown
  function spot(el) {
    var s = el.getAttribute('data-track') || el.getAttribute('aria-label') || el.getAttribute('alt') || '';
    if (!s && el.tagName === 'IMG') {
      var src = el.currentSrc || el.src || '';
      s = /^(blob|data):/.test(src) ? 'your photo' : src.split('?')[0].split('/').pop();
    }
    if (!tidy(s) && el.id) s = '#' + el.id;
    return tidy(s) || el.tagName.toLowerCase();
  }
  var clicks = [];
  d.addEventListener('click', function (e) {
    try {
      var t = e.target;
      if (!t || !t.closest) return;
      var a = t.closest('a[href]');
      if (a) {
        var m = /^(mailto|tel|sms|whatsapp):/i.exec(a.getAttribute('href') || '');
        if (m) return pushOnce('out', m[1].toLowerCase());
        if (a.hostname && a.hostname !== loc.hostname) return pushOnce('out', a.hostname.replace(/^www\./, ''));
        if (a.pathname === loc.pathname) pushOnce('tap', label(a));
        else flush(); // going to another page of ours: send this page's steps now, while it's open
        return; // a link to another page shows up as that page's visit
      }
      var c = t.closest(CHOICE);
      if (c) return pushOnce('choose', label(c), 25);
      var b = t.closest('button,[role=button],summary,label,select,[data-track]');
      if (b && !b.disabled && b.getAttribute('aria-disabled') !== 'true') return pushOnce('tap', label(b));
      if (b) pushOnce('blocked', label(b), 5); // a greyed-out button, e.g. Next before a photo is chosen
      // Taps that look like they did nothing: a picture or text that isn't a button,
      // or the same spot tapped three times in a row
      var x = e.clientX, y = e.clientY, ts = e.timeStamp || Date.now();
      clicks.push([ts, x, y]);
      if (clicks.length > 3) clicks.shift();
      var what = b || t.closest('img,picture,video,canvas,svg') || t;
      if (clicks.length === 3 && ts - clicks[0][0] < 900 && Math.abs(clicks[0][1] - x) < 30 && Math.abs(clicks[0][2] - y) < 30) {
        clicks = [];
        pushOnce('rage', b ? label(b) : spot(what), 5);
      } else if (!b && /^(IMG|PICTURE|VIDEO|CANVAS)$/.test(what.tagName) && getComputedStyle(what).cursor !== 'pointer') {
        pushOnce('dead', spot(what), 5);
      }
    } catch (er) {}
  }, true);

  d.addEventListener('pointerdown', function (e) {
    try {
      var b = e.target && e.target.closest && e.target.closest('button,[role=button]');
      if (b && (b.disabled || b.getAttribute('aria-disabled') === 'true')) pushOnce('blocked', label(b), 5);
    } catch (er) {}
  }, true);

  function picked(files) {
    if (!files || !files.length) return;
    var kinds = {};
    for (var i = 0; i < files.length; i++) {
      var f = files[i], n = (f.name || '').toLowerCase(), ty = (f.type || '').toLowerCase();
      kinds[/hei[cf]/.test(ty + n) ? 'heic' : /png/.test(ty + n) ? 'png' : /jpe?g/.test(ty + n) ? 'jpg' : 'other'] = 1;
    }
    push('pick', files.length, Object.keys(kinds).sort().join('+'));
  }
  d.addEventListener('change', function (e) {
    var t = e.target;
    if (!t || !t.tagName) return;
    if (t.type === 'file') return picked(t.files);
    if (/^(SELECT|TEXTAREA)$/.test(t.tagName) || (t.tagName === 'INPUT' && !/^(radio|checkbox|button|submit)$/.test(t.type))) {
      pushOnce('choose', t.getAttribute('aria-label') || t.name || t.id || t.type, 25); // which box, never what was typed
    }
  }, true);
  d.addEventListener('drop', function (e) { try { picked(e.dataTransfer && e.dataTransfer.files); } catch (er) {} }, true);

  // The shop's own calls: order made, photos uploaded, checkout opened, voucher tried
  function watch(kind, res) {
    var ok = !!(res && res.ok), status = res ? res.status : 0;
    if (kind === 'upload') { if (ok) ups++; else { upFails++; upStatus = status; } arm(); return; }
    var why = function (cb) {
      if (!res) return cb('no connection');
      try { res.clone().json().then(function (j) { cb(status + ' ' + ((j && j.error) || '')); }, function () { cb(String(status)); }); } catch (er) { cb(String(status)); }
    };
    if (kind === 'order' || kind === 'guest-order') { if (ok) push('order'); else why(function (s) { push('order_fail', 0, s); }); return; }
    if (kind === 'guest-pay' && ok) {
      // the event guest page: either a Stripe link, or nothing to pay
      try {
        res.clone().json().then(function (j) {
          if (j && j.paid === true) { push('paid', 0, 'nothing to pay'); flush(); }
          else if (j && j.url) { push('checkout', 0, 'direct'); st.c = 1; save(); flush(); }
        }, function () {});
      } catch (er) {}
      return;
    }
    if (kind === 'voucher-check') {
      if (!res) return;
      try { res.clone().json().then(function (j) { push('voucher', 0, j && j.valid ? 'ok' : 'not accepted'); }, function () {}); } catch (er) {}
      return;
    }
    if (ok) {
      push('checkout', 0, kind === 'basket-checkout' ? 'basket' : 'direct');
      st.c = 1; save();
      flush(); // the page is about to go to Stripe
    } else why(function (s) { push('checkout_fail', 0, s); });
  }
  if (send0) {
    w.fetch = function (input, init) {
      var p = send0.apply(w, arguments);
      try {
        var url = typeof input === 'string' ? input : (input && input.url) || String(input || '');
        var method = (init && init.method) || (input && input.method) || 'GET';
        var m = /\/api\/(order|upload|checkout|basket-checkout|voucher-check|guest-order|guest-pay)$/.exec(url.split(/[?#]/)[0]);
        if (m && /^post$/i.test(method)) p.then(function (r) { watch(m[1], r); }, function () { watch(m[1], null); });
      } catch (e) {}
      return p;
    };
  }
  // Messages the page pops up (e.g. "We couldn't open that photo")
  var alert0 = w.alert;
  if (alert0) w.alert = function (msg) { try { if (arguments.length) pushOnce('alert', String(msg), 10); } catch (e) {} return alert0.apply(w, arguments); };
  var errs = 0;
  w.addEventListener('error', function (e) {
    try {
      // not other sites' scripts (their errors arrive as just "Script error.")
      if (!e.message || errs >= 3 || /^Script error\.?$/i.test(e.message) || (e.filename && e.filename.indexOf(loc.origin) !== 0)) return;
      errs++;
      push('js_error', 0, e.message + ' @' + (e.filename || '').split('/').pop().split('?')[0] + ':' + (e.lineno || 0));
    } catch (er) {}
  });
  var bk = w.mmBasket;
  if (bk && bk.add) {
    var add0 = bk.add;
    bk.add = function (id, lbl, price) { try { push('basket_add', Math.round((+price || 0) * 100)); } catch (e) {} return add0.apply(this, arguments); };
  }

  var timer = 0;
  function onScroll() {
    timer = 0;
    var h = Math.max(d.documentElement.scrollHeight, d.body ? d.body.scrollHeight : 0);
    var pct = h > 0 ? Math.min(100, Math.round(((w.scrollY || 0) + w.innerHeight) / h * 100)) : 100;
    if (pct > scroll) scroll = pct;
  }
  w.addEventListener('scroll', function () { if (!timer) timer = setTimeout(onScroll, 300); }, { passive: true });

  d.addEventListener('visibilitychange', function () {
    if (d.visibilityState === 'hidden') { flush(); shown = false; }
    else { shown = true; since = Date.now(); if (idle()) renew(); }
  });
  w.addEventListener('pagehide', flush);
  // Back/forward from the browser's memory: the page didn't load again, so count it here
  w.addEventListener('pageshow', function (e) {
    if (e.persisted) {
      try { st = JSON.parse(sessionStorage.getItem('mm_visit') || 'null') || st; } catch (er) {}
      shown = true; since = Date.now(); loadSent = true; q = [];
      if (!(Date.now() - st.t < IDLE)) renew(); else { last = Date.now(); view(); }
    }
  });

  function start() {
    view();
    onScroll();
    // Back from Stripe: ?status=success (or the guest page's &paid=1) means the payment went through
    try {
      var sp = params();
      var paid = sp.get('status') === 'success' || sp.get('paid') === '1';
      var cancel = sp.get('status') === 'cancel' || sp.get('cancelled') === '1';
      if ((paid || cancel) && navType !== 'reload' && navType !== 'back_forward') {
        push(paid ? 'paid' : 'pay_cancel', 0, st.c ? '' : 'new tab');
        if (paid) st.c = 0;
        save();
        flush();
      }
    } catch (e) {}
  }
  w.mmJourney = function (name, val, detail) { if (/^[a-z_]{2,20}$/.test(name)) push(name, val, detail); };
  if (d.prerendering) d.addEventListener('prerenderingchange', start, { once: true });
  else start();
})();
