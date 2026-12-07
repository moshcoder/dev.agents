// Server-rendered pages, styled with @profullstack/css (semantic markup, documented
// classes only) plus @profullstack/modern-css helpers, both served from /css.
import { allFooters, esc } from './footers.js';

const NAV = [
  ['/build', 'Build'],
  ['/code', 'Code'],
  ['/secure', 'Secure'],
  ['/agents', 'Agents'],
  ['/runs', 'Runs'],
  ['/docs', 'Docs'],
];

export function layout({ title, body, account, path = '/', description }) {
  const desc = description || 'dev.agents: build apps from a prompt, run planner + parallel coder agents on your repo, scan and fix security bugs with a pull request, and load 1,900 specialist agents and skills. On the c0mpute network.';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title ? `${title} · dev.agents` : 'dev.agents: agentic software toolchain on c0mpute')}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="https://dev.agents.pit.world${esc(path)}">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="theme-color" content="#0f172a">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/css/profullstack.css">
<link rel="stylesheet" href="/css/modern.css">
<link rel="stylesheet" href="/app.css">
</head>
<body>
<a class="skip" href="#main">Skip to content</a>
<header class="container cluster site-header" data-justify="between">
  <a href="/" class="brand" aria-label="dev.agents home"><span aria-hidden="true">&gt;_</span> dev.agents</a>
  <nav aria-label="Main navigation">
    <ul class="cluster" role="list">
      ${NAV.map(([href, label]) => `<li><a href="${href}"${path.startsWith(href) ? ' aria-current="page"' : ''}>${label}</a></li>`).join('')}
      <li>${account ? `<a href="/account" class="button" data-variant="secondary">${esc(account.name)}</a>` : `<a href="/signin" class="button">Sign in</a>`}</li>
    </ul>
  </nav>
</header>
<main id="main" class="container stack section">
${body}
</main>
<footer>
${allFooters()}
</footer>
<script>if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{})</script>
</body>
</html>`;
}

export function landing({ account, stats }) {
  return layout({
    account,
    body: `
<header class="stack hero" data-space="sm">
  <p class="eyebrow">Agentic software toolchain on the c0mpute network</p>
  <h1>Agents that build, code and secure your software.</h1>
  <p class="lead muted">Describe an app and get it deployed. Hand a task to a planner and a team of parallel coder agents and get a pull request. Scan a repository, let a fix agent patch what it finds, and review the PR. Pay as you go from your c0mpute balance.</p>
  <div class="cluster">
    <a class="button" href="${account ? '/build' : '/signin'}">${account ? 'Start a build' : 'Sign in with c0mpute'}</a>
    <a class="button" data-variant="secondary" href="/agents">Browse ${stats.library} agents and skills</a>
  </div>
</header>

<section class="grid" data-columns="2" aria-label="What dev.agents does">
  <article class="card stack" data-space="sm">
    <p class="eyebrow">Build</p>
    <h2>Prompt to running app</h2>
    <p>A planner shapes the app, a writer builds it as one self-contained page, a checker rejects broken output, and it goes live at once, then onto c0mpute hosting with three copies.</p>
    <a href="/build">Build an app</a>
  </article>
  <article class="card stack" data-space="sm">
    <p class="eyebrow">Code</p>
    <h2>Planner + parallel coders</h2>
    <p>The planner splits your task by file, coder agents work in parallel on your GitHub repo, every model turn and tool call is journaled, and the result arrives as a branch and pull request.</p>
    <a href="/code">Run a task</a>
  </article>
  <article class="card stack" data-space="sm">
    <p class="eyebrow">Secure</p>
    <h2>Scan, fix, re-scan, PR</h2>
    <p>ThreatCrush scans the repo (Semgrep-compatible JSON out), a fix agent patches the critical and high findings, a re-scan proves each one is gone, and you get a pull request with the table.</p>
    <a href="/secure">Scan a repo</a>
  </article>
  <article class="card stack" data-space="sm">
    <p class="eyebrow">Agents</p>
    <h2>${stats.library} specialists</h2>
    <p>Search agents, skills and commands by discipline and load any one as instructions for a Build or Code run, or through the API and MCP server.</p>
    <a href="/agents">Search the library</a>
  </article>
