// One SQLite file in /data (c0mpute Apps snapshots it to the standbys).
// Accounts are bound to the c0mpute.com account id (never an email), runs keep
// their whole journal, and API tokens are stored as sha256 only.
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const newId = (n = 12) => randomBytes(n).toString('base64url');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  c0mpute_id TEXT UNIQUE,
  name TEXT NOT NULL,
  c0mpute_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  label TEXT NOT NULL,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_pending (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  next TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS github_connections (
  account_id TEXT PRIMARY KEY,
  github_id TEXT NOT NULL,
  login TEXT NOT NULL,
  access TEXT NOT NULL,
  refresh TEXT,
  access_expires_at INTEGER,
  refresh_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  title TEXT NOT NULL,
  input TEXT NOT NULL,
  output TEXT,
  error TEXT,
  journal TEXT NOT NULL DEFAULT '',
  house_funded INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_account ON runs(account_id, created_at DESC);
CREATE TABLE IF NOT EXISTS findings (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  cwe TEXT,
  file TEXT NOT NULL,
  line INTEGER,
  message TEXT NOT NULL,
  fixed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS findings_run ON findings(run_id);
CREATE TABLE IF NOT EXISTS builds (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  files TEXT NOT NULL,
  publish_status TEXT NOT NULL DEFAULT 'queued',
  site_id TEXT,
  hosting_url TEXT,
  publish_note TEXT,
  claimed_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  account_id TEXT NOT NULL,
  day TEXT NOT NULL,
  house_runs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day)
);
CREATE TABLE IF NOT EXISTS coinpay_events (
  id TEXT PRIMARY KEY,
  type TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export function openDb(file = process.env.DB_PATH || '/data/devagents.db') {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  // 0.1.1: publish attempts, so a failed publish is retried (3 tries, 10 min apart).
  try {
    db.exec('ALTER TABLE builds ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0');
  } catch {
    /* already there */
  }
  // 0.2.0: OAuth state rows also carry GitHub connects (bound to an account).
  for (const col of ['account_id TEXT', "kind TEXT NOT NULL DEFAULT 'signin'"]) {
    try {
      db.exec(`ALTER TABLE oauth_pending ADD COLUMN ${col}`);
    } catch {
      /* already there */
    }
  }
  return wrap(db);
}

function wrap(db) {
  const now = () => Date.now();
  const one = (sql, ...a) => db.prepare(sql).get(...a) ?? null;
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const parse = (r) => r && { ...r, input: JSON.parse(r.input), output: r.output ? JSON.parse(r.output) : null };

  return {
    raw: db,

    // accounts
    accountByC0mpute: (cid) => one('SELECT * FROM accounts WHERE c0mpute_id = ?', cid),
    account: (id) => one('SELECT * FROM accounts WHERE id = ?', id),
    upsertAccount({ c0mputeId, name }) {
      const found = one('SELECT * FROM accounts WHERE c0mpute_id = ?', c0mputeId);
      if (found) {
        run('UPDATE accounts SET name = ? WHERE id = ?', name, found.id);
        return { ...found, name };
      }
      const id = newId(9);
      run('INSERT INTO accounts (id, c0mpute_id, name, created_at) VALUES (?, ?, ?, ?)', id, c0mputeId, name, now());
      return this.account(id);
    },
    setC0mputeKey: (id, wrapped) => run('UPDATE accounts SET c0mpute_key = ? WHERE id = ?', wrapped, id),

    // browser sessions
    createSession(accountId, days = 30) {
      const token = `das_${newId(24)}`;
      run('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)', sha256(token), accountId, now(), now() + days * 86400_000);
      return token;
    },
    sessionAccount(token) {
      const s = one('SELECT * FROM sessions WHERE hash = ? AND expires_at > ?', sha256(token), now());
      return s ? this.account(s.account_id) : null;
    },
    dropSession: (token) => run('DELETE FROM sessions WHERE hash = ?', sha256(token)),

    // API tokens (CLI, MCP, scripts)
    createToken(accountId, label = 'api') {
      const token = `dak_${newId(24)}`;
      run('INSERT INTO tokens (hash, account_id, label, prefix, created_at) VALUES (?, ?, ?, ?, ?)', sha256(token), accountId, String(label).slice(0, 60), token.slice(0, 10), now());
      return token;
    },
    tokenAccount(token) {
      const t = one('SELECT * FROM tokens WHERE hash = ?', sha256(token));
      if (!t) return null;
      run('UPDATE tokens SET last_used_at = ? WHERE hash = ?', now(), t.hash);
      return this.account(t.account_id);
    },
    tokens: (accountId) => all('SELECT prefix, label, created_at, last_used_at, hash FROM tokens WHERE account_id = ? ORDER BY created_at DESC', accountId),
    revokeToken: (accountId, prefix) => run('DELETE FROM tokens WHERE account_id = ? AND prefix = ?', accountId, prefix).changes,

    // OAuth state
    addPending: (state, verifier, next, { accountId = null, kind = 'signin' } = {}) =>
      run('INSERT INTO oauth_pending (state, verifier, next, created_at, account_id, kind) VALUES (?, ?, ?, ?, ?, ?)', state, verifier, next ?? null, now(), accountId, kind),
    /** Single use, 15 minutes, and only for the flow that made it (a GitHub state is no sign-in state). */
    takePending(state, kind = 'signin') {
      const p = one('SELECT * FROM oauth_pending WHERE state = ? AND kind = ? AND created_at > ?', state, kind, now() - 15 * 60_000);
      run('DELETE FROM oauth_pending WHERE state = ? OR created_at < ?', state, now() - 15 * 60_000);
      return p;
    },

    // server settings (values arrive already wrapped with the KEK)
    setting: (key) => one('SELECT value FROM settings WHERE key = ?', key)?.value ?? null,
    setSetting: (key, value) => run('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at', key, value, now()),

    // GitHub connection (tokens arrive already wrapped with the KEK)
    github: (accountId) => one('SELECT * FROM github_connections WHERE account_id = ?', accountId),
    saveGithub: (accountId, { githubId, login, access, refresh, accessExpiresAt, refreshExpiresAt }) =>
      run(
        `INSERT INTO github_connections (account_id, github_id, login, access, refresh, access_expires_at, refresh_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_id) DO UPDATE SET github_id = excluded.github_id, login = excluded.login, access = excluded.access, refresh = excluded.refresh,
           access_expires_at = excluded.access_expires_at, refresh_expires_at = excluded.refresh_expires_at, updated_at = excluded.updated_at,
           created_at = CASE WHEN github_connections.github_id = excluded.github_id THEN github_connections.created_at ELSE excluded.created_at END`,
        accountId, githubId, login, access, refresh ?? null, accessExpiresAt ?? null, refreshExpiresAt ?? null, now(), now(),
      ),
    dropGithub: (accountId) => run('DELETE FROM github_connections WHERE account_id = ?', accountId).changes,

    // runs
    createRun({ accountId, kind, title, input }) {
      const id = `r_${newId(9)}`;
      run('INSERT INTO runs (id, account_id, kind, status, title, input, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, accountId, kind, 'queued', String(title).slice(0, 200), JSON.stringify(input), now(), now());
      return this.run(id);
    },
    run: (id) => parse(one('SELECT * FROM runs WHERE id = ?', id)),
    runs: (accountId, limit = 50) => all('SELECT id, kind, status, title, created_at, updated_at, error FROM runs WHERE account_id = ? ORDER BY created_at DESC LIMIT ?', accountId, limit),
    queuedRuns: () => all("SELECT id FROM runs WHERE status = 'queued' ORDER BY created_at").map((r) => r.id),
    setRun(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.length) return;
      const vals = keys.map((k) => (k === 'output' ? JSON.stringify(fields[k]) : fields[k]));
      run(`UPDATE runs SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`, ...vals, now(), id);
    },
    appendJournal: (id, line) => run("UPDATE runs SET journal = substr(journal || ?, -400000), updated_at = ? WHERE id = ?", line, now(), id),
    /** Re-apply `clean` to every stored error and journal (credential redaction). Returns rows changed. */
    scrubRuns(clean) {
      let n = 0;
      for (const r of all('SELECT id, error, journal FROM runs')) {
        const error = r.error == null ? null : clean(r.error);
        const journal = clean(r.journal);
        if (error !== r.error || journal !== r.journal) {
          run('UPDATE runs SET error = ?, journal = ? WHERE id = ?', error, journal, r.id);
          n++;
        }
      }
      return n;
    },
    failInterrupted: () => run("UPDATE runs SET status = 'failed', error = 'the server restarted during this run; start it again (nothing was charged)', updated_at = ? WHERE status = 'running'", now()),

    // findings
    addFinding(runId, f) {
      const id = `f_${newId(8)}`;
      run('INSERT INTO findings (id, run_id, rule_id, severity, cwe, file, line, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', id, runId, f.ruleId, f.severity, f.cwe ?? null, f.file, f.line ?? null, String(f.message).slice(0, 1000));
      return id;
    },
    markFixed: (id) => run('UPDATE findings SET fixed = 1 WHERE id = ?', id),
    findings: (runId) => all('SELECT * FROM findings WHERE run_id = ? ORDER BY CASE severity WHEN \'critical\' THEN 0 WHEN \'high\' THEN 1 WHEN \'medium\' THEN 2 WHEN \'low\' THEN 3 ELSE 4 END, file, line', runId),

    // builds + the c0mpute hosting publish queue
    createBuild({ runId, accountId, files }) {
      const id = `b_${newId(8)}`;
      run('INSERT INTO builds (id, run_id, account_id, files, created_at) VALUES (?, ?, ?, ?, ?)', id, runId, accountId, JSON.stringify(files), now());
      return id;
    },
    build(id) {
      const b = one('SELECT * FROM builds WHERE id = ?', id);
      return b && { ...b, files: JSON.parse(b.files) };
    },
    buildForRun: (runId) => one('SELECT id, publish_status, site_id, hosting_url, publish_note FROM builds WHERE run_id = ?', runId),
    claimBuild() {
      const b = one(
        "SELECT id FROM builds WHERE attempts < 3 AND (publish_status = 'queued' OR (publish_status = 'publishing' AND claimed_at < ?) OR (publish_status = 'failed' AND claimed_at < ?)) ORDER BY created_at LIMIT 1",
        now() - 30 * 60_000,
        now() - 10 * 60_000,
      );
      if (!b) return null;
      run("UPDATE builds SET publish_status = 'publishing', claimed_at = ?, attempts = attempts + 1 WHERE id = ?", now(), b.id);
      return this.build(b.id);
    },
    finishBuild: (id, { ok, siteId, url, note }) =>
      run('UPDATE builds SET publish_status = ?, site_id = ?, hosting_url = ?, publish_note = ? WHERE id = ?', ok ? 'published' : 'failed', siteId ?? null, url ?? null, note ? String(note).slice(0, 500) : null, id),

    // free tier on house compute
    houseRunsToday: (accountId) => one('SELECT house_runs FROM usage WHERE account_id = ? AND day = ?', accountId, new Date().toISOString().slice(0, 10))?.house_runs ?? 0,
    countHouseRun: (accountId) =>
      run('INSERT INTO usage (account_id, day, house_runs) VALUES (?, ?, 1) ON CONFLICT(account_id, day) DO UPDATE SET house_runs = house_runs + 1', accountId, new Date().toISOString().slice(0, 10)),

    // CoinPay webhook log (idempotent on the event id)
    recordCoinpay: (id, type, body) => run('INSERT OR IGNORE INTO coinpay_events (id, type, body, created_at) VALUES (?, ?, ?, ?)', id, type ?? null, body, now()).changes,
  };
}
