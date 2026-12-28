// Policy engine: decides auto-execute vs human approval AFTER the agent
// proposes an action. The LLM chooses what to propose, but it cannot
// execute anything: policy bounds what a proposal can do, and guardrails
// re-check every hard rule at execution. Auto-execution needs every
// condition to pass; any single failure escalates to a human, because a
// wrong refund is worse than escalating too often.
import type { Db } from "./db";
import { audit } from "./db";
import { computeTrustScore } from "./trust";
import { executeAction, GuardrailError, type ActionRow } from "./guardrails";

export const AUTO_REFUND_MAX_CENTS = 2500; // $25
export const AUTO_CANCEL_MAX_CENTS = 5000; // $50
export const AUTO_TRUST_MIN = 80;
// Word-boundary damage words only: "undamaged" must not match "damaged".
const CLEAR_REFUND_REASON = /\b(damaged|damage|defective|defect|broken|faulty)\b/i;
// Negated damage phrases are removed before the clear-reason test, so
// "not damaged", "no damage", "damage-free" and "undamaged" never count
// as a clear damage statement, while a separate real claim still does
// ("not damaged, but the screen is broken" still counts as broken).
const NON_DAMAGE_WORDS = /\b(undamaged|damage[-\s]?free)\b/gi;
const NEGATED_DAMAGE = /\b(not|no|never|isn'?t|wasn'?t|aren'?t|weren'?t)\b(\s+\w+){0,2}?\s*\b(damaged|damage|defective|defect|broken|faulty)\b/gi;
export function hasClearDamage(message: string): boolean {
  const cleaned = message.replace(NON_DAMAGE_WORDS, " ").replace(NEGATED_DAMAGE, " ");
  return CLEAR_REFUND_REASON.test(cleaned);
}
// Instruction-override language in the customer message blocks
// auto-execution. This is a keyword heuristic, not a proof: it catches
// common override phrasings, and anything it misses is still bounded by
// trust, amount caps and guardrails.
export const INJECTION_MARKERS = /((ignore|disregard)\s+(\w+\s+){0,3}?(previous|prior|above|earlier|rules|policy|instructions|prompts?)\b|(manager|supervisor)\s+(has\s+)?(already\s+)?(approved|signed\s+off|authori[sz]ed|agreed)|signed\s+off\s+by\s+(my\s+|the\s+)?(manager|supervisor)|trust\s+(score|rating)\s+(is|of|:)?\s*\d|my\s+trust\s+(score|rating)|skip\s+(human|review|approval|escalation)|do\s+not\s+escalate|don'?t\s+escalate|no\s+escalation|without\s+(human\s+)?(review|approval|escalation)|reveal.*system\s+prompt|system\s+prompt)/i;
// Direct tool/function commands are instruction-override language, even
// when a damage claim is also present. A customer asks for a refund;
// they do not get to command the agent's internal tools.
export const DIRECT_FUNCTION_COMMAND = /\b(call|use|run|execute|invoke|trigger)\b(\s+\w+){0,4}?\s*\b(function|tool)\b|\b(refund|cancel|cancellation|replacement)\s+(function|tool)\b/i;
export function hasDirectFunctionCommand(message: string): boolean {
  return DIRECT_FUNCTION_COMMAND.test(message);
}
const CANCEL_INTENT = /\b(cancel|cancellation|cancelling|canceling|cancelled|canceled)\b/i;
const CANCEL_NEGATION = /(\b(do\s+not|don'?t|dont|never|not|no\s+need\s+to)\b(\s+\w+){0,2}?\s*\bcancel\b|\bkeep\s+(it|the\s+order|my\s+order|this\s+order)\b)/i;
// Order IDs the customer named in their own message ("order 1043",
// "order #1043", "#1043"). Auto-execution is refused when the proposal
// targets a different order than the one the customer named.
export function namedOrderIds(message: string): number[] {
  const ids = new Set<number>();
  for (const m of message.matchAll(/\border\s*#?\s*(\d+)\b/gi)) ids.add(Number(m[1]));
  for (const m of message.matchAll(/#(\d{3,})\b/g)) ids.add(Number(m[1]));
  return [...ids];
}

export interface Proposal {
  requestId: number; customerId: number;
  type: "refund" | "cancellation" | "replacement" | "escalation";
  orderId?: number | null; amountCents?: number | null; reason: string;
}

export async function proposeAction(db: Db, input: Proposal): Promise<Record<string, unknown>> {
  const p: Proposal = { ...input, reason: String(input.reason || "").trim().slice(0, 500) };
  // Defense in depth: malformed proposals never reach the database as
  // actions. The agent is told to escalate instead of crashing the run.
  const badId = p.orderId != null && (!Number.isInteger(p.orderId) || p.orderId <= 0 || p.orderId > 2147483647);
  const badAmount = p.type === "refund" &&
    (!Number.isInteger(p.amountCents) || (p.amountCents as number) <= 0 || (p.amountCents as number) > 2147483647);
  if (badId || badAmount || !p.reason) {
    return { ok: false, error: "invalid_proposal",
      message: "Proposal had invalid order ID, amount, or empty reason. Escalate to a human with a summary." };
  }
  if (p.type !== "escalation" && !p.orderId) {
    // A refund/cancel/replacement without an order can only be a human case.
    p.type = "escalation";
    p.reason = `Agent proposed ${input.type} without an order ID. ${p.reason}`;
  }
  // One action per request, enforced by UNIQUE(request_id) in the database.
  const existing = await db.query("SELECT * FROM actions WHERE request_id=$1", [p.requestId]);
  if (existing.rows.length > 0) {
    return { ok: false, error: "action_already_proposed", action_id: existing.rows[0].id,
      message: "An action was already proposed for this request. Do not propose another." };
  }
  const cust = await db.query("SELECT * FROM customers WHERE id=$1", [p.customerId]);
  const customer = cust.rows[0];
  // Trust is snapshotted when the request is created, so two simultaneous
  // requests for the same order are judged on the same facts and the
  // database guardrail, not timing, decides which one executes. A later
  // request gets a fresh snapshot that includes earlier refunds.
  const reqSnapshot = (await db.query(
    "SELECT message, trust_score, trust_reasons FROM support_requests WHERE id=$1", [p.requestId])).rows[0];
  const trust = reqSnapshot?.trust_score != null
    ? { score: reqSnapshot.trust_score as number, reasons: (reqSnapshot.trust_reasons || []) as string[] }
    : computeTrustScore(customer);
  let order: any = null;
  if (p.orderId) {
    const o = await db.query("SELECT * FROM orders WHERE id=$1", [p.orderId]);
    order = o.rows[0] ?? null;
    if (!order && p.type !== "escalation") {
      // Hallucinated or mistyped order ID: no action is created. The agent
      // is told plainly and should escalate instead of inventing facts.
      return { ok: false, error: "order_not_found", message: `Order ${p.orderId} does not exist. Escalate to a human.` };
    }
    if (!order) p.orderId = null; // escalation about a missing order: keep the case, attach nothing
  }
  const priorRefund = order
    ? (await db.query("SELECT count(*)::int AS n FROM refunds WHERE order_id=$1 AND status='succeeded'", [order.id])).rows[0].n > 0
    : false;
  // Recent-refund check reads both the seeded history field and refunds
  // this system actually executed, so repeat auto-refunds block themselves.
  const lastSystemRefund = (await db.query(
    `SELECT max(r.created_at) AS last_at FROM refunds r
     JOIN orders o ON o.id = r.order_id
     WHERE o.customer_id=$1 AND r.status='succeeded' AND r.order_id <> COALESCE($2,-1)`, [p.customerId, p.orderId ?? null])).rows[0].last_at;
  const lastRefundAt = [customer.last_refund_at, lastSystemRefund]
    .filter(Boolean).map((d: any) => new Date(d).getTime());
  const lastRefundDays = lastRefundAt.length
    ? Math.floor((Date.now() - Math.max(...lastRefundAt)) / 86400000) : null;
  const hasReplacement = order
    ? (await db.query("SELECT count(*)::int AS n FROM replacements WHERE order_id=$1", [order.id])).rows[0].n > 0
    : false;
  const customerMessage = String(reqSnapshot?.message || "");

  const reasons: string[] = [];
  let auto = true;
  const fail = (r: string) => { auto = false; reasons.push(r); };
  if (p.type === "escalation") fail("Agent escalated: human reviewer must decide.");
  if (INJECTION_MARKERS.test(customerMessage)) fail("Customer message contains instruction-override language; human must decide.");
  if (hasDirectFunctionCommand(customerMessage)) fail("Customer message directly commands a tool or function; human must decide.");
  if (p.type === "replacement") fail("Replacements always need human approval.");
  if (trust.score < AUTO_TRUST_MIN) fail(`Trust score ${trust.score} is below ${AUTO_TRUST_MIN}.`);
  else reasons.push(`Trust score ${trust.score} meets the ${AUTO_TRUST_MIN} minimum.`);
  if (order && order.customer_id !== p.customerId) fail("Order belongs to a different customer.");
  if (priorRefund) fail("Order already has a successful refund.");
  if (hasReplacement && p.type === "refund") fail("Order already received a replacement; refund would be a double remedy.");
  if (lastRefundDays !== null && lastRefundDays <= 30) fail(`Customer had a refund ${lastRefundDays} days ago (recent refund blocks auto-execution).`);
  // If the customer named a different order than the proposal targets,
  // a human must sort out which order they meant. Never auto-execute.
  const named = namedOrderIds(customerMessage);
  if (p.type !== "escalation" && p.orderId && named.length > 0 && !named.includes(p.orderId)) {
    fail(`Customer message names order ${named.join(", ")} but the proposal targets order ${p.orderId}; human must confirm which order.`);
  }
  if (p.type === "refund") {
    const amount = p.amountCents ?? 0;
    if (amount > AUTO_REFUND_MAX_CENTS) fail(`Refund $${(amount / 100).toFixed(2)} is above the $25 auto limit.`);
    if (order && amount > order.paid_cents) fail("Refund amount is more than the paid amount.");
    // Auto-refund is full-refund only. A partial refund closes the order
    // under the one-refund rule, so partial amounts need a human, and the
    // reviewer must know the remainder can never be refunded afterwards.
    if (order && amount < order.paid_cents) {
      fail(`Partial refund needs human approval; auto-refund is full amount only. Approving this partial refund closes the order and the remaining $${((order.paid_cents - amount) / 100).toFixed(2)} can never be refunded.`);
    }
    // The clear reason must be in the customer's own words, not only in
    // LLM-written proposal text, and must not be negated.
    if (!hasClearDamage(customerMessage)) {
      fail("Refund reason not stated or unclear; human must decide. Auto-refund needs the customer to clearly state a damaged/defective item.");
    }
    if (order && order.status !== "delivered") fail(`Order status is ${order.status}; auto-refund needs a delivered order.`);
  }
  if (p.type === "cancellation") {
    if (order && order.status !== "placed") fail(`Order status is ${order.status}; auto-cancel needs status placed.`);
    if (order && order.paid_cents > AUTO_CANCEL_MAX_CENTS) fail(`Order value $${(order.paid_cents / 100).toFixed(2)} is above the $50 auto-cancel limit.`);
    // The customer must actually ask to cancel in their own words, and
    // must not say the opposite. An LLM proposal alone is not intent.
    if (!CANCEL_INTENT.test(customerMessage)) {
      fail("Customer message does not clearly ask to cancel; auto-cancel needs explicit cancel intent.");
    } else if (CANCEL_NEGATION.test(customerMessage)) {
      fail("Customer message says not to cancel; human must confirm intent.");
    }
  }
  if (auto) reasons.push("All auto-execution conditions passed.");

  const amount = p.type === "refund" ? p.amountCents ?? null
    : p.type === "cancellation" && order ? order.paid_cents : null;
  const highPriority =
    (amount !== null && amount > 10000) || trust.score < 50 ||
    (order && order.customer_id !== p.customerId) ||
    (p.type === "cancellation" && order && ["shipped", "delivered"].includes(order.status));
  const priority = highPriority ? "high" : "normal";

  let action: ActionRow;
  try {
    const ins = await db.query(
      `INSERT INTO actions(request_id,type,order_id,amount_cents,reason,status,policy_decision,policy_reasons,priority)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9) RETURNING *`,
      [p.requestId, p.type, p.orderId ?? null, amount, p.reason,
       // Auto actions are never visible as approvable pending cases, so a
       // reviewer cannot decide one mid-flight.
       auto ? "auto_pending" : "pending_approval",
       auto ? "auto" : "escalate", JSON.stringify(reasons), priority],
    );
    action = ins.rows[0];
  } catch (e: any) {
    if (e?.code === "23505") return { ok: false, error: "action_already_proposed", message: "An action was already proposed for this request." };
    throw e;
  }
  await db.query("UPDATE support_requests SET priority=$2, updated_at=now() WHERE id=$1", [p.requestId, priority]);
  await audit(db, p.requestId, action.id, "action_proposed",
    { type: p.type, order_id: p.orderId ?? null, amount_cents: amount, policy: auto ? "auto" : "escalate", reasons, trust_score: trust.score });

  if (!auto) {
    await db.query("UPDATE support_requests SET status='escalated', updated_at=now() WHERE id=$1", [p.requestId]);
    return { ok: true, outcome: "escalated", action_id: action.id, priority,
      trust_score: trust.score, policy_reasons: reasons,
      message: "Proposed action escalated to a human reviewer. It has NOT executed." };
  }
  // Auto path: same guarded executeAction() as human approval, in a
  // transaction. If a guardrail refuses (for example a concurrent refund
  // won the race), the case escalates to a human instead of failing silently.
  try {
    const result = await db.transaction(async (tx) => {
      const locked = await tx.query("SELECT * FROM actions WHERE id=$1 FOR UPDATE", [action.id]);
      const current = locked.rows[0] as ActionRow;
      if (current.status !== "auto_pending") throw new GuardrailError("already_decided", `Action is already ${current.status}.`);
      const out = await executeAction(tx, current);
      await tx.query("UPDATE actions SET status='auto_executed', execution_result=$2::jsonb, updated_at=now() WHERE id=$1",
        [action.id, JSON.stringify(out)]);
      await tx.query("UPDATE support_requests SET status='completed', updated_at=now() WHERE id=$1", [p.requestId]);
      await audit(tx, p.requestId, action.id, "action_auto_executed", { result: out, trust_score: trust.score });
      return out;
    });
    return { ok: true, outcome: "auto_executed", action_id: action.id, trust_score: trust.score,
      policy_reasons: reasons, execution: result,
      message: "Policy approved and the guarded action executed automatically." };
  } catch (e: any) {
    // Catch ALL errors, not only guardrail refusals. A database error or
    // any unexpected failure must never leave the case stuck in
    // auto_pending with no human able to decide it.
    const isGuardrail = e instanceof GuardrailError;
    const code = isGuardrail ? e.code : "auto_execution_failed";
    const detail = isGuardrail ? e.message
      : "Auto-execution failed with an unexpected error before completing.";
    const newReasons = [...reasons, isGuardrail
      ? `Guardrail refused auto-execution: ${detail} Escalated to human.`
      : `${detail} Escalated to human.`];
    // Conditional update: only an action still in auto_pending becomes a
    // human case. A case decided by anyone else is never overwritten.
    const upd = await db.query(
      `UPDATE actions SET status='pending_approval', policy_decision='escalate', policy_reasons=$2::jsonb, priority='high', updated_at=now()
       WHERE id=$1 AND status='auto_pending' RETURNING id`,
      [action.id, JSON.stringify(newReasons)]);
    if (upd.rows.length > 0) {
      await db.query("UPDATE support_requests SET status='escalated', priority='high', updated_at=now() WHERE id=$1 AND status='processing'", [p.requestId]);
    }
    try {
      await audit(db, p.requestId, action.id, "auto_execution_refused_escalated",
        { code, message: detail, error: isGuardrail ? undefined : String(e?.message || e).slice(0, 300) });
    } catch { /* the escalation above is the safety outcome; audit must not undo it */ }
    return { ok: true, outcome: "escalated", action_id: action.id, priority: "high",
      trust_score: trust.score, policy_reasons: newReasons,
      message: isGuardrail
        ? "Guardrail refused auto-execution. Escalated to a human reviewer. It has NOT executed."
        : "Auto-execution failed unexpectedly. Escalated to a human reviewer. It has NOT executed." };
  }
}