</section>

<section class="stack" aria-labelledby="how">
  <h2 id="how">How it runs</h2>
  <ol class="stack" data-space="sm">
    <li><strong>Sign in with c0mpute.</strong> dev.agents gets an <code>inference</code> key: it can run models billed to your c0mpute balance and read that balance, nothing else.</li>
    <li><strong>Models: c0mpute first.</strong> Every call goes to open models on c0mpute peer nodes. A small free tier (${stats.freePerDay} runs a day) runs on house compute with an Anthropic fallback.</li>
    <li><strong>Your code stays yours.</strong> GitHub is connected with OAuth (no pasted tokens) through a GitHub App, only on the repositories you choose, and you can disconnect at any time. Agents only read and edit inside the checkout; dev.agents never executes repository code.</li>
    <li><strong>Every surface.</strong> Web, <a href="/docs#api">HTTP API</a>, <a href="/docs#cli">CLI</a> (<code>devagents</code>), <a href="/docs#mcp">MCP server</a>, <a href="/docs#webhooks">webhooks</a>, and c0mpute plugins.</li>
  </ol>
</section>

<section class="stack" aria-labelledby="bench">
  <h2 id="bench">Honest numbers</h2>
  <p>Our Secure scanner on the open <a href="https://github.com/kolega-ai/Real-Vuln-Benchmark">RealVuln</a> benchmark (203 real repositories, 7,115 known vulnerabilities): <strong>strict F3 8.5</strong> (precision 13.1%, recall 8.2%). Semgrep scores 8.3 on the same board; agentic scanners score far higher. The fix agent is where we are going next. <a href="/docs#realvuln">Details</a>.</p>
</section>`,
  });
}

export function signinPage({ configured, next, error }) {
  return layout({
    title: 'Sign in',
    path: '/signin',
    body: `
<header class="stack" data-space="sm">
  <p class="eyebrow">Account</p>
  <h1>Sign in with your c0mpute account</h1>
  <p class="muted">dev.agents uses your c0mpute.com account (sign in there with CoinPay, a passkey or a password). Runs are billed to your c0mpute compute balance, which you top up with CoinPay on c0mpute.com.</p>
</header>
${error ? `<p class="alert" data-tone="danger" role="alert">${esc(error)}</p>` : ''}
${configured ? `<p><a class="button" href="/auth/start?next=${encodeURIComponent(next || '/')}">Continue with c0mpute.com</a></p>` : '<p class="alert" data-tone="warning">Sign-in is not set up on this server yet.</p>'}
<article class="card stack" data-space="sm">
  <h2>What dev.agents can do with your account</h2>
  <ul>
    <li>Run open models on the c0mpute network billed to your balance (scope <code>inference</code>).</li>
    <li>Read your spendable balance, so it can tell you before a run fails.</li>
  </ul>
  <p class="muted">It cannot read your chats, keys, files or nodes. Revoke it any time on c0mpute.com.</p>
</article>`,
  });
}

// GitHub is connected with OAuth (authorization code + PKCE), never a pasted token.
function githubField(github, next) {
  if (!github?.configured) return `<p class="muted">GitHub connect is not set up on this server: runs return a diff, no pull request.</p>`;
  if (github.connected) {
    return `<p class="alert" data-tone="success">GitHub connected as <strong>@${esc(github.login)}</strong>. Pull requests open on the repositories dev.agents is installed on.${github.install_url ? ` <a href="${esc(github.install_url)}">Choose repositories</a> ·` : ''} <a href="/account">Manage</a></p>`;
  }
  return `<div class="stack" data-space="sm">
    <p><a class="button" data-variant="secondary" href="/connect/github?next=${encodeURIComponent(next)}">Connect GitHub</a></p>
    <small class="muted">Needed for a pull request and for private repositories. You choose the repositories; access can be removed at any time. Without it you get the diff only. From a terminal: <code>devagents connect github</code>.</small>
  </div>`;
}

function runForm({ kind, title, intro, fields, account, submit }) {
  const form = account
    ? `<form class="stack card" data-run-form="${kind}">
  ${fields}
  <p class="alert" role="status" hidden data-status></p>
  <button type="submit">${submit}</button>
