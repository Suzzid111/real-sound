// api/_lib.js — shared helpers for the server endpoints.
// Files starting with "_" are not their own web address on Vercel; the other
// api files import from here.
//
// SECURITY MODEL
// - Healer passwords are stored only as salted scrypt hashes, never plain text.
// - Private fields (emails, password hashes, schedule notes, client details)
//   never leave the server except to the signed-in healer they belong to, or
//   to a signed-in admin.
// - All saving happens here on the server, one healer/booking at a time,
//   instead of the browser overwriting the whole database.

import crypto from 'crypto';

const REST_URL = process.env.STORAGE_KV_REST_API_URL || process.env.KV_REST_API_URL;
const REST_TOKEN = process.env.STORAGE_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;

export async function redis(cmd) {
  const r = await fetch(REST_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${REST_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd)
  });
  const data = await r.json();
  if (data.error) throw new Error(data.error);
  return data.result;
}
export async function getJSON(key, dflt) {
  const raw = await redis(['GET', 'rs:' + key]);
  return raw ? JSON.parse(raw) : dflt;
}
export async function setJSON(key, value) {
  await redis(['SET', 'rs:' + key, JSON.stringify(value)]);
}

// ---------- passwords ----------
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
export function checkPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, salt, hash] = stored.split('$');
  const test = crypto.scryptSync(String(pw), salt, 64);
  const real = Buffer.from(hash, 'hex');
  return real.length === test.length && crypto.timingSafeEqual(real, test);
}
export function safeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
export function newToken() { return crypto.randomBytes(24).toString('hex'); }

// ---------- data ----------
// Loads healers. Any old plain-text password is converted to a hash the first
// time this runs, so plain-text passwords disappear from the database.
export async function loadHealers() {
  const P = await getJSON('practitioners', []);
  let changed = false;
  for (const p of P) {
    if (p.password && !p.pwHash) { p.pwHash = hashPassword(p.password); changed = true; }
    if ('password' in p) { delete p.password; changed = true; }
  }
  if (changed) await setJSON('practitioners', P);
  return P;
}
export const saveHealers = P => setJSON('practitioners', P);
export const loadBookings = () => getJSON('bookings', []);
export const saveBookings = B => setJSON('bookings', B);

export function findByEmail(P, email) {
  const e = String(email || '').trim().toLowerCase();
  return e ? P.find(p => String(p.email || '').trim().toLowerCase() === e) : undefined;
}

// Optional private cell number + permission to text. Admin and the healer only:
// never add these to publicHealer. Texts are for bookings/account only, not promotions.
export const TEXT_OK_WORDING = 'Yes, REAL Holistic Network can text me about my bookings and account. Message and data rates may apply. I can say stop anytime.';
export function cleanCell(v) {
  const raw = str(v, 40);
  if (!raw) return { cell: '' };
  let d = raw.replace(/\D/g, '');
  if (!raw.startsWith('+') && d.length === 11 && d[0] === '1') d = d.slice(1);
  if (/[a-z]/i.test(raw) || d.length < 10 || d.length > 15) return { error: 'Please check your cell number (include the area code), or leave it blank' };
  return { cell: raw.startsWith('+') ? '+' + d : d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : '+' + d };
}
export function setCell(p, cell, ok) {
  const changed = cell !== (p.cell || '');
  if (cell) p.cell = cell; else delete p.cell;
  if (cell && ok === true) { if (!p.textOkAt || changed) { p.textOkAt = new Date().toISOString(); p.textOkWording = TEXT_OK_WORDING; } }
  else { delete p.textOkAt; delete p.textOkWording; }
}

// What anyone visiting the site may see about a healer.
export function publicHealer(p) {
  return {
    id: p.id, name: p.name, location: p.location, zip: p.zip, avatar: p.avatar, bio: displayText(p.bio),
    instruments: p.instruments || [], venueTypes: p.venueTypes || [], modalities: normalizeServices(p.modalities),
    rate: p.rate, sessionTypes: (p.sessionTypes || []).map(tierView).map(t => Object.assign(t, { name: displayText(t.name), details: displayText(t.details) })), calendlyUrl: p.calendlyUrl || '',
    available: !!p.available,
    // questions the healer asks new clients when they book (never the video link)
    intakeQuestions: Array.isArray(p.intakeQuestions) ? p.intakeQuestions : [],
    intakeFor: Array.isArray(p.intakeFor) ? p.intakeFor : [],
    photo: p.photoV ? '/api/photo?id=' + encodeURIComponent(p.id) + '&v=' + p.photoV : '',
    availability: p.availability || null,
    // Stripe account id (not secret: the card form needs it to pay the healer directly)
    payAcct: payAccount(p) || '',
    // only the busy times, never the healer's private notes
    schedule: (p.schedule || []).map(s => ({ date: s.date, time: s.time || '', end: s.end || '' }))
  };
}
// What the signed-in healer sees about themselves (everything but the hash).
export function selfHealer(p) {
  const { pwHash, ...rest } = p;
  rest.payStatus = Object.assign({ mode: stripeMode() }, connectOf(p) || {});
  rest.modalities = normalizeServices(p.modalities);
  rest.sessionTypes = (p.sessionTypes || []).map(tierView);
  return rest;
}
// What anyone may see about bookings: only that a time is taken.
export function publicBooking(b) {
  return { practitionerId: b.practitionerId, status: b.status, date: b.date, time: b.time || '', startUTC: b.startUTC || null, durationMin: b.durationMin || null };
}

