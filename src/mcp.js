// MCP server (streamable HTTP, stateless). The library tools need no token; run
// tools act as the account whose API token is the Bearer.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';

const text = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (msg) => ({ isError: true, content: [{ type: 'text', text: msg }] });

export const TOOL_NAMES = ['agents_search', 'agents_load', 'build_app', 'code_task', 'secure_scan', 'run_status', 'list_runs'];

export function buildMcpServer({ account, library, runner, db, publicUrl, view }) {
  const server = new McpServer(
    { name: 'dev.agents', version: '0.1.0' },
    {
      instructions:
        'dev.agents is an agentic software toolchain on the c0mpute network. agents_search/agents_load find specialist agents and skills and return their instructions. ' +
        'build_app turns a prompt into a deployed web app; code_task runs a planner + parallel coder agents on a GitHub repo and opens a PR; secure_scan scans a repo with ThreatCrush, fixes findings and opens a PR. ' +
        'Runs take minutes: they return a run id at once, then poll run_status until status is done or failed.',
    },
  );
  const guard = (fn) => async (args) => {
    try {
      return text(await fn(args));
    } catch (e) {
      return fail(e.message || 'something went wrong');
    }
  };
  const needAccount = () => {
    if (!account) throw new Error('this tool needs an API token: create one at https://dev.agents.pit.world/account and send it as Authorization: Bearer dak_...');
    return account;
  };
  const started = (run) => ({ run: run.id, status: run.status, url: `${publicUrl}/runs/${run.id}`, next: 'poll run_status with this run id' });

  server.registerTool('agents_search', {
    description: 'Search the library of specialist agents, skills and commands (kolega-skills + the NicheDB index). Returns id, kind, title, summary, source.',
    inputSchema: { q: z.string().describe('What you need, e.g. "security audit", "react performance"'), kind: z.enum(['all', 'agent', 'skill', 'command']).optional(), limit: z.number().int().min(1).max(50).optional() },
  }, guard(({ q, kind, limit }) => library.search(q, { kind: kind ?? 'all', limit: limit ?? 10 })));

  server.registerTool('agents_load', {
    description: 'Load one library item by id: returns its full instructions (SKILL.md or agent prompt) to follow.',
    inputSchema: { id: z.string().describe('Item id from agents_search, e.g. kolega-skills:review or nichedb:156700804') },
  }, guard(async ({ id }) => (await library.load(id)) ?? { error: 'not found' }));

  server.registerTool('build_app', {
    description: 'Build a single-page web app from a prompt and deploy it. Returns a run id; the finished run has the live URL.',
    inputSchema: { prompt: z.string().min(4).max(4000), agent: z.string().optional().describe('Optional library id to guide the build') },
  }, guard(({ prompt, agent }) => started(runner.start({ accountId: needAccount().id, kind: 'build', title: prompt.slice(0, 100), input: { prompt, agent } }))));

  server.registerTool('code_task', {
    description: 'Run a planner + parallel coder agents on a GitHub repo. With GitHub connected to the account (devagents connect github, or the Account page) the result is a branch + pull request; otherwise a diff.',
    inputSchema: { repo: z.string().describe('owner/name'), task: z.string().min(4).max(6000), github_token: z.string().optional().describe('Not needed when GitHub is connected to the account'), base: z.string().optional(), agent: z.string().optional() },
  }, guard(({ repo, task, github_token, base, agent }) => started(runner.start({ accountId: needAccount().id, kind: 'code', title: `${repo}: ${task.slice(0, 80)}`, input: { repo, task, base, agent, needs_token: !!github_token }, token: github_token }))));

  server.registerTool('secure_scan', {
    description: 'Scan a GitHub repo for vulnerabilities (ThreatCrush), let a fix agent patch critical/high findings, re-scan, and open a PR when GitHub is connected to the account (devagents connect github, or the Account page).',
    inputSchema: { repo: z.string(), github_token: z.string().optional(), fix_severity: z.enum(['critical', 'high', 'medium']).optional(), max_fixes: z.number().int().min(0).max(10).optional() },
  }, guard(({ repo, github_token, fix_severity, max_fixes }) => started(runner.start({ accountId: needAccount().id, kind: 'secure', title: `secure ${repo}`, input: { repo, fix_severity, max_fixes, needs_token: !!github_token }, token: github_token }))));

  server.registerTool('run_status', {
    description: 'Status, output and the last part of the journal of a run.',
    inputSchema: { run: z.string() },
  }, guard(({ run }) => {
    const r = db.run(run);
    if (!r || r.account_id !== needAccount().id) throw new Error('no such run');
    const v = view(r);
    return { ...v, journal: v.journal.slice(-4000), output: v.output ? { ...v.output, semgrep: undefined, diff: v.output.diff ? `${v.output.diff.slice(0, 4000)}` : undefined } : null };
  }));

  server.registerTool('list_runs', { description: 'Your recent runs.', inputSchema: {} }, guard(() => db.runs(needAccount().id, 30)));
  return server;
}

export async function handleMcp(request, deps) {
  const server = buildMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    void server.close();
  }
}
