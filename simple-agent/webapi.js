import { readRules, rulesSummary } from './rules.js';
import crypto from 'crypto';
// The website's Schedule and Agents tabs talk to these doors (next to POST /web/chat):
//
//   GET  /web/schedule            the calendar (a week, or ?from=YYYY-MM-DD&days=42 for a month grid) + when agents will run
//   POST /web/schedule/event      add one calendar event (pressing the button is the "yes")
//   GET  /web/agents              the agents, what tools they could use, how many more are allowed
//   POST /web/agents              build an agent from the form
//   POST /web/agents/<id>/<run|pause|resume|delete|schedule|update>
//   GET  /web/connections         which of Google / GitHub / own AI key are linked (yes/no only, never a token)
//   POST /web/disconnect          { provider: google|github|model } unlink one (the website's confirm box is the "yes")
//   POST /web/account/delete      { confirm: "DELETE" } delete the account and its data (see account.js)
//   POST /web/agent/plan          { request, page } plan steps for the Agent extension (see agentpage.js)
//   POST /web/agent/log           { url, outcome, done, total } what happened after the plan (counts only)
//   POST /web/agent/google        { step } run one approved Gmail-draft / calendar step on the person's own Google
//
// Same rules as the chat door: the login is checked with Supabase on every request, the person is whoever Supabase
// says, only the website's own address may call it, and requests are rate limited. This file only does the
// plumbing (login, address check, limits, reading the request); what each door DOES lives in server.js, passed in
// as `ops`. Nothing here logs what anyone typed.
import { createLimiter } from './webchat.js';

const ID_RE = /^a[0-9a-f]{4,12}$/;
const VERBS = new Set(['run', 'pause', 'resume', 'delete', 'schedule', 'update']);

