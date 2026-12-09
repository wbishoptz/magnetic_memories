// functions/api/journey.js
// POST /api/journey: one message from frontend/journey.js (a page view, or what happened on
// a page). Saves a row for the visit stats and answers 204 with nothing in it. Nothing about
// the person is kept: the IP address is only used, in memory, to slow down a flood of messages.
// See _journey.js for what's stored and why.

import { cleanHit, isBot, recordHit, dailyJobs, gibDay } from './_journey.js';

const MAX_BODY = 8192;
// Per-isolate flood guard: at most LIMIT messages per address and browser per WINDOW (memory
// only). Generous, because many phones can share one address (mobile networks, event Wi-Fi).
const LIMIT = 600, WINDOW = 10 * 60000;
let windowStart = 0;
let seen = new Map();

const done = (status = 204) => new Response(null, { status, headers: { 'Cache-Control': 'no-store' } });

function tooMany(ip) {
  const now = Date.now();
  if (now - windowStart > WINDOW || seen.size > 20000) { seen = new Map(); windowStart = now; }
  const c = (seen.get(ip) || 0) + 1;
  seen.set(ip, c);
  return c > LIMIT;
}

export async function onRequest({ request, env, waitUntil }) {
  if (request.method !== 'POST') return done(405);
  if (!env.EVENTS_DB) return done();
  const ua = request.headers.get('User-Agent') || '';
  if (isBot(ua)) return done();
  // Only from the shop's own pages
  const host = new URL(request.url).host;
  const origin = request.headers.get('Origin');
  if (origin) { try { if (new URL(origin).host !== host) return done(403); } catch { return done(403); } }
  if (tooMany((request.headers.get('CF-Connecting-IP') || 'local') + ua.slice(0, 120))) return done(429);

  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > MAX_BODY) return done(413);
  let body;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return done(413);
    body = JSON.parse(text);
  } catch { return done(400); }

  const now = Date.now();
  const row = cleanHit(body, { ua, country: request.cf?.country || '', now });
  if (!row) return done();
  try {
    const { newDay } = await recordHit(env.EVENTS_DB, row);
    if (newDay) waitUntil(dailyJobs(env, gibDay(now)));
  } catch (e) {
    console.log('journey: could not save', e && e.message);
  }
  return done();
}
