// Checks that the bot can reach Supabase for the Office dashboard. Prints yes/no and status codes only:
// never a key, token, email or row. Run from the simple-agent folder:  node check-office.mjs
import 'dotenv/config';
const url = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const key = process.env.SUPABASE_SERVICE_KEY || '';
console.log('SUPABASE_URL set:', !!url, '| SUPABASE_SERVICE_KEY set:', !!key, key ? `(starts with "${key.slice(0, 3)}…", ${key.length} characters)` : '');
if (!url || !key) { console.log('→ Fix: add the missing line(s) to .env, then restart the bot.'); process.exit(1); }
const h = { apikey: key, authorization: `Bearer ${key}` };
async function test(label, path) {
  try {
    const r = await fetch(url + path, { headers: h, signal: AbortSignal.timeout(10000) });
    let note = '';
    if (!r.ok) { try { const j = await r.json(); note = String(j.message || j.msg || j.error || j.hint || '').slice(0, 160); } catch { /* not json */ } }
    console.log(`${r.ok ? 'OK  ' : 'FAIL'} ${label}: ${r.status}${note ? ` (${note})` : ''}`);
    return r.ok;
  } catch (e) { console.log(`FAIL ${label}: couldn't reach Supabase (${e.name})`); return false; }
}
const results = [
  await test('sign-in service', '/auth/v1/settings'),
  await test('office members table', '/rest/v1/office_members?select=role&limit=1'),
  await test('office businesses table', '/rest/v1/office_businesses?select=chat_id,rules&limit=1'),
  await test('knowledge table', '/rest/v1/office_knowledge?select=id&limit=1'),
  await test('plans table', '/rest/v1/tenant_plans?select=chat_id&limit=1'),
];
console.log(results.every(Boolean) ? '→ All good. If the dashboard still fails, restart the bot and look for "[office] answered 503" in the log.' : '→ Send me these lines (they contain no secrets).');
