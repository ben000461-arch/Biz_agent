// Website forms on the public site (no sign-in): job applications on the Team page, investor interest,
// and (later) free-pilot requests. Each one is saved to Supabase and the owner gets a short Telegram note.
//
//   POST /web/inquiry   {kind, topic?, name, email, phone?, link?, role?, firm?, amount?, message, website?}
//                       -> { ok: true }  |  400 { error:'invalid', message }  |  429  |  501 { error:'inquiry_off' }
//
// Rules this file keeps:
//   * Only the website's own address may call it (SITE_URL, plus WEB_ORIGINS).
//   * Small and strict: length limits on every field, a hidden "website" field that only bots fill in,
//     at most 5 sends per visitor address per hour and 200 a day in total.
//   * Whatever a visitor typed is shown to the owner with "/" swapped for a look-alike, so nothing they
//     write can become a tappable Telegram command.
//   * Nothing a visitor types is written to the server log.
//   * Not configured (no Supabase settings)? 501, and the page tells people to email instead.
import express from 'express';

export const KINDS = ['apply', 'invest', 'pilot', 'personal', 'demo', 'contact'];
export const TOPICS = { connect: 'Connect plan', managed: 'Managed plan', private: 'Private plan (own device)', probe: 'co|op Probe' };
export const ROLES = { sales: 'Sales and outreach', marketing: 'Marketing and content', setup: 'Setup and support', advisor: 'Advisor' };
export const AMOUNTS = { 'under-25k': 'Under $25K', '25k-100k': '$25K to $100K', '100k-plus': '$100K or more', unsure: 'Not sure yet' };
export const TEAM_SIZES = { '1-5': '1 to 5 people', '6-15': '6 to 15 people', '16-50': '16 to 50 people', '50-plus': 'More than 50' };

