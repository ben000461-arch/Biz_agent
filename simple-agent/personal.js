// Personal accounts: one person, their own AI in their own browser. No office setup, no owner approval.
//
// A personal account is an office of one under the hood, so the extension, the dashboard, the AI choice
// (officeai.js) and the activity list all work unchanged. What's different:
//
//   personal       Personal Free. Their own AI key (or a free/local AI). TRIAL_TASKS tasks on co|op's AI to try
//                  it first, then co|op's AI stops for them. A daily task limit either way.
//   personal_plus  Personal Plus ($15). co|op's AI included up to PLUS_TASKS tasks a month. With their own key,
//                  no daily limit (the normal per-minute limit still applies).
//
// How people get an account (the default): the website's sign-up dialog, Personal tab, sends a request
// (inquiries.js, kind 'personal'). The owner gets a Telegram note and approves it: /personal_approve_<id> makes the
// account and emails a "set your password" link. /personal_deny_<id> closes it.
//
// Optional self-serve sign-up (POST /web/personal/signup {email, name?}, only with PERSONAL_SIGNUP=on) makes the
// account straight away and emails a "set your password" link. Opening that link is what proves the email is theirs; until then nobody can sign in.
// The answer is the same whether or not the email already has an account, so the form can't be used to find out
// who uses co|op.
//
// Spending guards for co|op's AI on free accounts (all counted in the encrypted vault, so a restart doesn't reset):
//   * TRIAL_TASKS per account, ever.
//   * POOL_PER_MONTH free tasks for ALL free accounts together each calendar month. When it's used up, new trial
//     tasks wait until next month (their own key still works).
//   * SIGNUPS_PER_DAY new personal accounts a day, and SIGNUPS_PER_IP_HOUR per visitor address an hour.
// A "task" is a new request (round 1). Follow-up rounds of the same request are free.
import express from 'express';
import { newOfficeId } from './pilots.js';
import { clean, cleanEmail } from './inquiries.js';

export const PERSONAL_PLANS = ['personal', 'personal_plus'];
export const TRIAL_TASKS = 10;
export const FREE_DAILY_TASKS = 20;
export const PLUS_TASKS = 300; // PLACEHOLDER until the API cost per task is measured
export const POOL_PER_MONTH = 300;
export const SIGNUPS_PER_DAY = 100;
export const SIGNUPS_PER_IP_HOUR = 3;
const SERVER = '__server__';
const DAY = 864e5;

export const isPersonalPlan = (key) => PERSONAL_PLANS.includes(key);
const monthKey = (t) => new Date(t).toISOString().slice(0, 7);
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);

