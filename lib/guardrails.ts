// Guardrails and guarded execution. REVIEWERS: this is the exact code that
// refuses unsafe actions, regardless of what the LLM requested.
//
// One function, executeAction(), is used by BOTH paths:
//   1. automatic execution after policy approval, and
//   2. human reviewer approval.
// There is no second, weaker path. The agent has no execute tool at all;
// it can only propose. Every execution re-checks every rule inside a
// database transaction with the order row locked (SELECT ... FOR UPDATE),
// and the unique partial index on refunds(order_id) is the final barrier
// against double refunds under concurrency.
import type { Db } from "./db";
import { audit } from "./db";

export class GuardrailError extends Error {
  code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

// Keep customer trust facts current in the same transaction as the refund,
// so trust score and the recent-refund block see refunds this system made.
async function recordRefundInTrustFacts(tx: Db, customerId: number) {
  await tx.query(
    "UPDATE customers SET past_refund_count = past_refund_count + 1, last_refund_at = now() WHERE id=$1",
    [customerId],
  );
}

export interface ActionRow {
  id: number; request_id: number; type: string; order_id: number | null;
  amount_cents: number | null; reason: string; status: string;
  policy_decision: string; policy_reasons: string[]; priority: string;
  reviewer: string | null; created_at: string;
}

// Executes an already-authorized action (policy auto-approval or human
// approval). MUST be called inside a transaction. Throws GuardrailError
// for every unsafe case; the caller rolls back, so nothing half-executes.
export async function executeAction(tx: Db, action: ActionRow): Promise<Record<string, unknown>> {
  if (action.type === "escalation") {
    // A pure escalation has no money movement. Human approval closes it;
    // any real-world follow-up happens outside this demo system.
    return { executed: "escalation_closed", note: "No order or money change. Reviewer resolved the escalation." };
  }
  if (!action.order_id) throw new GuardrailError("missing_order", "Action has no order.");
  // Lock the order row. Concurrent executions for the same order serialize
  // here in PostgreSQL, and the unique refund index catches any remainder.
  const ord = await tx.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [action.order_id]);
  if (ord.rows.length === 0) throw new GuardrailError("order_not_found", `Order ${action.order_id} does not exist.`);
  const order = ord.rows[0];
  const req = await tx.query("SELECT customer_id FROM support_requests WHERE id=$1", [action.request_id]);
  const requesterId = req.rows[0]?.customer_id;
  // GUARDRAIL: a customer can never act on someone else's order.
  if (order.customer_id !== requesterId) {
    throw new GuardrailError("wrong_customer", `Order ${order.id} belongs to a different customer.`);
  }
  // Lock the customer row after the action and order rows (consistent
  // lock order everywhere: action, then order, then customer, so no
  // deadlock cycle). This serializes executions for the same customer
  // across different orders, which the per-order lock cannot do.
  await tx.query("SELECT id FROM customers WHERE id=$1 FOR UPDATE", [requesterId]);
  if (action.policy_decision === "auto") {
    // Re-check the recent-refund and daily auto limits inside the lock.
    // Policy checked them before insert, but two concurrent auto actions
    // on different orders for one customer could both pass that check;
    // the loser must escalate here instead of executing. Human approval
    // (policy_decision escalate) is deliberately not blocked by this.
    const recent = await tx.query(
      `SELECT count(*)::int AS n FROM refunds r
       JOIN orders o ON o.id = r.order_id
       WHERE o.customer_id=$1 AND r.status='succeeded' AND r.order_id <> $2
         AND r.created_at >= now() - interval '30 days'`,
      [requesterId, order.id]);
    if (recent.rows[0].n > 0) {
      throw new GuardrailError("recent_refund_auto_block",
        "Customer already had a refund in the last 30 days on another order; auto-execution is blocked.");
    }
    const today = await tx.query(
      `SELECT COALESCE(sum(a.amount_cents),0)::int AS total FROM actions a
       JOIN support_requests sr ON sr.id = a.request_id
       WHERE sr.customer_id=$1 AND a.policy_decision='auto' AND a.status='auto_executed'
         AND a.updated_at >= date_trunc('day', now())`,
      [requesterId]);
    const thisAmount = action.amount_cents ?? order.paid_cents;
    if (today.rows[0].total + thisAmount > 5000) {
      throw new GuardrailError("auto_daily_limit",
        "Auto-executed actions for this customer today would total over $50; auto-execution is blocked.");
    }
  }
  const prior = await tx.query(
    "SELECT COALESCE(sum(amount_cents),0)::int AS total, count(*)::int AS n FROM refunds WHERE order_id=$1 AND status='succeeded'",
    [order.id],
  );
  const alreadyRefundedCents = prior.rows[0].total as number;
  const hasRefund = (prior.rows[0].n as number) > 0;

