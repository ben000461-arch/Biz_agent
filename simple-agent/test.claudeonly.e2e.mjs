// co|op's AI is Claude only: when Claude is busy, nothing goes to the backup provider. Real server, fake AIs.
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

let pass = 0, fail = 0;
const check = (n, c, d = '') => { if (c) { pass++; console.log(`  PASS  ${n}`); } else { fail++; console.log(`  FAIL  ${n}${d ? `\n        ${String(d).slice(0, 400)}` : ''}`); } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const readBody = (req) => new Promise((r) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => r(b)); });
const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
const base = 46100 + Math.floor(Math.random() * 400);
const P = { app: base, tg: base + 1, ollama: base + 2, sb: base + 3, google: base + 4, groq: base + 5, local: base + 6 };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'og-'));
const KEY = 'a'.repeat(64);
const EXT = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const SITE = 'https://www.co-optech.com';
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TOK = { owner: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJvIn0.sigowner1', emp: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJlIn0.sigemp111' };
const people = { [TOK.owner]: { id: U(1), role: 'owner', email: 'ben@demo.test' }, [TOK.emp]: { id: U(2), role: 'employee', email: 'sam@demo.test' } };

const tg = http.createServer(async (req, res) => { await readBody(req); json(res, 200, { ok: true, result: {} }); });
const ollama = http.createServer(async (req, res) => { await readBody(req); json(res, 200, { message: { content: '{}' } }); });

// ---- fake Supabase: two people in office 333
let rules = { sites: { mode: 'any', allow: [], block: [] }, approval: 'small', never: { money: true, send: false, delete: false }, google: true };
const mem = [], acts = [];
const hit = (r, u) => [...u.searchParams].every(([k, v]) => ['select', 'order', 'limit', 'on_conflict', 'ts'].includes(k) ? true : k === 'or' ? r.status === 'approved' || (r.status === 'pending' && v.includes(r.user_id)) : v.startsWith('eq.') ? String(r[k]) === v.slice(3) : v.startsWith('in.') ? v.slice(4, -1).split(',').includes(String(r[k])) : true);
const sb = http.createServer(async (req, res) => {
  const raw = await readBody(req); const u = new URL(req.url, 'http://x');
  if (u.pathname === '/rest/v1/office_memory') {
    if (req.method === 'POST') { const out = []; for (const r of [].concat(JSON.parse(raw))) if (!mem.some((x) => x.key === r.key)) { const n = { ts: new Date().toISOString(), uses: 0, ...r }; mem.unshift(n); out.push(n); } return json(res, 201, out); }
    const rows = mem.filter((r) => hit(r, u));
    if (req.method === 'PATCH') { rows.forEach((r) => Object.assign(r, JSON.parse(raw))); res.writeHead(204); return res.end(); }
    return json(res, 200, rows);
  }
  if (u.pathname === '/rest/v1/office_activity') {
    if (req.method === 'POST') { acts.unshift({ id: acts.length + 1, ts: new Date().toISOString(), ...JSON.parse(raw) }); return json(res, 201, []); }
    return json(res, 200, acts.filter((r) => hit(r, u)));
  }
  const uid = (u.searchParams.get('user_id') || '').replace('eq.', '');
  const p = Object.values(people).find((x) => x.id === uid);
  if (u.pathname === '/auth/v1/user') { const t = (req.headers.authorization || '').replace(/^Bearer /, ''); const who = people[t]; return who ? json(res, 200, { id: who.id, email: who.email, email_confirmed_at: '2026-01-01' }) : json(res, 401, {}); }
  if (u.pathname === '/rest/v1/tenant_users') return json(res, 200, p ? [{ chat_id: 333 }] : []);
  if (u.pathname === '/rest/v1/office_members') return json(res, 200, p ? [{ chat_id: 333, role: p.role, email: p.email, name: '' }] : []);
  if (u.pathname === '/rest/v1/office_businesses') return json(res, 200, u.searchParams.get('chat_id') === 'eq.333' ? [{ rules, name: 'Demo', accent: null }] : []);
  json(res, 200, []);
});

