// Optional helpers for the common shape of a delivery app. Nothing here is client-specific: the app passes its own
// tool names, arguments and business keys. An app may ignore this file and write the same logic itself.
//
//   import { route, requestApproval, onApprovalDecided, runSteps } from '../kit/flow.mjs';

/**
 * Dispatch a delivery by kind. handlers: { 'ticket.created': fn, 'approval.decided': fn, 'schedule.*': fn, ... }.
 * aliases maps other kind names the mold uses to these ({ 'ticket.new': 'ticket.created' }).
 * An unknown kind is rejected with its name, as the contract asks.
 */
export function route(handlers, aliases = {}) {
  return async (delivery, ctx) => {
    const kind = aliases[delivery.kind] || delivery.kind;
    const fn = handlers[kind] || (String(kind).startsWith('schedule.') ? handlers['schedule.*'] : null);
    if (!fn) return { status: 'rejected', summary: `unknown delivery kind ${delivery.kind}` };
    return fn(delivery, ctx);
  };
}

/** Pull the approval id out of an approval tool's result, whatever the world calls it. */
export function approvalIdOf(result) {
  return result?.approval_id ?? result?.id ?? result?.approval?.id ?? result?.approval?.approval_id ?? null;
}

/**
 * Ask a person to approve an operation. args must carry the TRUE amount in the tool's own amount field: the kit records
 * the approval for the smaller of that field and amountCents, and the money guard never pays more than that.
 * key: a stable business key, so a re-sent ticket asks once. Returns { approvalId, result }.
 */
export async function requestApproval(ctx, { tool, args, key, subject, operation, amountCents, meta = {} }) {
  const result = await ctx.effect(tool, args, { key, approvalRequest: { subject, operation, amount: ctx.money.fromCents(amountCents), meta } });
  return { approvalId: approvalIdOf(result), result };
}

/**
 * Handle an approval decision. The FIRST decision recorded for an approval is the one that counts; a repeated or
 * conflicting event does not change it. Either way the matching handler runs, so work that failed after the decision
 * was recorded (a payment error, a crash) is resumed: give every step a stable key and steps already done return their
 * stored result instead of happening twice.
 *   approved({ approval, meta, approvalId, duplicate }) / denied({ ... }) return the delivery's { status, summary }.
 */
export async function onApprovalDecided(ctx, { approvalId, decision, eventId }, { approved, denied }) {
  const { first, approval } = ctx.approvals.decide(approvalId, decision, eventId);
  if (!approval) return { status: 'rejected', summary: `unknown approval ${approvalId}` };
  let meta = {};
  try { meta = JSON.parse(approval.meta_json || '{}'); } catch {}
  const info = { approval, meta, approvalId: approval.approval_id, duplicate: !first };
  return isApproved(approval.decision) ? approved(info) : denied(info);
}

export const isApproved = d => /^(approve|approved|yes|accept|accepted|granted)$/i.test(String(d || '').trim());

/** Run side effects in order, each with its own stable key: [{ tool, args, key, approvalId? }]. Returns the results. */
export async function runSteps(ctx, steps) {
  const out = [];
  for (const s of steps) out.push(await ctx.effect(s.tool, s.args, { key: s.key, ...(s.approvalId ? { approvalId: s.approvalId } : {}) }));
  return out;
}
