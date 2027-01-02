// simple-agent (multi-tenant) — ONE shared Telegram bot, MANY businesses.
//
// message in -> figure out which business sent it -> local LLM decides what's
// being asked -> a real action happens inside THAT business's own workspace
// -> reply goes back to them.
//
// How businesses get on the bot (no BotFather, no tokens for them):
//   1. You (the admin) text the bot:  /invite Smith Law
//   2. It hands back a one-time link. You send that link to the business.
//   3. They tap it, Telegram opens the bot and sends "/start <code>", and
//      they're registered. From then on the bot recognizes their chat.
//
// Isolation: every business gets its own workspace folder, its own notes and
// its own pending confirmations. One business can never see another's files.
// The admin's own workspace is the Desktop, so nothing from earlier versions
// changes for you.
//
// Everything that writes or overwrites data still asks yes/no first.
// The LLM only decides WHAT is being asked — real code does the work.
//
// Runs on a LOCAL model (Ollama, llama3.2:3b). Needs `ollama serve` running.

import 'dotenv/config';
import net from 'node:net';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import * as XLSXmod from 'xlsx';
// Works with both the npm build (0.18, one default object) and the safe SheetJS build (0.20+, named exports),
// so XLSX.version is always there for the Excel safety check in knowledge.js.
const XLSX = { ...(XLSXmod.default || {}), ...XLSXmod };
import { createStore, ALL_TOOL_GROUPS } from './tenants.js';
import { createVault } from './vault.js';
import { createGoogle, NeedsReconnect, NeedsMoreAccess } from './google.js';
import { createGitHub, readPrivateKey } from './github.js';
import { runCodeTask, parseCodeRequest } from './coder.js';
import { createModelConnector, extractJson, PROVIDERS } from './models.js';
import { createLogger } from './logger.js';
import { createAlerts, redact } from './alerts.js';
import { createAccounts } from './account.js';
import { createNotes } from './notes.js';
import { maskSensitive, cleanTables, cleanKept, keepFrom, carryKeep, cleanSnapshot, cleanHistory, cleanShot, cleanFailure, planPrompt, checkPlan, MAX_ROUNDS } from './agentpage.js';
import { createLinker } from './linker.js';
import { createSignups, shortId } from './signups.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createLLM } from './llm.js';
import { createEntitlements, frozenMessage, trialReminderMessage } from './entitlement.js';
import { createMeter, decide, crossing, nextReset, blockMessage, warningMessage, usageMessage, rateLimitMessage, actionCosts } from './meter.js';
import { PLANS as PLAN_TABLE, SETTABLE_PLANS, creditCost } from './plans.js';
import { createWebAuth, mountWebChat } from './webchat.js';
import { mountBilling } from './billing.js';
import { mountToolRequests } from './toolrequests.js';
import { mountInquiries } from './inquiries.js';
import { createPilots, MAX_PEOPLE as PILOT_MAX_PEOPLE } from './pilots.js';
import { createPersonal, mountPersonal, isPersonalPlan } from './personal.js';
import { mountToolConn } from './toolconn.js';
import { parseWhen, parseDuration, deriveTitle, looksLikeBooking, formatWhen, tzAbbrev, clock12, validTz, zonedParts, parseSchedule, describeSchedule, dueAt, nextRuns, localDate, startOfLocalDay, fromLocal, fixBookingTypos } from './when.js';
import * as agentKit from './agents.js';
import { mountWebApi } from './webapi.js';
import { createOffice } from './office.js';
import { createKnowledge } from './knowledge.js';
import { createMemory, buildMap, learnPrompt, chatLearnLine, splitMemory, toolName, aiName } from './memory.js';
import { siteProblem, applyRules } from './rules.js';
import { cleanCells, draftLink, googleKey, googlePrompt, wantsCalendar, cleanGoogleStep, sheetFromUrl, outlookFromUrl } from './officegoogle.js';
import { createOfficeAI } from './officeai.js';
import { cleanAskTurns, askPrompt, taskLines } from './officeask.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_ALLOWED_USER_ID, // old name — still works as the admin ID
  ADMIN_TELEGRAM_ID = TELEGRAM_ALLOWED_USER_ID,
  TELEGRAM_WEBHOOK_SECRET,
  TELEGRAM_API_BASE = 'https://api.telegram.org',
  OLLAMA_HOST = 'http://127.0.0.1:11434',
  OLLAMA_MODEL = 'llama3.2:3b',
  CODE_MODEL = OLLAMA_MODEL, // local model for coding when no cloud model is connected (an 8 GB computer can't run a bigger one)
  MODEL_DAILY_TASKS = '25', // cap on coding tasks per business per day when they use THEIR OWN key
  MANAGED_DAILY_TASKS = '10', // per business per day on the shared (admin-paid) models
  MANAGED_GLOBAL_DAILY_TASKS = '100', // all businesses together per day on the shared models
  MODELS_FILE,
  ANTHROPIC_API_BASE, OPENAI_API_BASE, OPENROUTER_API_BASE, GROQ_API_BASE, // test overrides
  TENANTS_FILE,
  WORKSPACES_DIR,
  PORT = 3000,
  // Connections (optional — the bot works without them)
  PUBLIC_URL,
  SITE_URL = 'https://ben000461-arch.github.io/coop-agent-legal/', // the website (public address, not a secret)
  GOOGLE_CLIENT_ID,
  GOOGLE_CLIENT_SECRET,
  TOKEN_ENCRYPTION_KEY,
  CONNECTIONS_FILE,
  GITHUB_APP_ID,
  GITHUB_APP_SLUG,
  GITHUB_CLIENT_ID,
  GITHUB_CLIENT_SECRET,
  GITHUB_APP_PRIVATE_KEY_PATH,
  SUPABASE_URL, SUPABASE_SERVICE_KEY, // optional: where the action log is written (see logger.js)
  GOOGLE_AUTH_BASE, GOOGLE_TOKEN_URL, GOOGLE_REVOKE_URL, GMAIL_API_BASE, CALENDAR_API_BASE, GITHUB_API_BASE, GITHUB_WEB_BASE, // test overrides
} = process.env;

if (!TELEGRAM_BOT_TOKEN) {
  console.error('Missing required environment variable: TELEGRAM_BOT_TOKEN. Check .env.example.');
  process.exit(1);
}

const TG = `${TELEGRAM_API_BASE}/bot${TELEGRAM_BOT_TOKEN}`;
const ADMIN_ID = (ADMIN_TELEGRAM_ID || '').trim();

const store = createStore(TENANTS_FILE || path.join(__dirname, 'data', 'tenants.json'));
// notes live next to tenants.json so they survive restarts (and are included in backups of data/)
const notes = createNotes(process.env.NOTES_FILE || path.join(path.dirname(TENANTS_FILE || path.join(__dirname, 'data', 'tenants.json')), 'notes.json'));
const workspacesRoot = WORKSPACES_DIR || path.join(__dirname, 'workspaces');

// Action log: what the agent did (never what anyone said). Off unless both Supabase settings are present.
// Problems worth the owner's attention go to the admin's Telegram (rate limited; see alerts.js).
const alerts = createAlerts({ send: (id, t) => sendTelegramMessage(id, t), adminId: ADMIN_ID });
const alert = (key, text) => alerts.alert(key, text);
const actionLog = createLogger({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY, onError: () => alert('log-write', 'The action log could not be written to Supabase. Logs are being held in memory and retried. Check that Supabase is up (free projects pause after a week with no activity).') });
const accounts = createAccounts({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });
const linker = createLinker({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });
const signups = createSignups({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });

// Plans + models. The model layer (llm.js) turns a plan's tiers into real models; entitlements say what each
// chat is allowed to do. "als" carries the current chat's plan to wherever a model is called, so no function
// signature has to change.
const als = new AsyncLocalStorage();
const llm = createLLM({
  groqKey: process.env.GROQ_API_KEY || '',
  groqBase: GROQ_API_BASE || undefined,
  ollamaHost: OLLAMA_HOST,
  models: { small: process.env.LLM_SMALL_MODEL, large: process.env.LLM_LARGE_MODEL, local: OLLAMA_MODEL, vision: process.env.AGENT_VISION_MODEL },
  // optional stronger model for Agent's page plans, from any OpenAI-style provider (OpenAI, OpenRouter, a company's own)
  agent: process.env.AGENT_MODEL ? { base: process.env.AGENT_MODEL_BASE, key: process.env.AGENT_MODEL_KEY, model: process.env.AGENT_MODEL } : null,
  log: (r) => {
    const c = als.getStore();
    if (c && !r.failed) (c.receipts ||= []).push(r); // the credit meter (next step) reads these
    console.log(r.failed ? `[llm] failed after ${r.attempts.length} attempt(s): ${r.attempts.map((a) => `${a.tier}:${a.reason}`).join(', ')}` : `[llm] ${r.tier} (${r.model}) ${r.ms}ms${r.degraded ? ` FALLBACK from ${r.firstChoice} (${(r.failures || []).slice(0, 2).join('; ')})` : ''} tokens in/out ${r.usage?.in ?? '?'}/${r.usage?.out ?? '?'}`);
  },
});
const entitlements = createEntitlements({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });
const meter = createMeter({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });
console.log(`Credit meter: ${meter.enabled ? 'on' : 'OFF (no Supabase settings: credit plans run on small limits)'}.`);
// After an action or chat succeeds: count it, charge the credits for the model that REALLY answered, and
// return a warning line if this spend crossed 80% or 100% of the month's credits.
async function settle(ctx, tenant, action, kind) {
  try {
    meter.bump(tenant.chatId, kind);
    const rc = [...(ctx.receipts || [])].reverse().find((r) => kind !== 'chat' || r.role === 'chat');
    const cost = kind === 'chat' ? (rc ? creditCost('chat', rc.tier) : 0) : creditCost('action');
    if (!cost) return null;
    const r = await meter.charge(tenant.chatId, ctx.ent, cost, { action, model: rc?.model || null });
    const level = r.after != null ? crossing(r.before, r.after, r.total) : null;
    return level ? warningMessage(level, { left: r.left }, { reset: nextReset(ctx.ent.anchor, ctx.ent.cycleStart) }) : null;
  } catch (err) {
    console.warn('[meter] settle failed:', err.message);
    return null;
  }
}
console.log(`Models: hosted ${process.env.GROQ_API_KEY ? 'on' : 'OFF (no GROQ_API_KEY: everything runs on the local model)'} [small ${llm.names.small}, large ${llm.names.large}, vision ${llm.available('vision') ? llm.names.vision : 'off'}, agent ${llm.available('agent') ? llm.names.agent : 'off'}], local ${llm.available('local') ? llm.names.local : 'off'}. Plans: ${entitlements.enabled ? 'on' : 'OFF (no Supabase settings: every business runs in limited mode)'}.`);
// Commands a paused (frozen) customer may still use: seeing help, and disconnecting their own accounts.
const FROZEN_OK_COMMANDS = new Set(['/start', '/help', '/connections', '/deleteaccount', '/deleteaccount_confirm', '/disconnect', '/disconnect_google', '/disconnect_github', '/disconnect_model', '/unlink']);
function logEvent(tenant, row) {
  if (!tenant) return;
  actionLog.log({ chat_id: String(tenant.chatId), business: tenant.name, ...row });
}
// The only free-text we log: a repo or file name the agent worked on, never content.
const detailOf = (args) => args?.repo || args?.filename || args?.proposal?.repo || undefined;
// Runs an action, times it and logs it. Errors are logged as failed, then rethrown for the normal handler.
async function runAction(tenant, action, args) {
  const t0 = Date.now();
  const ctx = als.getStore();
  const kind = action === 'chat' ? 'chat' : 'action';
  const gated = entitlements.enabled && Boolean(ctx?.ent?.plan) && (kind === 'chat' || actionCosts(action)); // no Supabase settings = legacy mode, unmetered
  try {
    if (gated) {
      const st = await meter.state(tenant.chatId, ctx.ent);
      const d = decide(ctx.ent.plan, kind, st, meter.counts(tenant.chatId));
      ctx.tierOverride = d.ok ? d.tierOverride || null : null; // out of credits: chat drops to the free small model
      if (!d.ok) {
        logEvent(tenant, { kind: 'blocked', action, status: 'blocked', reason: d.reason });
        return { text: blockMessage(d.reason, { reset: nextReset(ctx.ent.anchor, ctx.ent.cycleStart) }) };
      }
    }
    const result = await executeAction(tenant, action, args);
    logEvent(tenant, { kind: action === 'chat' ? 'chat' : 'action', action, status: 'done', detail: detailOf(args), ms: Date.now() - t0 });
    if (gated) {
      const warn = await settle(ctx, tenant, action, kind);
      if (warn && result && typeof result === 'object') result.followUp = warn; // sent right after the answer
    }
    return result;
  } catch (err) {
    logEvent(tenant, { kind: 'error', action, status: 'failed', detail: err?.name || 'Error', ms: Date.now() - t0 });
    if (err && typeof err === 'object') err.logged = true;
    throw err;
  }
}

if (ADMIN_ID) {
  store.ensure(ADMIN_ID, { name: 'Admin', isAdmin: true });
} else {
  console.warn('ADMIN_TELEGRAM_ID is not set yet — message the bot once, copy the ID that gets logged below, and add it to .env. Until then nobody can use the bot.');
}
if (!TELEGRAM_WEBHOOK_SECRET) {
  console.warn('TELEGRAM_WEBHOOK_SECRET is not set — anyone who finds your public URL could fake messages (including as you). Set it in .env and re-run setWebhook with secret_token.');
}

// Connections (Google, GitHub). They share one encrypted token vault, which
// needs TOKEN_ENCRYPTION_KEY and PUBLIC_URL. Each provider then needs its own
// settings; if some are missing, that provider is simply off and the rest of
// the bot still runs.
let vault = null;
let google = null;
let github = null;
let aiModel = null; // optional cloud model (coding, etc.)
if (TOKEN_ENCRYPTION_KEY || PUBLIC_URL) {
  if (TOKEN_ENCRYPTION_KEY && PUBLIC_URL) {
    try {
      vault = createVault(CONNECTIONS_FILE || path.join(__dirname, 'data', 'connections.json'), TOKEN_ENCRYPTION_KEY);
    } catch (err) {
      console.error(`Connections disabled: ${err.message}`);
    }
  } else {
    console.warn('Connections disabled: set both PUBLIC_URL and TOKEN_ENCRYPTION_KEY in .env to turn them on.');
  }
}
if (vault) {
  if (GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET) {
    google = createGoogle({
      clientId: GOOGLE_CLIENT_ID,
      clientSecret: GOOGLE_CLIENT_SECRET,
      publicUrl: PUBLIC_URL,
      vault,
      bases: { auth: GOOGLE_AUTH_BASE, token: GOOGLE_TOKEN_URL, revoke: GOOGLE_REVOKE_URL, gmail: GMAIL_API_BASE, calendar: CALENDAR_API_BASE },
      onExpired: (chatId) => googleExpired(chatId),
    });
  } else {
    console.warn('Google connection off: set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env to turn it on.');
  }
  if (GITHUB_APP_ID || GITHUB_APP_SLUG || GITHUB_CLIENT_ID || GITHUB_CLIENT_SECRET || GITHUB_APP_PRIVATE_KEY_PATH) {
    if (GITHUB_APP_ID && GITHUB_APP_SLUG && GITHUB_CLIENT_ID && GITHUB_CLIENT_SECRET && GITHUB_APP_PRIVATE_KEY_PATH) {
      try {
        github = createGitHub({
          appId: GITHUB_APP_ID,
          slug: GITHUB_APP_SLUG,
          clientId: GITHUB_CLIENT_ID,
          clientSecret: GITHUB_CLIENT_SECRET,
          privateKey: readPrivateKey(GITHUB_APP_PRIVATE_KEY_PATH),
          publicUrl: PUBLIC_URL,
          vault,
          bases: { api: GITHUB_API_BASE, web: GITHUB_WEB_BASE },
        });
      } catch (err) {
        console.error(`GitHub connection off: ${err.message}`);
      }
    } else {
      console.warn('GitHub connection off: set GITHUB_APP_ID, GITHUB_APP_SLUG, GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and GITHUB_APP_PRIVATE_KEY_PATH in .env to turn it on.');
    }
  }
}

if (vault) {
  aiModel = createModelConnector({
    vault,
    publicUrl: PUBLIC_URL,
    catalogFile: MODELS_FILE || path.join(__dirname, 'data', 'models.json'),
    dailyLimit: Number(MODEL_DAILY_TASKS) > 0 ? Number(MODEL_DAILY_TASKS) : 25,
    managedDailyLimit: Number(MANAGED_DAILY_TASKS) > 0 ? Number(MANAGED_DAILY_TASKS) : 10,
    managedGlobalLimit: Number(MANAGED_GLOBAL_DAILY_TASKS) > 0 ? Number(MANAGED_GLOBAL_DAILY_TASKS) : 100,
    bases: { anthropic: ANTHROPIC_API_BASE, openai: OPENAI_API_BASE, openrouter: OPENROUTER_API_BASE, groq: GROQ_API_BASE },
  });
  // Optional shortcut: a provider key in .env (git-ignored) is moved into the encrypted vault at startup.
  // After the first successful start you can delete the key line from .env; the vault keeps it.
  if (process.env.GROQ_API_KEY) {
    aiModel.importManaged({
      provider: 'groq',
      apiKey: process.env.GROQ_API_KEY,
      model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
      label: process.env.GROQ_LABEL || 'Intel',
    }).then((status) => console.log(`Groq key from .env: ${status}`))
      .catch((err) => console.log(`Groq key from .env: failed (${err.message})`));
  }
}

