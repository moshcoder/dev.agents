// Model calls. House rule: c0mpute first, then Anthropic as the fallback.
//
// 1. The signed-in person's own c0mpute key (OAuth scope "inference"), through
//    c0mpute.com's OpenAI-compatible /v1/chat/completions: billed to THEIR
//    c0mpute balance, pay as you go. This is how dev.agents charges.
// 2. The house router (@profullstack/ai-providers): c0mpute peer nodes on the
//    house Infernet key, then Anthropic. Only for runs inside the daily free
//    tier (FREE_RUNS_PER_DAY), because the house pays for it.
import { createAiProviders } from '@profullstack/ai-providers';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export class AiError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

export function kekFrom(env = process.env) {
  const k = env.DEVAGENTS_KEK ? Buffer.from(env.DEVAGENTS_KEK, 'base64') : null;
  return k && k.length === 32 ? k : null;
}

export function wrapKey(kek, accountId, key, purpose = 'c0mpute-key') {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kek, iv);
  c.setAAD(Buffer.from(`dev.agents-${purpose}:${accountId}`));
  return Buffer.concat([iv, c.update(key, 'utf8'), c.final(), c.getAuthTag()]).toString('base64');
}

export function unwrapKey(kek, accountId, wrapped, purpose = 'c0mpute-key') {
  if (!kek || !wrapped) return null;
  try {
    const b = Buffer.from(wrapped, 'base64');
    const d = createDecipheriv('aes-256-gcm', kek, b.subarray(0, 12));
    d.setAAD(Buffer.from(`dev.agents-${purpose}:${accountId}`));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/** Drop a reasoning preamble some small models print before the answer. */
export function stripThink(text) {
  const s = String(text ?? '');
  const i = s.lastIndexOf('</think>');
  return (i >= 0 ? s.slice(i + 8) : s).trim();
}

export function createAi({ env = process.env, fetchImpl = fetch, router } = {}) {
  const origin = (env.C0MPUTE_ORIGIN || 'https://c0mpute.com').replace(/\/+$/, '');
  const userModel = env.DEVAGENTS_C0MPUTE_MODEL || 'auto:high'; // plain "auto" routed a fix to qwen2.5:0.5b
  const userTimeout = Number(env.DEVAGENTS_C0MPUTE_TIMEOUT_MS) || 150_000;
  const hasPaid = Boolean(env.ANTHROPIC_API_KEY) && !/^(0|off|false|no)$/i.test(env.AI_PAID_FALLBACK ?? '');
  const house =
    router ??
    createAiProviders({
      env: {
        ...env,
        C0MPUTE_TIMEOUT_MS: env.C0MPUTE_TIMEOUT_MS || '120000',
        C0MPUTE_STALL_MS: env.C0MPUTE_STALL_MS || '60000',
      },
    });

  async function viaUser(key, req) {
    const messages = [...(req.system ? [{ role: 'system', content: req.system }] : []), ...(req.messages ?? [{ role: 'user', content: req.prompt }])];
    let res;
    try {
      res = await fetchImpl(`${origin}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: userModel, messages, max_tokens: req.maxTokens ?? 2048, temperature: req.temperature ?? 0.2, stream: false }),
        signal: AbortSignal.any([AbortSignal.timeout(userTimeout), ...(req.signal ? [req.signal] : [])]),
      });
    } catch (e) {
      throw new AiError(`c0mpute did not answer: ${e.message}`, { retryable: true });
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 402) throw new AiError('your c0mpute balance is empty', { status: 402, topUp: `${origin}/checkout` });
    if (res.status === 401 || res.status === 403) throw new AiError('your c0mpute sign-in expired; sign in again', { status: 401 });
    if (!res.ok) throw new AiError(data?.error?.message || `c0mpute answered ${res.status}`, { retryable: true });
    const text = stripThink(data?.choices?.[0]?.message?.content ?? '');
    if (!text) throw new AiError('c0mpute returned an empty answer', { retryable: true });
    return { text, model: data.model || userModel, via: 'c0mpute (your balance)', usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 } };
  }

  async function viaHouse(req, only) {
    // Claude Haiku 5.5 thinks first and its thinking counts against max_tokens:
    // a 1,900-token budget came back as 1,900 thinking tokens and no text. Give the
    // fallback room (the c0mpute models simply stop when they are done).
    const maxTokens = Math.max(8000, (req.maxTokens ?? 2048) * 3);
    const r = await house.generateText({ ...(only ? { only } : {}), system: req.system, ...(req.messages ? { messages: req.messages } : { user: req.prompt }), maxTokens, temperature: req.temperature ?? 0.2, signal: req.signal });
    const text = stripThink(r.text);
    if (!text) throw new AiError('the model returned an empty answer');
    const provider = r.provider || (String(r.model || '').startsWith('claude') ? 'anthropic' : 'c0mpute');
    return { text, model: r.model, via: provider === 'anthropic' ? 'Anthropic (house fallback)' : 'c0mpute (house free tier)', usage: r.usage };
  }

  /**
   * A model handle for one run. `userKey`: the person's c0mpute key or null.
   * `houseAllowed`: the run is inside the free tier. `onCall` sees every call.
   */
  function forRun({ userKey, houseAllowed, onCall = () => {} }) {
    /**
     * `escalate`: the cheap answer already failed a check. Inside the free tier
     * the retry goes straight to Anthropic; otherwise it is one more c0mpute try.
     */
    async function generate(req, { escalate = false } = {}) {
      let lastErr;
      if (escalate && houseAllowed && hasPaid) {
        try {
          const r = await viaHouse(req, ['anthropic']);
          onCall(r);
          return r;
        } catch (e) {
          lastErr = e;
        }
      }
      if (userKey) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const r = await viaUser(userKey, req);
            onCall(r);
            return r;
          } catch (e) {
            lastErr = e;
            if (!e.retryable) break;
          }
        }
      }
      if (houseAllowed) {
        const r = await viaHouse(req);
        onCall(r);
        return r;
      }
      if (lastErr?.status === 402) throw lastErr;
      throw lastErr ?? new AiError('no model is available for this run: connect a c0mpute account with a balance', { status: 402 });
    }
    // The moshcode c0agent harness wants stream(req, onToken) -> { text, model, usage }.
    const provider = {
      name: 'dev.agents',
      async stream(req, onToken, opts = {}) {
        const r = await generate(req, opts);
        onToken?.(r.text);
        return r;
      },
    };
    return { generate, provider };
  }

  return { forRun, origin };
}

/** First JSON object or array in a model reply (models wrap JSON in prose and fences). */
export function extractJson(text) {
  const s = String(text ?? '');
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1], s];
  for (const c of candidates) {
    if (!c) continue;
    for (const [open, close] of [['{', '}'], ['[', ']']]) {
      const a = c.indexOf(open);
      const b = c.lastIndexOf(close);
      if (a >= 0 && b > a) {
        try {
          return JSON.parse(c.slice(a, b + 1));
        } catch {
          /* try the next shape */
        }
      }
    }
  }
  return null;
}
