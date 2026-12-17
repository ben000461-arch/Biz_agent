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
    if (table === 'inquiries' && method === 'GET') { const id = Number((u.search.match(/id=eq\.(\d+)/) || [])[1]); return Response.json(rows.filter((r) => r.id === id)); }
    if (table === 'inquiries' && method === 'PATCH') {
      const id = Number((u.search.match(/id=eq\.(\d+)/) || [])[1]); const body = JSON.parse(opts.body);
      const hit = rows.filter((r) => r.id === id && (!/chat_id=is\.null/.test(u.search) || !r.chat_id) && (!/status=eq\.new/.test(u.search) || r.status === 'new'));
      for (const r of hit) Object.assign(r, body);
      return Response.json(hit);
    }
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

// ---- questions are free, page tasks use the trial
{
  const { p } = make();
  ok(p.check('7001', 'trial').ok && p.settle('7001', 'trial', { steps: 3 }).ok, 'non-personal plans untouched');
  for (let i = 0; i < 15; i++) ok(p.settle('7001', 'personal', { steps: 0 }).ok, 'question is free');
  ok(p.usage('7001', 'personal').trialLeft === TRIAL_TASKS, 'questions use no trial tasks');
  for (let i = 0; i < TRIAL_TASKS; i++) ok(p.settle('7001', 'personal', { steps: 2 }).ok, `trial task ${i + 1}`);
  const s = p.settle('7001', 'personal', { steps: 1 });
  ok(!s.ok && s.error === 'trial_used' && /Questions are still free/.test(s.message), 'trial ends after TRIAL_TASKS');
  ok(p.settle('7001', 'personal', { steps: 0 }).ok, 'questions still fine after the trial');
  ok(p.settle('7001', 'personal', { ownAI: true, steps: 2 }).ok, 'own key: page tasks work after the trial');
  ok(p.usage('7001', 'personal').trialLeft === 0, 'usage shows 0 left');
}
// ---- daily caps
{
  const { p } = make({ questionsDaily: 5 });
  for (let i = 0; i < 5; i++) { ok(p.check('7002', 'personal').ok, 'under question cap'); p.settle('7002', 'personal', { steps: 0 }); }
  const c = p.check('7002', 'personal');
  ok(!c.ok && c.error === 'daily_questions' && c.status === 429, 'daily cap on co|op AI');
  ok(p.check('7002', 'personal', { ownAI: true }).ok, 'own key: no question cap');
  for (let i = 0; i < FREE_DAILY_TASKS; i++) p.settle('7002', 'personal', { ownAI: true, steps: 1 });
  ok(p.settle('7002', 'personal', { ownAI: true, steps: 1 }).error === 'daily_tasks', 'Free + own key: daily page-task limit');
  ok(p.settle('7002', 'personal', { ownAI: true, steps: 0 }).ok, 'Free + own key: questions unlimited');
  t += 864e5; // next day
  ok(p.check('7002', 'personal').ok && p.settle('7002', 'personal', { ownAI: true, steps: 1 }).ok, 'daily limits reset the next day');
}
// ---- the shared monthly pool
{
  const { p } = make({ poolPerMonth: 3 });
  for (const id of ['7101', '7102', '7103']) p.settle(id, 'personal', { steps: 1 });
  ok(p.settle('7104', 'personal', { steps: 1 }).error === 'trial_full', 'pool full stops new trial tasks');
  ok(p.settle('7104', 'personal', { steps: 0 }).ok, 'pool full: questions fine');
  t = Date.parse('2027-02-01T00:00:01Z');
  ok(p.settle('7104', 'personal', { steps: 1 }).ok, 'pool resets next month');
}
// ---- Personal Plus
{
  const { p } = make({ plusTasks: 2 });
  for (let i = 0; i < 2; i++) ok(p.settle('7201', 'personal_plus', { steps: 1 }).ok, 'plus task');
  ok(p.settle('7201', 'personal_plus', { steps: 1 }).error === 'plus_used', 'plus allowance used');
  ok(p.settle('7201', 'personal_plus', { steps: 0 }).ok, 'plus: questions free');
  for (let i = 0; i < 50; i++) p.settle('7201', 'personal_plus', { ownAI: true, steps: 1 });
  ok(p.settle('7201', 'personal_plus', { ownAI: true, steps: 1 }).ok, 'plus + own key: no limit');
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

// ---- owner approval from a website request
{
  const { validate, alertText } = await import('./inquiries.js');
  const v = validate({ kind: 'personal', name: 'Maria Lopez', email: 'maria@example.com', message: 'emails' });
  ok(!v.error && v.value.kind === 'personal', 'inquiry kind personal validates');
  ok(/personal_approve_7/.test(alertText({ ...v.value, id: 7 })), 'owner note has the approve command');
  const { p, db, invites, plans } = make();
  db.tables.inquiries = [{ id: 7, kind: 'personal', name: 'Maria Lopez', email: 'maria@example.com', status: 'new', chat_id: null }, { id: 8, kind: 'personal', name: 'Spam', email: 's@example.com', status: 'new', chat_id: null }];
  const reply = await p.adminCommand('/personal_approve_7');
  ok(/Personal account made/.test(reply) && /Sign-in email sent/.test(reply), 'approve reply');
  const req = db.tables.inquiries[0];
  ok(req.status === 'replied' && /^7\d{15}$/.test(req.chat_id), 'request marked done with the account');
  ok(plans[req.chat_id] === 'personal' && invites.includes('maria@example.com'), 'account on Personal Free, email sent');
  ok(/already approved/.test(await p.adminCommand('/personal_approve_7')), 'approve twice');
  ok(/No personal request/.test(await p.adminCommand('/personal_approve_99')), 'unknown request');
  ok(/closed/.test(await p.adminCommand('/personal_deny_8')) && db.tables.inquiries[1].status === 'closed', 'deny');
  ok((await p.adminCommand('/pilot_approve_7')) === null, 'not a personal command');
}

console.log(`personal: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
