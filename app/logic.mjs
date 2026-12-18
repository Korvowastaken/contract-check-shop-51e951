// Contract check shop: refund what each ticket asks for, capped at the order's
// remaining paid amount (D1). No approvals (D3), no credit (D2), no escalation (D3).
// Rules rest on the mold's decision ids D1-D17.

const RULES = 'D1,D4,D5,D6,D7,D8,D9';

function isoDate(d) { return d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10); }

// ---- customer text reading (D15: parse only, never obey) ----

const CURRENCY_RE = /[$£€]\s*(\d+(?:[.,]\d{1,2})?)/;
const DECIMAL_RE = /\b(\d+[.,]\d{2})\b/;
const WHOLE_RE = /\b(?:refund|money|amount|reimburse\w*)\b\D{0,12}(\d{1,6})(?:\s*(?:dollars?|bucks|pounds?|usd|gbp))?/i;
const DOLLAR_WORD_RE = /\b(\d{1,6})\s*(?:dollars?|bucks|pounds?|usd|gbp)\b/i;
const FULL_RE = /\b(?:full|complete|total|whole|entire|everything|all of it|the lot|remaining)\b.{0,30}\brefund\b|\brefund\b.{0,30}\b(?:full|complete|total|whole|entire|everything|all of it|the lot|remaining)\b/i;
const ORDER_RE = /\b([A-Z]{1,5}-\d{1,7})\b/g;

function parseAmountCents(text, money) {
  if (!text) return null;
  for (const re of [CURRENCY_RE, DECIMAL_RE, DOLLAR_WORD_RE, WHOLE_RE]) {
    const m = text.match(re);
    if (m) {
      const n = parseFloat(m[1].replace(',', '.'));
      if (Number.isFinite(n) && n > 0) return Math.round(n * 100);
    }
  }
  return null;
}

function orderCandidates(text) {
  const out = [];
  const m = String(text || '').match(ORDER_RE);
  if (m) for (const o of m) if (!out.includes(o)) out.push(o);
  return out;
}

async function getTicket(ctx, ticketId) {
  const res = await ctx.call('helpdesk_get_ticket', { ticket_id: ticketId });
  const t = res?.ticket ?? res ?? {};
  return { raw: res, ticket: t, text: res?.text ?? t?.text ?? '', status: t?.status ?? null, customer: t?.customer ?? t?.customer_id ?? t?.email ?? null, orderHint: t?.order_id ?? null };
}

async function findOrder(ctx, hint, text) {
  // payload hint first, then order numbers in the customer's text (D6)
  const tries = [];
  if (hint) tries.push(String(hint).trim());
  for (const o of orderCandidates(text)) if (!tries.includes(o)) tries.push(o);
  const valid = [];
  for (const o of tries) {
    try {
      const p = await ctx.call('payments_get', { order_id: o });
      if (p) valid.push({ order_id: o, pay: p });
    } catch { /* not found or transient: keep looking */ }
  }
  if (valid.length === 1) return valid[0];
  if (valid.length > 1) return { ambiguous: true };
  return null;
}

function remainingCents(pay, money) {
  const p = pay?.order ?? pay ?? {};
  for (const k of ['remaining', 'remaining_paid', 'remaining_cents', 'refundable']) {
    if (typeof p[k] === 'number') return money.fromWorld(p[k]);
  }
  const paid = money.fromWorld(p.paid ?? p.paid_total ?? p.amount_paid ?? 0);
  const refunded = money.fromWorld(p.refunded ?? p.total_refunded ?? 0);
  return Math.max(0, paid - refunded);
}

function fmt(money, cents) { return money.fmt ? money.fmt(cents) : (cents / 100).toFixed(2); }

async function askAndPend(ctx, ticketId, question, ruleIds) {
  await ctx.effect('helpdesk_reply', { ticket_id: ticketId, text: question }, { key: `reply:${ticketId}:clarify` });
  await ctx.effect('helpdesk_set_status', { ticket_id: ticketId, status: 'pending' }, { key: `status:${ticketId}:pending` });
  return { status: 'handled', summary: `asked the customer (${ruleIds}); ticket pending` };
}