export function mountWebApi(app, { express, auth, getTenant, ops, office = null, knowledge = null, memory = null, siteOrigin, extraOrigins = [], perUserPerMinute = 60, perIpPerMinute = 180, log = () => {}, onError = () => {} }) {
  const allowed = new Set([siteOrigin, ...extraOrigins].filter(Boolean));
  const userLimit = createLimiter({ max: perUserPerMinute });
  const ipLimit = createLimiter({ max: perIpPerMinute });
  const router = express.Router();

  const cors = (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin' });
    const origin = req.get('origin');
    if (origin && allowed.has(origin)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, content-type, ngrok-skip-browser-warning',
        'Access-Control-Max-Age': '600',
      });
    } else if (origin) {
      return res.status(403).json({ error: 'origin not allowed' });
    }
    next();
  };
  const limitIp = (req, res, next) => (ipLimit(req.ip || 'x') ? next() : res.status(429).json({ error: 'too many requests' }));

  // who is asking? -> sets req.tenant, or answers 401 / 503 / 409 itself
  // `who` is for the owner's own agent (schedule, agents, connections, account). `whoAgent` is for the
  // Agent extension's two doors, which an office's employees may use too.
  const who = (req, res, next) => gate(req, res, next, false);
  const whoAgent = (req, res, next) => gate(req, res, next, true);
  const gate = async (req, res, next, agent) => {
    try {
      const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
      const v = await auth.verify(m ? m[1] : '');
      if (v.error === 'unauthorized') return res.status(401).json({ error: 'sign in again' });
      if (v.error) return res.status(503).json({ error: 'try again in a moment' });
      if (!userLimit(v.userId)) return res.status(429).json({ error: 'slow down a little' });
      let link = await auth.chatFor(v.userId, { agent });
      // someone an office invited, signing in to the extension before the dashboard: link them now
      if (link.error === 'unlinked' && agent && office?.enabled && v.email) {
        const c = await office.claim(v.userId, v.email, v.emailConfirmed);
        if (c.ok) { if (c.joined) void Promise.resolve(ops.officeSeatsChanged?.(c.chatId)).catch(() => {}); link = await auth.chatFor(v.userId, { agent }); }
      }
      if (link.error === 'unavailable') return res.status(503).json({ error: 'try again in a moment' });
      if (link.error === 'employee') return res.status(403).json({ error: 'owner_only', message: 'This part belongs to your office’s owner.' });
      const tenant = link.chatId ? getTenant(link.chatId) : null;
      if (!tenant) return res.status(409).json({ error: 'not_linked' });
      req.tenant = tenant;
      req.userId = v.userId;
      next();
    } catch (err) {
      try { onError('sign-in check', err); } catch { /* ignore */ }
      res.status(500).json({ error: 'something went wrong' });
    }
  };
  const run = (fn) => async (req, res) => {
    try {
      const out = await fn(req);
      res.status(out.status || 200).json(out.body ?? {});
    } catch (err) {
      console.error('[web api] failed:', err?.name || 'Error');
      try { onError(req.path.split('/')[1] || 'api', err); } catch { /* ignore */ }
      res.status(500).json({ error: 'something went wrong' });
    }
  };
  const json = express.json({ limit: '8kb' });

  router.options(['/schedule', '/schedule/event', '/agents', '/agents/:id/:verb', '/connections', '/disconnect', '/account/delete'], cors, (_req, res) => res.status(204).end());
  // The "Agent" browser extension calls these from its background worker (origin chrome-extension://<id>).
  // The login token is what authorises the call, same as the website; the origin check only keeps other websites out.
  const extIds = String(process.env.AGENT_EXTENSION_IDS || '').split(',').map((x) => x.trim()).filter(Boolean);
  const corsAgent = (req, res, next) => {
    const origin = req.get('origin');
    const ext = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin || '');
    if (origin && !(allowed.has(origin) || (ext && (!extIds.length || extIds.includes(ext[1]))))) return res.status(403).json({ error: 'origin not allowed' });
    if (origin) res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '600', Vary: 'Origin' });
    next();
  };
  const bigJson = express.json({ limit: '256kb' }); // a page snapshot is bigger than a normal request
  const planJson = express.json({ limit: '2mb' }); // ...and a plan may also carry one screenshot
  router.options(['/agent/plan', '/agent/log', '/agent/google', '/agent/heartbeat', '/agent/me'], corsAgent, (_req, res) => res.status(204).end());
  router.post('/agent/plan', corsAgent, limitIp, planJson, whoAgent, run((req) => ops.agentPlan(req.tenant, req.body && typeof req.body === 'object' ? req.body : {}, req.userId)));
  // run one approved Google step (Gmail draft / calendar event) on the person's own Google (officegoogle.js)
  // the extension checking in (office members only): its version and a hash of its install code, nothing else
  router.post('/agent/heartbeat', corsAgent, limitIp, json, whoAgent, run(async (req) => {
    if (!office?.enabled) return { body: { ok: true } };
    const m = await office.member(req.userId);
    if (m.error) return { body: { ok: true } }; // not in an office: nothing to report
    const k = typeof req.body?.k === 'string' && /^[0-9a-f]{64}$/.test(req.body.k) ? crypto.createHash('sha256').update(req.body.k).digest('hex') : '';
    await office.heartbeat({ ...m, userId: req.userId }, { version: typeof req.body?.v === 'string' ? req.body.v : '', keyHash: k });
    const rr = await office.rulesFor(m.chatId).catch(() => null);
    const r = readRules(rr && !rr.error ? rr : null);
    return { body: { ok: true, rules: { approval: r.approval, screen: r.screen } } }; // so the extension follows the office without the popup
  }));
  // the extension's popup: which office you're signed in to, your usage this month and the office's rules
  router.get('/agent/me', corsAgent, limitIp, whoAgent, run(async (req) => {
    if (!office?.enabled) return { body: { office: null } };
    const m = await office.member(req.userId);
    if (m.error) return { body: { office: null } };
    const member = { ...m, userId: req.userId };
    const [biz, use, rr] = await Promise.all([office.business(m.chatId), office.usage(member).catch(() => null), office.rulesFor(m.chatId).catch(() => null)]);
    const r = readRules(rr && !rr.error ? rr : null);
    return { body: {
      office: { name: biz?.name || 'Your office', accent: biz?.accent || null, role: m.role },
      usage: use && !use.error ? { month: use.month, tasks: use.mine.tasks, done: use.mine.done, needsLook: use.mine.needsLook } : null,
      rules: { approval: r.approval, screen: r.screen, lines: rulesSummary(r) },
    } };
  }));
  // Chrome opens this link when someone removes the extension. The install code in it is the only proof needed
  // (it's random and only that browser knew it); it just marks the extension "removed" for the office's owner.
  router.get('/agent/bye', limitIp, async (req, res) => {
    const k = typeof req.query.k === 'string' && /^[0-9a-f]{64}$/.test(req.query.k) ? req.query.k : '';
    if (k && office?.enabled) { try { await office.extensionRemoved(crypto.createHash('sha256').update(k).digest('hex')); } catch { /* best effort */ } }
    res.set({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'referrer-policy': 'no-referrer' });
    res.send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent removed</title><body style="font:16px/1.6 system-ui,sans-serif;background:#0b0c0e;color:#e8eaee;display:grid;place-items:center;min-height:100vh;margin:0"><div style="max-width:440px;padding:24px;text-align:center"><h1 style="font-size:20px;margin:0 0 8px">Agent was removed from this browser</h1><p style="color:#a5abb3;margin:0">Your office’s owner can see that it’s no longer installed. If that was a mistake, reinstall Agent from your office dashboard.</p></div></body>');
  });
  router.post('/agent/google', corsAgent, limitIp, bigJson, whoAgent, run((req) => (ops.agentGoogle ? ops.agentGoogle(req.tenant, req.body && typeof req.body === 'object' ? req.body : {}, req.userId) : { status: 404, body: { error: 'off' } })));
  router.post('/agent/log', corsAgent, limitIp, bigJson, whoAgent, run((req) => ops.agentLog(req.tenant, req.body && typeof req.body === 'object' ? req.body : {}, req.userId)));

  // ---- the Office dashboard (owner / employee). Signed in with the same login; reads only that person's
  //      business, and only their own work unless they're the owner.
  const whoOffice = async (req, res, next) => {
    try {
      // a 503 always says why in the bot's log (never a token or key), so a failed sign-in is easy to trace
      const down = (why) => { console.error(`[office] answered 503: ${String(why || 'unknown').slice(0, 160)}`); return res.status(503).json({ error: 'try again in a moment' }); };
      if (!office?.enabled) return down('office is off (SUPABASE_URL / SUPABASE_SERVICE_KEY missing)');
      const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
      const v = await auth.verify(m ? m[1] : '');
      if (v.error === 'unauthorized') return res.status(401).json({ error: 'sign in again' });
      if (v.error) return down(v.why || `sign-in check: ${v.error}`);
      if (!userLimit(v.userId)) return res.status(429).json({ error: 'slow down a little' });
      let member = await office.member(v.userId);
      // first sign-in after an invite: match it by their confirmed email, then look again
      if (member.error === 'not_member' && v.email) {
        const c = await office.claim(v.userId, v.email, v.emailConfirmed);
        if (c.ok) { if (c.joined) void Promise.resolve(ops.officeSeatsChanged?.(c.chatId)).catch(() => {}); member = await office.member(v.userId); }
      }
      if (member.error === 'unavailable') return down(member.why || 'office lookup failed');
      if (member.error) {
        // not in an office, but has their own Agent: the page sends them there instead
        const link = await auth.chatFor(v.userId).catch(() => ({}));
        const agent = !!link?.chatId && (await office.hasAgent(link.chatId));
        return res.status(403).json({ error: 'not_member', hasAgent: agent, message: 'This login isn’t part of an office yet. Ask your office’s owner to add your email.' });
      }
      req.member = { ...member, userId: v.userId };
      next();
    } catch (err) {
      try { onError('office sign-in check', err); } catch { /* ignore */ }
      res.status(500).json({ error: 'something went wrong' });
    }
  };
  const person = (req) => (/^[0-9a-f-]{36}$/i.test(String(req.query.person || '')) ? String(req.query.person) : '');
  router.options(['/office/me', '/office/activity', '/office/summary', '/office/team', '/office/team/invite', '/office/team/resend', '/office/team/remove', '/office/me/name', '/office/faces', '/office/me/color', '/office/me/photo', '/office/me/photo/remove', '/office/knowledge', '/office/knowledge/item', '/office/knowledge/file', '/office/knowledge/note', '/office/knowledge/upload', '/office/knowledge/review', '/office/knowledge/remove', '/office/memory', '/office/memory/add', '/office/memory/approve', '/office/memory/forget', '/office/memory/learn', '/office/rules', '/office/google', '/office/google/connect', '/office/google/disconnect', '/office/tools', '/office/tools/request', '/office/github/connect', '/office/github/disconnect', '/office/ai', '/office/billing', '/office/billing/checkout', '/office/billing/portal', '/office/usage', '/office/ask', '/office/company', '/office/appearance', '/office/logo', '/office/logo/remove', '/office/delete-request'], cors, (_req, res) => res.status(204).end());
  router.get('/office/me', cors, limitIp, whoOffice, run(async (req) => {
    const b = await office.business(req.member.chatId);
    // only an owner whose business also signed up for Agent gets the link over to the Agent dashboard
    const hasAgent = req.member.role === 'owner' ? await office.hasAgent(req.member.chatId) : false;
    const [pending, memoryPending] = req.member.role !== 'owner' ? [0, 0] : await Promise.all([knowledge?.enabled ? knowledge.pendingCount(req.member.chatId) : 0, memory?.enabled ? memory.pendingCount(req.member.chatId) : 0]);
    // a free pilot: everyone sees the days left (or that it ended); null when the office isn't on one
    let pilot = null;
    if (ops.officePilot) { try { pilot = await ops.officePilot(req.member.chatId); } catch { pilot = null; } }
    // a personal account (personal.js): which plan, and the tasks left. null for offices.
    let personal = null;
    if (ops.officePersonal) { try { personal = await ops.officePersonal(req.member.chatId); } catch { personal = null; } }
    return { body: { business: b || { name: 'Your office', accent: null }, role: req.member.role, email: req.member.email, name: req.member.name, hasAgent, pending, memoryPending, pilot: pilot && !pilot.error ? pilot : null, personal } };
  }));
  router.post('/office/me/name', cors, limitIp, json, whoOffice, run(async (req) => {
    const r = await office.rename(req.member, req.body?.name);
    if (r.error === 'bad_name') return { status: 400, body: { error: 'bad_name', message: 'Type a name.' } };
    return r.error ? { status: 503, body: { error: 'try again in a moment' } } : { body: { ok: true, name: r.name } };
  }));
  router.get('/office/activity', cors, limitIp, whoOffice, run(async (req) => {
    const limit = 30;
    const a = await office.activity(req.member, { person: person(req), before: String(req.query.before || ''), limit: limit + 1 });
    if (a.error) return { status: 503, body: { error: 'try again in a moment' } };
    return { body: { rows: a.rows.slice(0, limit), more: a.rows.length > limit } };
  }));
  router.get('/office/summary', cors, limitIp, whoOffice, run(async (req) => {
    const s = await office.summary(req.member, { person: person(req) });
    return s.error ? { status: 503, body: { error: 'try again in a moment' } } : { body: s };
  }));
  router.get('/office/team', cors, limitIp, whoOffice, run(async (req) => {
    const t = await office.team(req.member);
    return t.error ? { status: 503, body: { error: 'try again in a moment' } } : { body: t };
  }));

  // ---- Team (owner only): invite by email, send the invite again, remove someone
  const TEAM_ERR = {
    owner_only: [403, 'Only the office’s owner can change the team.'],
    bad_email: [400, 'That doesn’t look like an email address.'],
    taken: [409, 'That email already belongs to another office. One email can only be in one office.'],
    already_member: [409, 'That person is already on your team.'],
    not_found: [404, 'That person isn’t on your team any more.'],
    cant_remove_owner: [400, 'The owner can’t be removed.'],
    unavailable: [503, 'Try again in a moment.'],
  };
  const teamOut = (r) => {
    if (r.error) { const [status, message] = TEAM_ERR[r.error] || [503, 'Try again in a moment.']; return { status, body: { error: r.error, message } }; }
    const note = r.existing && r.sent ? 'They already had a login, so we emailed them a link to set their password.'
      : r.sent ? 'Invite sent. They’ll get an email to set their password.'
      : r.emailError === 'rate_limited' ? 'They’re added, but too many emails went out this hour. Use “Send again” in a little while.'
      : r.sent === false ? 'They’re added, but the invite email couldn’t be sent. Check the email settings in Supabase, then use “Send again”.' : '';
    return { body: { ok: true, sent: r.sent === true, existing: r.existing === true, emailProblem: r.sent === false, note } };
  };
  const inviteOpts = { redirectTo: siteOrigin ? `${siteOrigin}/office/` : undefined };
  router.post('/office/team/invite', cors, limitIp, json, whoOffice, run(async (req) => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const gate = ops.officeSeatGate ? await ops.officeSeatGate(req.member, b) : null; // Managed: the owner OKs the extra cost first
    if (gate) return gate;
    const biz = await office.business(req.member.chatId);
    return teamOut(await office.invite(req.member, { email: b.email, name: b.name }, { ...inviteOpts, office: biz?.name }));
  }));
  router.post('/office/team/resend', cors, limitIp, json, whoOffice, run(async (req) => {
    const biz = await office.business(req.member.chatId);
    return teamOut(await office.resend(req.member, String(req.body?.memberId ?? ''), { ...inviteOpts, office: biz?.name }));
  }));
  router.post('/office/team/remove', cors, limitIp, json, whoOffice, run(async (req) => {
    const r = await office.remove(req.member, String(req.body?.memberId ?? ''));
    if (r.ok && r.userId) { auth.forgetLink?.(r.userId); ops.forgetPersonGoogle?.(r.userId); } // cut the extension off right away, and their Google goes too
    if (r.ok) void Promise.resolve(ops.officeSeatsChanged?.(req.member.chatId)).catch(() => {}); // Managed: one less person on the bill
    return r.error ? teamOut(r) : { body: { ok: true } };
  }));
  // ---- Rules (rules.js): everyone in the office can read them; only the owner changes them.
  const RULE_ERR = {
    bad_site: (r) => `“${r.site}” isn’t a website address. Use something like example.com.`,
    too_many_sites: () => 'That’s too many sites for one list (100 at most).',
    empty_allow: () => 'Add at least one site, or choose “Any site”. Otherwise Agent couldn’t work anywhere.',
    owner_only: () => 'Only your office’s owner can change the rules.',
  };
  router.get('/office/rules', cors, limitIp, whoOffice, run(async (req) => {
    const r = await office.rulesFor(req.member.chatId);
    if (r?.error) return { status: 503, body: { error: 'try again in a moment' } };
    return { body: { rules: r || null, canEdit: req.member.role === 'owner' } };
  }));
  router.post('/office/rules', cors, limitIp, json, whoOffice, run(async (req) => {
    const r = await office.setRules(req.member, req.body?.rules);
    if (r.error === 'unavailable') return { status: 503, body: { error: 'try again in a moment', message: 'Couldn’t save the rules right now. Try again in a moment.' } };
    if (r.error) return { status: r.error === 'owner_only' ? 403 : 400, body: { error: r.error, message: (RULE_ERR[r.error] || (() => 'Couldn’t save those rules.'))(r) } };
    return { body: { ok: true, rules: r.rules } };
  }));

  // ---- Which AI the office's Agent uses (officeai.js). Keys go in, never come back out.
  router.get('/office/ai', cors, limitIp, whoOffice, run((req) => (ops.officeAI ? ops.officeAI(req.member) : { body: { available: false } })));
  router.post('/office/ai', cors, limitIp, json, whoOffice, run((req) => (ops.officeAISet ? ops.officeAISet(req.member, req.body) : { status: 404, body: { error: 'off' } })));

  // ---- Google: each person connects their own (officegoogle.js). The owner can turn it off in Rules.
  const noGoogle = { status: 404, body: { error: 'off', message: 'Google isn’t set up yet.' } };
  router.post('/office/ask', cors, limitIp, json, whoOffice, run((req) => (ops.officeAsk ? ops.officeAsk(req.member, req.body) : { status: 404, body: { error: 'off', message: 'Chat isn’t available yet.' } })));
  // ---- Settings > Company / Appearance (owner edits; everyone in the office can read)
  const ownerOnly = { status: 403, body: { error: 'owner_only', message: 'Only your office’s owner can change this.' } };
  const tryAgain = (what) => ({ status: 503, body: { error: 'unavailable', message: `Couldn’t ${what} right now. Try again in a moment.` } });
  const shaped = (r, what, ok) => (r.error === 'owner_only' ? ownerOnly : r.error === 'unavailable' ? tryAgain(what) : r.error ? { status: 400, body: { error: r.error, message: r.message || 'That didn’t look right.' } } : { body: ok(r) });
  router.get('/office/company', cors, limitIp, whoOffice, run(async (req) => { const r = await office.company(req.member); return r.error ? tryAgain('load your company details') : { body: r }; }));
  router.post('/office/company', cors, limitIp, json, whoOffice, run(async (req) => shaped(await office.setCompany(req.member, req.body), 'save your company details', (r) => ({ ok: true, name: r.name, profile: r.profile }))));
  router.post('/office/appearance', cors, limitIp, json, whoOffice, run(async (req) => shaped(await office.setAccent(req.member, req.body?.accent ?? null), 'save the colors', (r) => ({ ok: true, accent: r.accent }))));
  const logoJson = express.json({ limit: '1500kb' }); // a 1 MB picture, base64
  router.get('/office/faces', cors, limitIp, whoOffice, run(async (req) => { const r = await office.faces(req.member); return r.error ? tryAgain('load the pictures') : { body: r }; }));
  router.post('/office/me/color', cors, limitIp, json, whoOffice, run(async (req) => shaped(await office.setColor(req.member, req.body?.color ?? null), 'save your color', (r) => ({ ok: true, color: r.color }))));
  router.post('/office/me/photo', cors, limitIp, whoOffice, express.json({ limit: '300kb' }), run(async (req) => shaped(await office.setPhoto(req.member, req.body?.dataUrl), 'save your picture', () => ({ ok: true }))));
  router.post('/office/me/photo/remove', cors, limitIp, json, whoOffice, run(async (req) => shaped(await office.removePhoto(req.member), 'remove your picture', () => ({ ok: true }))));
  router.get('/office/logo', cors, limitIp, whoOffice, run(async (req) => { const r = await office.logo(req.member); return r.error ? tryAgain('load your logo') : { body: r }; }));
  router.post('/office/logo', cors, limitIp, whoOffice, logoJson, run(async (req) => shaped(await office.setLogo(req.member, req.body?.dataUrl), 'save the logo', (r) => ({ ok: true, logoV: r.logoV }))));
  router.post('/office/logo/remove', cors, limitIp, json, whoOffice, run(async (req) => shaped(await office.removeLogo(req.member), 'remove the logo', () => ({ ok: true }))));
  router.post('/office/delete-request', cors, limitIp, json, whoOffice, run((req) => (ops.officeDeleteRequest ? ops.officeDeleteRequest(req.member, req.body) : { status: 404, body: { error: 'off' } })));
  router.get('/office/usage', cors, limitIp, whoOffice, run(async (req) => {
    const u = await office.usage(req.member);
    return u.error ? { status: 503, body: { error: 'unavailable', message: 'Couldn’t load usage right now.' } } : { body: u };
  }));
  router.get('/office/billing', cors, limitIp, whoOffice, run((req) => (ops.officeBilling ? ops.officeBilling(req.member) : { body: { available: false } })));
  router.post('/office/billing/checkout', cors, limitIp, json, whoOffice, run((req) => (ops.officeBillingCheckout ? ops.officeBillingCheckout(req.member, req.body) : { status: 404, body: { error: 'off' } })));
  router.post('/office/billing/portal', cors, limitIp, json, whoOffice, run((req) => (ops.officeBillingPortal ? ops.officeBillingPortal(req.member) : { status: 404, body: { error: 'off' } })));
  // ---- Settings > Connections: optional tools, and asking for a new one
  router.get('/office/tools', cors, limitIp, whoOffice, run((req) => (ops.officeTools ? ops.officeTools(req.member) : { body: { github: { available: false }, canRequest: false, requests: [] } })));
  router.post('/office/tools/request', cors, limitIp, json, whoOffice, run((req) => (ops.officeToolRequest ? ops.officeToolRequest(req.member, req.body) : { status: 404, body: { error: 'off', message: 'That isn’t available yet.' } })));
  router.post('/office/github/connect', cors, limitIp, json, whoOffice, run((req) => (ops.officeGithubConnect ? ops.officeGithubConnect(req.member) : { status: 404, body: { error: 'off', message: 'That isn’t available yet.' } })));
  router.post('/office/github/disconnect', cors, limitIp, json, whoOffice, run((req) => (ops.officeGithubDisconnect ? ops.officeGithubDisconnect(req.member) : { status: 404, body: { error: 'off', message: 'That isn’t available yet.' } })));
  router.get('/office/google', cors, limitIp, whoOffice, run((req) => (ops.officeGoogle ? ops.officeGoogle(req.member) : { body: { available: false } })));
  router.post('/office/google/connect', cors, limitIp, json, whoOffice, run((req) => (ops.officeGoogleConnect ? ops.officeGoogleConnect(req.member) : noGoogle)));
  router.post('/office/google/disconnect', cors, limitIp, json, whoOffice, run((req) => (ops.officeGoogleDisconnect ? ops.officeGoogleDisconnect(req.member) : noGoogle)));

  // ---- Knowledge: notes and files for Agent. Employees' wait for the owner's approval (knowledge.js).
  const KN_ERR = {
    no_title: [400, 'Give it a short title.'], no_text: [400, 'Type the note.'], too_long: [400, 'That note is too long. Keep it under 5,000 characters.'],
    too_many_waiting: [429, 'You have 25 things waiting for approval. Ask your owner to review them first.'], full: [409, 'Your office has reached 1,000 items. Remove some old ones first.'],
    owner_only: [403, 'Only your office’s owner can do that.'], not_found: [404, 'That item isn’t there anymore.'], already_reviewed: [409, 'That was already reviewed.'],
    bad_decision: [400, 'Choose approve or reject.'], unavailable: [503, 'Couldn’t do that right now. Try again in a moment.'],
  };
  const knOut = (r) => {
    if (!r.error) return null;
    if (r.message) return { status: 400, body: { error: r.error, message: r.message } }; // from reading the file
    const [status, message] = KN_ERR[r.error] || [500, 'Something went wrong.'];
    return { status, body: { error: r.error, message } };
  };
  const needKn = (req, res, next) => (knowledge?.enabled ? next() : res.status(503).json({ error: 'try again in a moment' }));
  const knId = (v) => String(v ?? '').slice(0, 40);
  router.get('/office/knowledge', cors, limitIp, needKn, whoOffice, run(async (req) => {
    const r = await knowledge.list(req.member);
    return knOut(r) || { body: { items: r.items, excel: knowledge.excel, pdf: !!knowledge.pdf, word: !!knowledge.word } };
  }));
  router.get('/office/knowledge/item', cors, limitIp, needKn, whoOffice, run(async (req) => {
    const r = await knowledge.read(req.member, knId(req.query.id));
    return knOut(r) || { body: { item: r.item } };
  }));
  router.post('/office/knowledge/note', cors, limitIp, needKn, json, whoOffice, run(async (req) => {
    const r = await knowledge.addNote(req.member, { title: req.body?.title, text: req.body?.text });
    return knOut(r) || { body: { ok: true, id: r.id, status: r.status } };
  }));
  // The file is the request body as-is (up to 10 MB), read only AFTER the sign-in check so strangers can't
  // make us hold big uploads. The name and title ride in the address.
  const rawFile = express.raw({ type: () => true, limit: '10mb' });
  router.post('/office/knowledge/upload', cors, limitIp, needKn, whoOffice, (req, res, next) => rawFile(req, res, (err) => {
    if (err) return res.status(err.status === 413 ? 413 : 400).json({ error: 'too_big', message: err.status === 413 ? 'That file is over 10 MB.' : 'Couldn’t read that upload.' });
    next();
  }), run(async (req) => {
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const r = await knowledge.addFile(req.member, { name: String(req.query.name || ''), title: String(req.query.title || ''), buf });
    return knOut(r) || { body: { ok: true, id: r.id, status: r.status } };
  }));
  router.post('/office/knowledge/review', cors, limitIp, needKn, json, whoOffice, run(async (req) => {
    const r = await knowledge.review(req.member, knId(req.body?.id), String(req.body?.decision || ''), req.body?.note);
    return knOut(r) || { body: { ok: true, status: r.status } };
  }));
  router.post('/office/knowledge/remove', cors, limitIp, needKn, json, whoOffice, run(async (req) => {
    const r = await knowledge.remove(req.member, knId(req.body?.id));
    return knOut(r) || { body: { ok: true } };
  }));
  // The original file: always a download (never shown in the browser), with a safe name.
  router.get('/office/knowledge/file', cors, limitIp, needKn, whoOffice, async (req, res) => {
    try {
      const r = await knowledge.download(req.member, knId(req.query.id));
      if (r.error) { const o = knOut(r); return res.status(o.status).json(o.body); }
      const ascii = r.name.replace(/[^A-Za-z0-9._ -]/g, '_');
      res.set({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(r.name)}`, 'Content-Security-Policy': "default-src 'none'; sandbox" });
      res.status(200).send(r.buf);
    } catch (err) {
      try { onError('knowledge download', err); } catch { /* ignore */ }
      res.status(500).json({ error: 'something went wrong' });
    }
  });

  // ---- Memory: short facts, and the map of them (memory.js). Everyone can add; a team member's wait for the owner.
  const MEM_ERR = {
    no_fact: 400, no_about: 400, too_long: 400, secret: 400,
    full: [409, 'Memory is full (600 facts). Forget some old ones first.'], too_many_waiting: [429, 'A lot of memory is already waiting for approval. Review that first.'],
    owner_only: [403, 'Only your office’s owner can do that.'], not_found: [404, 'That one isn’t there anymore.'],
    not_set_up: [503, 'Memory isn’t switched on for this server yet.'], unavailable: [503, 'Couldn’t do that right now. Try again in a moment.'],
  };
  const memOut = (r) => { if (!r.error) return null; const e = MEM_ERR[r.error] || 500; return Array.isArray(e) ? { status: e[0], body: { error: r.error, message: e[1] } } : { status: e, body: { error: r.error, message: r.message || 'Something went wrong.' } }; };
  const needMem = (req, res, next) => (memory?.enabled ? next() : res.status(503).json({ error: 'try again in a moment' }));
  router.get('/office/memory', cors, limitIp, needMem, whoOffice, run((req) => ops.officeMemory(req.member)));
  router.post('/office/memory/add', cors, limitIp, needMem, json, whoOffice, run(async (req) => {
    const r = await memory.add(req.member, req.body || {});
    return memOut(r) || { body: { ok: true, id: r.id, status: r.status, already: r.already === true } };
  }));
  router.post('/office/memory/approve', cors, limitIp, needMem, json, whoOffice, run(async (req) => { const r = await memory.approve(req.member, knId(req.body?.id)); return memOut(r) || { body: { ok: true } }; }));
  router.post('/office/memory/forget', cors, limitIp, needMem, json, whoOffice, run(async (req) => { const r = await memory.erase(req.member, knId(req.body?.id)); return memOut(r) || { body: { ok: true } }; }));
  router.post('/office/memory/learn', cors, limitIp, needMem, json, whoOffice, run((req) => ops.officeMemoryLearn(req.member)));

  router.get('/connections', cors, limitIp, who, run((req) => ops.connections(req.tenant)));
  router.post('/disconnect', cors, limitIp, json, who, run((req) => ops.disconnect(req.tenant, String(req.body?.provider || ''))));
  router.post('/account/delete', cors, limitIp, json, who, run((req) => ops.deleteAccount(req.tenant, req.body && typeof req.body === 'object' ? req.body : {})));
  router.get('/schedule', cors, limitIp, who, run((req) => ops.schedule(req.tenant, Math.min(42, Math.max(1, parseInt(req.query.days, 10) || 7)), /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.from || '')) ? String(req.query.from) : null)));
  router.post('/schedule/event', cors, limitIp, json, who, run((req) => ops.addEvent(req.tenant, req.body && typeof req.body === 'object' ? req.body : {})));
  router.get('/agents', cors, limitIp, who, run((req) => ops.agents(req.tenant)));
  router.post('/agents', cors, limitIp, json, who, run((req) => ops.createAgent(req.tenant, req.body && typeof req.body === 'object' ? req.body : {})));
  router.post('/agents/:id/:verb', cors, limitIp, json, who, run((req) => {
    if (!ID_RE.test(req.params.id) || !VERBS.has(req.params.verb)) return { status: 404, body: { error: 'not found' } };
    return ops.agentVerb(req.tenant, req.params.id, req.params.verb, req.body && typeof req.body === 'object' ? req.body : {});
  }));
  app.use('/web', router);
  log('[web api] schedule and agents doors are mounted');
}