// ---------- sessions ----------
const SESSION_SECONDS = 60 * 60 * 24 * 14;
export async function createSession(data) {
  const token = newToken();
  await redis(['SET', 'rs:sess:' + token, JSON.stringify(data), 'EX', SESSION_SECONDS]);
  return token;
}
export async function getSession(req) {
  const h = req.headers.authorization || req.headers.Authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const raw = await redis(['GET', 'rs:sess:' + token]);
  return raw ? Object.assign(JSON.parse(raw), { token }) : null;
}
export async function endSession(token) { if (token) await redis(['DEL', 'rs:sess:' + token]); }

// Simple brute-force protection: max `limit` tries per key per 15 minutes.
export async function tooManyTries(key, limit) {
  const k = 'rs:rl:' + key;
  const n = await redis(['INCR', k]);
  if (n === 1) await redis(['EXPIRE', k, 900]);
  return n > limit;
}
export function clientIp(req) {
  return String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
}

// ---------- admin activity log ----------
export async function logNote(msg) {
  const notes = await getJSON('adminNotes', []);
  notes.unshift({ msg, ts: new Date().toISOString() });
  await setJSON('adminNotes', notes.slice(0, 50));
}

// ---------- slot reservations (see reserve-slot.js) ----------
export async function releaseSlot(b) {
  if (!b || !b.startUTC || !b.lockId) return;
  // the break after a session was reserved too
  const startMs = Date.parse(b.startUTC), dur = (b.durationMin || 60) + (b.bufferMin || 0);
  const first = Math.floor(startMs / 60000 / 15) * 15, end = Math.ceil((startMs / 60000 + dur) / 15) * 15;
  const keys = [];
  for (let m = first; m < end; m += 15) keys.push(`rs:lock:${b.practitionerId}:${m}`);
  const cur = await redis(['MGET', ...keys]);
  const mine = keys.filter((k, i) => cur[i] === b.lockId);
  if (mine.length) await redis(['DEL', ...mine]);
}

// ---------- email (EmailJS, sent from the server) ----------
// Needs EMAILJS_PRIVATE_KEY and EMAILJS_RESET_TEMPLATE_ID set in Vercel, and
// "Allow EmailJS API for non-browser applications" turned on in EmailJS.
export async function sendEmail(templateId, params) {
  const key = process.env.EMAILJS_PRIVATE_KEY;
  if (!key || !templateId) return false;
  const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      service_id: process.env.EMAILJS_SERVICE_ID || 'service_bl7o2cm',
      template_id: templateId,
      user_id: process.env.EMAILJS_PUBLIC_KEY || '2iDmkgKIVLziQiw1Y',
      accessToken: key,
      template_params: params
    })
  });
  return r.ok;
}

export function siteUrl(req) {
  if (process.env.SITE_URL) return process.env.SITE_URL.replace(/\/$/, '');
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  return host ? `https://${host}` : 'https://realholisticnetwork.com';
}

export function str(v, max = 2000) { return String(v == null ? '' : v).trim().slice(0, max); }
export const LINK_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|co|us|biz|info|me|site|online|shop|store)\b)/i;

// ---------- Learn section content (journals, teachings, resources) ----------
export const loadContent = () => getJSON('content', { journals: [], teachings: [], resources: [], products: [] });

// ---------- Community events posted by healers (approved by the admin) ----------
// Spelling fixes in one practitioner's event (Dec 28, 2026). Saved for good the next time events are saved.
export const loadEvents = async () => {
  const E = await getJSON('events', []);
  for (const x of E) if (x && x.id === 'evmy6j0k1ic12q') {
    x.title = String(x.title || '').replace('Guided Mediation', 'Guided Meditation');
    x.description = String(x.description || '').replace('Lets set', "Let's set").replace(/for 2027\s+Please/, 'for 2027. Please');
  }
  return E;
};
export const saveEvents = E => setJSON('events', E);
export function todayET() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
// What anyone may see: never the sign-up list (names / emails).
export function publicEvent(e) {
  const taken = (e.rsvps || []).reduce((n, r) => n + (r.guests || 1), 0);
  return {
    id: e.id, healerId: e.healerId, healerName: e.healerName, healerAvatar: e.healerAvatar || '',
    title: e.title, date: e.date, start: e.start, end: e.end || '', location: e.location, description: e.description,
    spots: e.spots || 0, spotsLeft: e.spots ? Math.max(0, e.spots - taken) : null, going: taken,
    kind: e.kind || '', cat: e.cat || '', hostKind: e.hostKind || '', paid: !!e.paid, price: e.paid ? (e.price || '') : '', fromShop: !!e.shopId, signupUrl: e.kind === 'partner' ? (e.signupUrl || '') : ''
  };
}
// Checks and cleans an event a healer submits. Returns { error } or { event }.
export function cleanEvent(it) {
  const ev = {
    title: str(it.title, 120), date: str(it.date, 10), start: str(it.start, 5), end: str(it.end, 5),
    location: str(it.location, 200), description: str(it.description, 3000),
    spots: Math.max(0, Math.min(10000, parseInt(it.spots, 10) || 0))
  };
  if (!ev.title || !ev.date || !ev.start || !ev.location) return { error: 'Please fill in the title, date, start time and where it is' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ev.date) || !/^\d\d:\d\d$/.test(ev.start) || (ev.end && !/^\d\d:\d\d$/.test(ev.end))) return { error: 'Please check the date and times' };
  if (ev.end && ev.end <= ev.start) return { error: 'The end time must be after the start time' };
  const today = todayET();
  if (ev.date < today) return { error: 'That date has already passed' };
  const max = new Date(Date.now() + 366 * 86400000).toISOString().slice(0, 10);
  if (ev.date > max) return { error: 'Events can be posted up to one year ahead' };
  if ([ev.title, ev.location, ev.description].some(f => LINK_RE.test(f))) return { error: "Please remove website links. People sign up right here on REAL Holistic Network, and you'll see who's coming in your dashboard." };
  return { event: ev };
}

