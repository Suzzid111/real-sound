// api/t.js — email open / click tracking (see trackedNotice in _lib.js).
// /api/t?o=<code>          -> invisible 1x1 picture, records "opened"
// /api/t?c=<code>&u=<link> -> records "clicked", then sends them on to the link
import { redis, todayET } from './_lib.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const SITE = 'https://realholisticnetwork.com';
// The private practitioners' Facebook group linked in the welcome letter (exact link only).
const FB_GROUP = 'https://www.facebook.com/share/g/1FKBTHCp3D/';

// ---------- Growth tracking (visits, profile views, booking steps) ----------
// /api/t?e=<event>&s=<source>&p=<practitionerId>&pa=<landing path>
// Counts go into one Redis hash per day: rs:stats:YYYY-MM-DD (kept ~13 months).
// No names, emails or IP addresses are stored, only counts.
const EVENTS = ['visit', 'profile', 'review', 'booked', 'request', 'online'];
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|lighthouse|monitor|curl|wget|python|vercel/i;
const clean = (v, n) => String(v || '').toLowerCase().replace(/[^a-z0-9/_.-]/g, '').slice(0, n);
async function countEvent(q, req) {
  const e = clean(q.e, 12);
  if (!EVENTS.includes(e)) return;
  if (BOT.test(String((req.headers || {})['user-agent'] || ''))) return;
  const src = clean(q.s, 30) || 'direct';
  const key = 'rs:stats:' + todayET();
  const cmds = [['HINCRBY', key, e, 1], ['HINCRBY', key, e + '|s|' + src, 1]];
  const pid = clean(q.p, 40);
  if (pid) cmds.push(['HINCRBY', key, e + '|p|' + pid, 1]);
  const pa = clean(q.pa, 60);
  if (e === 'visit' && pa) cmds.push(['HINCRBY', key, 'visit|pa|' + pa, 1]);
  cmds.push(['EXPIRE', key, 400 * 86400]);
  for (const c of cmds) await redis(c);
}

async function mark(code, field) {
  if (!/^[a-f0-9]{24}$/.test(code)) return;
  const key = 'rs:mt:' + code;
  const raw = await redis(['GET', key]);
  if (!raw) return;
  const x = JSON.parse(raw);
  const now = new Date().toISOString();
  if (field === 'click') { x.clicks = (x.clicks || 0) + 1; if (!x.clickedAt) x.clickedAt = now; if (!x.openedAt) x.openedAt = now; }
  else { x.opens = (x.opens || 0) + 1; if (!x.openedAt) x.openedAt = now; }
  await redis(['SET', key, JSON.stringify(x)]);
}

export default async function handler(req, res) {
  const q = req.query || {};
  if (q.e) {
    try { await countEvent(q, req); } catch (e) {}
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 204;
    return res.end();
  }
  if (q.c) {
    try { await mark(String(q.c), 'click'); } catch (e) {}
    // only ever send people to our own site or our own Facebook group (never anywhere else)
    let u = String(q.u || '');
    if (!(u === FB_GROUP || u === SITE || u.startsWith(SITE + '/') || u.startsWith(SITE + '?') || u.startsWith('https://www.realholisticnetwork.com'))) u = SITE;
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 302;
    res.setHeader('Location', u);
    return res.end();
  }
  if (q.o) { try { await mark(String(q.o), 'open'); } catch (e) {} }
  res.setHeader('Content-Type', 'image/gif');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
  return res.end(GIF);
}
