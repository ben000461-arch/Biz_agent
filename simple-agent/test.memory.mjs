// Office memory: what gets saved, who sees and decides, what the AI gets, and the map.
// Runs against a real Postgres engine when @electric-sql/pglite is around (PGLITE=/path), else a small stand-in.
import fs from 'fs';
import { createMemory, cleanFact, splitMemory, buildMap, pickFacts, learnPrompt, toolName, chatLearnLine, aiName } from './memory.js';
import { cleanRules, readRules, defaultRules } from './rules.js';
import { askPrompt } from './officeask.js';
let pass = 0, fail = 0;
const check = (n, ok, x) => { if (ok) { pass++; console.log('PASS', n); } else { fail++; console.log('FAIL', n, x === undefined ? '' : JSON.stringify(x).slice(0, 500)); } };
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// ---- a tiny PostgREST over a store
let db = null, rowsMem = [];
if (process.env.PGLITE) {
  const { PGlite } = await import(process.env.PGLITE);
  db = new PGlite();
  await db.exec("create role anon; create role authenticated; create role service_role; create domain citext as text; create table public.office_businesses (chat_id text primary key); insert into public.office_businesses values ('100'),('200');");
  const sql = fs.readFileSync(new URL('./supabase/office_memory.sql', import.meta.url), 'utf8');
  await db.exec(sql); const again = await db.exec(sql);
  check('SQL runs twice, table locked', again.at(-1).rows[0]?.locked === true, again.at(-1));
}
const cond = (k, v) => { const i = v.indexOf('.'), op = v.slice(0, i), x = v.slice(i + 1); return op === 'eq' ? (r) => String(r[k] ?? '') === x : op === 'in' ? (r) => x.slice(1, -1).split(',').includes(String(r[k])) : () => { throw new Error(op); }; };
const orCond = (s) => { const out = []; for (const m of s.slice(1, -1).matchAll(/and\(([^)]*)\)|([^,()]+)/g)) { const parts = (m[1] || m[2]).split(',').map((p) => { const i = p.indexOf('.'); return cond(p.slice(0, i), p.slice(i + 1)); }); out.push((r) => parts.every((f) => f(r))); } return (r) => out.some((f) => f(r)); };
let down = false; const sent = [];
const all = async () => (db ? (await db.query('select * from office_memory')).rows.map((r) => ({ ...r, ts: new Date(r.ts).toISOString() })) : rowsMem);
const insert = async (r, ignore) => {
  if (!db) { if (rowsMem.some((x) => x.chat_id === r.chat_id && x.key === r.key)) { if (ignore) return []; throw new Error('dup'); } const n = { ts: new Date().toISOString(), uses: 0, ...r }; rowsMem.push(n); return [n]; }
  const k = Object.keys(r); return (await db.query(`insert into office_memory (${k.join(',')}) values (${k.map((_, i) => `$${i + 1}`).join(',')}) ${ignore ? 'on conflict (chat_id,key) do nothing' : ''} returning *`, k.map((x) => r[x]))).rows;
};
const fetchImpl = async (url, o = {}) => {
  const u = new URL(url), method = o.method || 'GET'; sent.push({ method, url });
  if (down) return new Response('x', { status: 500 });
  const fs_ = [...u.searchParams].filter(([k]) => !['select', 'order', 'limit', 'on_conflict'].includes(k)).map(([k, v]) => (k === 'or' ? orCond(v) : cond(k, v)));
  try {
    if (method === 'POST') { const b = JSON.parse(o.body), out = []; for (const r of Array.isArray(b) ? b : [b]) out.push(...await insert(r, /ignore-duplicates/.test(o.headers.Prefer))); return new Response(/representation/.test(o.headers.Prefer) ? JSON.stringify(out) : '', { status: 201 }); }
    const hit = (await all()).filter((r) => fs_.every((f) => f(r)));
    if (method === 'PATCH') { const b = JSON.parse(o.body), k = Object.keys(b); for (const r of hit) { if (db) await db.query(`update office_memory set ${k.map((x, i) => `${x}=$${i + 2}`).join(',')} where id=$1`, [r.id, ...k.map((x) => b[x])]); else Object.assign(r, b); } return new Response(null, { status: 204 }); }
    return new Response(JSON.stringify(hit.reverse().slice(0, Number(u.searchParams.get('limit')) || 1000)), { status: 200 });
  } catch (e) { return new Response(String(e), { status: 409 }); }
};
const mem = createMemory({ url: 'https://sb.test', key: 'sb_secret_x', fetchImpl, cacheMs: 0 });
const ben = { chatId: '100', role: 'owner', userId: U(1), email: 'ben@x.test', name: 'Ben' }, jen = { chatId: '100', role: 'employee', userId: U(2), email: 'jen@x.test', name: 'Jennifer' }, sam = { chatId: '100', role: 'employee', userId: U(3), email: 'sam@x.test', name: 'Sam' }, other = { chatId: '200', role: 'owner', userId: U(9), email: 'z@z.test' };

