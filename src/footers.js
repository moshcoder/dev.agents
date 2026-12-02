// Footers, in the fleet order for a Moshpit site: our own site footer, the
// Profullstack webring row (@profullstack/footer, server-rendered), then the
// pit.world global footer last (pit.world/snippets/footer.html).
import { footerHtml, footerHtmlSync } from '@profullstack/footer';

export const SITE = 'https://dev.agents.pit.world/';
const PIT_SNIPPET = 'https://pit.world/snippets/footer.html?site=dev.agents.pit.world';

const RING_OPTIONS = {
  site: SITE,
  links: [
    { label: 'API', href: 'https://dev.agents.pit.world/docs' },
    { label: 'CLI', href: 'https://www.npmjs.com/package/@profullstack/devagents' },
    { label: 'MCP', href: 'https://dev.agents.pit.world/docs#mcp' },
  ],
  since: 2026,
  tagline: 'agentic software toolchain on c0mpute',
};

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function siteFooter() {
  return `<div class="container stack site-footer" data-space="sm"><p class="muted"><strong>dev.agents</strong> runs its agents on the <a href="https://c0mpute.com">c0mpute</a> peer network, billed to your own c0mpute balance, and is itself hosted as a c0mpute App. Scanner: <a href="https://threatcrush.com">ThreatCrush</a>. Agent harness: <a href="https://moshcode.sh">moshcode</a>. Skill library includes <a href="https://github.com/kolega-ai/kolega-skills">kolega-skills</a> (Apache-2.0) and the <a href="https://nichedb.dev">NicheDB</a> agent, skill and command index. <a href="https://github.com/moshcoder/dev.agents">Source (MIT)</a>.</p></div>`;
}

let ring = footerHtmlSync({ ...RING_OPTIONS, version: 'bundled' });
let pit = '';

export async function refreshFooters(fetchImpl = fetch) {
  try {
    const next = await footerHtml(RING_OPTIONS);
    if (typeof next === 'string' && next.includes('/ring/profullstack')) ring = next;
  } catch {
    /* keep the last good copy */
  }
  try {
    const r = await fetchImpl(PIT_SNIPPET, { signal: AbortSignal.timeout(4000) });
    const html = r.ok ? (await r.text()).trim() : '';
    if (html.includes('data-pit-footer') && html.length < 64_000) pit = html;
  } catch {
    /* keep the last good copy */
  }
}

export function startFooterRefresh(everyMs = 30 * 60_000) {
  refreshFooters();
  const t = setInterval(refreshFooters, everyMs);
  t.unref?.();
}

export const allFooters = () => `${siteFooter()}\n${ring}\n${pit}`;
export { esc };
