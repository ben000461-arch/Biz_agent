// personal.js tests: limits, counters, sign-up, and the website door. Fake vault, fake Supabase. Not shipped.
import express from 'express';
import { createPersonal, mountPersonal, TRIAL_TASKS, FREE_DAILY_TASKS } from './personal.js';
import { PLANS } from './plans.js';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };

const fakeVault = () => { const m = new Map(); return { get: (c, p) => m.get(`${c}|${p}`) ?? null, set: (c, p, v) => m.set(`${c}|${p}`, v), remove: (c, p) => m.delete(`${c}|${p}`), _m: m }; };
function fakeDb() {
  const db = { tables: { office_members: [], office_businesses: [], office_billing: [], tenant_plans: [] }, fail: null };
  db.fetch = async (url, opts = {}) => {
    const u = new URL(url); const table = u.pathname.replace('/rest/v1/', ''); const method = opts.method || 'GET';
    if (db.fail === table) return new Response('{}', { status: 500 });
    const rows = db.tables[table] || (db.tables[table] = []);
    if (method === 'GET') {
      const email = decodeURIComponent((u.search.match(/email=eq\.([^&]+)/) || [])[1] || '');
      return Response.json(rows.filter((r) => (!email || r.email === email) && r.status !== 'removed'));
    }
    if (method === 'POST') { rows.push(JSON.parse(opts.body)); return new Response(null, { status: 201 }); }
    if (method === 'DELETE') { const id = (u.search.match(/chat_id=eq\.(\d+)/) || [])[1]; db.tables[table] = rows.filter((r) => r.chat_id !== id); return new Response(null, { status: 204 }); }
    return new Response('{}', { status: 200 });
  };
  return db;
}
const fakeStore = () => { const m = new Map(); return { get: (id) => m.get(id), ensure: (id, v) => m.set(id, v), remove: (id) => m.delete(id), _m: m }; };

let t = Date.parse('2027-01-10T12:00:00Z');
function make(extra = {}) {
  const db = fakeDb(); const vault = fakeVault(); const store = fakeStore(); const invites = []; const plans = {};
  const office = { enabled: true, sendInvite: async (e) => { invites.push(e); return { sent: true }; } };
  const entitlements = { setPlan: async (id, { plan }) => { plans[id] = plan; return { ok: true }; }, get: async ({ chatId }) => ({ planKey: plans[chatId] || 'trial' }) };
  const p = createPersonal({ supabaseUrl: 'https://x.supabase.co', supabaseKey: 'service-key-000', store, office, entitlements, vault, fetchImpl: db.fetch, now: () => t, ...extra });
  return { p, db, vault, store, invites, plans };
}

// ---- plans exist and look right
ok(PLANS.personal && PLANS.personal.priceUsd === 0, 'personal plan');
ok(PLANS.personal_plus && PLANS.personal_plus.priceUsd === 15, 'personal plus plan');