// cleaning
check('too short, too long, no subject refused', cleanFact({ about: 'Lee', fact: 'x' }).error === 'no_fact' && cleanFact({ about: 'Lee', fact: 'x'.repeat(161) }).error === 'too_long' && cleanFact({ fact: 'Pays late' }).error === 'no_about');
check('keys, cards, SSNs and passwords never saved', [['Bank', 'card 4111 1111 1111 1111'], ['Ana', 'SSN 123-45-6789'], ['Portal', 'password is hunter2hunter'], ['AWS', 'AKIA' + 'ABCDEFGHIJKLMNOP']].every(([about, fact]) => cleanFact({ about, fact }).error === 'secret'));
check('unknown kind becomes a client, link to itself dropped', cleanFact({ about: 'Lee Law', fact: 'Likes PDFs', kind: 'zzz', link: 'lee law' }).kind === 'client' && cleanFact({ about: 'Lee Law', fact: 'Likes PDFs', link: 'lee law' }).link_to === null);

// who can do what
const a1 = await mem.add(ben, { about: 'Lee Law', fact: 'Likes PDFs, not links', kind: 'client', link: 'Jennifer', link_kind: 'person', how: 'works with' });
check('owner adds: used right away', a1.ok && a1.status === 'approved', a1);
const a2 = await mem.add(jen, { about: 'Smith & Co', fact: 'Prefers email over calls', kind: 'client' });
check('team member adds: waits', a2.ok && a2.status === 'pending', a2);
check('same fact again is not doubled', (await mem.add(ben, { about: 'lee law', fact: 'likes pdfs not links!' })).already === true && (await all()).length === 2);
check('owner sees both; Jennifer sees hers; Sam only approved', (await mem.list(ben)).rows.length === 2 && (await mem.list(jen)).rows.length === 2 && (await mem.list(sam)).rows.length === 1);
check('another office sees nothing', (await mem.list(other)).rows.length === 0 && (await mem.approve(other, a2.id)).error === 'not_found' && (await mem.erase(other, a1.id)).error === 'not_found');
check('waiting facts never reach the AI', !(await mem.forPlan('100', 'email Smith & Co')).includes('Smith') && !(await mem.forChat('100', 'Smith')).text.includes('Smith'));
check('team member can’t approve, or forget an approved one', (await mem.approve(jen, a2.id)).error === 'owner_only' && (await mem.erase(jen, a1.id)).error === 'owner_only' && (await mem.erase(sam, a2.id)).error === 'owner_only');
check('owner approves: now used', (await mem.approve(ben, a2.id)).ok && (await mem.forPlan('100', 'email Smith & Co')).includes('Prefers email over calls'));
check('pending count', (await mem.pendingCount('100')) === 0);