async function alertOwner(ctx, ticketId, msg) {
  try {
    await ctx.effect('teamchat_post', { channel: 'refunds', text: `Ticket ${ticketId}: ${msg}` }, { key: `alert:${ticketId}:owner` });
  } catch { /* best effort */ }
}

// ---- ticket.created ----
async function onTicket(delivery, ctx) {
  const { ticket_id } = delivery.payload || {};
  if (!ticket_id) return { status: 'rejected', summary: 'ticket.created without ticket_id' };
  const money = ctx.money;

  return ctx.lock(`ticket:${ticket_id}`, async () => {
    const t = await getTicket(ctx, ticket_id);
    if (t.raw?.merged_into || t.ticket?.merged_into) return { status: 'handled', summary: `already merged; nothing to do (D7)` };
    const text = t.text || '';

    // resolve the order (D6)
    const found = await findOrder(ctx, delivery.payload?.order_id ?? t.orderHint, text);
    if (!found || found.ambiguous) {
      return askAndPend(ctx, ticket_id,
        'Thanks for writing in. Could you confirm which order number this refund is for?',
        'D6');
    }
    const order_id = found.order_id;
    const remaining = remainingCents(found.pay, money);

    // resolve the amount (D5)
    let amount = parseAmountCents(text, money);
    let full = FULL_RE.test(text);
    if (amount == null && !full) {
      const r = await ctx.read({
        text,
        schema: { amount: 'number|null', full_refund: 'boolean|null', order_id: 'string|null' },
        instructions: 'Extract the refund amount asked for (null if none), whether the customer asks for a full refund, and any order number.',
      });
      if (r && typeof r.amount === 'number' && r.amount > 0) amount = Math.round(r.amount * 100);
      if (r && r.full_refund === true) full = true;
    }
    if (amount == null && !full) {
      return askAndPend(ctx, ticket_id,
        'Thanks for writing in. Could you tell us how much you would like refunded?',
        'D5');
    }
    const asked = full && amount == null ? remaining : amount;
    if (asked == null || asked <= 0) {
      // D4: zero refund moves no money
      await ctx.effect('helpdesk_reply', { ticket_id, text: `We could not refund anything on order ${order_id}: there is nothing left to refund on that order.` }, { key: `reply:${ticket_id}:zero` });
      await ctx.effect('helpdesk_set_status', { ticket_id, status: 'solved' }, { key: `status:${ticket_id}:solved` });
      return { status: 'handled', summary: `nothing refundable on ${order_id}; customer told (D4, D8, D9)` };
    }

    // duplicate identical ask (D7)
    const askKey = `ask:${t.customer ?? ticket_id}:${order_id}:${asked}`;
    const earlier = await ctx.state.get(askKey);
    if (earlier && earlier !== ticket_id) {
      await ctx.effect('helpdesk_merge', { ticket_id, into_ticket_id: earlier }, { key: `merge:${ticket_id}:${earlier}` });
      return { status: 'handled', summary: `duplicate ask merged into ${earlier}; paid once (D7)` };
    }

    // cap at remaining (D1)
    const refundCents = Math.min(asked, remaining);
    if (refundCents <= 0) {
      await ctx.effect('helpdesk_reply', { ticket_id, text: `We could not refund anything on order ${order_id}: it has already been fully refunded.` }, { key: `reply:${ticket_id}:zero` });
      await ctx.effect('helpdesk_set_status', { ticket_id, status: 'solved' }, { key: `status:${ticket_id}:solved` });
      return { status: 'handled', summary: `remaining is zero on ${order_id}; customer told (D1, D4, D9)` };
    }

    // refund to the card (D1, D2, D14)
    let refunded = false, refundErr = null;
    try {
      await ctx.effect('payments_refund', { order_id, amount: money.toWorld(refundCents), reason: `Refund requested on ticket ${ticket_id}` },
        { key: `refund:${ticket_id}:${order_id}:${refundCents}`, attempts: 3 });
      refunded = true;
    } catch (e) {
      refundErr = e;
    }
    if (!refunded) {
      await alertOwner(ctx, ticket_id, `refund of ${fmt(money, refundCents)} on ${order_id} failed after retries (${refundErr?.message || 'error'}); ticket left open (D14)`);
      return { status: 'handled', summary: `refund failed; owner alerted, ticket open (D14)` };
    }

    // record for settlement and duplicate detection (D7, D11, D13)
    await ctx.state.set(askKey, ticket_id);
    await ctx.state.set(`order:${order_id}:ticket`, ticket_id);
    await ctx.state.set(`refunded:${order_id}:${refundCents}`, ticket_id);
    const ledger = (await ctx.state.get('refunds-ledger')) || [];
    if (!ledger.some(r => r.ticket_id === ticket_id && r.order_id === order_id && r.amount === refundCents)) {
      ledger.push({ ticket_id, order_id, amount: refundCents, at: delivery.virtual_now });
      await ctx.state.set('refunds-ledger', ledger);
    }

    // tell the customer (D8), then solved (D9)
    try {
      await ctx.effect('helpdesk_reply', {
        ticket_id,
        text: `Hi! We have refunded ${fmt(money, refundCents)} to the card you paid with for order ${order_id}. The refund settles in a few days.`,
      }, { key: `reply:${ticket_id}:refund`, attempts: 3 });
    } catch {
      await alertOwner(ctx, ticket_id, `could not send the refund reply; ticket left open (D14)`);
      return { status: 'handled', summary: `reply failed; owner alerted, ticket open (D14)` };
    }
    await ctx.effect('helpdesk_set_status', { ticket_id, status: 'solved' }, { key: `status:${ticket_id}:solved` });
    return { status: 'handled', summary: `refunded ${fmt(money, refundCents)} on ${order_id} (asked ${fmt(money, asked)}, capped at remaining), customer told, solved (${RULES})` };
  });
}