// ---------- Shop Partner accounts (see shop.js) ----------
export const loadShops = () => getJSON('shops', []);
export const saveShops = S => setJSON('shops', S);

// ---------- Healer photos (small JPEGs kept in the database) ----------
export function cleanPhoto(dataUrl) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
  if (!m) return { error: 'Please choose a photo (JPG or PNG)' };
  if (m[1].length > 400000) return { error: 'That photo is too large. Please try a smaller one.' };
  return { data: m[1] };
}
export async function savePhoto(id, data) { await redis(['SET', 'rs:photo:' + id, data]); }

// ---------- Client reviews (only from real, confirmed bookings) ----------
export const loadReviews = () => getJSON('reviews', []);
export const saveReviews = R => setJSON('reviews', R);
export function reviewStats(R, healerId) {
  const mine = R.filter(r => r.healerId === healerId && !r.hidden);
  const count = mine.length;
  const avg = count ? Math.round((mine.reduce((n, r) => n + r.stars, 0) / count) * 10) / 10 : null;
  const recent = mine.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 6)
    .map(r => ({ name: r.name, stars: r.stars, text: r.text, date: r.createdAt.slice(0, 10) }));
  return { rating: avg, reviewCount: count, recentReviews: recent };
}

// ---------- Profile completeness (search order + healer dashboard checklist) ----------
// Same six checks the healer sees on their dashboard (index.html profileChecks).
export function profileChecks(p) {
  const tiers = Array.isArray(p.sessionTypes) ? p.sessionTypes : [];
  return {
    photo: !!p.photoV,
    bio: String(p.bio || '').trim().length >= 80,
    services: normalizeServices(p.modalities).length > 0,
    prices: tiers.some(t => Number(t.price) > 0),
    location: !!String(p.zip || '').trim() && !!String(p.location || '').trim(),
    stripe: !!payAccount(p)
  };
}
// Search order, like Heallist: complete profiles first, then reviews, then
// sessions completed through RHN. Only this number is public, never the details.
// Each finished profile item (20 pts) outweighs ALL review/booking points
// (max 15), so a brand-new healer with a complete profile is never pushed
// below an established healer with a less complete one. Nobody is hidden.
export function searchRank(p, stats, completed) {
  const done = Object.values(profileChecks(p)).filter(Boolean).length;
  return done * 20 + Math.min((stats && stats.reviewCount) || 0, 5) * 2 + Math.min(completed || 0, 5);
}