export function createPersonal({
  supabaseUrl, supabaseKey, store, office, entitlements, vault,
  inviteOpts = {}, fetchImpl = globalThis.fetch, now = () => Date.now(), log = () => {},
  trialTasks = TRIAL_TASKS, poolPerMonth = POOL_PER_MONTH, freeDaily = FREE_DAILY_TASKS, plusTasks = PLUS_TASKS,
  signupsPerDay = SIGNUPS_PER_DAY, signupsPerIpHour = SIGNUPS_PER_IP_HOUR,
} = {}) {
  const base = String(supabaseUrl || '').trim().replace(/\/+$/, '').replace(/\/rest\/v1$/i, '');
  const key = String(supabaseKey || '').trim();
  const enabled = Boolean(base && key && store && office?.enabled && vault);
  const headers = (prefer) => ({ 'content-type': 'application/json', apikey: key, ...(key.startsWith('eyJ') ? { authorization: `Bearer ${key}` } : {}), ...(prefer ? { Prefer: prefer } : {}) });
  async function rest(path, { method = 'GET', body, prefer } = {}) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await fetchImpl(`${base}/rest/v1/${path}`, { method, headers: headers(prefer), body: body ? JSON.stringify(body) : undefined, signal: ctl.signal });
      let rows = [];
      if (method === 'GET' || /representation/.test(prefer || '')) { try { rows = await res.json(); } catch { rows = []; } }
      return { ok: res.ok, status: res.status, rows: Array.isArray(rows) ? rows : [] };
    } catch { return { ok: false, status: 0, rows: [] }; } finally { clearTimeout(t); }
  }

  // ---- counters (vault: encrypted, survives restarts) ---------------------------------------------------
  const readCount = (id, slot) => Number(vault?.get(String(id), slot)?.n) || 0;
  const writeCount = (id, slot, n) => vault.set(String(id), slot, { n }, { label: 'count' });
  const poolSlot = () => `personal_pool:${monthKey(now())}`;
  const plusSlot = () => `personal_plus:${monthKey(now())}`;
  const daySlot = () => `personal_day:${dayKey(now())}`;

  // What a personal account may do for one new request, before any AI call.
  //   planKey: the entitlement's plan; ownAI: true when they use their own key / local model.
  // -> { ok: true, usesTrial, usesPlus } | { ok: false, status, error, message }
  function check(chatId, planKey, { ownAI = false } = {}) {
    if (!isPersonalPlan(planKey)) return { ok: true };
    const id = String(chatId);
    if (planKey === 'personal' || !ownAI) {
      const today = readCount(id, daySlot());
      if (planKey === 'personal' && today >= freeDaily) return { ok: false, status: 429, error: 'daily_tasks', message: `You’ve used today’s ${freeDaily} tasks on Personal Free. They reset tomorrow, or upgrade to Personal Plus for no daily limit with your own key.` };
    }
    if (ownAI) return { ok: true };
    if (planKey === 'personal_plus') {
      if (readCount(id, plusSlot()) >= plusTasks) return { ok: false, status: 402, error: 'plus_used', message: `You’ve used this month’s ${plusTasks} included tasks. They reset next month, or add your own AI key on your dashboard to keep going now.` };
      return { ok: true, usesPlus: true };
    }
    // Personal Free on co|op's AI: the free trial tasks
    if (readCount(id, 'personal_trial') >= trialTasks) return { ok: false, status: 402, error: 'trial_used', message: `You’ve used your ${trialTasks} free tasks. To keep going, add your own AI key on your dashboard (AI page), or upgrade to Personal Plus.` };
    if (readCount(SERVER, poolSlot()) >= poolPerMonth) return { ok: false, status: 402, error: 'trial_full', message: 'Free trial tasks are full for this month. You can still use your own AI key (add it on your dashboard), or upgrade to Personal Plus.' };
    return { ok: true, usesTrial: true };
  }

  // After a request was planned (it cost an AI call): count it.
  function used(chatId, planKey, c = {}) {
    if (!isPersonalPlan(planKey) || !vault) return;
    const id = String(chatId);
    writeCount(id, daySlot(), readCount(id, daySlot()) + 1);
    if (c.usesTrial) { writeCount(id, 'personal_trial', readCount(id, 'personal_trial') + 1); writeCount(SERVER, poolSlot(), readCount(SERVER, poolSlot()) + 1); }
    if (c.usesPlus) writeCount(id, plusSlot(), readCount(id, plusSlot()) + 1);
  }

  // For the dashboard: what's left.
  function usage(chatId, planKey) {
    if (!isPersonalPlan(planKey)) return null;
    const id = String(chatId);
    return planKey === 'personal'
      ? { plan: 'personal', label: 'Personal Free', trialLeft: Math.max(0, trialTasks - readCount(id, 'personal_trial')), trialTasks, todayUsed: readCount(id, daySlot()), dailyTasks: freeDaily }
      : { plan: 'personal_plus', label: 'Personal Plus', monthUsed: readCount(id, plusSlot()), monthTasks: plusTasks };
  }

  // ---- sign-up -----------------------------------------------------------------------------------------
  // Make the account: an office of one, owner invited, Personal Free. -> { ok, chatId, emailed } | { error }
  async function createAccount(e, who) {
    const chatId = newOfficeId((x) => Boolean(store.get(x)));
    const label = who ? `${who}’s workspace`.slice(0, 80) : 'My workspace';
    const undo = async () => {
      await rest(`office_businesses?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
      await rest(`tenant_plans?chat_id=eq.${chatId}`, { method: 'DELETE', prefer: 'return=minimal' });
      try { store.remove?.(chatId); } catch { /* not there */ }
    };
    try {
      const biz = await rest('office_businesses', { method: 'POST', body: { chat_id: chatId, name: label }, prefer: 'return=minimal' });
      if (!biz.ok) throw new Error('office');
      const mem = await rest('office_members', { method: 'POST', body: { chat_id: chatId, email: e, name: who || null, role: 'owner', status: 'invited' }, prefer: 'return=minimal' });
      if (!mem.ok) throw new Error(mem.status === 409 ? 'taken' : 'owner');
      const bill = await rest('office_billing?on_conflict=chat_id', { method: 'POST', body: { chat_id: chatId, status: 'active', plan: 'personal', seats: 1, updated_at: new Date(now()).toISOString() }, prefer: 'resolution=merge-duplicates,return=minimal' });
      if (!bill.ok) throw new Error('billing');
      if (entitlements?.setPlan) {
        const p = await entitlements.setPlan(chatId, { plan: 'personal', endsAt: null, anchor: new Date(now()).toISOString() });
        if (p.error && p.error !== 'unavailable') throw new Error('plan');
      }
      store.ensure(chatId, { name: label, source: 'personal' });
    } catch (err) {
      await undo();
      log(`[personal] account create failed at ${err.message}`);
      return { error: err.message === 'taken' ? 'taken' : 'unavailable' };
    }
    const sent = typeof office.sendInvite === 'function' ? await office.sendInvite(e, { ...inviteOpts, office: label }) : { sent: false };
    log(`[personal] account ${chatId} created${sent?.sent ? '' : ' (email not sent)'}`);
    return { ok: true, chatId, emailed: Boolean(sent?.sent) };
  }
  const emailTaken = async (e) => {
    const r = await rest(`office_members?email=eq.${encodeURIComponent(e)}&status=neq.removed&select=chat_id&limit=1`);
    return r.ok ? (r.rows[0]?.chat_id || null) : { error: 'unavailable' };
  };

  // Self-serve (PERSONAL_SIGNUP=on only). Same answer whether or not the email already has an account.
  async function signup({ email, name = '' } = {}) {
    if (!enabled) return { error: 'off' };
    const e = cleanEmail(email);
    if (!e) return { error: 'invalid', message: 'That email doesn’t look right.' };
    const taken = await emailTaken(e);
    if (taken?.error) return taken;
    if (taken) {
      // already has an account: send them a fresh sign-in link and answer exactly as for a new account
      if (typeof office.sendInvite === 'function') await office.sendInvite(e, inviteOpts).catch(() => null);
      return { ok: true };
    }
    const r = await createAccount(e, clean(name, 80));
    return r.error === 'taken' ? { ok: true } : r; // lost a race with another sign-up for the same email
  }

  // ---- owner approval (the default way in) -----------------------------------------------------------------
  async function approve(id) {
    if (!enabled) return { error: 'off' };
    const q = await rest(`inquiries?id=eq.${Number(id)}&kind=eq.personal&select=id,name,email,status,chat_id&limit=1`);
    if (!q.ok) return { error: 'unavailable' };
    const req = q.rows[0];
    if (!req) return { error: 'not_found' };
    if (req.chat_id) return { error: 'done', chatId: req.chat_id };
    const e = cleanEmail(req.email);
    if (!e) return { error: 'unavailable' };
    const taken = await emailTaken(e);
    if (taken?.error) return taken;
    if (taken) return { error: 'taken', chatId: taken };
    const r = await createAccount(e, clean(req.name, 80));
    if (r.error) return r;
    await rest(`inquiries?id=eq.${Number(id)}`, { method: 'PATCH', body: { status: 'replied', chat_id: r.chatId }, prefer: 'return=minimal' });
    return { ok: true, chatId: r.chatId, name: req.name, email: e, invited: r.emailed };
  }
  async function deny(id) {
    if (!enabled) return { error: 'off' };
    const r = await rest(`inquiries?id=eq.${Number(id)}&kind=eq.personal&chat_id=is.null&status=eq.new`, { method: 'PATCH', body: { status: 'closed' }, prefer: 'return=representation' });
    if (!r.ok) return { error: 'unavailable' };
    return r.rows[0] ? { ok: true, name: r.rows[0].name } : { error: 'not_found' };
  }
  // Owner commands in Telegram: /personal_approve_<id>, /personal_deny_<id>. null = not a personal command.
  async function adminCommand(text) {
    const t = String(text || '').trim();
    const show = (s) => String(s ?? '').replace(/[/\\]/g, '∕');
    let m;
    if ((m = /^\/personal_approve_(\d{1,12})(@\w+)?$/i.exec(t))) {
      const r = await approve(m[1]);
      if (r.error === 'off') return 'Personal accounts are off (Supabase and the Office dashboard need to be set up).';
      if (r.error === 'not_found') return `No personal request #${m[1]}.`;
      if (r.error === 'done') return `Request #${m[1]} was already approved (account ${r.chatId}).`;
      if (r.error === 'taken') return `That email already has an account (${r.chatId}). Nothing was created.`;
      if (r.error) return 'Couldn’t make the account right now. Nothing was created. Try again in a minute.';
      return [`✅ Personal account made: ${show(r.name)} (account ${r.chatId}), on Personal Free`,
        r.invited ? `Sign-in email sent to ${show(r.email)}.` : `⚠️ The sign-in email didn’t send. They can use "Forgot password" on the sign-in page with ${show(r.email)}.`].join('\n');
    }
    if ((m = /^\/personal_deny_(\d{1,12})(@\w+)?$/i.exec(t))) {
      const r = await deny(m[1]);
      if (r.error === 'not_found') return `No open personal request #${m[1]}.`;
      if (r.error) return 'Couldn’t update that request right now.';
      return `Request #${m[1]} (${show(r.name)}) closed. No email was sent to them.`;
    }
    return null;
  }

  // Personal accounts are for one person: no invites.
  const isPersonalAccount = async (chatId) => {
    try { const ent = await entitlements.get({ chatId: String(chatId) }); return isPersonalPlan(ent?.planKey); } catch { return false; }
  };

  return { enabled, check, used, usage, signup, approve, deny, adminCommand, isPersonalAccount, limits: { trialTasks, poolPerMonth, freeDaily, plusTasks, signupsPerDay, signupsPerIpHour } };
}

