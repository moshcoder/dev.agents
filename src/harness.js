// Coder agents run on moshcode's c0agent harness (the same loop, tools and
// text tool protocol as `moshcode agents c0mpute`), with two guards because the
// repository is untrusted input:
// - no bash: the agents read, search and edit; dev.agents runs checks itself.
// - every path a tool call names must stay inside the cloned repository. A call
//   that reaches outside is rewritten into an unknown tool, so the loop tells the
//   model it failed and goes on.
import path from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createSession, runAgent, parseToolCalls, visibleText } from 'moshcode/src/c0agent.mjs';

export const CODER_TOOLS = ['read', 'write', 'edit', 'glob', 'grep', 'ls', 'todo'];
const PATH_KEYS = ['path', 'dir', 'cwd', 'file', 'include'];

export function insideRepo(root, p) {
  if (typeof p !== 'string' || !p) return true;
  if (p.startsWith('~') || p.includes('\0')) return false;
  const abs = path.resolve(root, p);
  const rel = path.relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel) && !/(^|\/)\.git(\/|$)/.test(rel));
}

export function callAllowed(root, call) {
  const input = call.input ?? {};
  for (const k of PATH_KEYS) if (k in input && !insideRepo(root, input[k])) return false;
  if (call.name === 'glob' && typeof input.pattern === 'string' && (input.pattern.startsWith('/') || input.pattern.includes('..') || input.pattern.startsWith('~'))) return false;
  if (!CODER_TOOLS.includes(call.name)) return false;
  return true;
}

/** Rewrite a model reply so only allowed tool calls survive. Returns { text, blocked }. */
export function guardReply(root, raw) {
  const calls = parseToolCalls(raw);
  if (!calls.length) return { text: raw, blocked: 0 };
  let blocked = 0;
  const out = calls.map((c) => {
    if (c.error) return `<tool name="${String(c.name).replace(/[^a-z_?-]/gi, '')}">{}</tool>`;
    if (callAllowed(root, c)) return `<tool name="${c.name}">${JSON.stringify(c.input ?? {})}</tool>`;
    blocked++;
    return `<tool name="blocked_outside_repository">{}</tool>`;
  });
  return { text: `${visibleText(raw)}\n\n${out.join('\n')}`.trim(), blocked };
}

/**
 * Run one coder agent on `cwd`. `provider` is the run's model handle
 * (stream(req, onToken)). Returns { text, toolUses, error?, blocked }.
 */
export async function runCoder({ provider, cwd, name, instructions, task, maxSteps = 16, escalate = false, onEvent = () => {}, signal }) {
  let blocked = 0;
  const guarded = {
    name: provider.name,
    async stream(req, onToken) {
      const r = await provider.stream(req, undefined, { escalate });
      const g = guardReply(cwd, r.text);
      blocked += g.blocked;
      if (g.blocked) onEvent({ type: 'blocked', count: g.blocked, agent: name });
      onToken?.(g.text);
      return { ...r, text: g.text };
    },
  };
  const session = createSession({ provider: guarded, model: null, cwd, permissionMode: 'auto-edit', ask: async () => 'no' });
  const agent = { name, description: name, tools: CODER_TOOLS, model: null, prompt: instructions, source: 'dev.agents' };
  const res = await runAgent({ session, agent, messages: [{ role: 'user', content: task }], depth: 0, maxSteps, onEvent, signal });
  return { ...res, blocked, usage: session.usage };
}

/** The largest fenced code block in a reply, or null. */
export function largestFence(text) {
  let best = null;
  for (const m of String(text ?? '').matchAll(/```[^\n`]*\n([\s\S]*?)```/g)) if (!best || m[1].length > best.length) best = m[1];
  return best;
}

/**
 * Whole-file mode, for models that do not drive tools well: send the file and the
 * task, take back the complete new file, write it if it looks like a real edit.
 * Returns { changed, via, model, reason? }.
 */
export async function rewriteFile({ ai, cwd, file, instructions, task, escalate = false }) {
  if (!insideRepo(cwd, file)) return { changed: false, reason: 'outside the repository' };
  const abs = path.resolve(cwd, file);
  let before = '';
  try {
    before = readFileSync(abs, 'utf8');
  } catch {
    before = '';
  }
  if (before.length > 80_000) return { changed: false, reason: 'file too large for whole-file mode' };
  const r = await ai.generate(
    {
      system: `${instructions}\nAnswer with the COMPLETE new content of ${file} in ONE fenced code block, then one sentence on what changed. Never shorten or elide code with comments like "rest unchanged".`,
      prompt: `${task}\n\nCurrent ${file}:\n\`\`\`\n${before}\n\`\`\``,
      maxTokens: Math.min(16000, Math.ceil(before.length / 2.5) + 1500),
    },
    { escalate },
  );
  const after = largestFence(r.text);
  if (!after || !after.trim()) return { changed: false, via: r.via, model: r.model, reason: `no file in the answer: ${String(r.text).slice(0, 160).replace(/\s+/g, ' ')}` };
  if (before && after.length < before.length * 0.5) return { changed: false, via: r.via, model: r.model, reason: 'answer dropped most of the file' };
  const next = after.endsWith('\n') || !before.endsWith('\n') ? after : `${after}\n`;
  if (next === before) return { changed: false, via: r.via, model: r.model, reason: 'no change' };
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, next);
  return { changed: true, via: r.via, model: r.model };
}