// ---- trial tasks on co|op's AI
{
  const { p } = make();
  ok(p.enabled, 'enabled');
  ok(p.check('7001', 'trial').ok, 'non-personal plans untouched');
  for (let i = 0; i < TRIAL_TASKS; i++) { const c = p.check('7001', 'personal'); ok(c.ok && c.usesTrial, `trial task ${i + 1}`); p.used('7001', 'personal', c); }
  const c = p.check('7001', 'personal');
  ok(!c.ok && c.error === 'trial_used' && c.status === 402, 'trial ends after TRIAL_TASKS');
  ok(p.check('7001', 'personal', { ownAI: true }).ok, 'own key still works after the trial');
  ok(p.usage('7001', 'personal').trialLeft === 0, 'usage shows 0 left');
}
// ---- daily limit on Personal Free, also with their own key
{
  const { p } = make();
  for (let i = 0; i < FREE_DAILY_TASKS; i++) p.used('7002', 'personal', { ok: true });
  const c = p.check('7002', 'personal', { ownAI: true });
  ok(!c.ok && c.error === 'daily_tasks' && c.status === 429, 'daily limit with own key on Free');
  t += 864e5; // next day
  ok(p.check('7002', 'personal', { ownAI: true }).ok, 'daily limit resets the next day');
}
// ---- the shared monthly pool
{
  const { p } = make({ poolPerMonth: 3 });
  for (const id of ['7101', '7102', '7103']) { const c = p.check(id, 'personal'); p.used(id, 'personal', c); }
  const c = p.check('7104', 'personal');
  ok(!c.ok && c.error === 'trial_full', 'pool full stops new trial tasks');
  ok(p.check('7104', 'personal', { ownAI: true }).ok, 'pool full: own key still fine');
  t = Date.parse('2027-02-01T00:00:01Z');
  ok(p.check('7104', 'personal').ok, 'pool resets next month');
}
// ---- Personal Plus
{
  const { p } = make({ plusTasks: 2 });
  for (let i = 0; i < 2; i++) { const c = p.check('7201', 'personal_plus'); ok(c.ok && c.usesPlus, 'plus task'); p.used('7201', 'personal_plus', c); }
  const c = p.check('7201', 'personal_plus');
  ok(!c.ok && c.error === 'plus_used', 'plus allowance used');
  for (let i = 0; i < 50; i++) p.used('7201', 'personal_plus', { ok: true });
  ok(p.check('7201', 'personal_plus', { ownAI: true }).ok, 'plus + own key: no daily limit');
  ok(p.usage('7201', 'personal_plus').monthTasks === 2, 'plus usage');
}
// ---- sign-up
{
  const { p, db, invites, plans, store } = make();
  const r = await p.signup({ email: ' Ben@Example.com ', name: 'Ben' });
  ok(r.ok && /^7\d{15}$/.test(r.chatId), 'sign-up makes an office id');
  ok(db.tables.office_members[0].email === 'ben@example.com' && db.tables.office_members[0].role === 'owner', 'owner member, email cleaned');
  ok(db.tables.office_billing[0].plan === 'personal' && db.tables.office_billing[0].seats === 1, 'billing row personal');
  ok(plans[r.chatId] === 'personal', 'entitlement plan personal');
  ok(store.get(r.chatId)?.source === 'personal', 'tenant record');
  ok(invites.length === 1, 'password email sent');
  const again = await p.signup({ email: 'ben@example.com' });
  ok(again.ok && !again.chatId && db.tables.office_businesses.length === 1, 'same email: no second account, same answer');
  ok(invites.length === 2, 'same email: fresh sign-in link');
  ok((await p.signup({ email: 'nope' })).error === 'invalid', 'bad email');
  ok(await p.isPersonalAccount(r.chatId), 'isPersonalAccount');
}
{
  const { p, db, store } = make();
  db.fail = 'office_billing';
  const r = await p.signup({ email: 'x@example.com' });
  ok(r.error === 'unavailable', 'failure reported');
  ok(db.tables.office_businesses.length === 0 && store._m.size === 0, 'failure undone');
}
// ---- the website door
{
  const { p } = make({ signupsPerIpHour: 2 });
  const app = express(); app.set('trust proxy', false);
  mountPersonal(app, p, { origins: ['https://www.co-optech.com'] });
  const srv = app.listen(0); const port = srv.address().port;
  const post = (body, origin = 'https://www.co-optech.com') => fetch(`http://127.0.0.1:${port}/web/personal/signup`, { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) });
  ok((await post({ email: 'a@example.com', agree: true }, 'https://evil.example')).status === 403, 'other sites blocked');
  ok((await post({ email: 'a@example.com' })).status === 400, 'must agree to terms');
  const r1 = await post({ email: 'a@example.com', agree: true });
  ok(r1.status === 200 && (await r1.json()).ok, 'sign-up ok');
  ok((await post({ email: 'bot@example.com', agree: true, website: 'spam' })).status === 200, 'bot field answered quietly');
  ok((await post({ email: 'b@example.com', agree: true })).status === 200, 'second sign-up ok');
  ok((await post({ email: 'c@example.com', agree: true })).status === 429, 'per-address limit');
  srv.close();
}

console.log(`personal: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