// ---- fake Google
const g = { drafts: [], events: [], revoked: [], tokens: 0, calendarReads: 0 };
const google = http.createServer(async (req, res) => {
  const raw = await readBody(req); const u = new URL(req.url, 'http://x');
  if (u.pathname === '/token') {
    const p = new URLSearchParams(raw);
    if (p.get('grant_type') === 'authorization_code') { g.tokens++; return p.get('code') === 'GOOD' ? json(res, 200, { access_token: `AT${g.tokens}`, refresh_token: `RT${g.tokens}`, expires_in: 3600, scope: 'https://www.googleapis.com/auth/gmail.compose https://www.googleapis.com/auth/calendar.events' }) : json(res, 400, { error: 'invalid_grant' }); }
    return json(res, 200, { access_token: 'ATR', expires_in: 3600 });
  }
  if (u.pathname === '/revoke') { g.revoked.push(u.searchParams.get('token')); return json(res, 200, {}); }
  if (u.pathname === '/gmail/users/me/profile') return json(res, 200, { emailAddress: 'sam.personal@gmail.test' });
  if (u.pathname === '/gmail/users/me/drafts' && req.method === 'POST') { g.drafts.push({ auth: req.headers.authorization, raw: Buffer.from(JSON.parse(raw).message.raw, 'base64url').toString('utf8') }); return json(res, 200, { id: 'd1' }); }
  if (u.pathname === '/calendar/calendars/primary/events' && req.method === 'POST') { g.events.push(JSON.parse(raw)); return json(res, 200, { id: 'ev1' }); }
  if (u.pathname === '/calendar/calendars/primary/events') { g.calendarReads++; return json(res, 200, { items: [{ id: 'x', summary: 'Dentist', start: { dateTime: '2027-01-07T17:00:00Z' }, end: { dateTime: '2027-01-07T18:00:00Z' } }] }); }
  json(res, 404, {});
});

