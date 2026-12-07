import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { openDb } from '../src/db.js';
import { createGithub } from '../src/github-oauth.js';
import { createAuth } from '../src/auth.js';
import { createApp, createHooks } from '../src/app.js';
import { scrub } from '../src/github.js';

const PUBLIC = 'https://dev.agents.test';
const ENV = { GITHUB_CLIENT_ID: 'Iv1.test', GITHUB_CLIENT_SECRET: 'shh', GITHUB_APP_SLUG: 'dev-agents', C0MPUTE_OAUTH_CLIENT_ID: 'c0c_x', NODE_ENV: 'test' };

// A fake GitHub: remembers the PKCE challenge per code, rotates refresh tokens.
function fakeGithub() {
  const g = { calls: [], challenges: new Map(), refresh: 'ghr_first0000000000000000', n: 0, revoked: 0 };
  g.fetch = async (url, init = {}) => {
    const u = new URL(url);
    g.calls.push(`${init.method || 'GET'} ${u.pathname}`);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/login/oauth/access_token') {
      const p = new URLSearchParams(init.body);
      if (p.get('client_secret') !== 'shh') return json({ error: 'incorrect_client_credentials' });
      if (p.get('grant_type') === 'refresh_token') {
        if (p.get('refresh_token') !== g.refresh) return json({ error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' });
        g.refresh = `ghr_rotated${++g.n}00000000000000`;
        return json({ access_token: `ghu_refreshed${g.n}000000000000`, expires_in: 28800, refresh_token: g.refresh, refresh_token_expires_in: 15897600 });
      }
      const challenge = g.challenges.get(p.get('code'));
      const ok = challenge && createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === challenge;
      if (!ok) return json({ error: 'bad_verification_code' });
      return json({ access_token: 'ghu_first00000000000000000', expires_in: 28800, refresh_token: g.refresh, refresh_token_expires_in: 15897600 });
    }
    if (u.pathname === '/user') return json({ id: 42, login: 'octo' });
    if (u.pathname.endsWith('/grant')) {
      g.revoked++;
      return new Response(null, { status: 204 });
    }
    return json({}, 404);
  };
  /** Play the browser: follow the authorize URL, hand back the callback query. */
  g.approve = (authorizeUrl) => {
    const a = new URL(authorizeUrl);
    assert.equal(a.origin + a.pathname, 'https://github.com/login/oauth/authorize');
    assert.equal(a.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(a.searchParams.get('redirect_uri'), `${PUBLIC}/api/v1/github/oauth/callback`);
    const code = `code_${randomBytes(4).toString('hex')}`;
    g.challenges.set(code, a.searchParams.get('code_challenge'));
    return { code, state: a.searchParams.get('state') };
  };
  return g;
}

function setup() {
  const db = openDb(':memory:');
  const kek = randomBytes(32);
  const gh = fakeGithub();
  let clock = Date.now();
  const github = createGithub({ db, env: ENV, kek, publicUrl: PUBLIC, fetchImpl: gh.fetch, now: () => clock });
  const account = db.upsertAccount({ c0mputeId: 'c0-1', name: 'Ada' });
  return { db, kek, gh, github, account, tick: (ms) => (clock += ms) };
}

test('connect: PKCE code exchange stores wrapped tokens bound to the account in the state', async () => {
  const { db, gh, github, account } = setup();
  const { code, state } = gh.approve(github.start({ accountId: account.id, next: '/code?agent=nichedb%3A1' }));
  const done = await github.finish(code, state, { sessionAccountId: account.id });
  assert.deepEqual(done, { accountId: account.id, login: 'octo', next: '/code?agent=nichedb%3A1' });
  const row = db.github(account.id);
  assert.equal(row.login, 'octo');
  assert.ok(!row.access.includes('ghu_') && !row.refresh.includes('ghr_'), 'tokens are encrypted at rest');
  assert.deepEqual(await github.tokenFor(account.id), { token: 'ghu_first00000000000000000', login: 'octo' });
  assert.equal(github.status(account.id).connected, true);
  // the state is single use
  await assert.rejects(github.finish(code, state), /expired/);
});

test('connect: a wrong verifier, a foreign state and a sign-in state are all refused', async () => {
  const { db, gh, github, account } = setup();
  const { state } = gh.approve(github.start({ accountId: account.id }));
  await assert.rejects(github.finish('code_never_issued', state), /bad_verification_code/);
  await assert.rejects(github.finish('x', 'no-such-state'), /expired/);
  // a GitHub state cannot finish a c0mpute sign-in, and the other way round
  const auth = createAuth({ db, env: ENV, kek: randomBytes(32), publicUrl: PUBLIC, fetchImpl: async () => assert.fail('must not reach c0mpute') });
  const ghState = new URL(github.start({ accountId: account.id })).searchParams.get('state');
  await assert.rejects(auth.finish('c', ghState), /expired/);
  const signinState = new URL(auth.start('/')).searchParams.get('state');
  await assert.rejects(github.finish('c', signinState), /expired/);
  assert.equal(db.github(account.id), null);
});

test('refresh: an expiring token is refreshed once, the refresh token rotates, a dead one disconnects', async () => {
  const { db, gh, github, account, tick } = setup();
  const { code, state } = gh.approve(github.start({ accountId: account.id }));
  await github.finish(code, state, { sessionAccountId: account.id });
  tick(7.8 * 3600_000); // under 30 minutes left
  const [a, b] = await Promise.all([github.tokenFor(account.id), github.tokenFor(account.id)]);
  assert.equal(a.token, 'ghu_refreshed1000000000000');
  assert.equal(b.token, a.token, 'concurrent runs share one refresh (the refresh token is single use)');
  assert.equal(gh.calls.filter((c) => c === 'POST /login/oauth/access_token').length, 2);
  assert.equal((await github.tokenFor(account.id)).token, a.token, 'no refresh while fresh');
  // GitHub revokes the grant: the next refresh fails for good and the connection is dropped
  gh.refresh = 'ghr_revoked';
  tick(8 * 3600_000);
  await assert.rejects(github.tokenFor(account.id), /connect GitHub again/);
  assert.equal(db.github(account.id), null);
  assert.equal(await github.tokenFor(account.id), null);
});

test('disconnect revokes the grant and forgets the tokens', async () => {
  const { db, gh, github, account } = setup();
  const { code, state } = gh.approve(github.start({ accountId: account.id }));
  await github.finish(code, state, { sessionAccountId: account.id });
  assert.equal(await github.disconnect(account.id), true);
  assert.equal(gh.revoked, 1);
  assert.equal(db.github(account.id), null);
  assert.equal(await github.disconnect(account.id), false);
});

test('http: CLI flow (token starts it, a browser with no session finishes it) and the pages', async () => {
  const { db, kek, gh, github, account } = setup();
  const auth = createAuth({ db, env: ENV, kek, publicUrl: PUBLIC });
  const runner = { freePerDay: 5, start: () => assert.fail('no runs here') };
  const { app } = createApp({ db, auth, github, runner, library: { vendoredCount: 0 }, hooks: createHooks(db, PUBLIC), publicUrl: PUBLIC, kek, env: ENV, log: () => {} });
  const dak = db.createToken(account.id, 'cli');
  const bearer = { authorization: `Bearer ${dak}` };
  const cookie = { cookie: `da_session=${db.createSession(account.id)}` };

  assert.equal((await app.request('/api/v1/github')).status, 401);
  assert.equal((await app.request('/api/v1/github/oauth/start', { method: 'POST' })).status, 401);
  assert.deepEqual(await (await app.request('/api/v1/github', { headers: bearer })).json(), { configured: true, connected: false, login: null, connected_at: null, updated_at: null, install_url: 'https://github.com/apps/dev-agents/installations/new' });

  // the form offers Connect GitHub and has no token field any more
  const before = await (await app.request('/code?agent=nichedb%3A156700803', { headers: cookie })).text();
  assert.match(before, /href="\/connect\/github\?next=%2Fcode%3Fagent%3Dnichedb%253A156700803"/);
  assert.doesNotMatch(before, /name="token"|github_pat_/);

  const s = await (await app.request('/api/v1/github/oauth/start', { method: 'POST', headers: bearer })).json();
  const { code, state } = gh.approve(s.authorize_url);
  // the browser is not signed in as Ada: nothing is stored until the confirm page is submitted
  const cb = await app.request(`/api/v1/github/oauth/callback?code=${code}&state=${state}`);
  assert.equal(cb.status, 200);
  const page = await cb.text();
  assert.match(page, /<strong>@octo<\/strong> is about to be connected to the dev.agents account <strong>Ada<\/strong>/);
  assert.equal(db.github(account.id), null);
  const confirm = page.match(/name="confirm" value="([^"]+)"/)[1];
  const form = (v) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC }, body: `confirm=${v}` });
  assert.equal((await app.request('/api/v1/github/oauth/confirm', form('nope'))).status, 400);
  const ok = await app.request('/api/v1/github/oauth/confirm', form(confirm));
  assert.match(await ok.text(), /Connected as <strong>@octo<\/strong>/);
  assert.equal((await app.request('/api/v1/github/oauth/confirm', form(confirm))).status, 400, 'single use');
  const st = await (await app.request('/api/v1/github', { headers: bearer })).json();
  assert.equal(st.connected, true);
  assert.equal(st.login, 'octo');
  assert.ok(st.updated_at >= s.started_at);

  const after = await (await app.request('/code', { headers: cookie })).text();
  assert.match(after, /GitHub connected as <strong>@octo<\/strong>/);
  assert.match(await (await app.request('/account', { headers: cookie })).text(), /action="\/account\/github\/disconnect"/);

  // web flow: signed-in browser goes to GitHub and comes back to the page it left
  const go = await app.request('/connect/github?next=/secure', { headers: cookie });
  assert.equal(go.status, 302);
  const web = gh.approve(go.headers.get('location'));
  const back = await app.request(`/api/v1/github/oauth/callback?code=${web.code}&state=${web.state}`, { headers: cookie });
  assert.equal(back.status, 302);
  assert.equal(back.headers.get('location'), '/secure');
  // signed out: sign in first, then come back to connect
  assert.equal((await app.request('/connect/github?next=/code')).headers.get('location'), '/signin?next=%2Fconnect%2Fgithub%3Fnext%3D%252Fcode');

  assert.deepEqual(await (await app.request('/api/v1/github', { method: 'DELETE', headers: bearer })).json(), { disconnected: true });
  assert.equal((await (await app.request('/api/v1/github', { headers: bearer })).json()).connected, false);
});

