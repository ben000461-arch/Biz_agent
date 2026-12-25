// google.js — talks to Google on behalf of one business: the sign-in flow
// (OAuth), creating Gmail drafts, reading the calendar and adding events the owner approved. Nothing here sends
// email: the only Gmail permission asked for is "compose", and we only ever
// create drafts that wait in the owner's Drafts folder.

import crypto from 'crypto';
import { zonedParts, zonedToUtc } from './when.js';

export const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/gmail.compose',
  'https://www.googleapis.com/auth/calendar.events', // read events, and add the ones the owner said yes to
  'https://www.googleapis.com/auth/spreadsheets', // read the Sheet open on the page, and write the cells they approved
];

export class NeedsReconnect extends Error {}
// the saved sign-in is fine but was granted before we asked for this permission (e.g. read-only calendar)
export class NeedsMoreAccess extends Error {}

export function createGoogle({ clientId, clientSecret, publicUrl, vault, bases = {}, onExpired = () => {} }) {
  const AUTH = bases.auth || 'https://accounts.google.com/o/oauth2/v2/auth';
  const TOKEN = bases.token || 'https://oauth2.googleapis.com/token';
  const REVOKE = bases.revoke || 'https://oauth2.googleapis.com/revoke';
  const GMAIL = bases.gmail || 'https://gmail.googleapis.com/gmail/v1';
  const CAL = bases.calendar || 'https://www.googleapis.com/calendar/v3';
  const SHEETS = bases.sheets || 'https://sheets.googleapis.com/v4';
  const quoteTab = (t) => `'${String(t).replace(/'/g, "''")}'`;
  const redirectUri = `${String(publicUrl).replace(/\/$/, '')}/oauth/google/callback`;

  // state value -> which chat started the sign-in. Single use, 10 minutes.
  const pending = new Map();
  const STATE_TTL = 10 * 60 * 1000;

  // Short-lived access tokens, kept in memory only.
  const accessCache = new Map(); // chatId -> { token, expiresAt }

  async function tokenRequest(params) {
    const res = await fetch(TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, data };
  }

  async function googleFetch(url, token, init = {}) {
    const res = await fetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init.headers || {}) },
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 401) throw new NeedsReconnect('Google rejected the saved sign-in');
    if (res.status === 403) {
      const body = await res.json().catch(() => ({}));
      if (/insufficient|scope/i.test(JSON.stringify(body?.error || ''))) throw new NeedsMoreAccess('the saved sign-in lacks this permission');
      throw new Error('Google API error 403');
    }
    if (!res.ok) throw new Error(`Google API error ${res.status}`);
    return res.json();
  }

  return {
    redirectUri,

    // chatId is whose sign-in this is: a business's chat, or "u:<user id>" for one person in an office.
    // back = where to send them afterwards ('office' = the Office dashboard; otherwise the chat is told).
    startSignIn(chatId, { back = '' } = {}) {
      for (const [s, v] of pending) if (Date.now() > v.expires) pending.delete(s);
      if (pending.size > 5000) pending.delete(pending.keys().next().value); // never grows without limit
      const state = crypto.randomBytes(16).toString('hex');
      pending.set(state, { chatId: String(chatId), back: back === 'office' ? 'office' : '', expires: Date.now() + STATE_TTL });
      const q = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GOOGLE_SCOPES.join(' '),
        access_type: 'offline', // so we get a refresh token (stays connected)
        prompt: 'consent',
        state,
      });
      return `${AUTH}?${q}`;
    },

    // where a sign-in started from ('office' or ''), without using it up
    peekBack(state) { const e = pending.get(String(state)); return e && Date.now() <= e.expires ? e.back : ''; },
    dropState(state) { pending.delete(String(state)); },

    // Called by the callback route. Returns { chatId, email } or throws.
    async finishSignIn(state, code) {
      const entry = pending.get(state);
      pending.delete(state); // single use, whatever happens next
      if (!entry || Date.now() > entry.expires) { const e = new Error('This sign-in link expired. Start again from where you clicked Connect.'); e.back = entry?.back || ''; throw e; }
      const fail = (msg) => { const e = new Error(msg); e.back = entry.back; return e; };

      const { ok, data } = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri });
      if (!ok || !data.access_token) {
        // Google's reason (e.g. invalid_client = wrong secret, redirect_uri_mismatch). Never contains secrets.
        console.error(`Google token exchange failed: ${data.error || 'unknown'}${data.error_description ? ` — ${data.error_description}` : ''}`);
        throw fail('Google did not accept the sign-in. Try connecting again.');
      }
      if (!data.refresh_token) throw fail('Google did not grant lasting access. Remove co|op in your Google account’s third-party access, then try connecting again.');

      const granted = String(data.scope || '');
      const missing = GOOGLE_SCOPES.filter((s) => !granted.includes(s));
      if (missing.length) throw fail('Some permissions were unticked on the Google screen. Try connecting again and leave them all ticked.');

      let email = null;
      try {
        const profile = await googleFetch(`${GMAIL}/users/me/profile`, data.access_token);
        email = profile.emailAddress || null;
      } catch { /* cosmetic only */ }

      vault.set(entry.chatId, 'google', { refresh_token: data.refresh_token }, { email });
      accessCache.set(entry.chatId, { token: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 - 60_000 });
      return { chatId: entry.chatId, email, back: entry.back };
    },

    isConnected: (chatId) => Boolean(vault.get(chatId, 'google')),
    // which account (for showing "connected as …"); never the token
    connectedEmail: (chatId) => vault.status(chatId).find((c) => c.provider === 'google')?.email || null,

    async accessToken(chatId) {
      const id = String(chatId);
      const cached = accessCache.get(id);
      if (cached && Date.now() < cached.expiresAt) return cached.token;

      const secret = vault.get(id, 'google');
      if (!secret) throw new NeedsReconnect('not connected');
      const { ok, data } = await tokenRequest({ grant_type: 'refresh_token', refresh_token: secret.refresh_token });
      if (!ok) {
        // invalid_grant = revoked, or a Testing-mode token past its 7 days.
        if (data.error === 'invalid_grant') {
          vault.remove(id, 'google');
          accessCache.delete(id);
          try { onExpired(id); } catch { /* telling them must never break the caller */ }
          throw new NeedsReconnect('expired');
        }
        throw new Error('Could not refresh the Google sign-in');
      }
      accessCache.set(id, { token: data.access_token, expiresAt: Date.now() + (data.expires_in || 3600) * 1000 - 60_000 });
      return data.access_token;
    },

    async disconnect(chatId) {
      const id = String(chatId);
      const secret = vault.get(id, 'google');
      accessCache.delete(id);
      vault.remove(id, 'google');
      if (secret) {
        try { // best effort: also revoke on Google's side
          await fetch(`${REVOKE}?token=${encodeURIComponent(secret.refresh_token)}`, { method: 'POST', signal: AbortSignal.timeout(10_000) });
        } catch { /* local removal already done */ }
      }
    },

    // Creates a draft in the owner's Gmail. Never sends.
    async createDraft(chatId, { to, subject, body }) {
      const token = await this.accessToken(chatId);
      const clean = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim(); // no header injection
      const headers = [];
      if (clean(to)) headers.push(`To: ${clean(to)}`);
      headers.push(`Subject: =?UTF-8?B?${Buffer.from(clean(subject), 'utf8').toString('base64')}?=`);
      headers.push('MIME-Version: 1.0', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: base64');
      const b64 = Buffer.from(String(body || ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
      const raw = Buffer.from(`${headers.join('\r\n')}\r\n\r\n${b64}`, 'utf8').toString('base64url');
      return googleFetch(`${GMAIL}/users/me/drafts`, token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: { raw } }),
      });
    },

    // Upcoming events: when = "today" | "tomorrow" | "week"
    async listEvents(chatId, when, tz) {
      const token = await this.accessToken(chatId);
      const now = new Date();
      const startOfDay = (d) => {
        if (tz) { const p = zonedParts(d, tz); return zonedToUtc({ y: p.y, m: p.m, d: p.d }, tz); } // the business's own midnight
        const x = new Date(d); x.setHours(0, 0, 0, 0); return x;
      };
      const nextMidnight = (d) => startOfDay(new Date(startOfDay(d).getTime() + 30 * 36e5)); // 30h later is always tomorrow, even on clock-change days
      let from = now;
      let to;
      if (when === 'tomorrow') { from = nextMidnight(now); to = nextMidnight(from); }
      else if (when === 'week') { to = new Date(now.getTime() + 7 * 864e5); }
      else { to = nextMidnight(now); }
      const q = new URLSearchParams({ timeMin: from.toISOString(), timeMax: to.toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: '15' });
      const data = await googleFetch(`${CAL}/calendars/primary/events?${q}`, token);
      return (data.items || []).map((e) => ({
        title: e.summary || '(no title)',
        start: e.start?.dateTime || e.start?.date,
        allDay: Boolean(e.start?.date && !e.start?.dateTime),
      }));
    },

    // Events overlapping a window (to warn about a clash before booking).
    async eventsBetween(chatId, fromISO, toISO, max = 10) {
      const token = await this.accessToken(chatId);
      const q = new URLSearchParams({ timeMin: new Date(fromISO).toISOString(), timeMax: new Date(toISO).toISOString(), singleEvents: 'true', orderBy: 'startTime', maxResults: String(Math.min(100, Math.max(1, max))) });
      const data = await googleFetch(`${CAL}/calendars/primary/events?${q}`, token);
      return (data.items || []).filter((e) => e.status !== 'cancelled').map((e) => ({
        id: e.id,
        title: e.summary || '(no title)',
        start: e.start?.dateTime || e.start?.date,
        end: e.end?.dateTime || e.end?.date,
        allDay: Boolean(e.start?.date && !e.start?.dateTime),
      }));
    },

    // Which tab of a Sheet: the one named, else the one with this gid (the tab on screen), else the first.
    async sheetTab(chatId, { sheet, gid = null, tab = '' }) {
      if (tab) return tab;
      const token = await this.accessToken(chatId);
      const meta = await googleFetch(`${SHEETS}/spreadsheets/${encodeURIComponent(sheet)}?fields=sheets.properties(sheetId,title)`, token);
      const list = (meta.sheets || []).map((x) => x.properties || {});
      const hit = (gid != null && list.find((p) => String(p.sheetId) === String(gid))) || list[0];
      return hit?.title || '';
    },

    // The cells of one tab, as shown (first `maxRows` rows), so the planner knows what's there.
    async readSheet(chatId, { sheet, gid = null, tab = '', maxRows = 60 }) {
      const title = await this.sheetTab(chatId, { sheet, gid, tab });
      const token = await this.accessToken(chatId);
      const a1 = title ? `${quoteTab(title)}!A1:Z${maxRows}` : `A1:Z${maxRows}`;
      const data = await googleFetch(`${SHEETS}/spreadsheets/${encodeURIComponent(sheet)}/values/${encodeURIComponent(a1)}?valueRenderOption=FORMATTED_VALUE`, token);
      return { tab: title, rows: data.values || [] };
    },

    // Writes cells the person approved (typed as if by hand, so =SUM(...) and dates work), and returns what the
    // cells show afterwards, straight from Google, so "done" is checked.
    async writeSheet(chatId, { sheet, gid = null, tab = '', range, values }) {
      const title = await this.sheetTab(chatId, { sheet, gid, tab });
      const token = await this.accessToken(chatId);
      const a1 = title ? `${quoteTab(title)}!${range}` : range;
      const q = new URLSearchParams({ valueInputOption: 'USER_ENTERED', includeValuesInResponse: 'true', responseValueRenderOption: 'FORMATTED_VALUE' });
      const r = await googleFetch(`${SHEETS}/spreadsheets/${encodeURIComponent(sheet)}/values/${encodeURIComponent(a1)}?${q}`, token, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ range: a1, majorDimension: 'ROWS', values }),
      });
      return { tab: title, updatedRange: r.updatedRange || a1, updatedCells: r.updatedCells || 0, shown: r.updatedData?.values || [] };
    },

    // Adds ONE event to the owner's main calendar. Only called after they said yes in chat.
    async createEvent(chatId, { title, startISO, endISO, tz }) {
      const token = await this.accessToken(chatId);
      const clean = String(title || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200) || 'Event';
      const when = (iso) => ({ dateTime: new Date(iso).toISOString(), ...(tz ? { timeZone: tz } : {}) });
      return googleFetch(`${CAL}/calendars/primary/events`, token, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ summary: clean, start: when(startISO), end: when(endISO) }),
      });
    },
  };
}