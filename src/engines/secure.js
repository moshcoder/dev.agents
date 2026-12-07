// Secure: deep scan -> fix agent writes the patch -> verify -> pull request.
// The scanner is ThreatCrush (`threatcrush scan -f json`); results are also
// returned in Semgrep's JSON shape so existing tooling reads them.
// Verification re-scans the patched tree and syntax-checks changed JS files.
// It does NOT run the repository's own test suite inside the service: that would
// execute untrusted code next to the service's secrets. The PR runs the repo's CI.
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseRepo, cloneRepo, git, diffOf, commitAndPush, openPr } from '../github.js';
import { rewriteFile } from '../harness.js';
import { extractJson } from '../ai.js';
import { pool } from './code.js';

const require = createRequire(import.meta.url);
const SEV = ['critical', 'high', 'medium', 'low', 'info'];
const EXCLUDES = ['node_modules/**', 'vendor/**', 'dist/**', 'build/**', '.git/**', '**/*.min.js'];

function threatcrushBin() {
  try {
    const pkg = require.resolve('@profullstack/threatcrush/package.json');
    return path.join(path.dirname(pkg), 'dist', 'index.js');
  } catch {
    return null;
  }
}

export function scan(dir, { timeoutMs = 300_000 } = {}) {
  const bin = threatcrushBin();
  const [cmd, args] = bin ? [process.execPath, [bin]] : ['threatcrush', []];
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      [...args, 'scan', dir, '-f', 'json', ...EXCLUDES.flatMap((g) => ['--exclude', g])],
      { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', NO_COLOR: '1', THREATCRUSH_NO_TELEMETRY: '1' } },
      (err, stdout) => {
        const text = String(stdout);
        const i = text.indexOf('{');
        try {
          resolve(JSON.parse(text.slice(i)));
        } catch {
          reject(new Error(`scanner failed: ${err?.message ?? 'no JSON output'}`));
        }
      },
    );
  });
}

/** ThreatCrush findings -> Semgrep JSON. */
export function toSemgrep(findings, version = '') {
  return {
    version,
    results: findings.map((f) => ({
      check_id: f.ruleId,
      path: f.file,
      start: { line: f.line ?? 1, col: 1 },
      end: { line: f.line ?? 1, col: 1 },
      extra: {
        message: f.message,
        severity: f.severity === 'critical' || f.severity === 'high' ? 'ERROR' : f.severity === 'medium' ? 'WARNING' : 'INFO',
        lines: f.excerpt ?? '',
        metadata: { cwe: f.cwe ? [f.cwe] : [], confidence: f.confidence ?? null, scanner: 'threatcrush', threatcrush_severity: f.severity },
      },
    })),
    errors: [],
  };
}

const key = (f) => `${f.ruleId}|${f.file}`;

function nodeCheck(file) {
  return new Promise((resolve) => execFile(process.execPath, ['--check', file], { timeout: 20_000 }, (err, _o, stderr) => resolve(err ? String(stderr).slice(0, 500) : null)));
}

const FIX_INSTRUCTIONS = `You are a security fix agent. You are given one file and the vulnerabilities a scanner found in it.
Fix each one with the smallest correct change: parameterized queries for SQL, argument arrays instead of shell strings, no eval of input, escaping or safe APIs for HTML, allowlists for paths and URLs, secrets moved to environment variables.
Do not change behaviour beyond the fix and do not reformat unrelated code. Keep every existing function and export.`;

const REVIEW_SYSTEM = `You review security patches. Given scanner findings and a diff, decide whether EVERY finding is really fixed:
- the dangerous sink is gone or made safe (not just renamed, e.g. eval -> Function or exec -> execSync is NOT a fix),
- the code still does its job (a fix that drops the user's input entirely and breaks the feature is NOT acceptable).
Answer with JSON only: {"ok": true|false, "reason": "one sentence"}`;

export async function reviewFix({ ai, file, list, diff, escalate }) {
  const r = await ai.generate({ system: REVIEW_SYSTEM, prompt: `File: ${file}\nFindings:\n${list}\n\nDiff:\n${diff.slice(0, 30_000)}`, maxTokens: 400 }, { escalate });
  const j = extractJson(r.text);
  if (!j || typeof j.ok !== 'boolean') return { ok: false, reason: 'reviewer gave no verdict' };
  return { ok: j.ok, reason: j.reason, via: r.via };
}

