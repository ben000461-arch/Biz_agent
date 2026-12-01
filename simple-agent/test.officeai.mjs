// Office AI choice: checking addresses, keys and models; testing before saving; never leaking a key; and the
// three ways of calling (Claude, OpenAI, a local model). Fake vault and fake providers.
import { createOfficeAI, cleanBase } from './officeai.js';

let pass = 0, fail = 0;
const check = (n, ok, extra) => { if (ok) { pass++; console.log(`PASS ${n}`); } else { fail++; console.log(`FAIL ${n}`, extra === undefined ? '' : JSON.stringify(extra).slice(0, 300)); } };
const store = new Map();
const vault = { get: (c, p) => store.get(`${c}/${p}`) ?? null, set: (c, p, v) => store.set(`${c}/${p}`, JSON.parse(JSON.stringify(v))), remove: (c, p) => store.delete(`${c}/${p}`) };
const calls = [];
let answer = { status: 200, body: null };
const fakeFetch = async (url, opt) => {
  calls.push({ url, headers: opt.headers, body: JSON.parse(opt.body) });
  if (answer.throw) throw Object.assign(new Error('x'), { name: answer.throw });
  const anthropic = url.includes('/messages');
  const body = answer.body ?? (anthropic ? { content: [{ type: 'text', text: '{"ok":true}' }] } : { choices: [{ message: { content: '{"ok":true}' } }] });
  return new Response(JSON.stringify(body), { status: answer.status });
};
const ai = createOfficeAI({ vault, fetchImpl: fakeFetch });
const KEY = 'sk-ant-api03-' + 'x'.repeat(40) + 'WXYZ';

// ---- addresses for a local model
check('local address: https anywhere is fine, trailing slash dropped', cleanBase('https://ai.lawco.com/v1/').base === 'https://ai.lawco.com/v1');
check('local address: plain http over the internet refused (not encrypted)', /https/.test(cleanBase('http://ai.lawco.com/v1').error));
check('local address: private network refused from the cloud', /private network/.test(cleanBase('http://192.168.1.20:11434/v1').error) && /private network/.test(cleanBase('https://localhost/v1').error) && /private network/.test(cleanBase('http://127.0.0.1:3000').error) && /private network/.test(cleanBase('http://[::1]:11434').error));
check('local address: private network allowed when Agent runs inside the office', cleanBase('http://192.168.1.20:11434/v1', { allowPrivate: true }).base === 'http://192.168.1.20:11434/v1');
check('local address: passwords in the address refused', /password/.test(cleanBase('https://me:pw@ai.lawco.com').error));
check('local address: nonsense refused', !!cleanBase('not a url').error && !!cleanBase('ftp://x.com').error && !!cleanBase('javascript:alert(1)').error);
check('local address: ?query and #bits are dropped', cleanBase('https://ai.lawco.com/v1?x=1#y').base === 'https://ai.lawco.com/v1');

// ---- default
check('default: every office uses co|op AI', ai.describe('100').choice === 'coop' && ai.forOffice('100') === null);

// ---- saving Claude
let r = await ai.set('100', { choice: 'anthropic', apiKey: 'nope' });
check('Claude: a key that isn\'t a Claude key is refused, nothing saved', r.error === 'bad_key' && /sk-ant-/.test(r.message) && !store.size);
answer = { status: 401 };
r = await ai.set('100', { choice: 'anthropic', apiKey: `  Bearer ${KEY}\n` });
check('Claude: a rejected key fails the test and nothing is saved', r.error === 'test_failed' && /Nothing was saved/.test(r.message) && /didn’t accept the key/.test(r.message) && !store.size, r);
check('Claude: the provider\'s own error text is never passed on', !JSON.stringify(r).includes(KEY));
answer = { status: 200 };
r = await ai.set('100', { choice: 'anthropic', apiKey: `"${KEY}"` });
const c1 = calls.at(-1);
check('Claude: saved after a good test (pasted quotes and "Bearer" cleaned off)', r.ok && store.get('100/office_ai').apiKey === KEY, r);
check('Claude: the test used the native Claude format and the cheap default model', c1.url === 'https://api.anthropic.com/v1/messages' && c1.headers['x-api-key'] === KEY && c1.headers['anthropic-version'] && c1.body.model === 'claude-haiku-5-5' && typeof c1.body.system === 'string');
const d = ai.describe('100');
check('describe: shows the choice, model and last 4 characters only', d.choice === 'anthropic' && d.model === 'claude-haiku-5-5' && d.keyEnd === 'WXYZ' && !JSON.stringify(d).includes(KEY.slice(0, 20)), d);
r = await ai.set('100', { choice: 'anthropic', model: 'claude-sonnet-5-5' });
check('Claude: changing only the model keeps the saved key', r.ok && store.get('100/office_ai').apiKey === KEY && store.get('100/office_ai').model === 'claude-sonnet-5-5');
check('Claude: bad model names refused', (await ai.set('100', { choice: 'anthropic', model: 'claude; rm -rf' })).error === 'bad_model');