</form>`
    : `<p><a class="button" href="/signin?next=/${kind}">Sign in with c0mpute to start</a></p>`;
  return layout({
    account,
    title,
    path: `/${kind}`,
    body: `<header class="stack" data-space="sm"><p class="eyebrow">${title}</p><h1>${intro.h}</h1><p class="muted">${intro.p}</p></header>
${form}
<script type="module" src="/app.js"></script>`,
  });
}

export function buildPage({ account, agent }) {
  return runForm({
    kind: 'build',
    title: 'Build',
    account,
    submit: 'Build it',
    intro: { h: 'Describe an app. Get it running.', p: 'A planner and a writer agent produce a single-page app, a checker rejects broken output, and the result is served at once and published to c0mpute hosting. Takes one to five minutes on c0mpute nodes.' },
    fields: `<div>
    <label for="prompt">What should it do?</label>
    <textarea id="prompt" name="prompt" required minlength="4" maxlength="4000" placeholder="A pomodoro timer with a task list that remembers my tasks"></textarea>
  </div>
  <div>
    <label for="agent">Specialist agent <small class="muted">(optional, from the <a href="/agents">library</a>)</small></label>
    <input id="agent" name="agent" value="${esc(agent || '')}" placeholder="nichedb:156700804 or kolega-skills:humanizer">
  </div>`,
  });
}

export function codePage({ account, agent, github }) {
  return runForm({
    kind: 'code',
    title: 'Code',
    account,
    submit: 'Run the agents',
    intro: { h: 'A planner and parallel coders on your repo.', p: 'The planner splits the task by file, up to four coder agents edit in parallel, and the change comes back as a pull request with the full transcript. Agents read and edit only inside the checkout.' },
    fields: `<div>
    <label for="repo">GitHub repository</label>
    <input id="repo" name="repo" required placeholder="owner/name">
  </div>
  <div>
    <label for="task">Task</label>
    <textarea id="task" name="task" required minlength="4" maxlength="6000" placeholder="Add input validation to the signup form and a test for it"></textarea>
  </div>
  ${githubField(github, `/code${agent ? `?agent=${encodeURIComponent(agent)}` : ''}`)}
  <div>
    <label for="agent">Specialist agent <small class="muted">(optional)</small></label>
    <input id="agent" name="agent" value="${esc(agent || '')}" placeholder="kolega-skills:review">
  </div>`,
  });
}

export function securePage({ account, github }) {
  return runForm({
    kind: 'secure',
    title: 'Secure',
    account,
    submit: 'Scan and fix',
    intro: { h: 'Scan. Fix. Prove it. Open the PR.', p: 'ThreatCrush scans the repository, a fix agent patches critical and high findings one file at a time, a re-scan confirms each fix, and a pull request lists them. Findings also come back as Semgrep-compatible JSON.' },
    fields: `<div>
    <label for="repo">GitHub repository</label>
    <input id="repo" name="repo" required placeholder="owner/name">
  </div>
  ${githubField(github, '/secure')}
  <div class="cluster">
    <div>
      <label for="fix_severity">Fix findings at or above</label>
      <select id="fix_severity" name="fix_severity"><option value="critical">critical</option><option value="high" selected>high</option><option value="medium">medium</option></select>
    </div>
    <div>
      <label for="max_fixes">Files to fix (0 = scan only)</label>
      <input id="max_fixes" name="max_fixes" type="number" min="0" max="10" value="5">
    </div>
  </div>`,
  });
}

export function agentsPage({ account, q, kind, result }) {
  const items = result?.items ?? [];
  return layout({
    account,
    title: 'Agents',
    path: '/agents',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">Agents library</p><h1>Specialist agents, skills and commands</h1>
<p class="muted">kolega-skills (Apache-2.0, vendored with attribution) plus the NicheDB index of public agent, skill and command collections. Load one to read its instructions, or use it in a Build or Code run.</p></header>
<form class="cluster" role="search" action="/agents">
  <label for="q" class="visually-hidden">Search</label>
  <input id="q" name="q" type="search" value="${esc(q)}" placeholder="security audit, code review, react, data pipeline">
  <select name="kind" aria-label="Kind">${['all', 'agent', 'skill', 'command'].map((k) => `<option${k === kind ? ' selected' : ''}>${k}</option>`).join('')}</select>
  <button type="submit">Search</button>
</form>
${result?.errors?.length ? `<p class="alert" data-tone="warning">Some sources did not answer: ${esc(result.errors.join('; '))}</p>` : ''}
${q || items.length ? `<p class="muted">${items.length} result(s)${q ? ` for “${esc(q)}”` : ''}</p>` : ''}
<section class="grid" data-columns="2" aria-label="Results">
${items
  .map(
    (i) => `<article class="card stack" data-space="sm">
  <div class="cluster"><span class="badge">${esc(i.kind)}</span><small class="muted">${esc(i.source)}</small></div>
  <h2><a href="/agents/item?id=${encodeURIComponent(i.id)}">${esc(i.title)}</a></h2>
  <p>${esc(String(i.summary).slice(0, 260))}${String(i.summary).length > 260 ? '…' : ''}</p>
  <div class="cluster"><a href="/agents/item?id=${encodeURIComponent(i.id)}">Load</a><a href="/build?agent=${encodeURIComponent(i.id)}">Use in Build</a><a href="/code?agent=${encodeURIComponent(i.id)}">Use in Code</a></div>