// POST /web/personal/signup from the website. Same origin rules and bot field as /web/inquiry.
export function mountPersonal(app, personal, {
  env = process.env, now = () => Date.now(),
  origins = [...String(env.WEB_ORIGINS || '').split(','), env.SITE_URL || ''].map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
} = {}) {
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
    if (t - day.start > DAY) day = { start: t, count: 0 };
    if (day.count >= personal.limits.signupsPerDay) return 'day';
    const arr = (hits.get(ip) || []).filter((x) => t - x < 36e5);
    if (arr.length >= personal.limits.signupsPerIpHour) return 'ip';
    arr.push(t); hits.set(ip, arr); if (hits.size > 5000) hits.clear();
    day.count++;
    return null;
  };
  const DONE = { ok: true, message: 'Check your email for a link to set your password. It can take a minute.' };
  app.options('/web/personal/signup', cors, (_req, res) => res.status(204).end());
  app.post('/web/personal/signup', cors, express.json({ limit: '4kb' }), async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!personal.enabled) return res.status(501).json({ error: 'personal_off', message: 'Personal sign-up isn’t open yet. Email cooptech126@gmail.com to get on the list.' });
    if (clean(req.body?.website, 50)) return res.json(DONE); // the hidden field only bots fill in
    if (!cleanEmail(req.body?.email)) return res.status(400).json({ error: 'invalid', message: 'That email doesn’t look right.' });
    if (req.body?.agree !== true) return res.status(400).json({ error: 'invalid', message: 'Please agree to the Terms and Privacy Policy.' });
    const lim = limited(req.ip || 'x');
    if (lim) return res.status(429).json({ error: 'too_many', message: lim === 'day' ? 'Sign-ups are full for today. Please try again tomorrow.' : 'Too many tries from here. Please wait an hour and try again.' });
    try {
      const r = await personal.signup({ email: req.body.email, name: req.body.name });
      if (r.error === 'invalid') return res.status(400).json({ error: 'invalid', message: r.message });
      if (r.error) return res.status(503).json({ error: 'unavailable', message: 'We couldn’t make your account right now. Please try again in a few minutes.' });
      res.json(DONE);
    } catch (err) {
      console.error('[personal] sign-up failed:', err?.message || 'Error');
      res.status(503).json({ error: 'unavailable', message: 'We couldn’t make your account right now. Please try again in a few minutes.' });
    }
  });
}