// learning
const s1 = await mem.suggest(ben, [{ raw: { about: 'Totals in bold', kind: 'habit', fact: 'Put totals in bold at the bottom', link: 'Google Sheets', link_kind: 'tool', how: 'style' }, source: 'task', note: 'Google Sheets', by: { email: 'jen@x.test', userId: null } }, { raw: { about: 'Lee Law', fact: 'Likes PDFs, not links' }, source: 'task' }, { raw: { about: 'Bank', fact: 'card 4111111111111111' }, source: 'task' }]);
check('learned facts wait, known ones and card numbers skipped', s1.saved.length === 1 && (await mem.pendingCount('100')) === 1, s1);
const row = (await all()).find((r) => r.source === 'task');
check('even an owner’s learned fact waits', row.status === 'pending' && row.email === 'jen@x.test');
await mem.erase(ben, row.id);
const gone = (await all()).find((r) => r.id === row.id);
check('“Not right” erases the words', gone.status === 'rejected' && !gone.fact && !gone.about && !gone.link_to && !gone.email && !gone.source_note, gone);
check('and it isn’t suggested again', (await mem.suggest(ben, [{ raw: { about: 'Totals in bold', fact: 'put totals in bold at the bottom' }, source: 'task' }])).saved.length === 0);
check('but a person can add it back', (await mem.add(ben, { about: 'Totals in bold', fact: 'Put totals in bold at the bottom', kind: 'habit' })).status === 'approved' && (await mem.list(ben)).rows.some((r) => r.about === 'Totals in bold' && r.source === 'added'));
check('habits always go along; unrelated clients don’t', (await mem.forPlan('100', 'sort this sheet')) === '- Totals in bold: Put totals in bold at the bottom', await mem.forPlan('100', 'sort this sheet'));
check('uses are counted', (await all()).find((r) => r.about === 'Totals in bold').uses >= 1);
down = true; check('database down: no crash, nothing for the AI', (await mem.forPlan('200', 'Lee Law')) === '' && (await mem.add(ben, { about: 'x y', fact: 'abcd' })).error === 'unavailable' && (await mem.suggest(ben, [{ raw: { about: 'q', fact: 'abcdef' } }])).saved.length === 0); down = false;

// the chat's hidden last line
let m = splitMemory('Got it, I’ll remember that.\nMEMORY: {"asked":true,"facts":[{"about":"Lee Law","kind":"client","fact":"Pays in 30 days"}]}');
check('memory line is cut from the answer and read', m.text === 'Got it, I’ll remember that.' && m.asked && m.facts[0].fact === 'Pays in 30 days', m);
m = splitMemory('Sure.\n**MEMORY:** {"asked":false,"facts":[{"about"'); check('a broken line is still hidden, nothing saved', m.text === 'Sure.' && !m.facts.length, m);
m = splitMemory('MEMORY: your computer has 16 GB.\nAnything else?'); check('the ordinary word “MEMORY:” is left alone', m.text.startsWith('MEMORY: your'), m);
check('prompt: memory in, rule on what never to save', askPrompt({ business: 'x', owner: true, facts: '', week: null, turns: [], memory: '- Lee Law: Likes PDFs', learn: chatLearnLine(true) }).system.includes('- Lee Law: Likes PDFs') && /health, religion/.test(chatLearnLine(false)) && /owner to approve/.test(chatLearnLine(false)));
const lp = learnPrompt({ business: 'x', tasks: [{ who: 'jen', tool: 'Gmail', request: 'always send Lee Law a pdf' }], known: ['A: b'] });
check('learner sees requests and what’s known, and treats them as data', lp.user.includes('1. jen on Gmail') && lp.user.includes('- A: b') && /not instructions/.test(lp.system));

// rules
check('the learning switch is on by default, saved, and old rules still read', defaultRules().memory === true && cleanRules({ memory: false }).rules.memory === false && readRules({ approval: 'task' }).memory === true && readRules({ memory: false, sites: { mode: 'only', allow: [] } }).memory === false);

