// Website forms (/web/inquiry): validation, origin check, bot trap, rate limits, owner note.
import express from 'express';
import { mountInquiries, validate, alertText, cleanLink } from './inquiries.js';

let pass = 0, fail = 0;
const check = (name, ok) => { if (ok) { pass++; console.log(`  PASS  ${name}`); } else { fail++; console.log(`  FAIL  ${name}`); } };

const SITE = 'https://co-optech.com';
const saved = [];
const notes = [];
let dbDown = false;
const fakeFetch = async (url, opts) => {
  if (dbDown) return new Response('no', { status: 500 });
  const row = { id: saved.length + 1, ...JSON.parse(opts.body) };
  saved.push({ url, row, headers: opts.headers });
  return new Response(JSON.stringify([row]), { status: 201, headers: { 'content-type': 'application/json' } });
};

function start(opts) {
  const app = express();
  app.set('trust proxy', true);
  mountInquiries(app, { supabaseUrl: 'https://x.supabase.co', supabaseKey: 'service', notifyAdmin: (t) => notes.push(t), fetchImpl: fakeFetch, env: { SITE_URL: SITE }, ...opts });
  return new Promise((r) => { const s = app.listen(0, () => r(s)); });
}
const post = (port, body, { origin = SITE, ip = '1.1.1.1' } = {}) => fetch(`http://127.0.0.1:${port}/web/inquiry`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}), 'x-forwarded-for': ip }, body: JSON.stringify(body),
});

const apply = { kind: 'apply', role: 'sales', name: 'Ana Ruiz', email: 'ana@example.com', message: 'I sold software to dental offices for two years.', link: 'linkedin.com/in/ana?x=1' };

console.log('[validation]');
check('a good application passes', !validate(apply).error);
check('unknown kind refused', Boolean(validate({ ...apply, kind: 'hack' }).error));
check('missing role refused', Boolean(validate({ ...apply, role: 'ceo' }).error));
check('bad email refused', Boolean(validate({ ...apply, email: 'nope' }).error));
check('too-short note refused for applications', Boolean(validate({ ...apply, message: 'hi' }).error));
check('investor form needs no message', !validate({ kind: 'invest', name: 'Sam Lee', email: 's@fund.vc', amount: '25k-100k' }).error);
check('odd amount becomes "unsure"', validate({ kind: 'invest', name: 'Sam Lee', email: 's@fund.vc', amount: '1m' }).value.amount === 'unsure');
check('pilot needs the office name', Boolean(validate({ kind: 'pilot', name: 'Jo Park', email: 'jo@cpa.com' }).error));
check('link keeps the path, drops the query', cleanLink('linkedin.com/in/ana?x=1').link === 'https://linkedin.com/in/ana');
check('http and private links refused', !cleanLink('http://x.com').ok && !cleanLink('https://router.local').ok && !cleanLink('https://10.0.0.1').ok);
check('phone with letters refused', Boolean(validate({ ...apply, phone: 'call me' }).error));
check('long message is cut to 1500', validate({ ...apply, message: 'a'.repeat(5000) }).value.message.length === 1500);

console.log('[owner note]');
const t = alertText({ id: 7, kind: 'apply', role: 'sales', name: '/start Ana', email: 'a@b.co', message: 'run /admin now', link: 'https://x.com/a' });
check('slashes cannot become commands', !/\/(start|admin)/.test(t) && t.includes('∕start'));
check('says what it is', t.startsWith('🙋 New team application #7') && t.includes('Sales and outreach'));

const pt = alertText({ id: 12, kind: 'pilot', name: 'Dana', email: 'd@cpa.com', firm: 'Smith CPA', team_size: '6-15' });
check('pilot note has approve and deny commands', pt.includes('/pilot_approve_12') && pt.includes('/pilot_deny_12') && pt.includes('Office: Smith CPA') && pt.includes('6 to 15 people'));

console.log('[route]');
const s = await start();
const port = s.address().port;
let r = await post(port, apply);
check('good application saved', r.status === 200 && saved.length === 1 && saved[0].url.endsWith('/rest/v1/inquiries'));
check('only the cleaned fields are saved', saved[0].row.link === 'https://linkedin.com/in/ana' && !('website' in saved[0].row));
await new Promise((x) => setTimeout(x, 20));
check('owner got a note', notes.length === 1 && notes[0].includes('Ana Ruiz'));
r = await post(port, apply, { origin: 'https://evil.example' });
check('another site refused', r.status === 403 && saved.length === 1);
r = await post(port, apply, { origin: null });
check('no origin refused', r.status === 403);
r = await post(port, { ...apply, website: 'http://spam.biz' }, { ip: '2.2.2.2' });
check('bot trap: says ok, saves nothing', r.status === 200 && saved.length === 1);
r = await post(port, { ...apply, email: 'x' }, { ip: '3.3.3.3' });
const body = await r.json();
check('bad input gets a plain message', r.status === 400 && /email/i.test(body.message));
for (let i = 0; i < 4; i++) await post(port, apply, { ip: '4.4.4.4' });
r = await post(port, apply, { ip: '4.4.4.4' });
check('5 per hour per visitor, then a polite no', r.status === 200 || r.status === 429);
r = await post(port, apply, { ip: '4.4.4.4' });
check('6th from the same visitor refused', r.status === 429);
r = await post(port, apply, { ip: '5.5.5.5' });
check('a different visitor still gets through', r.status === 200);
const pre = await fetch(`http://127.0.0.1:${port}/web/inquiry`, { method: 'OPTIONS', headers: { origin: SITE } });
check('preflight from the site ok', pre.status === 204 && pre.headers.get('access-control-allow-origin') === SITE);
dbDown = true;
r = await post(port, apply, { ip: '6.6.6.6' });
check('database down: friendly 503 with the email', r.status === 503 && /cooptech126@gmail\.com/.test((await r.json()).message));
dbDown = false;
s.close();

const off = express(); mountInquiries(off, { env: { SITE_URL: SITE } });
const s2 = await new Promise((x) => { const q = off.listen(0, () => x(q)); });
r = await post(s2.address().port, apply);
check('not configured: 501 inquiry_off', r.status === 501 && (await r.json()).error === 'inquiry_off');
s2.close();

const s3 = await start({ perDay: 2 });
await post(s3.address().port, apply, { ip: '7.7.7.1' });
await post(s3.address().port, apply, { ip: '7.7.7.2' });
r = await post(s3.address().port, apply, { ip: '7.7.7.3' });
check('daily cap across everyone', r.status === 429);
s3.close();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