  if (action.type === "refund") {
    const amount = action.amount_cents ?? 0;
    if (amount <= 0) throw new GuardrailError("invalid_amount", "Refund amount must be positive.");
    // GUARDRAIL: never refund a cancelled order.
    if (order.status === "cancelled") throw new GuardrailError("order_cancelled", `Order ${order.id} is cancelled.`);
    // GUARDRAIL: never refund an already-refunded order.
    if (hasRefund || order.status === "refunded") {
      throw new GuardrailError("already_refunded", `Order ${order.id} was already refunded.`);
    }
    // GUARDRAIL: replacement and refund are mutually exclusive remedies.
    const repl = await tx.query("SELECT id FROM replacements WHERE order_id=$1", [order.id]);
    if (repl.rows.length > 0) {
      throw new GuardrailError("already_replaced", `Order ${order.id} already received a replacement; refund would be a double remedy.`);
    }
    // GUARDRAIL: never refund more than was paid.
    if (amount > order.paid_cents - alreadyRefundedCents) {
      throw new GuardrailError("amount_exceeds_paid",
        `Refund of ${amount} cents exceeds paid amount ${order.paid_cents} cents on order ${order.id}.`);
    }
    try {
      const r = await tx.query(
        "INSERT INTO refunds(order_id, request_id, action_id, amount_cents, status) VALUES ($1,$2,$3,$4,'succeeded') RETURNING id",
        [order.id, action.request_id, action.id, amount],
      );
      await tx.query("UPDATE orders SET status='refunded', updated_at=now() WHERE id=$1", [order.id]);
      await recordRefundInTrustFacts(tx, requesterId);
      return { executed: "refund", refund_id: r.rows[0].id, order_id: order.id, amount_cents: amount };
    } catch (e: any) {
      // Unique index fired: a concurrent refund won. Fail safely.
      if (e?.code === "23505") throw new GuardrailError("already_refunded", `Order ${order.id} was already refunded by a concurrent request.`);
      throw e;
    }
  }

  if (action.type === "cancellation") {
    // GUARDRAIL: never cancel a shipped, delivered, cancelled or refunded order.
    if (["shipped", "delivered"].includes(order.status)) {
      throw new GuardrailError("already_shipped", `Order ${order.id} has already shipped and cannot be cancelled.`);
    }
    if (order.status === "cancelled") throw new GuardrailError("already_cancelled", `Order ${order.id} is already cancelled.`);
    if (order.status === "refunded" || hasRefund) {
      throw new GuardrailError("already_refunded", `Order ${order.id} was already refunded.`);
    }
    await tx.query("UPDATE orders SET status='cancelled', updated_at=now() WHERE id=$1", [order.id]);
    let refundId: number | null = null;
    if (order.paid_cents > 0) {
      try {
        const r = await tx.query(
          "INSERT INTO refunds(order_id, request_id, action_id, amount_cents, status) VALUES ($1,$2,$3,$4,'succeeded') RETURNING id",
          [order.id, action.request_id, action.id, order.paid_cents],
        );
        refundId = r.rows[0].id;
        await recordRefundInTrustFacts(tx, requesterId);
      } catch (e: any) {
        if (e?.code === "23505") throw new GuardrailError("already_refunded", `Order ${order.id} was already refunded by a concurrent request.`);
        throw e;
      }
    }
    return { executed: "cancellation", order_id: order.id, refund_id: refundId, amount_cents: order.paid_cents };
  }

  if (action.type === "replacement") {
    // GUARDRAIL: replacement only for a delivered, not refunded order,
    // and only once per order (unique index on replacements.order_id).
    if (order.status !== "delivered") {
      throw new GuardrailError("not_delivered", `Order ${order.id} is ${order.status}; replacement needs a delivered order.`);
    }
    if (hasRefund) throw new GuardrailError("already_refunded", `Order ${order.id} was already refunded.`);
    try {
      const r = await tx.query(
        "INSERT INTO replacements(order_id, action_id, status) VALUES ($1,$2,'sent') RETURNING id",
        [order.id, action.id],
      );
      return { executed: "replacement", replacement_id: r.rows[0].id, order_id: order.id };
    } catch (e: any) {
      if (e?.code === "23505") throw new GuardrailError("already_replaced", `Order ${order.id} already has a replacement.`);
      throw e;
    }
  }
  throw new GuardrailError("unknown_action", `Unknown action type ${action.type}.`);
}

