// api/admin.js — admin panel actions. Owner can do everything; the team
// login can view and edit but cannot remove healers or change team access.
import {
  getSession, endSession, loadHealers, saveHealers, loadBookings, saveBookings, getJSON, setJSON,
  selfHealer, hashPassword, logNote, alertOwner, str
} from './_lib.js';
import { setBookingStatus } from './_bookings.js';
import { loadGift, saveGift, loadGiftIndex, payHealerGifts, normGiftCode } from './_gifts.js';
import { redis, loadShops, saveShops, sendNotice } from './_lib.js';
import { KNOWN_SHOP_EMAILS } from './_shopEmails.js';
import { loadContent, loadEvents, saveEvents, cleanEvent, cleanPhoto, savePhoto, loadReviews, saveReviews, stripeMode, cleanServices, loadServices, cleanServiceName, loadEmailTracking } from './_lib.js';

// Tells a practitioner their event was approved and is on the Events Calendar.
// (Community Partners get their own version in 'eventStatus'.)
async function emailEventApproved(ev) {
  if (!ev.healerId || ev.shopId) return false;
  const h = (await loadHealers()).find(y => y.id === ev.healerId);
  if (!h || !h.email) return false;
  const first = String(h.name || '').trim().split(/\s+/)[0] || 'there';
  const day = new Date(ev.date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' });
  return sendNotice(h.email, h.name, `Your event has been approved: ${ev.title}`,
    `Hi ${first},\n\nGood news! Your event "${ev.title}" on ${day} has been approved and is now on our Events Calendar:\nhttps://realholisticnetwork.com/?page=events\n\nThank you for sharing it with our community!\n\nWarmly,\nSue Downing\nFounder, REAL Holistic Network`);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
  try {
    await loadServices();
    const s = await getSession(req);
    if (!s || (s.role !== 'owner' && s.role !== 'team')) return res.status(401).json({ ok: false, error: 'Please enter the admin code again.', relogin: true });
    // If the owner turns team access off, team sessions stop working right away.
    if (s.role === 'team' && !(await getJSON('teamAdminActive', true))) {
      await endSession(s.token);
      return res.status(401).json({ ok: false, error: 'Team access is currently turned off', relogin: true });
    }
    const isOwner = s.role === 'owner';
    const body = req.body || {};

    switch (body.action) {
      case 'all': break;
      case 'growth': {
        // Daily counts from /api/t (last 35 days, newest first)
        const days = [];
        const now = Date.now();
        for (let i = 0; i < 35; i++) days.push(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now - i * 86400000)));
        const uniq = [...new Set(days)];
        const rows = await Promise.all(uniq.map(d => redis(['HGETALL', 'rs:stats:' + d]).catch(() => [])));
        const growth = uniq.map((d, i) => {
          const r = rows[i] || [], o = {};
          if (Array.isArray(r)) for (let k = 0; k < r.length; k += 2) o[r[k]] = +r[k + 1] || 0;
          else Object.assign(o, r);
          return { day: d, counts: o };
        });
        return res.json({ ok: true, growth });
      }
      case 'testEmail': {
        const ok = await alertOwner('✅ Test alert from your admin panel', ['If you got this, new-signup alerts are working.']);
        return res.json({ ok, error: ok ? '' : 'The email could not be sent. Check EMAILJS_PRIVATE_KEY in Vercel.' });
      }
      case 'status': {
        const r = await setBookingStatus(str(body.bookingId, 40), body.status, null, isOwner ? 'owner' : 'team admin');
        if (!r.ok) return res.json(r);
        break;
      }
      case 'remove': {
        if (!isOwner) return res.json({ ok: false, error: 'Only the owner login can remove healers' });
        const P = await loadHealers();
        const p = P.find(x => x.id === body.id);
        await saveHealers(P.filter(x => x.id !== body.id));
        if (p) await logNote(`🗑 Removed healer: ${p.name}`);
        break;
      }
      case 'team': {
        if (!isOwner) return res.json({ ok: false, error: 'Only the owner can change team access' });
        const on = !!body.on;
        await setJSON('teamAdminActive', on);
        await logNote(`👥 Team admin access turned ${on ? 'ON' : 'OFF'}`);
        break;
      }
      case 'servicesSave': {
        if (!isOwner) return res.json({ ok: false, error: 'Only the owner can change the healing services list' });
        const list = [];
        for (const x of (Array.isArray(body.services) ? body.services : []).slice(0, 40)) {
          const c = cleanServiceName(x);
          if (c.error) return res.json({ ok: false, error: c.error });
          if (!list.some(l => l.toLowerCase() === c.name.toLowerCase())) list.push(c.name);
        }
        if (!list.length) return res.json({ ok: false, error: 'Please keep at least one healing service' });
        await setJSON('services', list);
        await loadServices();
        await logNote(`🌿 Healing services list updated (${list.length} services)`);
        break;
      }
      case 'requireConnect': {
        if (!isOwner) return res.json({ ok: false, error: 'Only the owner can change this' });
        await setJSON('requireConnect', !!body.on);
        await logNote(`💳 Online booking now ${body.on ? 'REQUIRES healers to connect Stripe' : 'allowed for healers without Stripe (payments come to the main account)'}`);
        break;
      }
      case 'edit': {
        const f = body.fields || {};
        const P = await loadHealers();
        const p = P.find(x => x.id === body.id);
        if (!p) return res.json({ ok: false, error: 'Healer not found' });
        const tiers = (Array.isArray(f.sessionTypes) ? f.sessionTypes : []).slice(0, 20)
          .map((t, i) => {
            const name = str(t.name, 80);
            // keep everything the practitioner set for a session that's still there (service, details,
            // in person / Zoom / email, and its id so their per-session questions still match)
            const old = (p.sessionTypes || []).find(x => x && String(x.name || '').toLowerCase() === name.toLowerCase());
            return old ? Object.assign({}, old, { name, price: parseInt(t.price, 10) })
              : { id: 't' + i + '_' + Date.now(), name, price: parseInt(t.price, 10) };
          })
          .filter(t => t.name && Number.isFinite(t.price) && t.price > 0);
        if (!str(f.name) || !str(f.location) || !str(f.email) || !tiers.length) return res.json({ ok: false, error: 'Please fill all required fields' });
        const email = str(f.email, 200);
        if (P.some(x => x.id !== p.id && String(x.email || '').toLowerCase() === email.toLowerCase())) return res.json({ ok: false, error: 'Another healer already uses that email' });
        Object.assign(p, {
          name: str(f.name, 100), location: str(f.location, 120), email, bio: str(f.bio, 3000),
          calendlyUrl: str(f.calendlyUrl, 300), sessionTypes: tiers, rate: Math.min(...tiers.map(t => t.price)),
          available: !!f.available
        });
        if ('modalities' in f) {
          const mods = cleanServices(f.modalities);
          if (mods.error) return res.json({ ok: false, error: mods.error });
          p.modalities = mods.list;
        }
        if (f.newPassword) {
          if (String(f.newPassword).length < 6) return res.json({ ok: false, error: 'New password must be at least 6 characters' });
          p.pwHash = hashPassword(f.newPassword);
          p.mustChangePassword = true;
          await logNote(`🔑 Temporary password set for ${p.name}`);
        }
        await saveHealers(P);
        break;
      }
      case 'contentSave': {
        const sec = body.section;
        if (!['journals', 'teachings', 'resources', 'products'].includes(sec)) return res.json({ ok: false, error: 'Unknown section' });
        const it = body.item || {};
        const C = await loadContent();
        const clean = {
          id: /^[a-z0-9]{6,30}$/.test(String(it.id || '')) ? it.id : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          title: str(it.title, 150), description: str(it.description, 5000), active: it.active !== false,
          updatedAt: new Date().toISOString()
        };
        if (!clean.title) return res.json({ ok: false, error: 'Please add a title' });
        if (sec === 'journals') {
          clean.price = Math.round(parseFloat(it.price) * 100) / 100;
          if (!(clean.price >= 1)) return res.json({ ok: false, error: 'Please add a price of at least $1' });
          Object.assign(clean, { filePath: str(it.filePath, 400), fileName: str(it.fileName, 200), imagePath: str(it.imagePath, 400) });
          if (!clean.filePath) return res.json({ ok: false, error: 'Please upload the file people will download' });
        } else if (sec === 'teachings') {
          clean.kind = ['article', 'video', 'class'].includes(it.kind) ? it.kind : 'article';
          Object.assign(clean, { body: str(it.body, 30000), videoUrl: str(it.videoUrl, 400), date: str(it.date, 10), time: str(it.time, 5), location: str(it.location, 200), signupUrl: str(it.signupUrl, 400), imagePath: str(it.imagePath, 400) });
        } else if (sec === 'products') {
          Object.assign(clean, { url: str(it.url, 1000), imageUrl: str(it.imageUrl, 1000), price: str(it.price, 30), recommendedBy: str(it.recommendedBy, 80) || 'Suzzanna', category: str(it.category, 60) });
          if (!/^https?:\/\//i.test(clean.url)) return res.json({ ok: false, error: 'Please paste the full affiliate link, starting with https://' });
          if (clean.imageUrl && !/^https:\/\//i.test(clean.imageUrl)) return res.json({ ok: false, error: 'The picture address must start with https://' });
        } else {
          Object.assign(clean, { url: str(it.url, 500), category: str(it.category, 60) || 'General' });
          if (!/^https?:\/\//i.test(clean.url)) return res.json({ ok: false, error: 'Please add a full web address starting with https://' });
        }
        const list = C[sec] || (C[sec] = []);
        const i = list.findIndex(x => x.id === clean.id);
        if (i >= 0) list[i] = Object.assign({}, list[i], clean); else { clean.createdAt = clean.updatedAt; list.unshift(clean); }
        await setJSON('content', C);
        await logNote(`📚 ${i >= 0 ? 'Updated' : 'Added'} ${sec.slice(0, -1)}: ${clean.title}`);
        break;
      }
      case 'contentDelete': {
        const C = await loadContent();
        const sec = body.section;
        if (!C[sec]) return res.json({ ok: false, error: 'Unknown section' });
        const gone = C[sec].find(x => x.id === body.id);
        C[sec] = C[sec].filter(x => x.id !== body.id);
        await setJSON('content', C);
        if (gone) await logNote(`🗑 Removed ${sec.slice(0, -1)}: ${gone.title}`);
        break;
      }
      case 'eventAdd': {
        // The admin adds an event for a community partner (paid or free).
        // It goes live right away; sign-up happens on the partner's own link.
        const raw = body.event || {};
        const c = cleanEvent(raw);
        if (c.error) return res.json({ ok: false, error: c.error });
        const url = str(raw.signupUrl, 500);
        if (url && !/^https:\/\//i.test(url)) return res.json({ ok: false, error: 'The link must start with https://' });
        const E = await loadEvents();
        const now = new Date().toISOString();
        E.push(Object.assign({ id: 'ev' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), healerId: '', healerAvatar: '', rsvps: [], createdAt: now },
          c.event, { healerName: str(raw.host, 120) || 'REAL Holistic Network', kind: 'partner', cat: ['practitioner', 'vendor', 'school', 'shop'].indexOf(raw.cat) > -1 ? raw.cat : 'shop', paid: !!raw.paid, signupUrl: url, status: 'approved', declineReason: '', updatedAt: now, reviewedAt: now }));
        await saveEvents(E);
        await logNote(`📣 Added event "${c.event.title}" (${c.event.date})`);
        break;
      }
      case 'eventEmail': {
        // Send the "approved" email for an event that is already live (once)
        const E = await loadEvents();
        const ev = E.find(x => x.id === body.id);
        if (!ev || ev.status !== 'approved') return res.json({ ok: false, error: 'Event not found' });
        if (ev.approvedEmailAt) return res.json({ ok: false, error: 'They were already emailed about this event' });
        if (!(await emailEventApproved(ev))) return res.json({ ok: false, error: 'The email could not be sent' });
        ev.approvedEmailAt = new Date().toISOString();
        await saveEvents(E);
        await logNote(`💌 Emailed ${ev.healerName} that "${ev.title}" is approved`);
        break;
      }
      case 'eventStatus': {
        const E = await loadEvents();
        const ev = E.find(x => x.id === body.id);
        if (!ev) return res.json({ ok: false, error: 'Event not found' });
        if (body.status === 'remove') {
          await saveEvents(E.filter(x => x !== ev));
          await logNote(`🗑 Removed event "${ev.title}" by ${ev.healerName}`);
          break;
        }
        if (!['approved', 'declined'].includes(body.status)) return res.json({ ok: false, error: 'Bad status' });
        const wasStatus = ev.status;
        ev.status = body.status;
        ev.declineReason = body.status === 'declined' ? str(body.reason, 300) : '';
        ev.reviewedAt = new Date().toISOString();
        await saveEvents(E);
        await logNote(`${body.status === 'approved' ? '✅ Approved' : '✗ Declined'} event "${ev.title}" by ${ev.healerName}`);
        if (body.status === 'approved' && wasStatus !== 'approved' && ev.healerId && !ev.shopId) {
          delete ev.approvedEmailAt;
          if (await emailEventApproved(ev)) ev.approvedEmailAt = new Date().toISOString();
          await saveEvents(E);
        }
        if (ev.shopId) {
          const sh = (await loadShops()).find(y => y.id === ev.shopId);
          if (sh) await sendNotice(sh.email, sh.contact || sh.name, body.status === 'approved' ? `Your event is live: ${ev.title}` : `About your event: ${ev.title}`,
            body.status === 'approved'
              ? `Hi ${sh.contact || sh.name},\n\nYour event "${ev.title}" is now live on the REAL Holistic Network community calendar:\nhttps://realholisticnetwork.com/?page=events\n\nThank you for sharing it with our community!\n\nSue Downing\nFounder, REAL Holistic Network`
              : `Hi ${sh.contact || sh.name},\n\nYour event "${ev.title}" wasn't added to the calendar this time.${ev.declineReason ? '\n\nNote: ' + ev.declineReason : ''}\n\nYou can see it in your Community Partner page: https://realholisticnetwork.com/partner\n\nSue Downing\nFounder, REAL Holistic Network`);
        }
        break;
      }
      case 'photo': {
        const c = cleanPhoto(body.photo);
        if (c.error) return res.json({ ok: false, error: c.error });
        const P = await loadHealers();
        const p = P.find(x => x.id === body.id);
        if (!p) return res.json({ ok: false, error: 'Healer not found' });
        await savePhoto(p.id, c.data);
        p.photoV = Date.now();
        await saveHealers(P);
        await logNote(`📷 Photo updated for ${p.name}`);
        break;
      }
      case 'reviewHide': {
        const R = await loadReviews();
        const r = R.find(x => x.id === body.id);
        if (!r) return res.json({ ok: false, error: 'Review not found' });
        r.hidden = !!body.hidden;
        await saveReviews(R);
        await logNote(`${r.hidden ? '🙈 Hid' : '👁 Showed'} a review for ${r.healerName}`);
        break;
      }
      case 'subRemove': {
        const S = await getJSON('subscribers', []);
        await setJSON('subscribers', S.filter(x => x.email !== str(body.email, 200).toLowerCase()));
        break;
      }
      case 'clientRequestUpdate': {
        const CR = await getJSON('clientRequests', []);
        const r = CR.find(x => x.id === body.id);
        if (!r) return res.json({ ok: false, error: 'Request not found' });
        if (['new', 'helped', 'closed'].includes(body.status)) r.status = body.status;
        if (typeof body.adminNote === 'string') r.adminNote = str(body.adminNote, 2000);
        await setJSON('clientRequests', CR);
        break;
      }
      case 'requestUpdate': {
        const W = await getJSON('workplaceRequests', []);
        const r = W.find(x => x.id === body.id);
        if (!r) return res.json({ ok: false, error: 'Request not found' });
        if (body.remove) { await setJSON('workplaceRequests', W.filter(x => x !== r)); break; }
        if (['new', 'contacted', 'booked', 'closed'].includes(body.status)) r.status = body.status;
        if (typeof body.adminNote === 'string') r.adminNote = str(body.adminNote, 2000);
        await setJSON('workplaceRequests', W);
        break;
      }
      case 'orderLink': {
        const o = await getJSON('order:' + str(body.id, 80), null);
        if (!o) return res.json({ ok: false, error: 'Order not found' });
        const site = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host || 'realholisticnetwork.com');
        return res.json({ ok: true, link: `${site}/api/learn?order=${o.id}&k=${o.key}`, email: o.email });
      }
      case 'giftRetry': {
        // Try again to send a healer their share of a gift-certificate booking.
        const B = await loadBookings();
        const b = B.find(x => x.id === str(body.bookingId, 40));
        if (!b || !b.giftUses) return res.json({ ok: false, error: 'Booking not found' });
        if (b.status !== 'confirmed') return res.json({ ok: false, error: 'Only confirmed bookings are paid out' });
        if (!b.stripeAccount) {
          const P = await loadHealers();
          const { payAccount } = await import('./_lib.js');
          const acct = payAccount(P.find(x => x.id === b.practitionerId));
          if (!acct) return res.json({ ok: false, error: `${b.practitionerName} still hasn't connected Stripe, so there's nowhere to send it yet.` });
          b.stripeAccount = acct;
        }
        for (const u of b.giftUses) if (u.payout && u.payout.status !== 'sent') delete u.payout;
        await payHealerGifts(b);
        await saveBookings(B);
        const bad = b.giftUses.filter(u => !u.payout || u.payout.status !== 'sent');
        await logNote(bad.length ? `⚠️ Gift payout to ${b.practitionerName} still not sent` : `✅ Gift payout sent to ${b.practitionerName}`);
        if (bad.length) return res.json({ ok: false, error: 'Stripe still could not send it: ' + (bad[0].payout && bad[0].payout.error || 'unknown reason') });
        break;
      }
      case 'giftToggle': {
        if (!isOwner) return res.json({ ok: false, error: 'Only the owner can turn gift certificates on or off' });
        const code = normGiftCode(body.code);
        const g = code ? await loadGift(code) : null;
        if (!g) return res.json({ ok: false, error: 'Gift certificate not found' });
        g.active = !!body.active;
        g.history = (g.history || []).concat({ type: g.active ? 'turned on' : 'turned off', at: new Date().toISOString() }).slice(-50);
        await saveGift(g);
        await logNote(`🎁 Gift certificate ${code} turned ${g.active ? 'ON' : 'OFF'}`);
        break;
      }
      case 'shopStatus': {
        // Approve / decline / remove a Shop Partner account
        const S = await loadShops();
        const x = S.find(y => y.id === str(body.id, 40));
        if (!x) return res.json({ ok: false, error: 'Shop not found' });
        if (body.status === 'remove') {
          if (!isOwner) return res.json({ ok: false, error: 'Only the owner can remove shop accounts' });
          await saveShops(S.filter(y => y !== x));
          const E = await loadEvents();
          await saveEvents(E.filter(e => e.shopId !== x.id || e.status === 'approved'));
          await logNote(`🗑 Removed Community Partner account: ${x.name}`);
          break;
        }
        if (!['approved', 'declined'].includes(body.status)) return res.json({ ok: false, error: 'Bad status' });
        if (!x.emailVerified) return res.json({ ok: false, error: "This shop hasn't confirmed its email yet" });
        const was = x.status;
        x.status = body.status;
        x.reviewedAt = new Date().toISOString();
        await saveShops(S);
        await logNote(`${body.status === 'approved' ? '✅ Approved' : '✗ Declined'} Community Partner: ${x.name}`);
        if (body.status === 'approved' && was !== 'approved') {
          await sendNotice(x.email, x.contact || x.name, 'Your Community Partner account is approved!',
            `Hi ${x.contact || x.name},\n\nGood news: your REAL Holistic Network Community Partner account for ${x.name} is approved!\n\nLog in any time to share your events with our community (we review each one before it goes on the calendar):\nhttps://realholisticnetwork.com/partner\n\nIf anything about your listing ever changes, use "Ask for a change" in your Community Partner page and we'll update it.\n\nDo you see clients yourself? You can also join as a practitioner and get your own free booking page:\nhttps://realholisticnetwork.com/join\n\nWith gratitude,\nSue Downing\nFounder, REAL Holistic Network`);
        }
        break;
      }
      case 'shopRequestDone': {
        const S = await loadShops();
        const x = S.find(y => y.id === str(body.id, 40));
        const r = x && (x.requests || []).find(q => q.id === str(body.reqId, 40));
        if (!r) return res.json({ ok: false, error: 'Request not found' });
        r.status = 'done'; r.doneAt = new Date().toISOString();
        await saveShops(S);
        break;
      }
      default:
        return res.status(400).json({ ok: false, error: 'Unknown action' });
    }

    const [P, B, notes, teamActive, content, orders, E, R, SUBS, W, requireConnect, SH, CR] = await Promise.all([loadHealers(), loadBookings(), getJSON('adminNotes', []), getJSON('teamAdminActive', true), loadContent(), getJSON('orders', []), loadEvents(), loadReviews(), getJSON('subscribers', []), getJSON('workplaceRequests', []), getJSON('requireConnect', false), loadShops(), getJSON('clientRequests', [])]);
    // Gift certificates with their current balances (newest 300)
    const GI = (await loadGiftIndex()).slice(0, 300);
    let gifts = [];
    if (GI.length) {
      const raw = await redis(['MGET', ...GI.map(x => 'rs:gift:' + x.code)]);
      gifts = raw.map(r => (r ? JSON.parse(r) : null)).filter(Boolean)
        .map(g => ({ code: g.code, amount: g.amount, balance: g.balance, active: g.active !== false, mode: g.mode, buyerName: g.buyerName, buyerEmail: g.buyerEmail, recipientName: g.recipientName, recipientEmail: g.recipientEmail, delivery: g.delivery, createdAt: g.createdAt }));
    }
    return res.json({ ok: true, role: s.role, gifts, practitioners: P.map(selfHealer), bookings: B, notes, teamActive, content, orders, events: E, reviews: R, subscribers: SUBS.map(x => ({ email: x.email, name: x.name, who: x.who || '', source: x.source, createdAt: x.createdAt, unsub: x.token })), workplaceRequests: W, clientRequests: CR, requireConnect, stripeMode: stripeMode(), services: await loadServices(), shops: SH.map(shopAdminView), emailTracking: await loadEmailTracking().catch(() => []) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Server error. Please try again.' });
  }
}

// What the admin sees about a Shop Partner (never the password hash), plus a
// check against the shop emails Sue collected for her lead list.
const normName = n => String(n || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\b(the|llc|inc|shop|shoppe|store|co)\b/g, ' ').replace(/\s+/g, ' ').trim();
function shopAdminView(x) {
  const { pwHash, ...v } = x;
  const email = String(x.email || '').toLowerCase();
  const emailOwners = Object.keys(KNOWN_SHOP_EMAILS).filter(n => KNOWN_SHOP_EMAILS[n].includes(email));
  const nameHit = Object.keys(KNOWN_SHOP_EMAILS).find(n => normName(n) && normName(n) === normName(x.name));
  v.emailCheck = emailOwners.length
    ? { result: 'match', shops: emailOwners }
    : nameHit ? { result: 'mismatch', listed: KNOWN_SHOP_EMAILS[nameHit], listedFor: nameHit } : { result: 'unknown' };
  return v;
}
