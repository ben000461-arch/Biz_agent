// Office AI plans in billing.js: checkout, status, portal, and the webhook writing office_billing.
// Run: node test.officebilling.mjs   (no network: Stripe and Supabase are fakes)
import crypto from 'node:crypto';
import express from 'express';
import { mountBilling, cleanOfficeUrl } from './billing.js';

let pass = 0, fail = 0;
const ok = (c, name) => { if (c) pass++; else { fail++; console.log('FAIL', name); } };

const WH = 'whsec_test';
const ENV = {
  STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: WH,
  STRIPE_PRICE_OFFICE_CLOUD: 'price_cloud', STRIPE_PRICE_OFFICE_LOCAL: 'price_local', STRIPE_PRICE_OFFICE_LOCAL_SETUP: 'price_setup',
  OFFICE_APP_URL: 'https://www.co-optech.com/office/',
};

function world(env = ENV) {
  const db = { office_billing: new Map(), stripe_events: new Set(), billing_accounts: new Map() };
  const calls = []; const alerts = []; const setPlans = [];
  const subs = new Map();
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url); const method = opts.method || 'GET';
    const json = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (u.host === 'api.stripe.com') {
      const path = u.pathname.replace('/v1/', '');
      const form = new URLSearchParams(opts.body || '');
      calls.push({ method, path, form });
      if (path === 'checkout/sessions') return json(200, { url: 'https://checkout.stripe.com/c/pay/cs_test_1' });
      if (path === 'billing_portal/sessions') return json(200, { url: 'https://billing.stripe.com/p/session/x' });
      if (path.startsWith('prices/')) return json(200, { unit_amount: { price_cloud: 12900, price_local: 9900, price_setup: 300000 }[path.slice(7)], currency: 'usd' });
      if (path.startsWith('subscriptions/')) return json(200, subs.get(decodeURIComponent(path.slice(14))));
      if (path.startsWith('customers/')) return json(200, { email: 'owner@acme.test' });
      return json(404, {});
    }
    // Supabase
    const table = u.pathname.split('/').pop();
    const q = u.searchParams;
    if (table === 'office_billing') {
      if (method === 'GET') {
        const chat = (q.get('chat_id') || '').replace('eq.', ''); const cust = (q.get('stripe_customer_id') || '').replace('eq.', '');
        const rows = [...db.office_billing.values()].filter((r) => (chat ? r.chat_id === chat : r.stripe_customer_id === cust));
        return json(200, rows);
      }
      const row = JSON.parse(opts.body); db.office_billing.set(row.chat_id, { ...(db.office_billing.get(row.chat_id) || {}), ...row }); return json(201, null);
    }
    if (table === 'stripe_events') {
      if (method === 'GET') return json(200, db.stripe_events.has((q.get('id') || '').replace('eq.', '')) ? [{}] : []);
      db.stripe_events.add(JSON.parse(opts.body).id); return json(201, null);
    }
    if (table === 'billing_accounts') return json(200, []);
    return json(404, {});
  };
  const app = express();
  const b = mountBilling(app, {
    auth: { verify: async () => ({ error: 'unauthorized' }), chatFor: async () => ({}) },
    entitlements: { setPlan: async (...a) => { setPlans.push(a); return {}; }, get: async () => ({}) },
    supabaseUrl: 'https://sb.test', supabaseKey: 'service', env, fetchImpl, notify: (t) => alerts.push(t),
  });
  return { app, b, db, calls, alerts, setPlans, subs };
}