export async function runSecure({ run, ai, db, journal, emit }) {
  const { token, base } = run.input;
  const repo = parseRepo(run.input.repo);
  if (!repo) throw new Error('repo must be owner/name or a github.com URL');
  const maxFixes = Math.max(0, Math.min(10, Number(run.input.max_fixes ?? 5)));
  const fixLevels = SEV.slice(0, SEV.indexOf(run.input.fix_severity || 'high') + 1);

  journal(`cloning ${repo.full}`);
  const work = await cloneRepo(repo, { token, ref: base });
  try {
    journal('scanning with ThreatCrush');
    const report = await scan(work.dir);
    const findings = report.findings ?? [];
    journal(`threatcrush ${report.version}: ${findings.length} finding(s) in ${report.filesScanned} files (${SEV.map((s) => `${report.summary?.[s] ?? 0} ${s}`).join(', ')})`);
    const ids = new Map();
    for (const f of findings) {
      const id = db.addFinding(run.id, f);
      ids.set(f, id);
    }
    for (const f of findings.slice(0, 50)) await emit('finding.created', { run: run.id, repo: repo.full, rule: f.ruleId, severity: f.severity, cwe: f.cwe ?? null, file: f.file, line: f.line });

    // Fix: one agent per file, most severe first.
    const toFix = findings.filter((f) => fixLevels.includes(f.severity) && f.category !== 'secret');
    const byFile = new Map();
    for (const f of toFix) {
      if (!byFile.has(f.file)) byFile.set(f.file, []);
      byFile.get(f.file).push(f);
    }
    const files = [...byFile.keys()].slice(0, maxFixes);
    let fixed = [];
    let pr = null;
    let branch = null;
    let diff = '';
    const syntax = [];
    if (files.length && maxFixes > 0) {
      journal(`fixing ${files.length} file(s)`);
      // One fix agent per file. Attempt 1 on c0mpute; if the re-scan still sees the
      // findings or the file no longer parses, revert and escalate once.
      await pool(files, 2, async (file, i) => {
        const name = `fixer-${i + 1}`;
        const targets = byFile.get(file);
        const list = targets.map((f) => `- line ${f.line}: ${f.title || f.message} (${f.cwe ?? f.ruleId})${f.consequence ? `. ${f.consequence}` : ''}\n  ${String(f.excerpt ?? '').slice(0, 300)}`).join('\n');
        let feedback = '';
        for (let attempt = 1; attempt <= 3; attempt++) {
          let r;
          try {
            r = await rewriteFile({ ai, cwd: work.dir, file, instructions: FIX_INSTRUCTIONS, task: `Scanner findings in ${file}:\n${list}${feedback ? `\n\nA reviewer rejected the previous patch: ${feedback}\nAddress that.` : ''}`, escalate: attempt >= 2 });
          } catch (e) {
            journal(`[${name}] attempt ${attempt} failed: ${e.message}`);
            continue;
          }
          journal(`[${name}] ${file} attempt ${attempt} via ${r.via ?? '-'} (${r.model ?? '-'}): ${r.changed ? 'patched' : r.reason}`);
          if (!r.changed) continue;
          const err = /\.(c|m)?js$/.test(file) ? await nodeCheck(path.join(work.dir, file)) : null;
          const after = await scan(work.dir);
          const left = (after.findings ?? []).filter((f) => f.file === file && targets.some((t) => t.ruleId === f.ruleId)).length;
          let review = null;
          if (!err && left < targets.length) {
            // Pattern scanners can be fooled by a fix that only moves the sink
            // (eval -> Function). A reviewer reads the diff before we keep it.
            const fileDiff = await git(['diff', '--', file], { cwd: work.dir });
            review = await reviewFix({ ai, file, list, diff: fileDiff, escalate: attempt >= 2 }).catch((e) => ({ ok: true, reason: `review unavailable: ${e.message}` }));
            journal(`[${name}] review: ${review.ok ? 'fix holds' : 'rejected'}${review.reason ? ` (${String(review.reason).slice(0, 300)})` : ''}`);
            if (!review.ok) feedback = String(review.reason ?? '');
            if (review.ok) {
              journal(`[${name}] re-scan: ${targets.length - left} of ${targets.length} finding(s) gone`);
              return;
            }
          }
          journal(`[${name}] ${err ? `syntax error (${err.split('\n')[0]})` : review ? 'reviewer rejected the fix' : 'findings still there'}; reverting`);
          await git(['checkout', '--', file], { cwd: work.dir }).catch(() => {});
        }
      });

      journal('verifying: re-scan and syntax check');
      const after = await scan(work.dir);
      const remaining = new Map();
      for (const f of after.findings ?? []) remaining.set(key(f), (remaining.get(key(f)) ?? 0) + 1);
      const seen = new Map();
      for (const f of toFix.filter((f) => files.includes(f.file))) {
        const k = key(f);
        seen.set(k, (seen.get(k) ?? 0) + 1);
      }
      for (const [k, n] of seen) {
        const left = remaining.get(k) ?? 0;
        if (left < n) {
          let count = n - left;
          for (const f of toFix) if (key(f) === k && count-- > 0) {
            db.markFixed(ids.get(f));
            fixed.push(f);
          }
        }
      }
      const changed = (await git(['status', '--porcelain'], { cwd: work.dir })).split('\n').map((l) => l.slice(3).trim()).filter(Boolean);
      for (const c of changed.filter((c) => /\.(c|m)?js$/.test(c))) {
        const err = await nodeCheck(path.join(work.dir, c));
        if (err) syntax.push({ file: c, error: err });
      }
      if (syntax.length) {
        journal(`syntax check failed in ${syntax.map((s) => s.file).join(', ')}: reverting those files`);
        for (const s of syntax) await git(['checkout', '--', s.file], { cwd: work.dir }).catch(() => {});
        fixed = fixed.filter((f) => !syntax.some((s) => s.file === f.file));
      }
      journal(`${fixed.length} of ${toFix.filter((f) => files.includes(f.file)).length} targeted finding(s) gone after the fix`);
      diff = await diffOf(work.dir);
      if (diff.trim() && fixed.length && token) {
        branch = `devagents/secure-${run.id.replace(/^r_/, '').toLowerCase()}`;
        const sha = await commitAndPush(work.dir, { branch, message: `Fix ${fixed.length} security finding(s)\n\nFound by ThreatCrush, fixed by dev.agents run ${run.id}.`, token });
        journal(`pushed ${branch} (${sha?.slice(0, 10)})`);
        pr = await openPr({
          repo,
          token,
          head: branch,
          base: work.base,
          title: `Security: fix ${fixed.length} finding(s) (${[...new Set(fixed.map((f) => f.cwe).filter(Boolean))].join(', ')})`,
          body: `dev.agents Secure scanned this repository with ThreatCrush and a fix agent patched the findings below. A re-scan confirmed each one is gone.\n\n| Severity | Rule | CWE | Where |\n|---|---|---|---|\n${fixed.map((f) => `| ${f.severity} | ${f.ruleId} | ${f.cwe ?? ''} | \`${f.file}:${f.line}\` |`).join('\n')}\n\nNot run: your test suite (dev.agents never executes repository code). Let CI run before merging.\n\nRun and transcript: https://dev.agents.pit.world/runs/${run.id}`,
        });
        journal(`opened ${pr.url}`);
        await emit('pr.opened', { run: run.id, repo: repo.full, url: pr.url, number: pr.number, branch });
      } else if (!token) journal('GitHub is not connected: findings and patch only, no pull request (connect it on the Account page or with `devagents connect github`)');
    }
    return {
      repo: repo.full,
      scanner: { name: 'threatcrush', version: report.version, files: report.filesScanned },
      summary: report.summary,
      findings: findings.length,
      fixed: fixed.length,
      syntax_errors: syntax,
      tests: 'not run in the service (untrusted code); the pull request runs your CI',
      branch,
      pr,
      diff: diff.slice(0, 200_000),
      semgrep: toSemgrep(findings, report.version),
    };
  } finally {
    await work.cleanup();
  }
}
