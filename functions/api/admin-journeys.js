// functions/api/admin-journeys.js
// Visit stats for the dashboard's Visitors tab (frontend/dashboard.html). Admin key only, as a
// Bearer header. Nothing here identifies a customer: see _journey.js.
//
//   GET  /api/admin-journeys?from=YYYY-MM-DD&to=YYYY-MM-DD[&pfrom=..&pto=..]
//        -> the summaries for those days (and the days before, to compare). Brings the daily
//           summaries up to date first: today's at most every half hour (10 times a day at
//           most), plus up to two older days not summed yet. { waiting: n } means call again
//           for the rest; todayAt is when today's numbers were last summed (seconds).
//   POST /api/admin-journeys?mail=on|off   -> the Monday email on or off
//   POST /api/admin-journeys?send=1        -> send last week's email now

import { readStats, bringUpToDate, sendWeeklyEmail, keyMatches, ensureSchema, isDay, gibDay, addDays } from './_journey.js';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

export async function onRequest({ request, env }) {
  const auth = request.headers.get('Authorization') || '';
  const key = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  if (!(await keyMatches(key, env.ADMIN_KEY))) return json({ error: 'Unauthorized' }, 401);
  const db = env.EVENTS_DB;
  if (!db) return json({ error: 'The events database (EVENTS_DB) isn’t connected, so visit stats can’t be kept.' }, 500);
  const url = new URL(request.url);
  const today = gibDay();
  try {
    await ensureSchema(db);
    if (request.method === 'POST') {
      const mail = url.searchParams.get('mail');
      if (mail === 'on' || mail === 'off') {
        if (mail === 'off') await db.prepare(`INSERT OR REPLACE INTO mm_meta (k, v) VALUES ('mail:off', 1)`).run();
        else await db.prepare(`DELETE FROM mm_meta WHERE k = 'mail:off'`).run();
        return json({ ok: true, weeklyEmail: mail === 'on' });
      }
      if (url.searchParams.get('send') === '1') {
        await bringUpToDate(db, { today, pastLimit: 2, freshFor: null });
        const r = await sendWeeklyEmail(env, { today, force: true });
        return json({ ok: r.sent, ...r }, r.sent ? 200 : 502);
      }
      return json({ error: 'Not sure what to do.' }, 400);
    }
    if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

    let from = url.searchParams.get('from'), to = url.searchParams.get('to');
    let pfrom = url.searchParams.get('pfrom'), pto = url.searchParams.get('pto');
    if (!isDay(to) || to > today) to = today;
    if (!isDay(from) || from > to) from = addDays(to, -29);
    if (!isDay(pfrom) || !isDay(pto) || pfrom > pto) pfrom = pto = null;
    // Today's numbers are summed again at most every half hour (and only when they're shown),
    // to stay well inside the free plan's daily database limits
    const waiting = await bringUpToDate(db, { today, pastLimit: 2, freshFor: to >= today ? 1800 : null });
    const stats = await readStats(db, from, to, pfrom, pto);
    const at = await db.prepare(`SELECT v FROM mm_meta WHERE k = 'roll:' || ?1`).bind(today).first();
    return json({ ...stats, waiting, today, todayAt: Number(at?.v) || null });
  } catch (e) {
    console.log('admin-journeys failed', e && e.message);
    return json({ error: 'Couldn’t read the visit stats just now.' }, 500);
  }
}
