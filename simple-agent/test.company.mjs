// Settings > Company / Appearance / logo / delete request (office.js), and the tighter Knowledge matching.
import { createOffice } from './office.js';
import { pickForPlan } from './knowledge.js';

let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) pass++; else { fail++; console.log('  FAIL ', n, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); } };
const row = { chat_id: '100', name: 'Smith & Lee Law', accent: null, profile: {}, logo: null, logo_mime: null, logo_v: null, delete_requested_at: null };
const fakeFetch = async (url, opt = {}) => {
  const u = new URL(url);
  if (opt.method === 'PATCH') { Object.assign(row, JSON.parse(opt.body)); return new Response('', { status: 200 }); }
  const sel = (u.searchParams.get('select') || '').split(',');
  return new Response(JSON.stringify([Object.fromEntries(sel.map((k) => [k, row[k]]))]), { status: 200 });
};
const office = createOffice({ url: 'https://sb.test', key: 'sb_secret_x', fetchImpl: fakeFetch, cacheMs: 0 });
const owner = { chatId: '100', userId: 'u1', role: 'owner', email: 'ben@x.test' };
const emp = { chatId: '100', userId: 'u2', role: 'employee', email: 'sam@x.test' };

// company details
check('employees can read but not change company details', (await office.company(emp)).canEdit === false && (await office.setCompany(emp, { name: 'Hacked' })).error === 'owner_only' && row.name === 'Smith & Lee Law');
check('name must be 2 to 80 characters', (await office.setCompany(owner, { name: 'x' })).error === 'name');
check('a bad website is refused', (await office.setCompany(owner, { name: 'Smith & Lee Law', profile: { website: 'not a site' } })).error === 'website');
check('a bad tone is refused', (await office.setCompany(owner, { name: 'Smith & Lee Law', profile: { tone: 'evil' } })).error === 'tone');
check('too long is refused', (await office.setCompany(owner, { name: 'Smith & Lee Law', profile: { about: 'x'.repeat(1501) } })).error === 'too_long');
let r = await office.setCompany(owner, { name: '  Smith & Lee Law  ', profile: { phone: '(951) 555-0100', hours: 'Mon-Fri 9-5', about: 'Family law firm in Corona.', tone: 'professional', website: 'smithlee.law', junk: 'dropped' } });
check('owner saves details; unknown fields are dropped', r.ok && row.name === 'Smith & Lee Law' && row.profile.hours === 'Mon-Fri 9-5' && !('junk' in row.profile), row);
const t = await office.profileText('100');
check('Agent reads the details', t.includes('Company: Smith & Lee Law') && t.includes('Hours: Mon-Fri 9-5') && t.includes('How they like to sound: professional'), t);
row.profile = {}; await office.setCompany(owner, { name: 'Smith & Lee Law', profile: {} });
check('nothing filled in: Agent gets nothing', (await office.profileText('100')) === '');

// appearance
check('employees can’t change colors', (await office.setAccent(emp, '#22c55e')).error === 'owner_only');
check('only listed colors', (await office.setAccent(owner, '#123456')).error === 'accent');
check('owner picks a color', (await office.setAccent(owner, '#22C55E')).ok && row.accent === '#22c55e');
check('back to standard', (await office.setAccent(owner, null)).ok && row.accent === null);

// logo
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40)]);
check('employees can’t change the logo', (await office.setLogo(emp, `data:image/png;base64,${png.toString('base64')}`)).error === 'owner_only');
check('SVG is refused', (await office.setLogo(owner, `data:image/svg+xml;base64,${Buffer.from('<svg onload=alert(1)>').toString('base64')}`)).error === 'type');
check('a file pretending to be PNG is refused', (await office.setLogo(owner, `data:image/png;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`)).error === 'type');
check('over 1 MB is refused', (await office.setLogo(owner, `data:image/png;base64,${Buffer.concat([png, Buffer.alloc(1024 * 1024)]).toString('base64')}`)).error === 'too_big');
r = await office.setLogo(owner, `data:image/png;base64,${png.toString('base64')}`);
check('a real PNG is saved with a version', r.ok && row.logo_mime === 'image/png' && row.logo_v > 0);
const lg = await office.logo(emp);
check('everyone in the office gets it back as a picture', lg.dataUrl.startsWith('data:image/png;base64,') && lg.logoV === row.logo_v);
check('the header knows a logo exists', (await office.business('100')).logoV === row.logo_v);
check('owner removes it', (await office.removeLogo(owner)).ok && (await office.logo(owner)).none === true);

// delete request
check('employees can’t ask to delete', (await office.requestDelete(emp, 'Smith & Lee Law')).error === 'owner_only');
check('must type the company name', (await office.requestDelete(owner, 'smith')).error === 'confirm' && row.delete_requested_at === null);
r = await office.requestDelete(owner, 'smith & lee law');
check('typed name (any case) records the request', r.ok && row.delete_requested_at && (await office.company(owner)).deleteRequestedAt);

// Knowledge matching: everyday words no longer drag in unrelated files
const items = [
  { title: 'coop-msp-strategy-and-10k-mrr.md.pdf', body: 'Our team plan this week: MSP partners, commission, how we reach 10k MRR.' },
  { title: 'test-local-model.js', body: 'function test() { // check how the team model works this week }' },
  { title: 'Office hours', body: 'We are open Monday to Friday, 9 to 5. Closed on holidays.' },
];
check('“How did the team do this week?” uses no files', pickForPlan(items, 'How did the team do this week?') === '');
check('“When are we open on holidays?” finds the hours note', pickForPlan(items, 'When are we open on holidays?').includes('Office hours'));
check('a title word alone is enough', pickForPlan(items, 'what is in the strategy file').includes('coop-msp-strategy'));
console.log(`\ncompany: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