const CONTROL = new RegExp('[\\u0000-\\u001f\\u007f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]', 'g');
export const clean = (v, max) => String(v ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanBlock = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').replace(new RegExp('[\\u0000-\\u0009\\u000b-\\u001f\\u007f\\u200b-\\u200f\\u2028-\\u202e\\u2066-\\u2069\\ufeff]', 'g'), ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
export const inert = (s) => String(s ?? '').replace(/[/\\]/g, '∕');

export function cleanEmail(v) {
  const e = clean(v, 120).toLowerCase();
  return /^[^\s@]{1,64}@[^\s@]+\.[a-z]{2,}$/i.test(e) ? e : null;
}

// A link to someone's work or LinkedIn: a normal https address (the path is kept, the query is not).
export function cleanLink(v) {
  const raw = clean(v, 200);
  if (!raw) return { ok: true, link: null };
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`); } catch { return { ok: false }; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' || u.username || u.password) return { ok: false };
  if (!host.includes('.') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[')) return { ok: false };
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host)) return { ok: false };
  return { ok: true, link: `https://${host}${u.pathname === '/' ? '' : u.pathname}`.slice(0, 200) };
}

export function validate(body) {
  const kind = KINDS.includes(body?.kind) ? body.kind : null;
  if (!kind) return { error: 'Something went wrong with the form. Refresh the page and try again.' };
  const name = clean(body?.name, 80);
  if (name.length < 2 || !/[a-z]/i.test(name)) return { error: 'Add your name.' };
  const email = cleanEmail(body?.email);
  if (!email) return { error: 'Add an email address we can reply to.' };
  const phone = clean(body?.phone, 30);
  if (phone && !/^[0-9+().\-\s]{7,30}$/.test(phone)) return { error: 'The phone number should only have digits, spaces and + ( ) -.' };
  const l = cleanLink(body?.link);
  if (!l.ok) return { error: 'The link should be a normal https address, like linkedin.com/in/yourname.' };
  const message = cleanBlock(body?.message, 1500);
  const value = { kind, name, email, phone: phone || null, link: l.link, message: message || null, role: null, firm: null, amount: null, team_size: null };
  if (kind === 'apply') {
    if (!ROLES[body?.role]) return { error: 'Pick the role you are applying for.' };
    value.role = body.role;
    if (message.length < 10) return { error: 'Tell us a little about yourself (a sentence or two).' };
  } else if (kind === 'personal') {
    // a free personal account (personal.js): just who they are; the owner approves it in Telegram
  } else if (kind === 'contact') {
    if (message.length < 5) return { error: 'Write your message first.' };
  } else if (kind === 'invest') {
    value.firm = clean(body?.firm, 100) || null;
    value.amount = AMOUNTS[body?.amount] ? body.amount : 'unsure';
  } else {
    value.firm = clean(body?.firm, 100) || null; // the office's name
    if (!value.firm) return { error: 'Add your office’s name.' };
    value.team_size = TEAM_SIZES[body?.team_size] ? body.team_size : null;
  }
  if ((kind === 'demo' || kind === 'contact') && Object.hasOwn(TOPICS, String(body?.topic || ''))) value.message = `About: ${TOPICS[body.topic]}${message ? `\n\n${message}` : ''}`.slice(0, 1500);
  return { value };
}

const TITLE = { apply: '🙋 New team application', invest: '💰 New investor interest', pilot: '🏢 New free-pilot request', personal: '👤 New personal account request', demo: '📅 New demo request', contact: '✉️ New message from the website' };

export function alertText(row) {
  const lines = [`${TITLE[row.kind]} #${row.id}`];
  if (row.role) lines.push(`Role: ${ROLES[row.role]}`);
  lines.push(`From: ${inert(row.name)} · ${inert(row.email)}${row.phone ? ` · ${inert(row.phone)}` : ''}`);
  if (row.firm) lines.push(`${row.kind === 'pilot' || row.kind === 'demo' ? 'Office' : 'Firm'}: ${inert(row.firm)}`);
  if (row.amount) lines.push(`Amount: ${AMOUNTS[row.amount]}`);
  if (row.team_size) lines.push(`Team: ${TEAM_SIZES[row.team_size]}`);
  if (row.link) lines.push(`Link: ${inert(row.link.replace(/^https:\/\//, ''))}`);
  if (row.message) lines.push('', inert(row.message.slice(0, 600)));
  if (row.kind === 'pilot') lines.push('', `Approve: /pilot_approve_${row.id}`, `Deny: /pilot_deny_${row.id}`);
  if (row.kind === 'personal') lines.push('', `Approve: /personal_approve_${row.id}`, `Deny: /personal_deny_${row.id}`);
  return lines.join('\n');
}

export function mountInquiries(app, {
  supabaseUrl, supabaseKey, notifyAdmin = null,
  env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(),
  origins = [...String(env.WEB_ORIGINS || '').split(','), env.SITE_URL || ''].map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
  log = () => {},
  perIpPerHour = 5, perDay = 200,
} = {}) {
  const sbBase = String(supabaseUrl || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
  const sbKey = String(supabaseKey || '').trim();
  const enabled = Boolean(sbBase && sbKey);
  const headers = { 'content-type': 'application/json', apikey: sbKey, ...(sbKey.startsWith('eyJ') ? { authorization: `Bearer ${sbKey}` } : {}), Prefer: 'return=representation' };

  const cors = (req, res, next) => {
    const origin = req.get('origin');
    if (origin && origins.includes(origin)) {
      res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'content-type', 'Access-Control-Max-Age': '600', Vary: 'Origin' });
    } else return res.status(403).json({ error: 'origin not allowed' });
    next();
  };
  const hits = new Map();
  let day = { start: now(), count: 0 };
  const limited = (ip) => {
    const t = now();
    if (t - day.start > 864e5) day = { start: t, count: 0 };
    if (day.count >= perDay) return true;
    const arr = (hits.get(ip) || []).filter((x) => t - x < 36e5);
    if (arr.length >= perIpPerHour) return true;
    arr.push(t); hits.set(ip, arr); if (hits.size > 5000) hits.clear();
    day.count++;
    return false;
  };

  app.options('/web/inquiry', cors, (_req, res) => res.status(204).end());
  app.post('/web/inquiry', cors, express.json({ limit: '8kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!enabled) return res.status(501).json({ error: 'inquiry_off' });
    // the hidden field: people never see it, bots fill it in. Say thanks and save nothing.
    if (clean(req.body?.website, 50)) return res.json({ ok: true });
    const v = validate(req.body);
    if (v.error) return res.status(400).json({ error: 'invalid', message: v.error });
    if (limited(req.ip || 'x')) return res.status(429).json({ error: 'too_many', message: 'Thanks! We already have your note. If you need us sooner, email cooptech126@gmail.com.' });
    try {
      const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 8000);
      let r;
      try { r = await fetchImpl(`${sbBase}/rest/v1/inquiries`, { method: 'POST', headers, body: JSON.stringify(v.value), signal: ctl.signal }); }
      finally { clearTimeout(timer); }
      if (!r.ok) throw new Error(`database ${r.status}`);
      const row = (await r.json())?.[0];
      if (!row?.id) throw new Error('not saved');
      log(`[inquiry] #${row.id} ${row.kind}${row.role ? ` (${row.role})` : ''} saved`);
      if (typeof notifyAdmin === 'function') Promise.resolve().then(() => notifyAdmin(alertText(row))).catch(() => log('[inquiry] owner note not sent'));
      res.json({ ok: true });
    } catch (err) {
      console.error('[inquiry] save failed:', err?.message || 'Error');
      res.status(503).json({ error: 'unavailable', message: 'We couldn’t send that right now. Please email cooptech126@gmail.com instead.' });
    }
  });
  return { enabled };
}
