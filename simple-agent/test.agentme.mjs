// The extension popup's /agent/me, the check-in reply carrying the office's rules, and the screen rule.
import express from 'express';
import { createOffice } from './office.js';
import { mountWebApi } from './webapi.js';
import { cleanRules, readRules, rulesSummary, defaultRules } from './rules.js';

let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) pass++; else { fail++; console.log('  FAIL ', n, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); } };
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// rules: screen
check('screen is on by default', defaultRules().screen === true);
check('owner can turn screen off', cleanRules({ ...defaultRules(), screen: false }).rules.screen === false);
check('old saved rules without screen read as on', readRules({ approval: 'task' }).screen === true);
const lines = rulesSummary(readRules({ approval: 'every', screen: false, sites: { mode: 'only', allow: ['docs.google.com'] }, never: { money: true, send: true, delete: false } }));
check('summary in plain words', lines[0] === 'Asks before every step' && /Reads the page only/.test(lines[1]) && lines[2] === 'Works only on 1 approved site' && lines[3] === 'Never allowed to pay or buy or send', lines);

const db = {
  office_members: [{ id: 1, chat_id: '100', email: 'sam@demo.test', user_id: U(2), role: 'employee', status: 'active' }],
  office_businesses: [{ chat_id: '100', name: 'Smith & Lee Law', accent: '#22c55e', logo_v: null, rules: { approval: 'task', screen: false, sites: { mode: 'any', allow: [], block: [] }, never: { money: true } } }],
  office_activity: [{ chat_id: '100', user_id: U(2), outcome: 'done', approval: 'approved', request: 'private words' }, { chat_id: '100', user_id: U(9), outcome: 'done', approval: 'auto' }],
};
const fakeFetch = async (url, opt = {}) => {
  const u = new URL(url); const t = u.pathname.split('/').pop();
  if (opt.method === 'PATCH' || opt.method === 'POST') return new Response('', { status: 200 });
  const ok = (r) => [...u.searchParams].every(([k, v]) => ['select', 'limit', 'order'].includes(k) || (v.startsWith('eq.') ? String(r[k]) === v.slice(3) : true));
  return new Response(JSON.stringify((db[t] || []).filter(ok)), { status: 200 });
};
const office = createOffice({ url: 'https://sb.test', key: 'sb_secret_x', fetchImpl: fakeFetch, cacheMs: 0 });
const tokens = { 'tok-sam-1234567890': [U(2), 'sam@demo.test'], 'tok-solo-123456789': [U(7), 'solo@x.test'] };
const auth = { verify: async (t) => (tokens[t] ? { userId: tokens[t][0], email: tokens[t][1], emailConfirmed: true } : { error: 'unauthorized' }), chatFor: async (uid) => (uid === U(7) ? { chatId: '777' } : { chatId: '100' }), forgetLink: () => {} };
const app = express();
mountWebApi(app, { express, auth, getTenant: (c) => ({ chatId: c }), ops: {}, office, siteOrigin: 'https://co-optech.com', agentOrigins: ['chrome-extension://napbljbdhegkokojhelicnpbmddkdnhp'] });
const srv = app.listen(0); const port = srv.address().port;
const get = (tok) => fetch(`http://127.0.0.1:${port}/web/agent/me`, { headers: { authorization: `Bearer ${tok}`, origin: 'chrome-extension://napbljbdhegkokojhelicnpbmddkdnhp' } });

let r = await get('nope');
check('not signed in: refused', r.status === 401);
r = await get('tok-sam-1234567890'); let b = await r.json();
check('office member: office name, color and role', r.status === 200 && b.office.name === 'Smith & Lee Law' && b.office.accent === '#22c55e' && b.office.role === 'employee', b);
check('usage is their own only', b.usage.tasks === 1 && b.usage.done === 1, b.usage);
check('rules come from the office', b.rules.approval === 'task' && b.rules.screen === false && b.rules.lines[0] === 'Asks once before each task', b.rules);
check('never sends what anyone asked for', !JSON.stringify(b).includes('private words'));
r = await get('tok-solo-123456789'); b = await r.json();
check('not in an office: no office, personal switches stay', r.status === 200 && b.office === null);
r = await fetch(`http://127.0.0.1:${port}/web/agent/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer tok-sam-1234567890', origin: 'chrome-extension://napbljbdhegkokojhelicnpbmddkdnhp' }, body: JSON.stringify({ v: '0.11.0', k: 'a'.repeat(64) }) });
b = await r.json();
check('check-in reply carries the office rules', r.status === 200 && b.rules?.screen === false && b.rules?.approval === 'task', b);
srv.close();
console.log(`\nagent me: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
