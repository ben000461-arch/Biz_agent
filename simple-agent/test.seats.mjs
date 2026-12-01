// Managed plan wiring through the real web router: the owner confirms the cost before an invite goes out,
// and joining or removing someone updates the people count. (Fake Supabase; billing itself is in test.officebilling.)
import express from 'express';
import { createOffice } from './office.js';
import { mountWebApi } from './webapi.js';

let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) pass++; else { fail++; console.log('  FAIL ', n, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); } };
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const db = {
  office_members: [
    { id: 1, chat_id: '100', email: 'ben@demo.test', user_id: U(1), role: 'owner', status: 'active' },
    { id: 2, chat_id: '100', email: 'sam@demo.test', user_id: U(2), role: 'employee', status: 'active' },
  ],
  office_businesses: [{ chat_id: '100', name: 'Demo' }],
};
let nextId = 10;
const fakeFetch = async (url, opt = {}) => {
  const u = new URL(url); const t = u.pathname.split('/').pop();
  if (u.pathname.startsWith('/auth/v1/invite')) return new Response('{}', { status: 200 });
  const ok = (r) => [...u.searchParams].every(([k, v]) => ['select', 'limit', 'order'].includes(k) || (v.startsWith('eq.') ? String(r[k]).toLowerCase() === v.slice(3).toLowerCase() : v.startsWith('neq.') ? String(r[k]) !== v.slice(4) : true));
  if (opt.method === 'PATCH') { const ch = JSON.parse(opt.body); const hit = (db[t] || []).filter(ok); hit.forEach((r) => Object.assign(r, ch)); return new Response(JSON.stringify(hit), { status: 200 }); }
  if (opt.method === 'POST') { const row = JSON.parse(opt.body); if (t === 'office_members') db[t].push({ id: nextId++, ...row }); return new Response('', { status: 201 }); }
  if (opt.method === 'DELETE') return new Response('', { status: 204 });
  return new Response(JSON.stringify((db[t] || []).filter(ok)), { status: 200 });
};
const office = createOffice({ url: 'https://sb.test', key: 'sb_secret_x', fetchImpl: fakeFetch, cacheMs: 0 });
const tokens = { 'tok-owner-123456789': [U(1), 'ben@demo.test'], 'tok-new-1234567890': [U(5), 'kim@demo.test'] };
const auth = { verify: async (t) => (tokens[t] ? { userId: tokens[t][0], email: tokens[t][1], emailConfirmed: true } : { error: 'unauthorized' }), chatFor: async () => ({ chatId: null, error: 'unlinked' }), forgetLink: () => {} };

// the same decisions server.js makes, around a pretend plan
let plan = 'managed'; const changed = [];
const ops = {
  async officeSeatGate(m, b) {
    if (m.role !== 'owner' || b?.approveCost === true || plan !== 'managed') return null;
    return { status: 409, body: { error: 'confirm_cost', seatCents: 2900, people: await office.activeCount(m.chatId) } };
  },
  async officeSeatsChanged(chatId) { changed.push([chatId, await office.activeCount(chatId)]); },
};
const app = express();
mountWebApi(app, { express, auth, getTenant: (c) => ({ chatId: c }), ops, office, siteOrigin: 'https://co-optech.com' });
const srv = app.listen(0); const port = srv.address().port;
const call = (path, tok, body) => fetch(`http://127.0.0.1:${port}/web${path}`, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', origin: 'https://co-optech.com', authorization: `Bearer ${tok}` }, body: body ? JSON.stringify(body) : undefined });
const tick = () => new Promise((r) => setTimeout(r, 30));

check('people count: two have joined', (await office.activeCount('100')) === 2);
let r = await call('/office/team/invite', 'tok-owner-123456789', { email: 'kim@demo.test' });
let b = await r.json();
check('Managed: an invite first asks the owner to OK the cost', r.status === 409 && b.error === 'confirm_cost' && b.seatCents === 2900 && b.people === 2, b);
check('Managed: nothing is saved or sent before they say yes', !db.office_members.some((m) => m.email === 'kim@demo.test'));
r = await call('/office/team/invite', 'tok-owner-123456789', { email: 'kim@demo.test', approveCost: true });
check('Managed: with the OK the invite goes out', r.status === 200 && db.office_members.some((m) => m.email === 'kim@demo.test' && m.status === 'invited'), await r.text());
check('an invite alone doesn\'t change the bill', changed.length === 0);

r = await call('/office/me', 'tok-new-1234567890'); await tick();
check('when Kim joins, the people count updates (3)', r.status === 200 && changed.length === 1 && changed[0][0] === '100' && changed[0][1] === 3, changed);
r = await call('/office/me', 'tok-new-1234567890'); await tick();
check('signing in again doesn\'t count her twice', changed.length === 1, changed);

const kim = db.office_members.find((m) => m.email === 'kim@demo.test');
r = await call('/office/team/remove', 'tok-owner-123456789', { memberId: String(kim.id) }); await tick();
check('removing her updates the count (2)', r.status === 200 && changed.length === 2 && changed[1][1] === 2, changed);

plan = 'cloud';
r = await call('/office/team/invite', 'tok-owner-123456789', { email: 'lee@demo.test' });
check('Connect/Private: invites go straight out, no cost question', r.status === 200);

// usage card: counts only, owner sees the office, employees only themselves
db.office_activity = [
  { chat_id: '100', user_id: U(1), outcome: 'done', approval: 'approved', request: 'secret words' },
  { chat_id: '100', user_id: U(2), outcome: 'done', approval: 'auto' },
  { chat_id: '100', user_id: U(2), outcome: 'failed', approval: 'approved' },
];
r = await call('/office/usage', 'tok-owner-123456789'); b = await r.json();
check('usage (owner): office totals and their own', r.status === 200 && b.office.tasks === 3 && b.office.done === 2 && b.office.needsLook === 1 && b.office.activePeople === 2 && b.mine.tasks === 1, b);
check('usage: never returns what anyone asked for', !JSON.stringify(b).includes('secret words'));
const sam = await office.usage({ chatId: '100', userId: U(2), role: 'employee' });
check('usage (employee): only their own, no office totals', sam.office === null && sam.mine.tasks === 2 && sam.mine.needsLook === 1, sam);

srv.close();
console.log(`\nseats: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