const app = express();
app.disable('x-powered-by'); // don't announce what the server runs on
// Behind a hosting proxy (Render, a tunnel) every request arrives from the proxy's address, so the per-IP
// rate limits would lump every user together. TRUST_PROXY=1 tells Express to read the real client address
// from the one proxy in front of it. Leave it unset when nothing sits in front of the server.
// TRUST_PROXY=cloudflare is for Render: all its traffic arrives through Cloudflare, which always sets
// CF-Connecting-IP itself, so a visitor can't fake it (X-Forwarded-For can be faked, and has extra hops there).
{
  const tp = String(process.env.TRUST_PROXY || '').trim();
  if (/^cloudflare$/i.test(tp)) {
    app.use((req, _res, next) => {
      const ip = String(req.headers['cf-connecting-ip'] || '').trim();
      if (net.isIP(ip)) Object.defineProperty(req, 'ip', { value: ip, configurable: true });
      next();
    });
  } else if (tp) app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const CONFIRM_WORDS = ['yes', 'y', 'yeah', 'yep', 'confirm', 'do it', 'go ahead', 'sure', 'correct', 'ok', 'okay'];
const CANCEL_WORDS = ['no', 'n', 'nope', 'cancel', 'stop', 'nevermind', 'never mind', "don't", 'dont'];
const isConfirmation = (t) => CONFIRM_WORDS.includes(t.trim().toLowerCase());
const isCancellation = (t) => CANCEL_WORDS.includes(t.trim().toLowerCase());

// The small local model occasionally double-escapes unicode (an apostrophe
// shows up as the literal text ’), so every outgoing message is cleaned.
function fixStrayUnicodeEscapes(text) {
  if (typeof text !== 'string') return text;
  return text.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

// Keep a chat reply short: at most two sentences. Abbreviations like "e.g." and times like "3:47 PM."
// must not count as the end of a sentence.
function trimChatReply(reply) {
  if (reply.includes('```')) return reply.replace(/\r/g, '').trim().slice(0, 3500); // code keeps its line breaks and length
  const text = reply.replace(/\s+/g, ' ').trim()
    .replace(/\b(e)\.(g)\./gi, '$1\u0001$2\u0001').replace(/\b(i)\.(e)\./gi, '$1\u0001$2\u0001')
    .replace(/\b(etc|vs|approx|Mr|Mrs|Ms|Dr|St|No)\./g, '$1\u0001');
  const parts = text.split(/(?<=[.!?])\s+(?=[A-Z"'(\/\d])/);
  return parts.slice(0, 2).join(' ').replace(/\u0001/g, '.').slice(0, 450).trim();
}

// A safe filename: no folders, no odd characters, never "." or "..".
function safeFileName(name, fallback) {
  const base = path.basename(String(name || '')).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  if (!base || base === '.' || base === '..') return fallback;
  return base;
}
function withExtension(name, ext) {
  return name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
}

// Models sometimes hand back rows that aren't arrays. Force a clean 2D table.
function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, 500).map((r) => (Array.isArray(r) ? r : [r == null ? '' : String(r)]));
}

// ---------------------------------------------------------------------------
// Telegram
// ---------------------------------------------------------------------------

// ---- Short conversation memory (so a follow-up like "what did you just say?" makes sense) ----
// In RAM only, per chat, last ~12 exchanges for 2 hours; links and anything key-like are scrubbed first,
// slash commands are never stored, and a restart forgets it all. Only the chat model ever sees it.
const MEMORY_TTL_MS = Number(process.env.MEMORY_TTL_MS) || 2 * 60 * 60 * 1000;
const MEMORY_MAX_TURNS = 24;
const chatMemory = new Map();
function remember(chatId, role, text) {
  const clean = String(text || '').replace(/https?:\/\/\S+/g, '[link]').replace(new RegExp(SECRET_RE.source, 'g'), '[removed]').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!clean) return;
  const key = String(chatId);
  const list = (chatMemory.get(key) || []).filter((m) => Date.now() - m.at < MEMORY_TTL_MS);
  list.push({ role, content: clean, at: Date.now() });
  chatMemory.set(key, list.slice(-MEMORY_MAX_TURNS));
}
// A new chat on the website starts clean; reopening an old one hands back its last few turns.
function resetMemory(chatId, turns = []) {
  chatMemory.delete(String(chatId));
  pendingActions.delete(String(chatId));
  agentDrafts.delete(String(chatId));
  for (const t of turns) remember(chatId, t.role === 'assistant' ? 'assistant' : 'user', t.text);
}
function recall(chatId) {
  const list = (chatMemory.get(String(chatId)) || []).filter((m) => Date.now() - m.at < MEMORY_TTL_MS);
  // the chat model answers in JSON, so show its earlier turns the same way
  const REFUSAL_RE = /^(no[,.]?\s+)?(i('m| am) (not (able|capable|sure)|unable)|i (can'?t|cannot|don'?t (have|know|remember|want)|haven'?t|made a mistake)|i'?d (rate|like to be able))/i;
  return list.filter((m) => !(m.role === 'assistant' && REFUSAL_RE.test(m.content))).map((m) => (m.role === 'assistant' ? { role: 'assistant', content: JSON.stringify({ reply: m.content }) } : { role: 'user', content: m.content }));
}

async function sendTelegramMessage(chatId, text) {
  let clean = fixStrayUnicodeEscapes(String(text));
  if (clean.length > 4000) clean = `${clean.slice(0, 3990)}\n…(trimmed)`; // Telegram caps messages at 4096
  const webSink = als.getStore()?.sink; // a message typed on the website: the answer goes back to the website
  if (webSink) { webSink.push(clean); remember(chatId, 'assistant', clean); return; }
  const res = await fetch(`${TG}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: clean }),
  });
  if (!res.ok) console.error(`Telegram sendMessage failed: ${res.status} ${await res.text()}`);
  else remember(chatId, 'assistant', clean);
}

async function sendTelegramDocument(chatId, filePath, caption) {
  const webSink = als.getStore()?.sink;
  if (webSink) { // the page offers it as a download (up to 4 MB)
    try {
      const buf = fs.readFileSync(filePath);
      if (buf.length > 4 * 1024 * 1024) webSink.push(`I made a file (${path.basename(filePath)}) but it's too big to download here. Ask me for it in Telegram.`);
      else webSink.pushFile({ name: path.basename(filePath), data: buf.toString('base64') });
    } catch { webSink.push('I made a file but couldn\'t read it back. Try again.'); }
    return;
  }
  const form = new FormData();
  form.append('chat_id', String(chatId));
  if (caption) form.append('caption', caption);
  form.append('document', new Blob([fs.readFileSync(filePath)]), path.basename(filePath));
  const res = await fetch(`${TG}/sendDocument`, { method: 'POST', body: form });
  if (!res.ok) console.error(`Telegram sendDocument failed: ${res.status} ${await res.text()}`);
}

// Needed to build the invite link. Non-fatal: without it, /invite just hands
// back the raw code instead of a link.
async function getBotUsername() {
  try {
    const res = await fetch(`${TG}/getMe`, { signal: AbortSignal.timeout(5000) });
    const data = await res.json();
    return data?.result?.username || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Local model
// ---------------------------------------------------------------------------

// Every router / writer / chat model call goes through llm.js. "role" says what the call is for; the
// current chat's plan (via als) says which model that role uses and what to fall back to.
async function callLocalModel(systemPrompt, userText, { role = 'router', history = [], temperature = 0, timeoutMs } = {}) {
  const ctx = als.getStore();
  try {
    const r = await llm.run(ctx?.ent?.plan || null, role, {
      system: systemPrompt, user: userText, history, temperature, json: true,
      ...(role === 'chat' && ctx?.tierOverride ? { tierOverride: ctx.tierOverride } : {}),
      maxTokens: role === 'chat' ? 1200 : 3000,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    return r.data;
  } catch (err) {
    throw new Error("Couldn't reach the AI model right now.");
  }
}

// Answer from the bigger coding model. It is STREAMED: a non-streamed request
// stays silent until the whole answer is done, and Node drops a connection that
// is silent for 5 minutes — which is exactly what happened on a slow computer.
// A big window so a whole file fits; the long timeout covers loading the model.
async function callCodeText(systemPrompt, userText, { json = false } = {}) {
  if (/^(off|none|false|0)?$/i.test(String(OLLAMA_HOST).trim())) {
    throw new Error('This server has no local coding model. Connect a cloud model with /model to use coding tasks.');
  }
  let res;
  try {
    res = await fetch(`${OLLAMA_HOST}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(900_000),
      body: JSON.stringify({
        model: CODE_MODEL,
        messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userText }],
        stream: true,
        keep_alive: '30m', // stay loaded between tasks so the next one starts fast
        ...(json ? { format: 'json' } : {}),
        options: { temperature: 0.1, num_ctx: 8192, num_predict: 4096 },
      }),
    });
  } catch (err) {
    const why = err.name === 'TimeoutError' ? 'it took too long to start answering' : `${err.name}${err.cause?.code ? ` ${err.cause.code}` : ''}`;
    throw new Error(`Couldn't reach the coding model (${why}) — is "ollama serve" running and is ${CODE_MODEL} installed?`);
  }
  if (!res.ok) throw new Error(`Ollama API error: ${res.status} ${await res.text()} — try: ollama pull ${CODE_MODEL}`);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let out = '';
  const take = (line) => {
    if (!line.trim()) return;
    let j;
    try { j = JSON.parse(line); } catch { return; }
    if (j.error) throw new Error(`Ollama error: ${j.error}`);
    out += j.message?.content || '';
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        take(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    take(buf);
  } catch (err) {
    if (err.message.startsWith('Ollama error')) throw err;
    throw new Error(`The coding model stopped answering partway (${err.name}${err.cause?.code ? ` ${err.cause.code}` : ''}).`);
  }
  return out;
}
const callCodeJson = async (system, user) => JSON.parse(await callCodeText(system, user, { json: true }));

// ---------------------------------------------------------------------------
// Per-business workspace + tools
// ---------------------------------------------------------------------------

const desktopDir = () => path.join(os.homedir(), 'Desktop');

// Where a business's files live. The admin keeps using the Desktop (so
// everything you've already built still works); everyone else gets a private
// folder named after their chat ID.
// The owner's files used to go straight onto the real Desktop. Now they go to workspaces/owner by default;
// OWNER_WORKSPACE=desktop in .env brings the old behaviour back, or set it to any folder path.
const OWNER_WS = String(process.env.OWNER_WORKSPACE || '').trim();
const ownerOnDesktop = OWNER_WS.toLowerCase() === 'desktop';
function ownerDir() {
  if (ownerOnDesktop) return desktopDir();
  if (OWNER_WS) return path.resolve(OWNER_WS.replace(/^~(?=\/|$)/, os.homedir()));
  return path.join(workspacesRoot, 'owner');
}
function workspaceFor(tenant) {
  const dir = tenant.isAdmin ? ownerDir() : path.join(workspacesRoot, String(tenant.chatId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
const where = (tenant) => (tenant.isAdmin && ownerOnDesktop ? 'your Desktop' : 'your workspace');

function addNote(tenant, text) {
  let count;
  try { count = notes.add(tenant.chatId, text); } catch (err) {
    console.error('[notes] could not save:', err?.code || err?.name || 'Error');
    alert('notes-save', "A note couldn't be saved to disk (check free space and folder permissions).");
    return "Sorry, I couldn't save that note just now. Nothing was saved, so please try again in a minute.";
  }
  return `Got it, saved 👍 That's ${count} note${count === 1 ? '' : 's'} total now.`;
}

function listNotes(tenant) {
  const list = notes.list(tenant.chatId);
  if (list.length === 0) return "You don't have any notes saved yet.";
  return list.map((n, i) => `${i + 1}. ${n.text}`).join('\n');
}

async function getWeather(location) {
  const geoRes = await fetch(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(location)}&count=1`);
  if (!geoRes.ok) throw new Error(`Geocoding API error: ${geoRes.status}`);
  const geoData = await geoRes.json();
  const place = geoData.results?.[0];
  if (!place) return `Hmm, I couldn't find a place called "${location}" — mind double-checking the spelling?`;

  const weatherRes = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current_weather=true`);
  if (!weatherRes.ok) throw new Error(`Weather API error: ${weatherRes.status}`);
  const weatherData = await weatherRes.json();
  const current = weatherData.current_weather;
  if (!current) return `Found ${location}, but couldn't pull current weather for it right now.`;

  return `${place.name}${place.admin1 ? `, ${place.admin1}` : ''} is at ${current.temperature}°C right now, winds around ${current.windspeed} km/h.`;
}

function writeTextFile(tenant, filename, content) {
  const ws = workspaceFor(tenant);
  const safeName = safeFileName(filename, 'note-from-agent.txt');
  const fullPath = path.join(ws, safeName);
  fs.writeFileSync(fullPath, content, 'utf8');
  return { text: `Done — "${safeName}" is saved in ${where(tenant)}.`, file: fullPath };
}

function draftEmail(tenant, recipient, subject, body) {
  const ws = workspaceFor(tenant);
  const safeName = `email-draft-${Date.now()}.txt`;
  fs.writeFileSync(path.join(ws, safeName), `To: ${recipient || '(not specified)'}\nSubject: ${subject}\n\n${body}`, 'utf8');
  return {
    text: `Here's your draft:\n\nTo: ${recipient || '(not specified)'}\nSubject: ${subject}\n\n${body}\n\n— Nothing was sent. A copy is saved as "${safeName}" in ${where(tenant)}.`,
  };
}

function writeExcelFile(tenant, filename, rows) {
  const ws = workspaceFor(tenant);
  const safeName = withExtension(safeFileName(filename, 'data.xlsx'), '.xlsx');
  const fullPath = path.join(ws, safeName);
  const sheet = XLSX.utils.aoa_to_sheet(rows);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
  XLSX.writeFile(book, fullPath);
  return {
    text: `All set — "${safeName}" is ready with ${rows.length} row${rows.length === 1 ? '' : 's'}.`,
    file: fullPath,
  };
}

// Spreadsheets in a workspace. Skips Excel's "~$name.xlsx" lock files (they
// appear while a file is open and would make names look ambiguous).
function listExcelFiles(tenant) {
  try {
    return fs.readdirSync(workspaceFor(tenant)).filter(
      (f) => f.toLowerCase().endsWith('.xlsx') && !f.startsWith('~$') && !f.startsWith('.'),
    );
  } catch {
    return [];
  }
}

// Lets people say "inventory" instead of "inventory.xlsx" — matches against
// what's actually in THEIR workspace and nobody else's.
function resolveExcelFilename(tenant, hint) {
  const files = listExcelFiles(tenant);
  if (files.length === 0) return { error: `You don't have any spreadsheets in ${where(tenant)} yet.` };

  const normalize = (s) => s.toLowerCase().replace(/\.xlsx$/, '').replace(/[^a-z0-9]/g, '');
  const target = normalize(hint || '');

  let matches = files.filter((f) => normalize(f) === target);
  if (matches.length === 1) return { filename: matches[0] };

  matches = target ? files.filter((f) => normalize(f).includes(target) || target.includes(normalize(f))) : [];
  if (matches.length === 1) return { filename: matches[0] };
  if (matches.length > 1) return { error: `A few spreadsheets match "${hint}" — which one did you mean? ${matches.join(', ')}` };

  return { error: `I couldn't find a spreadsheet matching "${hint}". You've got: ${files.join(', ')}` };
}

function readExcelFile(tenant, filename) {
  const safeName = safeFileName(filename, '');
  const fullPath = path.join(workspaceFor(tenant), safeName);
  if (!safeName || !fs.existsSync(fullPath)) {
    return { error: `I can't find "${safeName || filename}" in ${where(tenant)} — is the name right?` };
  }
  const book = XLSX.readFile(fullPath);
  const sheet = book.Sheets[book.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });
  return { safeName, fullPath, rows };
}

function formatRowsAsText(rows) {
  if (!rows || rows.length === 0) return '(empty)';
  const shown = rows.slice(0, 60).map((row) => row.join(' | '));
  if (rows.length > 60) shown.push(`…and ${rows.length - 60} more rows`);
  return shown.join('\n');
}

async function editExcelWithLLM(currentRows, instruction) {
  const systemPrompt = `You are given the current contents of a spreadsheet as a JSON array of rows (the first row is the header). Apply the requested change and return the FULL updated table — every existing row that should remain, plus any additions or edits requested. Keep everything not mentioned in the request unchanged. Respond ONLY with valid JSON: {"rows": [[...], [...], ...]}`;
  const parsed = await callLocalModel(systemPrompt, `Current table:\n${JSON.stringify(currentRows)}\n\nRequested change:\n${instruction}`, { role: 'writer' });
  const rows = normalizeRows(parsed.rows);
  if (rows.length === 0) throw new Error('Model did not return a usable table');
  return rows;
}

function applyExcelEdit(fullPath, updatedRows) {
  const sheet = XLSX.utils.aoa_to_sheet(updatedRows);
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
  XLSX.writeFile(book, fullPath);
}

// A short before/after summary so the confirmation says what's changing.
function summarizeExcelDiff(oldRows, newRows) {
  const toKey = (row) => JSON.stringify(row);
  const oldKeys = new Set(oldRows.map(toKey));
  const newKeys = new Set(newRows.map(toKey));
  const added = newRows.filter((r) => !oldKeys.has(toKey(r)));
  const removed = oldRows.filter((r) => !newKeys.has(toKey(r)));

  const lines = [];
  if (added.length) lines.push(`Add: ${added.map((r) => r.join(' / ')).join('; ')}`);
  if (removed.length) lines.push(`Remove/replace: ${removed.map((r) => r.join(' / ')).join('; ')}`);
  if (!lines.length) lines.push('No visible row changes detected (might just be reordering).');
  return lines.join('\n');
}

// Saves the draft in the owner's Gmail when connected (never sends); otherwise,
// or if Gmail can't be reached, falls back to the local text copy.
async function draftEmailAction(tenant, recipient, subject, body) {
  if (!google || !google.isConnected(tenant.chatId)) {
    const local = draftEmail(tenant, recipient, subject, body);
    return google ? { text: `${local.text}\n\nTip: send /connect to save drafts straight into your Gmail.` } : local;
  }
  try {
    const to = /@/.test(recipient || '') ? recipient : '';
    await google.createDraft(tenant.chatId, { to, subject, body });
    const nameNote = recipient && !to ? `\n(I didn't have an email address for "${recipient}", so add it before sending.)` : '';
    return { text: `Saved to your Gmail drafts — nothing was sent.\n\nTo: ${recipient || '(not specified)'}\nSubject: ${subject}\n\n${body}${nameNote}` };
  } catch (err) {
    const local = draftEmail(tenant, recipient, subject, body);
    const why = err instanceof NeedsReconnect ? 'Your Google connection has expired — send /connect to reconnect.' : "I couldn't reach Gmail just now, so I only saved it here.";
    return { text: `${local.text}\n\n${why}` };
  }
}

async function calendarSummary(tenant, when) {
  if (!google) return "Calendar isn't set up on this server yet.";
  if (!google.isConnected(tenant.chatId)) return "Your calendar isn't connected yet — send /connect to link your Google account.";
  const w = ['today', 'tomorrow', 'week'].includes(when) ? when : 'today';
  let events;
  try {
    events = await google.listEvents(tenant.chatId, w, tenantTz(tenant));
  } catch (err) {
    if (err instanceof NeedsReconnect) return 'Your Google connection has expired — send /connect to reconnect.';
    throw err;
  }
  const label = { today: 'the rest of today', tomorrow: 'tomorrow', week: 'the next 7 days' }[w];
  if (!events.length) return `Nothing on your calendar for ${label}.`;
  const fmt = (e) => {
    const d = new Date(e.start);
    if (e.allDay) return `${d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} (all day)`;
    return d.toLocaleString('en-US', { ...(w === 'week' ? { weekday: 'short' } : {}), hour: 'numeric', minute: '2-digit', timeZone: tenantTz(tenant) });
  };
  return `Your calendar for ${label}:\n${events.map((e) => `• ${fmt(e)} — ${e.title}`).join('\n')}`;
}

// Runs only after the owner said yes.
async function doDisconnect(tenant, provider) {
  if (provider === 'google' && google?.isConnected(tenant.chatId)) {
    await google.disconnect(tenant.chatId);
    return 'Disconnected — I no longer have access to your Google account.';
  }
  if (provider === 'github' && github?.isConnected(tenant.chatId)) {
    await github.disconnect(tenant.chatId);
    return 'Disconnected — I removed the GitHub app from your account, so I can no longer see any projects.';
  }
  if (provider === 'model' && aiModel?.hasOwn(tenant.chatId)) {
    const m = aiModel.describeOwn(tenant.chatId);
    aiModel.disconnectOwn(tenant.chatId);
    return `Done — I deleted the ${m.providerLabel} key from my vault, so I can't use it any more. To be thorough, also delete that key in ${m.providerLabel}'s dashboard.`;
  }
  return 'That was already disconnected.';
}

// A customer's Google sign-in stopped working (they removed access in their Google account, changed their
// password, or the token aged out). google.js has already forgotten it; tell them once, and tell the admin.
function googleExpired(chatId) {
  const tenant = store.get(chatId);
  if (!tenant) return;
  store.setPrefs(chatId, { googleExpiredAt: new Date().toISOString() });
  logEvent(tenant, { kind: 'error', action: 'google_expired', status: 'failed', reason: 'Google sign-in stopped working' });
  sendTelegramMessage(chatId, "⚠️ Your Google connection stopped working, so I can't see your calendar or save email drafts right now. Type connect and pick Google to reconnect. It takes about a minute. Anything scheduled will work again as soon as you do.").catch(() => {});
  alert(`google-expired:${chatId}`, `Google stopped working for ${tenant.name || 'a business'} (chat ${chatId}). They've been asked to reconnect.`);
}

// "Delete my account and data". Removes everything this business has with us except payment records
// (see account.js for the exact list). The admin's own record can't be deleted this way.
const deleteAsks = new Map(); // chatId -> when they asked (Telegram needs a second, explicit confirm)
async function deleteAccount(tenant, via) {
  const chatId = String(tenant.chatId);
  if (tenant.isAdmin) return { error: 'admin', message: "The owner account can't be deleted from here." };
  const check = await accounts.check(chatId);
  if (check.error) return { error: 'unavailable', message: "I couldn't reach the account service just now, so nothing was deleted. Try again in a minute." };
  if (check.blocked === 'paid_plan') return { error: 'paid_plan', message: 'You still have a paid plan running. Cancel it first (Settings → Manage billing), then delete your account.' };
  const name = tenant.name || 'a business';
  const remote = await accounts.remove(chatId);
  // local data: saved sign-ins (revoked with Google/GitHub where possible), agents, notes, files, memory
  try { if (google) await google.disconnect(chatId); } catch { /* keep going */ }
  try { if (github) await github.disconnect(chatId); } catch { /* keep going */ }
  try { if (aiModel) aiModel.disconnectOwn(chatId); } catch { /* keep going */ }
  try { vault?.removeAll(chatId); } catch { /* keep going */ }
  try { notes.remove(chatId); } catch { /* keep going */ }
  for (const m of [pendingActions, agentDrafts, manualRuns, bookingAsks, deleteAsks, eventPolledAt]) { try { m.delete(chatId); } catch { /* ignore */ } }
  resetMemory(chatId);
  const ws = path.resolve(workspacesRoot, chatId);
  if (ws.startsWith(path.resolve(workspacesRoot) + path.sep)) { try { fs.rmSync(ws, { recursive: true, force: true }); } catch { /* reported below */ } }
  store.remove(chatId);
  const partial = remote.error ? ['website data'] : remote.failed;
  console.log(`[account] chat ${chatId} deleted via ${via}${partial.length ? ` (incomplete: ${partial.join(', ')})` : ''}`);
  alert(`deleted:${chatId}`, `${name} (chat ${chatId}) deleted their account from ${via}.${partial.length ? ` Some data could not be removed automatically: ${partial.join(', ')}. Remove it by hand in Supabase.` : ' Everything was removed.'}`);
  return { ok: true, partial };
}
const DELETED_MSG = 'Your account and data are deleted: chats, logs, agents, notes, files and saved sign-ins. Payment records are kept for accounting. Thanks for trying co|op.';

// The shared AI key stopped working: tell the admin (at most once an hour).
function notifyAdminOnce(text) { alert('shared-ai', text); }


// ---- Saved changes: find earlier /code results again, and push one later ----
// Every /code result is saved with a proposal.json. /changes lists the recent ones; /push_<id> asks
// whether to push one (same yes/no and same checks as right after /code).
function savedChanges(tenant, limit = 5) {
  const root = path.resolve(workspaceFor(tenant), 'code');
  const found = [];
  let repos = [];
  try { repos = fs.readdirSync(root); } catch { return found; }
  for (const repo of repos) {
    let stamps = [];
    try { stamps = fs.readdirSync(path.join(root, repo)); } catch { continue; }
    for (const stamp of stamps) {
      const dir = path.join(root, repo, stamp);
      try {
        const p = JSON.parse(fs.readFileSync(path.join(dir, 'proposal.json'), 'utf8'));
        const updated = path.resolve(String(p.updatedPath || ''));
        if (!updated.startsWith(dir + path.sep) || !fs.existsSync(updated)) continue; // only files inside this tenant's own folder
        let pushedUrl = null;
        try { pushedUrl = fs.readFileSync(path.join(dir, 'pushed.txt'), 'utf8').trim() || 'yes'; } catch { /* not pushed */ }
        found.push({ id: stamp.toLowerCase().replace(/[^a-z0-9]+/g, '_'), proposal: { ...p, updatedPath: updated, dir }, savedAt: Number(p.savedAt) || 0, pushedUrl });
      } catch { /* not a saved change */ }
    }
  }
  return found.sort((a, b) => b.savedAt - a.savedAt).slice(0, limit);
}
const changeLine = (c) => `${c.proposal.isNew ? 'new file ' : ''}${c.proposal.filePath} in ${c.proposal.repo} — +${c.proposal.added}${c.proposal.removed ? ` −${c.proposal.removed}` : ''}, saved ${new Date(c.savedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}${c.proposal.syntaxOk === false ? ' ⚠️ failed the syntax check' : ''}${c.pushedUrl ? ' ✓ already pushed' : ''}`;

// A message that is clearly "push it" but isn't a command: never something a chat model should answer.
const PUSH_INTENT_RE = /^(please[, ]+)?((go ahead|can you|could you|would you|let'?s|i want you to|i'd like you to|you can)( and)?[, ]+)?(push|commit|merge|deploy)\b/i;

// ---- Coding tasks: read the project, save the changed file locally ----
async function codeTaskAction(tenant, { repo, task, fileHint }) {
  if (!github) return { text: "GitHub isn't set up on this server yet." };
  if (!github.isConnected(tenant.chatId)) return { text: "GitHub isn't connected yet — send /connect github to link it." };
  if (!String(task || '').trim()) return { text: 'What should I do? For example: /code in my app project, fix the bug in server.js where it crashes on an empty message.' };
  // Which AI does the heavy lifting? The business's own pick (see /model):
  // a shared cloud model, their own key, or the local model. Cloud use is capped.
  let callJson = callCodeJson;
  let callText = callCodeText;
  let maxChars;
  // Coding goes to the cloud model (their pick from /model, else their own key, else the shared default).
  // The local model stays the front for chat and everything else; it only writes code when there is no
  // cloud model, or they chose local-only with /model_local.
  const sel = aiModel ? aiModel.resolve(tenant.chatId, tenant.modelChoice, { helper: true }) : null;
  if (sel) {
    // A shared cloud model means their task + one file leave this computer, so
    // a business says yes once first (the owner of the bot doesn't need to ask themselves).
    if (sel.kind === 'managed' && !tenant.isAdmin && !tenant.cloudOk) {
      pendingActions.set(String(tenant.chatId), { action: 'cloud_ok', args: { repo, task, fileHint }, createdAt: Date.now() });
      return { text: `For coding I'd use ${sel.label} (a cloud AI from ${sel.providerLabel}). It gets your task and the one file I'm working on — nothing else. Is that OK? (yes/no)` };
    }
    const slot = aiModel.reserveTask(tenant.chatId, sel);
    if (!slot.ok) {
      return { text: slot.why === 'global'
        ? "The shared AI has reached its limit for today. Try again tomorrow, or use /model_local (slower) in the meantime."
        : `You've used today's ${slot.limit} coding tasks on ${sel.kind === 'own' ? 'your own key' : 'the shared AI'}. It resets tomorrow (UTC).${sel.kind === 'managed' ? ' You can use /model_local (slower) or add your own key with /connect model.' : ''}` };
    }
    callText = (system, user) => aiModel.complete(tenant.chatId, sel, { system, user, maxTokens: 6000 });
    callJson = async (system, user) => extractJson(await aiModel.complete(tenant.chatId, sel, { system, user, maxTokens: 1500 }));
    maxChars = 60_000;
  }
  await sendTelegramMessage(tenant.chatId, sel
    ? `On it — using ${sel.label}. It gets your task and this one file.`
    : "On it with the local model — this can take a few minutes.");
  // Slow computers can take several minutes — say so now and then, so it
  // doesn't look dead.
  let pings = 0;
  const ping = setInterval(() => {
    pings += 1;
    if (pings > 4) return clearInterval(ping);
    sendTelegramMessage(tenant.chatId, pings === 1 ? 'Still working on it…' : 'Still going — this is a big job. Hang tight.').catch(() => {});
  }, 100_000);
  try {
    const result = await runCodeTask(
      {
        github,
        chatId: tenant.chatId,
        callJson,
        callText,
        maxChars,
        outRoot: path.join(workspaceFor(tenant), 'code'),
        showPaths: tenant.isAdmin,
      },
      { repo, task, fileHint },
    );
    // Offer to push — but never do it without a yes. Whatever is pushed is the
    // exact saved file the person just saw (checked again by hash at push time).
    if (result.proposal && result.proposal.syntaxOk === false) {
      // A change that doesn't even parse is not something to push. Keep it as a saved file only.
      result.text += "\n\nNot offering to push: the syntax check failed. It's saved for you to look at; nothing went to GitHub. Try /code again, or see /model.";
    } else if (result.proposal) {
      const pr = result.proposal;
      pendingActions.set(String(tenant.chatId), { action: 'push_change', args: { proposal: pr }, createdAt: Date.now() });
      result.text += `\n\nWant me to push this? Reply yes and I'll open a pull request on a NEW branch — main stays untouched until you merge. (no = keep it as a saved file)`;
    }
    return result;
  } catch (err) {
    if (err instanceof NeedsReconnect) return { text: 'The GitHub connection is gone (the app may have been uninstalled) — send /connect github to reconnect.' };
    if (err?.adminText) notifyAdminOnce(err.adminText); // the shared key broke — the business can't fix that, the admin can
    if (err?.userFacing) return { text: err.message }; // e.g. the AI key was rejected — safe and useful to show
    throw err;
  } finally {
    clearInterval(ping);
  }
}

// Runs only after a "yes". Pushes the saved file to a new branch + pull request.
async function pushChangeAction(tenant, pr) {
  if (!github || !github.isConnected(tenant.chatId)) return { text: "GitHub isn't connected anymore — send /connect github, then ask me for the change again." };
  let content;
  try {
    content = fs.readFileSync(pr.updatedPath, 'utf8');
  } catch {
    return { text: "I can't find the saved file anymore, so I didn't push anything. Ask me for the change again." };
  }
  // The saved file must be exactly what the person approved.
  if (crypto.createHash('sha256').update(content).digest('hex') !== pr.hash) {
    return { text: 'The saved file was changed after I showed it to you, so I did not push it. Ask me again if you want it pushed.' };
  }
  try {
    const r = await github.pushChange(tenant.chatId, pr.repo, {
      filePath: pr.filePath,
      content,
      baseSha: pr.baseSha,
      title: pr.title,
      branchHint: pr.task,
      body: `${pr.summary ? `${pr.summary}\n\n` : ''}Task: ${pr.task}\n\nOpened by Biz Agent after ${tenant.isAdmin ? 'the owner' : tenant.name} approved it in chat. Please review before merging.${pr.syntaxOk === false ? '\n\n⚠️ The automatic syntax check flagged a problem in this file.' : ''}`,
    });
    if (r.error) return { text: `${r.error}${r.branch ? `\n(Branch ${r.branch} was created on GitHub.)` : ''}` };
    if (pr.dir) { try { fs.writeFileSync(path.join(pr.dir, 'pushed.txt'), `${r.url}\n`); } catch { /* cosmetic */ } }
    return { text: `Pushed ✓ pull request #${r.number} opened:\n${r.url}\nNothing is live until you merge it.` };
  } catch (err) {
    if (err instanceof NeedsReconnect) return { text: 'The GitHub connection is gone (the app may have been uninstalled) — send /connect github to reconnect.' };
    throw err;
  }
}

// ---- GitHub (read-only) ----
const ago = (iso) => {
  const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (mins < 60) return `${mins}m ago`;
  if (mins < 48 * 60) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
};
const clip = (t, n = 90) => (String(t).length > n ? `${String(t).slice(0, n - 1)}…` : String(t));

async function githubReply(tenant, action, repoHint) {
  if (!github) return "GitHub isn't set up on this server yet.";
  if (!github.isConnected(tenant.chatId)) return "GitHub isn't connected yet — send /connect github to link it.";
  try {
    if (action === 'list_repos') {
      const list = await github.repos(tenant.chatId);
      if (!list.length) return "I'm connected, but you haven't given me any projects yet. In GitHub: Settings → Applications → Installed GitHub Apps → Configure, then pick repositories.";
      return `Projects I can see:\n${list.map((r) => `• ${r.full}${r.private ? ' 🔒' : ''}`).join('\n')}`;
    }
    if (action === 'list_prs') {
      const r = await github.openPulls(tenant.chatId, repoHint);
      if (r.error) return r.error;
      if (!r.pulls.length) return `No open pull requests in ${r.repo}.`;
      return `Open pull requests in ${r.repo}:\n${r.pulls.map((p) => `• #${p.number} ${clip(p.title)}${p.draft ? ' (draft)' : ''} — ${p.user}, ${ago(p.updatedAt)}`).join('\n')}`;
    }
    const r = await github.buildStatus(tenant.chatId, repoHint);
    if (r.error) return r.error;
    if (!r.runs.length) return `No builds have run in ${r.repo} yet.`;
    const icon = (w) => (w.status !== 'completed' ? '⏳ running' : w.conclusion === 'success' ? '✅ passed' : w.conclusion === 'failure' ? '❌ failed' : `⚪ ${w.conclusion || w.status}`);
    return `Latest builds in ${r.repo}:\n${r.runs.map((w) => `• ${clip(w.name, 40)} — ${icon(w)} (${w.branch}, ${ago(w.at)})`).join('\n')}`;
  } catch (err) {
    if (err instanceof NeedsReconnect) return 'The GitHub connection is gone (the app may have been uninstalled) — send /connect github to reconnect.';
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Understanding the message
// ---------------------------------------------------------------------------

// Each action belongs to a tool group a business can have switched on or off.
// "chat" is deliberately not listed — talking is always allowed.
const ACTION_GROUP = {
  add: 'utilities', multiply: 'utilities', weather: 'utilities', add_note: 'utilities', list_notes: 'utilities',
  write_file: 'files',
  draft_email: 'email',
  write_excel: 'spreadsheets', view_excel: 'spreadsheets', edit_excel: 'spreadsheets',
  list_events: 'calendar', create_event: 'calendar',
  list_repos: 'github', list_prs: 'github', build_status: 'github', code_task: 'github',
};

// ---------------------------------------------------------------------------
// Guardrails around the router. The small model proposes an action; CODE decides whether the person's
// words actually support it. It never acts on a hunch, never invents who an email is to, and says
// plainly what it can't do instead of doing something nearby.
// ---------------------------------------------------------------------------
const EVIDENCE = {
  add: /\d/, multiply: /\d/,
  weather: /\b(weather|temperature|forecast|rain|raining|snow|sunny|degrees|hot|cold|humid|wind)\b/i,
  add_note: /\b(notes?|remember|remind|jot|write (it )?down|save)\b/i,
  list_notes: /\bnotes?\b/i,
  write_file: [/\b(files?|\.txt|text document|document)\b/i, /\b(make|create|save|write|put|store|new|generate|draft|build)\b/i],
  draft_email: /\b(e-?mail|mail|draft)\b/i,
  write_excel: [/\b(excel|spreadsheets?|sheets?|xlsx|table|inventory|expenses|budget|list)\b/i, /\b(make|create|build|start|set up|setup|new|generate|put together|give me|prepare)\b/i],
  view_excel: [/\b(excel|spreadsheets?|sheets?|xlsx|inventory|expenses|budget|table|list)\b|\.xlsx/i, /\b(show|see|open|view|display|list|read|contents?|look|check|pull up|print|what'?s in|what is in|whats in|how many|how much|do i have)\b/i],
  edit_excel: [/\b(excel|spreadsheets?|sheets?|xlsx|inventory|expenses|budget|table|list)\b|\.xlsx/i, /\b(add|update|change|edit|remove|delete|put|insert|set|fill|increase|decrease|rename|append|subtract|plus|minus|mark|record)\b/i],
  list_events: /\b(calendar|schedule|meetings?|agenda|events?|appointments?|today|tomorrow|this week|next week)\b/i,
  list_repos: /\b(repos?|repositor\w*|projects?)\b/i,
  list_prs: /\b(pull requests?|prs?)\b/i,
  build_status: /\b(builds?|tests?|ci|passing|failing|pipeline|actions|checks?)\b/i,
  code_task: /\b(code|coding|fix|bug|bugs|function|add|change|update|edit|refactor|implement|write|crash\w*|error|errors|file|\w+\.(js|ts|py|json|html|css|md))\b/i,
};
const WRITE_ACTIONS = new Set(['draft_email', 'write_file', 'write_excel', 'edit_excel', 'add_note', 'code_task']);
const DO_VERB_RE = /\b(draft|write|compose|create|make|add|save|build|set up|generate|update|change|fix|put|insert|remember|note)\b/i;
const FOLLOWUP_RE = /\b(again|earlier|before|previous(ly)?|the one (from|you)|that one|repeat|you (said|told|just)|what you (said|just))\b|\bhow (do|does|can|would|should)\b.*\bworks?\b|^why\b/i; // talking about the conversation or a concept, not asking for a tool
const QUESTION_RE = /^(who|what|which|when|where|why|whose|is|are|was|were|did|does|do (you|i|we|they|the|my|those|these)|has|have|had|any)\b|\?\s*$/i;

// Things this assistant genuinely can't do — said plainly, once, with the nearest thing it can do.
const LIMITS = [
  { re: /\b(who|did|has|have|any|check|read|show|list|see|find|search|open|what'?s in|what is in|what are)\b.*\b(inbox|e-?mails?|mail|drafts?)\b|\b(inbox|unread)\b/i,
    not: /\b(draft|write|compose|create|make|prepare)\b.*\b(an?|the)\s+e-?mail\b/i,
    reply: "I can write email drafts (saved to your Gmail drafts — never sent), but I can't read your inbox or list your drafts. To make one, say: draft an email to John about Friday." },
];
function limitReply(text) {
  for (const l of LIMITS) if (l.re.test(text) && !(l.not && l.not.test(text))) return l.reply;
  return null;
}

// ---------------------------------------------------------------------------
// Time zones, booking events on the calendar, and agents (phase 4).
// when.js reads dates/times in plain words; agents.js is the build-an-agent questions; google.js talks to Google.
// ---------------------------------------------------------------------------
const SERVER_TZ = validTz(process.env.TZ) ? process.env.TZ : (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
const tenantTz = (tenant) => (validTz(tenant?.tz) ? tenant.tz : SERVER_TZ);
const TIME_ASK = 'What time should I put it? For example: schedule a meeting with Tom tomorrow at 3pm.';
const DAY_TIME_ASK = 'What day and time? For example: schedule a meeting with Tom tomorrow at 3pm.';
const bookingAsks = new Map(); // chatId -> { text, at }: we asked "what day and time?" and are waiting for the answer
// They answered our "what day and time?" with just the time (or "yes a meeting tomorrow at 3"): join it to the question it answers.
function bookingFollowUp(key, text, tenant) {
  const ask = bookingAsks.get(key);
  if (!ask) return null;
  bookingAsks.delete(key);
  if (Date.now() - ask.at > 10 * 60000 || text.startsWith('/')) return null;
  const rest = text.replace(/^(?:yes|yeah|yep|yup|ok|okay|and|also|so)[,.!]?\s+/i, '').trim();
  if (/^(?:what|what's|whats|when|how|who|why|which|is|are|do|does|can|show|list|tell)\b/i.test(rest) || !parseWhen(rest, { tz: tenantTz(tenant) })) return null;
  return looksLikeBooking(rest) ? rest : `${ask.text} ${rest}`;
}
// A chat reply cannot add, schedule or send anything. If the AI says it did, that is not true.
const CLAIMED_DONE_RE = /\b(?:i(?:'ve| have)?|i'll|i will)\s+(?:just\s+|now\s+|gone ahead and\s+)?(?:added|scheduled|booked|created|put|set up|saved|sent|drafted|deleted|removed|updated|logged)\b[^.?!]{0,100}\b(?:calendar|event|meeting|appointment|invite|email|draft|spreadsheet|sheet|note|file|reminder)\b|\b(?:has|have) been (?:added|scheduled|booked|created|saved|sent)\b/i;

// Is this message an order to put something on the calendar? Code decides, from their own words — the AI only
// helps with the title. Fills in the start/end/title, or says what's missing.
function vetBooking(tenant, text, parsed) {
  text = fixBookingTypos(text);
  const booking = looksLikeBooking(text);
  const a = parsed.action;
  if (!booking) {
    if (a === 'create_event') { // the AI picked "add to calendar" but they only asked about their schedule
      if (/\b(calendar|schedule|agenda|meetings?|appointments?|events?)\b/i.test(text)) { parsed.action = 'list_events'; parsed.when = /\btomorrow\b/i.test(text) ? 'tomorrow' : /\bweek\b/i.test(text) ? 'week' : 'today'; }
      else parsed.action = 'chat';
    }
    return null;
  }
  if (a && !['list_events', 'chat', 'create_event', 'add_note', 'write_file'].includes(a)) return null; // a spreadsheet or email request keeps its own route
  parsed.action = 'create_event';
  const tz = tenantTz(tenant);
  const w = parseWhen(text, { tz });
  if (!w) return { reply: DAY_TIME_ASK };
  if (!w.hasTime) return { reply: TIME_ASK };
  if (w.past) return { reply: 'That time has already passed today. Did you mean tomorrow? Try: schedule a meeting with Tom tomorrow at 3pm.' };
  const dur = parseDuration(text) || 60;
  parsed.startISO = w.start.toISOString();
  parsed.endISO = new Date(w.start.getTime() + dur * 60000).toISOString();
  parsed.vague = w.vague; parsed.rolled = w.rolled; parsed.tz = tz;
  const words = new Set(String(text).toLowerCase().match(/[a-z]{3,}/g) || []);
  const t = typeof parsed.title === 'string' ? parsed.title.replace(/\s+/g, ' ').trim() : '';
  const grounded = t && t.length <= 80 && !/^(null|none|n\/a|undefined)$/i.test(t) && (t.toLowerCase().match(/[a-z]{3,}/g) || []).some((x) => words.has(x));
  parsed.title = grounded ? t : deriveTitle(text);
  return null;
}

// The "I'll add this — OK?" message. Returns text; sets args.confirmOk only when there is really something to confirm.
async function confirmEventPrompt(tenant, args) {
  if (!google) return "Calendar isn't set up on this server yet.";
  if (!google.isConnected(tenant.chatId)) return "Your calendar isn't connected yet — send /connect to link your Google account, then ask again.";
  const tz = args.tz || tenantTz(tenant);
  const start = new Date(args.startISO), end = new Date(args.endISO);
  let clash = [];
  try {
    clash = (await google.eventsBetween(tenant.chatId, args.startISO, args.endISO)).filter((e) => !e.allDay).slice(0, 3);
  } catch (err) {
    if (err instanceof NeedsReconnect) return 'Your Google connection has expired — send /connect to reconnect, then ask again.';
    // can't check for clashes right now: still fine to ask
  }
  args.confirmOk = true;
  const sp = zonedParts(start, tz), ep = zonedParts(end, tz);
  const mins = Math.round((end - start) / 60000);
  const dur = mins % 60 === 0 ? `${mins / 60} hour${mins === 60 ? '' : 's'}` : mins > 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
  let msg = `I'll add this to your Google Calendar:\n\n📅 ${args.title}\n🕒 ${formatWhen(start, tz)} – ${clock12(ep.h, ep.mi)} ${tzAbbrev(start, tz)} (${dur})`;
  if (clash.length) msg += `\n⚠️ Heads up — you already have ${clash.map((e) => { const p = zonedParts(new Date(e.start), tz); return `"${e.title}" at ${clock12(p.h, p.mi)}`; }).join(' and ')} then.`;
  if (args.vague) msg += `\n(You didn't say AM or PM, so I guessed ${clock12(sp.h, sp.mi)}.)`;
  if (args.rolled) msg += `\n(That time has already passed, so I used the next one.)`;
  return `${msg}\n\nAdd it? (yes/no)`;
}

// Runs only after the owner said yes.
async function createEventAction(tenant, args) {
  if (!google?.isConnected(tenant.chatId)) return { text: "Your calendar isn't connected yet — send /connect to link your Google account." };
  const tz = args.tz || tenantTz(tenant);
  try {
    await google.createEvent(tenant.chatId, { title: args.title, startISO: args.startISO, endISO: args.endISO, tz });
  } catch (err) {
    if (err instanceof NeedsMoreAccess) return { text: 'To add events I need a bit more permission than you gave me before. Send /connect google, approve it again, then say it again. Nothing was added.' };
    if (err instanceof NeedsReconnect) return { text: 'Your Google connection has expired — send /connect to reconnect, then ask again. Nothing was added.' };
    console.warn('[calendar] add failed:', err?.message);
    return { text: "I couldn't add it to your calendar just now, so nothing was added. Try again in a minute." };
  }
  const ep = zonedParts(new Date(args.endISO), tz);
  return { text: `Added to your calendar ✅\n📅 ${args.title}\n🕒 ${formatWhen(new Date(args.startISO), tz)} – ${clock12(ep.h, ep.mi)}` };
}

// ---- agents ----
const agentDrafts = new Map(); // chatId -> where they are in the build-an-agent questions
const manualRuns = new Map(); // chatId -> { day, n } so "run it now" can't be spammed
const MAX_MANUAL_RUNS = Number(process.env.AGENT_MANUAL_RUNS_PER_DAY) || 10;
const agentCap = (tenant) => Math.min(10, Math.max(1, Number(tenant?.agentCap) || Number(process.env.MAX_AGENTS) || agentKit.DEFAULT_MAX_AGENTS));
function agentCtx(tenant) {
  return {
    cap: agentCap(tenant), count: store.agents(tenant.chatId).length, tz: tenantTz(tenant), now: new Date(),
    tools: agentKit.availableTools(tenant, { googleOn: Boolean(google), googleConnected: Boolean(google?.isConnected(tenant.chatId)) }),
    resolveSheet: (name) => { const r = resolveExcelFilename(tenant, name); return r.error ? { error: r.error } : { filename: r.filename }; },
  };
}
async function continueAgentDraft(tenant, chatId, key, draft, text) {
  const r = agentKit.stepDraft(draft, text, agentCtx(tenant));
  if (r.create) {
    agentDrafts.delete(key);
    const rec = agentKit.newAgentRecord(r.create);
    const added = store.addAgent(chatId, rec, agentCap(tenant));
    if (added.error) return sendTelegramMessage(chatId, 'You already have the most agents you can have right now. Remove one first: /agent delete <number>.');
    logEvent(tenant, { kind: 'action', action: 'agent_create', status: 'done' });
    return sendTelegramMessage(chatId, agentKit.createdText(rec, store.agents(chatId).length - 1, tenantTz(tenant)));
  }
  if (r.draft) agentDrafts.set(key, { ...r.draft, createdAt: Date.now() }); else agentDrafts.delete(key);
  return sendTelegramMessage(chatId, r.reply);
}
async function handleAgentCommand(tenant, chatId, arg) {
  const say = (t) => sendTelegramMessage(chatId, t);
  const key = String(chatId);
  const tz = tenantTz(tenant);
  const agents = store.agents(chatId);
  const cap = agentCap(tenant);
  const [sub = '', ...more] = String(arg || '').trim().split(/\s+/);
  const verb = sub.toLowerCase();
  const rest = more.join(' ').trim();
  if (!verb) return say(agentKit.listText(agents, cap, tz));
  if (['new', 'create', 'build', 'add'].includes(verb)) {
    if (agents.length >= cap) return say(`You already have ${agents.length} agents — the most you can have right now. Remove one first: /agent delete <number>.`);
    pendingActions.delete(key);
    const s = agentKit.startDraft(rest, { cap, count: agents.length });
    agentDrafts.set(key, { ...s.draft, createdAt: Date.now() });
    return say(s.reply);
  }
  if (verb === 'cancel') { const had = agentDrafts.delete(key); return say(had ? 'Scrapped it. Nothing was saved.' : 'Nothing to cancel.'); }
  if (verb === 'schedule') {
    const m = /^(\d{1,2})\s+(.+)$/.exec(rest);
    const a = m && agents[+m[1] - 1];
    if (!a) return say('Which one, and when? For example: /agent schedule 1 every weekday at 8am');
    const s = parseSchedule(m[2], { tz });
    if (!s) return say(`I didn't catch a time. Try "every weekday at 8am", "daily at 5:30pm", "tomorrow at 9am", or "only when I ask".`);
    if (s.kind === 'before_event' && !google?.isConnected(chatId)) return say('Running before your meetings needs your calendar. Send /connect google first.');
    store.updateAgent(chatId, a.id, { schedule: s, enabled: true, armedAt: new Date().toISOString(), briefed: {} });
    return say(`Done — ${a.name} will run ${describeSchedule(s, tz)}.`);
  }
  const known = ['run', 'pause', 'resume', 'delete', 'remove', 'show', 'info'];
  const a = known.includes(verb) ? agentKit.findAgent(agents, rest) : agentKit.findAgent(agents, String(arg).trim());
  if (!a) return say(agents.length ? `I don't see that agent. ${agentKit.listText(agents, cap, tz)}` : agentKit.listText(agents, cap, tz));
  const i = agents.indexOf(a);
  if (verb === 'run') {
    const day = new Date().toISOString().slice(0, 10);
    const m = manualRuns.get(key);
    const n = m && m.day === day ? m.n : 0;
    if (n >= MAX_MANUAL_RUNS) return say(`That's ${MAX_MANUAL_RUNS} manual runs today — enough for now. It still runs on its schedule.`);
    manualRuns.set(key, { day, n: n + 1 });
    return deliver(chatId, tenant, await runAction(tenant, 'agent_run', { agentId: a.id, manual: true }));
  }
  if (verb === 'pause') { store.updateAgent(chatId, a.id, { enabled: false }); return say(`Paused ${a.name}. Bring it back with /agent resume ${i + 1}.`); }
  if (verb === 'resume') {
    store.updateAgent(chatId, a.id, { enabled: true, armedAt: new Date().toISOString() });
    return say(a.schedule?.kind === 'once' ? `${a.name} is back on, but its one-time moment has passed. Give it a new time: /agent schedule ${i + 1} tomorrow at 9am` : `${a.name} is back on — ${describeSchedule(a.schedule, tz)}.`);
  }
  if (verb === 'delete' || verb === 'remove') {
    pendingActions.set(key, { action: 'agent_delete', args: { agentId: a.id }, createdAt: Date.now() });
    return say(`Delete "${a.name}"? That can't be undone.\n\nGo ahead? (yes/no)`);
  }
  return say(agentKit.agentDetail(a, i, tz));
}
async function agentDeleteAction(tenant, args) {
  const a = store.agents(tenant.chatId).find((x) => x.id === args.agentId);
  if (!a) return { text: 'That agent is already gone.' };
  store.removeAgent(tenant.chatId, a.id);
  return { text: `Deleted "${a.name}".` };
}
const eventLines = (events, tz) => (events.length ? events.map((e) => {
  const d = new Date(e.start);
  return `• ${e.allDay ? `${d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' })} (all day)` : d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: tz })} — ${e.title}`;
}).join('\n') : '(nothing)');
// What an agent does when it runs: gather what its tools can read, have the AI write one short message. Never changes anything.
async function agentRunAction(tenant, args) {
  const agent = store.agents(tenant.chatId).find((a) => a.id === args.agentId);
  if (!agent) return { text: 'That agent no longer exists.' };
  const tz = tenantTz(tenant);
  const now = new Date();
  const tools = agent.tools || [];
  const parts = [];
  let ev = args.event || null;
  if (agent.schedule?.kind === 'before_event' && !ev) { // "run it now": practise on the next real meeting
    try {
      const soon = (await google.eventsBetween(tenant.chatId, now.toISOString(), new Date(now.getTime() + 24 * 3600e3).toISOString())).filter((e) => !e.allDay);
      ev = soon[0] ? { title: soon[0].title, start: soon[0].start } : null;
    } catch { ev = null; }
    if (!ev) return { text: `🤖 ${agent.name}: I don't see a meeting in the next 24 hours to practise on. It will run ${describeSchedule(agent.schedule, tz)} once you have one.` };
  }
  if (ev) {
    const p = zonedParts(new Date(ev.start), tz);
    const mins = Math.round((Date.parse(ev.start) - now.getTime()) / 60000);
    parts.push(`THE MEETING THIS MESSAGE IS ABOUT:\n• ${clock12(p.h, p.mi)} — ${ev.title}${mins > 0 ? ` (starts in ${mins} minutes)` : ''}`);
  }
  if (tools.includes('calendar')) {
    if (!tenant.tools.includes('calendar') || !google?.isConnected(tenant.chatId)) parts.push('CALENDAR: not available (Google is not connected).');
    else {
      try {
        const today = await google.listEvents(tenant.chatId, 'today', tz);
        const tomorrow = await google.listEvents(tenant.chatId, 'tomorrow', tz);
        parts.push(`CALENDAR — rest of today:\n${eventLines(today, tz)}\n\nCALENDAR — tomorrow:\n${eventLines(tomorrow, tz)}`);
      } catch (err) {
        parts.push(`CALENDAR: not available right now${err instanceof NeedsReconnect ? ' (Google needs to be reconnected)' : ''}.`);
      }
    }
  }
  if (tools.includes('notes') && tenant.tools.includes('utilities')) parts.push(`NOTES:\n${listNotes(tenant)}`);
  if (tools.includes('sheet') && tenant.tools.includes('spreadsheets') && agent.sheet) {
    const f = readExcelFile(tenant, agent.sheet);
    parts.push(f.error ? `SPREADSHEET ${agent.sheet}: not available.` : `SPREADSHEET ${f.safeName}:\n${formatRowsAsText(f.rows).slice(0, 3000)}`);
  }
  const data = parts.join('\n\n') || '(this agent was not given any tools)';
  const { system, user } = agentKit.buildRunPrompt({ agent, business: tenant.name, instructions: tenant.isAdmin ? '' : tenant.instructions, nowLabel: `${formatWhen(now, tz)} ${tzAbbrev(now, tz)}`, data });
  let reply = '';
  try {
    const out = await callLocalModel(system, user, { role: 'chat', temperature: 0.3 });
    reply = agentKit.cleanRunOutput(out?.reply);
  } catch { reply = ''; }
  if (!reply || CLAIMED_ACTION_RE.test(reply)) {
    store.updateAgent(tenant.chatId, agent.id, { lastStatus: 'failed' });
    if (!args.manual) alert(`agent-empty:${tenant.chatId}`, `A scheduled agent got no answer from the AI: "${agent.name}" for ${tenant.name || 'a business'} (chat ${tenant.chatId}). Check that Ollama is running (and Groq, if it's the fallback).`);
    return { text: `🤖 ${agent.name}: I couldn't put the message together this time (the AI didn't answer). ${args.manual ? 'Try /agent run again in a minute.' : "I'll try again at its next run."}` };
  }
  store.updateAgent(tenant.chatId, agent.id, { lastRunAt: now.toISOString(), lastStatus: 'ok', runs: (agent.runs || 0) + 1 });
  return { text: `🤖 ${agent.name}\n\n${reply}` };
}


// null = fine to go ahead; { reply } = say this instead; { chat: true } = just talk.
function vetRoute(tenant, text, parsed) {
  const booked = vetBooking(tenant, text, parsed);
  if (booked) return booked;
  const action = parsed.action;
  if (!action || action === 'chat') return null;
  if (action === 'add' && !/\b(add|plus|sum|total|and|together)\b|\+/i.test(text)) return { chat: true }; // the router only knows add/multiply — it must not turn "minus" into "plus"
  if (action === 'multiply' && !/\b(multiply|multiplied|times|product|x)\b|[*×]/i.test(text)) return { chat: true };
  if ((action === 'add' || action === 'multiply') && ![parsed.a, parsed.b].every((n) => n != null && new RegExp(`(^|[^\\d.])${String(n).replace('.', '\\.')}([^\\d]|$)`).test(text))) return { chat: true }; // never calculate numbers they didn't type
  const ev = EVIDENCE[action];
  if (ev && ![].concat(ev).every((re) => re.test(text))) return { chat: true }; // nothing in their words points at this tool
  if (QUESTION_RE.test(text.trim()) && WRITE_ACTIONS.has(action) && !DO_VERB_RE.test(text)) return { chat: true }; // a question is never a request to change something
  if (action === 'draft_email') {
    // The address must come from THEIR words — a model will happily make one up (john.doe@example.com).
    const addr = /[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(text)?.[0];
    const name = /\b(?:to|for)\s+(?!an?\b|the\b|my\b|me\b|about\b)([a-z][\w'-]*(?:\s+[A-Z][\w'-]*)?)/i.exec(text)?.[1];
    const modelRec = String(parsed.recipient || '').trim();
    const nameSaid = modelRec && !/@/.test(modelRec) && modelRec.split(/\s+/).some((w) => w.length >= 3 && text.toLowerCase().includes(w.toLowerCase()));
    if (addr) parsed.recipient = addr;
    else if (nameSaid) parsed.recipient = modelRec;
    else if (name) parsed.recipient = name;
    else return { reply: 'Who is the email to, and what is it about? For example: draft an email to John about Friday.' };
  }
  return null;
}

async function interpretCommand(tenant, text) {
  const context = tenant.isAdmin
    ? ''
    : `You are the assistant for a business called "${tenant.name}".${tenant.instructions ? ` The owner gave you these notes about their business and how they like you to talk: ${tenant.instructions}` : ''}\n`;

  // GitHub actions only appear for businesses that connected it, so everyone
  // else keeps the shorter prompt (small models route better with fewer options).
  const gh = Boolean(github?.isConnected(tenant.chatId) && tenant.tools.includes('github'));
  const ghLines = gh
    ? `- "list_repos": the message asks which projects/repos/repositories you can see.
- "list_prs": the message asks about open pull requests (PRs). Extract "repo" (the project name they mention, or null).
- "build_status": the message asks if the build/tests/CI are passing or failing. Extract "repo" (or null).
- "code_task": the message asks you to write, fix, change or add CODE in a project (fix a bug, add a function, edit a source file). Extract "task" (what to do, in their words), "repo" (or null) and "filename" (the code file they mention, or null).
`
    : '';

  const systemPrompt = `${context}You read a short message and decide which of these actions it's requesting:
- "add": add two numbers. Extract "a" and "b".
- "multiply": multiply two numbers. Extract "a" and "b".
- "weather": look up current weather somewhere. Extract "location" (a city/place name).
- "add_note": remember something for later, ONLY when no file/document/spreadsheet is mentioned. Extract "note" (the text to save).
- "list_notes": show all saved notes. No extra fields needed.
- "write_file": use this whenever the message mentions a .txt file or a plain text document to create — NOT a spreadsheet. Extract "filename" (invent a short one ending in .txt if none is given) and "file_content" (the text to put in it).
- "draft_email": the message asks to draft/write an email. Write a real, well-written "email_subject" and "email_body" yourself based on what's asked (professional tone, appropriate length). Extract "recipient" too if a name/email is mentioned, otherwise null.
- "write_excel": the message asks to CREATE a brand-new spreadsheet from scratch (no existing file mentioned). Build "sheet_rows" as a 2D array of arrays (each inner array is one row of cells, include a header row as the first row if it makes sense) representing the data described. Extract "filename" (invent one ending in .xlsx if none given).
- "view_excel": the message asks to SEE, SHOW, LIST, or CHECK the contents of an existing spreadsheet, with NO change being requested — "what's in my inventory", "show me the budget sheet", "what does X look like". Extract "filename" as whatever name/hint they used — it does NOT need to be exact or include an extension (e.g. just "inventory" is fine), a matching step handles the rest.
- "edit_excel": the message asks to CHANGE, UPDATE, or ADD TO an EXISTING spreadsheet — this includes "add X to [filename]" style requests, where X is a new row/item being added to an existing file. Extract "filename" as whatever name/hint they used — it does NOT need to be exact or include an extension.
- "list_events": the message asks what's on their calendar, schedule, or meetings. Extract "when": "today", "tomorrow", or "week" (default "today").
- "create_event": the message asks to schedule, book or add a meeting, appointment or event to the calendar. Extract "title" (a short name for it, in the person's own words). Do not work out the date or time.
${ghLines}- "chat": anything else — a greeting, small talk, a question about you, opinions, or a request you can't do with the actions above. Use "chat" whenever nothing else clearly fits. No other fields needed.
Rule: if a filename ending in ".xlsx" (or the message otherwise clearly refers to an existing spreadsheet) appears anywhere in the message, ALWAYS choose "edit_excel", never "write_file" and never "write_excel".
Rule: if the word "file" appears with a ".txt" name, or a plain text document is described with no spreadsheet mentioned, choose "write_file", never "add_note".
Respond ONLY with valid JSON: {"action": "add"|"multiply"|"weather"|"add_note"|"list_notes"|"write_file"|"draft_email"|"write_excel"|"view_excel"|"edit_excel"|"list_events"|"create_event"${gh ? '|"list_repos"|"list_prs"|"build_status"|"code_task"' : ''}|"chat", "a": number|null, "b": number|null, "location": string|null, "note": string|null, "filename": string|null, "file_content": string|null, "recipient": string|null, "email_subject": string|null, "email_body": string|null, "sheet_rows": array|null, "when": string|null, "title": string|null${gh ? ', "repo": string|null, "task": string|null' : ''}}`;

  return callLocalModel(systemPrompt, text);
}


// A separate, small prompt just for conversation. Splitting this from routing
// keeps the router prompt short, which the 3B model needs to stay reliable.
// What this assistant can really do for this person, in plain words — one source of truth that the
// chat prompt and the "what can you do" answers both use, so they can never disagree or invent features.
function capabilityList(tenant) {
  const has = (g) => tenant.tools.includes(g);
  const out = [];
  if (has('email')) out.push('draft emails (saved to Gmail drafts, never sent)');
  if (has('spreadsheets')) out.push('create, show and update spreadsheets');
  if (has('files')) out.push('save text files');
  if (has('calendar') && google) out.push('check your calendar and add events you approve');
  if (has('utilities')) out.push('keep notes, do quick math, check the weather');
  out.push('build agents that run on a schedule and message you (send /agents)');
  if (github?.isConnected(tenant.chatId) && has('github')) out.push('look at your GitHub projects and make code changes (shown first, pushed as a pull request only if you say yes)');
  return out;
}
const repoCache = new Map();
async function repoNames(tenant) {
  if (!github?.isConnected(tenant.chatId) || !tenant.tools.includes('github')) return [];
  const hit = repoCache.get(String(tenant.chatId));
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.names;
  let names = [];
  try { names = (await github.repos(tenant.chatId)).map((r) => r.full); } catch { /* offline: no names */ }
  repoCache.set(String(tenant.chatId), { at: Date.now(), names });
  return names;
}
function codingAiLabel(tenant) {
  const sel = aiModel ? aiModel.resolve(tenant.chatId, tenant.modelChoice, { helper: true }) : null;
  return sel ? `${sel.label} (a cloud AI, used only for code changes)` : `the same local model (${OLLAMA_MODEL})`;
}

const CLAIMED_ACTION_RE = /\b(?:connected|reconnected|re-?authorized|linked|disconnected)\b[^.?!]{0,60}\b(?:now|ready|successfully|account|for (?:drafting|use))\b|\bi(?:'ve| have|'m| am| just)? (?:now |just )?(?:connect|reconnect|link|re-?authorize|disconnect)(?:ed|ing)\b|\b(?:re-?connecting|connecting)\b[^.?!]{0,40}\bnow\b|\bshall i (?:re-?)?connect\b/i;
async function chatReply(tenant, userText) {
  const about = tenant.isAdmin ? '' : ` You work for a business called "${tenant.name}".${tenant.instructions ? ` Owner's notes: ${tenant.instructions}` : ''}`;
  const caps = capabilityList(tenant);
  const repos = await repoNames(tenant);
  const systemPrompt = `You are a helpful, direct assistant that people text on their phone.${about}
IN CHAT you can do anything a good conversational AI can do in plain text: answer questions, explain things, give advice, brainstorm, write short drafts, tell jokes, help with homework-style questions, and just talk. You can use emoji. Never say you can't do these. If you don't know something, say so in a full sentence and offer what you can do.
FACTS about your tools and limits — the ONLY things you know about them. Never claim any other tool, integration or maker.
- With the tools in this chat (used when they ask in plain words) you can: ${caps.length ? caps.join('; ') : 'chat only (no tools are switched on for this account)'}.
- You can tell the time and date when asked (answered separately from the computer's clock).
- You can NOT: browse the internet or look up news and current events (web search isn't built in yet), read an inbox, make calls, or send emails/messages to other people for them. Replying in this chat is fine.
${repos.length ? `- Their GitHub projects: ${repos.slice(0, 6).join(', ')}. Code work: if they ask whether you can help with code, say yes — you can fix a bug, add a feature or edit a file in ${repos[0].split('/').pop()}, show the change first, and push only if they say yes — then ask what they need done. Don't show command syntax; they can just describe it.\n` : ''}ABOUT YOURSELF: don't mention what model or computer you run on, and don't talk about yourself unless asked. If asked about your wants, feelings, personality, or to rate yourself, answer briefly and lightly — you're an AI, so no real wants or feelings — and never invent limitations or abilities.
HOW TO REPLY
- Chat like a smart, honest friend. Answer from your own knowledge, accurately. If you're not sure, say "I'm not sure" — never guess or make things up (no invented times, news, numbers, or facts about yourself).
- Be brief: one or two sentences, never more, and no lists or tutorials — EXCEPT when they ask for code or a how-to: then give a complete answer, and put every piece of code in a fenced block that names the language and puts each line of code on its own line (for example \`\`\`python on its own line, the code, then \`\`\` on its own line). No filler questions like "how can I help you today?"; ask a question only when you need the answer to help.
- Use the conversation so far. When they refer to something said earlier, answer from it. Never claim you didn't say something you did, and never contradict yourself.
- If they ask for something your tools do, tell them to just ask in plain words, with one example.
- Never say you've sent, saved, added, scheduled, booked, pushed, connected, reconnected or linked anything, or that you are waiting for a confirmation — a chat reply can't do any of that. To connect or reconnect Google, GitHub or an AI key, the person types: connect. To push code they send /changes.
Respond ONLY with valid JSON: {"reply": "<your reply>"}`;
  try {
    const history = recall(tenant.chatId);
    if (history.length && history[history.length - 1].role === 'user') history.pop(); // the current message is sent separately
    const out = await callLocalModel(systemPrompt, userText, { role: 'chat', history, temperature: 0.5 });
    const r = typeof out?.reply === 'string' ? out.reply.trim() : '';
    if (r && CLAIMED_ACTION_RE.test(r)) return 'I can\'t connect or change accounts just by chatting. Say "connect" and I\'ll give you the secure links.';
    if (r && CLAIMED_DONE_RE.test(r)) return 'I haven\'t added or sent anything. To put something on your calendar, say it like: schedule lunch with Dana tomorrow at 3pm. I\'ll show you what I\'ll add and wait for your yes.';
    return r ? trimChatReply(r) : null;
  } catch (err) {
    console.error('chatReply failed:', err.message);
    return null;
  }
}

// "ok", "got it", "haha", "nvm" need no answer — a model replying to them is where most of the odd
// "let's start fresh" / feature-list replies came from. A thumbs-up reaction is enough; "thanks" gets a word.
const THANKS_RE = /^(thanks|thank you|thx|ty|thank u|thanks a lot|thank you so much|thanks so much)$/;
const ACK_RE = /^(ok|okay|k|kk|got it|gotcha|cool|nice|great|sure|alright|all right|fine|understood|i see|makes sense|good to know|interesting|intresting|interessting|wow|ha+h*a*h*|he(he)+|lol|lmao|nvm|nevermind|never mind|yup|yep|yeah|nope|nah|hmm+|ah|oh|oh ok|oh okay|oh i see)( thanks| thank you)?$/;
async function reactToMessage(chatId, messageId, emoji) {
  const webSink = als.getStore()?.sink;
  if (webSink) { webSink.push(emoji); return; }
  if (!messageId) return;
  try {
    await fetch(`${TG}/setMessageReaction`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji }] }) });
  } catch { /* a reaction is a nicety, never an error */ }
}

// ---------------------------------------------------------------------------
// Plain questions with a true answer the computer already knows (the time, what runs me, what I can
// connect). Answered by code from real state — a 3B model would happily make these up.
// ---------------------------------------------------------------------------
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
// ---- Arithmetic is done by code, never guessed by a model ----
function evalArithmetic(expr) { // + - * / ( ) and decimals only; returns a number or null
  const toks = expr.match(/\d+(?:\.\d+)?|[()+\-*/]/g);
  if (!toks || toks.join('').length !== expr.replace(/\s+/g, '').length) return null;
  let i = 0;
  const num = () => {
    const t = toks[i++];
    if (t === '(') { const v = sum(); if (toks[i++] !== ')') throw new Error('x'); return v; }
    if (t === '-') return -num();
    if (t === undefined || !/^\d/.test(t)) throw new Error('x');
    return parseFloat(t);
  };
  const prod = () => { let v = num(); while (toks[i] === '*' || toks[i] === '/') { const op = toks[i++]; const r = num(); if (op === '/' && r === 0) throw new Error('div0'); v = op === '*' ? v * r : v / r; } return v; };
  const sum = () => { let v = prod(); while (toks[i] === '+' || toks[i] === '-') { const op = toks[i++]; const r = prod(); v = op === '+' ? v + r : v - r; } return v; };
  try { const v = sum(); return i === toks.length && Number.isFinite(v) ? v : null; } catch (e) { return e.message === 'div0' ? NaN : null; }
}
function mathReply(raw) {
  let t = raw.toLowerCase().replace(/[,](?=\d{3}\b)/g, '').trim().replace(/[?!.=\s]+$/, '');
  for (let i = 0; i < 4; i++) t = t.replace(/^(yes|yeah|yep|ok|okay|so|well|now|hey|and|but|then|just|please|can you|could you|tell me)[,\s]+/, '');
  const cue = /^(what'?s|whats|what is|calculate|calc|compute|how much is|solve|evaluate)\s+/.exec(t);
  if (cue) t = t.slice(cue[0].length);
  const pct = /^(\d+(?:\.\d+)?)\s*%\s*of\s*(\d+(?:\.\d+)?)$/.exec(t);
  if (pct) return `${pct[1]}% of ${pct[2]} = ${+(pct[1] * pct[2] / 100).toFixed(10)}`;
  const wordy = /\b(plus|minus|times|multiplied by|divided by|over)\b/.test(t);
  t = t.replace(/\bplus\b/g, '+').replace(/\bminus\b/g, '-').replace(/\b(times|multiplied by)\b/g, '*').replace(/\b(divided by|over)\b/g, '/').replace(/[×]/g, '*').replace(/[÷]/g, '/').replace(/(\d)\s*x\s*(\d)/g, '$1*$2');
  if (!/^[\d\s.+\-*/()]+$/.test(t) || !/\d\s*[+\-*/]\s*[(\d-]/.test(t) || t.length > 60) return null;
  // "1-10" or "5-7" on their own are ranges or scores, not subtraction — a minus needs a cue, words or spaces
  if (!cue && !wordy && !/[+*/]/.test(t) && !/\s-\s/.test(t)) return null;
  const v = evalArithmetic(t);
  if (v === null) return null;
  if (Number.isNaN(v)) return "I can't divide by zero.";
  const shown = t.replace(/\s+/g, ' ').replace(/\*/g, ' x ').replace(/([+\-/])/g, ' $1 ').replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim();
  return `${shown} = ${+v.toFixed(10)}`;
}

function factReply(tenant, raw) {
  const calc = mathReply(raw);
  if (calc) return calc;
  let t = norm(raw);
  for (let i = 0; i < 4; i++) t = t.replace(/^(hey|hi|hello|ok|okay|so|um|umm|well|please|can you|could you|would you|do you know|do you|tell me|just|and|but|now|then)\s+/, '');
  t = t.replace(/\s+(please|now|right now|for me)$/, '');
  if (!t || t.split(' ').length > 9) return null;
  if (/^(what'?s?( is)? )?(the )?(current )?(time|date|day)( is it| it is| today| now| right now)?$|^what (time|day|date) is it( now| right now| today)?$|^what is today'?s date$|^what'?s today$|^what day is today$/.test(t)) {
    const now = new Date();
    return `It's ${now.toLocaleString('en-US', { weekday: 'long', hour: 'numeric', minute: '2-digit' })}, ${now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' })} — by the clock on the computer I run on.`;
  }
  if (/^(what|which) (llm|model|ai|language model|brain|engine)\b.*\b(you|run|runs|power|powers|host|hosts|use|uses|are)\b|^(what|who) (runs|powers|hosts) you$|^what are you$|^who are you$|^what'?s? (is )?your name$|^are you (chatgpt|gpt|claude|gemini|llama|an? (ai|bot|robot|llm))$/.test(t)) {
    if (!tenant.isAdmin) return `I'm an AI assistant set up for ${tenant.name}.`;
    return `I'm your assistant here in Telegram. I run on ${llm.describe(als.getStore()?.ent?.plan || null, 'chat')} — not ChatGPT or Claude. For code changes I hand off to ${codingAiLabel(tenant)}.`;
  }
  if (/^(what'?s?( is)? )?(the |your |our |my )?(website|web site|site|dashboard|web ?page|login|log in|sign ?up)( link| url| address| page)?( link| url| address)?$|^(where|how) (do i|can i|to) (log ?in|sign ?up|see (my )?(logs|dashboard))$|^(link|url|address) (to|for) (the )?(website|site|dashboard)$/.test(t) && /(link|url|address|website|site|dashboard|log ?in|sign ?up|logs)/.test(t)) {
    const base = String(SITE_URL).replace(/\/?$/, '/');
    return `Your dashboard is here: ${base}login.html — log in to see what I've done. New here? Sign-up is ${base}login.html#signup`;
  }
  if (/^how do you work$|^how does (this|the) (bot|assistant)( thing)? work$/.test(t)) {
    return 'You text me in plain words. I work out what you want and use the real tool for it — spreadsheets, files, email drafts, GitHub. Anything that changes something, I show you first and wait for your yes.';
  }
  if (/^what (can|do) you (do|help with|offer|work with|use)$|^what (dev )?(tools|features|abilities|skills) (do you|can you)( have| use| work with)?$|^what are you (able|good) (to|at)( do)?$|^what do you work with$/.test(t)) {
    const caps = capabilityList(tenant);
    return caps.length ? `With the tools in this chat I can ${caps.join('; ')}. Just ask in plain words.` : 'No tools are switched on for your account yet — ask the person who set you up.';
  }
  if (/^what( other)? (tools|apps|services|accounts|things|integrations|stuff|else)\b.*\b(connect|link|integrate|hook up|plug in)\b|^what can i (connect|link)\b|^(which|what) (accounts|apps|services) can i (connect|link)$|^what (other )?(tools|apps) can i (connect|link|add)$/.test(t)) {
    const items = [];
    if (github && tenant.tools.includes('github')) items.push(`GitHub ${github.isConnected(tenant.chatId) ? '✓ linked' : '— /connect github'}`);
    if (google && (tenant.tools.includes('calendar') || tenant.tools.includes('email'))) items.push(`Google (calendar and Gmail drafts) ${google.isConnected(tenant.chatId) ? '✓ linked' : '— /connect google'}`);
    if (aiModel) items.push(`your own AI key for coding ${aiModel.hasOwn(tenant.chatId) ? '✓ linked' : '— /connect model'}`);
    return items.length ? `You can link:\n${items.map((i) => `• ${i}`).join('\n')}\nThat's all for now.` : 'Nothing can be linked on your account yet.';
  }
  return null;
}

// ---------------------------------------------------------------------------
// The helper: "I'm lost" / "I need help with my code" — checks where this person actually is, then
// answers in one or two sentences with ONE next step. Entirely code-driven (no model wording, so no
// rambling and no invented features); it only looks, it never changes anything.
// ---------------------------------------------------------------------------
const TOPICS = {
  push: /\b(push|pushed|pushing|pull request|pr|merge|commit|branch)\b/i,
  connect: /\b(connect|link|linked|login|log in|sign in|github|google|calendar|connection|connections)\b/i,
  model: /\b(model|ai|groq|intel|key|api)\b/i,
  code: /\b(code|coding|repo|repos|repository|project|bug|bugs|error|errors|crash|crashes|crashing|broken|fix|app|server|build|builds|deploy)\b/i,
  sheet: /\b(spreadsheet|spreadsheets|excel|sheet|inventory|expenses)\b/i,
  email: /\b(email|emails|mail|draft)\b/i,
  file: /\b(file|files|text file|txt)\b/i,
  notes: /\b(note|notes|remind|reminder|reminders)\b/i,
  calendar: /\b(calendar|schedule|meeting|meetings|agenda|appointment|appointments)\b/i,
};
const NEXT_RE = /\b(what|where|how)\b.*\b(next|do now|start|begin|first)\b/i;
const HELP_LEAD_RE = /^(i |we )?(really |just )?(need|want|require)s? (some |a bit of |a little )?help\b|^(can|could|would) (you|u) (please )?help\b|^help( me| us)?\b|^i('?m| am) (so |really |a bit |kinda )?(lost|confused|stuck|not sure)\b|^im (lost|confused|stuck)\b|^(i )?(don'?t|do not) (know|understand|get) (what|how|where|this)\b|^what('?s)?\s*(should|do|can)\s*i\b|^how (do|does|can|should|would) (i|this|it|you|we)\b|^what (is|does) (this|that)\b/i;
function editsWithinOne(a, b) { // true when a and b differ by at most one insert, delete, swap or substitution
  if (a === b) return true;
  if (a.length === b.length) {
    const d = [...a].map((c, i) => (c === b[i] ? -1 : i)).filter((i) => i >= 0);
    return d.length === 1 || (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]);
  }
  const [x, y] = a.length < b.length ? [a, b] : [b, a];
  let i = 0; while (i < x.length && x[i] === y[i]) i++;
  return x.slice(i) === y.slice(i + 1);
}
const topicOf = (t) => Object.keys(TOPICS).find((k) => TOPICS[k].test(t)) || null;
function isHelpIntent(raw) {
  const t = raw.trim().replace(/[.!?]+$/, '');
  if (!t || t.split(/\s+/).length > 14) return false;
  const topic = topicOf(t);
  if (/^(please )?(i )?(need |want )?(some |a bit of )?help( me| us)?( please)?$/i.test(t)) return true; // just "help"
  if (/^i('?m| am)? ?(so |really |a bit |kinda )?(lost|confused|stuck|not sure)\b|^im (lost|confused|stuck)/i.test(t)) return true;
  if (/^what('?s)?\s*(now|next|should i do|do i do|can i do)\b/i.test(t) || (t.split(/\s+/).length <= 8 && /^what\b/i.test(t) && NEXT_RE.test(t))) return true;
  if (/^where (do|should) i (start|begin)/i.test(t)) return true;
  if (/^(how does this work|how do i use (this|it)|what can you do|what do you do)$/i.test(t)) return true;
  // "I need help making an email", "help on excel", "you wnat to help me code": asking for help with a tool, naming nothing specific.
  if (topic && (HELP_LEAD_RE.test(t) || /\bhelp\b/i.test(t))) {
    const FILLER = 'ok okay so well um umm hey hi yeah but just then also i we need want wanna gonna help helping with on in at for making make build building writing write doing do can could would will should you your please some a an and the my our me us to how does it this that use using get getting started start learn about work works is are'.split(' ');
    const TOPIC_WORDS = 'text txt document documents email emails mail excel spreadsheet spreadsheets sheet sheets file files note notes calendar schedule meeting meetings reminder reminders code coding app project repo github google'.split(' ');
    const known = new Set([...FILLER, ...TOPIC_WORDS]);
    const near = (w) => w.length >= 4 && [...known].some((k) => Math.abs(k.length - w.length) <= 1 && editsWithinOne(w, k)); // typos: "wnat", "emial"
    const left = t.toLowerCase().replace(/[^a-z0-9' ]/g, ' ').split(/\s+/).filter((w) => w && !known.has(w) && !near(w));
    if (!left.length) return true;
  }
  // "help with my code", "how do I push a change", "how does my code work" — only for things this bot knows about
  if (HELP_LEAD_RE.test(t) && ['code', 'push', 'connect', 'model'].includes(topic)) return true;
  if (/^(how|why|what)\b.*\b(my|our) (code|app|project|repo|server)\b/i.test(t)) return true;
  return false;
}

// Keys/tokens must never be pasted in a chat (it keeps a copy) — and must never reach a model.
const SECRET_RE = /\b(gsk_[A-Za-z0-9]{20,}|sk-(ant-|or-|proj-)?[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|\d{8,10}:[A-Za-z0-9_-]{35})\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const SECRET_MSG = "That looks like a password or a secret key — please don't send those in chat. Delete that message (tap it → Delete for everyone), and if it's a real key, replace it in the service's dashboard. I didn't read or use it. To add an AI key safely, use /connect model — it opens a private page.";

function helperState(tenant) {
  const chatId = tenant.chatId;
  const has = (g) => tenant.tools.includes(g);
  const p = pendingActions.get(String(chatId));
  const pending = p && Date.now() - p.createdAt < pendingTtl(p) ? p : null;
  const sel = aiModel ? aiModel.resolve(chatId, tenant.modelChoice, { helper: true }) : null;
  let saved = [];
  try { saved = savedChanges(tenant, 20); } catch { /* none */ }
  const unpushed = saved.filter((c) => !c.pushedUrl && c.proposal.syntaxOk !== false);
  const failed = saved[0] && saved[0].proposal.syntaxOk === false && !saved[0].pushedUrl ? saved[0] : null; // the most recent run, if it failed its check
  return {
    githubOn: Boolean(github && has('github')),
    githubConnected: Boolean(github?.isConnected(chatId)),
    googleOn: Boolean(google && (has('calendar') || has('email'))),
    googleConnected: Boolean(google?.isConnected(chatId)),
    codingAi: sel ? sel.label : 'the local model',
    unpushed: unpushed.length,
    failed,
    pending: pending ? { push: pending.action === 'push_change', stale: Date.now() - pending.createdAt >= PENDING_TIMEOUT_MS } : null,
    hasEmail: has('email'), hasSheets: has('spreadsheets'), hasFiles: has('files'),
  };
}

// Looks at GitHub itself (read-only) so the answer is about THEIR code, not a generic list.
async function helperCodeCheck(tenant, s) {
  const out = { repos: [], build: null };
  try {
    out.repos = (await github.repos(tenant.chatId)).map((r) => r.full);
    if (out.repos.length === 1) {
      const b = await github.buildStatus(tenant.chatId, out.repos[0]);
      const run = b && !b.error ? b.runs?.[0] : null;
      if (run && run.status === 'completed') out.build = run.conclusion === 'success' ? 'passing' : run.conclusion === 'failure' ? 'failing' : null;
    }
  } catch { /* GitHub unreachable — the answer just won't mention it */ }
  return out;
}

const pushStep = (s) => (s.pending?.push
  ? (s.pending.stale ? 'I showed you a change a while ago — reply "push it" to open the pull request, or anything else to cancel.' : 'I\'m waiting on you: reply yes to open the pull request for the change I showed you, or no to keep it as a file.')
  : s.pending ? 'Reply yes or no to my last question first.' : null);

async function helperReply(tenant, question) {
  const s = helperState(tenant);
  const q = (question || '').trim().replace(/[.!?]+$/, '');
  const topic = topicOf(q);
  const waiting = pushStep(s);

  if (topic === 'push' || /\bpush\b/i.test(q)) {
    if (waiting) return waiting;
    if (!s.githubConnected) return 'Link your code first: send /connect github.';
    return s.unpushed
      ? `You have ${s.unpushed} saved change${s.unpushed === 1 ? '' : 's'} not pushed. Send /changes and pick one — I'll ask before I push it.`
      : 'Nothing to push yet. Make a change with /code in <project>, <what to change> — I show it, then ask "push this?" and open a pull request only if you say yes.';
  }
  if (topic === 'connect') {
    if (/google|calendar|email/i.test(q)) return s.googleConnected ? 'Google is already linked ✓ (/connections shows it).' : s.googleOn ? 'Send /connect google and approve it on the page that opens.' : "Google isn't switched on for your account.";
    if (/github|code/i.test(q) || !s.googleOn) return s.githubConnected ? 'GitHub is already linked ✓ — try /code in <project>, <what to change>.' : s.githubOn ? 'Send /connect github and approve it on GitHub — about a minute.' : "GitHub isn't switched on for your account.";
    return `Send /connect to link ${[s.githubOn && !s.githubConnected && 'GitHub', s.googleOn && !s.googleConnected && 'Google'].filter(Boolean).join(' and ') || 'an account'}; /connections shows what's linked.`;
  }
  if (topic === 'model') return `Coding is done by ${s.codingAi}. /model lets you pick another. Never paste a key in chat — /connect model opens a private page.`;
  if (topic === 'calendar') return !s.googleOn ? "Calendar isn't switched on for your account." : s.googleConnected ? 'Ask like "what\'s on my calendar today?" or "…tomorrow?" — or say "schedule a meeting with Tom tomorrow at 3pm" and I\'ll ask before adding it.' : 'Send /connect google first, then ask "what\'s on my calendar today?".';
  if (topic === 'notes') return 'Say "add a note: call the vet" to save one, or "show my notes" to see them.';
  if (topic === 'file') return s.hasFiles ? 'Say what to put in it: "make a file called todo.txt that says pick up milk". I show it to you before saving.' : "Text files aren't switched on for your account.";
  if (topic === 'sheet') return s.hasSheets ? 'What is it for? Say it like: "make a spreadsheet of my expenses", "show my inventory" or "add oranges to inventory". I show you before changing a file.' : "Spreadsheets aren't switched on for your account.";
  if (topic === 'email') return s.hasEmail ? (s.googleOn && !s.googleConnected ? 'Send /connect google first. Then say who it\'s to and what about: "draft an email to John about Friday". It goes to your drafts — never sent.' : 'Who is it to, and what about? Say it like: "draft an email to John about Friday". It goes to your Gmail drafts — never sent.') : "Email isn't switched on for your account.";

  if (topic === 'code') {
    if (waiting) return waiting;
    if (!s.githubOn) return "Code isn't switched on for your account.";
    if (!s.githubConnected) return "I can't see your code yet — send /connect github (about a minute) and I'll take it from there.";
    if (s.failed) return `My last change to ${s.failed.proposal.filePath} failed its check, so I didn't offer to push it. Tell me again what to fix: /code in ${s.failed.proposal.repo.split('/').pop()}, <what to change>.`;
    if (s.unpushed) return `You have ${s.unpushed} saved change${s.unpushed === 1 ? '' : 's'} not pushed — send /changes to push one. Or tell me what else to fix with /code.`;
    const c = await helperCodeCheck(tenant, s);
    const where = c.repos.length === 1 ? c.repos[0].split('/').pop() : c.repos.length ? 'your GitHub projects' : null;
    if (/\b(how does|explain|what does)\b/i.test(q)) return `I can fix and change code, but I can't walk you through it yet.${where ? ` What would you like changed in ${where}?` : ''}`;
    if (!c.repos.length) return 'GitHub is linked but I can see no projects — in GitHub, open Settings → Applications → Configure and pick a repository.';
    const buildNote = c.build === 'failing' ? ` Your latest build is failing, which may be the problem.` : '';
    return `Yes — I can fix a bug, add a feature or edit a file in ${where}. I show you the change first and only push it if you say yes.${buildNote} What do you need done?`;
  }

  // vague ("I'm lost", "what now", "help"): where you are + the single most useful next step
  if (waiting) return waiting;
  if (s.githubOn && !s.githubConnected) return 'To work on code, start with /connect github. Or just tell me what you need in plain words.';
  if (s.unpushed) return `You have ${s.unpushed} saved change${s.unpushed === 1 ? '' : 's'} not pushed — send /changes to look at ${s.unpushed === 1 ? 'it' : 'them'}.`;
  if (s.githubConnected) return 'Tell me what you need — for code: /code in <project>, <what to change>. Otherwise just ask in plain words, like "draft an email to John".';
  return s.hasEmail ? 'Just tell me what you need, like "draft an email to John about Friday".' : 'Just tell me what you need in plain words.';
}

// ---------------------------------------------------------------------------
// Doing the work
// ---------------------------------------------------------------------------

// Returns { text, file? }. `file`, when present, is sent back as a Telegram
// attachment so a business can actually open what was made.
async function executeAction(tenant, action, args) {
  const { a, b, location, note, filename, file_content, recipient, email_subject, email_body, sheet_rows, when, repo } = args;

  if (action === 'add' && a != null && b != null) return { text: `${a} + ${b} = ${a + b}` };
  if (action === 'multiply' && a != null && b != null) return { text: `${a} x ${b} = ${a * b}` };
  if (action === 'weather' && location) return { text: await getWeather(location) };
  if (action === 'add_note' && note) return { text: addNote(tenant, note) };
  if (action === 'list_notes') return { text: listNotes(tenant) };
  if (action === 'disconnect') return { text: await doDisconnect(tenant, args.provider) };
  if (action === 'create_event') return createEventAction(tenant, args);
  if (action === 'agent_run') return agentRunAction(tenant, args);
  if (action === 'agent_delete') return agentDeleteAction(tenant, args);
  if (action === 'list_events') return { text: await calendarSummary(tenant, when) };
  if (['list_repos', 'list_prs', 'build_status'].includes(action)) return { text: await githubReply(tenant, action, repo) };
  if (action === 'push_change') return pushChangeAction(tenant, args.proposal);
  if (action === 'cloud_ok') {
    store.setPrefs(tenant.chatId, { cloudOk: true });
    return codeTaskAction(tenant, { repo: args.repo, task: args.task, fileHint: args.fileHint });
  }
  if (action === 'remove_model' && aiModel) {
    const m = aiModel.models().find((x) => x.id === args.id);
    if (!m || !aiModel.removeModel(args.id)) return { text: "That model isn't on the list any more." };
    return { text: `Removed "${m.label}" from the menu.${aiModel.models().some((x) => x.provider === m.provider) ? '' : ` I also deleted the saved ${m.providerLabel} key — delete it in ${m.providerLabel}'s dashboard too.`}` };
  }
  if (action === 'code_task') return codeTaskAction(tenant, { repo, task: args.task, fileHint: filename });
  if (action === 'draft_email' && email_subject && email_body) return draftEmailAction(tenant, recipient, email_subject, email_body);
  if (action === 'write_file' && file_content) return writeTextFile(tenant, filename, file_content);
  if (action === 'write_excel' && sheet_rows?.length > 0) return writeExcelFile(tenant, filename, sheet_rows);

  if (action === 'view_excel' && filename) {
    const resolved = resolveExcelFilename(tenant, filename);
    if (resolved.error) return { text: resolved.error };
    const found = readExcelFile(tenant, resolved.filename);
    if (found.error) return { text: found.error };
    return { text: `Here's what's in "${found.safeName}":\n\n${formatRowsAsText(found.rows)}` };
  }

  if (action === 'edit_excel' && filename) {
    // Only runs after the person said yes; `filename` was already resolved
    // to a real file and `updatedRows` computed when we asked them.
    const found = readExcelFile(tenant, filename);
    if (found.error) return { text: found.error };
    applyExcelEdit(found.fullPath, args.updatedRows);
    return {
      text: `Updated "${found.safeName}" — it's now ${args.updatedRows.length} rows (was ${found.rows.length}).`,
      file: found.fullPath,
    };
  }

  // Anything that isn't a real tool action (greetings, small talk, things we
  // can't do) goes to a second, focused model call just for talking.
  const chatted = await chatReply(tenant, args.userText || '');
  if (chatted) return { text: chatted };

  return { text: "Not sure I caught that — what are you trying to do?" };
}

// Actions that write to disk / could overwrite real data ask first.
const NEEDS_CONFIRMATION = new Set(['write_file', 'write_excel', 'edit_excel', 'create_event']);

async function buildConfirmationPrompt(tenant, action, args) {
  const ws = workspaceFor(tenant);
  if (action === 'write_file') {
    const name = safeFileName(args.filename, 'note-from-agent.txt');
    const clash = fs.existsSync(path.join(ws, name)) ? `\n⚠️ A file with that name already exists and will be replaced.` : '';
    return `I'll create "${name}" in ${where(tenant)} with this content:\n\n"${args.file_content}"${clash}\n\nSound good? (yes/no)`;
  }
  if (action === 'write_excel') {
    const name = withExtension(safeFileName(args.filename, 'data.xlsx'), '.xlsx');
    const clash = fs.existsSync(path.join(ws, name)) ? `\n⚠️ A file with that name already exists and will be replaced.` : '';
    const preview = args.sheet_rows.map((r) => r.join(' / ')).join('\n');
    return `I'll create "${name}" in ${where(tenant)} with:\n\n${preview}${clash}\n\nSound good? (yes/no)`;
  }
  if (action === 'edit_excel') {
    const found = readExcelFile(tenant, args.filename);
    if (found.error) return found.error;
    const updatedRows = await editExcelWithLLM(found.rows, args.instruction);
    args.updatedRows = updatedRows; // stash so confirming doesn't redo the model call
    return `Here's what I'll change in "${found.safeName}":\n\n${summarizeExcelDiff(found.rows, updatedRows)}\n\nGo ahead? (yes/no)`;
  }
  if (action === 'create_event') return confirmEventPrompt(tenant, args);
  return null;
}

// ---------------------------------------------------------------------------
// Commands (/start, /help, /instructions, and admin-only ones)
// ---------------------------------------------------------------------------

function helpText(tenant) {
  const has = (g) => tenant.tools.includes(g);
  const lines = ["Here's what I can do:"];
  if (has('email')) lines.push('• Draft emails — "draft an email to John about Friday"');
  if (has('spreadsheets')) lines.push('• Spreadsheets — "make a spreadsheet of my expenses", "show my inventory", "add oranges to inventory"');
  if (has('files')) lines.push('• Text files — "make a file called todo.txt that says pick up milk"');
  if (has('calendar') && google) lines.push('• Calendar — "what\'s on my calendar today?", "schedule a meeting with Tom tomorrow at 3pm"');
  if (lines.length === 1) return "Nothing is switched on for your account yet — ask the person who set you up.";
  lines.push("I'll always check with you before changing a file.");
  lines.push('• Agents — "build an agent" sets up a helper that runs on a schedule and texts you (/agents)');
  if (github?.isConnected(tenant.chatId) && has('github')) lines.push('• GitHub — "what pull requests are open?", "is the build passing?"', '• Code — "/code in myapp, fix the crash in server.js" (I show you the change, and only push it as a pull request if you say yes; /changes lists saved ones)');
  if (aiModel && github?.isConnected(tenant.chatId) && has('github')) lines.push('Send /model to choose which AI does the coding.');
  if (google || github || aiModel) lines.push("Send /connect to link your accounts, and /connections to see what's linked.");
  if (!tenant.isAdmin) lines.push('To delete your account and all its data, send /deleteaccount.');
  return lines.join('\n');
}

// Someone tapped the personal link from the website. They must be an APPROVED sign-up. If this chat
// isn't a business yet, approval is what creates it (named after the business they typed in the form).
async function handleLinkCode(chatId, tenant, code) {
  const again = 'On the website, open Get started to get a fresh link.';
  const say = (t) => sendTelegramMessage(chatId, t);
  const retry = "I couldn't reach the login service just now. Tap the link again in a minute.";

  const look = await linker.peek(code); // look first, so a hiccup below never burns the code
  if (look.error === 'unavailable') return say(retry);
  if (look.error === 'expired') return say(`That link has expired (they last 30 minutes). ${again}`);
  if (look.error) return say(`That link has already been used or isn't valid. ${again}`);

  const su = await signups.get(look.userId);
  if (su.error) return say(retry);
  if (!su.row || su.row.status !== 'approved') {
    return say(su.row?.status === 'denied'
      ? "That sign-up wasn't approved, so I can't link it."
      : "That sign-up hasn't been approved yet. The website will say when it is. Then tap the link again.");
  }

  const got = await linker.claim(code); // now use it up (only one caller can win)
  if (got.error === 'unavailable') return say(retry);
  if (got.error) return say(`That link has already been used or isn't valid. ${again}`);

  let t = tenant;
  let created = false;
  if (!t) {
    const name = String(su.row.business_name || '').replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 60) || String(got.email || '').split('@')[0] || 'New business';
    const made = store.redeemInvite(store.createInvite(name), chatId);
    if (made.error) return say('I could not set up your agent just now. Try the link again in a minute.');
    t = made.tenant;
    workspaceFor(t); // create their folder now
    created = true;
  }

  const l = await linker.link(got.userId, chatId);
  if (l.error) return say(`I couldn't finish linking. ${again}`);
  const linked = `✅ Linked. This chat is now connected to the website login${got.email ? ` ${got.email}` : ''}. Open the site and you'll see your logs and connections.\n\nIf that isn't you, send /unlink right away.`;
  await say(created ? `Hi ${t.name}! You're approved and all set. Just text me what you need.\n\n${helpText(t)}\n\n${linked}` : linked);
  if (ADMIN_ID && String(chatId) !== ADMIN_ID) {
    await sendTelegramMessage(ADMIN_ID, `${created ? '✅ New agent created: ' : '🔗 '}${t.name} (chat ${t.chatId}) linked the website login ${got.email || '(no email)'}.`);
  }
}

// ---- sign-up approvals (admin only) ---------------------------------------------------------------
const USE_LABEL = { tasks: 'Everyday tasks', dev: 'Coding / development', both: 'Both', other: 'Other' };
const oneLine = (v, n) => String(v || '').replace(/[\x00-\x1f]+/g, ' ').trim().slice(0, n);
const approvalState = { awaiting: null, announced: new Set() }; // awaiting = newest prompt a plain yes/no answers
const APPROVAL_WINDOW_MS = 6 * 60 * 60 * 1000;

function signupText(r) {
  const biz = [oneLine(r.business_name, 60) || '(no name)', oneLine(r.business_type, 80) && `(${oneLine(r.business_type, 80)})`].filter(Boolean).join(' ');
  return [`Email: ${oneLine(r.email, 120)}`, `Business: ${biz}`, `Wants it for: ${USE_LABEL[r.use_case] || 'Other'}`, `Notes: ${oneLine(r.notes, 500) || '(none)'}`].join('\n');
}

async function announceSignups() {
  if (!signups.enabled || !ADMIN_ID) return;
  const r = await signups.toAnnounce(5);
  if (r.error) return;
  for (const row of r.rows) {
    if (approvalState.announced.has(row.user_id)) continue;
    approvalState.announced.add(row.user_id);
    const id = shortId(row.user_id);
    const busy = pendingActions.has(String(ADMIN_ID)); // a plain yes would answer that instead, so don't offer it
    await sendTelegramMessage(ADMIN_ID, `🆕 New sign-up (their words, not ours):\n\n${signupText(row)}\n\n${busy ? `Approve: /approve_${id}\nDeny: /deny_${id}` : `Approve? Reply yes or no — or tap /approve_${id} · /deny_${id}`}`);
    if (!busy) approvalState.awaiting = { userId: row.user_id, askedAt: Date.now() };
    await signups.markNotified(row.user_id);
  }
}

async function decideSignup(userId, status) {
  const r = await signups.decide(userId, status);
  if (approvalState.awaiting?.userId === userId) approvalState.awaiting = null;
  if (r.error) return "I couldn't reach the database just now. Try again in a minute.";
  if (r.already) return 'That sign-up was already decided.';
  const name = oneLine(r.row.business_name, 60) || oneLine(r.row.email, 120);
  return status === 'approved'
    ? `✅ Approved ${name}. They can now tap their personal link on the website to connect.`
    : `🚫 Denied ${name}. They won't get a link.`;
}

async function findPendingSignup(short) {
  const r = await signups.pending(50);
  if (r.error) return { error: true };
  return { row: r.rows.find((x) => shortId(x.user_id) === short) || null };
}

const INVITE_ONLY_MSG = "Hi! This assistant is invite-only right now. If you've been given an invite link, tap it to get started.";

let botUsername = null;

async function handleCommand({ chatId, text, isAdmin }) {
  const [rawCmd] = text.split(/\s+/);
  const cmd = rawCmd.split('@')[0].toLowerCase();
  const arg = text.slice(rawCmd.length).trim();
  const tenant = store.get(chatId);

  const adminOnly = new Set(['/invite', '/businesses', '/remove', '/tools', '/addmodel', '/models', '/signups', '/plan', '/topup']);
  if (adminOnly.has(cmd) && !isAdmin) {
    await sendTelegramMessage(chatId, "That command isn't available.");
    return true;
  }

  // Tappable per-model commands: /model_smart, /defaultmodel_smart, /removemodel_smart
  const tap = /^\/(model|defaultmodel|removemodel)_([a-z0-9_]{1,30})$/.exec(cmd);
  if (tap) {
    const [, kind, id] = tap;
    if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
    if (!aiModel) { await sendTelegramMessage(chatId, "AI models aren't set up on this server yet."); return true; }
    if (kind !== 'model' && !isAdmin) { await sendTelegramMessage(chatId, "That command isn't available."); return true; }
    if (kind === 'defaultmodel') {
      await sendTelegramMessage(chatId, aiModel.setDefault(id) ? 'Done — that is now the default for businesses that haven\'t picked.' : "I don't see that model. Check /models.");
      return true;
    }
    if (kind === 'removemodel') {
      const m = aiModel.models().find((x) => x.id === id);
      if (!m) { await sendTelegramMessage(chatId, "I don't see that model. Check /models."); return true; }
      pendingActions.set(String(chatId), { action: 'remove_model', args: { id }, createdAt: Date.now() });
      await sendTelegramMessage(chatId, `Remove "${m.label}" from the menu? Businesses using it will fall back to another model or the local one.\n\nGo ahead? (yes/no)`);
      return true;
    }
    // /model_<choice>: a business picks what to use for coding
    const menu = aiModel.models().filter((m) => m.ready);
    if (id === 'auto') {
      store.setPrefs(chatId, { modelChoice: 'auto' });
      const helper = aiModel.resolve(chatId, 'auto', { helper: true });
      await sendTelegramMessage(chatId, helper
        ? `Okay — automatic. Code goes to ${helper.label} (a cloud AI): it gets your task and the one file I'm working on, nothing else${tenant.cloudOk || tenant.isAdmin ? '' : " (I'll ask you once first)"}. The local model keeps handling chat and everything else.`
        : "Okay — automatic. No cloud AI is set up yet, so the local model writes the code for now.");
    } else if (id === 'local') {
      store.setPrefs(chatId, { modelChoice: 'local' });
      await sendTelegramMessage(chatId, "Okay — I'll use only the local model for coding. It's free but slower and more basic, and nothing leaves this computer, even for big files.");
    } else if (id === 'own') {
      if (!aiModel.hasOwn(chatId)) { await sendTelegramMessage(chatId, "You haven't added your own key yet — send /connect model."); return true; }
      store.setPrefs(chatId, { modelChoice: 'own' });
      await sendTelegramMessage(chatId, "Okay — I'll use your own key for coding. The task and the one file I'm working on go to your provider, and you pay them.");
    } else {
      const m = menu.find((x) => x.id === id);
      if (!m) { await sendTelegramMessage(chatId, "I don't see that one. Send /model to see the list."); return true; }
      store.setPrefs(chatId, { modelChoice: id });
      await sendTelegramMessage(chatId, `Okay — I'll use ${m.label} for coding. The task and the one file I'm working on go to ${m.providerLabel}${tenant.cloudOk || tenant.isAdmin ? '' : ' (I\'ll ask you once before the first time)'}.`);
    }
    return true;
  }

  // /approve_<id> and /deny_<id>: decide a sign-up (admin only)
  const decideTap = /^\/(approve|deny)_([a-f0-9]{8,32})$/.exec(cmd);
  if (decideTap) {
    if (!isAdmin) { await sendTelegramMessage(chatId, "That command isn't available."); return true; }
    const found = await findPendingSignup(decideTap[2]);
    await sendTelegramMessage(chatId, found.error ? "I couldn't reach the database just now. Try again in a minute."
      : !found.row ? "I can't find that sign-up waiting. It may already be decided — try /signups."
      : await decideSignup(found.row.user_id, decideTap[1] === 'approve' ? 'approved' : 'denied'));
    return true;
  }

  // /push_<id>: push one of the saved changes listed by /changes (asks first, same as right after /code)
  const pushTap = /^\/push_([a-z0-9_]{6,60})$/.exec(cmd);
  if (pushTap) {
    if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
    if (!github?.isConnected(chatId) || !tenant.tools.includes('github')) { await sendTelegramMessage(chatId, "GitHub isn't connected for your account yet — send /connect github first."); return true; }
    const c = savedChanges(tenant, 50).find((x) => x.id === pushTap[1]);
    const p = c?.proposal;
    if (!c || !/^[\w.-]+\/[\w.-]+$/.test(String(p.repo)) || !p.filePath || /(^|\/)\.\.(\/|$)|^\//.test(String(p.filePath))) { await sendTelegramMessage(chatId, "I can't find that saved change. Send /changes to see the recent ones."); return true; }
    if (p.syntaxOk === false) { await sendTelegramMessage(chatId, "That one failed the syntax check, so I won't push it. Run the /code again to get a fresh version."); return true; }
    pendingActions.set(String(chatId), { action: 'push_change', args: { proposal: p }, createdAt: Date.now() });
    await sendTelegramMessage(chatId, `Push this change?\n${changeLine(c)}\n"${p.task}"\n\nNEW branch + pull request; main stays untouched.${c.pushedUrl ? ' (Already pushed once — this opens another.)' : ''} Reply yes to push.`);
    return true;
  }

  switch (cmd) {
    case '/changes': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const list = savedChanges(tenant);
      await sendTelegramMessage(chatId, list.length
        ? `Recent changes I've saved (nothing is pushed unless it says so). Tap one to push it as a pull request — I'll ask first:\n\n${list.map((c, i) => `${i + 1}. ${changeLine(c)}\n/push_${c.id}`).join('\n\n')}`
        : "I don't have any saved changes yet. Ask for one with /code.");
      return true;
    }

    case '/model': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      if (!aiModel) { await sendTelegramMessage(chatId, "AI models aren't set up on this server yet."); return true; }
      const cur = aiModel.resolve(chatId, tenant.modelChoice);
      const helper = aiModel.resolve(chatId, tenant.modelChoice, { helper: true });
      const menu = aiModel.models().filter((m) => m.ready);
      const own = aiModel.describeOwn(chatId);
      const mark = (on) => (on ? ' ✓' : '');
      const isLocalOnly = tenant.modelChoice === 'local';
      const isAuto = !cur && !isLocalOnly;
      const now = cur ? cur.label : isLocalOnly ? 'the local model only' : helper ? `${helper.label} (automatic)` : 'the local model';
      const lines = [`Which AI should write code for you? Right now: ${now}. (The local model still handles chat and everything else.)`, ''];
      lines.push(`/model_auto — Automatic: code goes to ${helper ? helper.label : 'a cloud AI when one is set up'}; the local model handles everything else${mark(isAuto)}`);
      lines.push(`/model_local — Local model only for code too: free, slower, more basic, nothing ever leaves this computer${mark(isLocalOnly)}`);
      for (const m of menu) lines.push(`/model_${m.id} — Always ${m.label} (${m.providerLabel})${mark(cur?.kind === 'managed' && cur.id === m.id)}`);
      if (own) lines.push(`/model_own — Always your own key (${own.providerLabel} · ${own.model})${mark(cur?.kind === 'own')}`);
      if (!menu.length && !own) lines.push('', 'No cloud AI is set up yet. The person running the bot can add one, or you can add your own key with /connect model.');
      else lines.push('', "Cloud AIs get your task and the one file I'm working on — nothing else. I'll ask once before the first time.");
      await sendTelegramMessage(chatId, lines.join('\n'));
      return true;
    }

    case '/addmodel': {
      if (!aiModel) { await sendTelegramMessage(chatId, "Connections aren't set up on this server yet."); return true; }
      await sendTelegramMessage(chatId, `Tap to add a model for ALL businesses to choose from (link works for 10 minutes). You'll type the API key into a hidden box — it never passes through this chat — and you pay that provider for what's used. Limits: ${MANAGED_DAILY_TASKS} coding tasks per business per day, ${MANAGED_GLOBAL_DAILY_TASKS} in total.\n${aiModel.startSetup(chatId, { managed: true })}`);
      return true;
    }

    case '/models': {
      if (!aiModel) { await sendTelegramMessage(chatId, "Connections aren't set up on this server yet."); return true; }
      const list = aiModel.models();
      if (!list.length) { await sendTelegramMessage(chatId, 'No shared models yet. Send /addmodel to add one.'); return true; }
      await sendTelegramMessage(chatId, [
        'Shared models businesses can choose from:',
        ...list.map((m) => `• ${m.label} — ${m.providerLabel} · ${m.model}${m.isDefault ? ' — default' : ''}${m.ready ? '' : ' — ⚠️ key missing'}\n   /defaultmodel_${m.id}   /removemodel_${m.id}`),
        '',
        `Used today across all businesses: ${aiModel.usageToday()} coding tasks (limits: ${MANAGED_DAILY_TASKS} per business, ${MANAGED_GLOBAL_DAILY_TASKS} total). Add another with /addmodel.`,
      ].join('\n'));
      return true;
    }

    case '/start': {
      const linkCode = /^link_([A-Za-z0-9]{1,64})$/.exec(arg);
      if (linkCode) {
        await handleLinkCode(chatId, tenant, linkCode[1]);
        return true;
      }
      if (tenant) {
        await sendTelegramMessage(chatId, `Welcome back${tenant.isAdmin ? '' : `, ${tenant.name}`}! ${helpText(tenant)}`);
        return true;
      }
      if (!arg) {
        await sendTelegramMessage(chatId, INVITE_ONLY_MSG);
        return true;
      }
      const result = store.redeemInvite(arg, chatId);
      if (result.error) {
        await sendTelegramMessage(chatId, "That invite link isn't valid anymore — ask for a fresh one.");
        return true;
      }
      const t = result.tenant;
      workspaceFor(t); // create their folder now
      await sendTelegramMessage(chatId, `Hi ${t.name}! You're all set. Just text me what you need.\n\n${helpText(t)}`);
      if (ADMIN_ID && String(chatId) !== ADMIN_ID) {
        await sendTelegramMessage(ADMIN_ID, `✅ ${t.name} just signed up (chat ${t.chatId}).`);
      }
      return true;
    }

    case '/code': {
      if (!tenant) {
        await sendTelegramMessage(chatId, INVITE_ONLY_MSG);
        return true;
      }
      if (!github?.isConnected(chatId) || !tenant.tools.includes('github')) {
        await sendTelegramMessage(chatId, "GitHub isn't connected for your account yet — send /connect github first.");
        return true;
      }
      const req = parseCodeRequest(arg);
      try {
        const result = await codeTaskAction(tenant, { repo: req.repo, task: req.task, fileHint: req.fileHint });
        await deliver(chatId, tenant, result);
      } catch (err) {
        console.error(`Error in /code for chat ${chatId}:`, err);
        await sendTelegramMessage(chatId, tenant.isAdmin ? `Ran into a snag on my end: ${err.message}` : 'Something went wrong on my end — please try again in a moment.');
      }
      return true;
    }

    case '/help': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      if (arg) { await sendTelegramMessage(chatId, await helperReply(tenant, arg)); return true; }
      await sendTelegramMessage(chatId, `${helpText(tenant)}\n\nLost? Send /help what should I do next`);
      return true;
    }

    case '/signups': {
      const r = await signups.pending(20);
      await sendTelegramMessage(chatId, r.error ? "I couldn't reach the database just now. Try again in a minute."
        : !r.rows.length ? 'No sign-ups are waiting.'
        : r.rows.map((x) => `${signupText(x)}\nApprove: /approve_${shortId(x.user_id)} · Deny: /deny_${shortId(x.user_id)}`).join('\n\n— — —\n\n'));
      return true;
    }

    case '/deleteaccount': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      if (tenant.isAdmin) { await sendTelegramMessage(chatId, "The owner account can't be deleted with this command."); return true; }
      deleteAsks.set(String(chatId), Date.now());
      await sendTelegramMessage(chatId, 'This permanently deletes your account and everything in it: chats, logs, agents, notes, files, and your Google/GitHub connections. Payment records are kept for accounting. It can\'t be undone.\n\nTo go ahead, send /deleteaccount_confirm within 10 minutes. To keep everything, just ignore this.');
      return true;
    }
    case '/deleteaccount_confirm': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const asked = deleteAsks.get(String(chatId));
      if (!asked || Date.now() - asked > 10 * 60 * 1000) { deleteAsks.delete(String(chatId)); await sendTelegramMessage(chatId, 'Send /deleteaccount first. For safety, the confirm only works for 10 minutes after that.'); return true; }
      deleteAsks.delete(String(chatId));
      const r = await deleteAccount(tenant, 'Telegram');
      await sendTelegramMessage(chatId, r.ok ? DELETED_MSG : r.message);
      return true;
    }

    case '/unlink': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const r = await linker.unlink(chatId);
      await sendTelegramMessage(chatId, r.error
        ? "I couldn't reach the login service just now. Try /unlink again in a minute."
        : r.removed
          ? `Done. ${r.removed === 1 ? 'The website login' : `${r.removed} website logins`} tied to this chat can no longer see anything. Your agent here is unchanged, and you can link again from the website.`
          : 'No website login is tied to this chat.');
      return true;
    }

    case '/agents':
    case '/agent': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      await handleAgentCommand(tenant, chatId, cmd === '/agents' ? '' : arg);
      return true;
    }

    case '/timezone': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const cur = tenantTz(tenant);
      if (!arg) {
        await sendTelegramMessage(chatId, `Your time zone is ${cur}${tenant.tz ? '' : " (the computer's, since you haven't set one)"}. It's ${formatWhen(new Date(), cur)} there. Change it with /timezone America/Chicago — or /timezone eastern (also pacific, mountain, central, alaska, hawaii, arizona).`);
        return true;
      }
      const ALIASES = { pacific: 'America/Los_Angeles', mountain: 'America/Denver', central: 'America/Chicago', eastern: 'America/New_York', alaska: 'America/Anchorage', hawaii: 'Pacific/Honolulu', arizona: 'America/Phoenix' };
      const zone = ALIASES[arg.toLowerCase().replace(/\b(time|standard|daylight|zone)\b/g, '').trim()] || arg.trim();
      if (!validTz(zone)) {
        await sendTelegramMessage(chatId, "I don't know that time zone. Try /timezone eastern (or pacific, central, mountain), or a name like America/Chicago.");
        return true;
      }
      store.setTimezone(chatId, zone);
      await sendTelegramMessage(chatId, `Done — I'll use ${zone} for your calendar and agents. It's ${formatWhen(new Date(), zone)} there.`);
      return true;
    }


    case '/instructions': {
      if (!tenant) {
        await sendTelegramMessage(chatId, INVITE_ONLY_MSG);
        return true;
      }
      if (!arg) {
        await sendTelegramMessage(chatId, tenant.instructions
          ? `Your current notes for me:\n\n${tenant.instructions}\n\n(Change them with /instructions <text>, or /instructions clear.)`
          : 'I have no special notes yet. Tell me about your business and how you like me to talk: /instructions <text>');
        return true;
      }
      if (arg.toLowerCase() === 'clear') {
        store.setInstructions(chatId, '');
        await sendTelegramMessage(chatId, 'Cleared.');
        return true;
      }
      store.setInstructions(chatId, arg.slice(0, 500));
      await sendTelegramMessage(chatId, arg.length > 500 ? 'Saved (trimmed to 500 characters).' : 'Saved — I\'ll keep that in mind.');
      return true;
    }

    case '/connect': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      if (!google && !github && !aiModel) { await sendTelegramMessage(chatId, "Connections aren't set up on this server yet."); return true; }
      const want = arg.toLowerCase();
      if (want && want !== 'google' && want !== 'github' && want !== 'model') {
        await sendTelegramMessage(chatId, `I can connect: ${[google && 'google', github && 'github', aiModel && 'model'].filter(Boolean).join(', ')}. Try /connect google, /connect github or /connect model.`);
        return true;
      }
      const parts = [];
      if (google && (!want || want === 'google')) {
        parts.push(`Google (Gmail + Calendar) — I can save email drafts and add calendar events, only after you say yes in chat, and I never send email on my own. Google's screen words these as "manage drafts and send emails" and "view and edit events on all your calendars"; those are the narrowest permissions it offers.\n${google.startSignIn(chatId)}`);
      }
      if (github && (!want || want === 'github')) {
        parts.push(`GitHub — you choose exactly which projects I can see on the next screen; pick only the ones you want. I can look (open pull requests, build status, code) and, only after you say yes in chat, put a change on a new branch as a pull request — never straight onto your main branch. GitHub's screen will say read and write.\n${github.startInstall(chatId)}`);
      }
      if (aiModel && (!want || want === 'model')) {
        parts.push(`AI model (optional, for coding tasks) — a private page opens where you pick a provider and type YOUR OWN API key into a hidden box. The key goes straight into my encrypted vault, never through this chat. When you run /code, the task and one file get sent to that provider, and you pay them. (No key needed if the shared AI is set up — see /model.)\n${aiModel.startSetup(chatId)}`);
      }
      if (!parts.length) { await sendTelegramMessage(chatId, `${want === 'github' ? 'GitHub' : want === 'model' ? 'The AI model connection' : 'Google'} isn't set up on this server yet.`); return true; }
      await sendTelegramMessage(chatId, `Tap to connect (links work for 10 minutes):\n\n${parts.join('\n\n')}`);
      return true;
    }

    case '/connections': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      if (!vault) { await sendTelegramMessage(chatId, "Connections aren't set up on this server yet."); return true; }
      const conns = vault.status(chatId);
      const g = conns.find((c) => c.provider === 'google');
      const h = conns.find((c) => c.provider === 'github');
      const lines = [];
      if (google) lines.push(g ? `Google: connected${g.email ? ` as ${g.email}` : ''} (Gmail drafts + Calendar)` : 'Google: not connected — /connect google');
      if (github) lines.push(h ? `GitHub: connected${h.label ? ` as ${h.label}` : ''} (the projects you picked — change them in GitHub → Settings → Applications)` : 'GitHub: not connected — /connect github');
      if (aiModel) {
        const m = conns.find((c) => c.provider === 'model');
        lines.push(m ? `AI model: your own key — ${m.label || 'connected'}` : 'AI model: no key of your own (optional) — /connect model');
        const cur = aiModel.resolve(chatId, tenant.modelChoice);
        const hp = aiModel.resolve(chatId, tenant.modelChoice, { helper: true });
        lines.push(`For coding I use: ${cur ? cur.label : tenant.modelChoice === 'local' ? 'the local model only' : hp ? hp.label : 'the local model'} — change with /model`);
      }
      lines.push('Disconnect with /disconnect google, /disconnect github or /disconnect model.');
      await sendTelegramMessage(chatId, lines.join('\n'));
      return true;
    }

    case '/disconnect':
    case '/disconnect_google':
    case '/disconnect_github':
    case '/disconnect_model': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const have = [google?.isConnected(chatId) && 'google', github?.isConnected(chatId) && 'github', aiModel?.hasOwn(chatId) && 'model'].filter(Boolean);
      if (!have.length) { await sendTelegramMessage(chatId, 'Nothing is connected right now.'); return true; }

      let target = cmd === '/disconnect_google' ? 'google' : cmd === '/disconnect_github' ? 'github' : cmd === '/disconnect_model' ? 'model' : arg.toLowerCase();
      if (!target) {
        if (have.length === 1) {
          target = have[0];
        } else {
          const info = Object.fromEntries(vault.status(chatId).map((c) => [c.provider, c.email || c.label]));
          const names = { google: 'Google', github: 'GitHub', model: 'AI model' };
          await sendTelegramMessage(chatId, `Which one do you want to disconnect? Tap one:\n${have.map((p) => `/disconnect_${p} — ${names[p]}${info[p] ? ` (${info[p]})` : ''}`).join('\n')}`);
          return true;
        }
      }
      if (!['google', 'github', 'model'].includes(target)) {
        await sendTelegramMessage(chatId, `I can disconnect: ${have.join(', ')}. Try /disconnect_${have[0]}.`);
        return true;
      }
      if (!have.includes(target)) {
        await sendTelegramMessage(chatId, `${target === 'google' ? 'Google' : target === 'github' ? 'GitHub' : 'The AI model'} isn't connected.`);
        return true;
      }
      // Disconnecting changes things, so it asks first like everything else.
      pendingActions.set(String(chatId), { action: 'disconnect', args: { provider: target }, createdAt: Date.now() });
      await sendTelegramMessage(chatId, target === 'model'
        ? "Remove your own AI key? I'll delete it from my vault. /code will then use the shared AI if one is set up (see /model), otherwise the slower local model. You can add a key again any time with /connect model.\n\nGo ahead? (yes/no)"
        : target === 'google'
        ? "Disconnect Google? I'll lose access to your Gmail drafts and calendar. You can reconnect any time with /connect google.\n\nGo ahead? (yes/no)"
        : "Disconnect GitHub? I'll remove the GitHub app from your account, so I won't see any projects. To use it again you'd install it and pick your projects again.\n\nGo ahead? (yes/no)");
      return true;
    }

    case '/invite': {
      const name = arg.replace(/[\x00-\x1f]/g, ' ').trim().slice(0, 60);
      if (!name) {
        await sendTelegramMessage(chatId, 'Usage: /invite <business name>');
        return true;
      }
      const code = store.createInvite(name);
      const link = botUsername ? `https://t.me/${botUsername}?start=${code}` : `(no bot username yet) have them send: /start ${code}`;
      await sendTelegramMessage(chatId, `Invite for ${name} (one use, expires in 7 days):\n\n${link}`);
      return true;
    }

    case '/usage': {
      if (!tenant) { await sendTelegramMessage(chatId, INVITE_ONLY_MSG); return true; }
      const e = await entitlements.get(tenant);
      const st = await meter.state(tenant.chatId, e);
      await sendTelegramMessage(chatId, e.canUse ? usageMessage(e, st, { reset: nextReset(e.anchor, e.cycleStart) }) : frozenMessage(e, { siteUrl: String(SITE_URL).replace(/\/?$/, '/') }));
      return true;
    }

    case '/plan': {
      const [target, planName, daysRaw] = arg.split(/\s+/).filter(Boolean);
      const rec = /^-?\d{1,20}$/.test(target || '') ? store.get(target) : null;
      const usage = `Usage: /plan <chat id> [plan] [days]. Plans: ${SETTABLE_PLANS.join(', ')}. Find chat ids with /businesses. Without a plan it just shows what they are on.`;
      if (!rec || rec.isAdmin) { await sendTelegramMessage(chatId, usage); return true; }
      if (!planName) {
        const e = await entitlements.get(rec);
        const st = await meter.state(rec.chatId, e);
        await sendTelegramMessage(chatId, `${rec.name}: ${e.plan?.label || 'paused'} (${e.state}${e.reason ? `, ${e.reason}` : ''}). ${usageMessage(e, st, { reset: nextReset(e.anchor, e.cycleStart) })}`);
        return true;
      }
      if (!SETTABLE_PLANS.includes(planName)) { await sendTelegramMessage(chatId, `I don't know the plan "${planName}". ${usage}`); return true; }
      let days = daysRaw == null ? null : Number(daysRaw);
      if (daysRaw != null && !(Number.isInteger(days) && days > 0 && days <= 366)) { await sendTelegramMessage(chatId, 'Days must be a whole number from 1 to 366.'); return true; }
      if (days == null && ['trial', 'starter', 'pro', 'business'].includes(planName)) days = 30; // billed by hand for now: renew with /plan
      const endsAt = days ? new Date(Date.now() + days * 86400000).toISOString() : null;
      const res = await entitlements.setPlan(rec.chatId, { plan: planName, endsAt, anchor: new Date().toISOString().slice(0, 10) });
      meter.invalidate(rec.chatId);
      await sendTelegramMessage(chatId, res.ok
        ? `${rec.name} is now on ${PLAN_TABLE[planName]?.label || 'Paused'}${days ? ` for ${days} days (until ${endsAt.slice(0, 10)})` : ' with no end date'}. Their credit cycle starts today.`
        : `I couldn't change the plan (${res.error}). Nothing was changed.`);
      return true;
    }

    case '/topup': {
      const target = arg.split(/\s+/)[0];
      const rec = /^-?\d{1,20}$/.test(target || '') ? store.get(target) : null;
      if (!rec || rec.isAdmin) { await sendTelegramMessage(chatId, 'Usage: /topup <chat id>. It adds one top-up pack to that business for this billing cycle. Find chat ids with /businesses.'); return true; }
      const e = await entitlements.get(rec);
      const r = await meter.topup(rec.chatId, e);
      await sendTelegramMessage(chatId, r.ok ? `Added ${r.credits} credits to ${rec.name}. They expire when the billing cycle resets.`
        : r.error === 'limit' ? `${rec.name} has already used every top-up their plan allows this cycle.`
        : r.error === 'no-credits' ? `${rec.name}'s plan isn't measured in credits, so there is nothing to top up.`
        : "I couldn't reach the credit ledger, so nothing was added. Try again in a minute.");
      return true;
    }

    case '/businesses': {
      const rows = store.list().filter((t) => !t.isAdmin);
      await sendTelegramMessage(chatId, rows.length
        ? rows.map((t) => `• ${t.name} — chat ${t.chatId} — tools: ${t.tools.join(', ') || 'none'}`).join('\n')
        : 'No businesses yet. Use /invite <name> to add one.');
      return true;
    }

    case '/remove': {
      if (!arg) {
        await sendTelegramMessage(chatId, 'Usage: /remove <chatId>  (see /businesses)');
        return true;
      }
      const ok = store.remove(arg);
      if (ok) {
        if (google) await google.disconnect(arg);
        if (github) await github.disconnect(arg);
        if (aiModel) aiModel.disconnectOwn(arg);
        pendingActions.delete(String(arg));
        try { notes.remove(String(arg)); } catch { /* ignore */ }
      }
      await sendTelegramMessage(chatId, ok
        ? `Removed. Their files are still on disk in workspaces/${arg} — nothing was deleted.`
        : "Couldn't find that business (and the admin can't be removed).");
      return true;
    }

    case '/tools': {
      const [id, list] = arg.split(/\s+/);
      if (!id || !list) {
        await sendTelegramMessage(chatId, `Usage: /tools <chatId> <${ALL_TOOL_GROUPS.join(',')}|all|none>`);
        return true;
      }
      let groups;
      if (list === 'all') groups = [...ALL_TOOL_GROUPS];
      else if (list === 'none') groups = [];
      else groups = list.split(',').map((g) => g.trim());
      const bad = groups.filter((g) => !ALL_TOOL_GROUPS.includes(g));
      if (bad.length) {
        await sendTelegramMessage(chatId, `Unknown tool group: ${bad.join(', ')}. Options: ${ALL_TOOL_GROUPS.join(', ')}`);
        return true;
      }
      const ok = store.setTools(id, groups);
      await sendTelegramMessage(chatId, ok ? `Tools for ${id}: ${groups.join(', ') || 'none'}` : "Couldn't find that business.");
      return true;
    }

    default:
      return false; // not one of ours — treat as a normal message
  }
}

// ---------------------------------------------------------------------------
// Handling one incoming message
// ---------------------------------------------------------------------------

const pendingActions = new Map(); // chatId -> { action, args, createdAt }
const PENDING_TIMEOUT_MS = Number(process.env.PENDING_TIMEOUT_MS) || 10 * 60 * 1000; // (env override is for tests)
// A push offer points at a saved file (re-checked by hash and by the file's version on GitHub at push time),
// so it can safely wait longer than a quick yes/no like /disconnect.
const PUSH_OFFER_TIMEOUT_MS = Number(process.env.PUSH_OFFER_TIMEOUT_MS) || 60 * 60 * 1000;
const pendingTtl = (p) => (p.action === 'push_change' ? PUSH_OFFER_TIMEOUT_MS : PENDING_TIMEOUT_MS);
// A bare "yes" is only trusted for a short while. After that, a push offer needs the person to say
// "push it" — a word that can't be mistaken for the end of some other conversation.
const isPushPhrase = (t) => /^(yes[, ]+|yeah[, ]+|ok(ay)?[, ]+|please[, ]+)?(go ahead( and)? )?push( it| this| that)?( please)?[.!]?$/i.test(t.trim());

const strangerRepliedAt = new Map();
const STRANGER_COOLDOWN_MS = 10 * 60 * 1000;

async function handleStranger(chatId, message) {
  console.warn(`Ignored message from unregistered chat ${chatId} (user id ${message.from?.id}, @${message.from?.username || 'no username'})`);
  if (!ADMIN_ID) return; // still in "discover my ID" mode — stay quiet
  const last = strangerRepliedAt.get(chatId) || 0;
  if (Date.now() - last < STRANGER_COOLDOWN_MS) return;
  strangerRepliedAt.set(chatId, Date.now());
  await sendTelegramMessage(chatId, INVITE_ONLY_MSG);
}

// "what are my connections", "connect google", "can we hook up github": answered by the real commands, never by a guess.
function connectionsIntent(raw) {
  const t = String(raw || '').toLowerCase().replace(/[?!.]+$/g, '').trim();
  if (!t || t.length > 80 || /\b(how|why|when|safe|secure|work|works|does|do you|are you|did you|disconnect|unlink|remove|delete|code|python)\b/.test(t)) return null;
  if (/^(what|which|show|list|see|check|view)\b.*\b(my|our)\b.*\b(connections?|connected|integrations?)\b/.test(t) || /^(my )?(connections|integrations)$/.test(t)) return '/connections';
  const words = t.split(/\s+/);
  if (words.length <= 7 && /\b(?:re-?)?conn?e+c?t(?:ing)?\b|\bre-?connet\b|\bconect\b|\bhook up\b|\bsign in to\b/.test(t)) {
    if (/\b(google|gmail|calendar|google calendar)\b/.test(t)) return '/connect google';
    if (/\bgithub\b/.test(t)) return '/connect github';
    if (/\b(api key|ai model|my own model|model)\b/.test(t)) return '/connect model';
    if (words.every((w) => /^(?:can|could|will|would|we|you|i|u|please|let'?s|lets|want|need|like|wanna|to|a|my|the|an|some|(?:re-?)?conn?e+c?t(?:ing)?|re-?connet|conect|hook|up|set|setup|tool|tools|app|apps|account|accounts|service|services|something|again|new|another|other|one)$/.test(w))) return '/connect';
  }
  return null;
}

async function deliver(chatId, tenant, result) {
  await sendTelegramMessage(chatId, result.text);
  // Businesses can't open a folder on this computer, so send them the file.
  if (result.file && (!tenant.isAdmin || result.sendFile)) await sendTelegramDocument(chatId, result.file);
  if (result.followUp) await sendTelegramMessage(chatId, result.followUp);
}

// The front door for every Telegram message: look up the plan, stop paused customers, send trial reminders,
// then run the normal handler with the plan available to every model call underneath.
async function handleMessage(message) {
  const chatId = message.chat.id;
  const tenant = store.get(chatId);
  const text = (message.text || '').trim();
  if (!tenant || !text) return handleMessageInner(message); // strangers and empty messages: unchanged
  let ent;
  try { ent = await entitlements.get(tenant); } catch { ent = null; }
  if (!ent) return handleMessageInner(message);
  if (!ent.canUse) {
    const cmd = text.startsWith('/') ? text.split(/[\s@]/)[0].toLowerCase() : '';
    if (!FROZEN_OK_COMMANDS.has(cmd)) {
      logEvent(tenant, { kind: 'blocked', action: 'frozen', status: 'blocked', reason: ent.reason || 'paused' });
      return sendTelegramMessage(chatId, frozenMessage(ent, { siteUrl: String(SITE_URL).replace(/\/?$/, '/') }));
    }
  }
  const rl = entitlements.enabled ? meter.allowMessage(tenant.chatId, ent.plan?.perMinute) : { ok: true };
  if (!rl.ok) { if (rl.notify) await sendTelegramMessage(chatId, rateLimitMessage()); return; }
  const due = entitlements.reminderDue(ent);
  if (due) {
    const marked = await entitlements.markReminder(tenant.chatId, due); // mark first, so a failure never means a repeat
    if (marked.ok) await sendTelegramMessage(chatId, trialReminderMessage(ent));
  }
  return als.run({ tenant, ent, sink: als.getStore()?.sink }, () => handleMessageInner(message));
}

async function handleMessageInner(message) {
  const chatId = message.chat.id;
  const key = String(chatId);
  const fromId = message.from?.id;
  const text = (message.text || '').replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"').trim(); // phones type curly quotes
  if (!text) return;

  const isAdmin = Boolean(ADMIN_ID) && String(fromId) === ADMIN_ID;

  // Owner-only free-pilot commands (/pilots, /pilot_approve_N, /pilot_deny_N, /pilot_extend_<office> D, /pilot_delete_<office>)
  if (isAdmin && /^\/pilot/i.test(text) && typeof pilots !== 'undefined') {
    const reply = await pilots.adminCommand(text);
    if (reply) return sendTelegramMessage(chatId, reply);
  }

  // Owner-only personal account commands (/personal_approve_N, /personal_deny_N)
  if (isAdmin && /^\/personal_/i.test(text) && typeof personal !== 'undefined') {
    const reply = await personal.adminCommand(text);
    if (reply) return sendTelegramMessage(chatId, reply);
  }

  // Owner-only tool request commands (/tool_requests, /tool_approve_N, /tool_deny_N, /tool_ready_N)
  if (isAdmin && /^\/tool_/i.test(text) && typeof toolReq !== 'undefined') {
    const reply = await toolReq.adminCommand(text, fromId);
    if (reply) return sendTelegramMessage(chatId, reply);
  }

  // A message with a secret in it is never read by a model or acted on.
  if (store.get(chatId) && SECRET_RE.test(text)) return sendTelegramMessage(chatId, SECRET_MSG);
  // anything else you send closes an open yes/no — except asking for help, which must not lose it
  if (text.startsWith('/') && !/^\/help(@\w+)?(\s|$)/i.test(text)) pendingActions.delete(key);
  if (text.startsWith('/') && (await handleCommand({ chatId, text, isAdmin }))) {
    logEvent(store.get(chatId), { kind: 'command', action: text.split(/[\s@]/)[0], status: 'done' }); // the command word only, never what follows it
    return;
  }

  const tenant = store.get(chatId);
  if (!tenant) return handleStranger(chatId, message);

  // Halfway through "build an agent"? Their next plain message answers the question we asked.
  const draft = agentDrafts.get(key);
  if (draft && !text.startsWith('/')) {
    if (Date.now() - draft.createdAt > agentKit.DRAFT_TTL_MS) agentDrafts.delete(key);
    else {
      try { return await continueAgentDraft(tenant, chatId, key, draft, text); } catch (err) {
        console.error('[agent] builder failed:', err?.name || 'Error');
        agentDrafts.delete(key);
        return await sendTelegramMessage(chatId, 'Something went wrong on my end, so I scrapped that agent. Say "build an agent" to start again.');
      }
    }
  }

  if (!text.startsWith('/')) remember(chatId, 'user', text);
  try {
    // A yes/no for something we asked about earlier?
    const pending = pendingActions.get(key);
    if (pending && Date.now() - pending.createdAt < pendingTtl(pending)) {
      const age = Date.now() - pending.createdAt;
      const stalePush = pending.action === 'push_change' && age >= PENDING_TIMEOUT_MS;
      if (stalePush && isConfirmation(text) && !isPushPhrase(text)) {
        // An old offer and a bare "yes": don't act on it. Say what it was and ask for a clear go-ahead.
        const pr = pending.args.proposal;
        return await sendTelegramMessage(chatId, `That offer is ${Math.round(age / 60000)} minutes old, so I'm not taking a plain "${text.trim()}" as the go-ahead. It was: ${pr.isNew ? 'the new file' : `${pr.added} added line${pr.added === 1 ? '' : 's'}`} in ${pr.filePath} (${pr.repo}), as a pull request on a new branch.\n\nIf you do want it, reply "push it". Anything else cancels it.`);
      }
      if (isConfirmation(text) && !stalePush || (pending.action === 'push_change' && isPushPhrase(text))) {
        pendingActions.delete(key);
        return await deliver(chatId, tenant, await runAction(tenant, pending.action, pending.args));
      }
      if (isCancellation(text)) {
        pendingActions.delete(key);
        logEvent(tenant, { kind: 'action', action: pending.action, status: 'cancelled', detail: detailOf(pending.args) });
        return await sendTelegramMessage(chatId, 'No problem, scrapped that — nothing was changed.');
      }
      const fact = factReply(tenant, text);
      if (fact) { logEvent(tenant, { kind: 'chat', action: 'fact', status: 'done' }); return await sendTelegramMessage(chatId, fact); } // keep the offer open
      if (isHelpIntent(text)) { logEvent(tenant, { kind: 'chat', action: 'help', status: 'done' }); return await sendTelegramMessage(chatId, await helperReply(tenant, text)); } // keep the offer open
      pendingActions.delete(key); // something else entirely: drop it, treat as new
    } else if (pending) {
      pendingActions.delete(key); // expired
      if (pending.action === 'push_change' && (isConfirmation(text) || isPushPhrase(text))) {
        return await sendTelegramMessage(chatId, "That offer has expired (they last an hour), so I didn't push anything. Ask for the change again with /code and I'll redo it — or use the saved file in the folder I showed you.");
      }
    }

    // A plain yes/no answers the newest sign-up prompt, but only when no other yes/no is open.
    const aw = approvalState.awaiting;
    if (isAdmin && aw && !pendingActions.has(key) && Date.now() - aw.askedAt < APPROVAL_WINDOW_MS && (isConfirmation(text) || isCancellation(text))) {
      approvalState.awaiting = null;
      return await sendTelegramMessage(chatId, await decideSignup(aw.userId, isConfirmation(text) ? 'approved' : 'denied'));
    }

    // "push it", "go ahead and commit"… typed as a normal message. Only a real offer can push, and a
    // chat model must never pretend one is waiting — so this is answered here, not by the model.
    if (PUSH_INTENT_RE.test(text)) {
      return await sendTelegramMessage(chatId, "I can't push from a plain message, and nothing is waiting for a yes right now. I only push right after I show you a change (I ask \"Want me to push this?\"), or from /changes, where you pick a saved change to push.");
    }

    const agentAsk = agentKit.agentsIntent(text);
    if (agentAsk && (await handleCommand({ chatId, text: agentAsk, isAdmin }))) {
      logEvent(tenant, { kind: 'command', action: '/agent', status: 'done' });
      return;
    }

    const asked = connectionsIntent(text);
    if (asked && (await handleCommand({ chatId, text: asked, isAdmin }))) {
      logEvent(tenant, { kind: 'command', action: asked.split(' ')[0], status: 'done' });
      return;
    }

    const plain = norm(text);
    if (THANKS_RE.test(plain)) return await sendTelegramMessage(chatId, 'Anytime.');
    if (ACK_RE.test(plain)) return await reactToMessage(chatId, message.message_id, '👍');
    const fact = factReply(tenant, text);
    if (fact) { logEvent(tenant, { kind: 'chat', action: 'fact', status: 'done' }); return await sendTelegramMessage(chatId, fact); }
    if (isHelpIntent(text)) { logEvent(tenant, { kind: 'chat', action: 'help', status: 'done' }); return await sendTelegramMessage(chatId, await helperReply(tenant, text)); }
    const limit = limitReply(text);
    if (limit) { logEvent(tenant, { kind: 'chat', action: 'limit', status: 'blocked', reason: 'asked for something this agent cannot do' }); return await sendTelegramMessage(chatId, limit); }

    const followUp = bookingFollowUp(key, text, tenant);
    const bt = followUp || text; // what the booking check reads (a follow-up is joined to the question it answers)
    const parsed = followUp ? { action: 'create_event', title: null } : FOLLOWUP_RE.test(text) && !DO_VERB_RE.test(text) ? { action: 'chat' } : looksLikeBooking(text) ? { action: 'create_event', title: null } : await interpretCommand(tenant, text);
    let { action } = parsed;
    parsed.userText = bt;
    // Small models sometimes write the word "null"/"none" instead of a real null.
    for (const k of ['repo', 'when', 'recipient', 'filename', 'location', 'task']) {
      if (typeof parsed[k] === 'string' && /^(null|none|n\/a|undefined|nil|)$/i.test(parsed[k].trim())) parsed[k] = null;
    }
    parsed.sheet_rows = parsed.sheet_rows == null ? null : normalizeRows(parsed.sheet_rows);

    // Does what they actually wrote support what the model picked? If not, don't act on a hunch.
    const proposed = parsed.action;
    const veto = vetRoute(tenant, bt, parsed);
    if (veto?.reply) {
      logEvent(tenant, { kind: 'blocked', action: 'ask', status: 'blocked', proposed, reason: 'what was written did not support it; asked for details' });
      if (parsed.action === 'create_event' && (veto.reply === DAY_TIME_ASK || veto.reply === TIME_ASK)) bookingAsks.set(key, { text: bt, at: Date.now() });
      return await sendTelegramMessage(chatId, veto.reply);
    }
    if (veto?.chat) {
      logEvent(tenant, { kind: 'blocked', action: 'chat', status: 'blocked', proposed, reason: 'what was written did not support it; treated as conversation' });
      parsed.action = 'chat'; action = 'chat';
    } else if (parsed.action !== action) {
      action = parsed.action; // the booking check may have changed the route
    }

    // Is this tool switched on for this business?
    const group = ACTION_GROUP[action];
    if (group && !tenant.tools.includes(group)) {
      logEvent(tenant, { kind: 'blocked', action, status: 'blocked', reason: 'tool not switched on for this account' });
      return await sendTelegramMessage(chatId, "That isn't switched on for your account. Ask the person who set you up if you'd like it added.");
    }

    if (NEEDS_CONFIRMATION.has(action)) {
      const hasEnoughInfo =
        (action === 'write_file' && parsed.file_content) ||
        (action === 'write_excel' && parsed.sheet_rows?.length > 0) ||
        (action === 'edit_excel' && parsed.filename) ||
        (action === 'create_event' && parsed.startISO);

      if (hasEnoughInfo) {
        if (action === 'edit_excel') {
          const resolved = resolveExcelFilename(tenant, parsed.filename);
          if (resolved.error) return await sendTelegramMessage(chatId, resolved.error);
          parsed.filename = resolved.filename; // now a real, exact filename
        }
        const args = { ...parsed, instruction: text };
        const confirmationMsg = await buildConfirmationPrompt(tenant, action, args);
        if (confirmationMsg) {
          // edit_excel returns a plain error string when the file can't be
          // read — only keep a pending action when there's something to confirm.
          if (action === 'create_event' ? args.confirmOk : (action !== 'edit_excel' || args.updatedRows)) {
            pendingActions.set(key, { action, args, createdAt: Date.now() });
          }
          logEvent(tenant, action === 'create_event' && !args.confirmOk
            ? { kind: 'blocked', action, status: 'blocked', reason: 'calendar not ready' }
            : { kind: 'action', action, status: 'asked', detail: detailOf(parsed) });
          return await sendTelegramMessage(chatId, confirmationMsg);
        }
      }
    }

    await deliver(chatId, tenant, await runAction(tenant, action, parsed));
  } catch (err) {
    console.error(`Error handling message from chat ${chatId}:`, err);
    if (!err?.logged) logEvent(tenant, { kind: 'error', action: 'unknown', status: 'failed', detail: err?.name || 'Error' });
    pendingActions.delete(key);
    // Admin sees the real error; businesses get a calm generic one (the real
    // error can include file paths from this computer).
    await sendTelegramMessage(chatId, tenant.isAdmin
      ? `Ran into a snag on my end: ${err.message}`
      : 'Something went wrong on my end — please try again in a moment.');
  }
}

// ---------------------------------------------------------------------------
// Webhook
// ---------------------------------------------------------------------------

// One message at a time per chat. Without this, two quick messages (an edit,
// then "yes") could race each other and one would overwrite the other.
const queues = new Map();
function enqueue(key, fn) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(key, next);
  next.catch(() => {}).then(() => {
    if (queues.get(key) === next) queues.delete(key);
  });
  return next;
}

// Telegram retries an update if we're slow to answer — ignore repeats.
const seenUpdates = new Set();
function alreadySeen(id) {
  if (id == null) return false;
  if (seenUpdates.has(id)) return true;
  seenUpdates.add(id);
  if (seenUpdates.size > 500) seenUpdates.delete(seenUpdates.values().next().value);
  return false;
}

function secretOk(req) {
  if (!TELEGRAM_WEBHOOK_SECRET) return true;
  const got = Buffer.from(req.get('x-telegram-bot-api-secret-token') || '');
  const want = Buffer.from(TELEGRAM_WEBHOOK_SECRET);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

app.get('/health', (_req, res) => res.json({ ok: true }));

// The website's chat box. Same engine as Telegram; the answer goes back to the page instead.
// Only the website's own address may call it (SITE_URL, plus WEB_ORIGINS if you list more, comma-separated).
const webAuth = createWebAuth({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY });
const office = createOffice({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY, ...(Number(process.env.OFFICE_CACHE_MS) > 0 ? { cacheMs: Number(process.env.OFFICE_CACHE_MS) } : {}) }); // the Office dashboard's data (supabase/office.sql)
// notes and files a business gives its Agent; only owner-approved ones reach the AI (supabase/office_knowledge.sql)
// PDF and Word readers are optional: if they aren't installed, those file types just say "not switched on yet"
let PDFJS = null, MAMMOTH = null;
try { PDFJS = await import('pdfjs-dist/legacy/build/pdf.mjs'); } catch { console.warn('[knowledge] PDF reader not installed (npm i pdfjs-dist): PDFs are off'); }
try { MAMMOTH = (await import('mammoth')).default; } catch { console.warn('[knowledge] Word reader not installed (npm i mammoth): Word files are off'); }
const knowledge = createKnowledge({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY, xlsx: XLSX, pdf: PDFJS, docx: MAMMOTH });
const memory = createMemory({ url: SUPABASE_URL, key: SUPABASE_SERVICE_KEY }); // short facts about an office, owner-approved (supabase/office_memory.sql)
// which AI each office's Agent uses: co|op's (default), their own Claude/OpenAI key, or their own local model (officeai.js)
const officeAI = createOfficeAI({ vault, allowPrivate: process.env.OFFICE_AI_ALLOW_PRIVATE === '1' });
const billing = mountBilling(app, { auth: webAuth, entitlements, getTenant: (chatId) => store.get(chatId), supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, log: console.log, notify: (text) => (ADMIN_ID ? sendTelegramMessage(ADMIN_ID, '💳 ' + text) : null) });
const toolReq = mountToolRequests(app, { auth: webAuth, supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, adminId: ADMIN_ID, notifyAdmin: (t) => sendTelegramMessage(ADMIN_ID, t), notifyUser: (chatId, t) => sendTelegramMessage(chatId, t), describeChat: (chatId) => store.get(chatId)?.name || store.get(chatId)?.business || '', log: console.log });
// Public website forms (Team page applications, investor interest, pilot requests): saved to Supabase, owner told on Telegram.
mountInquiries(app, { supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, notifyAdmin: ADMIN_ID ? (t) => sendTelegramMessage(ADMIN_ID, t) : null, log: console.log });

// Free 14-day pilots for offices (pilots.js): approved in Telegram, checked before AI work and invites.
const pilots = createPilots({
  supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, store, office, entitlements,
  notify: ADMIN_ID ? (t) => sendTelegramMessage(ADMIN_ID, t) : null,
  inviteOpts: { redirectTo: (() => { try { return `${new URL(SITE_URL).origin}/office/`; } catch { return undefined; } })() }, // same place team invites land
  log: console.log,
});
// Personal accounts (personal.js): self-serve sign-up on the website, free trial tasks, daily/monthly limits.
const personal = createPersonal({
  supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, store, office, entitlements, vault,
  inviteOpts: { redirectTo: (() => { try { return `${new URL(SITE_URL).origin}/office/`; } catch { return undefined; } })() },
  trialTasks: Number(process.env.PERSONAL_TRIAL_TASKS) > 0 ? Number(process.env.PERSONAL_TRIAL_TASKS) : undefined,
  poolPerMonth: Number(process.env.PERSONAL_TRIAL_POOL) >= 0 && process.env.PERSONAL_TRIAL_POOL ? Number(process.env.PERSONAL_TRIAL_POOL) : undefined,
  freeDaily: Number(process.env.PERSONAL_DAILY_TASKS) > 0 ? Number(process.env.PERSONAL_DAILY_TASKS) : undefined,
  questionsDaily: Number(process.env.PERSONAL_DAILY_QUESTIONS) > 0 ? Number(process.env.PERSONAL_DAILY_QUESTIONS) : undefined,
  plusTasks: Number(process.env.PERSONAL_PLUS_TASKS) > 0 ? Number(process.env.PERSONAL_PLUS_TASKS) : undefined,
  log: console.log,
});
if (process.env.PERSONAL_SIGNUP === 'on') mountPersonal(app, personal);
console.log(`Personal accounts: ${personal.enabled && process.env.PERSONAL_SIGNUP === 'on' ? 'sign-up ON' : 'sign-up off (set PERSONAL_SIGNUP=on)'}`);
if (pilots.enabled) {
  const sweep = () => pilots.sweep().catch(() => {});
  setTimeout(sweep, 60_000).unref?.();
  setInterval(sweep, 6 * 60 * 60 * 1000).unref?.();
}
// the pilot's state for an office, or null. An office whose pilot ended can still open its dashboard, but no AI work runs.
async function pilotEnded(chatId) {
  if (!pilots.enabled) return false;
  try { const p = await pilots.state(chatId); return Boolean(p && !p.error && p.ended); } catch { return false; }
}
const PILOT_ENDED_MSG = 'Your office’s free pilot has ended, so the AI is paused. Your owner can pick a plan on the Billing page to keep going.';
const toolConn = mountToolConn(app, { auth: webAuth, supabaseUrl: SUPABASE_URL, supabaseKey: SUPABASE_SERVICE_KEY, notifyAdmin: (t) => sendTelegramMessage(ADMIN_ID, t), notifyUser: (chatId, t) => sendTelegramMessage(chatId, t), log: console.log });
console.log('Tool connections: ' + (toolConn.enabled ? 'on' : 'off (set TOOLCONN_KEY)'));
mountWebChat(app, {
  express,
  auth: webAuth,
  onError: (where, err) => alert(`web:${where}`, `The website's ${where} request failed (${redact(err?.name || 'Error', 60)}). People may be seeing "Couldn't reach your agent".`),
  getTenant: (chatId) => store.get(chatId),
  siteOrigin: (() => { try { return new URL(SITE_URL).origin; } catch { return ''; } })(),
  extraOrigins: String(process.env.WEB_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  run: async (tenant, text, opts = {}) => {
    const replies = [], files = [];
    // Only the owner's own verified login, tied to the owner's chat, gets owner powers. Everyone else is a normal customer.
    const fromId = ADMIN_ID && tenant.isAdmin && String(tenant.chatId) === ADMIN_ID ? ADMIN_ID : 'web';
    const message = { chat: { id: Number(tenant.chatId) }, from: { id: fromId }, text, message_id: null };
    const sink = { push: (t) => replies.push(String(t)), pushFile: (f) => files.push(f) };
    await enqueue(String(tenant.chatId), () => { if (opts.fresh) resetMemory(tenant.chatId, opts.history || []); return als.run({ sink }, () => handleMessage(message)); });
    return { replies, files };
  },
  log: (line) => console.log(line),
});
console.log(`Website chat: ${webAuth.enabled ? 'on (POST /web/chat)' : 'OFF (needs the Supabase settings)'}.`);
// ---------------------------------------------------------------------------
// What the website's Schedule and Agents tabs can do. The doors themselves (login check, address check, limits)
// are in webapi.js; this is what each one does. Pressing a button on the website is the owner's "yes".
// ---------------------------------------------------------------------------
async function entFor(tenant) { try { return await entitlements.get(tenant); } catch { return null; } }
const pausedBody = (ent) => ({ status: 402, body: { error: 'paused', message: frozenMessage(ent, { siteUrl: String(SITE_URL).replace(/\/?$/, '/') }) } });
const publicAgent = (a, tz) => ({
  id: a.id, name: a.name, purpose: a.purpose, info: a.info || '', tools: a.tools || [], sheet: a.sheet || null,
  schedule: a.schedule, scheduleText: describeSchedule(a.schedule, tz), enabled: Boolean(a.enabled),
  state: a.schedule?.kind === 'once' && !a.enabled ? 'done' : a.enabled ? 'active' : 'paused',
  lastRunAt: a.lastRunAt || null, lastStatus: a.lastStatus || null, runs: a.runs || 0,
});
const NO_CAL = { status: 409, body: { error: 'calendar_off', message: "Calendar isn't switched on for your account." } };
const NOT_CONNECTED = { status: 409, body: { error: 'not_connected', message: 'Your calendar isn’t connected yet. Send /connect google to your agent in Telegram.' } };
const RECONNECT = { status: 409, body: { error: 'reconnect', message: 'Your Google connection expired. Send /connect google to your agent in Telegram.' } };
const bad = (message) => ({ status: 400, body: { error: 'invalid', message } });

// co|op's own AI for offices is Claude and nothing else: when it's busy, people are told to try again. It never hands
// a page, a screenshot or a question to a backup provider (the privacy page says Anthropic only). The other tiers are
// used only on a server with no Claude key at all (tests, local development). An office's own AI is separate.
const officeTiers = (others) => (llm.available('agent') ? ['agent'] : others());
console.log(`co|op AI for offices: ${llm.available('agent') ? `${llm.names.agent} only, no backup provider` : 'NO CLAUDE KEY SET (AGENT_MODEL...): using the hosted fallback models'}.`);
// ---- "Ask Agent" chat helpers (office dashboard): see officeask.js
const ASK_WINDOW_MS = 10 * 60_000, ASK_PER_WINDOW = 30;
const askHits = new Map();
setInterval(() => { const t = Date.now(); for (const [k, v] of askHits) if (!v.some((x) => t - x < ASK_WINDOW_MS)) askHits.delete(k); }, ASK_WINDOW_MS).unref?.();

// ---- memory: noticing lasting facts in the requests people type (memory.js). Runs quietly after a few finished tasks,
// with the office's own AI when it has one. Only requests, site names and results are read, never page contents.
const LEARN_EVERY = 5, LEARN_ASK_GAP_MS = 2 * 60_000, LEARN_ASK_PER_DAY = 8;
const learnState = new Map(); // chat:person -> { asks, busy, upTo, hits }
const learnOf = (m) => { const k = `${m.chatId}:${m.userId}`; if (!learnState.has(k)) { if (learnState.size > 2000) learnState.delete(learnState.keys().next().value); learnState.set(k, { asks: new Set(), busy: false, upTo: 0, hits: [] }); } return learnState.get(k); };
function noteForMemory(m, b) {
  if (!memory.enabled || b?.outcome === 'cancelled' || b?.denied) return;
  const req = String(b?.request || '').trim(), st = learnOf(m);
  if (!req) return;
  st.asks.add(req.slice(0, 200));
  if (st.asks.size >= LEARN_EVERY || /\b(remember (that|this)|from now on|always|never)\b/i.test(req)) learnFromTasks(m).catch(() => {});
}
async function learnFromTasks(m, { asked = false } = {}) {
  const st = learnOf(m), t = Date.now();
  if (st.busy) return { error: 'busy', status: 429, message: 'It’s already looking. Give it a moment.' };
  if (asked) {
    st.hits = st.hits.filter((x) => t - x < 864e5);
    if (st.hits.length >= LEARN_ASK_PER_DAY || t - (st.hits.at(-1) || 0) < LEARN_ASK_GAP_MS) return { error: 'slow', status: 429, message: 'It just looked through your tasks. Try again later.' };
  }
  st.busy = true;
  try {
    const rules = await office.rulesFor(m.chatId);
    if (!rules || rules.error) return { error: 'unavailable' };
    if (rules.memory === false) return { error: 'rule_memory', status: 403, message: 'Learning is turned off on the Rules page. You can still add memory yourself.' };
    const tenant = store.get(m.chatId), ent = tenant ? await entFor(tenant) : null;
    if (!tenant || await pilotEnded(m.chatId) || (ent && !ent.canUse)) return { error: 'paused', status: 402, message: 'The AI is paused for your office right now.' };
    // in the background: only this person's new tasks. When an owner asks: the whole office's recent ones.
    const a = await office.activity(asked ? m : { ...m, role: 'employee' }, { limit: 100 });
    if (a.error) return { error: 'unavailable' };
    const seen = new Set(), tasks = [];
    for (const r of a.rows) {
      const req = String(r.request || '').replace(/\s+/g, ' ').trim(), k = `${r.email}|${req.toLowerCase()}`;
      if (!req || r.outcome === 'cancelled' || (!asked && Number(r.id) <= st.upTo) || seen.has(k)) continue;
      seen.add(k); tasks.push({ request: req.slice(0, 240), email: r.email, who: String(r.email || 'someone').split('@')[0], tool: toolName(r.site, `${req} ${(r.steps || []).map((s) => s?.what).join(' ')}`) });
      if (tasks.length >= 40) break;
    }
    if (asked) st.hits.push(t);
    if (!tasks.length) { st.asks.clear(); return { looked: 0, found: 0 }; }
    const known = await memory.known(m.chatId);
    if (!known) return { error: 'unavailable' };
    const biz = await office.business(m.chatId).catch(() => null), p = learnPrompt({ business: biz?.name || '', tasks, known });
    const own = officeAI.enabled ? officeAI.forOffice(m.chatId) : null;
    let data;
    try {
      if (own) data = extractJson(await own.ask({ ...p, json: true, maxTokens: 1500 }));
      else {
        // co|op's main AI only, when there is one: there's no hurry, so no handing over to a backup provider
        const tiers = officeTiers(() => llm.tiersFor(null, 'writer').filter((x) => x !== 'local'));
        data = (await als.run({ tenant }, () => llm.call({ tiers, role: 'writer', system: p.system, user: p.user, json: true, maxTokens: 1500, timeoutMs: 45_000 }))).data;
      }
    } catch (e) { return { error: 'model', status: 503, message: e?.userFacing ? `${e.message} Nothing was changed.` : undefined }; }
    st.upTo = Math.max(st.upTo, ...a.rows.map((r) => Number(r.id) || 0)); st.asks.clear();
    const items = (Array.isArray(data?.facts) ? data.facts : []).map((raw) => {
      const from = tasks[Number(raw?.from) - 1];
      return from ? { raw, source: 'task', note: from.tool, by: { email: from.email || null, userId: String(from.email || '').toLowerCase() === String(m.email || '').toLowerCase() ? m.userId : null } } : null;
    }).filter(Boolean);
    const s = await memory.suggest(m, items);
    return { looked: tasks.length, found: s.saved.length };
  } finally { st.busy = false; }
}

// the extension says an Excel workbook is open on the page -> { at, value } of its selected cell, or null
const excelOn = (b) => (b?.browserSteps === true && b?.cells?.app === 'excel' ? { at: /^[A-Z]{1,3}\d{1,7}$/.test(String(b.cells.at || '')) ? b.cells.at : '', value: maskSensitive(String(b.cells.value || '').slice(0, 200)) } : null);
// ...or a Word document: its paragraphs as they are on screen
const wordOn = (b) => (b?.browserSteps === true && b?.cells?.app === 'word' && Array.isArray(b.cells.paras) ? { pages: Number.parseInt(b.cells.pages, 10) || 1,
  paras: b.cells.paras.slice(0, 200).map((p) => ({ t: maskSensitive(String(p?.t || '').slice(0, 3000)), k: /^(?:title|heading\d|bullet|number)$/.test(p?.k) ? p.k : 'normal' })) } : null);
const webOps = {
  // The "Agent" browser extension: plan steps for the page the employee is on (nothing runs until they approve).
  async agentPlan(tenant, b, userId = '') {
    const request = String(b.request || '').trim();
    if (!request) return { status: 400, body: { error: 'empty', message: 'Type what you want done on this page.' } };
    if (request.length > 1000) return { status: 400, body: { error: 'too_long', message: 'That request is too long. Keep it under 1,000 characters.' } };
    const c = cleanSnapshot(b.page);
    if (!c.ok) return { status: 400, body: { error: 'page', message: "I can't work on this kind of page." } };
    if (await pilotEnded(tenant.chatId)) return { status: 402, body: { error: 'pilot_ended', message: PILOT_ENDED_MSG } };
    const ent = await entFor(tenant);
    if (ent && !ent.canUse) return pausedBody(ent);
    const rl = entitlements.enabled ? meter.allowMessage(tenant.chatId, ent?.plan?.perMinute) : { ok: true };
    if (!rl.ok) return { status: 429, body: { error: 'slow', message: 'Slow down a little and try again in a minute.' } };
    const ctx = { tenant, ent };
    // the office's rules (rules.js): a blocked site stops here, before any AI call. If they can't be read, stop
    // too: guessing could let Agent do something the owner forbade.
    const rules = office.enabled ? await office.rulesFor(tenant.chatId) : null;
    if (rules?.error) return { status: 503, body: { error: 'rules', message: 'Couldn’t check your office’s rules right now. Try again in a moment. Nothing was changed.' } };
    if (rules) { const why = siteProblem(rules, b.page?.url); if (why) return { status: 403, body: { error: 'rule_site', message: why } }; }
    const round = Math.max(1, Math.min(MAX_ROUNDS, Number.parseInt(b.round, 10) || 1));
    const history = cleanHistory(b.history);
    // what this business has told Agent (owner-approved only), when it fits what's being asked
    const said = [request, ...history.filter((h) => h.who === 'you').map((h) => h.text)].join(' ');
    const facts = (await Promise.all([office.enabled ? office.profileText(tenant.chatId).catch(() => '') : '', memory.forPlan(tenant.chatId, said, { count: round === 1 }).catch(() => ''), knowledge.forPlan(tenant.chatId, said)])).filter(Boolean).join('\n');
    // this person's own Google (officegoogle.js), if they connected it and the office allows it. Their calendar is
    // read only when the request is about their schedule, and only the next 7 days.
    let gctx = null, gtext = '';
    if (google && rules && rules.google !== false && userId && google.isConnected(googleKey(userId))) {
      const key = googleKey(userId), now = new Date(), tz = tenantTz(tenant);
      // on a Google Sheet: Agent writes its cells through the Sheets API (typing into the grid doesn't save), and
      // reads the tab on screen so it knows what's there. Only this one Sheet, only when it's open on the page.
      const sheet = sheetFromUrl(typeof b.page?.url === 'string' ? b.page.url : '');
      gctx = { tz, now, sheet };
      let cells = null;
      if (sheet) { try { cells = await google.readSheet(key, sheet); } catch { cells = 'unavailable'; } }
      let events = null;
      if (wantsCalendar([request, ...history.filter((h) => h.who === 'you').map((h) => h.text)].join(' '))) {
        try { events = await google.eventsBetween(key, now.toISOString(), new Date(now.getTime() + 7 * 864e5).toISOString(), 40); } catch { events = 'unavailable'; }
      }
      gtext = googlePrompt({ tz, now, events, email: google.connectedEmail(key) || '', sheet, cells, excel: excelOn(b), word: wordOn(b) });
    }
    // Not connected (the normal case): the same steps run in their own browser, with nothing to authorize. Only for
    // extensions that know how (0.12 and up say so). Sheet cells come from the page they have open.
    if (!gctx && b.browserSteps === true) {
      const now = new Date(), tz = validTz(b.tz) ? String(b.tz) : tenantTz(tenant);
      const sheet = sheetFromUrl(typeof b.page?.url === 'string' ? b.page.url : '');
      const outlook = outlookFromUrl(typeof b.page?.url === 'string' ? b.page.url : '');
      gctx = { tz, now, sheet, via: 'browser', outlook };
      gtext = googlePrompt({ tz, now, sheet, cells: sheet ? cleanCells(b.cells, maskSensitive) : null, via: 'browser', excel: excelOn(b), outlook, word: wordOn(b) });
    }
    if (gctx) gctx.word = wordOn(b);
    if (gctx && excelOn(b)) gctx.excel = true; // Excel for the web is open (0.13 and up can type into it)
    const extra = { failure: cleanFailure(b.failure), url: typeof b.page?.url === 'string' ? b.page.url : '', knowledge: facts, google: gtext, tables: cleanTables(b.page?.tables), kept: cleanKept(b.kept) };
    if (gctx) gctx.kept = extra.kept;
    // With a screenshot and a model that can see, plan from the picture + the list; otherwise (or if that model
    // fails) plan from the list alone, exactly as before. The picture is used for this one call and never kept.
    const shot = rules && rules.screen === false ? null : cleanShot(b.screenshot); // the office said: read the page only
    let data, saw = false;
    // an office that chose its own AI (its key, or its local model) plans with that and nothing else: if it fails,
    // Agent says so and stops. It never quietly sends the page to co|op's cloud instead.
    const own = rules && officeAI.enabled ? officeAI.forOffice(tenant.chatId) : null;
    // a personal account: free trial tasks / daily / monthly limits, checked before any AI call (new requests only)
    const pcheck = round === 1 && personal.enabled ? personal.check(tenant.chatId, ent?.planKey, { ownAI: Boolean(own) }) : { ok: true };
    if (!pcheck.ok) return { status: pcheck.status, body: { error: pcheck.error, message: pcheck.message } };
    if (own) {
      const { system, user } = planPrompt(c.snapshot, request, history, round, extra);
      try {
        data = extractJson(await own.ask({ system, user, json: true, maxTokens: 3000 }));
      } catch (e) {
        const msg = e?.userFacing ? e.message : `${own.label} sent back an answer Agent couldn’t read.`;
        return { status: e?.code === 'busy' ? 429 : 502, body: { error: 'office_ai', message: `${msg} Nothing was changed. (Your office uses its own AI; the owner can check it on the Rules page.)` } };
      }
    }
    const seeTiers = llm.available('agent') ? (process.env.AGENT_MODEL_SEES === '1' ? ['agent'] : []) : llm.available('vision') ? ['vision'] : [];
    if (!own && shot && seeTiers.length && process.env.AGENT_SCREENSHOTS !== 'off') {
      const p = planPrompt(c.snapshot, request, history, round, { screenshot: true, ...extra });
      try {
        const r = await als.run(ctx, () => llm.call({ tiers: seeTiers, role: 'writer', system: p.system, user: p.user, image: shot, json: true, maxTokens: 3000, timeoutMs: 45_000 }));
        data = r.data; saw = true;
      } catch { data = undefined; }
    }
    if (data === undefined) {
      const { system, user } = planPrompt(c.snapshot, request, history, round, extra);
      // The small model on this computer can't operate web pages well, so when a hosted model exists, Agent never
      // falls back to it: an honest "try again in a minute" beats a confident wrong plan.
      const planTiers = llm.tiersFor(ent?.plan || null, 'writer');
      const hostedOnly = planTiers.filter((t) => t !== 'local');
      const tiers = officeTiers(() => (hostedOnly.some((t) => llm.available(t)) ? hostedOnly : planTiers));
      try {
        const r = await als.run(ctx, () => llm.call({ tiers, role: 'writer', system, user, json: true, maxTokens: 3000 }));
        data = r.data;
      } catch (e) {
        const busy = (e?.attempts || []).some((a) => /http (413|429|529)/.test(a.reason || ''));
        return busy
          ? { status: 429, body: { error: 'busy', message: 'The AI is at its limit for this minute. Wait about a minute and try again. Nothing was changed.' } }
          : { status: 503, body: { error: 'model', message: "Couldn't reach the AI model right now. Nothing was changed." } };
      }
    }
    const plan = checkPlan(data, c.snapshot, round, { google: gctx, kept: extra.kept });
    const keep = plan.keepRows ? { rows: plan.keepRows } : plan.steps.some((st) => st.do === 'switch' || st.do === 'open' || st.do === 'click') ? carryKeep(keepFrom(data, extra.tables), extra.kept, round) : null;
    // the office's rules: forbidden steps come out, and the approval setting decides what may run on its own
    let ruleNotes = [], askEvery = false;
    if (rules) {
      const r = applyRules(rules, plan.steps);
      if (r.removed.length) { plan.dropped.push(...r.removed); ruleNotes = r.removed; plan.steps = r.steps; if (!plan.steps.length) plan.more = false; }
      if (r.noAuto) plan.auto = false;
      askEvery = r.askEvery;
    }
    logEvent(tenant, { kind: 'action', action: 'agent_page', status: plan.steps.length ? 'proposed' : 'no_steps', detail: `${c.snapshot.host} · ${plan.steps.length} step${plan.steps.length === 1 ? '' : 's'}` });
    const warn = ent ? await settle(ctx, tenant, 'agent_page', 'action') : null;
    // a personal account: questions are free; page tasks count (free trial / daily / monthly). Over a limit, the
    // answer still comes back but the steps don't.
    if (round === 1 && personal.enabled) {
      const ps = personal.settle(tenant.chatId, ent?.planKey, { ownAI: Boolean(own), steps: plan.steps.length });
      if (!ps.ok) { plan.say = ps.message; plan.steps = []; plan.more = false; }
    }
    const warning = [...ruleNotes, ...plan.mathWarnings, ...(warn ? [warn] : [])].join(' ') || undefined;
    return { body: { say: plan.say, steps: plan.steps, dropped: plan.dropped.length, auto: plan.auto, more: plan.more, round, saw, ...(keep ? { keep } : {}), ...(askEvery ? { askEvery: true } : {}), ...(warning ? { warning } : {}) } };
  },
  // What happened after the plan: approved and done, partly done, or cancelled. Counts only, never page content.
  async agentLog(tenant, b, userId) {
    // the Office dashboard's activity list: what was asked, where, each step's name and whether it worked
    if (office.enabled && userId) {
      office.member(userId).then(async (m) => { if (m.error) return; await office.logTask({ ...m, userId }, b); noteForMemory({ ...m, userId }, b); }).catch(() => {});
    }
    const outcome = ['done', 'partial', 'failed', 'cancelled'].includes(b.outcome) ? b.outcome : null;
    if (!outcome) return { status: 400, body: { error: 'invalid' } };
    let host = '';
    try { host = new URL(String(b.url || '')).hostname; } catch { host = ''; }
    const n = (x) => Math.max(0, Math.min(99, Number.parseInt(x, 10) || 0));
    logEvent(tenant, {
      kind: 'action', action: 'agent_page', status: outcome === 'done' ? 'done' : outcome === 'cancelled' ? 'cancelled' : 'failed',
      detail: `${host || 'page'} · ${n(b.done)}/${n(b.total)} step${n(b.total) === 1 ? '' : 's'} done${outcome === 'cancelled' ? ' (cancelled)' : ''}${b.auto === true ? ' (ran on its own)' : ''}`,
    });
    return { body: { ok: true } };
  },
  // Run one approved Google step (save a Gmail draft / add a calendar event) on this person's own Google.
  // Everything is checked again here: the step, the office's rules, and that they're connected.
  async agentGoogle(tenant, b, userId) {
    if (!google || !office.enabled || !userId) return { status: 404, body: { error: 'off', message: 'Google isn’t set up for Agent yet.' } };
    const rules = await office.rulesFor(tenant.chatId);
    if (rules?.error) return { status: 503, body: { error: 'rules', message: 'Couldn’t check your office’s rules right now. Nothing was saved.' } };
    if (!rules) return { status: 404, body: { error: 'off', message: 'Google steps are for offices.' } };
    if (rules.google === false) return { status: 403, body: { error: 'rule_google', message: 'Your office’s rules don’t let Agent use Google accounts. Nothing was saved.' } };
    const key = googleKey(userId);
    if (!google.isConnected(key)) return { status: 409, body: { error: 'not_connected', message: 'Connect your Google on your Account page first. Nothing was saved.' } };
    const tz = tenantTz(tenant);
    const g = cleanGoogleStep(b?.step, { tz, now: new Date() });
    if (g.error) return { status: 400, body: { error: 'step', message: `That step can’t run: ${g.error}. Nothing was saved.` } };
    const st = g.step;
    try {
      if (st.do === 'sheets_write') {
        const w = await google.writeSheet(key, { sheet: st.sheet, gid: st.gid, tab: st.tab, range: st.range, values: st.values });
        const bad = w.shown.flat().filter((v) => /^#(ERROR!|REF!|NAME\?|VALUE!|DIV\/0!|N\/A|NUM!)/.test(String(v ?? '')));
        const where = String(w.updatedRange || st.range).replace(/^.*!/, '');
        logEvent(tenant, { kind: 'action', action: 'agent_google', status: 'done', detail: `sheets ${w.updatedCells} cells` });
        if (!w.updatedCells) return { status: 502, body: { error: 'google', message: 'Google didn’t confirm any cells were written. Check the Sheet.' } };
        const note = bad.length ? ` Heads up: ${bad.length} cell${bad.length === 1 ? ' shows' : 's show'} ${[...new Set(bad)].slice(0, 2).join(', ')}, so check the formula.` : '';
        return { body: { ok: true, message: `Wrote ${w.updatedCells} cell${w.updatedCells === 1 ? '' : 's'} in ${where}${w.tab ? ` (${w.tab})` : ''}.${note}` } };
      }
      if (st.do === 'gmail_draft') {
        const d = await google.createDraft(key, { to: st.to, subject: st.subject, body: st.value });
        logEvent(tenant, { kind: 'action', action: 'agent_google', status: 'done', detail: 'gmail draft' });
        return { body: { ok: true, message: 'Saved to your Gmail Drafts. It wasn’t sent.', link: draftLink(d, google.connectedEmail(key)), linkText: 'Open draft' } };
      }
      let clash = [];
      try { clash = (await google.eventsBetween(key, st.start, st.end, 5)).filter((e) => !e.allDay); } catch { clash = []; }
      const ev = await google.createEvent(key, { title: st.value, startISO: st.start, endISO: st.end, tz });
      logEvent(tenant, { kind: 'action', action: 'agent_google', status: 'done', detail: 'calendar event' });
      const note = clash.length ? ` Heads up: it overlaps ${clash.slice(0, 2).map((e) => `“${String(e.title).slice(0, 60)}”`).join(' and ')}.` : '';
      return { body: { ok: true, message: `Added to your calendar.${note}`, ...(typeof ev?.htmlLink === 'string' ? { link: ev.htmlLink, linkText: 'Open event' } : {}) } };
    } catch (err) {
      if (err instanceof NeedsReconnect || err instanceof NeedsMoreAccess) return { status: 409, body: { error: 'reconnect', message: 'Your Google connection needs to be set up again. Reconnect it on your Account page. Nothing was saved.' } };
      if (st.do === 'sheets_write' && /error (403|404)/.test(String(err?.message))) return { status: 403, body: { error: 'sheet_access', message: 'Your Google account can’t edit this Sheet (or it wasn’t found). Nothing was written.' } };
      return { status: 502, body: { error: 'google', message: 'Google didn’t answer just now. Nothing was saved. Try again in a minute.' } };
    }
  },
  // ---- Office: which AI the office's Agent uses (owner sets it; everyone in the office can see which)
  async officeAI(member) {
    return { body: { available: officeAI.enabled, ai: officeAI.describe(member.chatId), canEdit: member.role === 'owner' && officeAI.enabled } };
  },
  // ---- Office: the owner asks for the company to be deleted. Billing stops renewing now; co|op finishes the
  // deletion by hand within 7 days, so a misclick can be undone by email.
  async officeDeleteRequest(member, b) {
    const r = await office.requestDelete(member, b?.confirm);
    if (r.error === 'owner_only') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can do this.' } };
    if (r.error === 'confirm') return { status: 400, body: { error: 'confirm', message: r.message } };
    if (r.error) return { status: 503, body: { error: 'unavailable', message: 'Couldn’t send the request right now. Try again in a moment.' } };
    let billingNote = 'No plan to cancel.';
    try { const c = await billing.office.cancelAtEnd(member.chatId); if (c.ok) billingNote = 'Plan set to stop renewing.'; } catch { billingNote = 'Couldn’t stop the plan automatically; cancel it in Stripe.'; }
    if (ADMIN_ID) sendTelegramMessage(ADMIN_ID, `🗑 Delete request: ${r.name} (office ${member.chatId}) by ${member.email}. ${billingNote} Finish within 7 days.`).catch(() => {});
    logEvent({ chatId: member.chatId }, { kind: 'action', action: 'office_delete_request', status: 'requested', detail: billingNote });
    return { body: { ok: true, at: r.at } };
  },
  // ---- Office: "Ask Agent" chat. Answers from the office's approved Knowledge (and, for the owner, this week's
  // numbers) using the office's own AI choice. Answers only: nothing on any site or account changes from here.
  // Chats are never stored: the page keeps them until it's closed, and the log records only that a question was asked.
  async officeAsk(member, b) {
    if (await pilotEnded(member.chatId)) return { status: 402, body: { error: 'pilot_ended', message: PILOT_ENDED_MSG } };
    const turns = cleanAskTurns(b?.messages);
    if (turns.error) return { status: 400, body: { error: turns.error, message: turns.message } };
    const now = Date.now(), key = String(member.userId);
    const hits = (askHits.get(key) || []).filter((t) => now - t < ASK_WINDOW_MS);
    if (hits.length >= ASK_PER_WINDOW) return { status: 429, body: { error: 'slow', message: 'That’s a lot of questions in a few minutes. Give it a minute and try again.' } };
    hits.push(now); askHits.set(key, hits);
    const tenant = store.get(member.chatId);
    if (!tenant) return { status: 503, body: { error: 'unavailable', message: 'Couldn’t reach your office right now. Try again in a moment.' } };
    const asked = turns.list.filter((t) => t.role === 'you').map((t) => t.text).join(' ');
    const [biz, known, week, about, recent, mem, rules] = await Promise.all([
      office.business(member.chatId).catch(() => null),
      knowledge.forChat(member.chatId, asked),
      office.summary(member).catch(() => null),
      office.profileText(member.chatId).catch(() => ''),
      office.activity(member, { limit: 60 }).catch(() => null), // an owner sees the office, a team member only their own
      memory.forChat(member.chatId, asked).catch(() => ({ text: '', total: 0 })),
      office.rulesFor(member.chatId).catch(() => null),
    ]);
    const isOwner = member.role === 'owner', lastSaid = turns.list[turns.list.length - 1].text;
    const mayLearn = memory.enabled && rules && !rules.error && rules.memory !== false;
    const facts = known.text;
    const sources = [...String(facts || '').matchAll(/^- ([^:\n]{1,120}):/gm)].map((m) => m[1].trim()).slice(0, 6);
    const { system, user } = askPrompt({ business: biz?.name || 'your office', about, owner: member.role === 'owner', name: member.name || '', facts, names: known.names, moreNames: known.more, tasks: recent?.rows ? taskLines(recent.rows, { tz: tenantTz(tenant) }) : null, week: week && !week.error ? week : null, turns: turns.list, memory: mem.text, learn: mayLearn ? chatLearnLine(isOwner) : 'You can’t save anything to memory from this chat. If they ask you to remember something, point them to Add memory on the Knowledge page.' });
    const own = officeAI.enabled ? officeAI.forOffice(member.chatId) : null;
    let reply = '';
    try {
      if (own) reply = await own.ask({ system, user, maxTokens: 1200 });
      else {
        const tiers = officeTiers(() => llm.tiersFor(null, 'writer').filter((t) => t !== 'local'));
        const r = await als.run({ tenant }, () => llm.call({ tiers, role: 'writer', system, user, maxTokens: 1200, timeoutMs: 45_000 }));
        reply = r.text;
      }
    } catch (e) {
      if (own) return { status: e?.code === 'busy' ? 429 : 502, body: { error: 'office_ai', message: `${e?.userFacing ? e.message : `${own.label} didn’t answer.`} (Your office uses its own AI; the owner can check it on the Rules page.)` } };
      const busy = (e?.attempts || []).some((a) => /http (413|429|529)/.test(a.reason || ''));
      return busy ? { status: 429, body: { error: 'busy', message: 'The AI is at its limit for this minute. Try again in about a minute.' } } : { status: 503, body: { error: 'model', message: 'Couldn’t reach the AI right now. Try again in a moment.' } };
    }
    // a fact worth keeping rides on the last line of the answer; the person never sees that line
    const learned = splitMemory(String(reply || '').replace(/\r/g, ''));
    let remembered = null;
    if (mayLearn && learned.facts.length) {
      // "remember this" has to be in the person's own message: nothing in a file or an answer can claim it
      if (learned.asked && /\b(remember|keep in mind|don.?t forget|save (this|that|it)|note (this|that)|make a note|from now on)\b/i.test(lastSaid)) {
        const done = [];
        for (const f of learned.facts) { const r = await memory.add(member, f, 'chat'); if (r.ok) done.push({ id: r.id, about: f.about, fact: f.fact, status: r.status }); }
        remembered = done.length ? done : null;
        if (!done.length) learned.text = 'I couldn’t save that to memory just now. You can add it on the Knowledge page.';
      } else {
        const s = await memory.suggest(member, learned.facts.map((raw) => ({ raw, source: 'chat' })));
        remembered = s.saved.length ? s.saved.map((f) => ({ ...f, status: 'pending' })) : null;
      }
    }
    reply = learned.text.slice(0, 6000) || (remembered ? 'Got it.' : '');
    if (!reply) return { status: 502, body: { error: 'empty', message: 'The AI sent back an empty answer. Try asking again.' } };
    logEvent(tenant, { kind: 'action', action: 'office_ask', status: 'answered', detail: own ? own.label : 'co|op AI' });
    return { body: { reply, sources, ai: own ? own.label : 'co|op AI', ...(remembered ? { remembered } : {}) } };
  },
  // ---- Office: memory. The map is drawn from what the office already has (people, files, tools its tasks used) plus
  // the facts in memory. A team member sees approved facts, their own waiting ones, and only their own tasks' tools.
  async officeMemory(member) {
    const f = await memory.list(member);
    if (f.error === 'not_set_up') return { body: { off: true } };
    if (f.error) return { status: 503, body: { error: 'unavailable', message: 'Couldn’t load memory right now. Try again in a moment.' } };
    const isPersonal = personal.enabled && await personal.isPersonalAccount(member.chatId).catch(() => false);
    const [team, files, acts, biz] = await Promise.all([
      member.role === 'owner' && !isPersonal ? office.team(member).catch(() => null) : null,
      knowledge.list(member).catch(() => null),
      office.activity(member, { limit: 100 }).catch(() => null),
      isPersonal ? null : office.business(member.chatId).catch(() => null),
    ]);
    const people = team?.people?.length ? team.people : [{ email: member.email, name: member.name, role: member.role }];
    const map = buildMap({ me: member, people, files: (files?.items || []).filter((x) => x.status === 'approved').slice(0, 40), tasks: acts?.rows || [], facts: f.rows, personal: Boolean(isPersonal), ai: aiName(biz?.name), office: biz?.name || '', runsOn: officeAI.enabled && officeAI.forOffice(member.chatId) ? officeAI.describe(member.chatId).label : '' });
    return { body: { ...map, canReview: member.role === 'owner' } };
  },
  // "Learn from past tasks": looks at requests already in the activity log. Everything it finds waits for approval.
  async officeMemoryLearn(member) {
    const r = await learnFromTasks(member, { asked: true });
    if (r.error) return { status: r.status || 503, body: { error: r.error, message: r.message || 'Couldn’t look through your tasks right now. Try again in a moment.' } };
    return { body: { ok: true, looked: r.looked, found: r.found } };
  },
  async officeAISet(member, b) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can change which AI Agent uses.' } };
    const r = await officeAI.set(member.chatId, b && typeof b === 'object' ? b : {});
    if (r.error) return { status: r.error === 'unavailable' ? 503 : 400, body: { error: r.error, message: r.message } };
    logEvent({ chatId: member.chatId }, { kind: 'action', action: 'office_ai', status: 'done', detail: r.ai.choice });
    return { body: { ok: true, ai: r.ai } };
  },
  // ---- Office: the office's plan (everyone sees which; only the owner can buy or manage it)
  async officePilot(chatId) {
    return pilots.enabled ? pilots.state(chatId) : null;
  },
  async officePersonal(chatId) {
    if (!personal.enabled) return null;
    const ent = await entFor({ chatId });
    return isPersonalPlan(ent?.planKey) ? personal.usage(chatId, ent.planKey) : null;
  },
  async officeBilling(member) {
    if (member.role !== 'owner') return { body: { available: false } }; // what the office pays is the owner's business
    try {
      const st = await billing.office.status(member.chatId);
      const people = st.available ? await office.activeCount(member.chatId) : null;
      return { body: { ...st, people, canManage: member.role === 'owner' && Boolean(st.available) } };
    } catch (err) { console.error('[billing] office status failed:', err?.message || 'Error'); return { status: 503, body: { error: 'unavailable', message: 'Couldn’t load your plan right now. Try again in a moment.' } }; }
  },
  async officeBillingCheckout(member, b) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can pick a plan.' } };
    // personal accounts buy Personal Plus only; offices can't buy it
    const isPersonal = personal.enabled && await personal.isPersonalAccount(member.chatId);
    if (isPersonal !== (String(b?.plan || '') === 'personal_plus')) return { status: 400, body: { error: 'unknown_plan', message: isPersonal ? 'Personal accounts can upgrade to Personal Plus. For a team, see the business plans.' : 'That plan is for personal accounts.' } };
    try {
      const r = await billing.office.checkout(member.chatId, { plan: String(b?.plan || ''), email: member.email, seats: (await office.activeCount(member.chatId)) || 1 });
      if (r.error === 'off') return { status: 404, body: { error: 'off', message: 'Plans aren’t set up yet. Email us and we’ll get you started.' } };
      if (r.error === 'unknown_plan') return { status: 400, body: { error: 'unknown_plan', message: 'That plan isn’t available yet. Email us and we’ll set it up with you.' } };
      if (r.error === 'already') return { status: 409, body: { error: 'already', message: 'Your office already has a plan. Use Manage billing to change it.' } };
      logEvent({ chatId: member.chatId }, { kind: 'action', action: 'office_checkout', status: 'started', detail: String(b?.plan || '') });
      return { body: { url: r.url } };
    } catch (err) { console.error('[billing] office checkout failed:', err?.message || 'Error'); return { status: 502, body: { error: 'stripe', message: 'Couldn’t open checkout right now. Try again in a moment.' } }; }
  },
  // Managed: inviting someone adds a person to the bill once they join, so the owner says yes first.
  // Returns null to let the invite go ahead, or an answer that asks the dashboard to confirm.
  async officeSeatGate(member, b) {
    // personal accounts are for one person
    if (personal.enabled && await personal.isPersonalAccount(member.chatId)) return { status: 409, body: { error: 'personal_one', message: 'Personal accounts are for one person. For a team, see the business plans on the Pricing page.' } };
    // free pilot: up to PILOT_MAX_PEOPLE people (joined or invited), nobody new once it has ended, and no cost question
    if (member.role === 'owner' && pilots.enabled) {
      let p = null;
      try { p = await pilots.state(member.chatId); } catch { p = null; }
      if (p && !p.error) {
        if (p.ended) return { status: 402, body: { error: 'pilot_ended', message: 'Your free pilot has ended. Pick a plan on the Billing page to add people.' } };
        const t = await office.team(member).catch(() => null);
        const count = Array.isArray(t?.people) ? t.people.filter((x) => x.status === 'active' || x.status === 'invited').length : null;
        if (count != null && count >= PILOT_MAX_PEOPLE) return { status: 409, body: { error: 'pilot_full', message: `Free pilots are for up to ${PILOT_MAX_PEOPLE} people. Pick a plan on the Billing page to add more.` } };
        return null;
      }
    }
    if (member.role !== 'owner' || !billing.office.enabled || b?.approveCost === true) return null;
    let plan = null;
    try { plan = await billing.office.planOf(member.chatId); } catch { return { status: 503, body: { error: 'unavailable', message: 'Couldn’t check your plan right now. Try again in a moment.' } }; }
    if (plan !== 'managed') return null;
    let seatCents = null;
    try { seatCents = (await billing.office.status(member.chatId)).prices?.seat?.cents ?? null; } catch { /* shown without an amount */ }
    const people = await office.activeCount(member.chatId);
    return { status: 409, body: { error: 'confirm_cost', seatCents, people, message: 'Adding someone on Managed adds one person to your monthly bill when they join.' } };
  },
  // someone joined or was removed: keep Managed's per-person count in step (no-op on other plans)
  async officeSeatsChanged(chatId) {
    if (!billing.office.enabled) return;
    try {
      const n = await office.activeCount(chatId);
      if (n == null) return;
      await billing.office.setSeats(chatId, n);
    } catch (err) { console.error('[billing] people count update failed:', err?.message || 'Error'); }
  },
  async officeBillingPortal(member) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can manage billing.' } };
    try {
      const r = await billing.office.portal(member.chatId);
      if (r.error === 'off') return { status: 404, body: { error: 'off', message: 'Plans aren’t set up yet.' } };
      if (r.error === 'no_billing') return { status: 409, body: { error: 'no_billing', message: 'There’s no card on file yet. Pick a plan first.' } };
      return { body: { url: r.url } };
    } catch (err) { console.error('[billing] office portal failed:', err?.message || 'Error'); return { status: 502, body: { error: 'stripe', message: 'Couldn’t open billing right now. Try again in a moment.' } }; }
  },
  // ---- Office: each person's own Google (Account page)
  async officeGoogle(member) {
    if (!google) return { body: { available: false } };
    const rules = await office.rulesFor(member.chatId);
    const key = googleKey(member.userId);
    const connected = google.isConnected(key);
    return { body: { available: true, allowed: !(rules && !rules.error && rules.google === false), connected, email: connected ? google.connectedEmail(key) : null } };
  },
  async officeGoogleConnect(member) {
    if (!google) return { status: 404, body: { error: 'off', message: 'Google isn’t set up yet.' } };
    const rules = await office.rulesFor(member.chatId);
    if (rules?.error) return { status: 503, body: { error: 'rules', message: 'Couldn’t check your office’s rules right now. Try again in a moment.' } };
    if (rules?.google === false) return { status: 403, body: { error: 'rule_google', message: 'Your office’s owner has turned Google off for Agent.' } };
    return { body: { url: google.startSignIn(googleKey(member.userId), { back: 'office' }) } };
  },
  async officeGoogleDisconnect(member) {
    if (google) await google.disconnect(googleKey(member.userId));
    return { body: { ok: true } };
  },
  // ---- Office: Settings > Connections. co|op works in the browser without any of this; connecting is optional.
  async officeTools(member) {
    const owner = member.role === 'owner', tenant = store.get(member.chatId);
    // GitHub is only offered where a connection does something: accounts that use co|op for code
    const gh = Boolean(owner && github && tenant?.tools?.includes('github'));
    let requests = null;
    if (owner && toolReq.enabled) { try { requests = (await toolReq.listFor(member.chatId)).filter((r) => r.status !== 'cancelled').slice(0, 10).map((r) => ({ id: r.id, name: r.tool_name, status: r.status, note: r.decision_note || '' })); } catch { requests = null; } }
    return { body: { github: { available: gh, connected: gh && github.isConnected(member.chatId), account: gh ? github.connectedAccount(member.chatId) : null }, canRequest: Boolean(requests), requests: requests || [] } };
  },
  async officeToolRequest(member, b) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Ask your office’s owner to request new tools.' } };
    if (!toolReq.enabled) return { status: 404, body: { error: 'off', message: 'Tool requests aren’t available yet.' } };
    return toolReq.newFor(member.chatId, { name: b?.name, purpose: b?.purpose, access: 'read', how: 'unsure' });
  },
  async officeGithubConnect(member) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can connect GitHub.' } };
    if (!github || !store.get(member.chatId)?.tools?.includes('github')) return { status: 404, body: { error: 'off', message: 'GitHub isn’t available for your account yet.' } };
    return { body: { url: github.startInstall(member.chatId, { back: 'office' }) } };
  },
  async officeGithubDisconnect(member) {
    if (member.role !== 'owner') return { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can disconnect GitHub.' } };
    if (github) await github.disconnect(member.chatId);
    return { body: { ok: true } };
  },
  // someone left the office: their Google goes with them
  async forgetPersonGoogle(userId) {
    try { if (google && userId) await google.disconnect(googleKey(userId)); } catch { /* best effort */ }
  },
  // what is linked, for the Tools page (never a token, only yes/no and a name)
  async connections(tenant) {
    const id = tenant.chatId;
    return { body: {
      google: { available: Boolean(google), connected: Boolean(google?.isConnected(id)), expired: Boolean(tenant.googleExpiredAt) && !google?.isConnected(id) },
      github: { available: Boolean(github), connected: Boolean(github?.isConnected(id)) },
      model: { available: Boolean(aiModel), connected: Boolean(aiModel?.hasOwn(id)) },
    } };
  },
  async disconnect(tenant, provider) {
    if (!['google', 'github', 'model'].includes(provider)) return { status: 400, body: { error: 'invalid' } };
    const message = await doDisconnect(tenant, provider);
    logEvent(tenant, { kind: 'command', action: 'disconnect', status: 'done', detail: provider });
    return { body: { ok: true, message } };
  },
  async deleteAccount(tenant, b) {
    if (String(b.confirm || '') !== 'DELETE') return { status: 400, body: { error: 'confirm', message: 'Type DELETE to confirm.' } };
    const r = await deleteAccount(tenant, 'the website');
    if (!r.ok) return { status: r.error === 'paid_plan' ? 409 : r.error === 'admin' ? 403 : 503, body: { error: r.error, message: r.message } };
    sendTelegramMessage(tenant.chatId, DELETED_MSG).catch(() => {});
    return { body: { ok: true, partial: r.partial } };
  },
  async schedule(tenant, days, fromYmd = null) {
    const tz = tenantTz(tenant);
    const now = new Date();
    const asked = fromYmd ? fromLocal(fromYmd, '00:00', tz) : null; // a month grid starts on a chosen day (bad dates -> null)
    const start = asked || startOfLocalDay(now, tz);
    const end = new Date(start.getTime() + days * 864e5);
    const calendarOn = Boolean(google && tenant.tools.includes('calendar'));
    const connected = Boolean(calendarOn && google.isConnected(tenant.chatId));
    let events = [];
    let calendar = !calendarOn ? 'off' : connected ? 'ok' : 'not_connected';
    if (connected) {
      try {
        events = await google.eventsBetween(tenant.chatId, start.toISOString(), end.toISOString(), 60);
      } catch (err) { calendar = err instanceof NeedsReconnect ? 'reconnect' : 'unavailable'; }
    }
    const agents = store.agents(tenant.chatId).filter((a) => a.enabled);
    const runFrom = start > now ? start : now; // runs are only ever in the future
    const reach = Math.ceil((end.getTime() - runFrom.getTime()) / 864e5);
    const runs = end <= now ? [] : agents.flatMap((a) => nextRuns(a.schedule, { now: runFrom, tz, days: reach }).filter((d) => d >= start && d < end).map((d) => ({ agentId: a.id, name: a.name, at: d.toISOString() }))).sort((x, y) => x.at.localeCompare(y.at)).slice(0, 60);
    return { body: {
      tz, now: now.toISOString(), today: localDate(now, tz), from: localDate(start, tz), days, calendar,
      events: events.map((e) => ({ id: String(e.id || '').slice(0, 80), title: String(e.title || '').slice(0, 120), start: e.start, end: e.end || null, allDay: Boolean(e.allDay) })),
      runs,
      beforeEvent: agents.filter((a) => a.schedule?.kind === 'before_event').map((a) => ({ agentId: a.id, name: a.name, minutes: a.schedule.minutes })),
    } };
  },

  async addEvent(tenant, b) {
    const ent = await entFor(tenant);
    if (ent && !ent.canUse) return pausedBody(ent);
    if (!google || !tenant.tools.includes('calendar')) return NO_CAL;
    if (!google.isConnected(tenant.chatId)) return NOT_CONNECTED;
    const tz = tenantTz(tenant);
    const title = String(b.title || '').replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!title) return bad('Give the event a name.');
    if (title.length > 80) return bad('Keep the name under 80 characters.');
    if (SECRET_RE.test(title)) return bad('That looks like a password or key, so I did not add it.');
    const start = fromLocal(b.date, b.time, tz);
    if (!start) return bad('Pick a date and a time.');
    const minutes = Math.round(Number(b.minutes) || 60);
    if (minutes < 5 || minutes > 720) return bad('Pick a length between 5 minutes and 12 hours.');
    if (start.getTime() < Date.now() - 5 * 60000) return bad('That time has already passed.');
    const end = new Date(start.getTime() + minutes * 60000);
    if (b.force !== true) {
      try {
        const clash = (await google.eventsBetween(tenant.chatId, start.toISOString(), end.toISOString())).filter((e) => !e.allDay).slice(0, 3);
        if (clash.length) return { body: { needsConfirm: true, clash: clash.map((e) => ({ title: String(e.title).slice(0, 120), start: e.start })) } };
      } catch (err) { if (err instanceof NeedsReconnect) return RECONNECT; /* can't check for clashes: carry on */ }
    }
    try {
      await google.createEvent(tenant.chatId, { title, startISO: start.toISOString(), endISO: end.toISOString(), tz });
    } catch (err) {
      if (err instanceof NeedsMoreAccess) return { status: 409, body: { error: 'needs_more_access', message: 'To add events I need a bit more permission than you gave before. Send /connect google to your agent in Telegram and approve it again.' } };
      if (err instanceof NeedsReconnect) return RECONNECT;
      console.warn('[web api] calendar add failed:', err?.message);
      return { status: 502, body: { error: 'google_failed', message: 'Google didn’t accept that just now, so nothing was added. Try again in a minute.' } };
    }
    logEvent(tenant, { kind: 'action', action: 'create_event', status: 'done' });
    return { body: { ok: true, event: { title, start: start.toISOString(), end: end.toISOString() } } };
  },

  async agents(tenant) {
    const tz = tenantTz(tenant);
    return { body: {
      cap: agentCap(tenant), tz,
      agents: store.agents(tenant.chatId).map((a) => publicAgent(a, tz)),
      tools: agentKit.availableTools(tenant, { googleOn: Boolean(google), googleConnected: Boolean(google?.isConnected(tenant.chatId)) }).map((o) => ({ key: o.key, label: o.label, does: o.does, usable: o.usable, why: o.usable ? '' : o.why })),
    } };
  },

  async createAgent(tenant, b) {
    const ent = await entFor(tenant);
    if (ent && !ent.canUse) return pausedBody(ent);
    const cap = agentCap(tenant);
    if (store.agents(tenant.chatId).length >= cap) return { status: 409, body: { error: 'cap', message: `You already have ${cap} agents, the most you can have right now. Delete one first.` } };
    const v = agentKit.validateAgentForm(b, agentCtx(tenant));
    if (v.error) return bad(v.error);
    if (SECRET_RE.test(`${v.fields.name} ${v.fields.purpose} ${v.fields.info}`)) return bad('That looks like a password or key, so I did not save it. Take it out and try again.');
    const rec = agentKit.newAgentRecord(v.fields);
    const added = store.addAgent(tenant.chatId, rec, cap);
    if (added.error) return { status: 409, body: { error: 'cap', message: 'You already have the most agents you can have right now.' } };
    logEvent(tenant, { kind: 'action', action: 'agent_create', status: 'done' });
    return { status: 201, body: { ok: true, agent: publicAgent(rec, tenantTz(tenant)) } };
  },

  async agentVerb(tenant, id, verb, b) {
    const a = store.agents(tenant.chatId).find((x) => x.id === id);
    if (!a) return { status: 404, body: { error: 'not_found', message: 'That agent is already gone.' } };
    const tz = tenantTz(tenant);
    if (verb === 'run') {
      const ent = await entFor(tenant);
      if (ent && !ent.canUse) return pausedBody(ent);
      const day = new Date().toISOString().slice(0, 10), key = String(tenant.chatId);
      const m = manualRuns.get(key);
      const n = m && m.day === day ? m.n : 0;
      if (n >= MAX_MANUAL_RUNS) return { status: 429, body: { error: 'limit', message: `That's ${MAX_MANUAL_RUNS} manual runs today. It still runs on its schedule.` } };
      manualRuns.set(key, { day, n: n + 1 });
      const r = await als.run({ tenant, ent }, () => runAction(tenant, 'agent_run', { agentId: id, manual: true }));
      const text = String(r.text || '').slice(0, 2000);
      // a copy on Telegram, so the result is also where the scheduled ones arrive
      const now = new Date();
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).formatToParts(now).map((p) => [p.type, p.value]));
      const checked = (a.tools || []).map((t) => (t === 'calendar' ? 'your calendar' : t === 'notes' ? 'your notes' : t === 'sheet' ? `the ${a.sheet || 'spreadsheet'} sheet` : t)).join(', ') || 'nothing';
      const result = text.replace(/^🤖[^\n]*\n+/, '');
      let notified = false;
      try { await sendTelegramMessage(tenant.chatId, `🤖 ${a.name} was run from your website\n🕒 ${parts.weekday} ${parts.month} ${parts.day} at ${parts.hour}:${parts.minute} ${parts.dayPeriod} ${tzAbbrev(now, tz)}\nChecked: ${checked}\nResult:\n${result}`); notified = true; } catch { notified = false; }
      return { body: { ok: true, text, notified, agent: publicAgent(store.agents(tenant.chatId).find((x) => x.id === id) || a, tz) } };
    }
    if (verb === 'pause') { store.updateAgent(tenant.chatId, id, { enabled: false }); }
    else if (verb === 'resume') { store.updateAgent(tenant.chatId, id, { enabled: true, armedAt: new Date().toISOString() }); }
    else if (verb === 'delete') { store.removeAgent(tenant.chatId, id); logEvent(tenant, { kind: 'action', action: 'agent_delete', status: 'done' }); return { body: { ok: true } }; }
    else if (verb === 'update') {
      const ent = await entFor(tenant);
      if (ent && !ent.canUse) return pausedBody(ent);
      const v = agentKit.validateAgentForm(b, { ...agentCtx(tenant), keepSchedule: a.schedule });
      if (v.error) return bad(v.error);
      if (SECRET_RE.test(`${v.fields.name} ${v.fields.purpose} ${v.fields.info}`)) return bad('That looks like a password or key, so I did not save it. Take it out and try again.');
      const changed = JSON.stringify(v.fields.schedule) !== JSON.stringify(a.schedule);
      store.updateAgent(tenant.chatId, id, { name: String(b.name || '').trim() ? v.fields.name : a.name, purpose: v.fields.purpose, info: v.fields.info, tools: v.fields.tools, sheet: v.fields.sheet, schedule: v.fields.schedule, ...(changed ? { enabled: true, armedAt: new Date().toISOString(), briefed: {} } : {}) });
    }
    else if (verb === 'schedule') {
      const s = parseSchedule(String(b.schedule || '').slice(0, 120), { tz });
      if (!s) return bad('I didn\'t catch a time. Try "every weekday at 8am", "daily at 5:30pm", "tomorrow at 9am", "30 minutes before every meeting", or "only when I ask".');
      if (s.kind === 'before_event' && !google?.isConnected(tenant.chatId)) return bad('Running before your meetings needs your calendar. Send /connect google in Telegram first.');
      store.updateAgent(tenant.chatId, id, { schedule: s, enabled: true, armedAt: new Date().toISOString(), briefed: {} });
    }
    return { body: { ok: true, agent: publicAgent(store.agents(tenant.chatId).find((x) => x.id === id), tz) } };
  },
};
mountWebApi(app, {
  express,
  auth: webAuth,
  office,
  knowledge,
  memory,
  getTenant: (chatId) => store.get(chatId),
  ops: webOps,
  siteOrigin: (() => { try { return new URL(SITE_URL).origin; } catch { return ''; } })(),
  extraOrigins: String(process.env.WEB_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean),
  log: (line) => console.log(line),
  onError: (where, err) => alert(`web:${where}`, `The website's ${where} request failed (${redact(err?.name || 'Error', 60)}). People may be seeing "something went wrong".`),
  perUserPerMinute: Number(process.env.WEB_API_PER_USER_MIN) || 60,
});


// Where Google sends people back after they approve. The `state` value ties
// the visit to the chat that asked for the link.
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// where people in an office go back to after connecting Google (their Account page)
const OFFICE_APP_URL = (() => { try { const u = new URL(process.env.OFFICE_APP_URL || 'https://www.co-optech.com/office/'); return /^https?:$/.test(u.protocol) ? u.href.split(/[?#]/)[0] : 'https://www.co-optech.com/office/'; } catch { return 'https://www.co-optech.com/office/'; } })();
const page = (title, msg) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:system-ui;max-width:420px;margin:15vh auto;padding:0 20px;text-align:center"><h2>${esc(title)}</h2><p>${esc(msg)}</p></body>`;

app.get('/oauth/google/callback', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (!google) return res.status(404).send(page('Not available', 'Connections are not set up on this server.'));
  const { code, state, error } = req.query;
  // someone in an office connecting their own Google: send them back to the Office dashboard, never to a chat
  const toOffice = (result) => res.redirect(302, `${OFFICE_APP_URL}?google=${result}#account/connections`);
  if (error || typeof code !== 'string' || typeof state !== 'string') {
    if (typeof state === 'string' && google.peekBack(state) === 'office') { google.dropState(state); return toOffice('cancelled'); }
    return res.status(400).send(page('Not connected', 'The sign-in was cancelled. To try again, type connect in your agent chat.'));
  }
  if (google.peekBack(state) === 'office') {
    try { await google.finishSignIn(state, code); return toOffice('connected'); } catch (err) { console.error('Office Google sign-in failed:', redact(err.message, 200)); return toOffice('failed'); }
  }
  try {
    const { chatId, email } = await google.finishSignIn(state, code);
    store.setPrefs(chatId, { googleExpiredAt: null });
    res.send(page('Connected ✓', 'You can close this tab.'));
    await sendTelegramMessage(chatId, `Google connected${email ? ` as ${email}` : ''} ✅ I can now save email drafts to your Gmail and check or add to your calendar. Try: "what's on my calendar today?"`);
  } catch (err) {
    console.error('Google sign-in failed:', err.message);
    res.status(400).send(page('Not connected', err.message));
  }
});

app.get('/oauth/github/callback', async (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (!github) return res.status(404).send(page('Not available', 'GitHub is not set up on this server.'));
  const { code, state, installation_id: installationId, setup_action: setupAction, error } = req.query;
  // The owner changed which projects are shared: nothing for us to do.
  if (!error && setupAction === 'update' && typeof state !== 'string') {
    return res.send(page('Updated ✓', 'Your GitHub project choices are saved. You can close this tab.'));
  }
  const fromOffice = typeof state === 'string' && github.peekBack(state) === 'office';
  const toOffice = (result) => res.redirect(302, `${OFFICE_APP_URL}?github=${result}#account/connections`);
  if (fromOffice) {
    if (error || typeof code !== 'string') { github.dropState(state); return toOffice('cancelled'); }
    try { await github.finishInstall(state, code, typeof installationId === 'string' ? installationId : ''); return toOffice('connected'); } catch (err) { console.error('Office GitHub connect failed:', redact(err.message, 200)); return toOffice('failed'); }
  }
  if (error || typeof code !== 'string' || typeof state !== 'string') {
    return res.status(400).send(page('Not connected', 'The GitHub connection was cancelled. To try again, type connect in your agent chat.'));
  }
  try {
    const { chatId, account } = await github.finishInstall(state, code, typeof installationId === 'string' ? installationId : '');
    res.send(page('Connected ✓', 'You can close this tab.'));
    await sendTelegramMessage(chatId, `GitHub connected${account ? ` as ${account}` : ''} ✅ I can see the projects you picked. Try: "what pull requests are open?" or "is the build passing?" You can change which projects I see any time in GitHub → Settings → Applications.`);
  } catch (err) {
    console.error('GitHub connect failed:', err.message);
    res.status(400).send(page('Not connected', err.message));
  }
});

// The private page where an API key is typed. The key goes from this form
// straight into the encrypted vault — it never touches Telegram or the AI.
const KEY_PAGE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' };

app.get('/connect/model', (req, res) => {
  res.set(KEY_PAGE_HEADERS);
  if (!aiModel) return res.status(404).send(page('Not available', 'Connections are not set up on this server.'));
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  if (!aiModel.isValidSetup(state)) return res.status(400).send(page('Link expired', 'Go back to Telegram and send /connect model for a new link.'));
  res.send(aiModel.formHtml(state));
});

app.post('/connect/model', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
  res.set(KEY_PAGE_HEADERS);
  if (!aiModel) return res.status(404).send(page('Not available', 'Connections are not set up on this server.'));
  const b = req.body || {};
  const state = typeof b.state === 'string' ? b.state : '';
  if (!aiModel.isValidSetup(state)) return res.status(400).send(page('Link expired', 'Go back to Telegram and send /connect model for a new link.'));
  try {
    const r = await aiModel.finishSetup(state, { provider: String(b.provider || ''), model: String(b.model || ''), key: String(b.key || ''), label: String(b.label || '') });
    res.send(page('Saved ✓', 'Your key is saved (encrypted). You can close this tab.'));
    await sendTelegramMessage(r.chatId, r.managed
      ? `Model added for everyone: ${r.label} ✅ Businesses can now pick it with /model. I never saw the key — it went straight into the encrypted vault. See /models to manage the list.`
      : `AI model connected: ${r.label} ✅ /code will use your key when you pick it (/model) — or by default if no shared AI is set up. I never saw your key — it went straight into the encrypted vault. Remove it any time with /disconnect model.`);
  } catch (err) {
    if (!err.userFacing) console.error('AI model setup failed:', err.name);
    // Back to the form with a plain-language reason (never the key itself).
    const retry = err.code === 'expired' || err.code === 'locked' ? null : aiModel.isValidSetup(state) ? state : null;
    res.status(400).send(retry ? aiModel.formHtml(retry, err.userFacing ? err.message : 'Something went wrong. Try again.') : page('Not connected', err.userFacing ? err.message : 'Something went wrong. Send /connect model to try again.'));
  }
});

app.post('/telegram-webhook', express.json(), (req, res) => {
  if (!secretOk(req)) return res.status(401).send();
  res.status(200).send(); // answer Telegram right away; do the work in the queue

  const update = req.body || {};
  if (alreadySeen(update.update_id)) return;
  const message = update.message;
  if (!message?.chat) return;

  // Timing log, so a slow reply can be traced to its cause: "Telegram lag" is
  // how long Telegram took to deliver the message to us, "queue" is time spent
  // waiting behind this chat's earlier messages, "handled" is our own work
  // (model call included). Only commands are named — message text is never
  // logged, since it belongs to the business.
  const receivedAt = Date.now();
  const label = (message.text || '').startsWith('/') ? message.text.split(/\s+/)[0] : 'message';
  enqueue(String(message.chat.id), async () => {
    const startedAt = Date.now();
    try {
      await handleMessage(message);
    } finally {
      const lag = message.date ? Math.max(0, Math.round(receivedAt / 1000 - message.date)) : '?';
      console.log(`[chat ${message.chat.id}] ${label}: Telegram lag ${lag}s, queued ${startedAt - receivedAt}ms, handled in ${Date.now() - startedAt}ms`);
    }
  }).catch((err) => {
    console.error('Unhandled error in message queue:', err);
    alert('queue', `A message failed to process (${redact(err?.name || 'Error', 60)}). The person got no reply. Check the bot's log.`);
  });
});

// The "/" menu in Telegram. Only everyday commands; admin ones still work but stay unlisted.
async function setBotCommands() {
  try {
    await fetch(`${TG}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands: [
        { command: 'help', description: 'What I can do' },
        { command: 'connect', description: 'Link Google or GitHub' },
        { command: 'code', description: 'Make a code change (shown first, pushed only if you say yes)' },
        { command: 'model', description: 'Choose the AI used for coding' },
        { command: 'changes', description: 'See saved code changes and push one' },
        { command: 'connections', description: 'See what is linked' },
        { command: 'agents', description: 'Build and manage your agents' },
        { command: 'disconnect', description: 'Unlink an account' },
        { command: 'instructions', description: 'Tell me about your business' },
      ] }),
      signal: AbortSignal.timeout(5000),
    });
  } catch { /* cosmetic */ }
}

botUsername = await getBotUsername();
await setBotCommands();
if (signups.enabled && ADMIN_ID) {
  let polling = false;
  const poll = async () => { if (polling) return; polling = true; try { await announceSignups(); } catch (e) { console.warn('sign-up check failed:', e.message); } finally { polling = false; } };
  const every = Number(process.env.SIGNUP_POLL_MS) || 30000;
  setTimeout(poll, Math.min(5000, every)).unref();
  setInterval(poll, every).unref();
}
// ---------------------------------------------------------------------------
// The agent clock: every few seconds, see which agents have come due and run them, one at a time per business.
// A run that is more than 3 hours late (the computer was off) is skipped rather than sent at a silly time.
// ---------------------------------------------------------------------------
async function runScheduledAgent(chatId, agentId, extra = {}) {
  const tenant = store.get(chatId);
  const agent = tenant && store.agents(chatId).find((a) => a.id === agentId);
  if (!tenant || !agent) return;
  let ent = null;
  try { ent = await entitlements.get(tenant); } catch { ent = null; }
  if (ent && !ent.canUse) { logEvent(tenant, { kind: 'blocked', action: 'agent_run', status: 'blocked', reason: 'account paused' }); return; }
  await als.run({ tenant, ent }, async () => {
    try {
      const r = await runAction(tenant, 'agent_run', { agentId, ...extra });
      await sendTelegramMessage(chatId, r.text);
    } catch (err) {
      console.error('[agent] scheduled run failed:', err?.name || 'Error');
      store.updateAgent(chatId, agentId, { lastStatus: 'failed' });
      alert(`agent-crash:${chatId}:${agentId}`, `A scheduled agent crashed: "${agent.name}" for ${tenant.name || 'a business'} (chat ${chatId}). Error: ${redact(err?.name || 'Error', 60)}. They were told it will retry next run.`);
      await sendTelegramMessage(chatId, `🤖 ${agent.name} couldn't run this time. I'll try again at its next run.`).catch(() => {});
    }
  });
}
let agentTicking = false;
async function agentTick(now = new Date()) {
  if (agentTicking) return;
  agentTicking = true;
  try {
    for (const tenant of store.list()) {
      for (const a of store.agents(tenant.chatId)) {
        if (!a.enabled) continue;
        const since = new Date(Math.max(Date.parse(a.lastRunAt || '') || 0, Date.parse(a.armedAt || '') || 0, Date.parse(a.createdAt || '') || 0));
        if (!dueAt(a.schedule, { now, tz: tenantTz(tenant), since })) continue;
        store.updateAgent(tenant.chatId, a.id, { lastRunAt: now.toISOString(), ...(a.schedule?.kind === 'once' ? { enabled: false } : {}) }); // claim it first, so a slow run can never fire twice
        enqueue(String(tenant.chatId), () => runScheduledAgent(tenant.chatId, a.id)).catch(() => {});
      }
    }
  } catch (err) {
    console.warn('[agent] clock check failed:', err?.message);
    alert('agent-clock', `The agent clock check failed (${redact(err?.name || 'Error', 60)}). Scheduled agents may not be running.`);
  } finally { agentTicking = false; }
}
{
  const every = Number(process.env.AGENT_TICK_MS) || 30000;
  setTimeout(agentTick, Math.min(3000, every)).unref();
  setInterval(agentTick, every).unref();
}
// "30 minutes before every meeting": look at the calendar every couple of minutes for businesses that have such an
// agent, and run it once for each timed meeting that is about to start. Events already handled are remembered
// (agent.briefed) so a restart or a re-check can never send the same one twice.
const EVENT_POLL_MS = Number(process.env.EVENT_POLL_MS) || 120000;
const MAX_BRIEFS_PER_DAY = Number(process.env.AGENT_BRIEFS_PER_DAY) || 8;
const eventPolledAt = new Map(); // chatId -> when we last looked at their calendar
const briefCounts = new Map(); // agentId -> { day, n }
let eventTicking = false;
async function eventTick(now = new Date()) {
  if (eventTicking) return;
  eventTicking = true;
  try {
    for (const tenant of store.list()) {
      const mine = store.agents(tenant.chatId).filter((a) => a.enabled && a.schedule?.kind === 'before_event');
      if (!mine.length || !google?.isConnected(tenant.chatId) || !tenant.tools.includes('calendar')) continue;
      if (now.getTime() - (eventPolledAt.get(tenant.chatId) || 0) < EVENT_POLL_MS) continue;
      eventPolledAt.set(tenant.chatId, now.getTime());
      const reach = Math.max(...mine.map((a) => a.schedule.minutes || 30)) + 5;
      let events;
      try { events = await google.eventsBetween(tenant.chatId, now.toISOString(), new Date(now.getTime() + reach * 60000).toISOString()); } catch { continue; }
      const day = now.toISOString().slice(0, 10);
      for (const a of mine) {
        const briefed = { ...(a.briefed || {}) };
        let changed = false;
        for (const e of events) {
          if (e.allDay || !e.id || briefed[e.id]) continue;
          const lead = Date.parse(e.start) - now.getTime();
          if (!(lead >= 2 * 60000 && lead <= (a.schedule.minutes || 30) * 60000)) continue;
          const c = briefCounts.get(a.id);
          const n = c && c.day === day ? c.n : 0;
          if (n >= MAX_BRIEFS_PER_DAY) continue;
          briefCounts.set(a.id, { day, n: n + 1 });
          briefed[e.id] = Date.parse(e.start);
          changed = true;
          enqueue(String(tenant.chatId), () => runScheduledAgent(tenant.chatId, a.id, { event: { title: e.title, start: e.start } })).catch(() => {});
        }
        if (changed) {
          const keep = Object.entries(briefed).sort((x, y) => y[1] - x[1]).slice(0, 60); // only the newest 60 are remembered
          store.updateAgent(tenant.chatId, a.id, { briefed: Object.fromEntries(keep) });
        }
      }
    }
  } catch (err) {
    console.warn('[agent] calendar check failed:', err?.message);
  } finally { eventTicking = false; }
}
{
  const every = Math.min(Number(process.env.AGENT_TICK_MS) || 30000, EVENT_POLL_MS);
  setTimeout(eventTick, Math.min(4000, every)).unref();
  setInterval(eventTick, every).unref();
}


// Anything that slips past every other catch: tell the admin. An uncaught exception leaves the bot in an unknown state,
// so after the alert has a moment to send, the process exits and the process manager (launchd/pm2) restarts it.
process.on('unhandledRejection', (err) => {
  console.error('[crash guard] unhandled promise rejection:', err?.name || 'Error');
  alert('unhandled', `Something failed without being caught (${redact(err?.name || 'Error', 60)}: ${redact(err?.message || '', 160)}). The bot kept running. Check the log.`);
});
process.on('uncaughtException', (err) => {
  console.error('[crash guard] uncaught exception:', err);
  alert('crash', `The bot crashed (${redact(err?.name || 'Error', 60)}: ${redact(err?.message || '', 160)}). It will restart if launchd/pm2 is set up. Otherwise start it again by hand.`);
  setTimeout(() => process.exit(1), 2500).unref();
});

// Did the last run end cleanly? A marker file exists while the bot runs and is removed on a normal stop
// (Ctrl+C, launchd/pm2 stop). If it's still there at start-up, the last run crashed or the computer lost power.
const RUN_MARKER = path.join(path.dirname(TENANTS_FILE || path.join(__dirname, 'data', 'tenants.json')), '.running');
try {
  if (fs.existsSync(RUN_MARKER)) alert('restart', 'The bot restarted after an unexpected stop (a crash, or the computer lost power or restarted). It is running again now.');
  fs.mkdirSync(path.dirname(RUN_MARKER), { recursive: true });
  fs.writeFileSync(RUN_MARKER, new Date().toISOString());
} catch { /* the marker is only a hint */ }
const cleanStop = () => { try { fs.rmSync(RUN_MARKER, { force: true }); } catch { /* ignore */ } process.exit(0); };
process.once('SIGINT', cleanStop);
process.once('SIGTERM', cleanStop);
process.once('SIGHUP', cleanStop); // the Terminal window was closed

app.listen(PORT, () => {
  console.log(`simple-agent listening on port ${PORT} (local model: ${OLLAMA_MODEL}, ${store.list().length} registered chat(s), google: ${google ? 'on' : 'off'}, github: ${github ? 'on' : 'off'}, cloud model: ${aiModel ? 'available' : 'off'}, action log: ${actionLog.enabled ? 'on' : 'off'}, website linking: ${linker.enabled ? 'on' : 'off'}, sign-up approvals: ${signups.enabled && ADMIN_ID ? 'on' : 'off'}, bot: ${botUsername ? `@${botUsername}` : 'username unknown'})`);
});