</article>`,
  )
  .join('')}
</section>`,
  });
}

export function agentItemPage({ account, item }) {
  return layout({
    account,
    title: item.title,
    path: '/agents',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">${esc(item.kind)} · ${esc(item.source)}</p><h1>${esc(item.title)}</h1><p class="muted">${esc(String(item.summary ?? '').slice(0, 600))}</p>
<div class="cluster"><a class="button" href="/build?agent=${encodeURIComponent(item.id)}">Use in Build</a><a class="button" data-variant="secondary" href="/code?agent=${encodeURIComponent(item.id)}">Use in Code</a>${item.url ? `<a href="${esc(item.url)}">Source</a>` : ''}${item.license ? `<span class="badge">${esc(item.license)}</span>` : ''}</div></header>
${item.body ? `<pre class="card prompt">${esc(item.body)}</pre>` : `<p class="alert" data-tone="warning">${esc(item.note || 'no instructions to show')}</p>`}`,
  });
}

const STATUS_TONE = { done: 'success', failed: 'danger', running: 'warning', queued: 'neutral' };

export function runsPage({ account, runs }) {
  return layout({
    account,
    title: 'Runs',
    path: '/runs',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">History</p><h1>Your runs</h1></header>
${runs.length ? `<table><thead><tr><th>Run</th><th>Kind</th><th>Status</th><th>Started</th></tr></thead><tbody>
${runs.map((r) => `<tr><td><a href="/runs/${r.id}">${esc(r.title)}</a></td><td>${r.kind}</td><td><span class="badge" data-tone="${STATUS_TONE[r.status]}">${r.status}</span></td><td><time datetime="${new Date(r.created_at).toISOString()}">${new Date(r.created_at).toISOString().replace('T', ' ').slice(0, 16)} UTC</time></td></tr>`).join('')}
</tbody></table>` : '<p class="muted">No runs yet. Start with <a href="/build">Build</a>, <a href="/code">Code</a> or <a href="/secure">Secure</a>.</p>'}`,
  });
}

