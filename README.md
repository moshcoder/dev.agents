# dev.agents

An agentic software toolchain on the [c0mpute](https://c0mpute.com) network, live at **https://dev.agents.pit.world** (Moshpit name `dev.agents`), hosted as a c0mpute App.

| Section | What it does |
|---|---|
| **Build** | Prompt to running app. A planner shapes it, a writer agent produces one self-contained page, a checker rejects broken output. It is served at once from the app and published to c0mpute hosting (three copies) by a publisher node. |
| **Code** | A planner splits the task by file, up to four coder agents edit the repo in parallel on [moshcode](https://moshcode.sh)'s c0agent harness, every model turn and tool call is journaled, and the result is a branch + pull request. |
| **Secure** | [ThreatCrush](https://threatcrush.com) scans the repo (Semgrep-compatible JSON out), a fix agent patches critical/high findings file by file, a re-scan plus a reviewer model confirm each fix (escalating once if not), and a pull request lists them. |
| **Agents** | Search and load specialist agents, skills and commands: [kolega-skills](https://github.com/kolega-ai/kolega-skills) (Apache-2.0, vendored with attribution) plus the NicheDB `skills` / `agents` / `commands` collections. "Load" returns the instructions for use in Build/Code runs or any agent. |

Surfaces: web (PWA), HTTP API, CLI (`@profullstack/devagents`), MCP server (`/mcp`, streamable HTTP, and `devagents mcp` over stdio), webhooks (`run.completed`, `pr.opened`, `finding.created`; Standard Webhooks + CloudEvents), and c0mpute plugins (`c0mpute install devagents-build|devagents-code|devagents-secure|devagents-agents`).

## How it pays for models

Sign-in is c0mpute.com OAuth 2.1 (PKCE, public client) with scope `inference`, bound to the c0mpute account id. Every model call goes first to c0mpute.com `/v1/chat/completions` with the person's own key, so it is billed to **their** c0mpute balance (topped up with CoinPay). A small free tier (`FREE_RUNS_PER_DAY`, default 5) runs on house compute through `@profullstack/ai-providers`: c0mpute peer nodes first, Anthropic as the fallback, and an Anthropic escalation when a c0mpute answer fails a check.

## Safety

- GitHub is connected with OAuth (authorization code + PKCE, from the web or `devagents connect github`) through a GitHub App: only the repositories the person installs it on, 8 hour user tokens with rotating refresh tokens, both stored AES-256-GCM wrapped. Nobody pastes a token. Tokens are never written to `.git/config` and are scrubbed from journals.
- Agents get no shell. Every path a tool call names must stay inside the checkout (no `..`, absolute paths, `~`, `.git`); symlinks are removed after cloning. Violations are rewritten into an unknown tool so the loop continues.
- dev.agents never executes repository code (no test runs in the service). Verification is a re-scan, `node --check` and a reviewer model; the pull request runs the repo's own CI.
- Built apps are served under `/p/<id>/` with a CSP `sandbox` (opaque origin), so they cannot read this site's cookies.

## RealVuln

Our scanner (ThreatCrush 0.25.1, default flags) on the full public RealVuln 4.0.0 set (203 repos, 7,115 vulns, 283 false-positive traps), scored by the benchmark's own scorer: **strict F3 8.5** (precision 13.1%, recall 8.2%). Semgrep's published baseline: 8.3, but Semgrep is ahead on the 140 repos both ran (13.7 vs 11.5). See `bench/` to reproduce (`sh bench/realvuln.sh <workdir>`).

## Run it

```sh
npm ci
DB_PATH=./data/devagents.db WORK_DIR=./work PUBLIC_URL=http://localhost:8080 npm start
npm test
```

Env: `DEVAGENTS_KEK` (32 bytes base64, wraps c0mpute keys at rest), `C0MPUTE_OAUTH_CLIENT_ID`, `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET` + `GITHUB_APP_SLUG` (the GitHub App behind Connect GitHub: callback `/api/v1/github/oauth/callback`, permissions Contents + Pull requests write, expiring user tokens on), `C0MPUTE_API_KEY` (house Infernet key), `ANTHROPIC_API_KEY`, `PUBLISHER_TOKEN`, `COINPAY_WEBHOOK_SECRET`, `FREE_RUNS_PER_DAY`, `RUN_CONCURRENCY`. Production values live in the logicsrc vault `profullstack/dev-agents--prod`.

Deploy: `sh deploy/deploy.sh` (c0mpute Apps). Publisher node: `DEVAGENTS_PUBLISHER_TOKEN=... devagents publisher`.

MIT. See NOTICE for third-party material.
