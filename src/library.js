// The Agents library: specialist agents, skills and commands to search and load.
//
// Sources:
// - kolega-skills (Apache-2.0, vendored in library/kolega-skills with its LICENSE; see NOTICE)
// - NicheDB collections skills / agents / commands (https://nichedb.dev, keyless), which
//   index public agent and skill repositories; "load" fetches the file from its repo.
//
// "Load" returns the prompt text (SKILL.md or the agent file) so a Build or Code run,
// or any agent through the API/MCP, can use it as instructions.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'library');
const NICHEDB = process.env.NICHEDB_URL || 'https://nichedb.dev';
const COLLECTIONS = ['skills', 'agents', 'commands'];

function frontMatter(md) {
  const m = String(md).match(/^---\n([\s\S]*?)\n---/);
  const out = {};
  if (!m) return out;
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([a-zA-Z_-]+):\s*(.*)$/);
    if (kv) out[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

export function loadVendored(root = ROOT) {
  const items = [];
  const dir = path.join(root, 'kolega-skills');
  if (!existsSync(dir)) return items;
  for (const name of readdirSync(dir).sort()) {
    const file = path.join(dir, name, 'SKILL.md');
    if (!existsSync(file)) continue;
    const body = readFileSync(file, 'utf8');
    const fm = frontMatter(body);
    items.push({
      id: `kolega-skills:${name}`,
      kind: 'skill',
      name: fm.name || name,
      title: fm.name || name,
      summary: fm.description || '',
      source: 'kolega-skills (Apache-2.0)',
      url: `https://github.com/kolega-ai/kolega-skills/tree/main/skills/${name}`,
      license: 'Apache-2.0',
      body,
    });
  }
  return items;
}

const words = (s) => String(s ?? '').toLowerCase().match(/[a-z0-9]+/g) ?? [];

function score(item, q) {
  const terms = words(q);
  if (!terms.length) return 1;
  const title = words(`${item.name} ${item.title}`).join(' ');
  const text = words(item.summary).join(' ');
  let s = 0;
  for (const t of terms) {
    if (title.includes(t)) s += 3;
    if (text.includes(t)) s += 1;
  }
  return s;
}

/** blob URL of a file or folder on GitHub -> raw URL of the prompt file. */
export function rawUrlFor(item) {
  const u = String(item.url || '');
  const m = u.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/(?:blob|tree)\/([^/]+)\/(.+)$/);
  if (!m) return null;
  const [, owner, repo, ref, p] = m;
  const file = /\.(md|markdown|txt|toml|ya?ml)$/i.test(p) ? p : `${p.replace(/\/$/, '')}/SKILL.md`;
  return `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${file}`;
}

export function createLibrary({ fetchImpl = fetch, root = ROOT } = {}) {
  const vendored = loadVendored(root);
  const cache = new Map(); // id -> item (from nichedb results), so load can find it

  // NicheDB search answers in under a second when warm and takes 6-10 s cold, and
  // the c0mpute gateway gives a request ~15 s. Keep answers for 6 h, serve a stale
  // one when a fresh fetch times out.
  const answers = new Map(); // `${collection}|${q}|${limit}` -> { at, items }
  async function nichedb(q, collection, limit) {
    const key = `${collection}|${String(q).toLowerCase().trim()}|${limit}`;
    const hit = answers.get(key);
    if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.items;
    const u = new URL(`${NICHEDB}/api/v1/search`);
    u.searchParams.set('q', q || collection);
    u.searchParams.set('collection', collection);
    u.searchParams.set('limit', String(limit));
    let r;
    try {
      r = await fetchImpl(u, { signal: AbortSignal.timeout(11_000), headers: { 'user-agent': 'dev.agents (+https://dev.agents.pit.world)' } });
      if (!r.ok) throw new Error(`nichedb ${r.status}`);
    } catch (e) {
      if (hit) return hit.items;
      throw e;
    }
    const d = await r.json();
    const items = mapItems(d, collection);
    if (answers.size > 2000) answers.clear();
    answers.set(key, { at: Date.now(), items });
    return items;
  }

  function mapItems(d, collection) {
    return (d.items ?? []).map((i) => {
      const item = {
        id: `nichedb:${i.id}`,
        kind: i.kind || collection.replace(/s$/, ''),
        name: i.data?.name || i.title,
        title: i.title,
        summary: String(i.summary || '').replace(/\\n/g, ' ').slice(0, 400),
        source: `nichedb ${collection}${i.data?.repo ? ` (${i.data.repo.replace('https://github.com/', '')})` : ''}`,
        url: i.url,
        license: i.data?.license || null,
        category: i.data?.category || null,
      };
      cache.set(item.id, item);
      return item;
    });
  }

  return {
    vendoredCount: vendored.length,

    /** Search everything. kind: skill | agent | command | all. */
    async search(q = '', { kind = 'all', limit = 20 } = {}) {
      limit = Math.max(1, Math.min(50, Number(limit) || 20));
      const kinds = kind === 'all' ? ['skill', 'agent', 'command'] : [kind];
      const local = vendored
        .filter((i) => kinds.includes(i.kind))
        .map((i) => ({ i, s: score(i, q) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .map(({ i }) => ({ ...i, body: undefined }));
      const remote = [];
      const errors = [];
      await Promise.all(
        COLLECTIONS.filter((c) => kinds.includes(c.replace(/s$/, ''))).map(async (c) => {
          try {
            remote.push(...(await nichedb(q, c, limit)));
          } catch (e) {
            errors.push(`${c}: ${e.message}`);
          }
        }),
      );
      // One ranking for both sources: title hits beat summary hits wherever they come from.
      const items = [...local, ...remote].map((i, n) => ({ i, n, s: score(i, q) })).sort((a, b) => b.s - a.s || a.n - b.n).map(({ i }) => i);
      return { q, items: items.slice(0, limit), errors };
    },

    /** The prompt text of one item. */
    async load(id) {
      const v = vendored.find((i) => i.id === id || i.name === id);
      if (v) return { ...v };
      let item = cache.get(id);
      if (!item && /^nichedb:\d+$/.test(id)) {
        const r = await fetchImpl(`${NICHEDB}/api/v1/items/${id.slice(8)}`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) {
          const d = await r.json();
          const i = d.item ?? d;
          item = { id, kind: i.kind, name: i.data?.name || i.title, title: i.title, summary: i.summary, source: `nichedb ${i.collection}`, url: i.url, license: i.data?.license ?? null };
        }
      }
      if (!item) return null;
      const raw = rawUrlFor(item);
      if (!raw) return { ...item, body: null, note: 'no loadable file for this item' };
      const r = await fetchImpl(raw, { signal: AbortSignal.timeout(10_000) });
      const body = r.ok ? (await r.text()).slice(0, 200_000) : null;
      return { ...item, raw_url: raw, body, ...(body ? {} : { note: `could not fetch ${raw} (${r.status})` }) };
    },
  };
}
