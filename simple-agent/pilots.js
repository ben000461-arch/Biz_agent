// Free 30-day pilots for offices.
//
// How a pilot works:
//   1. An office asks on the website (inquiries.js, kind 'pilot'). The owner gets a Telegram note.
//   2. The owner approves it in Telegram: /pilot_approve_<request id>. That creates the office, makes the person
//      who asked its owner, emails them a "set your password" link, and starts the pilot:
//        office_billing  status 'trialing', plan 'managed', no Stripe ids, current_period_end = the end date
//        tenant_plans    plan 'trial', ends_at = the same date (the extension's daily limits and the freeze after)
//   3. During it: up to MAX_PEOPLE people, the normal free-trial daily limits, a days-left banner on the dashboard.
//   4. Seven days before the end, and on the day it ends, the owner gets a Telegram note.
//   5. If the office picks a plan, Stripe's checkout replaces the pilot row (a real subscription id appears) and
//      it's no longer a pilot. If not, the AI stops at the end date; DELETE_AFTER_DAYS later the owner is asked
//      to delete the office's data with one command (/pilot_delete_<office>). Nothing is ever deleted on its own.
//
// Owner commands (Telegram, owner only):
//   /pilots                       every pilot, with days left
//   /pilot_approve_<id>           start a pilot from a website request
//   /pilot_deny_<id>              turn a request down (no email is sent; reply to them yourself if you like)
//   /pilot_extend_<office> <days> add days (1-60) to a pilot
//   /pilot_delete_<office>        delete an ended, unpaid pilot office and everything in it
import crypto from 'crypto';

export const PILOT_DAYS = 30;
export const MAX_PEOPLE = 5;
export const WARN_DAYS = 7;
export const DELETE_AFTER_DAYS = 14;
const DAY = 864e5;
const FILES_BUCKET = 'office-files'; // knowledge.js keeps uploaded files here
const CHAT_RE = /^-?\d{1,20}$/;
export const inert = (s) => String(s ?? '').replace(/[/\\]/g, '∕');

// A pilot is a trialing Managed row with no Stripe subscription behind it.
export const isPilotRow = (row) => Boolean(row && row.status === 'trialing' && !row.stripe_subscription_id);

export function pilotState(row, at = Date.now()) {
  if (!isPilotRow(row)) return null;
  const end = row.current_period_end ? new Date(row.current_period_end).getTime() : null;
  if (!end || Number.isNaN(end)) return { endsAt: null, daysLeft: 0, ended: true, maxPeople: MAX_PEOPLE };
  return { endsAt: new Date(end).toISOString(), daysLeft: Math.max(0, Math.ceil((end - at) / DAY)), ended: at >= end, maxPeople: MAX_PEOPLE };
}

// New offices made from the website get an id the Telegram side can never collide with: 16 digits, starting 7.
export function newOfficeId(exists = () => false) {
  for (let i = 0; i < 20; i++) {
    const id = `7${(BigInt(`0x${crypto.randomBytes(8).toString('hex')}`) % 10n ** 15n).toString().padStart(15, '0')}`;
    if (!exists(id)) return id;
  }
  throw new Error('could not pick an office id');
}