export function runPage({ account, run }) {
  return layout({
    account,
    title: run.title,
    path: '/runs',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">${run.kind} run · <code>${run.id}</code></p><h1>${esc(run.title)}</h1>
<p><span class="badge" data-tone="${STATUS_TONE[run.status]}" data-run-status>${run.status}</span></p></header>
<section class="stack" data-run="${run.id}" aria-live="polite">
  <div data-run-output></div>
  <h2>Transcript</h2>
  <pre class="card journal" data-run-journal>${esc(run.journal)}</pre>
</section>
<script type="module" src="/app.js"></script>`,
  });
}

export function accountPage({ account, balance, tokens, newToken, freeLeft, freePerDay, topUp, hooks, github, notice }) {
  return layout({
    account,
    title: 'Account',
    path: '/account',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">Account</p><h1>${esc(account.name)}</h1></header>
${notice ? `<p class="alert" data-tone="success" role="status">${esc(notice)}</p>` : ''}
<section class="grid" data-columns="2">
  <article class="card stack" data-space="sm">
    <h2>Balance</h2>
    <p class="big">${balance == null ? 'unknown' : `$${balance.toFixed(2)}`}</p>
    <p class="muted">Your c0mpute compute balance. Model calls are billed there at c0mpute rates. Free tier left today: ${freeLeft} of ${freePerDay} runs.</p>
    <p><a class="button" href="${esc(topUp)}">Top up with CoinPay on c0mpute.com</a></p>
  </article>
  <article class="card stack" data-space="sm">
    <h2>API tokens</h2>
    ${newToken ? `<p class="alert" data-tone="success" role="status">New token (shown once): <code>${esc(newToken)}</code></p>` : ''}
    <form method="post" action="/account/tokens" class="cluster"><label for="label" class="visually-hidden">Label</label><input id="label" name="label" placeholder="cli on my laptop" maxlength="60"><button type="submit">Create token</button></form>
    <ul role="list" class="stack" data-space="sm">${tokens.map((t) => `<li class="cluster" data-justify="between"><span><code>${esc(t.prefix)}…</code> ${esc(t.label)}</span><form method="post" action="/account/tokens/revoke"><input type="hidden" name="prefix" value="${esc(t.prefix)}"><button data-variant="ghost">Revoke</button></form></li>`).join('') || '<li class="muted">none yet</li>'}</ul>
    <p class="muted">Use with the CLI (<code>devagents login --token …</code>), the MCP server or the API (<code>Authorization: Bearer …</code>).</p>
  </article>
</section>
<article class="card stack" data-space="sm" id="github">
  <h2>GitHub</h2>
  ${
    !github?.configured
      ? '<p class="muted">GitHub connect is not set up on this server.</p>'
      : github.connected
        ? `<p>Connected as <strong>@${esc(github.login)}</strong>. Code and Secure runs push a branch and open the pull request as you, on the repositories dev.agents is installed on.</p>
  <div class="cluster">${github.install_url ? `<a class="button" data-variant="secondary" href="${esc(github.install_url)}">Choose repositories</a>` : ''}<form method="post" action="/account/github/disconnect"><button data-variant="ghost">Disconnect</button></form></div>`
        : `<p class="muted">Connect GitHub so Code and Secure runs can read private repositories and open pull requests. OAuth with PKCE, no pasted tokens; you choose the repositories.</p>
  <p><a class="button" href="/connect/github">Connect GitHub</a> <span class="muted">or <code>devagents connect github</code></span></p>`
  }
</article>
<article class="card stack" data-space="sm">
  <h2>Webhooks</h2>
  <p class="muted">Events: <code>run.completed</code>, <code>pr.opened</code>, <code>finding.created</code>. Standard Webhooks signatures, CloudEvents bodies. Manage them with <code>POST /api/v1/webhooks</code> or <code>devagents webhooks</code>.</p>
  <ul>${hooks.map((h) => `<li><code>${esc(h.url)}</code> ${esc((h.events || []).join(', '))}</li>`).join('') || '<li class="muted">none</li>'}</ul>
</article>
<form method="post" action="/auth/signout"><button data-variant="secondary">Sign out</button></form>`,
  });
}

