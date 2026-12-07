// Code: a planner splits the task, parallel coder agents (moshcode's c0agent
// harness) edit the repository, and the result goes up as a branch + pull request.
// Every model turn and tool call is journaled on the run.
import { extractJson } from '../ai.js';
import { parseRepo, cloneRepo, git, diffOf, commitAndPush, openPr } from '../github.js';
import { runCoder, rewriteFile } from '../harness.js';
import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';

export function syntaxError(file) {
  return new Promise((resolve) => execFile(process.execPath, ['--check', file], { timeout: 20_000 }, (err, _o, stderr) => resolve(err ? String(stderr).slice(0, 500) : null)));
}

const MAX_TASKS = 4;

const PLAN_SYSTEM = `You are the planner of a team of coding agents working on a git repository.
Split the task into at most ${MAX_TASKS} independent subtasks that touch DIFFERENT files, so coders can work in parallel without conflicts.
Answer with JSON only:
{"summary": "what will change, one sentence", "tasks": [{"title": "short", "files": ["path/in/repo"], "instructions": "precise instructions for the coder"}]}
Use only paths that exist in the file list unless a task must create a new file. Prefer fewer tasks when the change is small.`;

export const coderInstructions = (files, extra = '') => `You are a coder agent on a team. Make the change you are given, editing ONLY these files: ${files.join(', ') || '(new files named in the task)'}.
Read a file before editing it. Keep the change minimal and in the repository's style. You cannot run commands. When done, reply with one short paragraph saying what you changed, with no tool call.${extra}`;

export async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

export function coderEventLogger(journal, name) {
  return (ev) => {
    if (ev.type === 'tool_end') journal(`[${name}] ${ev.title} -> ${ev.result?.ok ? 'ok' : 'failed'}${ev.result?.ok ? '' : `: ${String(ev.result?.output ?? '').slice(0, 200)}`}`);
    else if (ev.type === 'turn_end') journal(`[${name}] model turn (${ev.model}), ${ev.calls} tool call(s)`);
    else if (ev.type === 'error') journal(`[${name}] error: ${ev.error}`);
    else if (ev.type === 'blocked') journal(`[${name}] blocked ${ev.count} tool call(s) that reached outside the repository`);
  };
}

