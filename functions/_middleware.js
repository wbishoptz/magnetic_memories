// Sends visitors from the shop's old addresses to the main one, https://magneticmemories.org,
// keeping the page and everything after "?" (so printed QR codes like /guest?t=... still work):
//   magnetic-memories.pages.dev  (old address: business cards, social links, event QR codes)
//   www.magneticmemories.org     (so everyone shops on one address and keeps one basket)
//
// Never redirected, so nothing breaks:
//   /api/...   Stripe's webhook, the reminder and photo clean-up crons, and pages already
//              open on the old address keep working there.
//   the staff pages (admin, dashboard, event): their saved keys, print-sheet marks and Round Lab
//              settings live in the old address's browser storage. Move those across first,
//              then take them out of STAFF_PAGES.
//   anything that isn't a page visit (GET/HEAD).
//   test copies (preview links like abc123.magnetic-memories.pages.dev).
// Browsers remember the redirect for an hour only, so it can be changed or undone if needed.
// Pictures, scripts and other files never reach this code at all (see frontend/_routes.json),
// so they don't count towards Cloudflare's free daily limit.

import { SITE_URL } from './api/_shared.js';

const OLD_HOSTS = new Set(['magnetic-memories.pages.dev', 'www.magneticmemories.org']);
const STAFF_PAGES = /^\/(admin|dashboard|event)(\.html)?$/;

export async function onRequest({ request, next }) {
  const url = new URL(request.url);
  if (
    OLD_HOSTS.has(url.hostname) &&
    (request.method === 'GET' || request.method === 'HEAD') &&
    !url.pathname.startsWith('/api/') &&
    !STAFF_PAGES.test(url.pathname)
  ) {
    return new Response(null, {
      status: 301,
      headers: { Location: SITE_URL + url.pathname + url.search, 'Cache-Control': 'max-age=3600' },
    });
  }
  return next();
}
