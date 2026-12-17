// Free pilots (pilots.js): approve, limits, notes, extend, delete. Runs against a tiny in-memory stand-in for
// Supabase's REST API, so no network and no real database.
import { createPilots, pilotState, isPilotRow, newOfficeId, MAX_PEOPLE, PILOT_DAYS } from './pilots.js';

let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } };
const DAY = 864e5;

// ---- a little PostgREST ---------------------------------------------------------------------------------
function fakeDb() {
  const t = { inquiries: [], office_businesses: [], office_members: [], office_billing: [], office_knowledge: [], tenant_users: [], tenant_plans: [] };
  const deletedFiles = [];
  let down = false;
  const match = (row, filters) => filters.every(([col, op, val]) => {
    const v = row[col];
    if (op === 'eq') return String(v ?? '') === val;
    if (op === 'neq') return String(v ?? '') !== val;
    if (op === 'is') return val === 'null' ? v == null : String(v) === val;
    if (op === 'not.is') return val === 'null' ? v != null : String(v) !== val;
    if (op === 'in') return val.replace(/^\(|\)$/g, '').split(',').includes(String(v));
    if (op === 'gte') return String(v) >= val;
    return true;
  });
  async function fetchImpl(url, opts = {}) {
    if (down) return new Response('down', { status: 503 });
    const u = new URL(url);
    if (u.pathname.startsWith('/storage/v1/object/')) { deletedFiles.push(decodeURIComponent(u.pathname.split('/').slice(5).join('/'))); return new Response('{}', { status: 200 }); }
    const table = u.pathname.split('/').pop();
    const rows = t[table];
    if (!rows) return new Response('no table', { status: 404 });
    const filters = [];
    for (const [k, v] of u.searchParams) {
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      const m = /^(not\.is|eq|neq|is|in|gte)\.(.*)$/.exec(v);
      if (m) filters.push([k, m[1], m[2]]);
    }
    const method = opts.method || 'GET';
    const prefer = opts.headers?.Prefer || '';
    const body = opts.body ? JSON.parse(opts.body) : null;
    const reply = (list, status = 200) => new Response(prefer.includes('return=minimal') ? null : JSON.stringify(list), { status: prefer.includes('return=minimal') ? 204 : status });
    if (method === 'GET') return new Response(JSON.stringify(rows.filter((r) => match(r, filters))), { status: 200 });
    if (method === 'POST') {
      const conflict = u.searchParams.get('on_conflict');
      if (conflict) {
        const old = rows.find((r) => r[conflict] === body[conflict]);
        if (old) { if (prefer.includes('ignore-duplicates')) return reply([old], 201); Object.assign(old, body); return reply([old], 201); }
      }
      if (table === 'office_members' && rows.some((r) => r.email === body.email)) return new Response('dup', { status: 409 });
      if (table === 'office_businesses' && rows.some((r) => r.chat_id === body.chat_id)) return new Response('dup', { status: 409 });
      const row = { id: rows.length + 1, ...body };
      rows.push(row);
      return reply([row], 201);
    }
    if (method === 'PATCH') {
      const hit = rows.filter((r) => match(r, filters));
      for (const r of hit) Object.assign(r, body);
      return reply(hit);
    }
    if (method === 'DELETE') {
      const gone = rows.filter((r) => match(r, filters));
      t[table] = rows.filter((r) => !gone.includes(r));
      if (table === 'office_businesses') {
        for (const g of gone) for (const child of ['office_members', 'office_billing', 'office_knowledge']) t[child] = t[child].filter((r) => r.chat_id !== g.chat_id);
      }
      return reply(gone);
    }
    return new Response('?', { status: 400 });
  }
  return { t, fetchImpl, deletedFiles, setDown: (v) => { down = v; } };
}

function fakeStore() {
  const s = {};
  return { get: (id) => s[id] || null, ensure: (id, f) => (s[id] ||= { chatId: id, ...f }), remove: (id) => delete s[id], all: s };
}

let clock = Date.parse('2026-12-10T18:00:00Z');
const db = fakeDb();
const store = fakeStore();
const notes = [];
const invites = [];
const forgot = [];
const plans = [];
const office = { enabled: true, sendInvite: async (email, o) => { invites.push({ email, ...o }); return { sent: true }; }, forget: (u) => forgot.push(u) };
const entitlements = { setPlan: async (chatId, o) => { plans.push({ chatId, ...o }); return { ok: true }; } };
const p = createPilots({ supabaseUrl: 'https://x.supabase.co', supabaseKey: 'service', store, office, entitlements, notify: (x) => notes.push(x), inviteOpts: { redirectTo: 'https://www.co-optech.com/office/' }, fetchImpl: db.fetchImpl, now: () => clock });
const flush = () => new Promise((r) => setTimeout(r, 10));