export function createPilots({
  supabaseUrl, supabaseKey, store, office, entitlements, notify = null,
  inviteOpts = {}, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {},
} = {}) {
  const base = String(supabaseUrl || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
  const key = String(supabaseKey || '').trim();
  const enabled = Boolean(base && key && store && office?.enabled);
  const headers = (prefer) => ({ 'content-type': 'application/json', apikey: key, ...(key.startsWith('eyJ') ? { authorization: `Bearer ${key}` } : {}), ...(prefer ? { Prefer: prefer } : {}) });
  async function rest(path, { method = 'GET', body, prefer } = {}) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetchImpl(`${base}/rest/v1/${path}`, { method, headers: headers(prefer), ...(body ? { body: JSON.stringify(body) } : {}), signal: ctl.signal });
      let rows = [];
      if (r.ok && r.status !== 204) { try { const j = await r.json(); rows = Array.isArray(j) ? j : []; } catch { rows = []; } }
      return { ok: r.ok, status: r.status, rows };
    } catch { return { ok: false, status: 0, rows: [] }; } finally { clearTimeout(t); }
  }
  const tell = (text) => { if (typeof notify === 'function') Promise.resolve().then(() => notify(text)).catch(() => log('[pilot] note not sent')); };

  async function billingRow(chatId) {
    const r = await rest(`office_billing?chat_id=eq.${encodeURIComponent(chatId)}&select=chat_id,status,plan,stripe_subscription_id,current_period_end,pilot_warned_at,pilot_ended_at,pilot_delete_asked_at&limit=1`);
    if (!r.ok) return { error: 'unavailable' };
    return { row: r.rows[0] || null };
  }

  // the dashboard and the server's checks: null when this office is not on a pilot
  async function state(chatId) {
    if (!enabled || !CHAT_RE.test(String(chatId))) return null;
    const b = await billingRow(String(chatId));
    if (b.error) return { error: 'unavailable' };
    return pilotState(b.row, now());
  }

  async function approve(id) {
    if (!enabled) return { error: 'off' };
    const q = await rest(`inquiries?id=eq.${Number(id)}&kind=eq.pilot&select=id,name,email,firm,status,chat_id&limit=1`);
    if (!q.ok) return { error: 'unavailable' };
    const req = q.rows[0];
    if (!req) return { error: 'not_found' };
    if (req.chat_id) return { error: 'done', chatId: req.chat_id };
    const email = String(req.email || '').trim().toLowerCase();
    const taken = await rest(`office_members?email=eq.${encodeURIComponent(email)}&select=chat_id,status&limit=1`);
    if (!taken.ok) return { error: 'unavailable' };
    if (taken.rows[0] && taken.rows[0].status !== 'removed') return { error: 'taken', chatId: taken.rows[0].chat_id };

    const chatId = newOfficeId((x) => Boolean(store.get(x)));
    const name = String(req.firm || req.name || 'New office').slice(0, 80);
    const endsAt = new Date(now() + PILOT_DAYS * DAY).toISOString();
    const undo = async () => {
      await rest(`office_businesses?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
      await rest(`tenant_plans?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
      try { store.remove?.(chatId); } catch { /* not there */ }
    };
    try {
      const biz = await rest('office_businesses', { method: 'POST', body: { chat_id: chatId, name }, prefer: 'return=minimal' });
      if (!biz.ok) throw new Error('office');
      const mem = await rest('office_members', { method: 'POST', body: { chat_id: chatId, email, name: String(req.name || '').slice(0, 80) || null, role: 'owner', status: 'invited' }, prefer: 'return=minimal' });
      if (!mem.ok) throw new Error(mem.status === 409 ? 'taken' : 'owner');
      const bill = await rest('office_billing?on_conflict=chat_id', { method: 'POST', body: { chat_id: chatId, status: 'trialing', plan: 'managed', seats: 0, current_period_end: endsAt, updated_at: new Date(now()).toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
      if (!bill.ok) throw new Error('billing');
      if (entitlements?.setPlan) {
        const p = await entitlements.setPlan(chatId, { plan: 'trial', endsAt, anchor: new Date(now()).toISOString() });
        if (p.error && p.error !== 'unavailable') throw new Error('plan');
      }
      store.ensure(chatId, { name, source: 'pilot' });
    } catch (e) {
      await undo();
      log(`[pilot] approve #${id} failed at ${e.message}`);
      return { error: e.message === 'taken' ? 'taken' : 'unavailable' };
    }
    await rest(`inquiries?id=eq.${Number(id)}`, { method: 'PATCH', body: { status: 'replied', chat_id: chatId }, prefer: 'return=minimal' });
    const sent = typeof office.sendInvite === 'function' ? await office.sendInvite(email, { ...inviteOpts, office: name }) : { sent: false };
    log(`[pilot] office ${chatId} started (request #${id})`);
    return { ok: true, chatId, name, email, endsAt, invited: Boolean(sent?.sent), existing: Boolean(sent?.existing) };
  }

  async function deny(id) {
    if (!enabled) return { error: 'off' };
    const r = await rest(`inquiries?id=eq.${Number(id)}&kind=eq.pilot&chat_id=is.null&status=eq.new`, { method: 'PATCH', body: { status: 'closed' }, prefer: 'return=representation' });
    if (!r.ok) return { error: 'unavailable' };
    return r.rows[0] ? { ok: true, name: r.rows[0].firm || r.rows[0].name } : { error: 'not_found' };
  }

  async function list() {
    if (!enabled) return { error: 'off' };
    const r = await rest('office_billing?status=eq.trialing&stripe_subscription_id=is.null&select=chat_id,status,stripe_subscription_id,current_period_end&order=current_period_end.asc&limit=50');
    if (!r.ok) return { error: 'unavailable' };
    const ids = r.rows.map((x) => x.chat_id).filter((x) => CHAT_RE.test(String(x)));
    const names = {};
    if (ids.length) {
      const n = await rest(`office_businesses?chat_id=in.(${ids.join(',')})&select=chat_id,name`);
      for (const b of n.rows) names[b.chat_id] = b.name;
    }
    return { pilots: r.rows.map((x) => ({ chatId: x.chat_id, name: names[x.chat_id] || x.chat_id, ...pilotState(x, now()) })) };
  }

  async function extend(chatId, days) {
    if (!enabled) return { error: 'off' };
    const d = Number(days);
    if (!CHAT_RE.test(String(chatId)) || !Number.isInteger(d) || d < 1 || d > 60) return { error: 'bad' };
    const b = await billingRow(String(chatId));
    if (b.error) return b;
    if (!isPilotRow(b.row)) return { error: 'not_pilot' };
    const from = Math.max(now(), new Date(b.row.current_period_end || 0).getTime() || 0);
    const endsAt = new Date(from + d * DAY).toISOString();
    const up = await rest(`office_billing?chat_id=eq.${chatId}&status=eq.trialing&stripe_subscription_id=is.null`, { method: 'PATCH', body: { current_period_end: endsAt, pilot_warned_at: null, pilot_ended_at: null, pilot_delete_asked_at: null, updated_at: new Date(now()).toISOString() }, prefer: 'return=minimal' });
    if (!up.ok) return { error: 'unavailable' };
    if (entitlements?.setPlan) await entitlements.setPlan(String(chatId), { plan: 'trial', endsAt });
    return { ok: true, endsAt };
  }

  // Delete an ended, unpaid pilot office: its knowledge files, its rows (members, activity, knowledge, rules,
  // billing all go with the office row), the extension links, its plan row and the server's own record.
  // The people's sign-ins stay (an email can be invited somewhere else later); they just no longer belong anywhere.
  async function remove(chatId) {
    if (!enabled) return { error: 'off' };
    if (!CHAT_RE.test(String(chatId))) return { error: 'bad' };
    const b = await billingRow(String(chatId));
    if (b.error) return b;
    const st = pilotState(b.row, now());
    if (!st) return { error: 'not_pilot' };
    if (!st.ended) return { error: 'still_running', daysLeft: st.daysLeft };
    const n = await rest(`office_businesses?chat_id=eq.${chatId}&select=name&limit=1`);
    const name = n.rows[0]?.name || chatId;
    const people = await rest(`office_members?chat_id=eq.${chatId}&select=user_id`);
    const files = await rest(`office_knowledge?chat_id=eq.${chatId}&path=not.is.null&select=path&limit=1000`);
    for (const f of files.rows) {
      const p = String(f.path || '');
      if (!p || p.includes('..')) continue;
      try {
        const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 8000);
        await fetchImpl(`${base}/storage/v1/object/${FILES_BUCKET}/${p.split('/').map(encodeURIComponent).join('/')}`, { method: 'DELETE', headers: headers(), signal: ctl.signal }).finally(() => clearTimeout(tm));
      } catch { /* the rows still go; a leftover file stays private */ }
    }
    await rest(`tenant_users?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
    await rest(`tenant_plans?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
    const del = await rest(`office_businesses?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
    if (!del.ok) return { error: 'unavailable' };
    try { store.remove?.(String(chatId)); } catch { /* not there */ }
    for (const p of people.rows) if (p.user_id) office.forget?.(p.user_id);
    log(`[pilot] office ${chatId} deleted`);
    return { ok: true, name };
  }

  // Once a day or so: the 7-days-left note, the "it ended" note, and the "delete now?" question.
  async function sweep() {
    if (!enabled) return { checked: 0 };
    const r = await rest('office_billing?status=eq.trialing&stripe_subscription_id=is.null&select=chat_id,status,stripe_subscription_id,current_period_end,pilot_warned_at,pilot_ended_at,pilot_delete_asked_at&limit=200');
    if (!r.ok) return { error: 'unavailable' };
    const t = now();
    let sent = 0;
    for (const row of r.rows) {
      const st = pilotState(row, t);
      if (!st || !CHAT_RE.test(String(row.chat_id))) continue;
      const n = await rest(`office_businesses?chat_id=eq.${row.chat_id}&select=name&limit=1`);
      const name = inert(n.rows[0]?.name || row.chat_id);
      const end = new Date(st.endsAt || 0).getTime();
      const mark = async (field) => rest(`office_billing?chat_id=eq.${row.chat_id}&${field}=is.null`, { method: 'PATCH', body: { [field]: new Date(t).toISOString() }, prefer: 'return=representation' });
      if (!st.ended && st.daysLeft <= WARN_DAYS && !row.pilot_warned_at) {
        const m = await mark('pilot_warned_at');
        if (m.rows.length) { tell(`⏳ ${name}'s free pilot ends in ${st.daysLeft} day${st.daysLeft === 1 ? '' : 's'}. A good time to call them.\nMore time: /pilot_extend_${row.chat_id} 14`); sent++; }
      } else if (st.ended && !row.pilot_ended_at) {
        const m = await mark('pilot_ended_at');
        if (m.rows.length) { tell(`🔚 ${name}'s free pilot ended without a plan. Their AI is paused; the dashboard asks them to pick a plan.\nMore time: /pilot_extend_${row.chat_id} 14\nTheir data is kept ${DELETE_AFTER_DAYS} days, then I'll ask you to delete it.`); sent++; }
      } else if (st.ended && t >= end + DELETE_AFTER_DAYS * DAY && !row.pilot_delete_asked_at) {
        const m = await mark('pilot_delete_asked_at');
        if (m.rows.length) { tell(`🗑 ${name}'s pilot ended ${DELETE_AFTER_DAYS} days ago and they haven't picked a plan. Delete their office and everything in it?\n/pilot_delete_${row.chat_id}`); sent++; }
      }
    }
    return { checked: r.rows.length, sent };
  }

  const fmtDate = (iso) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: process.env.TZ || 'America/Los_Angeles' });

  // Telegram commands. Returns the reply, or null when the text isn't one of ours.
  async function adminCommand(text) {
    const t = String(text || '').trim();
    let m;
    if (/^\/pilots(@\w+)?$/i.test(t)) {
      const r = await list();
      if (r.error) return r.error === 'off' ? 'Pilots are off (Supabase and the Office dashboard need to be set up).' : 'Couldn’t read the pilots right now. Try again in a minute.';
      if (!r.pilots.length) return 'No free pilots right now.';
      return ['Free pilots:', ...r.pilots.map((p) => `• ${inert(p.name)}: ${p.ended ? 'ended' : `${p.daysLeft} day${p.daysLeft === 1 ? '' : 's'} left`} (ends ${p.endsAt ? fmtDate(p.endsAt) : '?'})  /pilot_extend_${p.chatId} 14`)].join('\n');
    }
    if ((m = /^\/pilot_approve_(\d{1,12})(@\w+)?$/i.exec(t))) {
      const r = await approve(m[1]);
      if (r.error === 'not_found') return `No pilot request #${m[1]}.`;
      if (r.error === 'done') return `Request #${m[1]} was already approved (office ${r.chatId}).`;
      if (r.error === 'taken') return `That email already belongs to an office (${r.chatId}). Nothing was created.`;
      if (r.error) return 'Couldn’t start the pilot right now. Nothing was created. Try again in a minute.';
      return [`✅ Pilot started: ${inert(r.name)} (office ${r.chatId})`, `Ends ${fmtDate(r.endsAt)} · up to ${MAX_PEOPLE} people`,
        r.invited ? `Sign-in email sent to ${inert(r.email)}.` : `⚠️ The sign-in email didn’t send. They can use "Forgot password" on the sign-in page with ${inert(r.email)}.`].join('\n');
    }
    if ((m = /^\/pilot_deny_(\d{1,12})(@\w+)?$/i.exec(t))) {
      const r = await deny(m[1]);
      if (r.error === 'not_found') return `No open pilot request #${m[1]}.`;
      if (r.error) return 'Couldn’t update that request right now.';
      return `Request #${m[1]} (${inert(r.name)}) closed. No email was sent to them.`;
    }
    if ((m = /^\/pilot_extend_(-?\d{1,20})(@\w+)?(?:\s+(\d{1,3}))?$/i.exec(t))) {
      const r = await extend(m[1], m[3] ? Number(m[3]) : 14);
      if (r.error === 'bad') return 'Usage: /pilot_extend_<office> <days>  (1 to 60 days)';
      if (r.error === 'not_pilot') return 'That office isn’t on a free pilot (it may already be paying).';
      if (r.error) return 'Couldn’t extend it right now.';
      return `Pilot extended. It now ends ${fmtDate(r.endsAt)}.`;
    }
    if ((m = /^\/pilot_delete_(-?\d{1,20})(@\w+)?$/i.exec(t))) {
      const r = await remove(m[1]);
      if (r.error === 'not_pilot') return 'That office isn’t an unpaid pilot. Nothing was deleted.';
      if (r.error === 'still_running') return `That pilot is still running (${r.daysLeft} days left). Nothing was deleted.`;
      if (r.error) return 'Couldn’t delete it right now. Nothing was deleted.';
      return `Deleted ${inert(r.name)}: their office, people list, knowledge, activity and plan. Their sign-ins stay but no longer belong to any office.`;
    }
    return null;
  }

  return { enabled, state, approve, deny, list, extend, remove, sweep, adminCommand };
}
