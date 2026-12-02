// Sign in with c0mpute.com (OAuth 2.1, authorization code + PKCE, public client).
// Scope "inference": dev.agents may run chat completions billed to the person's
// c0mpute balance and read that balance, nothing else on their account.
// Accounts bind to the c0mpute account id, never to an email.
import { createHash, randomBytes } from 'node:crypto';
import { wrapKey } from './ai.js';

const C0_KEY = /^c0k_[A-Za-z0-9_-]{8,200}$/;
const b64url = (b) => b.toString('base64url');
export const COOKIE = 'da_session';

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function safeNext(next) {
  const s = String(next ?? '/');
  return s.startsWith('/') && !s.startsWith('//') && !s.startsWith('/\\') ? s.slice(0, 300) : '/';
}

export function createAuth({ db, env = process.env, kek, publicUrl, fetchImpl = fetch }) {
  const origin = (env.C0MPUTE_ORIGIN || 'https://c0mpute.com').replace(/\/+$/, '');
  const clientId = env.C0MPUTE_OAUTH_CLIENT_ID || '';
  const redirectUri = `${publicUrl}/auth/callback`;

  async function call(path, init = {}) {
    const res = await fetchImpl(`${origin}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  return {
    configured: () => Boolean(clientId && kek),
    origin,

    start(next) {
      const state = b64url(randomBytes(24));
      const verifier = b64url(randomBytes(48));
      db.addPending(state, verifier, safeNext(next));
      const u = new URL(`${origin}/oauth/authorize`);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', 'inference');
      u.searchParams.set('state', state);
      u.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
      u.searchParams.set('code_challenge_method', 'S256');
      return u.toString();
    },

    /** Returns { account, session, next }. */
    async finish(code, state) {
      const pending = state ? db.takePending(state) : null;
      if (!pending || !code) throw Object.assign(new Error('that sign-in expired; start it again'), { status: 400 });
      const { status, data } = await call('/api/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: redirectUri, code_verifier: pending.verifier }).toString(),
      });
      const key = data?.access_token;
      if (status !== 200 || typeof key !== 'string' || !C0_KEY.test(key)) {
        throw Object.assign(new Error(data?.error_description || `c0mpute refused the sign-in (${status})`), { status: 400 });
      }
      const me = await call('/api/v1/me', { headers: { authorization: `Bearer ${key}` } });
      const cid = me.data?.id;
      if (me.status !== 200 || !cid) throw Object.assign(new Error('c0mpute did not say who you are'), { status: 502 });
      const account = db.upsertAccount({ c0mputeId: String(cid), name: String(me.data.name || me.data.did || 'c0mpute user').slice(0, 80) });
      db.setC0mputeKey(account.id, wrapKey(kek, account.id, key));
      return { account, session: db.createSession(account.id), next: pending.next || '/' };
    },

    /** The account behind a request: API token (Bearer dak_...) or the session cookie. */
    accountFor(req) {
      const auth = req.headers.get('authorization') || '';
      const m = auth.match(/^Bearer\s+(dak_[A-Za-z0-9_-]+)$/);
      if (m) return { account: db.tokenAccount(m[1]), via: 'token' };
      const s = parseCookies(req.headers.get('cookie'))[COOKIE];
      if (s) return { account: db.sessionAccount(s), via: 'session', session: s };
      return { account: null, via: null };
    },

    async balance(key) {
      if (!key) return null;
      try {
        const r = await call('/api/v1/me', { headers: { authorization: `Bearer ${key}` } });
        if (r.status !== 200) return null;
        const v = Number(r.data?.balance?.spendable_usd);
        return Number.isFinite(v) ? v : null;
      } catch {
        return null;
      }
    },
  };
}
