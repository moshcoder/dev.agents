// dev.agents client: start runs from the forms, then follow a run page live.
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

for (const form of document.querySelectorAll('form[data-run-form]')) {
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const kind = form.dataset.runForm;
    const status = $('[data-status]', form);
    const button = $('button[type=submit]', form);
    const body = Object.fromEntries([...new FormData(form)].filter(([, v]) => String(v).trim() !== ''));
    if (body.max_fixes != null) body.max_fixes = Number(body.max_fixes);
    button.disabled = true;
    status.hidden = false;
    status.textContent = 'Starting…';
    try {
      const r = await fetch(`/api/v1/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      location.href = `/runs/${d.run.id}`;
    } catch (err) {
      status.dataset.tone = 'danger';
      status.textContent = err.message;
      button.disabled = false;
    }
  });
}

function renderOutput(run) {
  const o = run.output;
  if (run.status === 'failed') {
    return `<p class="alert" data-tone="danger" role="alert">${esc(run.error)}${o?.top_up_url ? ` <a href="${esc(o.top_up_url)}">Top up your c0mpute balance</a>` : ''}</p>`;
  }
  if (!o) return `<p class="muted">Working. Agents on c0mpute nodes take one to five minutes per step; this page updates by itself.</p>`;
  const parts = [];
  if (o.url) parts.push(`<p class="alert" data-tone="success">Your app is live: <a href="${esc(o.url)}">${esc(o.url)}</a></p><iframe class="card preview" title="App preview" src="${esc(o.url)}" sandbox="allow-scripts allow-forms allow-modals"></iframe>`);
  if (o.hosting?.url) parts.push(`<p>On c0mpute hosting: <a href="${esc(o.hosting.url)}">${esc(o.hosting.url)}</a></p>`);
  else if (o.hosting) parts.push(`<p class="muted">c0mpute hosting: ${esc(o.hosting.status)}${o.hosting.note ? ` (${esc(o.hosting.note)})` : ''}</p>`);
  if (o.pr?.url) parts.push(`<p class="alert" data-tone="success">Pull request: <a href="${esc(o.pr.url)}">${esc(o.pr.url)}</a></p>`);
  if (o.summary && typeof o.summary === 'object') {
    parts.push(`<p>${Object.entries(o.summary).map(([k, v]) => `<span class="badge" data-tone="${k === 'critical' || k === 'high' ? 'danger' : 'neutral'}">${v} ${esc(k)}</span>`).join(' ')} · fixed ${o.fixed ?? 0} · tests: ${esc(o.tests ?? '')} · <a href="/api/v1/runs/${run.id}/semgrep">Semgrep JSON</a></p>`);
  } else if (o.summary) parts.push(`<p>${esc(o.summary)}</p>`);
  if (run.findings?.length) {
    parts.push(`<table><thead><tr><th>Severity</th><th>Rule</th><th>CWE</th><th>Where</th><th>Fixed</th></tr></thead><tbody>${run.findings
      .slice(0, 200)
      .map((f) => `<tr><td>${esc(f.severity)}</td><td>${esc(f.rule_id)}</td><td>${esc(f.cwe ?? '')}</td><td><code>${esc(f.file)}:${f.line ?? ''}</code></td><td>${f.fixed ? 'yes' : ''}</td></tr>`)
      .join('')}</tbody></table>`);
  }
  if (o.diff) parts.push(`<details><summary>Diff</summary><pre class="card">${esc(o.diff)}</pre></details>`);
  if (o.models?.length) parts.push(`<p class="muted">Models: ${o.models.map((m) => `${esc(m.model)} ×${m.calls}`).join(', ')}</p>`);
  return parts.join('\n');
}

const host = $('[data-run]');
if (host) {
  const id = host.dataset.run;
  const tick = async () => {
    try {
      const r = await fetch(`/api/v1/runs/${id}`);
      if (!r.ok) return setTimeout(tick, 5000);
      const { run } = await r.json();
      $('[data-run-status]').textContent = run.status;
      $('[data-run-journal]').textContent = run.journal;
      $('[data-run-output]').innerHTML = renderOutput(run);
      const more = run.status === 'queued' || run.status === 'running' || (run.output?.hosting && !['published', 'failed'].includes(run.output.hosting.status));
      if (more) setTimeout(tick, 3000);
    } catch {
      setTimeout(tick, 5000);
    }
  };
  tick();
}
