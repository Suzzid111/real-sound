// api/create-payment-intent.js
// Puts a HOLD on the client's card for a booking (manual capture). The card is
// only charged later, when the healer accepts.
//
// The price always comes from the healer's saved session types, never from the
// browser. If the healer has connected Stripe, the payment goes straight to
// their Stripe account and REAL Holistic Network's 15% is taken automatically
// (a "direct charge" with an application fee) — or 10% when the healer brought
// this client with their own link (see bookingPct in _lib.js).
//
// Gift certificate codes (giftCodes) pay first; the card is only for the rest.
// If the codes cover everything, no card is needed (noCard: true).
import { loadHealers, loadBookings, getJSON, str, tooManyTries, clientIp, payAccount, platformFeeCents, bookingPct, safeEqual } from './_lib.js';
import { stripe } from './_bookings.js';
import { planGifts } from './_gifts.js';

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });
  try {
    if (await tooManyTries('pi:' + clientIp(req), 30)) return res.status(429).json({ error: 'Too many tries. Please wait a few minutes.' });
    const b = req.body || {};
    const P = await loadHealers();
    // Paying for a request that waited on the practitioner's Stripe setup (private link from the email).
    if (b.bookingCode) {
      const m = /^(b\d+)\.([a-f0-9]{24})$/.exec(String(b.bookingCode));
      const bk = m && (await loadBookings()).find(x => x.id === m[1]);
      if (!bk || !bk.manageKey || !safeEqual(bk.manageKey, m[2])) return res.status(400).json({ error: 'This link is not valid. Please check your email for the latest link.' });
      if (bk.status !== 'needs_payment') return res.status(400).json({ error: 'This request is no longer waiting for payment.' });
      const hp = P.find(x => x.id === bk.practitionerId);
      const acct = hp && payAccount(hp);
      if (!acct) return res.status(400).json({ error: 'This practitioner\'s payment setup is not ready. Your card was not charged.' });
      const dollars = Number(bk.total);
      const params = {
        amount: Math.round(dollars * 100), currency: 'usd', capture_method: 'manual',
        receipt_email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(bk.email || '') ? bk.email : undefined,
        description: `${bk.sessionType} with ${bk.practitionerName} (REAL Holistic Network)`,
        metadata: { practitionerId: bk.practitionerId, practitioner: bk.practitionerName, session: bk.sessionType, bookingId: bk.id, platformPct: String(bk.platformPct) }
      };
      if (platformFeeCents(dollars, bk.platformPct) > 0) params.application_fee_amount = platformFeeCents(dollars, bk.platformPct);
      const pi = await stripe().paymentIntents.create(params, { stripeAccount: acct });
      return res.status(200).json({ clientSecret: pi.client_secret, paymentIntentId: pi.id, stripeAccount: acct, cardTotal: dollars });
    }
    const p = P.find(x => x.id === b.practitionerId);
    if (!p) return res.status(400).json({ error: 'Practitioner not found. Please refresh the page and try again.' });
    const tiers = p.sessionTypes && p.sessionTypes.length ? p.sessionTypes : [{ id: 'legacy', name: 'Session', price: p.rate || 0 }];
    const tier = tiers.find(t => t.id === b.tierId) || tiers.find(t => t.name === b.sessionType);
    if (!tier || !(tier.price >= 1)) return res.status(400).json({ error: 'Session type not found. Please refresh the page and try again.' });

    const acct = payAccount(p);
    if (!acct && (await getJSON('requireConnect', false)))
      return res.status(400).json({ error: `${p.name} is still finishing their payment setup, so online booking is paused for now. Please check back soon or choose another practitioner.` });

    // Gift certificates pay first; the card pays whatever is left.
    let giftTotal = 0;
    if (Array.isArray(b.giftCodes) && b.giftCodes.length) {
      const plan = await planGifts(b.giftCodes, tier.price);
      if (plan.error) return res.status(400).json({ error: plan.error });
      giftTotal = plan.total;
    }
    const cardDollars = Math.round(tier.price) - giftTotal;
    if (cardDollars <= 0) return res.status(200).json({ noCard: true, giftTotal, cardTotal: 0, stripeAccount: acct || '' });

    const amount = Math.round(cardDollars * 100);
    const email = str(b.email, 200);
    const params = {
      amount, currency: 'usd', capture_method: 'manual',
      receipt_email: /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ? email : undefined,
      description: `${tier.name} with ${p.name} (REAL Holistic Network)`,
      metadata: { practitionerId: p.id, practitioner: p.name, session: tier.name, start: str(b.start, 40), giftPaid: String(giftTotal) }
    };
    // 15% on clients RHN brings; 0% when the healer brought this client with their own link.
    const rate = await bookingPct(p, email, str(b.refHealer, 60));
    params.metadata.platformPct = String(rate.pct);
    if (acct && platformFeeCents(cardDollars, rate.pct) > 0) params.application_fee_amount = platformFeeCents(cardDollars, rate.pct);
    const pi = await stripe().paymentIntents.create(params, acct ? { stripeAccount: acct } : undefined);
    return res.status(200).json({ clientSecret: pi.client_secret, paymentIntentId: pi.id, stripeAccount: acct || '', giftTotal, cardTotal: cardDollars });
  } catch (err) {
    return res.status(500).json({ error: 'Payment could not be started: ' + (err && err.message ? err.message : 'please try again.') });
  }
}