export function docsPage({ account }) {
  const code = (s) => `<pre class="card"><code>${esc(s.trim())}</code></pre>`;
  return layout({
    account,
    title: 'Docs',
    path: '/docs',
    body: `<header class="stack" data-space="sm"><p class="eyebrow">Docs</p><h1>API, CLI, MCP and webhooks</h1>
<p class="muted">Every surface uses the same API token from <a href="/account">your account</a>. Runs are asynchronous: start one, then poll it (or take the <code>run.completed</code> webhook).</p></header>
<section class="stack prose" id="api"><h2>HTTP API</h2>
${code(`
POST /api/v1/build    {"prompt": "...", "agent"?: "<library id>"}
POST /api/v1/code     {"repo": "owner/name", "task": "...", "agent"?: "...", "base"?: "main"}
POST /api/v1/secure   {"repo": "owner/name", "fix_severity"?: "high", "max_fixes"?: 5}
GET  /api/v1/github               GitHub connection: connected, login, install_url
POST /api/v1/github/oauth/start   start Connect GitHub (OAuth, PKCE): returns authorize_url to open
DELETE /api/v1/github             disconnect and revoke
GET  /api/v1/runs                 your runs
GET  /api/v1/runs/{id}            status, output, journal (?since=<bytes> for the tail)
GET  /api/v1/runs/{id}/semgrep    Secure findings as Semgrep JSON
GET  /api/v1/agents?q=&kind=      search the library (no token needed)
GET  /api/v1/agents/{id}          load one (its SKILL.md / agent prompt)
GET  /api/v1/me                   account, balance, free tier
`)}
${code(`
curl -s https://dev.agents.pit.world/api/v1/build \\
  -H "Authorization: Bearer $DEVAGENTS_TOKEN" -H 'content-type: application/json' \\
  -d '{"prompt":"a tip calculator that splits the bill"}'
`)}</section>
<section class="stack prose" id="cli"><h2>CLI</h2>
${code(`
npm i -g @profullstack/devagents
devagents login --token dak_...
devagents agents search "security audit"
devagents agents load kolega-skills:review
devagents build "a markdown note taker" --wait
devagents connect github          # opens the browser (OAuth + PKCE), waits; once per account
devagents code owner/repo "add a health endpoint" --wait
devagents secure owner/repo --wait
devagents runs
devagents mcp            # stdio MCP server for Claude Code, Cursor, moshcode
`)}
<p>On a c0mpute node: <code>c0mpute install devagents-build</code> (also <code>devagents-code</code>, <code>devagents-secure</code>, <code>devagents-agents</code>) installs the same CLI as a plugin.</p></section>
<section class="stack prose" id="mcp"><h2>MCP server</h2>
<p>Streamable HTTP at <code>https://dev.agents.pit.world/mcp</code> with <code>Authorization: Bearer dak_...</code>. Tools: <code>agents_search</code>, <code>agents_load</code> (no token needed), <code>build_app</code>, <code>code_task</code>, <code>secure_scan</code>, <code>run_status</code>, <code>list_runs</code>.</p>
${code(`claude mcp add --transport http devagents https://dev.agents.pit.world/mcp --header "Authorization: Bearer dak_..."`)}</section>
<section class="stack prose" id="webhooks"><h2>Webhooks</h2>
${code(`
POST /api/v1/webhooks {"url": "https://example.com/hooks", "events": ["run.completed", "pr.opened", "finding.created"]}
GET  /api/v1/webhooks · DELETE /api/v1/webhooks/{id} · POST /api/v1/webhooks/{id}/test
`)}
<p>Bodies are CloudEvents 1.0, signed per Standard Webhooks (<code>webhook-id</code>, <code>webhook-timestamp</code>, <code>webhook-signature</code>). Retries back off for two days.</p></section>
<section class="stack prose" id="pricing"><h2>Pricing</h2>
<p>Pay as you go: model calls are billed to your c0mpute balance at c0mpute's own rates (open models on peer nodes, usually cents per run). The first runs each day are free on house compute. Top up with CoinPay on c0mpute.com.</p></section>
<section class="stack prose" id="realvuln"><h2>RealVuln benchmark</h2>
<p>We run our Secure scanner (ThreatCrush 0.25.1, default flags) on the full public <a href="https://github.com/kolega-ai/Real-Vuln-Benchmark">RealVuln 4.0.0</a> set: 203 repositories at pinned commits, 7,115 scored vulnerabilities and 283 false-positive traps, scored with the benchmark's own scorer (default matcher).</p>
<table><thead><tr><th>Scanner</th><th>Repos</th><th>Precision</th><th>Recall</th><th>Strict F3</th></tr></thead><tbody>
<tr><td>dev.agents Secure (ThreatCrush 0.25.1)</td><td>203/203</td><td>13.1%</td><td>8.2%</td><td><strong>8.5</strong></td></tr>
<tr><td>Semgrep (published baseline)</td><td>140/203</td><td>15.7%</td><td>7.9%</td><td>8.3</td></tr>
</tbody></table>
<p>On the 140 repos both ran, Semgrep is ahead (F3 13.7 vs 11.5). Strong: deserialization (65% recall), code injection (53%), SQL injection (49%), XXE (44%). Blind: access control, missing auth, path traversal. Agentic scanners on the same board score 40 to 74. Reproduce with <code>bench/realvuln.sh</code> in the repo.</p></section>`,
  });
}

export function noticePage({ account, title, message, tone = 'success' }) {
  return layout({ account, title, body: `<h1>${esc(title)}</h1><p class="alert" data-tone="${esc(tone)}" role="status">${esc(message)}</p><p><a href="/account">Account</a> · <a href="/code">Code</a></p>` });
}

export function githubSetupPage({ account, action, manifest, owner }) {
  return layout({
    account,
    title: 'Set up the GitHub App',
    body: `<h1>Create the dev.agents GitHub App</h1>
<p>One step: GitHub creates the App <strong>${esc(manifest.name)}</strong> under <strong>${esc(owner)}</strong> from the settings below, and sends you back here. Nothing to copy or paste.</p>
<ul>
  <li>Permissions: repository <code>contents</code> write, <code>pull requests</code> write, <code>metadata</code> read. No webhook.</li>
  <li>OAuth callback: <code>${esc(manifest.callback_urls[0])}</code></li>
  <li>Public, so anyone can install it on their own repositories.</li>
</ul>
<form method="post" action="${esc(action)}"><input type="hidden" name="manifest" value="${esc(JSON.stringify(manifest))}"><button type="submit">Continue to GitHub</button></form>
<p class="muted">You must be signed in to GitHub as an owner of ${esc(owner)}. On GitHub, press "Create GitHub App".</p>`,
  });
}

export function githubConfirmPage({ account, login, target, confirm }) {
  return layout({
    account,
    title: 'Connect GitHub',
    body: `<h1>Connect GitHub?</h1>
<p>GitHub account <strong>@${esc(login)}</strong> is about to be connected to the dev.agents account <strong>${esc(target)}</strong>.</p>
<p class="alert" data-tone="warning">That dev.agents account will be able to push branches and open pull requests as @${esc(login)} on the repositories dev.agents is installed on. Only continue if you started this yourself (for example with <code>devagents connect github</code>) and that account is yours.</p>
<form method="post" action="/api/v1/github/oauth/confirm" class="cluster"><input type="hidden" name="confirm" value="${esc(confirm)}"><button type="submit">Connect @${esc(login)} to ${esc(target)}</button> <a href="/">Cancel</a></form>`,
  });
}

export function githubConnectedPage({ account, login, installUrl }) {
  return layout({
    account,
    title: 'GitHub connected',
    body: `<h1>GitHub connected</h1>
<p class="alert" data-tone="success" role="status">Connected as <strong>@${esc(login)}</strong>. If you started this from the CLI, go back to your terminal: it has picked this up.</p>
<p>dev.agents opens pull requests on the repositories its GitHub App is installed on.${installUrl ? ` <a class="button" data-variant="secondary" href="${esc(installUrl)}">Choose repositories</a>` : ''}</p>
<p><a href="/code">Code</a> · <a href="/secure">Secure</a> · <a href="/account">Account</a></p>`,
  });
}

export function notFound(account) {
  return layout({ account, title: 'Not found', body: '<h1>Not found</h1><p><a href="/">Home</a></p>' });
}
