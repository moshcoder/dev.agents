import { serve } from '@hono/node-server';
import { openDb } from './db.js';
import { createAi, kekFrom } from './ai.js';
import { createAuth } from './auth.js';
import { createGithub } from './github-oauth.js';
import { createLibrary } from './library.js';
import { createRunner } from './runner.js';
import { createApp, createHooks } from './app.js';
import { startFooterRefresh } from './footers.js';

const env = process.env;
const publicUrl = (env.PUBLIC_URL || 'https://dev.agents.pit.world').replace(/\/+$/, '');
const kek = kekFrom(env);
if (!kek) console.warn('DEVAGENTS_KEK is not set (32 bytes, base64): sign-in is off');

const db = openDb();
const hooks = createHooks(db, publicUrl).start();
const library = createLibrary();
const ai = createAi({ env });
const auth = createAuth({ db, env, kek, publicUrl });
const github = createGithub({ db, env, kek, publicUrl });
if (!github.configured()) console.warn('GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET are not set: Connect GitHub is off (runs return a diff only)');
const runner = createRunner({ db, ai, kek, library, hooks, github, publicUrl, env });
const { app } = createApp({ db, auth, github, runner, library, hooks, publicUrl, kek, env });

runner.recover();
// Warm the NicheDB answers the pages ask for first (cold searches take 6-10 s).
for (const q of ['code review', 'security audit', 'testing', 'frontend', 'devops']) library.search(q, { limit: 30 }).catch(() => {});
startFooterRefresh();

const port = Number(env.PORT) || 8080;
serve({ fetch: app.fetch, port, hostname: env.HOST || '0.0.0.0' }, () => console.log(`dev.agents on :${port} (${publicUrl})`));
