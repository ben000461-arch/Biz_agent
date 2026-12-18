// sheets_write: co|op AI writes Google Sheets cells through the Sheets API (typing into the grid doesn't save).
// Pure checks + google.js against a FAKE Sheets server. Run: node test.sheets.mjs
import http from 'http';
import { cleanGoogleStep, sheetFromUrl, colName, colNum, googlePrompt, GOOGLE_DO } from './officegoogle.js';
import { checkPlan, planPrompt, appTips } from './agentpage.js';
import { applyRules, defaultRules, GOOGLE_STEPS } from './rules.js';
import { createGoogle, GOOGLE_SCOPES, NeedsMoreAccess } from './google.js';

let pass = 0, fail = 0;
const check = (name, ok, extra) => { if (ok) { pass++; console.log(`PASS ${name}`); } else { fail++; console.log(`FAIL ${name}`, extra ?? ''); } };
const ID = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const URL1 = `https://docs.google.com/spreadsheets/d/${ID}/edit#gid=7`;
const SHEET = { id: ID, gid: '7' };

// --- the Sheet on the page
check('sheet id + tab from url', JSON.stringify(sheetFromUrl(URL1)) === JSON.stringify(SHEET));
check('no gid -> null gid', sheetFromUrl(`https://docs.google.com/spreadsheets/d/${ID}/edit`)?.gid === null);
check('not a sheet -> null', sheetFromUrl('https://docs.google.com/document/d/abc/edit') === null && sheetFromUrl('https://evil.com/spreadsheets/d/' + ID) === null);
check('column letters', colName(1) === 'A' && colName(26) === 'Z' && colName(27) === 'AA' && colNum('AA') === 27 && colNum('d') === 4);

// --- test 1: the header row, as ONE step
const h = cleanGoogleStep({ do: 'sheets_write', range: 'A1', values: [['Client', 'Date', 'Amount', 'Status']] }, { sheet: SHEET });
check('header row -> A1:D1', h.step?.range === 'A1:D1' && h.step.values[0].length === 4, h);
check('step keeps the sheet + tab', h.step?.sheet === ID && h.step.gid === '7' && h.step.kind === 'google');
check('label shows what will be written', /A1:D1: Client \| Date \| Amount \| Status/.test(h.step?.label || ''), h.step?.label);

// --- test 2/3: rows, a formula, ragged rows padded, numbers kept
const r = cleanGoogleStep({ do: 'sheets_write', range: 'A2', values: [['Acme', '2026-12-01', 1200, 'Paid'], ['Bolt', '2026-12-03', 450]] }, { sheet: SHEET });
check('rows -> A2:D3, padded', r.step?.range === 'A2:D3' && r.step.values[1][3] === '' && r.step.values[0][2] === 1200, r);
check('label counts extra rows', /\(\+1 more row\)/.test(r.step?.label || ''));
const t = cleanGoogleStep({ do: 'sheets_write', range: 'C7', values: [['=SUM(C2:C6)']] }, { sheet: SHEET });
check('formula kept as typed', t.step?.values[0][0] === '=SUM(C2:C6)' && t.step.range === 'C7:C7');
check('a full range from the model still uses its top-left', cleanGoogleStep({ do: 'sheets_write', range: 'B2:Z99', values: [['x']] }, { sheet: SHEET }).step?.range === 'B2:B2');
check('Tab!A1 -> tab', cleanGoogleStep({ do: 'sheets_write', range: "'Q4 clients'!A1", values: [['x']] }, { sheet: SHEET }).step?.tab === 'Q4 clients');

// --- refusals
const bad = (s, why) => check(`refuses: ${why}`, Boolean(cleanGoogleStep({ do: 'sheets_write', ...s }, { sheet: SHEET }).error));
bad({ range: 'hello', values: [['x']] }, 'not a cell');
bad({ range: 'A1', values: [] }, 'nothing to write');
bad({ range: 'A1', values: Array.from({ length: 201 }, () => ['x']) }, 'too many rows');
bad({ range: 'A1', values: [Array.from({ length: 27 }, () => 'x')] }, 'too many columns');
bad({ range: 'A1', values: Array.from({ length: 30 }, () => Array.from({ length: 20 }, () => 'x')) }, 'too many cells');
check('planning off a Sheet -> refused', /open the Google Sheet/.test(cleanGoogleStep({ do: 'sheets_write', range: 'A1', values: [['x']] }, { sheet: null }).error || ''));
check('planning ignores a sheet id the model made up', cleanGoogleStep({ do: 'sheets_write', range: 'A1', values: [['x']], sheet: 'Z'.repeat(40) }, { sheet: SHEET }).step?.sheet === ID);
check('running uses the step’s own sheet', cleanGoogleStep(h.step, { tz: 'UTC' }).step?.sheet === ID);
check('running refuses a junk sheet id', Boolean(cleanGoogleStep({ ...h.step, sheet: '../x' }, { tz: 'UTC' }).error));

