// api/_waiting.js — booking requests for practitioners who haven't connected Stripe yet.
//
// How it works (Sue's choices, Nov 29, 2026):
//  1. A client can send a request to a practitioner who hasn't connected Stripe.
//     No card is taken. The time slot is held. Status: "needs_stripe".
//  2. The practitioner gets an email right away: "A client is waiting. Connect
//     Stripe within 48 hours to accept."
//  3. When they connect, the client gets a private link to pay (a normal card
//     hold, charged only when the practitioner confirms). Status: "needs_payment".
//     Once the client pays it becomes a normal "pending" request.
//  4. If the practitioner doesn't connect in 48 hours, the request is cancelled.
//     The client is told kindly and, ONLY if there is one, offered up to 3
//     practitioners close by who offer the same kind of service.
// No money ever touches REAL Holistic Network's own account.
import { loadBookings, saveBookings, loadHealers, payAccount, sendNotice, sessionWhen, logNote, releaseSlot, healerSlug, normalizeServices } from './_lib.js';
import { ensureKeys, manageLink, clientWhen, sessionStart, SITE } from './_manage.js';
import { ZIP3 } from './_zip3.js';

export const WAIT_HOURS = 48;
const PAY_DAYS = 5;       // how long the client has to pay once the practitioner is ready
const NEARBY_MILES = 30;  // "close by"