async function listen(app) {
  return new Promise((r) => { const s = app.listen(0, () => r(s)); });
}
function signed(evt, secret = WH, t = Math.floor(Date.now() / 1000)) {
  const body = JSON.stringify(evt);
  const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
  return { body, header: `t=${t},v1=${sig}` };
}
async function hook(server, evt, secret) {
  const { body, header } = signed(evt, secret);
  const r = await fetch(`http://127.0.0.1:${server.address().port}/stripe-webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': header }, body });
  return { status: r.status, body: await r.json() };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

// ---- helpers
ok(cleanOfficeUrl('https://x.test/office/?a=1#b') === 'https://x.test/office/', 'office url drops query and hash');
ok(cleanOfficeUrl('javascript:alert(1)') === 'https://www.co-optech.com/office/', 'office url refuses non-http');

// ---- off when no office price
{
  const w = world({ STRIPE_SECRET_KEY: 'sk_test_x' });
  ok(w.b.office.enabled === false, 'off without STRIPE_PRICE_OFFICE_CLOUD');
  ok((await w.b.office.status('111')).available === false, 'status says unavailable when off');
  ok((await w.b.office.checkout('111', { plan: 'cloud' })).error === 'off', 'checkout off');
}

// ---- local model off when its prices are missing
{
  const w = world({ ...ENV, STRIPE_PRICE_OFFICE_LOCAL_SETUP: '' });
  const st = await w.b.office.status('111');
  ok(st.offers.cloud === true && st.offers.local === false, 'local hidden without setup price');
  ok((await w.b.office.checkout('111', { plan: 'local' })).error === 'unknown_plan', 'local checkout refused without setup price');
}

// ---- status and checkout
{
  const w = world();
  ok(w.b.office.enabled === true, 'office billing on');
  const st = await w.b.office.status('111');
  ok(st.available && st.plan === null && st.offers.local === true, 'fresh office has no plan, both offers');
  ok(st.prices.cloud.cents === 12900 && st.prices.setup.cents === 300000, 'prices come from Stripe');
  ok((await w.b.office.checkout('111', { plan: 'gold' })).error === 'unknown_plan', 'unknown plan refused');

  const c = await w.b.office.checkout('111', { plan: 'cloud', email: 'owner@acme.test' });
  ok(/^https:\/\/checkout\.stripe\.com\//.test(c.url), 'cloud checkout url');
  const f = w.calls.find((x) => x.path === 'checkout/sessions').form;
  ok(f.get('mode') === 'subscription', 'subscription mode');
  ok(f.get('line_items[0][price]') === 'price_cloud' && !f.get('line_items[1][price]'), 'cloud = one line item');
  ok(f.get('subscription_data[metadata][office]') === '1' && f.get('subscription_data[metadata][chat_id]') === '111', 'subscription tagged as office');
  ok(f.get('customer_email') === 'owner@acme.test', 'owner email prefilled');
  ok(f.get('success_url') === 'https://www.co-optech.com/office/?billing=success#account', 'returns to Office account page');
  ok(!f.get('client_reference_id') || f.get('client_reference_id') === '111', 'reference is the office');

  w.calls.length = 0;
  await w.b.office.checkout('111', { plan: 'local' });
  const g = w.calls.find((x) => x.path === 'checkout/sessions').form;
  ok(g.get('line_items[0][price]') === 'price_local' && g.get('line_items[1][price]') === 'price_setup', 'local = monthly + one-time setup');
  ok((await w.b.office.portal('111')).error === 'no_billing', 'no portal before paying');
}

// ---- webhook: checkout completed -> office_billing, never the Agent plan
{
  const w = world(); const server = await listen(w.app);
  try {
    w.subs.set('sub_1', { id: 'sub_1', customer: 'cus_1', status: 'active', metadata: { chat_id: '111', office: '1', plan: 'local' }, items: { data: [{ price: { id: 'price_local' }, current_period_end: 1900000000 }] } });
    const bad = await hook(server, { id: 'evt_0', type: 'checkout.session.completed', data: { object: {} } }, 'whsec_wrong');
    ok(bad.status === 400, 'bad signature refused');

    const r = await hook(server, { id: 'evt_1', type: 'checkout.session.completed', data: { object: { mode: 'subscription', subscription: 'sub_1', client_reference_id: '111', metadata: { chat_id: '111', kind: 'office_local' } } } });
    ok(r.status === 200, 'office checkout event accepted');
    const row = w.db.office_billing.get('111');
    ok(row && row.plan === 'local' && row.status === 'active' && row.stripe_customer_id === 'cus_1', 'office plan saved');
    ok(Boolean(row.setup_paid_at), 'setup paid time recorded');
    ok(w.setPlans.length === 0, 'Agent plans untouched');
    await tick();
    ok(w.alerts.some((t) => /New office: Office AI: local model/.test(t) && /\[TEST\]/.test(t)), 'owner alerted, marked test');

    const dup = await hook(server, { id: 'evt_1', type: 'checkout.session.completed', data: { object: {} } });
    ok(dup.body.duplicate === true, 'same event twice is ignored');

    const st = await w.b.office.status('111');
    ok(st.plan === 'local' && st.label === 'Office AI: local model' && st.hasBilling, 'status shows the plan');
    ok((await w.b.office.checkout('111', { plan: 'cloud' })).error === 'already', 'no second plan while one is live');
    ok(/^https:\/\/billing\.stripe\.com\//.test((await w.b.office.portal('111')).url), 'portal opens after paying');

    // cancel later: subscription.deleted found by customer id (no metadata)
    const before = w.alerts.length;
    const d = await hook(server, { id: 'evt_2', type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'canceled', metadata: {}, items: { data: [{ price: { id: 'price_local' } }] } } } });
    ok(d.status === 200 && w.db.office_billing.get('111').status === 'canceled', 'cancel recorded via customer lookup');
    ok((await w.b.office.status('111')).plan === null, 'cancelled office shows no plan');
    await tick();
    ok(w.alerts.length > before && /Office plan ended/.test(w.alerts.at(-1)), 'owner told it ended');

    // an Agent-plan event with Agent billing off is ignored safely
    const a = await hook(server, { id: 'evt_3', type: 'customer.subscription.updated', data: { object: { id: 'sub_9', customer: 'cus_9', status: 'active', metadata: { chat_id: '222' }, items: { data: [{ price: { id: 'price_pro' } }] } } } });
    ok(a.status === 200 && w.setPlans.length === 0 && !w.db.office_billing.has('222'), 'non-office event ignored when Agent billing is off');
  } finally { server.close(); }
}

// ---- nothing sensitive in the code paths
{
  const src = (await import('node:fs')).readFileSync(new URL('./billing.js', import.meta.url), 'utf8');
  ok(!/log\([^)]*secretKey(?!\.startsWith)/.test(src) && !/console\.(log|error)\([^)]*req\.body/.test(src), 'no keys or bodies logged');
}

console.log(`office billing: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
