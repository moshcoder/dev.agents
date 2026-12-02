// Build: a prompt becomes a working single-page web app.
// plan (one model call) -> generate (one model call) -> check -> store -> served at
// /p/<build>/ from this c0mpute App at once, and queued for c0mpute hosting
// (a publisher node runs `c0mpute hosting publish`, see cli/ `devagents publisher`).
import { extractJson } from '../ai.js';

const MAX_HTML = 400_000;

export function extractHtml(text) {
  const s = String(text ?? '');
  const fence = s.match(/```(?:html)?\s*(<!doctype html[\s\S]*?<\/html>|<html[\s\S]*?<\/html>)\s*```/i);
  if (fence) return fence[1].trim();
  const a = s.search(/<!doctype html|<html[\s>]/i);
  const b = s.toLowerCase().lastIndexOf('</html>');
  if (a >= 0 && b > a) return s.slice(a, b + 7).trim();
  return null;
}

export function checkHtml(html) {
  const problems = [];
  if (!html) problems.push('no HTML document in the answer');
  else {
    if (html.length > MAX_HTML) problems.push(`page is over ${MAX_HTML} bytes`);
    if (!/<body[\s>]/i.test(html)) problems.push('no <body>');
    if (/<script[^>]+src=["']https?:\/\/(?!cdn\.jsdelivr\.net|unpkg\.com)/i.test(html)) problems.push('loads a script from an unknown host');
  }
  return problems;
}

const PLAN_SYSTEM = `You plan small web apps. Answer with JSON only:
{"name": "kebab-case-name", "title": "Human title", "summary": "one sentence", "features": ["..."], "data": "what the app stores in localStorage, or none"}
The app is ONE static HTML file with inline CSS and JavaScript, no build step, no server, no API keys. Keep it small and working.`;

const GEN_SYSTEM = `You write complete, working single-file web apps.
Rules:
- Output ONE complete HTML document from <!DOCTYPE html> to </html>, nothing else.
- Inline all CSS and JavaScript. No external scripts. Persist state in localStorage when useful.
- Use semantic HTML: header, main, section, form with labels, real buttons.
- Style it with this stylesheet, which is already designed: <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@profullstack/css@0.6.1/css/profullstack.css">
  Layout classes you may use: container, stack, cluster, grid (data-columns="2|3"), split, section, card, button, badge, alert, muted, eyebrow.
- Everything must work offline after load. Test your logic mentally before answering.`;

export async function runBuild({ run, ai, db, publicUrl, journal, library }) {
  const prompt = String(run.input.prompt ?? '').trim();
  if (prompt.length < 4) throw new Error('describe the app you want (prompt)');
  let extra = '';
  if (run.input.agent) {
    const item = await library.load(run.input.agent).catch(() => null);
    if (item?.body) {
      extra = `\n\nFollow these specialist instructions where they apply:\n${item.body.slice(0, 8000)}`;
      journal(`loaded agent ${item.id} (${item.title})`);
    }
  }

  journal('planning');
  const planRes = await ai.generate({ system: PLAN_SYSTEM, prompt: `App request: ${prompt}`, maxTokens: 700 });
  const plan = extractJson(planRes.text) ?? { name: 'app', title: prompt.slice(0, 60), summary: prompt, features: [] };
  plan.name = String(plan.name || 'app').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'app';
  journal(`plan (${planRes.via}, ${planRes.model}): ${JSON.stringify(plan).slice(0, 600)}`);

  let html = null;
  let problems = [];
  for (let attempt = 1; attempt <= 2 && !html; attempt++) {
    journal(`generating (attempt ${attempt})`);
    const genRes = await ai.generate({
      system: GEN_SYSTEM + extra,
      prompt: `Build this app.\nRequest: ${prompt}\nPlan: ${JSON.stringify(plan)}${problems.length ? `\nYour last answer had problems: ${problems.join('; ')}. Fix them.` : ''}`,
      maxTokens: 6000,
    });
    const candidate = extractHtml(genRes.text);
    problems = checkHtml(candidate);
    journal(`generated ${candidate?.length ?? 0} bytes via ${genRes.via} (${genRes.model})${problems.length ? `; problems: ${problems.join('; ')}` : ''}`);
    if (!problems.length) html = candidate;
  }
  if (!html) throw new Error(`the model did not produce a working page: ${problems.join('; ')}`);

  const files = { 'index.html': html };
  const buildId = db.createBuild({ runId: run.id, accountId: run.account_id, files });
  const url = `${publicUrl}/p/${buildId}/`;
  journal(`live at ${url}; queued for c0mpute hosting`);
  return { build_id: buildId, url, plan, bytes: html.length, hosting: { status: 'queued' } };
}
