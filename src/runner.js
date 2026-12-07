// Runs execute in the background (the c0mpute gateway closes a request after
// ~15 s, and agent runs take minutes), a few at a time, journaled line by line.
import { unwrapKey } from './ai.js';
import { runBuild } from './engines/build.js';
import { runCode } from './engines/code.js';
import { runSecure } from './engines/secure.js';
import { scrub } from './github.js';

export const KINDS = ['build', 'code', 'secure'];
const ENGINES = { build: runBuild, code: runCode, secure: runSecure };

export function createRunner({ db, ai, kek, library, hooks, github, publicUrl, env = process.env, log = console.log }) {
  const concurrency = Number(env.RUN_CONCURRENCY) || 2;
  const freePerDay = Number(env.FREE_RUNS_PER_DAY ?? 5);
  const secrets = new Map(); // runId -> GitHub token, memory only
  let active = 0;

  const emit = async (accountId, type, data) => {
    try {
      await hooks?.emit(accountId, type, data, { subject: data.run ? `run:${data.run}` : undefined });
    } catch (e) {
      log(`webhook emit ${type} failed: ${e.message}`);
    }
  };

  async function execute(id) {
    const run = db.run(id);
    if (!run || run.status !== 'queued') return;
    const account = db.account(run.account_id);
    let token = secrets.get(id) ?? null;
    secrets.delete(id);
    // No token sent with the run: use the account's GitHub connection (refreshed here).
    let connection = null;
    let connectNote = null;
    if (!token && run.kind !== 'build' && github) {
      try {
        connection = await github.tokenFor(account.id);
        token = connection?.token ?? null;
      } catch (e) {
        connectNote = e.message;
      }
    }
    const journal = (line) => db.appendJournal(id, `${new Date().toISOString().slice(11, 19)} ${scrub(line, token)}\n`);
    const userKey = unwrapKey(kek, account.id, account.c0mpute_key);
    const houseAllowed = db.houseRunsToday(account.id) < freePerDay;
    let usedHouse = false;
    const calls = [];
    const handle = ai.forRun({
      userKey,
      houseAllowed,
      onCall: (r) => {
        calls.push({ via: r.via, model: r.model });
        if (!r.via.includes('your balance') && !usedHouse) {
          usedHouse = true;
          db.countHouseRun(account.id);
          db.setRun(id, { house_funded: 1 });
        }
      },
    });
    db.setRun(id, { status: 'running' });
    journal(`${run.kind} run started; models: ${userKey ? 'your c0mpute balance first' : 'no c0mpute key'}${houseAllowed ? `, free tier available (${freePerDay}/day)` : ', free tier used up today'}`);
    if (connection) journal(`GitHub: using your connection (@${connection.login})`);
    else if (connectNote) journal(`GitHub: ${connectNote}; continuing without it`);
    try {
      const output = await ENGINES[run.kind]({
        run: { ...run, input: { ...run.input, token } },
        ai: handle,
        db,
        library,
        publicUrl,
        journal,
        emit: (type, data) => emit(account.id, type, data),
      });
      output.models = summarize(calls);
      db.setRun(id, { status: 'done', output });
      journal('done');
      await emit(account.id, 'run.completed', { run: id, kind: run.kind, status: 'done', url: `${publicUrl}/runs/${id}` });
    } catch (e) {
      let message = scrub(e.message || String(e), token).slice(0, 1000);
      // The GitHub App only reaches repositories it is installed on.
      if (connection && /git push failed|refused the pull request \((403|404)\)|not accessible by integration/i.test(message)) {
        message += ` | dev.agents is not installed on that repository (or @${connection.login} cannot write to it).${github.installUrl ? ` Install it: ${github.installUrl}` : ''}`;
      }
      db.setRun(id, { status: 'failed', error: message, ...(e.topUp ? { output: { top_up_url: e.topUp } } : {}) });
      journal(`failed: ${message}`);
      await emit(account.id, 'run.completed', { run: id, kind: run.kind, status: 'failed', error: message, url: `${publicUrl}/runs/${id}` });
    }
  }

  function pump() {
    while (active < concurrency) {
      const next = db.queuedRuns().find((id) => !running.has(id));
      if (!next) return;
      running.add(next);
      active++;
      execute(next)
        .catch((e) => log(`run ${next} crashed: ${e.stack || e}`))
        .finally(() => {
          running.delete(next);
          active--;
          pump();
        });
    }
  }
  const running = new Set();

  return {
    freePerDay,
    /** Queue a run. `token` (GitHub) is held in memory for this run only. */
    start({ accountId, kind, title, input, token }) {
      if (!KINDS.includes(kind)) throw new Error(`kind must be one of ${KINDS.join(', ')}`);
      const run = db.createRun({ accountId, kind, title, input });
      if (token) secrets.set(run.id, token);
      setImmediate(pump);
      return run;
    },
    pump,
    recover() {
      db.failInterrupted();
      const cleaned = db.scrubRuns((s) => scrub(s));
      if (cleaned) log(`redacted credentials in ${cleaned} stored run(s)`);
      // queued runs that needed a token lost it with the restart
      for (const id of db.queuedRuns()) {
        const r = db.run(id);
        if (r.input.needs_token) db.setRun(id, { status: 'failed', error: 'the server restarted before this run began; start it again' });
      }
      pump();
    },
  };
}

function summarize(calls) {
  const m = new Map();
  for (const c of calls) {
    const k = `${c.via} / ${c.model}`;
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return [...m].map(([k, n]) => ({ model: k, calls: n }));
}