// --- the planner: checkPlan, rules, prompt
const snap = { title: 'Sheet', host: 'docs.google.com', text: '', elements: [{ id: 'e1', kind: 'field', label: 'Name Box' }] };
const plan = checkPlan({ say: 'I’ll add the headers.', steps: [{ do: 'sheets_write', range: 'A1', values: [['Client', 'Date', 'Amount', 'Status']] }] }, snap, 1, { google: { tz: 'UTC', now: new Date(), sheet: SHEET } });
check('plan keeps sheets_write', plan.steps.length === 1 && plan.steps[0].do === 'sheets_write', plan);
check('sheets_write always waits for Approve', plan.auto === false);
check('without Google it’s dropped', checkPlan({ steps: [{ do: 'sheets_write', range: 'A1', values: [['x']] }] }, snap, 1).steps.length === 0);
check('office rule "no Google" removes it', GOOGLE_DO.has('sheets_write') && GOOGLE_STEPS.has('sheets_write') && applyRules({ ...defaultRules(), google: false }, plan.steps).steps.length === 0);
const gp = googlePrompt({ tz: 'UTC', sheet: SHEET, cells: { tab: 'Sheet1', rows: [['Client', 'Amount'], ['Acme', '$1,200']] } });
check('prompt teaches sheets_write', /"do":"sheets_write"/.test(gp) && /never type into the grid/.test(gp));
check('prompt shows the cells on screen', /1: A=Client B=Amount/.test(gp) && /2: A=Acme B=\$1,200/.test(gp));
check('prompt: empty sheet said plainly', /: empty\./.test(googlePrompt({ tz: 'UTC', sheet: SHEET, cells: { tab: 'Sheet1', rows: [] } })));
check('no sheet -> no sheets_write in prompt', !/sheets_write/.test(googlePrompt({ tz: 'UTC' })));
const pp = planPrompt(snap, 'add headers', [], 1, { url: URL1, google: gp });
check('schema lists sheets_write + values', /"sheets_write"/.test(pp.system + pp.user) && /"values": array\|null/.test(pp.system + pp.user));
check('Sheets tip says don’t type in the grid', /does NOT save cells/.test(appTips('docs.google.com', URL1)));
check('scope asks for Sheets', GOOGLE_SCOPES.includes('https://www.googleapis.com/auth/spreadsheets'));

// --- google.js against a fake Sheets API
const seen = [];
let scopeOk = true;
const fake = http.createServer((req, res) => {
  const c = []; req.on('data', (d) => c.push(d));
  req.on('end', () => {
    const body = c.length ? JSON.parse(Buffer.concat(c).toString()) : null;
    seen.push({ method: req.method, url: decodeURIComponent(req.url), body, auth: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (!scopeOk) { res.statusCode = 403; return res.end(JSON.stringify({ error: { message: 'Request had insufficient authentication scopes.' } })); }
    if (req.url.includes('fields=sheets.properties')) return res.end(JSON.stringify({ sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }, { properties: { sheetId: 7, title: "Bob's clients" } }] }));
    if (req.method === 'GET') return res.end(JSON.stringify({ values: [['Client', 'Date']] }));
    const vals = body.values.map((row) => row.map((v) => (v === '=SUM(C2:C3)' ? '1,650' : v)));
    return res.end(JSON.stringify({ updatedRange: body.range, updatedCells: vals.flat().length, updatedData: { values: vals } }));
  });
});
await new Promise((ok) => fake.listen(18961, ok));
const g = createGoogle({ clientId: 'x', clientSecret: 'y', publicUrl: 'http://localhost', vault: { get: () => null }, bases: { sheets: 'http://127.0.0.1:18961' } });
g.accessToken = async () => 'tok';
const w = await g.writeSheet('u:1', { sheet: ID, gid: '7', range: 'A1:D1', values: [['Client', 'Date', 'Amount', 'Status']] });
const put = seen.find((x) => x.method === 'PUT');
check('writes to the tab on screen (by gid), quoted', put?.url.includes(`/spreadsheets/${ID}/values/'Bob''s clients'!A1:D1`), put?.url);
check('typed as if by hand (USER_ENTERED)', /valueInputOption=USER_ENTERED/.test(put?.url || '') && put?.auth === 'Bearer tok');
check('returns what Google wrote', w.updatedCells === 4 && w.tab === "Bob's clients" && w.shown[0][3] === 'Status', w);
const s2 = await g.writeSheet('u:1', { sheet: ID, gid: null, tab: '', range: 'C4:C4', values: [['=SUM(C2:C3)']] });
check('no gid -> first tab; formula result comes back', s2.tab === 'Sheet1' && s2.shown[0][0] === '1,650', s2);
const rd = await g.readSheet('u:1', { sheet: ID, gid: '0' });
check('reads the tab on screen', rd.tab === 'Sheet1' && rd.rows[0][0] === 'Client');
scopeOk = false;
let threw = null; try { await g.writeSheet('u:1', { sheet: ID, gid: '0', range: 'A1:A1', values: [['x']] }); } catch (e) { threw = e; }
check('old sign-in without the Sheets permission -> asks to reconnect', threw instanceof NeedsMoreAccess);
fake.close();

console.log(`sheets: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
