// Office AI choice: which AI an office's Agent thinks with.
//
//   coop       co|op's own models (the default; what every office gets without doing anything)
//   anthropic  the office's own Claude key          (they pay Anthropic directly)
//   openai     the office's own OpenAI key           (they pay OpenAI directly)
//   local      the office's own local model, on a device they own: any server that speaks the standard
//              OpenAI chat format (Ollama, LM Studio, vLLM, llama.cpp server) at an address they give us
//
// The setting lives in the encrypted vault, under the office's chat, as one record. Keys are never sent back to
// any page: the dashboard only ever sees the choice, the model name, the local address and the key's last four
// characters. Saving always tests the connection first, so a typo can't quietly break Agent for the office.
//
// When an office picks its own AI and it fails, Agent says so and stops. It NEVER falls back to co|op's cloud:
// for a local-model office that would send their pages out of the building, which is the whole point of having one.

import net from 'net';

export const CHOICES = ['coop', 'anthropic', 'openai', 'local'];
const LABEL = { coop: 'co|op AI', anthropic: 'Claude (your key)', openai: 'OpenAI (your key)', local: 'Your local model' };
const BASE = { anthropic: 'https://api.anthropic.com/v1', openai: 'https://api.openai.com/v1' };
export const DEFAULT_MODEL = { anthropic: 'claude-haiku-5-5', openai: '', local: '' };
const MODEL_RE = /^[A-Za-z0-9_.\-:/@]{1,100}$/;
const SLOT = 'office_ai';

export class OfficeAIProblem extends Error {
  constructor(message, code) { super(message); this.code = code; this.userFacing = true; }
}

function cleanKey(raw) {
  let k = String(raw || '').normalize('NFKC').replace(/[^\x21-\x7E]/g, '');
  k = k.replace(/^(authorization:?)?(bearer)?/i, '').replace(/^[A-Za-z_]*API_?KEY=/i, '').replace(/^["'`]+|["'`]+$/g, '');
  return k;
}
const keyLooksRight = (choice, k) => /^[\x21-\x7E]{20,400}$/.test(k) && (choice !== 'anthropic' || /^sk-ant-/.test(k));

// Is this host a private / local network address? (only allowed when the agent server itself runs in the office)
function privateHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.lan')) return true;
  if (net.isIPv4(h)) {
    const [a, b] = h.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(h)) return h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80') || h === '::';
  return false;
}
// The address of an office's local model: https anywhere; plain http, or a private address, only when this agent
// server is set up to run inside the office (allowPrivate). Paths like /v1 are fine; nothing after ? or #.
export function cleanBase(raw, { allowPrivate = false } = {}) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return { error: 'That isn’t a web address. It looks like https://ai.yourcompany.com/v1' }; }
  if (u.username || u.password) return { error: 'Leave the user name and password out of the address.' };
  if (!/^https?:$/.test(u.protocol)) return { error: 'The address has to start with https://' };
  const isPrivate = privateHost(u.hostname);
  if (isPrivate && !allowPrivate) return { error: 'That’s an address inside a private network, which co|op’s servers can’t reach. Give the device a secure public address (https://…), or ask us to run Agent inside your office.' };
  if (u.protocol === 'http:' && !isPrivate) return { error: 'For a device reached over the internet, the address must start with https:// so your data is encrypted on the way.' };
  const path = u.pathname.replace(/\/+$/, '');
  return { base: `${u.protocol}//${u.host}${path}` };
}