const zipPoint = z => { const c = ZIP3[String(z || '').slice(0, 3)]; return c ? { lat: c[0], lng: c[1] } : null; };
function miles(a, b) {
  const R = 3959, r = x => x * Math.PI / 180;
  const dLat = r(b.lat - a.lat), dLng = r(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Up to 3 practitioners close to the original one who offer the same kind of
// service and CAN take bookings (Stripe connected). Empty list if there's no one.
export function nearbyPractitioners(P, orig) {
  if (!orig) return [];
  const mods = normalizeServices(orig.modalities || []);
  const here = zipPoint(orig.zip);
  const zip3 = String(orig.zip || '').slice(0, 3);
  return P.filter(x => x.id !== orig.id && x.available !== false && payAccount(x))
    .map(x => {
      const shared = normalizeServices(x.modalities || []).filter(m => mods.includes(m)).length;
      if (!shared) return null;
      const there = zipPoint(x.zip);
      let dist = null;
      if (here && there) dist = miles(here, there);
      else if (zip3 && String(x.zip || '').slice(0, 3) === zip3) dist = 0;
      if (dist == null || dist > NEARBY_MILES) return null;
      return { x, dist, shared };
    })
    .filter(Boolean)
    .sort((a, b) => a.dist - b.dist || b.shared - a.shared)
    .slice(0, 3)
    .map(o => o.x);
}

// ---------- emails ----------
export async function tellHealerClientWaiting(h, b) {
  if (!h || !h.email) return;
  await sendNotice(h.email, h.name, `A client is waiting to book you: connect Stripe to accept`,
    `Hi ${h.name},\n\nGood news! ${b.venueName} wants to book a ${b.sessionType || 'session'} with you on ${sessionWhen(b)}.\n\nTo accept it and get paid, please connect Stripe within the next ${WAIT_HOURS} hours. It takes about 10 minutes:\n1. Log in at ${SITE()} (tap "Practitioner Login").\n2. Tap "Connect my bank with Stripe" at the top of your dashboard.\n\nAs soon as you're connected, we'll send ${b.venueName} a secure link to pay, and then you can confirm the session. If Stripe isn't connected within ${WAIT_HOURS} hours, this request will be cancelled.\n\nWhy Stripe? It's the same secure payment system used by Amazon and millions of small businesses, and it's free. It pays you straight to your own bank. REAL Holistic Network never sees your bank or Social Security number.\n\nQuestions? Email us at bookings.realsound@gmail.com.\n\nWith gratitude,\nSue\nFounder, REAL Holistic Network`);
}

async function tellClientPayNow(b) {
  await sendNotice(b.email, b.venueName, `Finish your booking with ${b.practitionerName}`,
    `Good news! ${b.practitionerName} is ready to take your booking for a ${b.sessionType || 'session'} on ${clientWhen(b)}.\n\nPlease finish your booking here: ${manageLink(b)}\n\nYou'll enter your card there. Your card is NOT charged until ${b.practitionerName} confirms the session.\n\nPlease finish within ${PAY_DAYS} days, or the request will close.\n\nWith gratitude,\nREAL Holistic Network`);
}

function suggestionText(list) {
  if (!list.length) return `You're welcome to find another practitioner anytime at ${SITE()}.`;
  return `If you'd like, here ${list.length === 1 ? 'is a practitioner' : 'are practitioners'} close by who offer${list.length === 1 ? 's' : ''} the same kind of session and can be booked right away:\n\n`
    + list.map(x => `• ${x.name}${x.location ? ' (' + x.location + ')' : ''}: ${SITE()}/h/${healerSlug(x)}`).join('\n')
    + `\n\nOr find another practitioner at ${SITE()}.`;
}

// ---------- the regular check (daily cron, page loads, Stripe connections) ----------
// Moves requests forward when a practitioner connects, and closes ones that waited too long.
export async function processWaiting() {
  const B0 = await loadBookings();
  if (!B0.some(b => b.status === 'needs_stripe' || b.status === 'needs_payment')) return 0;
  const P = await loadHealers();
  const now = Date.now();
  let changed = 0;
  const patches = {}; // booking id -> { was, ...new fields } (applied to a fresh copy at the end)
  for (const b0 of B0) {
    if (b0.status !== 'needs_stripe' && b0.status !== 'needs_payment') continue;
    const b = Object.assign({}, b0);
    const was = b0.status;
    const done = () => { patches[b.id] = { was, b }; };
    const h = P.find(x => x.id === b.practitionerId);
    const start = sessionStart(b);
    const startsSoon = start != null && start - now < 2 * 3600000;
    ensureKeys(b);

    if (b.status === 'needs_stripe') {
      if (h && payAccount(h) && !startsSoon) {
        b.status = 'needs_payment'; b.payReadyAt = new Date().toISOString(); b.stripeAccount = payAccount(h);
        await tellClientPayNow(b);
        if (h.email) await sendNotice(h.email, h.name, `Thank you! ${b.venueName} has been asked to pay`, `Hi ${h.name},\n\nYou're connected to Stripe. We just sent ${b.venueName} a link to pay for their ${b.sessionType || 'session'} on ${sessionWhen(b)}. Once they do, you'll get the usual booking request to confirm.\n\nREAL Holistic Network`);
        await logNote(`💳 ${b.practitionerName} connected Stripe, so ${b.venueName} was sent a link to pay`);
        changed++; done();
        continue;
      }
      if (now >= Date.parse(b.waitUntil || 0) || startsSoon) {
        const near = nearbyPractitioners(P, h);
        b.status = 'cancelled'; b.cancelledBy = 'system'; b.cancelReason = 'no_stripe'; b.cancelledAt = new Date().toISOString(); b.wasConfirmed = false; b.refunded = false;
        await releaseSlot(b).catch(() => {});
        await sendNotice(b.email, b.venueName, `About your booking request with ${b.practitionerName}`,
          `Thank you for your booking request. We're sorry, but ${b.practitionerName} wasn't able to finish setting up payments in time, so your request for ${clientWhen(b)} has been cancelled.\n\nYour card was NOT charged. Nothing was ever taken.\n\n${suggestionText(near)}\n\nWith gratitude,\nREAL Holistic Network`);
        if (h && h.email) await sendNotice(h.email, h.name, `You missed a booking: ${b.venueName}`, `Hi ${h.name},\n\nStripe wasn't connected within ${WAIT_HOURS} hours, so ${b.venueName}'s request for ${sessionWhen(b)} was cancelled. They were not charged.\n\nConnect Stripe from your dashboard at ${SITE()} so you never miss the next one. It takes about 10 minutes.\n\nREAL Holistic Network`);
        await logNote(`⌛ ${b.venueName}'s request with ${b.practitionerName} closed: Stripe not connected in ${WAIT_HOURS} hours${near.length ? ` (suggested ${near.map(x => x.name).join(', ')})` : ' (no one nearby to suggest)'}`);
        changed++; done();
      }
      continue;
    }

    // needs_payment: the client never paid
    if (now - Date.parse(b.payReadyAt || 0) > PAY_DAYS * 86400000 || startsSoon) {
      b.status = 'cancelled'; b.cancelledBy = 'system'; b.cancelReason = 'client_never_paid'; b.cancelledAt = new Date().toISOString(); b.wasConfirmed = false; b.refunded = false;
      await releaseSlot(b).catch(() => {});
      await sendNotice(b.email, b.venueName, `Your booking request with ${b.practitionerName} has closed`, `We didn't receive payment for your ${b.sessionType || 'session'} with ${b.practitionerName} on ${clientWhen(b)}, so the request has closed. Your card was NOT charged.\n\nYou're welcome to book again anytime at ${SITE()}.\n\nWith gratitude,\nREAL Holistic Network`);
      if (h && h.email) await sendNotice(h.email, h.name, `Request closed: ${b.venueName}`, `Hi ${h.name},\n\n${b.venueName} didn't finish paying for ${sessionWhen(b)}, so the request closed and that time is open again on your calendar.\n\nREAL Holistic Network`);
      await logNote(`⌛ ${b.venueName}'s request with ${b.practitionerName} closed: client never paid`);
      changed++; done();
    }
  }
  if (changed) {
    // apply to a fresh copy so nothing saved meanwhile (other bookings) is lost
    const B = await loadBookings();
    B.forEach((x, i) => { const pt = patches[x.id]; if (pt && x.status === pt.was) B[i] = pt.b; });
    await saveBookings(B);
  }
  return changed;
}
