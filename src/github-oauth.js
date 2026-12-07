// Connect GitHub (OAuth 2.1 style: authorization code + PKCE S256, started from
// the web or from `devagents connect github`). The client is a GitHub App, so:
// - access is limited to the repositories the person installs the app on
//   (Contents + Pull requests write), not their whole account;
// - the user token lasts 8 hours and comes with a refresh token that GitHub
//   rotates on every refresh. Both are stored AES-256-GCM wrapped with the KEK.
// Nobody pastes a token. A classic OAuth App (no refresh token) also works.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { wrapKey, unwrapKey } from './ai.js';
import { safeNext } from './auth.js';

const b64url = (b) => b.toString('base64url');
const REFRESH_MARGIN_MS = 30 * 60_000; // a run can take a while: refresh when under 30 min are left
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

export function createGithub({ db, env = process.env, kek, publicUrl, fetchImpl = fetch, now = () => Date.now() }) {
  const web = (env.GITHUB_WEB || 'https://github.com').replace(/\/+$/, '');
  const api = (env.GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
  const scope = env.GITHUB_OAUTH_SCOPE || ''; // only for a classic OAuth App; GitHub Apps ignore scopes
  const redirectUri = `${publicUrl}/api/v1/github/oauth/callback`;
  const refreshing = new Map(); // accountId -> promise: a refresh token is single use
  // Grants waiting for the person to confirm which dev.agents account gets them (memory only, 10 minutes).
  const unconfirmed = new Map();
  const owners = String(env.GITHUB_APP_OWNERS || 'moshcoder,profullstack,ralyodio').split(',').map((o) => o.trim().toLowerCase()).filter(Boolean);

  // The GitHub App's client: from the environment, or from the one-time setup
  // (GitHub's app-manifest flow), which stores it wrapped with the KEK in the database.
  let cached = { raw: undefined, app: null };
  function client() {
    if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) return { clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, slug: env.GITHUB_APP_SLUG || '' };
    const raw = kek ? db.setting('github_app') : null;
    if (raw !== cached.raw) {
      let app = null;
      try {
        app = raw ? JSON.parse(unwrapKey(kek, 'server', raw, 'github-app')) : null;
      } catch {
        /* unreadable: treated as not set up */
      }
      cached = { raw, app };
    }
    return cached.app ?? { clientId: '', clientSecret: '', slug: '' };
  }
  const configured = () => Boolean(kek && client().clientId && client().clientSecret);
  const installUrl = () => (client().slug ? `${web}/apps/${client().slug}/installations/new` : null);
  // Two tokens derived from the KEK: one opens the setup page (it travels in a link and is
  // useless once setup is done), the other reads the client back (never leaves the operator).
  const derive = (label) => (kek ? createHmac('sha256', kek).update(label).digest('base64url') : null);
  const same = (want, t) => {
    const a = Buffer.from(String(t ?? ''));
    return Boolean(want) && a.length === want.length && timingSafeEqual(a, Buffer.from(want));
  };
  const setupToken = () => derive('dev.agents github app setup');
  const setupOk = (t) => same(setupToken(), t);
  const exportToken = () => derive('dev.agents github app export');
  const exportOk = (t) => same(exportToken(), t);

  async function tokenCall(params) {
    const res = await fetchImpl(`${web}/login/oauth/access_token`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'dev.agents' },
      body: new URLSearchParams({ client_id: client().clientId, client_secret: client().clientSecret, ...params }).toString(),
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
    get installUrl() {
      return installUrl();
    },
    redirectUri,
    setupToken,
    setupOk,
    exportToken,
    exportOk,

    /** One-time setup, step 1: the manifest GitHub turns into an App, and where to post it. */
    setupStart(owner) {
      const org = String(owner || owners[0]).toLowerCase();
      if (!owners.includes(org)) throw fail('that GitHub owner is not allowed');
      const state = b64url(randomBytes(24));
      db.addPending(state, '-', org, { kind: 'github-setup' });
      const manifest = {
        name: env.GITHUB_APP_NAME || 'dev.agents (pit.world)',
        url: publicUrl,
        description: 'dev.agents runs a planner and parallel coder agents on your repository, and a ThreatCrush scan with a fix agent, then opens a pull request. Install it on the repositories you want pull requests on.',
        hook_attributes: { url: `${publicUrl}/hooks/github`, active: false },
        redirect_url: `${publicUrl}/setup/github/callback`,
        callback_urls: [redirectUri],
        setup_url: `${publicUrl}/code`,
        public: true,
        default_permissions: { contents: 'write', pull_requests: 'write', metadata: 'read' },
        default_events: [],
        request_oauth_on_install: false,
        setup_on_update: false,
      };
      // A personal account posts to /settings/apps/new, an organization to its own path.
      const action = org === 'ralyodio' ? `${web}/settings/apps/new?state=${state}` : `${web}/organizations/${org}/settings/apps/new?state=${state}`;
      return { action, manifest, owner: org };
    },

    /** One-time setup, step 2: GitHub sent the person back with a code; trade it for the App's client. */
    async setupFinish(code, state) {
      const pending = state ? db.takePending(state, 'github-setup') : null;
      if (!pending || !code) throw fail('that setup link expired; open it again');
      if (configured()) throw fail('the GitHub App is already set up', 409);
      const res = await fetchImpl(`${api}/app-manifests/${encodeURIComponent(code)}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'dev.agents' }, signal: AbortSignal.timeout(20_000) });
      const d = await res.json().catch(() => ({}));
      if (!res.ok || !d.client_id || !d.client_secret) throw fail(`GitHub did not create the App (${res.status}): ${d.message || ''}`.trim(), 502);
      const owner = String(d.owner?.login || '').toLowerCase();
      if (!owners.includes(owner)) throw fail(`the App was created under ${owner || 'an unknown owner'}, which is not allowed here`);
      // Only the OAuth client is kept. The App's private key and webhook secret are not used and not stored.
      db.setSetting('github_app', wrapKey(kek, 'server', JSON.stringify({ clientId: d.client_id, clientSecret: d.client_secret, slug: d.slug, appId: d.id, owner }), 'github-app'));
      return { slug: d.slug, name: d.name, owner, html_url: d.html_url };
    },

    /** For syncing the client to the vault: only the holder of the export token (derived from the KEK) can read it. */
    exportClient: () => (configured() ? { client_id: client().clientId, client_secret: client().clientSecret, slug: client().slug, source: env.GITHUB_CLIENT_ID ? 'env' : 'setup' } : null),

    /** The GitHub authorize URL for this account. `next` is where the browser goes afterwards (web), null for the CLI. */
    start({ accountId, next = null }) {
      if (!configured()) throw fail('GitHub connect is not set up on this server', 503);
      const state = b64url(randomBytes(24));
      const verifier = b64url(randomBytes(48));
      db.addPending(state, verifier, next == null ? null : safeNext(next), { accountId, kind: 'github' });
      const u = new URL(`${web}/login/oauth/authorize`);
      u.searchParams.set('client_id', client().clientId);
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
      return { configured: configured(), connected: Boolean(c), login: c?.login ?? null, connected_at: c?.created_at ?? null, updated_at: c?.updated_at ?? null, install_url: installUrl() };
    },

    /** A working token for a run: { token, login }, or null when GitHub is not connected. Throws when it must be reconnected. */
    async tokenFor(accountId) {
      const conn = db.github(accountId);
      if (!conn || !kek) return null;
      const fresh = !conn.access_expires_at || conn.access_expires_at - now() > REFRESH_MARGIN_MS;
      const access = open(accountId, conn.access);
      if (fresh && access) return { token: access, login: conn.login };
      if (!configured()) throw fail('GitHub connect is not set up on this server', 503);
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
      const { clientId, clientSecret } = client();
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
