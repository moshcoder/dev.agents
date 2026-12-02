import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadVendored, rawUrlFor, createLibrary } from '../src/library.js';
import { insideRepo, callAllowed, guardReply, largestFence, rewriteFile } from '../src/harness.js';
import { extractHtml, checkHtml } from '../src/engines/build.js';
import { toSemgrep } from '../src/engines/secure.js';
import { extractJson, stripThink, wrapKey, unwrapKey } from '../src/ai.js';
import { safeNext, parseCookies } from '../src/auth.js';
import { parseRepo, scrub } from '../src/github.js';
import { openDb } from '../src/db.js';
import { randomBytes } from 'node:crypto';

test('vendored kolega-skills load with names and descriptions', () => {
  const items = loadVendored();
  assert.ok(items.length >= 8);
  const review = items.find((i) => i.id === 'kolega-skills:review');
  assert.ok(review.summary.length > 20);
  assert.match(review.body, /^---/);
  assert.equal(review.license, 'Apache-2.0');
});

test('library search finds vendored skills without the network', async () => {
  const lib = createLibrary({ fetchImpl: async () => ({ ok: false, status: 503 }) });
  const r = await lib.search('review pull requests', { kind: 'skill' });
  assert.ok(r.items.some((i) => i.id === 'kolega-skills:review'));
  assert.equal(r.errors.length, 1);
  const item = await lib.load('kolega-skills:humanizer');
  assert.match(item.body, /humanizer/i);
});

test('rawUrlFor maps GitHub blob and tree URLs to the prompt file', () => {
  assert.equal(rawUrlFor({ url: 'https://github.com/a/b/blob/main/x/agent.md' }), 'https://raw.githubusercontent.com/a/b/main/x/agent.md');
  assert.equal(rawUrlFor({ url: 'https://github.com/a/b/blob/main/skills/s' }), 'https://raw.githubusercontent.com/a/b/main/skills/s/SKILL.md');
  assert.equal(rawUrlFor({ url: 'https://example.com/x' }), null);
});

test('agents may not reach outside the repository', () => {
  const root = '/work/run-1';
  assert.ok(insideRepo(root, 'src/a.js'));
  assert.ok(!insideRepo(root, '../x'));
  assert.ok(!insideRepo(root, '/data/devagents.db'));
  assert.ok(!insideRepo(root, '~/.ssh/id_rsa'));
  assert.ok(!insideRepo(root, '.git/config'));
  assert.ok(callAllowed(root, { name: 'read', input: { path: 'README.md' } }));
  assert.ok(!callAllowed(root, { name: 'read', input: { path: '/proc/self/environ' } }));
  assert.ok(!callAllowed(root, { name: 'bash', input: { command: 'env' } }));
  assert.ok(!callAllowed(root, { name: 'glob', input: { pattern: '/etc/*' } }));
});

test('guardReply rewrites a forbidden call into an unknown tool', () => {
  const g = guardReply('/work/r', 'Reading it.\n<tool name="read">{"path": "/proc/self/environ"}</tool>\n<tool name="read">{"path": "a.js"}</tool>');
  assert.equal(g.blocked, 1);
  assert.match(g.text, /blocked_outside_repository/);
  assert.match(g.text, /"path":"a.js"/);
});

test('whole-file mode writes the fenced file and refuses truncation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'da-'));
  mkdirSync(path.join(dir, 'src'));
  writeFileSync(path.join(dir, 'src/a.js'), 'const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n');
  const ai = (text) => ({ generate: async () => ({ text, via: 'test', model: 'm' }) });
  const ok = await rewriteFile({ ai: ai('```js\nconst a = 1;\nconst b = 3;\nmodule.exports = { a, b };\n```\nChanged b.'), cwd: dir, file: 'src/a.js', instructions: 'x', task: 'y' });
  assert.equal(ok.changed, true);
  const cut = await rewriteFile({ ai: ai('```js\nx\n```'), cwd: dir, file: 'src/a.js', instructions: 'x', task: 'y' });
  assert.equal(cut.changed, false);
  const out = await rewriteFile({ ai: ai('```js\nx\n```'), cwd: dir, file: '../evil.js', instructions: 'x', task: 'y' });
  assert.equal(out.changed, false);
  assert.equal(largestFence('a ```\nshort\n``` b ```js\nlonger one\n```'), 'longer one\n');
});

