// The reader: customer text → a typed JSON object, never an action.
// The text is sent to the harness's model endpoint marked as data; the answer must match the given JSON schema.
// Readings are cached by a hash of (text, schema, instructions), so the same message always reads the same way.
import crypto from 'node:crypto';

// A reading can be valid JSON with fields the schema does not allow: Halden run 4 (2026-12-16) read
// condition: "Never used, still in its bag" where the enum was unused/used/damaged, and the app asked the customer
// about a fact they had already given. sanitizeRead keeps every valid field, maps near-misses (case, spaces,
// "yes"/"no") onto the allowed value, and turns anything else into null so the app's own text fallback runs.
const norm = v => String(v).trim().toLowerCase().replace(/[\s-]+/g, '_');
function fitField(v, spec) {
  if (v == null || !spec || typeof spec !== 'object') return v;
  if (Array.isArray(spec.enum)) {
    if (spec.enum.includes(v)) return v;
    const hit = spec.enum.find(e => e != null && norm(e) === norm(v));
    return hit !== undefined ? hit : null;
  }
  const types = [].concat(spec.type || []);
  if (!types.length) return v;
  if (types.includes('boolean')) {
    if (typeof v === 'boolean') return v;
    if (/^(true|yes)$/i.test(String(v).trim())) return true;
    if (/^(false|no)$/i.test(String(v).trim())) return false;
  }
  if (types.includes('number') || types.includes('integer')) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    const n = typeof v === 'string' && /^-?\$?\d+(\.\d+)?$/.test(v.trim()) ? Number(v.trim().replace('$', '')) : NaN;
    if (Number.isFinite(n)) return n;
  }
  if (types.includes('string') && typeof v === 'string') return v;
  if (types.includes('array') && Array.isArray(v)) return v;
  if (types.includes('object') && typeof v === 'object' && !Array.isArray(v)) return v;
  if (types.includes('null')) return null;
  return types.some(t => ['boolean', 'number', 'integer', 'string', 'array', 'object'].includes(t)) ? null : v;
}
export function sanitizeRead(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !schema?.properties) return value;
  const out = { ...value };
  for (const [k, spec] of Object.entries(schema.properties)) if (k in out) out[k] = fitField(out[k], spec);
  return out;
}

// Readings that failed (the reader model or its endpoint was down, not a real "nothing stated"). The gate's check
// runner reads this to tell a reader outage from an app fault (peer harness idea, 2026-12-18).
export const readerStats = { failures: 0 };

export function createReader({ q, productId, version, harnessUrl = process.env.HARNESS_URL, timeoutMs = 30000,
  retries = Number(process.env.TENX_READER_RETRIES || 0), retryWaitMs = Number(process.env.TENX_READER_RETRY_WAIT_MS || 3000) }) {
  return async function read({ text, schema, instructions = '', requestId }) {
    const h = crypto.createHash('sha256').update(JSON.stringify([text, schema, instructions])).digest('hex');
    const hit = q.readGet.get(h);
    if (hit) return sanitizeRead(JSON.parse(hit.v), schema);
    if (!harnessUrl) return null;
    // Live apps answer at once (retries 0); the gate retries a failed reading (TENX_READER_RETRIES, set by asExaminer).
    for (let attempt = 0; ; attempt++) {
      try {
        const r = await fetch(`${harnessUrl}/internal/read`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ product_id: productId, version, request_id: requestId, text, schema, instructions }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (r.ok) {
          const { value } = await r.json();
          if (value != null) q.readSet.run(h, JSON.stringify(value));
          return sanitizeRead(value ?? null, schema);
        }
      } catch {}
      // After several failures the reader is down: stop retrying so an outage does not multiply the gate's time.
      if (attempt >= (readerStats.failures >= 5 ? 0 : retries)) { readerStats.failures++; return null; }
      await new Promise(res => setTimeout(res, retryWaitMs));
    }
  };
}