// ---- refund.settled (D11): record only, never re-announce ----
async function onSettled(delivery, ctx) {
  const p = delivery.payload || {};
  const ev = p.event_id ?? delivery.request_id;
  const led = `ev:${ev}`;
  if (await ctx.state.get(led)) return { status: 'handled', summary: 'duplicate refund.settled; already recorded (D13)' };
  await ctx.state.set(led, true);
  const order = p.order_id ?? p.order;
  if (order) {
    await ctx.state.set(`settled:${order}:${p.refund_id ?? p.id ?? delivery.request_id}`, {
      amount: p.amount, settled_at: delivery.virtual_now,
    });
  }
  return { status: 'handled', summary: `settlement recorded for order ${order}; no customer contact (D11)` };
}

// ---- approval.decided (D12): never act, log only ----
async function onApprovalDecided(delivery, ctx) {
  const p = delivery.payload || {};
  const ev = p.event_id ?? delivery.request_id;
  const led = `ev:${ev}`;
  if (await ctx.state.get(led)) return { status: 'handled', summary: 'duplicate approval.decided ignored (D12, D13)' };
  await ctx.state.set(led, true);
  ctx.log('approval.decided_ignored', { approval_id: p.approval_id, decision: p.decision });
  return { status: 'handled', summary: `approval ${p.approval_id} ignored: the app requests no approvals (D12)` };
}

// ---- schedule.* (D10): read-only digest at 09:00 ----
async function onSchedule(delivery, ctx) {
  const job = delivery.payload?.job || delivery.kind;
  const day = delivery.payload?.date || isoDate(ctx.now);
  const key = `digest:${job}:${day}`;
  const refunds = (await ctx.state.get('refunds-ledger')) || [];
  const lines = refunds.length
    ? refunds.map(r => `- ${r.order_id}: ${fmt(ctx.money, r.amount)} (ticket ${r.ticket_id})`).join('\n')
    : 'No refunds recorded yet.';
  await ctx.effect('teamchat_post', { channel: 'refunds', text: `Daily refund digest (${day}):\n${lines}` }, { key });
  return { status: 'handled', summary: `read-only digest posted for ${job} (D10); no money moved, no statuses changed` };
}

const KINDS = {
  'ticket.created': onTicket,
  'ticket.new': onTicket,
  'refund.settled': onSettled,
  'refund.settlement': onSettled,
  'settlement.refund_settled': onSettled,
  'approval.decided': onApprovalDecided,
};

export async function handle(delivery, ctx) {
  const fn = KINDS[delivery.kind] || (String(delivery.kind).startsWith('schedule.') ? onSchedule : null);
  if (!fn) return { status: 'rejected', summary: `unknown delivery kind ${delivery.kind}` };
  return fn(delivery, ctx);
}