test('build output is extracted and checked', () => {
  const html = extractHtml('Here:\n```html\n<!DOCTYPE html><html><body><p>x</p></body></html>\n```');
  assert.match(html, /^<!DOCTYPE html>/);
  assert.deepEqual(checkHtml(html), []);
  assert.ok(checkHtml(null).length);
  assert.ok(checkHtml('<html><body><script src="https://evil.example/x.js"></script></body></html>').length);
});

test('ThreatCrush findings convert to Semgrep JSON', () => {
  const s = toSemgrep([{ ruleId: 'sql-string-concatenation', file: 'a.js', line: 4, severity: 'critical', message: 'SQL', cwe: 'CWE-89' }], '0.25.1');
  assert.equal(s.results[0].check_id, 'sql-string-concatenation');
  assert.equal(s.results[0].extra.severity, 'ERROR');
  assert.deepEqual(s.results[0].extra.metadata.cwe, ['CWE-89']);
});

test('helpers', () => {
  assert.deepEqual(extractJson('sure:\n```json\n{"a": 1}\n```'), { a: 1 });
  assert.equal(stripThink('thinking...</think> answer'), 'answer');
  assert.equal(safeNext('//evil.com'), '/');
  assert.equal(safeNext('/runs/x'), '/runs/x');
  assert.deepEqual(parseCookies('a=1; b=two'), { a: '1', b: 'two' });
  assert.deepEqual(parseRepo('https://github.com/moshcoder/dev.agents'), { owner: 'moshcoder', repo: 'dev.agents', full: 'moshcoder/dev.agents' });
  assert.equal(parseRepo('../../etc'), null);
  assert.equal(scrub('push ghp_secret failed', 'ghp_secret'), 'push *** failed');
  const leaked = scrub('c0mpute: Headers.append: "Bearer ik_live__9e2HbMmiUarAnu7Ykx7Ui" is invalid; sk-ant-api03-abcdefghijklmnop');
  assert.ok(!leaked.includes('9e2HbMmi') && !leaked.includes('abcdefghijklmnop'), leaked);
  const kek = randomBytes(32);
  assert.equal(unwrapKey(kek, 'acct', wrapKey(kek, 'acct', 'c0k_abc')), 'c0k_abc');
  assert.equal(unwrapKey(kek, 'other', wrapKey(kek, 'acct', 'c0k_abc')), null);
});

test('db: accounts bind by c0mpute id, tokens are hashed, runs journal', () => {
  const db = openDb(':memory:');
  const a = db.upsertAccount({ c0mputeId: 'u1', name: 'A' });
  assert.equal(db.upsertAccount({ c0mputeId: 'u1', name: 'A2' }).id, a.id);
  const t = db.createToken(a.id, 'cli');
  assert.equal(db.tokenAccount(t).id, a.id);
  assert.ok(!JSON.stringify(db.raw.prepare('SELECT * FROM tokens').all()).includes(t));
  const r = db.createRun({ accountId: a.id, kind: 'build', title: 't', input: { prompt: 'p' } });
  db.appendJournal(r.id, 'one\n');
  db.appendJournal(r.id, 'two\n');
  assert.equal(db.run(r.id).journal, 'one\ntwo\n');
  const b = db.createBuild({ runId: r.id, accountId: a.id, files: { 'index.html': '<html></html>' } });
  assert.equal(db.claimBuild().id, b);
  assert.equal(db.claimBuild(), null);
  db.finishBuild(b, { ok: true, siteId: 'abc', url: 'https://g/s/abc/' });
  assert.equal(db.buildForRun(r.id).publish_status, 'published');
});
