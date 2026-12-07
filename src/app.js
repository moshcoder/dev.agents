// HTTP surface: pages, JSON API, MCP, webhooks, the c0mpute hosting publish
// queue, built-app previews and the CoinPay webhook.
import { Hono } from 'hono';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { Webhooks, sqliteStore, webhooksApi } from '@profullstack/webhooks';
import { verifyWebhook } from '@profullstack/coinpay-onboard';
import { COOKIE, safeNext } from './auth.js';
import { unwrapKey } from './ai.js';
import { handleMcp, TOOL_NAMES } from './mcp.js';
import * as pages from './pages.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const EVENT_TYPES = ['run.completed', 'pr.opened', 'finding.created'];

const read = (p) => readFileSync(p, 'utf8');
const ASSETS = {
  '/css/profullstack.css': () => [read(require.resolve('@profullstack/css/css')), 'text/css'],
  '/css/tokens.css': () => [read(require.resolve('@profullstack/css/tokens')), 'text/css'],
  '/css/platform.css': () => [read(require.resolve('@profullstack/css/platform')), 'text/css'],
  '/css/widgets.css': () => [read(require.resolve('@profullstack/css/widgets')), 'text/css'],
  '/css/modern.css': () => [read(require.resolve('@profullstack/modern-css/modern.css')), 'text/css'],
  '/css/functions.css': () => [read(require.resolve('@profullstack/modern-css/functions.css')), 'text/css'],
  '/app.css': () => [read(path.join(ROOT, 'public/app.css')), 'text/css'],
  '/app.js': () => [read(path.join(ROOT, 'public/app.js')), 'text/javascript'],
  '/sw.js': () => [read(path.join(ROOT, 'public/sw.js')), 'text/javascript'],
  '/manifest.webmanifest': () => [read(path.join(ROOT, 'public/manifest.webmanifest')), 'application/manifest+json'],
  '/icon.svg': () => [read(path.join(ROOT, 'public/icon.svg')), 'image/svg+xml'],
};

// Built apps run in a sandbox with an opaque origin, so they can never read this
// site's cookies. localStorage throws there; give them an in-memory one instead.
const STORAGE_SHIM = `<script>(()=>{try{window.localStorage.getItem('x')}catch(e){const m=new Map();const s={getItem:k=>m.has(String(k))?m.get(String(k)):null,setItem:(k,v)=>{m.set(String(k),String(v))},removeItem:k=>{m.delete(String(k))},clear:()=>m.clear(),key:i=>[...m.keys()][i]??null,get length(){return m.size}};try{Object.defineProperty(window,'localStorage',{value:s,configurable:true})}catch(_){}}})()</script>`;

const hostOf = (u) => {
  try {
    return new URL(u).host;
  } catch {
    return '';
  }
};

const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

export function createHooks(db, publicUrl) {
  return new Webhooks({ store: sqliteStore(db.raw), source: publicUrl, eventTypes: EVENT_TYPES });
}

