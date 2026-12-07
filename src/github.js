// Git + GitHub for Code and Secure runs. The person's GitHub token is used for
// this run only: never stored, never written to .git/config, scrubbed from the
// journal. Repos are cloned into WORK_DIR and removed when the run ends.
import { execFile } from 'node:child_process';
import { mkdtemp, rm, readdir, lstat, unlink } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const WORK = process.env.WORK_DIR || '/work';
const API = process.env.GITHUB_API || 'https://api.github.com';

export function parseRepo(input) {
  const s = String(input ?? '').trim().replace(/\.git$/, '');
  const m = s.match(/^(?:https?:\/\/github\.com\/)?([A-Za-z0-9-_.]+)\/([A-Za-z0-9-_.]+)\/?$/);
  if (!m || m[1].startsWith('.') || m[2].startsWith('.')) return null;
  return { owner: m[1], repo: m[2], full: `${m[1]}/${m[2]}` };
}

// Credential shapes that must never reach a journal or an error a person reads
// (a provider error once echoed the whole Authorization header back).
const SECRET_SHAPES = /\b(?:ik_live_|ik_test_|ifc_|sk-ant-[a-z0-9]*-?|sk-(?:proj-)?|c0k_|c0s_|dak_|das_|dapub_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|whsec_|cp_live_|xox[abp]-)[A-Za-z0-9_\-]{8,}/g;

export const scrub = (text, token) => {
  let s = String(text);
  if (token) s = s.split(token).join('***');
  return s.replace(SECRET_SHAPES, (m) => `${m.slice(0, 4)}***`);
};

function authArgs(token) {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`];
}

export function git(args, { cwd, token, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...authArgs(token), ...args],
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'dev.agents', GIT_AUTHOR_EMAIL: 'bot@dev.agents.pit.world', GIT_COMMITTER_NAME: 'dev.agents', GIT_COMMITTER_EMAIL: 'bot@dev.agents.pit.world' } },
      (err, stdout, stderr) => {
        if (err) reject(new Error(scrub(`git ${args[0]} failed: ${stderr || err.message}`, token).slice(0, 2000)));
        else resolve(String(stdout));
      },
    );
  });
}

/** Remove every symlink in the tree, so no agent tool can follow one out of the repo. */
export async function dropSymlinks(dir) {
  let n = 0;
  async function walk(d) {
    for (const e of await readdir(d)) {
      if (e === '.git') continue;
      const p = path.join(d, e);
      const st = await lstat(p);
      if (st.isSymbolicLink()) {
        await unlink(p);
        n++;
      } else if (st.isDirectory()) await walk(p);
    }
  }
  await walk(dir);
  return n;
}

export async function cloneRepo(repo, { token, ref } = {}) {
  mkdirSync(WORK, { recursive: true });
  const dir = await mkdtemp(path.join(WORK, 'run-'));
  const url = `https://github.com/${repo.full}.git`;
  const args = ['clone', '--depth', '20', ...(ref ? ['--branch', ref] : []), url, dir];
  try {
    await git(args, { token, timeoutMs: 180_000 });
  } catch (e) {
    // A connection that does not cover this repo can still read it when it is public.
    if (!token) throw e;
    await rm(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    await git(args, { timeoutMs: 180_000 });
  }
  const base = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).trim();
  const removed = await dropSymlinks(dir);
  return { dir, base, removedSymlinks: removed, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

/** Commit everything on a new branch and push it. Returns the commit sha, or null when nothing changed. */
export async function commitAndPush(dir, { branch, message, token }) {
  const status = (await git(['status', '--porcelain'], { cwd: dir })).trim();
  if (!status) return null;
  await git(['checkout', '-b', branch], { cwd: dir });
  await git(['add', '-A'], { cwd: dir });
  await git(['commit', '-m', message], { cwd: dir });
  const sha = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
  await git(['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir, token, timeoutMs: 180_000 });
  return sha;
}

export async function diffOf(dir) {
  await git(['add', '-A', '-N'], { cwd: dir }).catch(() => {});
  return git(['diff'], { cwd: dir });
}

export async function openPr({ repo, token, head, base, title, body, fetchImpl = fetch }) {
  const r = await fetchImpl(`${API}/repos/${repo.full}/pulls`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'dev.agents' },
    body: JSON.stringify({ title, head, base, body }),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`GitHub refused the pull request (${r.status}): ${d.message || ''}`.trim());
  return { url: d.html_url, number: d.number };
}
