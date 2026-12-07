#!/usr/bin/env node
// devagents: the dev.agents CLI. Zero dependencies (Node >= 20).
//   devagents login --token dak_...        save your API token
//   devagents agents search <q> | load <id>
//   devagents build "<prompt>" [--agent id] [--wait]
//   devagents connect github | github | disconnect github   GitHub over OAuth (PKCE), no pasted tokens
//   devagents code <owner/repo> "<task>" [--base b] [--agent id] [--wait]
//   devagents secure <owner/repo> [--max-fixes n] [--fix-severity high] [--wait]
//   devagents runs | run <id> [--follow]
//   devagents webhooks ls | add <url> [--events a,b] | rm <id> | test <id>
//   devagents mcp                           stdio MCP server (bridges to the hosted one)
//   devagents publisher                     publish queued builds to c0mpute hosting (node operators)
import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';

const VERSION = '0.2.0';
const CONF_DIR = path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'devagents');
const CONF = path.join(CONF_DIR, 'config.json');

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=', 2);
      if (v !== undefined) flags[k] = v;
      else if (argv[i + 1] && !argv[i + 1].startsWith('--')) flags[k] = argv[++i];
      else flags[k] = true;
    } else pos.push(a);
  }
  return { pos, flags };
}

const config = () => {
  try {
    return JSON.parse(readFileSync(CONF, 'utf8'));
  } catch {
    return {};
  }
};
const base = (f = {}) => String(f.url || process.env.DEVAGENTS_URL || config().url || 'https://dev.agents.pit.world').replace(/\/+$/, '');
const token = () => process.env.DEVAGENTS_TOKEN || config().token || '';

async function api(method, p, body, f = {}) {
  const headers = { accept: 'application/json' };
  if (token()) headers.authorization = `Bearer ${token()}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base(f)}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const die = (m) => {
  console.error(`devagents: ${m}`);
  process.exit(1);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function follow(id, f) {
  let shown = 0;
  let misses = 0;
  for (;;) {
    let run;
    try {
      ({ run } = await api('GET', `/api/v1/runs/${id}`, undefined, f));
      misses = 0;
    } catch (e) {
      // The c0mpute gateway answers 502 for a minute around a redeploy: keep polling.
      if (++misses > 20) throw e;
      await sleep(5000);
      continue;
    }
    if (run.journal.length > shown) {
      process.stderr.write(run.journal.slice(shown));
      shown = run.journal.length;
    }
    const hostingPending = run.output?.hosting && !['published', 'failed'].includes(run.output.hosting.status) && f['wait-hosting'];
    if ((run.status === 'done' || run.status === 'failed') && !hostingPending) {
      const o = run.output ? { ...run.output, diff: run.output.diff ? `(${run.output.diff.split('\n').length} lines)` : undefined } : null;
      out({ id: run.id, status: run.status, error: run.error ?? undefined, output: o, url: run.url });
      process.exit(run.status === 'done' ? 0 : 1);
    }
    await sleep(3000);
  }
}

function openBrowser(url) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]] : ['xdg-open', [url]];
  try {
    const p = spawn(cmd, args, { stdio: 'ignore', detached: true });
    p.on('error', () => {});
    p.unref();
  } catch {
    /* the URL is printed either way */
  }
}

// Connect GitHub: the server starts an authorization-code + PKCE flow bound to this
// account, the browser finishes it at GitHub, and we wait for the connection to appear.
async function connectGithub(f) {
  const before = await api('GET', '/api/v1/github', undefined, f);
  if (before.connected && !f.force) {
    out(`GitHub is already connected as @${before.login} (use --force to connect again).${before.install_url ? `\nChoose repositories: ${before.install_url}` : ''}`);
    return;
  }
  const s = await api('POST', '/api/v1/github/oauth/start', {}, f);
  console.error(`Open this URL to connect GitHub:\n\n  ${s.authorize_url}\n`);
  if (!f['no-open']) openBrowser(s.authorize_url);
  console.error('Waiting for GitHub (Ctrl-C to stop)...');
  const deadline = Date.now() + (s.expires_in || 900) * 1000;
  while (Date.now() < deadline) {
    await sleep(2500);
    const st = await api('GET', '/api/v1/github', undefined, f).catch(() => null);
    if (st?.connected && (!before.connected || st.login !== before.login || (st.updated_at ?? 0) >= s.started_at)) {
      out(`GitHub connected as @${st.login}.${st.install_url ? `\nPull requests open on the repositories dev.agents is installed on: ${st.install_url}` : ''}`);
      return;
    }
  }
  die('timed out waiting for GitHub; run `devagents connect github` again');
}

async function started(data, f) {
  if (f.wait || f.follow) return follow(data.run.id, f);
  out(data.run);
}

async function mcpBridge(f) {
  // Newline-delimited JSON-RPC on stdio <-> streamable HTTP (JSON responses) at /mcp.
  const rl = readline.createInterface({ input: process.stdin });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    try {
      const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
      if (token()) headers.authorization = `Bearer ${token()}`;
      const res = await fetch(`${base(f)}/mcp`, { method: 'POST', headers, body: JSON.stringify(msg) });
      const text = await res.text();
      if (text.trim() && msg.id !== undefined) process.stdout.write(`${text.trim()}\n`);
    } catch (e) {
      if (msg.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: e.message } })}\n`);
    }
  }
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let all = '';
    p.stdout.on('data', (d) => (all += d));
    p.stderr.on('data', (d) => {
      all += d;
      if (opts.echo) process.stderr.write(d);
    });
    p.on('close', (code) => resolve({ code, out: all }));
    p.on('error', (e) => resolve({ code: -1, out: String(e) }));
  });
}