// ---- planning with it
const own = ai.forOffice('100');
answer = { status: 200, body: { content: [{ type: 'text', text: '{"say":"hi","steps":[]}' }] } };
check('planning: asks the office\'s Claude and returns its text', own && (await own.ask({ system: 's', user: 'u' })) === '{"say":"hi","steps":[]}');
answer = { status: 429 };
let err = null; try { await own.ask({ system: 's', user: 'u' }); } catch (e) { err = e; }
check('planning: a busy provider gives a plain reason', err?.code === 'busy' && err.userFacing);
answer = { throw: 'TimeoutError' }; err = null;
try { await own.ask({ system: 's', user: 'u' }); } catch (e) { err = e; }
check('planning: a timeout gives a plain reason', /took too long/.test(err?.message));
answer = { status: 200, body: { content: [] } }; err = null;
try { await own.ask({ system: 's', user: 'u' }); } catch (e) { err = e; }
check('planning: an empty answer is an error, not an empty plan', err?.code === 'empty');
answer = { status: 200 };

// ---- OpenAI
r = await ai.set('200', { choice: 'openai', apiKey: 'sk-proj-' + 'y'.repeat(40) });
check('OpenAI: needs a model name', r.error === 'bad_model');
r = await ai.set('200', { choice: 'openai', apiKey: 'sk-proj-' + 'y'.repeat(40), model: 'gpt-5-mini' });
const c2 = calls.at(-1);
check('OpenAI: saved, using the OpenAI chat format with the key as Bearer', r.ok && c2.url === 'https://api.openai.com/v1/chat/completions' && /^Bearer sk-proj-/.test(c2.headers.authorization) && c2.body.messages[0].role === 'system');
answer = { status: 200, body: { choices: [{ message: { content: '{}' } }] } };
await ai.forOffice('200').ask({ system: 's', user: 'u', json: true });
check('OpenAI: planning asks for JSON back', calls.at(-1).body.response_format?.type === 'json_object');
answer = { status: 200 };

// ---- local model
r = await ai.set('300', { choice: 'local', base: 'http://10.0.0.5:11434/v1', model: 'qwen3:14b' });
check('local: a private address is refused from the cloud', r.error === 'bad_base');
r = await ai.set('300', { choice: 'local', base: 'https://ai.lawco.com/v1', model: 'qwen3:14b' });
const c3 = calls.at(-1);
check('local: saved; no key needed; standard chat format at their address', r.ok && c3.url === 'https://ai.lawco.com/v1/chat/completions' && !c3.headers.authorization && c3.body.model === 'qwen3:14b');
check('local: describe shows the address (it\'s theirs, not a secret)', ai.describe('300').base === 'https://ai.lawco.com/v1' && ai.describe('300').keyEnd === null);
answer = { throw: 'TypeError' }; err = null;
try { await ai.forOffice('300').ask({ system: 's', user: 'u' }); } catch (e) { err = e; }
check('local: a device that\'s off gives a plain reason', /local model/.test(err?.message) && /device is on/.test(err.message));
answer = { status: 200 };
const inside = createOfficeAI({ vault, fetchImpl: fakeFetch, allowPrivate: true });
check('local: inside the office, a LAN address works', (await inside.set('400', { choice: 'local', base: 'http://192.168.1.20:11434/v1', model: 'llama3.1:8b' })).ok);

// ---- back to co|op
r = await ai.set('100', { choice: 'coop' });
check('back to co|op: the saved key is deleted', r.ok && !store.has('100/office_ai') && ai.forOffice('100') === null);
check('junk choice refused', (await ai.set('100', { choice: 'gemini' })).error === 'bad_choice');
check('no vault = switched off, says so', (await createOfficeAI({ vault: null }).set('1', { choice: 'coop' })).error === 'unavailable');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