export function createApp({ db, auth, github, runner, library, hooks, publicUrl, kek, env = process.env, log = console.log }) {
  const app = new Hono();
  const assetCache = new Map();
  // The pit.world relay maps Origin back to the Moshpit name (https://dev.agents),
  // so both the relay host and the name count as this site.
  const hosts = new Set([new URL(publicUrl).host, ...String(env.SITE_HOSTS || 'dev.agents').split(',').map((h) => h.trim()).filter(Boolean)]);

  const who = (c) => auth.accountFor(c.req.raw);
  const html = (c, body, status = 200) => c.html(body, status);
  const gh = (account) => (account && github ? github.status(account.id) : null);
  const view = (r) => {
    const b = r.kind === 'build' ? db.buildForRun(r.id) : null;
    const output = r.output && b ? { ...r.output, hosting: { status: b.publish_status, site_id: b.site_id, url: b.hosting_url, note: b.publish_note } } : r.output;
    return { id: r.id, kind: r.kind, status: r.status, title: r.title, error: r.error, created_at: r.created_at, updated_at: r.updated_at, output, journal: r.journal, findings: r.kind === 'secure' ? db.findings(r.id) : undefined, url: `${publicUrl}/runs/${r.id}` };
  };

  app.use('*', async (c, next) => {
    // Cookie-authenticated writes must come from our own pages.
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !c.req.path.startsWith('/mcp') && !c.req.path.startsWith('/hooks/') && !c.req.path.startsWith('/api/internal/')) {
      const bearer = /^Bearer\s/i.test(c.req.header('authorization') || '');
      if (!bearer) {
        const origin = c.req.header('origin');
        const site = c.req.header('sec-fetch-site');
        const ok = (origin && hosts.has(hostOf(origin))) || site === 'same-origin' || (!origin && !site && env.NODE_ENV !== 'production');
        if (!ok && c.req.path !== '/auth/signout') return c.json({ error: 'cross-site request refused' }, 403);
      }
    }
    await next();
    if (!c.req.path.startsWith('/p/')) {
      c.header('x-content-type-options', 'nosniff');
      c.header('referrer-policy', 'strict-origin-when-cross-origin');
      if (!c.res.headers.get('content-security-policy')) c.header('content-security-policy', "default-src 'self'; img-src 'self' data: https:; style-src 'self' 'unsafe-inline' https://pit.world; script-src 'self'; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self' https://c0mpute.com; frame-ancestors 'self'");
    }
    if (c.req.path.startsWith('/api/') || c.req.path === '/mcp') {
      c.header('access-control-allow-origin', '*');
      c.header('access-control-allow-headers', 'content-type, authorization, mcp-session-id, mcp-protocol-version');
      c.header('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    }
  });

  for (const [p, load] of Object.entries(ASSETS)) {
    app.get(p, (c) => {
      if (!assetCache.has(p)) assetCache.set(p, load());
      const [body, type] = assetCache.get(p);
      return c.body(body, 200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'public, max-age=3600' });
    });
  }

  app.get('/health', (c) => c.json({ ok: true }));
  app.get('/robots.txt', (c) => c.text('User-agent: *\nAllow: /\nDisallow: /p/\nSitemap: https://dev.agents.pit.world/sitemap.xml\n'));
  app.get('/sitemap.xml', (c) =>
    c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/build', '/code', '/secure', '/agents', '/docs', '/signin'].map((p) => `<url><loc>https://dev.agents.pit.world${p}</loc></url>`).join('')}</urlset>`, 200, { 'content-type': 'application/xml' }),
  );
  app.get('/llms.txt', (c) =>
    c.text(`# dev.agents\n\n> Agentic software toolchain on the c0mpute network: Build (prompt to deployed app), Code (planner + parallel coder agents to a PR), Secure (ThreatCrush scan, fix agent, PR), Agents library.\n\n- API docs: ${publicUrl}/docs\n- MCP (streamable HTTP): ${publicUrl}/mcp  tools: ${TOOL_NAMES.join(', ')}\n- CLI: npm i -g @profullstack/devagents\n- Library search (no key): ${publicUrl}/api/v1/agents?q=security\n`),
  );
  app.get('/.well-known/openwebring.json', (c) => c.json({ ring: 'profullstack', site: `${publicUrl}/`, previous: 'https://rssamplifier.com/ring/profullstack/previous', next: 'https://rssamplifier.com/ring/profullstack/next' }));

  // ── pages ────────────────────────────────────────────────────────────────
  app.get('/', (c) => html(c, pages.landing({ account: who(c).account, stats: { library: `${(1886 + library.vendoredCount).toLocaleString('en-US')}`, freePerDay: runner.freePerDay } })));
  app.get('/signin', (c) => html(c, pages.signinPage({ configured: auth.configured(), next: c.req.query('next'), error: c.req.query('error') })));
  app.get('/auth/start', (c) => {
    if (!auth.configured()) return c.redirect('/signin?error=not+configured');
    return c.redirect(auth.start(c.req.query('next')));
  });
  app.get('/auth/callback', async (c) => {
    if (c.req.query('error')) return c.redirect(`/signin?error=${encodeURIComponent(c.req.query('error_description') || c.req.query('error'))}`);
    try {
      const { session, next } = await auth.finish(c.req.query('code'), c.req.query('state'));
      c.header('set-cookie', `${COOKIE}=${session}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}`);
      return c.redirect(safeNext(next));
    } catch (e) {
      return c.redirect(`/signin?error=${encodeURIComponent(e.message)}`);
    }
  });
  app.post('/auth/signout', (c) => {
    const w = who(c);
    if (w.session) db.dropSession(w.session);
    c.header('set-cookie', `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`);
    return c.redirect('/');
  });

  app.get('/build', (c) => html(c, pages.buildPage({ account: who(c).account, agent: c.req.query('agent') })));
  app.get('/code', (c) => html(c, pages.codePage({ account: who(c).account, agent: c.req.query('agent'), github: gh(who(c).account) })));
  app.get('/secure', (c) => html(c, pages.securePage({ account: who(c).account, github: gh(who(c).account) })));
  app.get('/docs', (c) => html(c, pages.docsPage({ account: who(c).account })));
  app.get('/agents', async (c) => {
    const q = c.req.query('q') ?? '';
    const kind = ['agent', 'skill', 'command'].includes(c.req.query('kind')) ? c.req.query('kind') : 'all';
    const result = await library.search(q || 'code review', { kind, limit: 30 });
    return html(c, pages.agentsPage({ account: who(c).account, q, kind, result }));
  });
  app.get('/agents/item', async (c) => {
    const item = await library.load(String(c.req.query('id') ?? '')).catch(() => null);
    return item ? html(c, pages.agentItemPage({ account: who(c).account, item })) : html(c, pages.notFound(who(c).account), 404);
  });
  app.get('/runs', (c) => {
    const { account } = who(c);
    if (!account) return c.redirect('/signin?next=/runs');
    return html(c, pages.runsPage({ account, runs: db.runs(account.id) }));
  });
  app.get('/runs/:id', (c) => {
    const { account } = who(c);
    if (!account) return c.redirect(`/signin?next=/runs/${encodeURIComponent(c.req.param('id'))}`);
    const r = db.run(c.req.param('id'));
    if (!r || r.account_id !== account.id) return html(c, pages.notFound(account), 404);
    return html(c, pages.runPage({ account, run: r }));
  });
  app.get('/account', async (c) => {
    const { account } = who(c);
    if (!account) return c.redirect('/signin?next=/account');
    const balance = await auth.balance(unwrapKey(kek, account.id, account.c0mpute_key));
    const hooksList = await hooks.listEndpoints(account.id).catch(() => []);
    return html(c, pages.accountPage({ account, balance, tokens: db.tokens(account.id), newToken: null, freeLeft: Math.max(0, runner.freePerDay - db.houseRunsToday(account.id)), freePerDay: runner.freePerDay, topUp: `${auth.origin}/checkout`, hooks: Array.isArray(hooksList) ? hooksList : [], github: gh(account), notice: c.req.query('github') === 'connected' ? 'GitHub connected.' : null }));
  });
  app.post('/account/tokens', async (c) => {
    const { account } = who(c);
    if (!account) return c.redirect('/signin?next=/account');
    const form = await c.req.parseBody();
    const token = db.createToken(account.id, String(form.label || 'api'));
    const balance = await auth.balance(unwrapKey(kek, account.id, account.c0mpute_key));
    return html(c, pages.accountPage({ account, balance, tokens: db.tokens(account.id), newToken: token, freeLeft: Math.max(0, runner.freePerDay - db.houseRunsToday(account.id)), freePerDay: runner.freePerDay, topUp: `${auth.origin}/checkout`, hooks: await hooks.listEndpoints(account.id).catch(() => []), github: gh(account) }));
  });
  app.post('/account/tokens/revoke', async (c) => {
    const { account } = who(c);
    if (account) db.revokeToken(account.id, String((await c.req.parseBody()).prefix || ''));
    return c.redirect('/account');
  });

  // ── Connect GitHub (authorization code + PKCE; the same flow from the web and the CLI) ──
  app.get('/connect/github', (c) => {
    const { account } = who(c);
    const next = safeNext(c.req.query('next') || '/account?github=connected');
    if (!account) return c.redirect(`/signin?next=${encodeURIComponent(`/connect/github?next=${encodeURIComponent(next)}`)}`);
    if (!github?.configured()) return html(c, pages.noticePage({ account, title: 'Connect GitHub', tone: 'danger', message: 'GitHub connect is not set up on this server yet.' }), 503);
    return c.redirect(github.start({ accountId: account.id, next }));
  });
  // One-time setup of the GitHub App behind Connect GitHub (GitHub's app-manifest flow).
  // The link carries a token derived from the KEK; an org owner opens it, clicks Create on
  // GitHub, and the App's OAuth client comes back here and is stored wrapped with the KEK.
  app.get('/setup/github', (c) => {
    const { account } = who(c);
    if (!github?.setupOk(c.req.query('t'))) return html(c, pages.notFound(account), 404);
    if (github.configured()) return html(c, pages.noticePage({ account, title: 'GitHub App', message: 'The GitHub App is already set up. Connect GitHub is live.' }));
    try {
      const s = github.setupStart(c.req.query('owner'));
      c.header('content-security-policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://pit.world; img-src 'self' data: https:; script-src 'self'; base-uri 'none'; form-action https://github.com; frame-ancestors 'none'");
      c.header('cache-control', 'no-store');
      c.header('referrer-policy', 'no-referrer');
      return html(c, pages.githubSetupPage({ account, ...s }));
    } catch (e) {
      return html(c, pages.noticePage({ account, title: 'GitHub App', tone: 'danger', message: e.message }), e.status || 400);
    }
  });
  app.get('/setup/github/callback', async (c) => {
    const { account } = who(c);
    try {
      const done = await github.setupFinish(c.req.query('code'), c.req.query('state'));
      log(`github app set up: ${done.slug} (owner ${done.owner})`);
      return html(c, pages.noticePage({ account, title: 'GitHub App created', message: `${done.name} now belongs to ${done.owner}. Connect GitHub is live on this site: nothing else to do.` }));
    } catch (e) {
      return html(c, pages.noticePage({ account, title: 'GitHub App', tone: 'danger', message: e.message }), e.status || 400);
    }
  });
  app.get('/api/internal/github-app', (c) => {
    const m = (c.req.header('authorization') || '').match(/^Bearer\s+(\S+)$/);
    if (!github?.exportOk(m?.[1])) return c.json({ error: 'unauthorized' }, 401);
    const out = github.exportClient();
    c.header('cache-control', 'no-store');
    return out ? c.json(out) : c.json({ error: 'not set up' }, 404);
  });
  app.post('/account/github/disconnect', async (c) => {
    const { account } = who(c);
    if (account && github) await github.disconnect(account.id);
    return c.redirect('/account');
  });
  app.post('/api/v1/github/oauth/start', (c) => {
    const { account } = who(c);
    if (!account) return c.json({ error: 'sign in, or send Authorization: Bearer dak_... (create a token at /account)' }, 401);
    if (!github?.configured()) return c.json({ error: 'GitHub connect is not set up on this server' }, 503);
    return c.json({ authorize_url: github.start({ accountId: account.id }), started_at: Date.now(), expires_in: 900, poll: `${publicUrl}/api/v1/github` });
  });
  app.get('/api/v1/github/oauth/callback', async (c) => {
    const { account } = who(c);
    const refused = c.req.query('error');
    if (refused) return html(c, pages.noticePage({ account, title: 'Connect GitHub', tone: 'danger', message: `GitHub did not connect: ${c.req.query('error_description') || refused}` }), 400);
    // GitHub also lands here after the app is installed on more repositories (no code to exchange).
    if (!c.req.query('code') && c.req.query('installation_id')) return c.redirect('/account?github=connected');
    try {
      const done = await github.finish(c.req.query('code'), c.req.query('state'), { sessionAccountId: account?.id ?? null });
      // Not signed in here as the account that started this (the CLI flow, or a link from
      // someone else): name that account and ask before anything is stored.
      if (done.confirm) return html(c, pages.githubConfirmPage({ account, login: done.login, target: db.account(done.accountId)?.name ?? 'unknown', confirm: done.confirm }));
      return c.redirect(safeNext(done.next || '/account?github=connected'));
    } catch (e) {
      return html(c, pages.noticePage({ account, title: 'Connect GitHub', tone: 'danger', message: e.message }), e.status || 400);
    }
  });
  app.post('/api/v1/github/oauth/confirm', async (c) => {
    const { account } = who(c);
    try {
      const done = github.confirm((await c.req.parseBody()).confirm);
      return html(c, pages.githubConnectedPage({ account, login: done.login, installUrl: github.installUrl }));
    } catch (e) {
      return html(c, pages.noticePage({ account, title: 'Connect GitHub', tone: 'danger', message: e.message }), e.status || 400);
    }
  });
  app.get('/api/v1/github', (c) => {
    const { account } = who(c);
    if (!account) return c.json({ error: 'sign in, or send Authorization: Bearer dak_... (create a token at /account)' }, 401);
    return c.json(github ? github.status(account.id) : { configured: false, connected: false });
  });
  app.delete('/api/v1/github', async (c) => {
    const { account } = who(c);
    if (!account) return c.json({ error: 'sign in, or send Authorization: Bearer dak_... (create a token at /account)' }, 401);
    return c.json({ disconnected: github ? await github.disconnect(account.id) : false });
  });

  // Built apps: served from this c0mpute App at once (sandboxed), then also from c0mpute hosting.
  app.get('/p/:id{[A-Za-z0-9_-]+}', (c) => c.redirect(`/p/${c.req.param('id')}/`, 301));
  app.get('/p/:id{[A-Za-z0-9_-]+}/*', (c) => {
    const b = db.build(c.req.param('id'));
    const rest = c.req.path.split('/').slice(3).join('/') || 'index.html';
    const body = b?.files?.[rest];
    if (!body) return c.text('not found', 404);
    const out = rest === 'index.html' ? body.replace(/<head([^>]*)>/i, (m) => `${m}${STORAGE_SHIM}`) : body;
    return c.body(out, 200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads; default-src 'self' 'unsafe-inline' data: blob: https://cdn.jsdelivr.net https://unpkg.com https://fonts.googleapis.com https://fonts.gstatic.com; connect-src https:",
      'x-robots-tag': 'noindex',
      'cache-control': 'no-store',
    });
  });

  // ── JSON API ─────────────────────────────────────────────────────────────
  const apiAccount = (c) => {
    const { account } = who(c);
    return account;
  };
  const unauthorized = (c) => c.json({ error: 'sign in, or send Authorization: Bearer dak_... (create a token at /account)' }, 401);

  app.get('/api/v1', (c) => c.json({ name: 'dev.agents', docs: `${publicUrl}/docs`, mcp: `${publicUrl}/mcp`, mcp_tools: TOOL_NAMES, events: EVENT_TYPES }));
  app.get('/api/v1/me', async (c) => {
    const a = apiAccount(c);
    if (!a) return unauthorized(c);
    return c.json({ id: a.id, name: a.name, balance_usd: await auth.balance(unwrapKey(kek, a.id, a.c0mpute_key)), free_runs_left_today: Math.max(0, runner.freePerDay - db.houseRunsToday(a.id)), top_up_url: `${auth.origin}/checkout` });
  });
  app.get('/api/v1/agents', async (c) => {
    const kind = ['agent', 'skill', 'command'].includes(c.req.query('kind')) ? c.req.query('kind') : 'all';
    return c.json(await library.search(c.req.query('q') ?? '', { kind, limit: Number(c.req.query('limit')) || 20 }));
  });
  app.get('/api/v1/agents/:id', async (c) => {
    const item = await library.load(c.req.param('id')).catch(() => null);
    return item ? c.json(item) : c.json({ error: 'not found' }, 404);
  });

  const startRun = (kind, validate) => async (c) => {
    const a = apiAccount(c);
    if (!a) return unauthorized(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object') return c.json({ error: 'JSON body required' }, 400);
    const err = validate(body);
    if (err) return c.json({ error: err }, 400);
    const token = typeof body.token === 'string' && body.token.trim() ? body.token.trim() : undefined;
    const input = { ...body, token: undefined, needs_token: !!token };
    const title = kind === 'build' ? String(body.prompt).slice(0, 100) : kind === 'code' ? `${body.repo}: ${String(body.task).slice(0, 80)}` : `secure ${body.repo}`;
    const run = runner.start({ accountId: a.id, kind, title, input, token });
    return c.json({ run: { id: run.id, status: run.status, url: `${publicUrl}/runs/${run.id}` } }, 202);
  };
  const str = (v, min, max) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
  app.post('/api/v1/build', startRun('build', (b) => (!str(b.prompt, 4, 4000) ? 'prompt: 4 to 4000 characters' : null)));
  app.post('/api/v1/code', startRun('code', (b) => (!str(b.repo, 3, 200) ? 'repo: owner/name' : !str(b.task, 4, 6000) ? 'task: 4 to 6000 characters' : null)));
  app.post('/api/v1/secure', startRun('secure', (b) => (!str(b.repo, 3, 200) ? 'repo: owner/name' : null)));
  app.get('/api/v1/runs', (c) => {
    const a = apiAccount(c);
    return a ? c.json({ runs: db.runs(a.id) }) : unauthorized(c);
  });
  app.get('/api/v1/runs/:id', (c) => {
    const a = apiAccount(c);
    if (!a) return unauthorized(c);
    const r = db.run(c.req.param('id'));
    if (!r || r.account_id !== a.id) return c.json({ error: 'not found' }, 404);
    const v = view(r);
    if (v.output?.semgrep) v.output = { ...v.output, semgrep: `${publicUrl}/api/v1/runs/${r.id}/semgrep` };
    return c.json({ run: v });
  });
  app.get('/api/v1/runs/:id/semgrep', (c) => {
    const a = apiAccount(c);
    if (!a) return unauthorized(c);
    const r = db.run(c.req.param('id'));
    if (!r || r.account_id !== a.id || r.kind !== 'secure') return c.json({ error: 'not found' }, 404);
    return c.json(r.output?.semgrep ?? { results: [], errors: [] });
  });

  // Webhooks (Standard Webhooks + CloudEvents, @profullstack/webhooks).
  const hooksApi = webhooksApi(hooks, { basePath: '/api/v1/webhooks', owner: async (req) => auth.accountFor(req).account?.id ?? null });
  app.all('/api/v1/webhooks', async (c) => (await hooksApi(c.req.raw)) ?? c.json({ error: 'not found' }, 404));
  app.all('/api/v1/webhooks/*', async (c) => (await hooksApi(c.req.raw)) ?? c.json({ error: 'not found' }, 404));

  // ── MCP ──────────────────────────────────────────────────────────────────
  app.all('/mcp', async (c) => {
    if (c.req.method === 'OPTIONS') return c.body(null, 204);
    if (c.req.method === 'GET') {
      if ((c.req.header('accept') || '').includes('text/event-stream')) return c.body(null, 405, { allow: 'POST' });
      return c.json({ name: 'dev.agents', transport: 'streamable-http', endpoint: `${publicUrl}/mcp`, tools: TOOL_NAMES });
    }
    return handleMcp(c.req.raw, { account: who(c).account, library, runner, db, publicUrl, view });
  });

  // ── c0mpute hosting publish queue (a publisher node runs `devagents publisher`) ──
  const publisherOk = (c) => env.PUBLISHER_TOKEN && safeEq(c.req.header('authorization') || '', `Bearer ${env.PUBLISHER_TOKEN}`);
  app.post('/api/internal/publish/claim', (c) => {
    if (!publisherOk(c)) return c.json({ error: 'unauthorized' }, 401);
    const b = db.claimBuild();
    return b ? c.json({ build: { id: b.id, files: b.files } }) : c.body(null, 204);
  });
  app.post('/api/internal/publish/:id/result', async (c) => {
    if (!publisherOk(c)) return c.json({ error: 'unauthorized' }, 401);
    const body = await c.req.json().catch(() => ({}));
    db.finishBuild(c.req.param('id'), { ok: !!body.ok, siteId: body.site_id, url: body.url, note: body.note });
    log(`publish ${c.req.param('id')}: ${body.ok ? body.url : `failed ${body.note}`}`);
    return c.json({ ok: true });
  });

  // ── CoinPay (business "dev.agents") ───────────────────────────────────────
  app.post('/hooks/coinpay', async (c) => {
    const raw = await c.req.text();
    const secret = env.COINPAY_WEBHOOK_SECRET;
    if (!secret || !verifyWebhook(raw, c.req.header('x-coinpay-signature'), secret)) return c.json({ error: 'bad signature' }, 401);
    let evt = {};
    try {
      evt = JSON.parse(raw);
    } catch {
      /* logged raw */
    }
    db.recordCoinpay(String(evt.id || c.req.header('webhook-id') || Date.now()), evt.type ?? null, raw.slice(0, 20_000));
    return c.body(null, 204);
  });

  app.all('/api/*', (c) => c.json({ error: 'not found', docs: `${publicUrl}/docs` }, 404));
  app.notFound((c) => html(c, pages.notFound(who(c).account), 404));
  app.onError((e, c) => {
    log(`error ${c.req.method} ${c.req.path}: ${e.stack || e}`);
    return c.json({ error: 'something went wrong' }, 500);
  });
  return { app, hooks };
}