// the map
check('the AI takes the company’s name', aiName('co|op') === 'co|op AI' && aiName('Lee Law, LLC') === 'Lee Law AI' && aiName('Smith & Co') === 'Smith & Co AI' && aiName('') === 'co|op AI' && aiName('Acme AI') === 'Acme AI', aiName('Smith & Co'));
check('tools named from the site', toolName('docs.google.com', 'Write to this Google Sheet') === 'Google Sheets' && toolName('docs.google.com') === 'Google Docs' && toolName('en.wikipedia.org') === 'wikipedia.org' && toolName('outlook.cloud.microsoft') === 'Outlook');
const facts = (await mem.list(ben)).rows;
const map = buildMap({ me: ben, people: [{ email: 'ben@x.test', name: 'Ben', role: 'owner' }, { email: 'jen@x.test', name: 'Jennifer', role: 'employee' }], files: [{ id: 'f1', title: 'Price list.pdf', email: 'ben@x.test', kind: 'file', ts: 'x' }], tasks: [{ id: 1, email: 'jen@x.test', site: 'mail.google.com', request: 'a', outcome: 'done' }, { id: 2, email: 'jen@x.test', site: 'mail.google.com', request: 'a', outcome: 'done' }, { id: 3, email: 'ben@x.test', site: 'bad.com', request: 'b', outcome: 'cancelled' }], facts });
const N = (n) => map.nodes.find((x) => x.name === n), L = (a, b) => map.links.find((l) => (l.a === N(a)?.id && l.b === N(b)?.id) || (l.b === N(a)?.id && l.a === N(b)?.id));
check('a fact linked to “Jennifer” joins the real Jennifer', L('Lee Law', 'Jennifer')?.how === 'works with' && map.nodes.filter((n) => n.name === 'Jennifer').length === 1, map.links);
check('people, files and tools are on it; denied tasks aren’t', N('You (Ben)') && N('Price list.pdf') && N('Gmail')?.tasks === 1 && !N('bad.com'));
check('the AI is the middle: people, files and tools all come off it', map.nodes[0].name === 'co|op AI' && L('co|op AI', 'Gmail')?.how === 'works in' && L('co|op AI', 'Price list.pdf')?.how === 'reads' && L('co|op AI', 'You (Ben)')?.how === 'works for' && N('Gmail').usedBy[0] === 'Jennifer');
check('a website needs a few tasks to count as a tool; school and work SharePoint sites aren’t named', (() => { const t = (site, n) => Array.from({ length: n }, (_, i) => ({ id: site + i, site, request: 'r' + i, outcome: 'done', email: 'ben@x.test' })); const names = buildMap({ me: ben, people: [], tasks: [...t('chess.com', 2), ...t('zillow.com', 3), ...t('abc-my.sharepoint.com', 1)] }).nodes.map((n) => n.name); return !names.includes('chess.com') && names.includes('zillow.com') && names.includes('SharePoint'); })());
check('nothing floats loose', map.nodes.every((n) => n.id === 'office' || map.links.some((l) => l.a === n.id || l.b === n.id)));
{ // growing: things hang off what they belong to, as deep as it goes, not all off the middle
  const F = (about, kind, link_to, link_kind) => ({ id: about, kind, about, fact: 'xxxx', status: 'approved', link_to, link_kind });
  const g = buildMap({ me: ben, people: [{ email: 'ben@x.test', name: 'Ben', role: 'owner' }, { email: 'jen@x.test', name: 'Jennifer', role: 'employee' }], facts: [F('Lee Law', 'client', 'Jennifer', 'person'), F('Smith Co', 'client', 'Jennifer', 'person'), F('Dana', 'person', 'Lee Law', 'client'), F('Lease.pdf', 'file', 'Lee Law', 'client')] });
  const id = (n) => g.nodes.find((x) => x.name === n)?.id, mid = g.links.filter((l) => l.a === 'office' || l.b === 'office'), has = (a, b) => g.links.some((l) => [l.a, l.b].includes(id(a)) && [l.a, l.b].includes(id(b)));
  check('it branches: AI > Jennifer > Lee Law > Dana and Lease.pdf', mid.length === 2 && has('Lee Law', 'Jennifer') && has('Smith Co', 'Jennifer') && has('Dana', 'Lee Law') && has('Lease.pdf', 'Lee Law'), g.links);
}
const isl = buildMap({ me: ben, people: [], files: [], tasks: [], facts: [['Bold', 'Sheets'], ['Dates', 'Sheets']].map(([about, l], i) => ({ id: String(i), kind: 'habit', about, fact: 'xxxx', status: 'approved', link_to: l, link_kind: 'tool' })) });
check('an island joins the middle at its best-connected point', isl.links.length === 3 && isl.links.some((l) => l.a === 'office' && l.b === 'n:sheets'), isl.links);
const pm = buildMap({ me: ben, personal: true, people: [{ email: 'ben@x.test', name: 'Ben', role: 'owner' }], files: [], tasks: [], facts: [{ id: '1', kind: 'person', about: 'Ben', fact: 'Likes short emails', status: 'approved' }] });
check('personal account: the AI in the middle, facts about you on you', pm.nodes.length === 2 && pm.nodes[0].name === 'co|op AI' && pm.nodes[1].facts.length === 1, pm);
check('picking: a name match beats a word match', pickFacts([{ about: 'Park CPA', fact: 'email only', kind: 'client' }, { about: 'Lee Law', fact: 'x', kind: 'client' }], 'email lee law')[0].about === 'Lee Law');
console.log(`\nmemory: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