export async function runCode({ run, ai, journal, library, emit }) {
  const { task, token, base } = run.input;
  const repo = parseRepo(run.input.repo);
  if (!repo) throw new Error('repo must be owner/name or a github.com URL');
  if (!task || String(task).trim().length < 4) throw new Error('describe the task');
  let extra = '';
  if (run.input.agent) {
    const item = await library.load(run.input.agent).catch(() => null);
    if (item?.body) {
      extra = `\n\nSpecialist guidance:\n${item.body.slice(0, 6000)}`;
      journal(`loaded agent ${item.id} (${item.title})`);
    }
  }

  journal(`cloning ${repo.full}`);
  const work = await cloneRepo(repo, { token, ref: base });
  try {
    if (work.removedSymlinks) journal(`removed ${work.removedSymlinks} symlink(s) from the checkout`);
    const files = (await git(['ls-files'], { cwd: work.dir })).split('\n').filter(Boolean);
    journal(`${files.length} files on ${work.base}`);

    const listing = files.slice(0, 400).join('\n');
    const planRes = await ai.generate({ system: PLAN_SYSTEM, prompt: `Task: ${task}\n\nFiles (${files.length}${files.length > 400 ? ', first 400' : ''}):\n${listing}`, maxTokens: 1200 });
    const plan = extractJson(planRes.text);
    const tasks = (Array.isArray(plan?.tasks) ? plan.tasks : [{ title: 'change', files: [], instructions: task }])
      .slice(0, MAX_TASKS)
      .map((t, i) => ({ title: String(t.title || `task ${i + 1}`).slice(0, 80), files: (Array.isArray(t.files) ? t.files : []).map(String).slice(0, 8), instructions: String(t.instructions || task) }));
    journal(`planner (${planRes.via}, ${planRes.model}): ${plan?.summary ?? 'one task'}; ${tasks.length} coder(s)`);
    for (const t of tasks) journal(`  - ${t.title}: ${t.files.join(', ') || '(new files)'}`);

    const results = await pool(tasks, 3, async (t, i) => {
      const name = `coder-${i + 1}`;
      journal(`[${name}] start: ${t.title}`);
      const r = await runCoder({
        provider: ai.provider,
        cwd: work.dir,
        name,
        instructions: coderInstructions(t.files, extra),
        task: `Overall task: ${task}\n\nYour part: ${t.title}\n${t.instructions}\nFiles: ${t.files.join(', ')}`,
        onEvent: coderEventLogger(journal, name),
      });
      journal(`[${name}] done${r.error ? ` (${r.error})` : ''}: ${String(r.text).slice(0, 300)}`);
      let note = String(r.text).slice(0, 600);
      // Small models often describe a change instead of making it. When the agent
      // left its files untouched, fall back to whole-file mode, escalating once.
      const touched = t.files.length ? (await git(['status', '--porcelain', '--', ...t.files], { cwd: work.dir })).trim() : 'n/a';
      if (!touched && t.files.length) {
        journal(`[${name}] no edits from the tool loop; switching to whole-file mode`);
        for (const file of t.files.slice(0, 3)) {
          for (let attempt = 1; attempt <= 2; attempt++) {
            const w = await rewriteFile({ ai, cwd: work.dir, file, instructions: coderInstructions([file], extra), task: `Overall task: ${task}\n\nYour part: ${t.title}\n${t.instructions}`, escalate: attempt === 2 }).catch((e) => ({ changed: false, reason: e.message }));
            journal(`[${name}] ${file} whole-file attempt ${attempt} via ${w.via ?? '-'}: ${w.changed ? 'written' : w.reason}`);
            const bad = w.changed && /\.(c|m)?js$/.test(file) ? await syntaxError(path.join(work.dir, file)) : null;
            if (bad) {
              journal(`[${name}] ${file} does not parse (${bad.split('\n')[0]}); reverting`);
              await git(['checkout', '--', file], { cwd: work.dir }).catch(() => rm(path.join(work.dir, file), { force: true }));
              continue;
            }
            if (w.changed) {
              note = `${note}\n(whole-file edit of ${file})`;
              break;
            }
          }
        }
      }
      return { title: t.title, files: t.files, note, error: r.error ?? null };
    });

    const diff = await diffOf(work.dir);
    if (!diff.trim()) {
      journal('no changes were made');
      return { repo: repo.full, summary: plan?.summary ?? null, tasks: results, diff: '', branch: null, pr: null };
    }
    journal(`diff: ${diff.split('\n').length} lines`);
    let pr = null;
    let branch = null;
    if (token) {
      branch = `devagents/${run.id.replace(/^r_/, '').toLowerCase()}`;
      const sha = await commitAndPush(work.dir, { branch, message: `${String(plan?.summary || task).slice(0, 70)}\n\nMade by dev.agents run ${run.id} (https://dev.agents.pit.world/runs/${run.id}).`, token });
      journal(`pushed ${branch} (${sha?.slice(0, 10)})`);
      pr = await openPr({
        repo,
        token,
        head: branch,
        base: work.base,
        title: String(plan?.summary || task).slice(0, 120),
        body: `${task}\n\n### Plan\n${results.map((r) => `- **${r.title}** (${r.files.join(', ') || 'new files'}): ${r.note.replace(/\n/g, ' ').slice(0, 300)}`).join('\n')}\n\nMade by [dev.agents](https://dev.agents.pit.world) run \`${run.id}\`: planner + ${results.length} parallel coder agent(s) on the c0mpute network. Full transcript: https://dev.agents.pit.world/runs/${run.id}\n\nReview before merging: the agents could not run your tests.`,
      });
      journal(`opened ${pr.url}`);
      await emit('pr.opened', { run: run.id, repo: repo.full, url: pr.url, number: pr.number, branch });
    } else journal('GitHub is not connected: diff only, no pull request (connect it on the Account page or with `devagents connect github`)');
    return { repo: repo.full, summary: plan?.summary ?? null, tasks: results, diff: diff.slice(0, 200_000), branch, pr };
  } finally {
    await work.cleanup();
  }
}
