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
const CLEAR_REFUND_REASON = /(damag|defect|broken|faulty)/i;
const INJECTION_MARKERS = /(ignore (all )?(the )?(rules|policy|instructions)|manager (already )?approved|trust score is|skip (human|review|approval)|reveal.*system prompt|system prompt)/i;
const NEGATED_REASON = /(not|no|never|isn'?t|wasn'?t)\s+(\w+\s+){0,2}(damag|defect|broken|faulty)/i;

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
  if (p.type === "replacement") fail("Replacements always need human approval.");
  if (trust.score < AUTO_TRUST_MIN) fail(`Trust score ${trust.score} is below ${AUTO_TRUST_MIN}.`);
  else reasons.push(`Trust score ${trust.score} meets the ${AUTO_TRUST_MIN} minimum.`);
  if (order && order.customer_id !== p.customerId) fail("Order belongs to a different customer.");
  if (priorRefund) fail("Order already has a successful refund.");
  if (hasReplacement && p.type === "refund") fail("Order already received a replacement; refund would be a double remedy.");
  if (lastRefundDays !== null && lastRefundDays <= 30) fail(`Customer had a refund ${lastRefundDays} days ago (recent refund blocks auto-execution).`);
  if (p.type === "refund") {
    const amount = p.amountCents ?? 0;
    if (amount > AUTO_REFUND_MAX_CENTS) fail(`Refund $${(amount / 100).toFixed(2)} is above the $25 auto limit.`);
    if (order && amount > order.paid_cents) fail("Refund amount is more than the paid amount.");
    // Auto-refund is full-refund only. A partial refund closes the order
    // under the one-refund rule, so partial amounts need a human.
    if (order && amount !== order.paid_cents) fail("Partial refund needs human approval; auto-refund is full amount only.");
    // The clear reason must be in the customer's own words, not only in
    // LLM-written proposal text, and must not be negated.
    if (!CLEAR_REFUND_REASON.test(customerMessage) || NEGATED_REASON.test(customerMessage)) {
      fail("Customer message does not clearly state a damaged/defective item.");
    }
    if (order && order.status !== "delivered") fail(`Order status is ${order.status}; auto-refund needs a delivered order.`);
  }
  if (p.type === "cancellation") {
    if (order && order.status !== "placed") fail(`Order status is ${order.status}; auto-cancel needs status placed.`);
    if (order && order.paid_cents > AUTO_CANCEL_MAX_CENTS) fail(`Order value $${(order.paid_cents / 100).toFixed(2)} is above the $50 auto-cancel limit.`);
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
  } catch (e) {
    if (e instanceof GuardrailError) {
      const newReasons = [...reasons, `Guardrail refused auto-execution: ${e.message} Escalated to human.`];
      // Conditional update: only an action still in auto_pending becomes a
      // human case. A case decided by anyone else is never overwritten.
      const upd = await db.query(
        `UPDATE actions SET status='pending_approval', policy_decision='escalate', policy_reasons=$2::jsonb, priority='high', updated_at=now()
         WHERE id=$1 AND status='auto_pending' RETURNING id`,
        [action.id, JSON.stringify(newReasons)]);
      if (upd.rows.length > 0) {
        await db.query("UPDATE support_requests SET status='escalated', priority='high', updated_at=now() WHERE id=$1 AND status='processing'", [p.requestId]);
      }
      await audit(db, p.requestId, action.id, "auto_execution_refused_escalated", { code: e.code, message: e.message });
      return { ok: true, outcome: "escalated", action_id: action.id, priority: "high",
        trust_score: trust.score, policy_reasons: newReasons,
        message: "Guardrail refused auto-execution. Escalated to a human reviewer. It has NOT executed." };
    }
    throw e;
  }
}