// ---------- Shareable healer links: realholisticnetwork.com/h/tricia-4821 ----------
export function healerSlug(p) {
  const base = String(p.name || 'healer').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'healer';
  return base + '-' + String(p.id).slice(-4);
}
export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Emails to clients and healers (one general EmailJS template) ----------
// Template fields: {{to_email}} {{to_name}} {{subject}} {{message}}
// EmailJS's free plan allows only 2 templates, so every email to a client or
// healer goes through ONE template (the "Password Reset" one) that just shows
// {{subject}} and {{{message_html}}}.
export const NOTICE_TEMPLATE = () => process.env.EMAILJS_NOTICE_TEMPLATE_ID || process.env.EMAILJS_RESET_TEMPLATE_ID || 'template_jeavpos';
export function textToHtml(t) {
  return esc(t).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" style="color:#6B4699">$1</a>').replace(/\n/g, '<br>');
}
// The email template shows {{subject}}, which turns / & ' " into codes like
// "&#x2F;" in the subject line. Swap them for look-alike characters first.
export function cleanSubject(s) {
  return String(s || '').replace(/\s+\/\s+/g, ' or ').replace(/\//g, '∕').replace(/&/g, 'and').replace(/'/g, '’').replace(/"/g, '”').replace(/</g, '‹').replace(/>/g, '›').replace(/=/g, '-').replace(/`/g, '’');
}
export async function sendNotice(toEmail, toName, subject, message, html) {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(toEmail || ''))) return false;
  try {
    return await sendEmail(NOTICE_TEMPLATE(), { to_email: toEmail, email: toEmail, to_name: toName || '', name: toName || '', subject: cleanSubject(subject), message, message_html: html || textToHtml(message) });
  } catch (e) { return false; }
}
// ---------- Alerts to the owner (new healer, booking, subscriber, etc.) ----------
// Logs it in the admin "Recent Activity" feed AND emails the owner from the
// server, using the same template as password resets (so it works reliably).
export const OWNER_EMAIL = () => process.env.ALERT_EMAIL || 'bookings.realsound@gmail.com';
export async function alertOwner(summary, details) {
  await logNote(summary);
  const lines = [summary, ''].concat((details || []).filter(Boolean)).concat(['', 'See everything in your admin panel: https://realholisticnetwork.com']);
  return sendNotice(OWNER_EMAIL(), 'Suzzanna', 'REAL Holistic Network: ' + summary.replace(/^\W+\s*/, ''), lines.join('\n'));
}
// ---------- Community Partner welcome + confirm-your-email ----------
// Sent right when a partner signs up (a warm welcome with the confirm button),
// and once more as a friendly reminder if they haven't confirmed after 2 days.
export const PARTNER_CONFIRM_SECONDS = 60 * 60 * 48; // confirm links work for 2 days
export async function sendPartnerConfirm(base, shop, reminder) {
  const token = newToken();
  await redis(['SET', 'rs:shopconfirm:' + token, shop.id, 'EX', PARTNER_CONFIRM_SECONDS]);
  const link = `${base}/api/shop?confirm=${token}`;
  const who = shop.contact || shop.name;
  const intro = reminder
    ? `Just a friendly reminder: your Community Partner sign-up for <strong>${esc(shop.name)}</strong> is almost done. One quick click and you're all set.`
    : `Welcome to REAL Holistic Network, and thank you so much for joining us as a Community Partner! I'm so happy to have <strong>${esc(shop.name)}</strong> with us.`;
  const introText = reminder
    ? `Just a friendly reminder: your Community Partner sign-up for ${shop.name} is almost done. One quick click and you're all set.`
    : `Welcome to REAL Holistic Network, and thank you so much for joining us as a Community Partner! I'm so happy to have ${shop.name} with us.`;
  const html = `<p style="font-size:18px;margin:0 0 16px">Hi ${esc(who)},</p><p style="margin:0 0 16px">${intro}</p><p style="margin:0 0 18px">Please confirm your email by clicking the button below:</p><p style="text-align:center;margin:0 0 22px"><a href="${esc(link)}" style="background:#C9922A;color:#ffffff;text-decoration:none;padding:13px 26px;border-radius:8px;font-weight:bold;display:inline-block">Confirm My Email</a></p><p style="margin:0 0 16px">After that, I'll review and approve your account, usually within a day or two. Once you're approved, you can send me your upcoming events and I'll add them to our free Events Calendar.</p><p style="margin:0 0 18px">Warmly,<br>Sue<br>Founder, REAL Holistic Network</p><p style="font-size:13px;color:#7A6E8A;margin:0 0 12px">This link works for 2 days. If the button doesn't work, copy this link into your browser:<br><a href="${esc(link)}" style="color:#6B4699;word-break:break-all">${esc(link)}</a></p><p style="font-size:13px;color:#7A6E8A;margin:0">If you didn't sign up, you can ignore this email.</p>`;
  const text = `Hi ${who},\n\n${introText}\n\nPlease confirm your email here: ${link} (works for 2 days)\n\nAfter that, I'll review and approve your account, usually within a day or two. Once you're approved, you can send me your upcoming events and I'll add them to our free Events Calendar.\n\nWarmly,\nSue\nFounder, REAL Holistic Network\n\nIf you didn't sign up, you can ignore this email.`;
  const subject = reminder ? 'One quick step to finish your Community Partner sign-up' : 'Welcome to REAL Holistic Network! Please confirm your email';
  return sendNotice(shop.email, who, subject, text, html);
}
// "Tuesday, October 14 at 6:30 PM (Eastern time)" from a booking
export function sessionWhen(b) {
  if (b.startUTC) {
    const tz = b.healerTz || 'America/New_York';
    const d = new Date(b.startUTC);
    const day = d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric' });
    const time = d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
    const zone = { 'America/New_York': 'Eastern', 'America/Chicago': 'Central', 'America/Denver': 'Mountain', 'America/Phoenix': 'Arizona', 'America/Los_Angeles': 'Pacific' }[tz] || tz.replace(/_/g, ' ');
    return `${day} at ${time} (${zone} time)`;
  }
  const day = b.date ? new Date(b.date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }) : 'your chosen date';
  if (!b.time) return day;
  const [h, m] = b.time.split(':').map(Number);
  return `${day} at ${((h % 12) || 12)}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`;
}

// ---------- Stripe Connect (healers get paid straight to their own bank) ----------
// Test ("sandbox") and live accounts are kept apart, so trying things out in
// the sandbox can never mix with real money.
export const stripeMode = () => (String(process.env.STRIPE_SECRET_KEY || '').startsWith('sk_test') ? 'test' : 'live');
export const connectOf = p => ((p && p.connect) || {})[stripeMode()] || null;
// The healer's Stripe account, only once Stripe says it can take card payments.
export const payAccount = p => { const c = connectOf(p); return c && c.id && c.charges ? c.id : null; };
export const PLATFORM_PCT = 15;
export const platformFeeCents = (dollars, pct = PLATFORM_PCT) => Math.round(Math.round(dollars * 100) * pct / 100);

