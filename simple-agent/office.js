import { readRules, cleanRules } from './rules.js';
// Office AI: the business, its people, and what Agent did for them (supabase/office.sql).
//
// The agent server is the only thing that writes these tables (with the service key). Every read here is
// scoped to ONE business, and to one person unless the reader is that business's owner, the same walls the
// database itself enforces for anyone reading directly.
//
// What's recorded for a task: the employee's request in their own words (SSNs and card numbers hidden), the
// site's name, and each step's name and whether it worked. Never the page's contents, never what was typed.
import { maskSensitive } from './agentpage.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHAT_RE = /^-?\d{1,20}$/;
const tidy = (v, n) => String(v ?? '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// What a saved step says: what kind of thing was done and where, never the words it wrote. Some step labels carry a
// preview of the text (so the person approving can read it); that part is cut before anything is stored or shown later.
export function stepOnly(what) {
  const s = String(what ?? '');
  let m = /^Write to this (?:Google Sheet|Excel workbook)(?:, tab “.*?”)?(?:, [A-Z]{1,3}\d+(?::[A-Z]{1,3}\d+)?)?(?=:)/.exec(s);
  if (m) return m[0];
  m = /^Write to this (?:Google Sheet|Excel workbook)/.exec(s);
  if (m) return m[0];
  if (/^Add to this Word document\b/.test(s)) return 'Add text to this Word document';
  if (/^Change in this Word document\b/.test(s)) return 'Change text in this Word document';
  m = /^(?:Save a Gmail draft|Add to your calendar|Open a new (?:Outlook )?(?:email|event)|Open a new calendar event)\b/.exec(s);
  return m ? m[0] : s;
}
export const FACE_COLORS = ['#3b5bdb', '#1971c2', '#0c8599', '#2b8a3e', '#5c940d', '#b7791f', '#d9480f', '#c2255c', '#9c36b5', '#7048e8', '#5f6b7a'];
const FACE_MAX = 200 * 1024; // the browser sends a 256px square, usually under 40 KB

export function createOffice({ url, key, fetchImpl = globalThis.fetch, timeoutMs = 6000, now = () => Date.now(), cacheMs = 30000 } = {}) {
  const base = String(url || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
  const secret = String(key || '').trim();
  const enabled = Boolean(base && secret);
  const headers = { 'content-type': 'application/json', apikey: secret };
  if (secret.startsWith('eyJ')) headers.authorization = `Bearer ${secret}`;

  async function rest(path, { method = 'GET', body, prefer } = {}) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/rest/v1/${path}`, { method, headers: { ...headers, ...(prefer ? { Prefer: prefer } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
      if (!res.ok) return { ok: false, status: res.status };
      const text = await res.text();
      return { ok: true, rows: text ? JSON.parse(text) : [] };
    } catch { return { ok: false, status: 0 }; } finally { clearTimeout(t); }
  }

  // ---- who is this person, in which business? (active members only; cached briefly)
  const people = new Map();
  async function member(userId) {
    if (!enabled) return { error: 'unavailable', why: 'office is off (SUPABASE_URL / SUPABASE_SERVICE_KEY missing)' };
    if (!UUID_RE.test(String(userId))) return { error: 'not_member' };
    const hit = people.get(userId);
    if (hit && hit.until > now()) return hit.value;
    const r = await rest(`office_members?user_id=eq.${userId}&status=eq.active&select=chat_id,email,name,role&limit=1`);
    if (!r.ok) return { error: 'unavailable', why: r.status ? `Supabase office_members answered ${r.status}` : 'couldn’t reach Supabase' };
    const m = r.rows[0];
    const value = m && CHAT_RE.test(String(m.chat_id)) ? { chatId: String(m.chat_id), email: String(m.email || ''), name: m.name ? String(m.name) : '', role: m.role === 'owner' ? 'owner' : 'employee' } : { error: 'not_member' };
    people.set(userId, { value, until: now() + cacheMs });
    if (people.size > 2000) people.delete(people.keys().next().value);
    return value;
  }
  const forget = (userId) => people.delete(userId); // e.g. right after someone is removed

  async function business(chatId) {
    if (!enabled || !CHAT_RE.test(String(chatId))) return null;
    let r = await rest(`office_businesses?chat_id=eq.${chatId}&select=name,accent,logo_v&limit=1`);
    if (!r.ok && r.status === 400) r = await rest(`office_businesses?chat_id=eq.${chatId}&select=name,accent&limit=1`); // before office_company.sql
    if (!r.ok || !r.rows[0]) return null;
    const accent = /^#[0-9a-f]{6}$/i.test(r.rows[0].accent || '') ? r.rows[0].accent : null;
    return { name: tidy(r.rows[0].name, 80), accent, logoV: Number(r.rows[0].logo_v) || null };
  }

  // ---- the company's own details (Settings > Company): name, contact details, hours, what they do and how
  // they like to sound. Agent reads them in Chat and when working on pages. The owner edits; everyone can read.
  const PROFILE = { phone: 40, email: 120, website: 200, address: 240, hours: 400, about: 1500 };
  const TONES = ['friendly', 'professional', 'formal', 'casual'];
  function cleanProfile(p) {
    const out = {};
    for (const [k, max] of Object.entries(PROFILE)) {
      const v = String(p?.[k] ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
      if (v.length > max) return { error: 'too_long', message: `${k[0].toUpperCase()}${k.slice(1)} is too long (${max} characters at most).` };
      if (v) out[k] = v;
    }
    if (out.website && !/^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}(\/\S*)?$/i.test(out.website)) return { error: 'website', message: 'That website doesn’t look right. Try something like example.com.' };
    if (out.email && !/^[^\s@]{1,64}@[^\s@]{1,100}\.[^\s@]{2,}$/.test(out.email)) return { error: 'email', message: 'That email doesn’t look right.' };
    const tone = String(p?.tone || '');
    if (tone && !TONES.includes(tone)) return { error: 'tone', message: 'Pick one of the listed tones.' };
    if (tone) out.tone = tone;
    return { profile: out };
  }
  async function company(m) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}&select=name,accent,profile,logo_v,delete_requested_at&limit=1`);
    if (!r.ok || !r.rows[0]) return { error: 'unavailable' };
    const x = r.rows[0];
    return { name: tidy(x.name, 80), accent: /^#[0-9a-f]{6}$/i.test(x.accent || '') ? x.accent : null, profile: x.profile && typeof x.profile === 'object' ? x.profile : {}, logoV: Number(x.logo_v) || null, deleteRequestedAt: x.delete_requested_at || null, canEdit: m.role === 'owner' };
  }
  const profileCache = new Map();
  async function setCompany(m, input) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const name = tidy(String(input?.name ?? ''), 200);
    if (name.length < 2 || name.length > 80) return { error: 'name', message: 'Use a company name between 2 and 80 characters.' };
    const c = cleanProfile(input?.profile || {});
    if (c.error) return c;
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { name, profile: c.profile }, prefer: 'return=minimal' });
    if (!r.ok) return { error: 'unavailable' };
    profileCache.delete(String(m.chatId));
    return { ok: true, name, profile: c.profile };
  }
  // Appearance: the standard look (null) or one of these accent colors, for everyone in the office
  const ACCENTS = ['#3b82f6', '#6366f1', '#8b5cf6', '#ec4899', '#ef4444', '#f97316', '#eab308', '#22c55e', '#14b8a6', '#06b6d4', '#64748b'];
  async function setAccent(m, accent) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const a = accent == null || accent === '' ? null : String(accent).toLowerCase();
    if (a !== null && !ACCENTS.includes(a)) return { error: 'accent', message: 'Pick one of the listed colors.' };
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { accent: a }, prefer: 'return=minimal' });
    return r.ok ? { ok: true, accent: a } : { error: 'unavailable' };
  }
  // Logo: PNG, JPEG or WebP up to 1 MB, checked by its first bytes (not just its name). Kept in the office's own
  // row and only ever sent to people signed in to that office. No SVG: it can carry scripts.
  const LOGO_MAX = 1024 * 1024;
  function sniff(buf) {
    if (buf.length > 8 && buf[0] === 0x89 && buf.toString('latin1', 1, 4) === 'PNG') return 'image/png';
    if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.length > 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    return null;
  }
  async function setLogo(m, dataUrl) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const mm = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!mm) return { error: 'type', message: 'Use a PNG, JPG or WebP picture.' };
    const buf = Buffer.from(mm[2], 'base64');
    if (!buf.length) return { error: 'type', message: 'That picture is empty.' };
    if (buf.length > LOGO_MAX) return { error: 'too_big', message: 'That picture is over 1 MB. Try a smaller one.' };
    const mime = sniff(buf);
    if (!mime) return { error: 'type', message: 'That file isn’t a PNG, JPG or WebP picture.' };
    const v = now();
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { logo: buf.toString('base64'), logo_mime: mime, logo_v: v }, prefer: 'return=minimal' });
    return r.ok ? { ok: true, logoV: v } : { error: 'unavailable' };
  }
  async function removeLogo(m) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { logo: null, logo_mime: null, logo_v: null }, prefer: 'return=minimal' });
    return r.ok ? { ok: true } : { error: 'unavailable' };
  }
  async function logo(m) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}&select=logo,logo_mime,logo_v&limit=1`);
    if (!r.ok) return { error: 'unavailable' };
    const x = r.rows[0];
    if (!x?.logo || !['image/png', 'image/jpeg', 'image/webp'].includes(x.logo_mime)) return { none: true };
    return { dataUrl: `data:${x.logo_mime};base64,${x.logo}`, logoV: Number(x.logo_v) || null };
  }
  // ---- profile pictures and colors: each person sets their own. The owner sees everyone's; a team member gets
  // only their own (the dashboard shows them no one else). The browser shrinks a picture before it is sent.
  async function faces(m) {
    if (!enabled || !m?.chatId || !UUID_RE.test(String(m.userId))) return { error: 'unavailable' };
    const r = await rest(`office_members?chat_id=eq.${m.chatId}&status=neq.removed${m.role === 'owner' ? '' : `&user_id=eq.${m.userId}`}&select=email,color,photo,photo_mime&limit=300`);
    if (!r.ok) return { faces: [] }; // columns not added yet (office_faces.sql), or a hiccup: letters on grey
    return { faces: r.rows.map((x) => ({ email: String(x.email || '').toLowerCase(), color: FACE_COLORS.includes(x.color) ? x.color : null, photo: x.photo && ['image/png', 'image/jpeg', 'image/webp'].includes(x.photo_mime) ? `data:${x.photo_mime};base64,${x.photo}` : null })).filter((x) => x.color || x.photo) };
  }
  async function saveFace(m, body) {
    if (!enabled || !m?.chatId || !UUID_RE.test(String(m.userId))) return { error: 'unavailable' };
    const r = await rest(`office_members?user_id=eq.${m.userId}&chat_id=eq.${m.chatId}&status=eq.active`, { method: 'PATCH', body, prefer: 'return=minimal' });
    return r.ok ? { ok: true } : { error: 'unavailable' };
  }
  async function setColor(m, color) {
    const c = color == null || color === '' ? null : String(color).toLowerCase();
    if (c !== null && !FACE_COLORS.includes(c)) return { error: 'color', message: 'Pick one of the listed colors.' };
    const r = await saveFace(m, { color: c });
    return r.error ? r : { ok: true, color: c };
  }
  async function setPhoto(m, dataUrl) {
    const mm = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    const buf = mm ? Buffer.from(mm[1], 'base64') : null, mime = buf?.length ? sniff(buf) : null;
    if (!mime) return { error: 'type', message: 'Use a picture, like a JPG or PNG.' };
    if (buf.length > FACE_MAX) return { error: 'too_big', message: 'That picture is too big. Try a smaller one.' };
    return saveFace(m, { photo: buf.toString('base64'), photo_mime: mime });
  }
  const removePhoto = (m) => saveFace(m, { photo: null, photo_mime: null });

  // Delete: the owner asks, co|op finishes it by hand within 7 days (so one misclick can't wipe a business)
  async function requestDelete(m, typedName) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const b = await business(m.chatId);
    if (!b) return { error: 'unavailable' };
    if (String(typedName || '').trim().toLowerCase() !== b.name.trim().toLowerCase()) return { error: 'confirm', message: 'Type your company name exactly as shown to confirm.' };
    const at = new Date(now()).toISOString();
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { delete_requested_at: at }, prefer: 'return=minimal' });
    return r.ok ? { ok: true, at, name: b.name } : { error: 'unavailable' };
  }
  // the short "about this company" text Agent reads (cached for a minute; '' when nothing is filled in)
  async function profileText(chatId) {
    if (!enabled || !CHAT_RE.test(String(chatId))) return '';
    const hit = profileCache.get(String(chatId));
    if (hit && now() - hit.at < 60_000) return hit.text;
    const r = await rest(`office_businesses?chat_id=eq.${chatId}&select=name,profile&limit=1`);
    if (!r.ok || !r.rows[0]) return '';
    const p = r.rows[0].profile && typeof r.rows[0].profile === 'object' ? r.rows[0].profile : {};
    const L = { phone: 'Phone', email: 'Email', website: 'Website', address: 'Address', hours: 'Hours', about: 'What the company does' };
    const lines = Object.keys(L).filter((k) => typeof p[k] === 'string' && p[k].trim()).map((k) => `- ${L[k]}: ${p[k].trim().slice(0, PROFILE[k])}`);
    if (TONES.includes(p.tone)) lines.push(`- How they like to sound: ${p.tone}`);
    const text = lines.length ? `Company: ${tidy(r.rows[0].name, 80)}\n${lines.join('\n')}` : '';
    profileCache.set(String(chatId), { at: now(), text });
    return text;
  }

  // ---- record a task (best effort: never throws into the caller)
  function cleanSteps(steps) {
    return (Array.isArray(steps) ? steps : []).slice(0, 25).map((s) => ({ what: maskSensitive(tidy(stepOnly(s?.what), 140)), ok: s?.ok === true })).filter((s) => s.what);
  }
  async function logTask(m, task) {
    if (!enabled || !m?.chatId) return { ok: false };
    let site = '';
    try { site = new URL(String(task.url || '')).hostname.replace(/^www\./, ''); } catch { site = ''; }
    const outcome = ['done', 'partial', 'failed', 'cancelled'].includes(task.outcome) ? task.outcome : null;
    if (!outcome) return { ok: false };
    const approval = task.outcome === 'cancelled' && task.denied ? 'denied' : task.auto ? 'auto' : 'approved';
    const n = (x) => Math.max(0, Math.min(99, Number.parseInt(x, 10) || 0));
    const row = {
      chat_id: m.chatId, user_id: m.userId || null, email: m.email || null,
      request: maskSensitive(tidy(task.request, 500)) || null, site: tidy(site, 120) || null,
      outcome, approval, steps: cleanSteps(task.steps), done: n(task.done), total: n(task.total),
    };
    const r = await rest('office_activity', { method: 'POST', body: row, prefer: 'return=minimal' });
    return { ok: r.ok };
  }

  // ---- read: one business; one person unless an owner is asking
  async function activity(m, { person = '', before = '', limit = 30, days = 0 } = {}) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    const q = [`chat_id=eq.${m.chatId}`, 'select=id,ts,email,request,site,outcome,approval,steps,done,total', 'order=id.desc', `limit=${Math.max(1, Math.min(100, Number(limit) || 30))}`];
    if (m.role !== 'owner') q.push(`user_id=eq.${m.userId}`);
    else if (person && UUID_RE.test(person)) q.push(`user_id=eq.${person}`);
    if (/^\d{1,18}$/.test(String(before))) q.push(`id=lt.${before}`);
    if (days > 0) q.push(`ts=gte.${new Date(now() - days * 864e5).toISOString()}`);
    const r = await rest(`office_activity?${q.join('&')}`);
    // rows saved before the log stopped keeping written text are trimmed here too
    return r.ok ? { rows: r.rows.map((x) => (Array.isArray(x.steps) ? { ...x, steps: x.steps.map((s) => ({ ...s, what: stepOnly(s?.what) })) } : x)) } : { error: 'unavailable' };
  }

  // the numbers across the top of the dashboard: last 7 days
  async function summary(m, { person = '' } = {}) {
    const a = await activity(m, { person, limit: 100, days: 7 });
    if (a.error) return a;
    const rows = a.rows;
    const count = (f) => rows.filter(f).length;
    // per day (this computer's time zone, oldest first) for the chart, and who / where for the side cards
    const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
    const days = [];
    for (let i = 6; i >= 0; i--) days.push({ date: dayKey(now() - i * 864e5), done: 0, problems: 0, denied: 0 });
    const byDate = new Map(days.map((d) => [d.date, d]));
    const people = new Map(), sites = new Map();
    for (const r of rows) {
      const d = byDate.get(dayKey(r.ts));
      if (d) { if (r.outcome === 'done') d.done++; else if (r.outcome === 'cancelled') d.denied++; else d.problems++; }
      const e = String(r.email || '').toLowerCase();
      if (e) { const p = people.get(e) || { email: e, tasks: 0, done: 0 }; p.tasks++; if (r.outcome === 'done') p.done++; people.set(e, p); }
      if (r.site) sites.set(r.site, (sites.get(r.site) || 0) + 1);
    }
    return {
      days,
      today: days[6].done + days[6].problems + days[6].denied,
      partial: count((r) => r.outcome === 'partial'),
      people: m.role === 'owner' ? [...people.values()].sort((a, b) => b.tasks - a.tasks).slice(0, 6) : [],
      sites: [...sites.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([site, tasks]) => ({ site, tasks })),
      tasks: rows.length,
      done: count((r) => r.outcome === 'done'),
      problems: count((r) => r.outcome === 'failed' || r.outcome === 'partial'),
      approved: count((r) => r.approval === 'approved'),
      auto: count((r) => r.approval === 'auto'),
      denied: count((r) => r.approval === 'denied'),
      capped: rows.length >= 100, // "100+"
    };
  }

  // The Account page's usage card: this calendar month (server time). Everyone sees their own; the owner also
  // sees the whole office. Counts only: never requests, sites or anything typed.
  async function usage(m) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    const d = new Date(now()); const since = new Date(d.getFullYear(), d.getMonth(), 1).toISOString();
    const q = [`chat_id=eq.${m.chatId}`, `ts=gte.${encodeURIComponent(since)}`, 'select=user_id,outcome,approval', 'limit=5000'];
    if (m.role !== 'owner') q.push(`user_id=eq.${m.userId}`);
    const r = await rest(`office_activity?${q.join('&')}`);
    if (!r.ok) return { error: 'unavailable' };
    const tally = (rows) => ({
      tasks: rows.length,
      done: rows.filter((x) => x.outcome === 'done').length,
      needsLook: rows.filter((x) => x.outcome === 'failed' || x.outcome === 'partial').length,
      approved: rows.filter((x) => x.approval === 'approved').length,
    });
    const mine = tally(r.rows.filter((x) => x.user_id === m.userId));
    const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; // the server's month, so every browser shows the same one
    if (m.role !== 'owner') return { since, month, mine, office: null };
    const people = new Set(r.rows.map((x) => x.user_id).filter(Boolean)).size;
    return { since, month, mine, office: { ...tally(r.rows), activePeople: people }, capped: r.rows.length >= 5000 };
  }

  // The owner's Team list: each person, how much they've used Agent lately, how many Knowledge requests are
  // waiting on the owner, and whether their Agent extension is checking in (see heartbeat below).
  const ACTIVE_MS = 15 * 60_000; // checked in within 15 minutes = Agent is running in their browser right now
  async function team(m) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { people: [] };
    const since = new Date(now() - 30 * 864e5).toISOString();
    const [r, act, kn] = await Promise.all([
      rest(`office_members?chat_id=eq.${m.chatId}&status=neq.removed&select=id,user_id,email,name,role,status,invited_at,joined_at,ext_seen_at,ext_version,ext_removed_at&order=role.desc,email.asc`),
      rest(`office_activity?chat_id=eq.${m.chatId}&ts=gte.${encodeURIComponent(since)}&select=email,ts,outcome,approval&order=ts.desc&limit=2000`),
      rest(`office_knowledge?chat_id=eq.${m.chatId}&status=eq.pending&select=user_id`),
    ]);
    let rr = r;
    // the extension columns not added yet (office_extension.sql not run): still show the team, without them
    if (!rr.ok && rr.status === 400) rr = await rest(`office_members?chat_id=eq.${m.chatId}&status=neq.removed&select=id,user_id,email,name,role,status,invited_at,joined_at&order=role.desc,email.asc`);
    if (!rr.ok) return { error: 'unavailable' };
    // usage per person (by email, as activity is recorded); a missing table or a hiccup just means "no numbers"
    const week = now() - 7 * 864e5, use = new Map();
    for (const a of act.ok ? act.rows : []) {
      const e = String(a.email || '').toLowerCase(); if (!e) continue;
      const u = use.get(e) || { tasks30: 0, tasks7: 0, done7: 0, denied7: 0, lastActive: null };
      const t = Date.parse(a.ts);
      u.tasks30++;
      if (t >= week) { u.tasks7++; if (a.outcome === 'done') u.done7++; if (a.approval === 'denied') u.denied7++; }
      if (!u.lastActive || t > Date.parse(u.lastActive)) u.lastActive = a.ts;
      use.set(e, u);
    }
    const waiting = new Map();
    for (const k of kn.ok ? kn.rows : []) if (k.user_id) waiting.set(k.user_id, (waiting.get(k.user_id) || 0) + 1);
    const ext = (p) => {
      const seen = p.ext_seen_at ? Date.parse(p.ext_seen_at) : 0, gone = p.ext_removed_at ? Date.parse(p.ext_removed_at) : 0;
      const state = gone && gone >= seen ? 'removed' : !seen ? 'none' : now() - seen < ACTIVE_MS ? 'active' : 'idle';
      return { state, seenAt: p.ext_seen_at || null, removedAt: state === 'removed' ? p.ext_removed_at : null, version: p.ext_version || null };
    };
    return {
      people: rr.rows.map((p) => ({
        id: p.user_id || null, memberId: p.id, email: String(p.email), name: p.name || '', role: p.role, status: p.status, invitedAt: p.invited_at, joinedAt: p.joined_at,
        usage: use.get(String(p.email).toLowerCase()) || { tasks30: 0, tasks7: 0, done7: 0, denied7: 0, lastActive: null },
        requests: p.user_id ? waiting.get(p.user_id) || 0 : 0,
        extension: ext(p),
      })),
    };
  }

  // ---- The Agent extension checks in every few minutes while Chrome is open: just "still here", its version,
  // and a hash of its random install code (nothing about what anyone is browsing). Removing the extension opens
  // a "goodbye" link with that code, which marks it removed for the owner straight away.
  const lastBeat = new Map();
  const HEX64 = /^[0-9a-f]{64}$/;
  async function heartbeat(m, { version = '', keyHash = '' } = {}) {
    if (!enabled || !m?.chatId || !UUID_RE.test(String(m.userId)) || !CHAT_RE.test(String(m.chatId))) return { ok: false };
    const key = HEX64.test(keyHash) ? keyHash : '';
    const hit = lastBeat.get(m.userId);
    if (hit && now() - hit.at < 4 * 60_000 && hit.key === key) return { ok: true, skipped: true }; // no need to write every time
    const body = { ext_seen_at: new Date(now()).toISOString(), ext_version: String(version).replace(/[^0-9.]/g, '').slice(0, 20) || null, ext_removed_at: null, ...(key ? { ext_key_hash: key } : {}) };
    const r = await rest(`office_members?user_id=eq.${m.userId}&chat_id=eq.${m.chatId}&status=eq.active`, { method: 'PATCH', body, prefer: 'return=minimal' });
    if (r.ok) { lastBeat.set(m.userId, { at: now(), key }); if (lastBeat.size > 5000) lastBeat.delete(lastBeat.keys().next().value); }
    return { ok: r.ok };
  }
  async function extensionRemoved(keyHash) {
    if (!enabled || !HEX64.test(String(keyHash))) return { ok: false };
    const r = await rest(`office_members?ext_key_hash=eq.${keyHash}&status=neq.removed`, { method: 'PATCH', body: { ext_removed_at: new Date(now()).toISOString() }, prefer: 'return=representation' });
    for (const row of r.ok ? r.rows : []) if (row.user_id) lastBeat.delete(row.user_id);
    return { ok: r.ok, found: r.ok ? r.rows.length : 0 };
  }

  // ---- Team: the owner adds people by email. Each email belongs to ONE office. The person gets an email from
  //      the sign-in service, follows it and sets their OWN password (the owner never sees or sets it).
  const EMAIL_RE = /^[^\s@<>()"',;]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
  const cleanEmail = (e) => String(e ?? '').trim().toLowerCase();
  async function byEmail(email) {
    const r = await rest(`office_members?email=eq.${encodeURIComponent(email)}&select=id,chat_id,user_id,role,status&limit=1`);
    return r.ok ? { row: r.rows[0] || null } : { error: 'unavailable' };
  }
  // ask the sign-in service to email them a "join your office" link
  async function sendInvite(email, { redirectTo, office: officeName } = {}) {
    const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/auth/v1/invite${q}`, { method: 'POST', headers, body: JSON.stringify({ email, data: { office: officeName || '' } }), signal: ctl.signal });
      if (res.ok) return { sent: true };
      let body = ''; try { body = await res.text(); } catch { /* ignore */ }
      // They already have a login, maybe one that never got a password (an earlier invite link that was opened
      // somewhere else, or ran out). Send them a "set your password" link instead, so they can always get in.
      if (res.status === 422 || /already been registered|already registered|email_exists/i.test(body)) return setPasswordLink(email, redirectTo);
      // say WHY in the bot log (Supabase's own error code and message; any email address in it is blanked out)
      let why = ''; try { const j = JSON.parse(body); why = `${j.error_code || j.code || ''} ${j.msg || j.message || j.error_description || ''}`; } catch { why = body; }
      console.warn(`[office] invite email not sent: HTTP ${res.status} ${String(why).replace(/[^\s@"']+@[^\s@"']+/g, '<email>').slice(0, 200)}`);
      if (res.status === 429 || /rate limit/i.test(body)) return { sent: false, emailError: 'rate_limited' };
      return { sent: false, emailError: 'email_failed' };
    } catch (e) { console.warn(`[office] invite email not sent: ${e?.name === 'AbortError' ? 'timed out' : 'could not reach Supabase'}`); return { sent: false, emailError: 'email_failed' }; } finally { clearTimeout(t); }
  }

  async function setPasswordLink(email, redirectTo) {
    const q = redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : '';
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/auth/v1/recover${q}`, { method: 'POST', headers, body: JSON.stringify({ email }), signal: ctl.signal });
      if (res.ok) return { sent: true, existing: true };
      let body = ''; try { body = await res.text(); } catch { /* ignore */ }
      console.warn(`[office] set-password email not sent: HTTP ${res.status} ${String(body).replace(/[^\s@"']+@[^\s@"']+/g, '<email>').slice(0, 200)}`);
      return { sent: false, existing: true, emailError: res.status === 429 || /rate limit|seconds/i.test(body) ? 'rate_limited' : 'email_failed' };
    } catch { return { sent: false, existing: true, emailError: 'email_failed' }; } finally { clearTimeout(t); }
  }

  async function invite(m, { email, name } = {}, opts = {}) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const e = cleanEmail(email);
    if (!EMAIL_RE.test(e) || e.length > 254) return { error: 'bad_email' };
    const nm = tidy(name, 80) || null;
    const found = await byEmail(e);
    if (found.error) return found;
    const row = found.row;
    if (row && String(row.chat_id) !== m.chatId) return { error: 'taken' }; // one email, one office
    if (row && row.status === 'active') return { error: 'already_member' };
    let r;
    if (row) r = await rest(`office_members?id=eq.${row.id}`, { method: 'PATCH', body: { status: 'invited', role: 'employee', ...(nm ? { name: nm } : {}), invited_at: new Date(now()).toISOString(), joined_at: null, user_id: null }, prefer: 'return=minimal' });
    else r = await rest('office_members', { method: 'POST', body: { chat_id: m.chatId, email: e, name: nm, role: 'employee', status: 'invited' }, prefer: 'return=minimal' });
    if (!r.ok) return { error: r.status === 409 ? 'taken' : 'unavailable' };
    const sent = await sendInvite(e, opts);
    return { ok: true, email: e, ...sent };
  }

  async function resend(m, memberId, opts = {}) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    if (!/^\d{1,18}$/.test(String(memberId))) return { error: 'not_found' };
    const r = await rest(`office_members?id=eq.${memberId}&chat_id=eq.${m.chatId}&status=eq.invited&select=email&limit=1`);
    if (!r.ok) return { error: 'unavailable' };
    if (!r.rows[0]) return { error: 'not_found' };
    await rest(`office_members?id=eq.${memberId}&chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { invited_at: new Date(now()).toISOString() }, prefer: 'return=minimal' });
    return { ok: true, email: r.rows[0].email, ...(await sendInvite(String(r.rows[0].email), opts)) };
  }

  // Removing someone cuts them off at once: the dashboard, and the Agent extension (its link to the office).
  async function remove(m, memberId) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    if (!/^\d{1,18}$/.test(String(memberId))) return { error: 'not_found' };
    const r = await rest(`office_members?id=eq.${memberId}&chat_id=eq.${m.chatId}&select=id,user_id,role,status&limit=1`);
    if (!r.ok) return { error: 'unavailable' };
    const row = r.rows[0];
    if (!row || row.status === 'removed') return { error: 'not_found' };
    if (row.role === 'owner') return { error: 'cant_remove_owner' };
    const up = await rest(`office_members?id=eq.${memberId}&chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { status: 'removed' }, prefer: 'return=minimal' });
    if (!up.ok) return { error: 'unavailable' };
    if (row.user_id) {
      await rest(`tenant_users?user_id=eq.${row.user_id}&chat_id=eq.${m.chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
      forget(row.user_id);
    }
    await rest(`office_members?id=eq.${memberId}&chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { color: null, photo: null, photo_mime: null }, prefer: 'return=minimal' }); // their picture goes with them
    return { ok: true, userId: row.user_id || null };
  }

  // First sign-in after an invite: match the login to the invite by its CONFIRMED email, mark them active, and
  // link the login to the office so the Agent extension works for them too.
  async function claim(userId, email, emailConfirmed) {
    if (!enabled || !UUID_RE.test(String(userId))) return { ok: false };
    const e = cleanEmail(email);
    if (!emailConfirmed || !EMAIL_RE.test(e)) return { ok: false };
    const found = await byEmail(e);
    const row = found.row;
    if (!row || row.status === 'removed' || (row.user_id && row.user_id !== userId)) return { ok: false };
    if (!CHAT_RE.test(String(row.chat_id))) return { ok: false };
    let joined = false;
    if (!row.user_id || row.status !== 'active') {
      const up = await rest(`office_members?id=eq.${row.id}&status=neq.removed`, { method: 'PATCH', body: { user_id: userId, status: 'active', joined_at: new Date(now()).toISOString() }, prefer: 'return=minimal' });
      if (!up.ok) return { ok: false };
      joined = true;
    }
    // the extension's link (never overwrites a link this login already has)
    await rest('tenant_users', { method: 'POST', body: { user_id: userId, chat_id: String(row.chat_id) }, prefer: 'return=minimal,resolution=ignore-duplicates' });
    forget(userId);
    return { ok: true, chatId: String(row.chat_id), joined };
  }

  // ---- how many people have joined this office (what Managed bills for). null = couldn't tell.
  async function activeCount(chatId) {
    if (!enabled || !CHAT_RE.test(String(chatId))) return null;
    const r = await rest(`office_members?chat_id=eq.${chatId}&status=eq.active&select=id`);
    return r.ok && Array.isArray(r.rows) ? r.rows.length : null;
  }

  // ---- Does this business also have its own Agent (signed up for it, so it has a plan)? Unknown = no:
  // the link to the Agent dashboard just stays hidden.
  async function hasAgent(chatId) {
    if (!enabled || !/^-?\d{1,20}$/.test(String(chatId ?? ''))) return false;
    const r = await rest(`tenant_plans?chat_id=eq.${chatId}&select=chat_id&limit=1`);
    return !!(r.ok && Array.isArray(r.rows) && r.rows.length);
  }

  // ---- Rules (rules.js): what this office lets Agent do. Read on every plan, so cached briefly.
  // -> rules | null (not an office: no rules) | { error: 'unavailable' } (couldn't check: callers stop)
  const ruleCache = new Map();
  async function rulesFor(chatId) {
    if (!enabled || !CHAT_RE.test(String(chatId ?? ''))) return null;
    const hit = ruleCache.get(String(chatId));
    if (hit && hit.until > now()) return hit.value;
    const r = await rest(`office_businesses?chat_id=eq.${chatId}&select=rules&limit=1`);
    if (!r.ok) return { error: 'unavailable' };
    const value = r.rows[0] ? { ...readRules(r.rows[0].rules), updatedAt: r.rows[0].rules?.updatedAt || null, updatedBy: r.rows[0].rules?.updatedBy || null } : null;
    ruleCache.set(String(chatId), { value, until: now() + Math.min(cacheMs, 30000) });
    if (ruleCache.size > 500) ruleCache.delete(ruleCache.keys().next().value);
    return value;
  }
  async function setRules(m, input) {
    if (!enabled || !m?.chatId) return { error: 'unavailable' };
    if (m.role !== 'owner') return { error: 'owner_only' };
    const c = cleanRules(input);
    if (c.error) return c;
    const stored = { ...c.rules, updatedAt: new Date(now()).toISOString(), updatedBy: m.email || null };
    const r = await rest(`office_businesses?chat_id=eq.${m.chatId}`, { method: 'PATCH', body: { rules: stored }, prefer: 'return=minimal' });
    if (!r.ok) return { error: 'unavailable' };
    ruleCache.delete(String(m.chatId));
    return { ok: true, rules: stored };
  }

  // ---- Account: a person changes the name shown for them (their own row only)
  async function rename(m, name) {
    if (!enabled || !m?.chatId || !UUID_RE.test(String(m.userId))) return { error: 'unavailable' };
    const nm = tidy(name, 80);
    if (!nm) return { error: 'bad_name' };
    const r = await rest(`office_members?user_id=eq.${m.userId}&chat_id=eq.${m.chatId}&status=eq.active`, { method: 'PATCH', body: { name: nm }, prefer: 'return=minimal' });
    if (!r.ok) return { error: 'unavailable' };
    forget(m.userId);
    return { ok: true, name: nm };
  }

  return { enabled, member, forget, sendInvite, business, logTask, activity, summary, team, invite, resend, remove, claim, activeCount, usage, company, setCompany, setAccent, setLogo, removeLogo, logo, faces, setColor, setPhoto, removePhoto, requestDelete, profileText, ACCENTS, rename, hasAgent, rulesFor, setRules, heartbeat, extensionRemoved };
}
