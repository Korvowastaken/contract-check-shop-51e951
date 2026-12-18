// The runtime every product app runs on. The product's own code is app/logic.mjs:
//   export async function handle(delivery, ctx) → { status: 'handled'|'deferred'|'rejected', summary }
// ctx gives the logic the only ways it may touch the world: read tools, effects (journaled, idempotent,
// money-guarded), approvals, the reader for customer text, and money/date helpers.
import fs from 'node:fs';
import path from 'node:path';
import { openJournal, idemKey } from './journal.mjs';
import * as money from './money.mjs';
import * as dates from './dates.mjs';
import { createReader } from './reader.mjs';
import { tolerant, nounOf } from './fields.mjs';

export class GuardError extends Error {}
/** Thrown by ctx.effect when an action with an `attempts` budget has used it up (counted across deliveries). */
export class AttemptsExhausted extends Error {
  constructor(message, used) { super(message); this.name = 'AttemptsExhausted'; this.attemptsExhausted = true; this.used = used; this.transient = false; }
}

// A channel name that the world refused, mapped to the spelling it accepted.
const channelAlias = new Map();
const noKeyTools = new Set();

export function createRuntime({ productId, version, policy, logic, world, stateDir, killFile, reader, log = () => {} }) {
  fs.mkdirSync(stateDir, { recursive: true });
  const { q } = openJournal(stateDir);
  const auditFile = path.join(stateDir, 'audit.jsonl');
  const guard = policy.guard || {};
  const moneyTools = guard.money_tools || {};               // { tool: amountField }
  const limitCents = guard.approval_limit == null ? null : money.toCents(guard.approval_limit);
  // The unit the world's money tools use (policy.money_unit: "cents" or "dollars"; Halden Trail's world uses US cents).
  // Internally everything is integer cents; these convert at the world boundary.
  const unit = policy.money_unit === 'cents' ? 'cents' : 'dollars';
  const worldToCents = x => (unit === 'cents' ? Math.round(Number(x)) : money.toCents(x));
  const centsToWorld = c => (unit === 'cents' ? Math.round(c) : money.fromCents(c));
  const ctxMoney = { ...money, unit, toWorld: centsToWorld, fromWorld: worldToCents };
  const locks = new Map();
  const read = reader || createReader({ stateDir, q, productId, version });

  async function withLock(k, fn) {
    const prev = locks.get(k) || Promise.resolve();
    let release; const next = new Promise(r => (release = r));
    locks.set(k, prev.then(() => next));
    await prev;
    try { return await fn(); } finally { release(); if (locks.get(k) === next) locks.delete(k); }
  }

  function makeCtx(delivery) {
    const rid = delivery.request_id;
    const trail = [];
    const note = (ev, f) => { const e = { ts: new Date().toISOString(), request_id: rid, version, ev, ...f }; trail.push(e); try { fs.appendFileSync(auditFile, JSON.stringify(e) + '\n'); } catch {} log(ev, f); };

    async function effect(tool, args, opts = {}) {
      if (!opts.key) throw new Error(`effect ${tool} needs a stable business key`);
      if (killFile && fs.existsSync(killFile)) throw new GuardError('kill switch is on: no side effects');
      // Sim Hours channel names have no "#" ("#refund-approvals" returns channel_unknown).
      if (typeof args?.channel === 'string' && args.channel.startsWith('#')) args = { ...args, channel: args.channel.replace(/^#+/, '') };
      // Money guard: an amount above the approval limit needs a recorded approval for at least that amount.
      if (moneyTools[tool]) {
        const amt = worldToCents(args[moneyTools[tool]]);
        if (!(amt > 0)) throw new GuardError(`${tool}: amount must be positive`);
        if (limitCents != null && amt > limitCents) {
          const ap = opts.approvalId ? q.apGet.get(opts.approvalId) : null;
          // Same words as kit/flow.mjs isApproved, so the helper and the guard never disagree on a decision.
          if (!ap || !/^(approve|approved|yes|accept|accepted|granted)$/i.test(String(ap.decision || '').trim()) || ap.amount_cents < amt) {
            note('guard.blocked', { tool, key: opts.key, amount: money.fmt(amt), approval: opts.approvalId || null });
            throw new GuardError(`${tool} ${money.fmt(amt)} is above the approval limit and has no matching approval`);
          }
        }
      }
      // A ticket already set to this status is not set again (a second identical status change counts as a second
      // effect; Halden run 4 gate: solved at refund time and again at settlement).
      if (tool.endsWith('set_status') && args?.ticket_id && args?.status) {
        const lastKey = `laststatus:${args.ticket_id}`;
        const last = q.kvGet.get(lastKey)?.v;
        if (last && JSON.parse(last) === args.status) { note('effect.same_status_skipped', { tool, ticket: args.ticket_id, status: args.status }); return { ok: true, status: args.status, skipped: true }; }
        opts = { ...opts, _lastStatusKey: lastKey };
      }
      const prev = q.getEffect.get(opts.key);
      if (prev?.status === 'done') { note('effect.replayed', { tool, key: opts.key }); return JSON.parse(prev.result_json); }
      if (prev?.status === 'pending') {
        // Another request (or the other version during a switch) is doing it now: wait for its result.
        for (let i = 0; i < 80; i++) {
          await new Promise(r => setTimeout(r, 250));
          const p = q.getEffect.get(opts.key);
          if (p?.status === 'done') { note('effect.replayed', { tool, key: opts.key }); return JSON.parse(p.result_json); }
          if (!p) break;
        }
      }
      // An attempt budget (e.g. "at most 3 tries, then a person"): tries are counted per business key across every
      // delivery, including re-sent ones, and the kit's own retries count too.
      const budgetKey = `attempts:${opts.key}`;
      const used = opts.attempts ? Number(JSON.parse(q.kvGet.get(budgetKey)?.v || '0')) : 0;
      if (opts.attempts && used >= opts.attempts) {
        note('effect.attempts_exhausted', { tool, key: opts.key, used, attempts: opts.attempts });
        throw new AttemptsExhausted(`${tool}: no attempts left (${used} of ${opts.attempts} used)`, used);
      }
      q.claim.run(opts.key, tool, JSON.stringify(args), version, rid, new Date().toISOString());
      const full = noKeyTools.has(tool) ? { ...args } : { ...args, idempotency_key: idemKey(productId, opts.key) };
      try {
        const callOpts = opts.attempts ? { maxAttempts: opts.attempts - used } : undefined;
        if (typeof full.channel === 'string' && channelAlias.has(full.channel)) full.channel = channelAlias.get(full.channel);
        let res;
        try { res = await world.call(tool, full, callOpts); }
        catch (e) {
          // A tool whose schema has no idempotency_key (a read sent through effect()) refuses the whole call as
          // invalid_args (Halden run 2, 2026-12-16: every helpdesk_get_ticket failed). Retry once without the key
          // and remember the tool; a tool that needs the key refuses again, so nothing runs twice.
          if ('idempotency_key' in full && /invalid_args|check arguments|additional propert|unknown (field|argument)/i.test(String(e?.message))) {
            const { idempotency_key, ...bare } = full;
            note('effect.retry_without_key', { tool, key: opts.key });
            res = await world.call(tool, bare, callOpts);
            noKeyTools.add(tool);
          } else {
          // The channel's spelling is not fixed across worlds ("refund-approvals" answered channel_unknown in the
          // live contract check, 2026-12-16): retry once with the other spelling, and keep whichever one works.
          if (typeof full.channel !== 'string' || !/channel[_ ]unknown|unknown channel/i.test(String(e?.message))) throw e;
          const alt = full.channel.startsWith('#') ? full.channel.replace(/^#+/, '') : `#${full.channel}`;
          note('effect.channel_retry', { tool, channel: full.channel, alt });
          res = await world.call(tool, { ...full, channel: alt }, callOpts);
          channelAlias.set(full.channel, alt);
          }
        }
        q.done.run('done', JSON.stringify(res ?? {}), new Date().toISOString(), opts.key);
        if (opts._lastStatusKey) q.kvSet.run(opts._lastStatusKey, JSON.stringify(args.status));
        note('effect.done', { tool, key: opts.key, args: summarize(args) });
        if (opts.approvalRequest) {
          const id = res?.approval_id ?? res?.id ?? res?.approval?.id;
          // The approval covers what the person was actually shown: if the request's own amount field is lower than
          // approvalRequest.amount, the lower one is recorded, so the money guard never pays more than was asked.
          let cents = money.toCents(opts.approvalRequest.amount);
          if (typeof args.amount === 'number') cents = Math.min(cents, worldToCents(args.amount));
          if (id) q.apIns.run(String(id), opts.approvalRequest.subject ?? null, opts.approvalRequest.operation ?? tool,
            cents, opts.key, new Date().toISOString(), JSON.stringify(opts.approvalRequest.meta ?? {}));
        }
        return tolerant(res, nounOf(tool));
      } catch (e) {
        q.unclaim.run(opts.key);
        note('effect.failed', { tool, key: opts.key, error: String(e?.message || e).slice(0, 300) });
        if (opts.attempts) {
          const now = used + (e?.attempts || 1);
          q.kvSet.run(budgetKey, JSON.stringify(now));
          if (now >= opts.attempts) throw new AttemptsExhausted(`${tool}: failed ${now} of ${opts.attempts} attempts: ${String(e?.message || e).slice(0, 200)}`, now);
        }
        throw e;
      }
    }

    const approvals = {
      get: id => q.apGet.get(String(id)) || null,
      forSubject: s => q.apBySubject.all(String(s)),
      /** Record a decision once. Returns { first, approval }; a repeated event returns first=false. */
      decide(id, decision, eventId) {
        const before = q.apGet.get(String(id));
        if (!before) return { first: false, approval: null };
        const r = q.apDecide.run(String(decision), eventId ?? null, new Date().toISOString(), String(id));
        return { first: r.changes === 1, approval: q.apGet.get(String(id)) };
      },
    };

    const state = {
      get: k => { const r = q.kvGet.get(k); return r ? JSON.parse(r.v) : null; },
      set: (k, v) => q.kvSet.run(k, JSON.stringify(v)),
    };

    return {
      productId, version, policy, delivery,
      now: new Date(delivery.virtual_now || Date.now()), virtualNow: delivery.virtual_now,
      call: async (tool, args) => tolerant(await world.call(tool, args), nounOf(tool)),   // reads only; use effect() for anything that changes the world
      effect, approvals, state, money: ctxMoney, dates,
      read: (opts) => read({ ...opts, requestId: rid }),
      lock: withLock,
      log: (ev, f = {}) => note(ev, f),
      trail,
    };
  }

  async function deliver(delivery) {
    const cached = q.kvGet.get(`req:${delivery.request_id}`);
    if (cached) return JSON.parse(cached.v);
    const ctx = makeCtx(delivery);
    let out;
    try {
      out = await logic.handle(delivery, ctx);
      if (!out || !['handled', 'deferred', 'rejected'].includes(out.status)) out = { status: 'handled', summary: String(out?.summary ?? '') };
    } catch (e) {
      ctx.log('handle.error', { error: String(e?.stack || e).slice(0, 800) });
      out = { status: 'deferred', summary: e instanceof GuardError ? `stopped by guard: ${e.message}` : `error, left for a person: ${String(e?.message || e).slice(0, 200)}` };
      if (typeof logic.onError === 'function') {
        try { out = (await logic.onError(delivery, ctx, e)) || out; } catch (e2) { ctx.log('onError.failed', { error: String(e2) }); }
      }
    }
    q.kvSet.run(`req:${delivery.request_id}`, JSON.stringify(out));
    return out;
  }

  return { deliver };
}

function summarize(args) {
  const o = {};
  for (const [k, v] of Object.entries(args || {})) o[k] = typeof v === 'string' && v.length > 120 ? v.slice(0, 120) + '…' : v;
  return o;
}
