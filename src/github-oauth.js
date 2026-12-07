// Connect GitHub (OAuth 2.1 style: authorization code + PKCE S256, started from
// the web or from `devagents connect github`). The client is a GitHub App, so:
// - access is limited to the repositories the person installs the app on
//   (Contents + Pull requests write), not their whole account;
// - the user token lasts 8 hours and comes with a refresh token that GitHub
//   rotates on every refresh. Both are stored AES-256-GCM wrapped with the KEK.
// Nobody pastes a token. A classic OAuth App (no refresh token) also works.
import { createHash, randomBytes } from 'node:crypto';
import { wrapKey, unwrapKey } from './ai.js';
import { safeNext } from './auth.js';

const b64url = (b) => b.toString('base64url');
const REFRESH_MARGIN_MS = 30 * 60_000; // a run can take a while: refresh when under 30 min are left
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export function createGithub({ db, env = process.env, kek, publicUrl, fetchImpl = fetch, now = () => Date.now() }) {
  const web = (env.GITHUB_WEB || 'https://github.com').replace(/\/+$/, '');
  const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const clientId = env.GITHUB_CLIENT_ID || '';
  const clientSecret = env.GITHUB_CLIENT_SECRET || '';
  const slug = env.GITHUB_APP_SLUG || '';
  const scope = env.GITHUB_OAUTH_SCOPE || ''; // only for a classic OAuth App; GitHub Apps ignore scopes
  const redirectUri = `${publicUrl}/api/v1/github/oauth/callback`;
  const refreshing = new Map(); // accountId -> promise: a refresh token is single use
  // Grants waiting for the person to confirm which dev.agents account gets them (memory only, 10 minutes).
  const unconfirmed = new Map();
  const configured = () => Boolean(clientId && clientSecret && kek);
  const installUrl = slug ? `${web}/apps/${slug}/installations/new` : null;

  async function tokenCall(params) {
    const res = await fetchImpl(`${web}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'dev.agents' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }).toString(),
      signal: AbortSignal.timeout(20_000),
    });
    // GitHub answers 200 with {error} for a refused grant.
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error || typeof data.access_token !== 'string') {
      throw Object.assign(fail(data.error_description || data.error || `GitHub refused the request (${res.status})`), { code: data.error || null });
    }
    return data;
  }

  const seal = (accountId, value) => (value ? wrapKey(kek, accountId, value, 'github') : null);
  const open = (accountId, value) => unwrapKey(kek, accountId, value, 'github');

  function save(accountId, data, who) {
    const t = now();
    db.saveGithub(accountId, {
      ...who,
      access: seal(accountId, data.access_token),
      refresh: seal(accountId, data.refresh_token),
      accessExpiresAt: data.expires_in ? t + Number(data.expires_in) * 1000 : null,
      refreshExpiresAt: data.refresh_token_expires_in ? t + Number(data.refresh_token_expires_in) * 1000 : null,
    });
  }

  async function refresh(accountId, conn) {
    const refreshToken = open(accountId, conn.refresh);
    if (!refreshToken || (conn.refresh_expires_at && conn.refresh_expires_at <= now())) {
      db.dropGithub(accountId);
      throw fail('your GitHub connection expired; connect GitHub again');
    }
    let data;
    try {
      data = await tokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken });
    } catch (e) {
      // A refused refresh token never works again; a network error may.
      if (e.code) {
        db.dropGithub(accountId);
        throw fail('your GitHub connection was revoked or expired; connect GitHub again');
      }
      throw e;
    }
    save(accountId, data, { githubId: conn.github_id, login: conn.login });
    return data.access_token;
  }

  return {
    configured,
    installUrl,
    redirectUri,

    /** The GitHub authorize URL for this account. `next` is where the browser goes afterwards (web), null for the CLI. */
    start({ accountId, next = null }) {
      if (!configured()) throw fail('GitHub connect is not set up on this server', 503);
      const state = b64url(randomBytes(24));
      const verifier = b64url(randomBytes(48));
      db.addPending(state, verifier, next == null ? null : safeNext(next), { accountId, kind: 'github' });
      const u = new URL(`${web}/login/oauth/authorize`);
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      u.searchParams.set('code_challenge', b64url(createHash('sha256').update(verifier).digest()));
      u.searchParams.set('code_challenge_method', 'S256');
      if (scope) u.searchParams.set('scope', scope);
      return u.toString();
    },

    /**
     * Finish the redirect. The account comes from the state row. When the browser is
     * not signed in as that account (the CLI flow, or a link someone else sent), nothing
     * is stored yet: the caller shows a confirm page naming the account, then confirm().
     */
    async finish(code, state, { sessionAccountId = null } = {}) {
      const pending = state ? db.takePending(state, 'github') : null;
      if (!pending?.account_id || !code) throw fail('that GitHub connection attempt expired; start it again');
      const data = await tokenCall({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: pending.verifier });
      const res = await fetchImpl(`${api}/user`, { headers: { authorization: `Bearer ${data.access_token}`, accept: 'application/vnd.github+json', 'user-agent': 'dev.agents' }, signal: AbortSignal.timeout(20_000) });
      const me = await res.json().catch(() => ({}));
      if (!res.ok || !me.id || !me.login) throw fail('GitHub did not say who you are', 502);
      const who = { githubId: String(me.id), login: String(me.login).slice(0, 80) };
      const out = { accountId: pending.account_id, login: who.login, next: pending.next };
      if (sessionAccountId === pending.account_id) {
        save(pending.account_id, data, who);
        return out;
      }
      for (const [k, v] of unconfirmed) if (v.expires < now()) unconfirmed.delete(k);
      const confirm = b64url(randomBytes(24));
      unconfirmed.set(confirm, { accountId: pending.account_id, data, who, expires: now() + 10 * 60_000 });
      return { ...out, confirm };
    },

    /** The person confirmed on our page: store the grant. */
    confirm(id) {
      const p = unconfirmed.get(String(id ?? ''));
      unconfirmed.delete(String(id ?? ''));
      if (!p || p.expires < now()) throw fail('that GitHub connection attempt expired; start it again');
      save(p.accountId, p.data, p.who);
      return { accountId: p.accountId, login: p.who.login };
    },

    status(accountId) {
      const c = db.github(accountId);
      return { configured: configured(), connected: Boolean(c), login: c?.login ?? null, connected_at: c?.created_at ?? null, updated_at: c?.updated_at ?? null, install_url: installUrl };
    },

    /** A working token for a run: { token, login }, or null when GitHub is not connected. Throws when it must be reconnected. */
    async tokenFor(accountId) {
      const conn = db.github(accountId);
      if (!conn || !kek) return null;
      const fresh = !conn.access_expires_at || conn.access_expires_at - now() > REFRESH_MARGIN_MS;
      const access = open(accountId, conn.access);
      if (fresh && access) return { token: access, login: conn.login };
      if (!clientId || !clientSecret) throw fail('GitHub connect is not set up on this server', 503);
      if (!refreshing.has(accountId)) {
        refreshing.set(
          accountId,
          refresh(accountId, conn).finally(() => refreshing.delete(accountId)),
        );
      }
      return { token: await refreshing.get(accountId), login: conn.login };
    },

    /** Forget the connection here and revoke the grant at GitHub (best effort). */
    async disconnect(accountId) {
      const conn = db.github(accountId);
      if (!conn) return false;
      const access = open(accountId, conn.access);
      db.dropGithub(accountId);
      if (access && clientId && clientSecret) {
        await fetchImpl(`${api}/applications/${clientId}/grant`, {
          method: 'DELETE',
          headers: { authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'dev.agents' },
          body: JSON.stringify({ access_token: access }),
          signal: AbortSignal.timeout(15_000),
        }).catch(() => {});
      }
      return true;
    },
  };
}