test('GitHub App user and refresh tokens are scrubbed from journals', () => {
  assert.equal(scrub('push with ghu_abcdefgh12345678 and ghr_abcdefgh12345678'), 'push with ghu_*** and ghr_***');
});

test('setup: the manifest flow creates the App client once, wrapped at rest, for an allowed owner only', async () => {
  const db = openDb(':memory:');
  const kek = randomBytes(32);
  const account = db.upsertAccount({ c0mputeId: 'c0-1', name: 'Ada' });
  let owner = 'moshcoder';
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.pathname === '/app-manifests/good/conversions' && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 7, slug: 'dev-agents-pit-world', name: 'dev.agents (pit.world)', client_id: 'Iv23made', client_secret: 'made-secret', pem: 'PRIVATE', webhook_secret: 'w', owner: { login: owner }, html_url: 'https://github.com/apps/dev-agents-pit-world' }), { status: 201 });
    }
    return new Response('{"message":"Not Found"}', { status: 404 });
  };
  const env = { NODE_ENV: 'test' }; // no GITHUB_CLIENT_ID: not set up yet
  const github = createGithub({ db, env, kek, publicUrl: PUBLIC, fetchImpl });
  const auth = createAuth({ db, env, kek, publicUrl: PUBLIC });
  const { app } = createApp({ db, auth, github, runner: { freePerDay: 5 }, library: { vendoredCount: 0 }, hooks: createHooks(db, PUBLIC), publicUrl: PUBLIC, kek, env, log: () => {} });
  const cookie = { cookie: `da_session=${db.createSession(account.id)}` };
  assert.equal(github.configured(), false);
  assert.match(await (await app.request('/code', { headers: cookie })).text(), /GitHub connect is not set up/);

  // the setup page exists only for the holder of the token
  assert.equal((await app.request('/setup/github')).status, 404);
  assert.equal((await app.request('/setup/github?t=wrong')).status, 404);
  assert.equal((await app.request(`/setup/github?t=${github.setupToken()}&owner=evil`)).status, 400);
  const res = await app.request(`/setup/github?t=${github.setupToken()}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /form-action https:\/\/github\.com/);
  const page = await res.text();
  const action = new URL(page.match(/<form method="post" action="([^"]+)"/)[1].replace(/&amp;/g, '&'));
  assert.equal(action.origin + action.pathname, 'https://github.com/organizations/moshcoder/settings/apps/new');
  const manifest = JSON.parse(page.match(/name="manifest" value="([^"]+)"/)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  assert.deepEqual(manifest.default_permissions, { contents: 'write', pull_requests: 'write', metadata: 'read' });
  assert.deepEqual(manifest.callback_urls, [`${PUBLIC}/api/v1/github/oauth/callback`]);
  assert.equal(manifest.redirect_url, `${PUBLIC}/setup/github/callback`);
  const state = action.searchParams.get('state');

  assert.equal((await app.request('/setup/github/callback?code=good&state=forged')).status, 400);
  // an App created under someone else's account is refused
  owner = 'mallory';
  assert.equal((await app.request(`/setup/github/callback?code=good&state=${state}`)).status, 400);
  assert.equal(github.configured(), false);
  owner = 'moshcoder';
  const again = new URL((await (await app.request(`/setup/github?t=${github.setupToken()}`)).text()).match(/action="([^"]+)"/)[1].replace(/&amp;/g, '&')).searchParams.get('state');
  const done = await app.request(`/setup/github/callback?code=good&state=${again}`);
  assert.equal(done.status, 200);
  assert.match(await done.text(), /Connect GitHub is live/);

  assert.equal(github.configured(), true);
  assert.equal(github.installUrl, 'https://github.com/apps/dev-agents-pit-world/installations/new');
  const stored = db.setting('github_app');
  assert.ok(!stored.includes('made-secret') && !stored.includes('PRIVATE'), 'the client secret is wrapped and the private key is not kept');
  assert.equal(new URL(github.start({ accountId: account.id })).searchParams.get('client_id'), 'Iv23made');
  assert.match(await (await app.request('/code', { headers: cookie })).text(), /href="\/connect\/github\?next=%2Fcode"/);
  // set up once: the link is dead afterwards, and the client can be read back only with the token
  assert.match(await (await app.request(`/setup/github?t=${github.setupToken()}`)).text(), /already set up/);
  assert.equal((await app.request('/api/internal/github-app')).status, 401);
  assert.equal((await app.request('/api/internal/github-app', { headers: { authorization: `Bearer ${github.setupToken()}` } })).status, 401, 'the token in the setup link cannot read the secret');
  assert.deepEqual(await (await app.request('/api/internal/github-app', { headers: { authorization: `Bearer ${github.exportToken()}` } })).json(), { client_id: 'Iv23made', client_secret: 'made-secret', slug: 'dev-agents-pit-world', source: 'setup' });
});
