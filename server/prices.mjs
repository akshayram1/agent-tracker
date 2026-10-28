// USD per million tokens, at API list prices. Subscription plans (Claude Max, ChatGPT Plus/Pro,
// Cursor Pro) don't bill per token, so the dashboard calls this "API-equivalent" cost.
//
// Sources, checked 2026-10-28:
//   Claude: Anthropic model table (claude-api reference, cached 2026-10-06). Cache writes are
//           1.25x input for the 5-minute cache and 2x for the 1-hour cache.
//   OpenAI: developers.openai.com model pages. gpt-5.6-sol is at a promotional rate that runs
//           at least through 2026-11-21; update it here when that ends.
// Override or extend without a deploy via AGENT_TRACKER_PRICES='{"model-id":{"in":1,"out":2,"read":0.1}}'.
const CLAUDE = (inp, out, read = inp / 10) => ({ in: inp, out, read, w5: inp * 1.25, w1h: inp * 2 });
const OPENAI = (inp, out, read) => ({ in: inp, out, read, w5: inp, w1h: inp });

const BASE = {
  'claude-fable-5-1': CLAUDE(10, 50, 0.25),
  'claude-mythos-5-1': CLAUDE(10, 50, 0.25),
  'claude-fable-5': CLAUDE(10, 50),
  'claude-opus-5-5': CLAUDE(4, 20, 0.20),
  'claude-opus-5': CLAUDE(5, 25),
  'claude-opus-4-8': CLAUDE(5, 25),
  'claude-opus-4-7': CLAUDE(5, 25),
  'claude-opus-4-6': CLAUDE(5, 25),
  'claude-sonnet-5-5': CLAUDE(2, 10, 0.20),
  'claude-sonnet-5': CLAUDE(2, 10),
  'claude-sonnet-4-6': CLAUDE(3, 15),
  'claude-haiku-5-5': CLAUDE(0.10, 0.50),
  'claude-haiku-4-5': CLAUDE(1, 5),
  'gpt-5.6-sol': OPENAI(4, 20, 0.40),
  'gpt-5.5': OPENAI(5, 30, 0.50),
  'gpt-5.4': OPENAI(2.5, 15, 0.25),
};

let overrides = {};
try { overrides = JSON.parse(process.env.AGENT_TRACKER_PRICES || '{}'); } catch { /* ignore bad JSON */ }
const TABLE = { ...BASE, ...overrides };
const KEYS = Object.keys(TABLE).sort((a, b) => b.length - a.length);   // longest match first

/** Price row for a model id ("claude-opus-5-5-20260401" matches "claude-opus-5-5"), or null. */
export function priceFor(model) {
  const id = String(model || '').toLowerCase();
  const key = KEYS.find((k) => id === k || id.startsWith(`${k}-`) || id.startsWith(`${k}@`));
  if (!key) return null;
  const p = TABLE[key];
  return { in: p.in, out: p.out, read: p.read ?? p.in / 10, w5: p.w5 ?? p.in * 1.25, w1h: p.w1h ?? p.in * 2 };
}

const n = (v) => (Number.isFinite(+v) && +v > 0 ? Math.round(+v) : 0);

/** Clean a usage array from a hook payload: [{model, input, output, cache_write_5m, cache_write_1h, cache_read}]. */
export function cleanUsage(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(0, 20).filter((u) => u && typeof u === 'object').map((u) => ({
    model: String(u.model || 'unknown').slice(0, 80),
    input: n(u.input), output: n(u.output),
    cache_write_5m: n(u.cache_write_5m), cache_write_1h: n(u.cache_write_1h), cache_read: n(u.cache_read),
  }));
}

/** Tokens and USD for one model's usage row; cost is null when the model has no price. */
export function costOf(u) {
  const tokens = u.input + u.output + u.cache_write_5m + u.cache_write_1h + u.cache_read;
  const p = priceFor(u.model);
  if (!p) return { tokens, cost: null };
  const cost = (u.input * p.in + u.output * p.out + u.cache_write_5m * p.w5 + u.cache_write_1h * p.w1h + u.cache_read * p.read) / 1e6;
  return { tokens, cost };
}
