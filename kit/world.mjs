// Client for the world's MCP server (the client's systems), with retry on transient errors (503, timeouts).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export class WorldError extends Error {
  constructor(tool, message, transient) { super(`${tool}: ${message}`); this.tool = tool; this.transient = transient; }
}
// A 5xx status must stand alone: "\b5\d\d" without a closing \b also matched record ids such as R-5001, so
// "order R-5001 not found" was retried for 45 s (practice-2, 2026-12-15). "not found" is never transient.
const TRANSIENT_RE = /\b(5\d\d|429)\b|unavailable|timeout|timed out|ECONNRESET|ECONNREFUSED|EAI_AGAIN|rate limit|temporar/i;
const TRANSIENT = { test: s => !/not found|unknown|invalid/i.test(s) && TRANSIENT_RE.test(s) };

export function parseResult(tool, r) {
  if (r?.structuredContent !== undefined && r.structuredContent !== null) {
    const s = JSON.stringify(r.structuredContent);
    if (r.isError) throw new WorldError(tool, s, TRANSIENT.test(s));
    return unwrap(tool, r.structuredContent);
  }
  const text = (r?.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (r?.isError) throw new WorldError(tool, text, TRANSIENT.test(text));
  let v; try { v = JSON.parse(text); } catch { return { text }; }
  return unwrap(tool, v);
}

/**
 * Sim Hours wraps each answer: {ok, data: {status: "ok"|"error", replayed, response, tool}, error, grade}
 * (live factory-contract-check, 2026-12-16). A failed call is an ordinary answer with data.status "error" and
 * response.error such as "order_unknown". Return the response alone, and throw a failed call as an error, so
 * the app never reads an error answer as a record. Answers without the wrapper pass through unchanged.
 */
export function unwrap(tool, v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || !('ok' in v) || !('data' in v || 'error' in v)) return v;
  if (v.ok === false || (v.error && !v.data)) {
    const m = typeof v.error === 'string' ? v.error : JSON.stringify(v.error ?? v);
    throw new WorldError(tool, m, TRANSIENT.test(m));
  }
  const d = v.data;
  if (!d || typeof d !== 'object' || !('response' in d) || !('status' in d)) return d ?? v;
  if (d.status === 'error') {
    const e = d.response?.error ?? d.response;
    const m = typeof e === 'string' ? e : JSON.stringify(e);
    throw new WorldError(tool, m, TRANSIENT.test(m));
  }
  const res = d.response;
  if (d.replayed && res && typeof res === 'object' && !Array.isArray(res)) Object.defineProperty(res, '_replayed', { value: true, enumerable: false });
  return res;
}

export function createWorld({ url, token, log = () => {}, maxWaitMs = 45000 }) {
  let client = null;
  async function connect() {
    if (client) return client;
    const c = new Client({ name: 'tenx-app', version: '1' });
    const t = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await c.connect(t);
    client = c;
    return c;
  }
  // maxAttempts caps the tries of this one call (ctx.effect's `attempts` option); the error says how many were made.
  // waitMs / maxDelayMs / retryInternal: the run's hand-off calls (mark_build_complete, report_change_live) keep trying
  // through a Sim Hours outage, at most every 30 s (2026-12-18: seven 502s, then "internal ... try again", lost a build).
  async function call(tool, args = {}, { retry = true, maxAttempts = Infinity, waitMs = maxWaitMs, maxDelayMs = 8000, retryInternal = false } = {}) {
    const start = Date.now();
    let delay = 500;
    for (let i = 0; ; i++) {
      try {
        const c = await connect();
        const r = await c.callTool({ name: tool, arguments: args });
        return parseResult(tool, r);
      } catch (e) {
        const isWorld = e instanceof WorldError;
        const transient = isWorld ? (e.transient || (retryInternal && /"internal"|try again/i.test(String(e.message)))) : true; // transport failures are retried
        if (!isWorld) client = null;
        log('world.error', { tool, attempt: i + 1, transient, error: String(e?.message || e).slice(0, 300) });
        if (!retry || !transient || i + 1 >= maxAttempts || Date.now() - start + delay > waitMs) {
          const err = isWorld ? e : new WorldError(tool, String(e?.message || e), transient);
          err.attempts = i + 1;
          throw err;
        }
        await new Promise(r => setTimeout(r, delay));
        delay = Math.min(delay * 2, maxDelayMs);
      }
    }
  }
  async function listTools() { const c = await connect(); return (await c.listTools()).tools; }
  return { call, listTools };
}