// ---- fake AI: answers with whatever plan the test sets, and remembers the prompt
let nextPlan = { say: 'ok', steps: [] }, nextText = null; const prompts = [];
const groq = http.createServer(async (req, res) => {
  const body = JSON.parse(await readBody(req));
  prompts.push(body.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n'));
  json(res, 200, { choices: [{ message: { content: nextText ?? JSON.stringify(nextPlan) } }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
});
// ---- a fake local model in the office (OpenAI-style chat)
let localDown = false; const localCalls = [];
const localModel = http.createServer(async (req, res) => {
  const body = JSON.parse(await readBody(req) || '{}'); localCalls.push(body);
  if (localDown) { res.destroy(); return; }
  json(res, 200, { choices: [{ message: { content: JSON.stringify(body.max_tokens <= 20 ? { ok: true } : { say: 'Local model here.', steps: [{ do: 'click', id: 'e1' }] }) } }] });
});
for (const [s, p] of [[tg, P.tg], [ollama, P.ollama], [sb, P.sb], [google, P.google], [groq, P.groq], [localModel, P.local]]) await new Promise((r) => s.listen(p, r));

const tenantsFile = path.join(tmp, 'data', 'tenants.json');
fs.mkdirSync(path.dirname(tenantsFile), { recursive: true });
const t = (id, name) => ({ chatId: String(id), name, isAdmin: id === 111, createdAt: new Date().toISOString(), tools: ['files', 'utilities'], instructions: '', schemaVersion: 3, tz: 'America/Los_Angeles' });
fs.writeFileSync(tenantsFile, JSON.stringify({ invites: {}, tenants: { 111: t(111, 'Admin'), 333: t(333, 'Demo') } }));
const gv = `http://127.0.0.1:${P.google}`;
// a fake Claude that is busy until told otherwise
let busy = true; const claudeCalls = [];
const claude = http.createServer(async (req, res) => { claudeCalls.push(JSON.parse(await readBody(req))); return busy ? json(res, 529, { error: {} }) : json(res, 200, { choices: [{ message: { content: nextText ?? JSON.stringify(nextPlan) } }], usage: {} }); });
await new Promise((r) => claude.listen(base + 7, r));
const proc = spawn('node', ['server.js'], {
  cwd: path.dirname(new URL(import.meta.url).pathname),
  env: {
    ...process.env, GROQ_API_KEY: 'gsk_test', GROQ_API_BASE: `http://127.0.0.1:${P.groq}`, HOME: tmp,
    TELEGRAM_BOT_TOKEN: 'T', ADMIN_TELEGRAM_ID: '111', TELEGRAM_WEBHOOK_SECRET: 's', TELEGRAM_API_BASE: `http://127.0.0.1:${P.tg}`, OLLAMA_HOST: `http://127.0.0.1:${P.ollama}`,
    PORT: String(P.app), TENANTS_FILE: tenantsFile, WORKSPACES_DIR: path.join(tmp, 'ws'), CONNECTIONS_FILE: path.join(tmp, 'conn.json'),
    SITE_URL: `${SITE}/`, SUPABASE_URL: `http://127.0.0.1:${P.sb}`, SUPABASE_SERVICE_KEY: 'sb_secret_test',
    PUBLIC_URL: 'https://api.test', GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'csecret', TOKEN_ENCRYPTION_KEY: KEY,
    GOOGLE_AUTH_BASE: `${gv}/auth`, GOOGLE_TOKEN_URL: `${gv}/token`, GOOGLE_REVOKE_URL: `${gv}/revoke`, GMAIL_API_BASE: `${gv}/gmail`, CALENDAR_API_BASE: `${gv}/calendar`,
    OFFICE_APP_URL: 'https://www.co-optech.com/office/', OFFICE_CACHE_MS: '1', AGENT_MODEL: 'claude-test', AGENT_MODEL_BASE: `http://127.0.0.1:${base + 7}`, AGENT_MODEL_KEY: 'k', OFFICE_AI_ALLOW_PRIVATE: '1',
    AGENT_TICK_MS: '600000', EVENT_POLL_MS: '600000', SIGNUP_POLL_MS: '600000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = ''; proc.stdout.on('data', (d) => (log += d)); proc.stderr.on('data', (d) => (log += d));
for (let i = 0; i < 80; i++) { try { if ((await fetch(`http://127.0.0.1:${P.app}/health`)).ok) break; } catch {} await wait(100); }

async function call(p, { tok = TOK.emp, origin, body, method = 'POST' } = {}) {
  const o = origin ?? (p.startsWith('/web/agent') ? EXT : SITE);
  const res = await fetch(`http://127.0.0.1:${P.app}${p}`, { method, redirect: 'manual', headers: { origin: o, 'content-type': 'application/json', ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  let b = null; try { b = await res.json(); } catch {}
  return { status: res.status, body: b, location: res.headers.get('location') };
}


const PAGE = { url: 'https://crm.example.com/clients/7', title: 'Client', text: 'Tom Reyes', elements: [{ id: 'e1', kind: 'button', label: 'Edit' }] };
const SHOT = 'data:image/jpeg;base64,' + Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(4000, 7), Buffer.from([0xff, 0xd9])]).toString('base64');
try {
  check('server says so at startup', /co\|op AI for offices: claude-test only, no backup provider/.test(log), log.match(/co\|op AI for.*/)?.[0]);
  let r = await call('/web/office/ask', { tok: TOK.owner, body: { messages: [{ role: 'you', text: 'hi' }] } });
  check('chat, Claude busy: asks them to try again', r.status === 429 && /again/.test(r.body.message), JSON.stringify(r));
  r = await call('/web/agent/plan', { body: { request: 'click edit', page: PAGE, screenshot: SHOT } });
  check('task with a screenshot, Claude busy: same, nothing changed', r.status === 429 && /Nothing was changed/.test(r.body.message), JSON.stringify(r));
  for (let i = 0; i < 5; i++) acts.push({ id: i + 1, chat_id: '333', user_id: U(1), email: 'ben@demo.test', request: 'r' + i, site: 'x.com', outcome: 'done', ts: new Date().toISOString(), steps: [] });
  r = await call('/web/office/memory/learn', { tok: TOK.owner, body: {} }); check('learning, Claude busy: says so', r.status === 503, JSON.stringify(r));
  check('the backup provider was never asked', prompts.length === 0 && claudeCalls.length > 0, prompts.length);
  busy = false; nextText = 'Hello.'; r = await call('/web/office/ask', { tok: TOK.owner, body: { messages: [{ role: 'you', text: 'hi' }] } });
  check('Claude back: answers', r.body.reply === 'Hello.' && prompts.length === 0, JSON.stringify(r));
} catch (e) { fail++; console.log('CRASH', e, log.slice(-600)); }
proc.kill(); console.log(`\nclaude only: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
