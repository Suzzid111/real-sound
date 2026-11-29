// api/t.js — email open / click tracking (see trackedNotice in _lib.js).
// /api/t?o=<code>          -> invisible 1x1 picture, records "opened"
// /api/t?c=<code>&u=<link> -> records "clicked", then sends them on to the link
import { redis } from './_lib.js';

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const SITE = 'https://realholisticnetwork.com';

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
  if (q.c) {
    try { await mark(String(q.c), 'click'); } catch (e) {}
    // only ever send people to our own site (never anywhere else)
    let u = String(q.u || '');
    if (!(u === SITE || u.startsWith(SITE + '/') || u.startsWith(SITE + '?') || u.startsWith('https://www.realholisticnetwork.com'))) u = SITE;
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
