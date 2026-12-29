// api/community.js — things any visitor can send in:
//   newsletter sign-up / unsubscribe, client requests ("tell us what you're
//   looking for"), and workplace & group wellness requests.
// Everything is stored privately; only the admin can see it.
import { getJSON, setJSON, logNote, alertOwner, newToken, str, tooManyTries, clientIp, sendNotice } from './_lib.js';

const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const GUIDE_URL = 'https://www.realholisticnetwork.com/which-healing-service.pdf';

export default async function handler(req, res) {
  try {
    // Unsubscribe link from an email: GET /api/community?unsub=<token>
    if (req.method === 'GET') {
      const t = String((req.query || {}).unsub || '');
      let done = false;
      if (/^[a-f0-9]{48}$/.test(t)) {
        const S = await getJSON('subscribers', []);
        const keep = S.filter(s => s.token !== t);
        if (keep.length !== S.length) { await setJSON('subscribers', keep); done = true; await logNote('📭 Someone unsubscribed from the newsletter'); }
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribed</title><body style="font-family:Georgia,serif;background:#F6F1FB;color:#2A1F3D;text-align:center;padding:60px 20px"><h2 style="font-weight:normal">${done ? "You've been unsubscribed." : "You're not on our list."}</h2><p style="color:#7A6E8A">You won't receive any more newsletters from REAL Holistic Network.</p><p><a href="/" style="color:#6B4699">Back to REAL Holistic Network</a></p></body>`);
    }
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Method not allowed' });
    const b = req.body || {};

    if (b.action === 'subscribe') {
      if (await tooManyTries('sub:' + clientIp(req), 10)) return res.status(429).json({ ok: false, error: 'Too many tries. Please wait a few minutes.' });
      const email = str(b.email, 200).toLowerCase(), name = str(b.name, 60);
      if (!EMAIL_RE.test(email)) return res.json({ ok: false, error: 'Please enter a valid email' });
      const S = await getJSON('subscribers', []);
      const isGuide = b.source === 'guide';
      const who = ['client', 'practitioner'].includes(b.who) ? b.who : '';
      // Free guide sign-up: email the guide every time (even to people already on the list).
      if (isGuide) {
        const first = (name || '').split(/\s+/)[0] || 'there';
        await sendNotice(email, name, 'Your free guide: Which healing service is right for me? 💜',
          `Hi ${first},\n\nThank you for joining the REAL Holistic Network community! Here's your free guide:\n\n${GUIDE_URL}\n\nTap a service in the guide to learn more and meet the practitioners who offer it, in person or online.\n\nWith love,\nSue\nFounder, REAL Holistic Network\nFind. Book. Heal.`);
      }
      if (S.some(s => s.email === email)) return res.json({ ok: true, already: true, guideUrl: isGuide ? GUIDE_URL : undefined });
      S.push({ email, name, who, source: str(b.source, 40) || 'website', createdAt: new Date().toISOString(), token: newToken() });
      await setJSON('subscribers', S);
      await alertOwner(`💌 New newsletter subscriber${who === 'practitioner' ? ' - PRACTITIONER' : ''}${name ? ': ' + name : ''}${isGuide ? ' (free guide)' : ''} (${S.length} total)`, [`Name: ${name || '—'}`, `Email: ${email}`, `Who they are: ${{ client: 'Looking for a practitioner', practitioner: 'A practitioner' }[who] || 'Did not say'}`, `Signed up from: ${isGuide ? 'Free guide: Which healing service is right for me?' : (str(b.source, 40) || 'website')}`]);
      return res.json({ ok: true, guideUrl: isGuide ? GUIDE_URL : undefined });
    }

    // "Tell us what you're looking for": a visitor's request for a practitioner.
    if (b.action === 'clientRequest') {
      if (await tooManyTries('cr:' + clientIp(req), 6)) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again later.' });
      const r = {
        id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        service: str(b.service, 80) || 'Not sure yet', where: str(b.where, 60),
        mode: ['either', 'inperson', 'online'].includes(b.mode) ? b.mode : 'either',
        notes: str(b.notes, 1000), name: str(b.name, 60), email: str(b.email, 200).toLowerCase(),
        newsletter: !!b.newsletter, matchCount: Math.max(0, Math.min(999, parseInt(b.matchCount, 10) || 0)),
        status: 'new', adminNote: '', createdAt: new Date().toISOString()
      };
      if (!r.where || !r.name || !EMAIL_RE.test(r.email)) return res.json({ ok: false, error: 'Please add your ZIP code or town, your first name and a valid email' });
      const CR = await getJSON('clientRequests', []);
      CR.unshift(r);
      await setJSON('clientRequests', CR.slice(0, 1000));
      if (r.newsletter) {
        const S = await getJSON('subscribers', []);
        if (!S.some(s => s.email === r.email)) { S.push({ email: r.email, name: r.name, source: 'client request', createdAt: r.createdAt, token: newToken() }); await setJSON('subscribers', S); }
      }
      const modeTxt = { either: 'In person or online', inperson: 'In person', online: 'Online (Zoom)' }[r.mode];
      await alertOwner(`🙋 Client request: ${r.service} near ${r.where}${r.matchCount ? ` (${r.matchCount} matches shown)` : ' (NO match yet)'}`, [`Name: ${r.name}`, `Email: ${r.email}`, `Looking for: ${r.service}`, `Where: ${r.where}`, `How: ${modeTxt}`, `Notes: ${r.notes || '—'}`, `Practitioners shown: ${r.matchCount}`, `Newsletter: ${r.newsletter ? 'yes' : 'no'}`]);
      return res.json({ ok: true });
    }

    if (b.action === 'workplace') {
      if (await tooManyTries('wp:' + clientIp(req), 5)) return res.status(429).json({ ok: false, error: 'Too many requests. Please try again later.' });
      const r = {
        id: 'w' + Date.now().toString(36), org: str(b.org, 150), contact: str(b.contact, 100), email: str(b.email, 200),
        phone: str(b.phone, 40), type: str(b.type, 60), interests: (Array.isArray(b.interests) ? b.interests : []).slice(0, 12).map(x => str(x, 60)),
        groupSize: str(b.groupSize, 20), when: str(b.when, 200), location: str(b.location, 200), budget: str(b.budget, 60),
        notes: str(b.notes, 3000), status: 'new', adminNote: '', createdAt: new Date().toISOString()
      };
      if (!r.org || !r.contact || !EMAIL_RE.test(r.email)) return res.json({ ok: false, error: 'Please add your organization, your name and a valid email' });
      const W = await getJSON('workplaceRequests', []);
      W.unshift(r);
      await setJSON('workplaceRequests', W.slice(0, 500));
      await alertOwner(`🏢 New group wellness request from ${r.org}`, [`Contact: ${r.contact} ${r.email} ${r.phone}`, `Type: ${r.type || '—'}`, `Interested in: ${r.interests.join(', ') || '—'}`, `Group size: ${r.groupSize || '—'}`, `Budget: ${r.budget || '—'}`, `When: ${r.when || '—'}`, `Where: ${r.location || '—'}`, `Notes: ${r.notes || '—'}`]);
      return res.json({ ok: true });
    }
    return res.status(400).json({ ok: false, error: 'Unknown action' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Server error. Please try again.' });
  }
}