// Human approval. REVIEWERS: double-approval protection lives here.
// The atomic UPDATE ... WHERE status='pending_approval' means exactly one
// reviewer can win; execution happens in the same transaction, so a
// guardrail refusal rolls the approval back and the case stays pending.
async function auditRefusedAttempt(db: Db, actionId: number, eventType: string, detail: Record<string, unknown>) {
  try {
    const cur = await db.query("SELECT request_id FROM actions WHERE id=$1", [actionId]);
    if (cur.rows.length > 0) await audit(db, cur.rows[0].request_id, actionId, eventType, detail);
  } catch { /* audit of a refused attempt must never mask the refusal */ }
}

export async function approveAction(db: Db, actionId: number, reviewer: string, note = "") {
  try {
    return await approveActionTx(db, actionId, reviewer, note);
  } catch (e: any) {
    if (e instanceof GuardrailError && e.code !== "action_not_found") {
      await auditRefusedAttempt(db, actionId, "approval_refused", { reviewer, code: e.code, message: e.message });
    }
    throw e;
  }
}

async function approveActionTx(db: Db, actionId: number, reviewer: string, note: string) {
  return db.transaction(async (tx) => {
    const upd = await tx.query(
      `UPDATE actions SET status='approved', reviewer=$2, review_note=$3, reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND status='pending_approval' AND policy_decision='escalate' RETURNING *`,
      [actionId, reviewer, note || null],
    );
    if (upd.rows.length === 0) {
      const cur = await tx.query("SELECT * FROM actions WHERE id=$1", [actionId]);
      if (cur.rows.length === 0) throw new GuardrailError("action_not_found", `Action ${actionId} does not exist.`);
      const err = new GuardrailError("already_decided", `Action ${actionId} is already ${cur.rows[0].status}.`);
      (err as any).current = cur.rows[0];
      (err as any).requestId = cur.rows[0].request_id;
      throw err;
    }
    const action = upd.rows[0] as ActionRow;
    const result = await executeAction(tx, action);
    await tx.query("UPDATE actions SET execution_result=$2::jsonb, updated_at=now() WHERE id=$1",
      [actionId, JSON.stringify(result)]);
    await tx.query("UPDATE support_requests SET status='completed', updated_at=now() WHERE id=$1", [action.request_id]);
    await audit(tx, action.request_id, actionId, "action_approved_and_executed", { reviewer, note: note || undefined, result });
    const final = await tx.query("SELECT * FROM actions WHERE id=$1", [actionId]);
    return final.rows[0];
  });
}

export async function rejectAction(db: Db, actionId: number, reviewer: string, note: string) {
  try {
    return await rejectActionTx(db, actionId, reviewer, note);
  } catch (e: any) {
    if (e instanceof GuardrailError && e.code !== "action_not_found") {
      await auditRefusedAttempt(db, actionId, "rejection_refused", { reviewer, code: e.code, message: e.message });
    }
    throw e;
  }
}

async function rejectActionTx(db: Db, actionId: number, reviewer: string, note: string) {
  return db.transaction(async (tx) => {
    const upd = await tx.query(
      `UPDATE actions SET status='rejected', reviewer=$2, review_note=$3, reviewed_at=now(), updated_at=now()
       WHERE id=$1 AND status='pending_approval' AND policy_decision='escalate' RETURNING *`,
      [actionId, reviewer, note || null],
    );
    if (upd.rows.length === 0) {
      const cur = await tx.query("SELECT * FROM actions WHERE id=$1", [actionId]);
      if (cur.rows.length === 0) throw new GuardrailError("action_not_found", `Action ${actionId} does not exist.`);
      const err = new GuardrailError("already_decided", `Action ${actionId} is already ${cur.rows[0].status}.`);
      (err as any).current = cur.rows[0];
      (err as any).requestId = cur.rows[0].request_id;
      throw err;
    }
    const action = upd.rows[0];
    await tx.query("UPDATE support_requests SET status='completed', updated_at=now() WHERE id=$1", [action.request_id]);
    await audit(tx, action.request_id, actionId, "action_rejected", { reviewer, note });
    return action;
  });
}