console.log('[pieces]');
check('a trialing row with no subscription is a pilot', isPilotRow({ status: 'trialing', stripe_subscription_id: null }));
check('a real Stripe trial is not a pilot', !isPilotRow({ status: 'trialing', stripe_subscription_id: 'sub_1' }));
check('paying offices are not pilots', !isPilotRow({ status: 'active' }));
const st = pilotState({ status: 'trialing', current_period_end: new Date(clock + 2.5 * DAY).toISOString() }, clock);
check('days left rounds up', st.daysLeft === 3 && !st.ended && st.maxPeople === MAX_PEOPLE);
check('ended on the end date', pilotState({ status: 'trialing', current_period_end: new Date(clock).toISOString() }, clock).ended);
check('a pilot with no end date counts as ended', pilotState({ status: 'trialing' }, clock).ended);
const id = newOfficeId();
check('new office ids: 16 digits starting with 7', /^7\d{15}$/.test(id));

console.log('[approve]');
db.t.inquiries.push({ id: 1, kind: 'pilot', name: 'Dana Smith', email: 'Dana@SmithLee.com', firm: 'Smith & Lee CPA', status: 'new', chat_id: null });
db.t.inquiries.push({ id: 2, kind: 'apply', name: 'Ana', email: 'ana@x.com', status: 'new', chat_id: null });
let r = await p.adminCommand('/pilot_approve_1');
const office1 = db.t.office_businesses[0];
check('says it started', /Pilot started: Smith & Lee CPA/.test(r) && /Sign-in email sent/.test(r));
check('office created with the office name', office1 && office1.name === 'Smith & Lee CPA' && /^7\d{15}$/.test(office1.chat_id));
const chat = office1.chat_id;
const owner = db.t.office_members[0];
check('the person who asked is the owner (email lowercased)', owner.role === 'owner' && owner.status === 'invited' && owner.email === 'dana@smithlee.com' && owner.chat_id === chat);
const bill = db.t.office_billing[0];
check('billing row: trialing Managed, no Stripe, ends in 14 days', bill.status === 'trialing' && bill.plan === 'managed' && !bill.stripe_subscription_id && Date.parse(bill.current_period_end) === clock + PILOT_DAYS * DAY);
check('extension plan: trial with the same end date', plans[0]?.chatId === chat && plans[0].plan === 'trial' && plans[0].endsAt === bill.current_period_end);
check('the server knows the office', store.get(chat)?.name === 'Smith & Lee CPA');
check('invite email went to them, back to the office page', invites[0]?.email === 'dana@smithlee.com' && invites[0].redirectTo === 'https://www.co-optech.com/office/' && invites[0].office === 'Smith & Lee CPA');
check('request marked done and linked', db.t.inquiries[0].status === 'replied' && db.t.inquiries[0].chat_id === chat);
r = await p.adminCommand('/pilot_approve_1');
check('approving twice does nothing', /already approved/.test(r) && db.t.office_businesses.length === 1);
r = await p.adminCommand('/pilot_approve_2');
check('only pilot requests can be approved', /No pilot request #2/.test(r));
db.t.inquiries.push({ id: 3, kind: 'pilot', name: 'Dana again', email: 'dana@smithlee.com', firm: 'Other', status: 'new', chat_id: null });
r = await p.adminCommand('/pilot_approve_3');
check('an email already in an office is refused, nothing created', /already belongs/.test(r) && db.t.office_businesses.length === 1);
db.t.inquiries.push({ id: 4, kind: 'pilot', name: 'Pat', email: 'pat@law.com', firm: 'Pat Law', status: 'new', chat_id: null });
db.setDown(true);
r = await p.adminCommand('/pilot_approve_4');
db.setDown(false);
check('database down: plain error, nothing half-made', /Couldn’t start/.test(r) && db.t.office_businesses.length === 1);

console.log('[deny]');
r = await p.adminCommand('/pilot_deny_4');
check('deny closes the request', /closed/.test(r) && db.t.inquiries.find((x) => x.id === 4).status === 'closed');
r = await p.adminCommand('/pilot_deny_1');
check('can’t deny an approved one', /No open pilot request/.test(r));

console.log('[state and list]');
let s1 = await p.state(chat);
check('state: 14 days left', s1.daysLeft === 14 && !s1.ended);
check('non-pilot office: null', (await p.state('123456')) === null);
r = await p.adminCommand('/pilots');
check('/pilots lists it with days left', /Smith & Lee CPA: 14 days left/.test(r) && r.includes(`/pilot_extend_${chat} 7`));

console.log('[notes]');
await p.sweep(); await flush();
check('no note on day 1', notes.length === 0);
clock += 11 * DAY + 1000;
await p.sweep(); await flush();
check('3 days left: one note to the owner', notes.length === 1 && /ends in 3 days/.test(notes[0]) && notes[0].includes(`/pilot_extend_${chat} 7`));
await p.sweep(); await flush();
check('…and only once', notes.length === 1);
clock += 3 * DAY;
s1 = await p.state(chat);
check('day 14: ended', s1.ended && s1.daysLeft === 0);
await p.sweep(); await flush();
check('ended note, once', notes.length === 2 && /ended without a plan/.test(notes[1]));
await p.sweep(); await flush();
check('no repeat', notes.length === 2);

console.log('[extend]');
r = await p.adminCommand(`/pilot_extend_${chat} 14`);
const b2 = db.t.office_billing[0];
check('extend from today when it already ended', /extended/.test(r) && Date.parse(b2.current_period_end) === clock + 14 * DAY);
check('extend clears the notes so they can go out again', b2.pilot_warned_at === null && b2.pilot_ended_at === null);
check('extend moves the extension plan too', plans.at(-1).endsAt === b2.current_period_end);
r = await p.adminCommand(`/pilot_extend_${chat} 999`);
check('silly extensions refused', /Usage/.test(r));
r = await p.adminCommand('/pilot_extend_123 5');
check('not a pilot: refused', /isn’t on a free pilot/.test(r));

console.log('[delete]');
r = await p.adminCommand(`/pilot_delete_${chat}`);
check('can’t delete a running pilot', /still running/.test(r) && db.t.office_businesses.length === 1);
clock += 14 * DAY + 1000;
await p.sweep(); await flush();
check('ended again: note', /ended without a plan/.test(notes.at(-1)));
clock += 14 * DAY + 1000;
await p.sweep(); await flush();
check('14 days after: asks to delete, with the command', /Delete their office/.test(notes.at(-1)) && notes.at(-1).includes(`/pilot_delete_${chat}`));
const before = notes.length;
await p.sweep(); await flush();
check('asks only once', notes.length === before);
db.t.office_members[0].user_id = 'u-1';
db.t.office_knowledge.push({ chat_id: chat, path: `${chat}/price-list.pdf` }, { chat_id: chat, path: null });
db.t.tenant_users.push({ user_id: 'u-1', chat_id: chat }, { user_id: 'u-9', chat_id: '555' });
db.t.tenant_plans.push({ chat_id: chat, plan: 'trial' });
r = await p.adminCommand(`/pilot_delete_${chat}`);
check('deleted', /Deleted Smith & Lee CPA/.test(r));
check('office, people, billing, knowledge rows gone', !db.t.office_businesses.length && !db.t.office_members.length && !db.t.office_billing.length && !db.t.office_knowledge.length);
check('uploaded file removed from storage', db.deletedFiles.includes(`${chat}/price-list.pdf`));
check('extension links and plan gone, other offices untouched', db.t.tenant_users.length === 1 && db.t.tenant_users[0].chat_id === '555' && !db.t.tenant_plans.length);
check('server record gone, cached sign-in forgotten', !store.get(chat) && forgot.includes('u-1'));

console.log('[paying office is never a pilot]');
db.t.office_businesses.push({ chat_id: '9001', name: 'Paid Co' });
db.t.office_billing.push({ chat_id: '9001', status: 'active', plan: 'managed', stripe_subscription_id: 'sub_9', current_period_end: new Date(clock - DAY).toISOString() });
r = await p.adminCommand('/pilot_delete_9001');
check('a paying office can’t be deleted with the pilot command', /isn’t an unpaid pilot/.test(r) && db.t.office_businesses.some((x) => x.chat_id === '9001'));
check('…and has no pilot state', (await p.state('9001')) === null);

console.log('[other commands]');
check('unrelated text is not ours', (await p.adminCommand('/pilotsx')) === null && (await p.adminCommand('/plan 1 pro')) === null);
const off = createPilots({});
check('not set up: off', !off.enabled && /Pilots are off/.test(await off.adminCommand('/pilots')));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