async function publisher(f) {
  // For a node operator: claims builds from dev.agents and publishes each one with
  // `c0mpute hosting publish`, then reports the site id and URL back.
  const pubToken = process.env.DEVAGENTS_PUBLISHER_TOKEN || die('set DEVAGENTS_PUBLISHER_TOKEN');
  const gateway = String(f.gateway || process.env.C0MPUTE_GATEWAY || 'https://gateway.c0mpute.com').replace(/\/+$/, '');
  const c0 = f.c0mpute || process.env.C0MPUTE_BIN || 'c0mpute';
  const root = f.dir || path.join(process.env.XDG_DATA_HOME || path.join(homedir(), '.local', 'share'), 'devagents-publisher');
  mkdirSync(root, { recursive: true });
  const call = async (p, body) => {
    const res = await fetch(`${base(f)}${p}`, { method: 'POST', headers: { authorization: `Bearer ${pubToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
    if (res.status === 204) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  };
  console.error(`devagents publisher: ${base(f)} -> ${c0} hosting publish (gateway ${gateway})`);
  for (;;) {
    let claim = null;
    try {
      claim = await call('/api/internal/publish/claim');
    } catch (e) {
      console.error(`claim failed: ${e.message}`);
    }
    if (!claim?.build) {
      if (f.once) return;
      await sleep(Number(f.interval || 15) * 1000);
      continue;
    }
    const b = claim.build;
    const dir = path.join(root, b.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    for (const [name, body] of Object.entries(b.files)) {
      if (name.includes('..') || name.startsWith('/')) continue;
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), body);
    }
    const name = `da-${b.id.replace(/^b_/, '').toLowerCase().replace(/[^a-z0-9-]/g, '-')}`.slice(0, 63);
    console.error(`publishing ${b.id} as ${name}`);
    const r = await run(c0, ['hosting', 'publish', dir, '--name', name, '--wait-secs', String(f['wait-secs'] || 600)], { echo: true, env: { ...process.env, RUST_LOG: 'warn', NO_COLOR: '1' } });
    // Once c0mpute prints "published ... as site <id>" the site is served by every gateway;
    // waiting for three network copies can time out (or be killed) without undoing that.
    const site = r.out.match(/published \S+ .*?as site ([0-9a-f]{20})/);
    const ok = Boolean(site);
    r.out = r.out.replace(/\x1b\[[0-9;]*m/g, '');
    await call(`/api/internal/publish/${b.id}/result`, ok ? { ok: true, site_id: site[1], url: `${gateway}/s/${site[1]}/` } : { ok: false, note: r.out.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 400) }).catch((e) => console.error(`report failed: ${e.message}`));
    console.error(ok ? `published ${b.id}: ${gateway}/s/${site[1]}/` : `publish of ${b.id} failed (exit ${r.code})`);
    if (f.once) return;
  }
}

const HELP = `devagents ${VERSION}: dev.agents from the terminal (https://dev.agents.pit.world)

  login --token dak_...            save your API token (create one at /account)
  whoami                           account, c0mpute balance, free runs left
  agents search <query> [--kind agent|skill|command] [--limit n]
  agents load <id>                 print an agent's or skill's instructions
  connect github [--no-open]       connect GitHub (OAuth + PKCE in your browser), once per account
  github                           GitHub connection status
  disconnect github                remove the connection and revoke it at GitHub
  build "<prompt>" [--agent id] [--wait]
  code <owner/repo> "<task>" [--base branch] [--agent id] [--wait]
  secure <owner/repo> [--max-fixes n] [--fix-severity critical|high|medium] [--wait]
  runs                             your recent runs
  run <id> [--follow]              one run (follow streams its transcript)
  webhooks ls | add <url> [--events run.completed,pr.opened,finding.created] | rm <id> | test <id>
  mcp                              stdio MCP server (Claude Code, Cursor, moshcode)
  publisher [--once]               node operators: publish queued builds to c0mpute hosting

Env: DEVAGENTS_TOKEN, DEVAGENTS_URL. Pull requests use the account's GitHub connection (devagents connect github).`;

const { pos, flags } = parseArgs(process.argv.slice(2));
const [cmd, ...rest] = pos;
// Runs use the account's GitHub connection. --github-token still overrides it for one run (CI).
const gh = () => (typeof flags['github-token'] === 'string' ? flags['github-token'] : undefined);

try {
  switch (cmd) {
    case 'login': {
      const t = flags.token || rest[0];
      if (!t || !String(t).startsWith('dak_')) die('usage: devagents login --token dak_... (create one at https://dev.agents.pit.world/account)');
      mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
      writeFileSync(CONF, JSON.stringify({ ...config(), token: t, ...(flags.url ? { url: flags.url } : {}) }, null, 2), { mode: 0o600 });
      const me = await api('GET', '/api/v1/me', undefined, flags);
      out(`signed in as ${me.name}`);
      break;
    }
    case 'whoami':
      out(await api('GET', '/api/v1/me', undefined, flags));
      break;
    case 'connect':
      if (rest[0] !== 'github') die('usage: devagents connect github');
      await connectGithub(flags);
      break;
    case 'github':
      out(await api('GET', '/api/v1/github', undefined, flags));
      break;
    case 'disconnect':
      if (rest[0] !== 'github') die('usage: devagents disconnect github');
      out(await api('DELETE', '/api/v1/github', undefined, flags));
      break;
    case 'agents': {
      const [sub, ...q] = rest;
      if (sub === 'search' || sub === 'find') {
        const u = new URLSearchParams({ q: q.join(' '), kind: flags.kind || 'all', limit: String(flags.limit || 15) });
        const d = await api('GET', `/api/v1/agents?${u}`, undefined, flags);
        if (flags.json) out(d);
        else for (const i of d.items) console.log(`${i.id.padEnd(28)} ${i.kind.padEnd(8)} ${i.title}\n${''.padEnd(38)}${String(i.summary).replace(/\s+/g, ' ').slice(0, 110)}`);
      } else if (sub === 'load' || sub === 'show') {
        const d = await api('GET', `/api/v1/agents/${encodeURIComponent(q[0] || die('usage: devagents agents load <id>'))}`, undefined, flags);
        if (flags.json) out(d);
        else console.log(d.body ?? d.note ?? '');
      } else die('usage: devagents agents search <query> | load <id>');
      break;
    }
    case 'build':
      await started(await api('POST', '/api/v1/build', { prompt: rest.join(' ') || die('usage: devagents build "<prompt>"'), agent: flags.agent }, flags), flags);
      break;
    case 'code': {
      const [repo, ...task] = rest;
      if (!repo || !task.length) die('usage: devagents code <owner/repo> "<task>"');
      await started(await api('POST', '/api/v1/code', { repo, task: task.join(' '), token: gh(), base: flags.base, agent: flags.agent }, flags), flags);
      break;
    }
    case 'secure': {
      const [repo] = rest;
      if (!repo) die('usage: devagents secure <owner/repo>');
      await started(await api('POST', '/api/v1/secure', { repo, token: gh(), max_fixes: flags['max-fixes'] != null ? Number(flags['max-fixes']) : undefined, fix_severity: flags['fix-severity'] }, flags), flags);
      break;
    }
    case 'runs': {
      const d = await api('GET', '/api/v1/runs', undefined, flags);
      if (flags.json) out(d);
      else for (const r of d.runs) console.log(`${r.id}  ${r.kind.padEnd(6)} ${r.status.padEnd(7)} ${new Date(r.created_at).toISOString().slice(0, 16)}  ${r.title}`);
      break;
    }
    case 'run':
      if (flags.follow) await follow(rest[0], flags);
      else out((await api('GET', `/api/v1/runs/${rest[0] || die('usage: devagents run <id>')}`, undefined, flags)).run);
      break;
    case 'webhooks': {
      const [sub, arg] = rest;
      if (!sub || sub === 'ls') out(await api('GET', '/api/v1/webhooks', undefined, flags));
      else if (sub === 'add') out(await api('POST', '/api/v1/webhooks', { url: arg, events: flags.events ? String(flags.events).split(',') : undefined }, flags));
      else if (sub === 'rm') out(await api('DELETE', `/api/v1/webhooks/${arg}`, undefined, flags));
      else if (sub === 'test') out(await api('POST', `/api/v1/webhooks/${arg}/test`, {}, flags));
      else die('usage: devagents webhooks ls | add <url> | rm <id> | test <id>');
      break;
    }
    case 'mcp':
      await mcpBridge(flags);
      break;
    case 'publisher':
      await publisher(flags);
      break;
    case 'version':
    case '--version':
    case '-v':
      out(VERSION);
      break;
    default:
      if (flags.version) out(VERSION);
      else out(HELP);
  }
} catch (e) {
  die(e.message);
}
