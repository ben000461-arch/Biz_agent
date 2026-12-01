// The extension heartbeat and "goodbye" doors, through the real web router (fake Supabase), plus the 503 reason log.
import express from 'express';
import crypto from 'crypto';
import { createOffice } from './office.js';
import { mountWebApi } from './webapi.js';

let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) pass++; else { fail++; console.log('  FAIL ', n, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); } };
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const db = { office_members: [{ id: 1, chat_id: '100', email: 'sam@demo.test', user_id: U(2), role: 'employee', status: 'active' }] };
let down = false;
const fakeFetch = async (url, opt = {}) => {
  if (down) throw new Error('offline');
  const u = new URL(url); const t = u.pathname.split('/').pop();
  const ok = (r) => [...u.searchParams].every(([k, v]) => ['select', 'limit', 'order'].includes(k) || (v.startsWith('eq.') ? String(r[k]) === v.slice(3) : v.startsWith('neq.') ? String(r[k]) !== v.slice(4) : true));
  if (opt.method === 'PATCH') { const ch = JSON.parse(opt.body); const hit = db[t].filter(ok); hit.forEach((r) => Object.assign(r, ch)); return new Response(JSON.stringify(hit), { status: 200 }); }
  return new Response(JSON.stringify((db[t] || []).filter(ok)), { status: 200 });
};
const office = createOffice({ url: 'https://sb.test', key: 'sb_secret_x', fetchImpl: fakeFetch, cacheMs: 0 });
const tokens = { 'tok-sam-1234567890': U(2), 'tok-alone-123456789': U(9) };
const auth = { verify: async (t) => (tokens[t] ? { userId: tokens[t], email: '', emailConfirmed: true } : { error: 'unauthorized' }), chatFor: async (id) => (id === U(2) ? { chatId: '100' } : { chatId: '555' }), forgetLink: () => {} };
const app = express();
mountWebApi(app, { express, auth, getTenant: (c) => ({ chatId: c }), ops: {}, office, siteOrigin: 'https://co-optech.com' });
const srv = app.listen(0); const port = srv.address().port;
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const beat = (tok, body, origin = EXT) => fetch(`http://127.0.0.1:${port}/web/agent/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: JSON.stringify(body) });
const key = crypto.randomBytes(32).toString('hex'), hash = crypto.createHash('sha256').update(key).digest('hex');

let r = await beat('tok-sam-1234567890', { v: '0.10.0', k: key });
const row = db.office_members[0];
check('heartbeat: an office member checking in is recorded', r.status === 200 && row.ext_version === '0.10.0' && !!row.ext_seen_at);
check('heartbeat: only a HASH of the install code is stored, never the code', row.ext_key_hash === hash && !JSON.stringify(db).includes(key));
check('heartbeat: signed out is refused', (await beat(null, { v: '1' })).status === 401);
check('heartbeat: other websites can\'t send one', (await beat('tok-sam-1234567890', { v: '1' }, 'https://evil.test')).status === 403);
check('heartbeat: someone not in an office just gets ok (nothing written)', (await beat('tok-alone-123456789', { v: '1' })).status === 200 && db.office_members.length === 1);
const bye = (k) => fetch(`http://127.0.0.1:${port}/web/agent/bye?k=${k}`);
r = await bye('f'.repeat(64));
check('goodbye: an unknown code changes nothing, still shows the page', r.status === 200 && !row.ext_removed_at);
r = await bye(key); const html = await r.text();
check('goodbye: the real code marks it removed', r.status === 200 && !!row.ext_removed_at && /Agent was removed/.test(html));
check('goodbye: the page runs no scripts and isn\'t cached', /default-src 'none'/.test(r.headers.get('content-security-policy')) && r.headers.get('cache-control') === 'no-store' && !/<script/i.test(html));
check('goodbye: junk in the link is ignored', (await bye('<script>')).status === 200);

// a 503 says why in the log (no token or key in it)
const logs = []; const orig = console.error; console.error = (...a) => logs.push(a.join(' '));
down = true;
const res = await fetch(`http://127.0.0.1:${port}/web/office/me`, { headers: { origin: 'https://co-optech.com', authorization: 'Bearer tok-sam-1234567890' } });
console.error = orig; down = false;
check('503: the bot log says why', res.status === 503 && logs.some((l) => /\[office\] answered 503: couldn’t reach Supabase/.test(l)), logs);
check('503: the log never has the token or key', !logs.some((l) => /tok-sam|sb_secret/.test(l)));
srv.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