export function createOfficeAI({ vault, fetchImpl = fetch, allowPrivate = false, timeoutMs = 60_000 }) {
  const enabled = Boolean(vault);
  const read = (chatId) => (enabled ? vault.get(String(chatId), SLOT) : null);

  // what an office has chosen, safe to show anyone in the office (no key)
  function describe(chatId) {
    const r = read(chatId);
    if (!r || !CHOICES.includes(r.choice) || r.choice === 'coop') return { choice: 'coop', label: LABEL.coop, model: null, base: null, keyEnd: null, testedAt: null };
    return { choice: r.choice, label: LABEL[r.choice], model: r.model || null, base: r.choice === 'local' ? r.base : null, keyEnd: r.apiKey ? r.apiKey.slice(-4) : null, testedAt: r.testedAt || null };
  }

  // one chat request to the office's own AI -> the text of its answer
  async function ask(rec, { system, user, maxTokens = 3000, json = false }) {
    const anthropic = rec.choice === 'anthropic';
    const base = rec.choice === 'local' ? rec.base : BASE[rec.choice];
    const url = anthropic ? `${base}/messages` : `${base}/chat/completions`;
    const headers = anthropic
      ? { 'x-api-key': rec.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
      : { 'content-type': 'application/json', accept: 'application/json', ...(rec.apiKey ? { authorization: `Bearer ${rec.apiKey}` } : {}) };
    const body = anthropic
      ? { model: rec.model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }
      : { model: rec.model, max_tokens: maxTokens, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], ...(json && rec.choice === 'openai' ? { response_format: { type: 'json_object' } } : {}) };
    const who = LABEL[rec.choice];
    let res;
    try {
      res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new OfficeAIProblem(e?.name === 'TimeoutError' ? `${who} took too long to answer.` : rec.choice === 'local' ? 'Couldn’t reach your local model. Check that the device is on and its address is right.' : `Couldn’t reach ${who}.`, 'network');
    }
    // provider answers are never passed on as-is (they can quote parts of a key); only our own words are
    if (res.status === 401 || res.status === 403) throw new OfficeAIProblem(`${who} didn’t accept the key (error ${res.status}). It may be wrong, deleted or expired.`, 'key');
    if (res.status === 402) throw new OfficeAIProblem(`${who} says the account is out of credit.`, 'credit');
    if (res.status === 404) throw new OfficeAIProblem(`${who} doesn’t know the model “${rec.model}”. Check the model name.`, 'model');
    if (res.status === 429) throw new OfficeAIProblem(`${who} is at its limit right now (or out of credit). Try again in a minute.`, 'busy');
    if (!res.ok) throw new OfficeAIProblem(`${who} had a problem (error ${res.status}).`, 'provider');
    let data;
    try { data = await res.json(); } catch { throw new OfficeAIProblem(`${who} sent back something that wasn’t an answer.`, 'garbled'); }
    const text = anthropic ? (data?.content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('') : data?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) throw new OfficeAIProblem(`${who} sent back an empty answer.`, 'empty');
    return text;
  }

  // Save an office's choice (the owner, via the dashboard). Tests the connection before saving anything.
  // input: { choice, apiKey?, model?, base? }. An empty apiKey keeps the saved one (so the owner can change the
  // model without pasting the key again).
  async function set(chatId, input = {}, { test = true } = {}) {
    if (!enabled) return { error: 'unavailable', message: 'Saving AI settings isn’t switched on for this server yet.' };
    const choice = String(input.choice || '');
    if (!CHOICES.includes(choice)) return { error: 'bad_choice', message: 'Pick one of the options.' };
    if (choice === 'coop') { vault.remove(String(chatId), SLOT); return { ok: true, ai: describe(chatId) }; }
    const prev = read(chatId);
    const rec = { choice, model: '', apiKey: '', base: '' };
    rec.model = String(input.model || '').trim() || DEFAULT_MODEL[choice] || '';
    if (!MODEL_RE.test(rec.model)) return { error: 'bad_model', message: rec.model ? 'That model name has characters that aren’t allowed.' : 'Type the model’s name.' };
    const typed = cleanKey(input.apiKey);
    if (choice === 'local') {
      const b = cleanBase(input.base, { allowPrivate });
      if (b.error) return { error: 'bad_base', message: b.error };
      rec.base = b.base;
      rec.apiKey = typed || (prev?.choice === 'local' && prev.base === rec.base ? prev.apiKey || '' : ''); // optional for local
      if (rec.apiKey && !/^[\x21-\x7E]{4,400}$/.test(rec.apiKey)) return { error: 'bad_key', message: 'That access key doesn’t look right.' };
    } else {
      rec.apiKey = typed || (prev?.choice === choice ? prev.apiKey : '');
      if (!rec.apiKey) return { error: 'bad_key', message: `Paste your ${choice === 'anthropic' ? 'Claude (Anthropic)' : 'OpenAI'} API key.` };
      if (!keyLooksRight(choice, rec.apiKey)) return { error: 'bad_key', message: choice === 'anthropic' ? 'That doesn’t look like a Claude key. They start with sk-ant-.' : 'That doesn’t look like an API key.' };
    }
    if (test) {
      try { await ask(rec, { system: 'You are a connection test. Reply with only the JSON {"ok":true}.', user: 'Test', maxTokens: 20 }); } catch (e) {
        return { error: 'test_failed', message: `Nothing was saved. ${e.userFacing ? e.message : 'The connection test failed.'}` };
      }
    }
    vault.set(String(chatId), SLOT, { ...rec, testedAt: new Date().toISOString() }, { label: `${choice}${rec.model ? `:${rec.model}` : ''}` });
    return { ok: true, ai: describe(chatId) };
  }

  // null when the office uses co|op's AI; otherwise { ask(prompt) } bound to the office's own AI
  function forOffice(chatId) {
    const r = read(chatId);
    if (!r || !CHOICES.includes(r.choice) || r.choice === 'coop') return null;
    return { choice: r.choice, label: LABEL[r.choice], ask: (p) => ask(r, p) };
  }

  return { enabled, describe, set, forOffice, remove: (chatId) => enabled && vault.remove(String(chatId), SLOT) };
}