// ---------- "Bring your own clients" (healer referral links) ----------
// A client who first comes to a healer through that healer's own link
// (realholisticnetwork.com/h/<name>) and books them is "the healer's client".
// REAL Holistic Network keeps 0% on that client's bookings with that healer,
// always (Nov 28, 2026 pricing). Clients RHN brings (search, directory, etc.)
// and bookings with any OTHER healer are the normal 15%.
export const REFERRAL_PCT = 0;
export const REFERRAL_MONTHS = 12;
export const REFERRAL_JOIN_BY = () => process.env.REFERRAL_JOIN_BY || '2027-10-15';
const refKey = (healerId, email) => 'refclient:' + healerId + ':' + crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex').slice(0, 32);
export function referralEligible(p) {
  return !!p;
}
// Works out RHN's commission for this client + healer. Returns
// { pct, referral, claim } — claim is the saved record (or a new one to save).
export async function bookingPct(p, email, refHealerId, bookings) {
  const plain = { pct: PLATFORM_PCT, referral: false, claim: null };
  const e = String(email || '').trim().toLowerCase();
  if (!p || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return plain;
  const saved = await getJSON(refKey(p.id, e), null);
  if (saved) return { pct: REFERRAL_PCT, referral: true, claim: saved }; // the healer's own client: never expires
  if (refHealerId !== p.id || !referralEligible(p)) return plain;
  // If this client already booked this healer before WITHOUT the healer's
  // link, REAL Holistic Network found them first, so the normal 15% stays.
  const B = bookings || await loadBookings();
  if (B.some(b => b.practitionerId === p.id && String(b.email || '').trim().toLowerCase() === e && b.status !== 'declined')) return plain;
  const now = new Date(), until = new Date(now); until.setMonth(until.getMonth() + REFERRAL_MONTHS);
  return { pct: REFERRAL_PCT, referral: true, claim: { since: now.toISOString(), until: until.toISOString(), isNew: true } };
}
// Called once the booking is saved: starts the client's 12 months (first booking only).
export async function saveReferralClaim(p, email, claim, bookingId) {
  if (!claim || !claim.isNew) return;
  const key = 'rs:' + refKey(p.id, email);
  // NX: never overwrite an existing claim (keeps the ORIGINAL 12-month window)
  await redis(['SET', key, JSON.stringify({ since: claim.since, until: claim.until, firstBooking: bookingId }), 'NX']);
}

// ---------- Healing services a healer offers (shown on their profile and used by search) ----------
// One official list, so search never shows the same service three different ways.
// Anything a healer typed that clearly means one of these is matched to it.
// Massage therapy is never offered on REAL Holistic Network (it needs a state license).
export const DEFAULT_SERVICES = ['Sound Bath & Gong Bath', 'Reiki & Crystal Healing', 'Breathwork', 'Meditation', 'Creative Art Healing', 'Herbalist', 'Life Coach', 'Astrology & Birth Charts', 'Tarot'];
// The live list is kept in the database so the owner can add services from the admin page.
let SERVICES = DEFAULT_SERVICES.slice();
export const currentServices = () => SERVICES;
// Services that were renamed: old name -> new name (so healers who picked the old one keep it).
// "Art Therapy" is a licensed title in some states, so it is now "Creative Art Healing" (Nov 27, 2026).
const ADDED_SERVICES = ['Pilates Instructor', 'Tai Chi & Qigong', 'Health & Wellness Coach', 'Psychic & Medium', 'Energy Healing', 'Shamanic Healing', 'EFT / Tapping', 'Aromatherapy', 'Spiritual Coach'];
const ADDED_SERVICES_KEY = 'services_added_2026_11_27';
// Dec 1, 2026: Sue asked for Postpartum Doula and Feng Shui (added once; she can remove them from admin).
const ADDED_SERVICES_2 = ['Postpartum Doula', 'Feng Shui'];
const ADDED_SERVICES_KEY_2 = 'services_added_2026_12_01';
// Dec 11, 2026: Sue asked for PEMF (wellness only, no medical claims; added once, removable from admin).
const ADDED_SERVICES_3 = ['PEMF'];
const ADDED_SERVICES_KEY_3 = 'services_added_2026_12_11';
// Dec 27, 2026: Sue asked for the first REAL Holistic Pets services, so pet practitioners can
// sign up now. The separate Pets page comes later. Until someone offers one, visitors don't see
// it (see PET_SERVICES in index.html and servicesIndex in seo.js). Added once, removable from admin.
export const PET_SERVICES = ['Animal Reiki', 'Pet Psychic & Animal Communicator', 'Sound Healing for Pets', 'Pet Loss Support', 'Pet Behavior & Training'];
const ADDED_SERVICES_KEY_4 = 'services_added_2026_12_27';
const RENAMED_SERVICES = { 'art therapy': 'Creative Art Healing' };
const renamedService = m => RENAMED_SERVICES[String(m || '').trim().toLowerCase()] || m;
// The same rename inside text a healer typed (bio, session descriptions). Only what
// visitors SEE changes; the healer's saved text is left exactly as they wrote it.
export function displayText(t) {
  if (!t) return t;
  return String(t)
    .replace(/\bart[\s-]*therapists?\b/gi, m => /s$/i.test(m) ? 'Creative Art Healing practitioners' : 'Creative Art Healing practitioner')
    .replace(/\bart[\s-]*therap(?:y|ies)\b/gi, 'Creative Art Healing');
}
export async function loadServices() {
  const list = await getJSON('services', null);
  SERVICES = Array.isArray(list) && list.length ? list : DEFAULT_SERVICES.slice();
  SERVICES = SERVICES.map(renamedService).filter((x, i, a) => a.findIndex(y => y.toLowerCase() === x.toLowerCase()) === i);
  // One time only: add the services Sue asked for on Nov 27, 2026 (she can still remove them later from admin).
  if (!(await getJSON(ADDED_SERVICES_KEY, null))) {
    for (const x of ADDED_SERVICES) if (!SERVICES.some(y => y.toLowerCase() === x.toLowerCase())) SERVICES.push(x);
    await setJSON('services', SERVICES);
    await setJSON(ADDED_SERVICES_KEY, true);
  }
  if (!(await getJSON(ADDED_SERVICES_KEY_2, null))) {
    for (const x of ADDED_SERVICES_2) if (!SERVICES.some(y => y.toLowerCase() === x.toLowerCase())) SERVICES.push(x);
    await setJSON('services', SERVICES);
    await setJSON(ADDED_SERVICES_KEY_2, true);
  }
  if (!(await getJSON(ADDED_SERVICES_KEY_3, null))) {
    for (const x of ADDED_SERVICES_3) if (!SERVICES.some(y => y.toLowerCase() === x.toLowerCase())) SERVICES.push(x);
    await setJSON('services', SERVICES);
    await setJSON(ADDED_SERVICES_KEY_3, true);
  }
  if (!(await getJSON(ADDED_SERVICES_KEY_4, null))) {
    for (const x of PET_SERVICES) if (!SERVICES.some(y => y.toLowerCase() === x.toLowerCase())) SERVICES.push(x);
    await setJSON('services', SERVICES);
    await setJSON(ADDED_SERVICES_KEY_4, true);
  }
  return SERVICES;
}
export function cleanServiceName(m) {
  const t = str(m, 50).replace(/\s+/g, ' ');
  if (!t) return { error: 'Please type a service name' };
  if (!/^[A-Za-z0-9 &,\/().+-]+$/.test(t)) return { error: 'Please use only letters, numbers, spaces and & , / ( ) - in the name' };
  if (LINK_RE.test(t)) return { error: "Service names can't include website links" };
  if (/massage/i.test(t)) return { error: 'Massage therapy is not offered on REAL Holistic Network' };
  return { name: t };
}
const SERVICE_MATCH = [
  [/astrolog|birth\s*chart|natal/i, 'Astrology & Birth Charts'],
  [/tarot|oracle card/i, 'Tarot'],
  [/reiki|crystal/i, 'Reiki & Crystal Healing'],
  [/sound|gong|singing bowl/i, 'Sound Bath & Gong Bath'],
  [/breath/i, 'Breathwork'],
  [/meditat/i, 'Meditation'],
  [/art\s*therap|creative\s*art|expressive\s*art/i, 'Creative Art Healing'],
  [/pilates/i, 'Pilates Instructor'],
  [/tai\s*chi|qi\s*gong|chi\s*kung/i, 'Tai Chi & Qigong'],
  [/yoga/i, 'Yoga Instructor'],
  [/hypno/i, 'Hypnotherapy'],
  [/postpartum|post-partum/i, 'Postpartum Doula'],
  [/feng\s*shui/i, 'Feng Shui'],
  [/\bpemf\b|electromagnetic/i, 'PEMF'],
  [/psychic|medium/i, 'Psychic & Medium'],
  [/shaman/i, 'Shamanic Healing'],
  [/\beft\b|tapping/i, 'EFT / Tapping'],
  [/aromather|essential\s*oil/i, 'Aromatherapy'],
  [/energy\s*(heal|work)/i, 'Energy Healing'],
  [/ayurved/i, 'Ayurvedic Wellness Coach'],
  [/spiritual\s*coach/i, 'Spiritual Coach'],
  [/health\s*coach|wellness\s*coach/i, 'Health & Wellness Coach'],
  [/herb/i, 'Herbalist'],
  [/coach/i, 'Life Coach']
];
export function officialService(m) {
  const t = renamedService(str(m, 80));
  const exact = SERVICES.find(x => x.toLowerCase() === t.toLowerCase());
  if (exact) return exact;
  const hit = SERVICE_MATCH.find(([re, name]) => re.test(t) && SERVICES.includes(name));
  return hit ? hit[1] : t;
}
export function normalizeServices(list) {
  const out = [];
  // only services on the owner's official list are shown or searchable
  for (const m of (Array.isArray(list) ? list : [])) { const o = officialService(m); if (o && SERVICES.includes(o) && !out.includes(o)) out.push(o); }
  return out;
}
export function cleanServices(list) {
  const raw = (Array.isArray(list) ? list : []).slice(0, 20).map(x => str(x, 60).replace(/\s+/g, ' ')).filter(Boolean);
  for (const m of raw) {
    if (LINK_RE.test(m)) return { error: "Healing services can't include website links" };
    if (/massage/i.test(m)) return { error: 'Massage therapy is not offered on REAL Holistic Network' };
  }
  return { list: normalizeServices(raw).slice(0, 15) };
}

// A session type is tied to one official healing service, plus optional details (like "30 min").
// Older sessions only had a typed name: we work out their service from it where we can.
export function tierView(t) {
  const svc = t.service ? renamedService(t.service) : '';
  let service = svc && SERVICES.includes(svc) ? svc : '';
  if (!service) { const g = officialService(t.name || ''); if (SERVICES.includes(g)) service = g; }
  let details = t.service ? (t.details || '') : (t.name === service ? '' : (t.name || ''));
  if (!t.service && service && details) {
    // "30 min Reiki" -> "30 min", "Tarot Reading" -> "" (the service already says it)
    const m = SERVICE_MATCH.find(([re, name]) => name === service);
    if (m) details = details.replace(new RegExp(m[0].source + '\\w*', 'ig'), ' ').replace(/\b(reading|session)s?\b/ig, ' ').replace(/[\s·,&-]+/g, ' ').trim();
  }
  const delivery = tierDelivery(t);
  return { id: t.id, name: t.name, price: t.price, service, details, delivery, online: delivery === 'online' };
}
// How a session is given: in person, online by video (Zoom), or as an email/recorded reading.
// Older sessions only had online: true/false.
export const DELIVERIES = ['inperson', 'online', 'email'];
export function tierDelivery(t) {
  return t && DELIVERIES.includes(t.delivery) ? t.delivery : (t && t.online ? 'online' : 'inperson');
}
// The questions a client answers for one session. intakeFor[i] lists the session ids
// question i is for; empty or missing means every session (how older questions worked).
export function questionsFor(p, tierId) {
  const qs = Array.isArray(p.intakeQuestions) ? p.intakeQuestions : [];
  const fr = Array.isArray(p.intakeFor) ? p.intakeFor : [];
  return qs.filter((q, i) => !Array.isArray(fr[i]) || !fr[i].length || fr[i].includes(tierId));
}
export function tierName(service, details) { return details ? `${service} · ${details}` : service; }

// ---------- Emails to new healers (welcome + Stripe reminders) ----------
// Sent automatically: the welcome right after sign-up, then (only if Stripe
// still isn't connected) a gentle reminder after 3 days and one more 4 days after that.
// The welcome goes once to healers who joined since Nov 20, 2026; the Stripe
// reminders go to every healer who hasn't connected Stripe, older ones included.
export const NEW_HEALER_EMAILS_SINCE = '2026-11-20';
const STRIPE_SAFE = 'About Stripe: it is the same secure payment system used by Amazon, Shopify and millions of small businesses, and a Stripe account is free. Stripe asks for your ID and bank details because the law requires it to confirm who you are before it can send you money. REAL Holistic Network never sees your full Social Security number or bank account number. Stripe keeps them safe and pays you directly.';
const SIGNOFF = '\n\nQuestions? Email us at bookings.realsound@gmail.com.\n\nWith gratitude,\nSue\nFounder, REAL Holistic Network\nFind. Book. Heal.';
const firstName = p => String(p.name || '').trim().split(/\s+/)[0] || 'there';
function welcomeGuide(p) {
  return `Let's get your profile ready!

1. Complete your practitioner profile

Add a photo, a little about yourself, your services, and your prices. The more complete your profile is, the better your chances of appearing near the top of search results when clients are looking for someone like you.

This is your opportunity to let people get to know you before they ever book a session.

2. Set up your FREE booking calendar

In your dashboard, tap "Booking Hours" and choose the days and times you're available.

Once it's set up, clients can pick an available time and request a session with you through REAL Holistic Network, even while you're sleeping! You just confirm it. You don't need to pay for a separate booking app. It's already included.

3. Connect your calendar

Want to keep all your appointments in one place?

Tap "Get my calendar link" in your dashboard and add it to Google Calendar, your iPhone Calendar, or Outlook. Your RHN bookings will automatically appear there.

If you book clients through other platforms, just remember to keep your Booking Hours updated to avoid double-bookings.

4. Connect Stripe to receive payments

Connecting Stripe allows clients to book and pay you online. Your client's card is secured when they book, helping protect you from no-shows.

Here's how our commission works:

* Clients you bring to RHN through your personal link: You keep 100%.
* Clients who find you through REAL Holistic Network: You keep 85%.

Stripe's processing fee comes out of your share. That fee goes to Stripe, not RHN.

Stripe is a secure payment processor used by businesses around the world. Setting up an account is free, and Stripe verifies your identity and banking information so it can pay you directly. Your sensitive banking information is handled by Stripe, not RHN.

5. Let clients find you online

If you offer Zoom sessions, email readings, or recorded services, be sure to mark them as online.

You'll receive an Online badge, making it easier for clients anywhere in the country to find you.

Your reach doesn't have to stop at your town or ZIP code!

6. Share your events with our community

Do you offer workshops, sound baths, circles, classes, or other events?

You can add them for FREE through the "Events" section of your dashboard. We want RHN to be more than a place to find practitioners. We want it to be a place where people discover the wonderful things happening in holistic communities across the country.

7. Share your personal RHN link!

This is one of the most important things you can do.

Your personal referral link:
https://realholisticnetwork.com/h/${healerSlug(p)}

Share it on Facebook, Instagram, TikTok, Threads, your website, or anywhere your clients connect with you.

When someone books through your personal link, you keep 100% of your booking revenue (minus Stripe's processing fee). That's one of the ways we want to support you in growing your own business.

You can also find a "Find me on REAL Holistic Network" button in your dashboard to add to your website.

A few more things I think you'll love

* Clients can purchase REAL Holistic Network gift certificates and use them with you.
* You can manage your bookings right from your practitioner dashboard.
* Our network is growing, and we're working every day to bring more visibility to holistic practitioners, shops, schools, and events.

`;
}
// Dec 14, 2026: one-time version for practitioners who joined before the new letter (Sue's own wording).
export function healerWelcomeAllEmail(p) {
  return {
    subject: `${firstName(p)}, here's everything your REAL Holistic Network listing includes 💜`,
    text: `Hi ${firstName(p)},

I'm so happy you're part of REAL Holistic Network! 💜

As we're growing our network, I want to make sure every practitioner knows about all the tools and opportunities available to them. You may not have had a chance to explore everything your listing includes, so I wanted to put it all in one place for you.

From your FREE booking calendar to your personal referral link, there are so many ways REAL Holistic Network can help you grow your practice and connect with new clients.

I've put together a little guide below to help you get the most out of your listing.

${welcomeGuide(p)}I hope you'll take a few minutes to explore everything available to you. And if you ever need help, have questions, or have an idea you'd like to share, please email us at bookings.realsound@gmail.com. I'm always happy to hear from you!

You can log in anytime at https://realholisticnetwork.com (tap "Practitioner Login").

Thank you for being part of this growing community. It truly means so much to me.

With gratitude,

Sue Downing
Founder, REAL Holistic Network

My dream is to help practitioners live their dream.

Find. Book. Heal. 💜`
  };
}
// Dec 14, 2026: Sue's own welcome letter (all options explained).
export function healerWelcomeEmail(p) {
  return {
    subject: `Welcome to REAL Holistic Network, ${firstName(p)}! 🌿`,
    text: `Hi ${firstName(p)},

Welcome to REAL Holistic Network! I'm so happy you're here. 💜

I started REAL Holistic Network with a simple dream: to help holistic practitioners build, grow, and sustain businesses doing the work they love. I know how much heart, time, and energy you put into helping others, and I wanted to create a place where you could feel supported, connected, and seen.

You're one of our Founding Practitioners, which means you're part of the very beginning of something special. As a Founding Practitioner, you have no monthly subscription fee for your first year. I'm so grateful you're helping us build this network.

I want to make sure you get the most out of your membership, so here are a few things you can do to get started.

${welcomeGuide(p)}I have a big dream for REAL Holistic Network. I want to see practitioners thriving, connecting with one another, and building businesses that allow them to live the lives they deserve.

And I want you to know that you're not just a name on a directory. You're part of the community we're building.

Thank you for believing in this vision and for being here at the beginning. It truly means so much to me.

Whenever you need us, we're here.

You can log in anytime at:
https://realholisticnetwork.com

Just tap "Practitioner Login."

If you have questions, need help setting things up, or have an idea you'd love to share, please email us at bookings.realsound@gmail.com. I'd love to hear from you.

One more thing: you're invited to our private Facebook group, just for REAL Holistic Network practitioners. It's a place to get to know each other, ask questions, and send clients each other's way. I'll share news and our Zoom meetup details there first.

Join us here: https://www.facebook.com/share/g/1FKBTHCp3D/

Facebook will ask what name your practitioner page is under, so I know it's you. I'll approve you as soon as I see it.

With gratitude and excitement for what's ahead,

Sue Downing
Founder, REAL Holistic Network

My dream is to help practitioners live their dream.

Find. Book. Heal. 💜`
  };
}
export function healerStripeReminderEmail(p, n) {
  return n === 1 ? {
    subject: `${firstName(p)}, one quick step so clients can book you 💳`,
    text: `Hi ${firstName(p)},\n\nThank you again for joining REAL Holistic Network! I noticed your Stripe setup isn't finished yet. Until it is, clients can send you requests, but you can't accept them or get paid. When a client is waiting, you'll only have 48 hours to connect.\n\nIt takes about 10 minutes. Log in at https://realholisticnetwork.com (tap "Practitioner Login") and tap "Connect my bank with Stripe" at the top of your dashboard.\n\n${STRIPE_SAFE}${SIGNOFF}`
  } : {
    subject: `Still here to help you get booked, ${firstName(p)} 🌿`,
    text: `Hi ${firstName(p)},\n\nJust a gentle reminder: your Stripe setup still isn't finished, so you can't accept bookings or get paid yet. If anything about it felt confusing or worrying, just reply or email us at bookings.realsound@gmail.com and we'll help.\n\nWhen you're ready: log in at https://realholisticnetwork.com (tap "Practitioner Login") and tap "Connect my bank with Stripe."\n\n${STRIPE_SAFE}${SIGNOFF}`
  };
}

// ---------- Email open / click tracking (welcome + Stripe reminder emails) ----------
// Each tracked email gets its own code. A tiny invisible picture tells us when it
// was opened, and its links go through /api/t first so we know when one was tapped.
// Note: iPhone Mail can load pictures by itself, so "opened" can show up even when
// nobody read it. Clicks are the number to trust. Records live in rs:mt:<code>.
export const EMAIL_KINDS = { welcome: 'Welcome email', stripe1: 'Stripe reminder 1', stripe2: 'Stripe reminder 2', online: 'Online sessions news', welcome2: 'Welcome letter (sent to all, Dec 2026)' };
// Dec 11, 2026: one-time note to every practitioner about the new online options.
export function healerOnlineNewsEmail(p) {
  return {
    subject: `New: clients anywhere can now find you, ${firstName(p)} 💻`,
    text: `Hi ${firstName(p)},\n\nGood news! REAL Holistic Network now helps clients find practitioners they can book from anywhere.\n\nWhat's new:\n\n• Clients can search "Online (from anywhere)" and see every practitioner who offers online sessions, wherever they live.\n• Each of your sessions can now be marked one of three ways: In person, Online by video (Zoom), or Email or recorded reading.\n• Your booking questions can be set for each session, so clients only answer the questions that fit the session they book.\n• Sessions you offer online show an "Online" badge on your profile.\n\nIf you offer any sessions online, take a minute to mark them:\n1. Log in at https://realholisticnetwork.com\n2. Go to "Your sessions & prices" and choose how each session is given.\n3. For Zoom sessions, add your video link under "Online sessions." Clients get it in their confirmation email.\n\nIf you only work in person, you don't need to change anything.\n\nQuestions? Just email us at bookings.realsound@gmail.com.\n\nWith love,\nSue\nFounder, REAL Holistic Network`
  };
}
export async function trackedNotice(p, kind, subject, text) {
  const t = newToken().slice(0, 24);
  const base = 'https://realholisticnetwork.com';
  const html = textToHtml(text)
    .replace(/href="(https?:\/\/[^"]+)"/g, (m, url) => `href="${base}/api/t?c=${t}&u=${encodeURIComponent(url.replace(/&amp;/g, '&'))}"`)
    + `<img src="${base}/api/t?o=${t}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
  const ok = await sendNotice(p.email, p.name, subject, text, html);
  if (ok) {
    try {
      await redis(['SET', 'rs:mt:' + t, JSON.stringify({ t, healerId: p.id, name: p.name, email: p.email, kind, subject, sentAt: new Date().toISOString(), opens: 0, clicks: 0 })]);
      await redis(['LPUSH', 'rs:mtlist', t]);
      await redis(['LTRIM', 'rs:mtlist', 0, 999]);
    } catch (e) {}
  }
  return ok;
}
export async function loadEmailTracking(limit = 200) {
  const ids = await redis(['LRANGE', 'rs:mtlist', 0, limit - 1]);
  if (!ids || !ids.length) return [];
  const raw = await redis(['MGET', ...ids.map(t => 'rs:mt:' + t)]);
  return raw.map(r => (r ? JSON.parse(r) : null)).filter(Boolean)
    .map(x => Object.assign(x, { kindLabel: EMAIL_KINDS[x.kind] || x.kind }));
}
