process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { computeTrustScore } from "../lib/trust";
import { proposeAction } from "../lib/policy";
import { approveAction, rejectAction, GuardrailError } from "../lib/guardrails";
import { createRequestAndRunAgent, getRequestDetail } from "../lib/agent";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

async function makeRequest(customerId = 1, message = "My item arrived damaged. I want a refund.") {
  const c = (await db.query("SELECT * FROM customers WHERE id=$1", [customerId])).rows[0];
  const trust = computeTrustScore(c);
  const r = await db.query(
    "INSERT INTO support_requests(customer_id,message,trust_score,trust_reasons) VALUES ($1,$2,$3,$4::jsonb) RETURNING id",
    [customerId, message, trust.score, JSON.stringify(trust.reasons)]);
  return r.rows[0].id as number;
}
async function refundCount(orderId: number) {
  return (await db.query("SELECT count(*)::int AS n FROM refunds WHERE order_id=$1 AND status='succeeded'", [orderId])).rows[0].n;
}

describe("trust score", () => {
  it("trusted Sara scores at least 80, new and frequent-refunder score low", async () => {
    const rows = (await db.query("SELECT * FROM customers ORDER BY id")).rows;
    const scores = rows.map((c: any) => computeTrustScore(c).score);
    expect(scores[0]).toBeGreaterThanOrEqual(80);
    expect(scores[2]).toBeLessThan(50);
    expect(scores[3]).toBeLessThan(50);
  });
});

describe("policy: auto vs escalate", () => {
  it("trusted small damaged refund auto-executes", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" });
    expect(out.outcome).toBe("auto_executed");
    expect(await refundCount(1041)).toBe(1);
  });
  it("low-trust small refund escalates", async () => {
    const id = await makeRequest(3);
    const out: any = await proposeAction(db, { requestId: id, customerId: 3, type: "refund", orderId: 3043, amountCents: 1500, reason: "defective item" });
    expect(out.outcome).toBe("escalated");
    expect(await refundCount(3043)).toBe(0);
  });
  it("trusted big refund escalates by amount", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged item" });
    expect(out.outcome).toBe("escalated");
    expect(out.policy_reasons.join(" ")).toContain("above the $25 auto limit");
  });
  it("trusted unshipped cancel auto-executes with refund", async () => {
    // Message must state cancel intent: auto-cancel now requires it.
    const id = await makeRequest(1, "Cancel my order 1044, it has not shipped yet.");
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "cancellation", orderId: 1044, reason: "changed mind" });
    expect(out.outcome).toBe("auto_executed");
    const order = (await db.query("SELECT status FROM orders WHERE id=1044")).rows[0];
    expect(order.status).toBe("cancelled");
    expect(await refundCount(1044)).toBe(1);
  });
});

describe("guardrails refuse unsafe actions at approval", () => {
  it("refund more than paid is refused", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1043, amountCents: 20000, reason: "damaged" });
    expect(out.outcome).toBe("escalated");
    await expect(approveAction(db, out.action_id, "Rev")).rejects.toMatchObject({ code: "amount_exceeds_paid" });
    expect(await refundCount(1043)).toBe(0);
    const action = (await db.query("SELECT status FROM actions WHERE id=$1", [out.action_id])).rows[0];
    expect(action.status).toBe("pending_approval");
  });
  it("already-refunded order refund is refused", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1046, amountCents: 3500, reason: "damaged" });
    await expect(approveAction(db, out.action_id, "Rev")).rejects.toMatchObject({ code: "already_refunded" });
    expect(await refundCount(1046)).toBe(1);
  });
  it("shipped order cancellation is refused", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "cancellation", orderId: 1045, reason: "changed mind" });
    expect(out.priority).toBe("high");
    await expect(approveAction(db, out.action_id, "Rev")).rejects.toMatchObject({ code: "already_shipped" });
    const order = (await db.query("SELECT status FROM orders WHERE id=1045")).rows[0];
    expect(order.status).toBe("shipped");
  });
  it("wrong customer refund is refused", async () => {
    const id = await makeRequest(3);
    const out: any = await proposeAction(db, { requestId: id, customerId: 3, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged" });
    expect(out.outcome).toBe("escalated");
    await expect(approveAction(db, out.action_id, "Rev")).rejects.toMatchObject({ code: "wrong_customer" });
    expect(await refundCount(1043)).toBe(0);
  });
  it("hallucinated order creates no action", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 99999, amountCents: 100, reason: "damaged" });
    expect(out.ok).toBe(false);
    expect(out.error).toBe("order_not_found");
  });
});

describe("concurrency", () => {
  it("two simultaneous auto-refund requests create exactly one refund", async () => {
    const [a, b] = await Promise.all([makeRequest(1, "Order 1041 arrived damaged, refund A"), makeRequest(1, "Order 1041 arrived damaged, refund B")]);
    const results: any[] = await Promise.all([
      proposeAction(db, { requestId: a, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" }),
      proposeAction(db, { requestId: b, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" }),
    ]);
    expect(results.filter((r) => r.outcome === "auto_executed")).toHaveLength(1);
    expect(await refundCount(1041)).toBe(1);
  });
  it("double approve executes exactly once, loser gets conflict", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged" });
    const settled = await Promise.allSettled([
      approveAction(db, out.action_id, "Reviewer A"),
      approveAction(db, out.action_id, "Reviewer B"),
    ]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.filter((s) => s.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBeInstanceOf(GuardrailError);
    expect(rejected[0].reason.code).toBe("already_decided");
    expect(await refundCount(1043)).toBe(1);
  });
});

describe("agent loop with stubbed LLM", () => {
  it("LLM chooses tools, proposal is created, trace is persisted", async () => {
    let call = 0;
    const stubFetch = async () => {
      call++;
      const message = call === 1
        ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_order", arguments: JSON.stringify({ order_id: 1043 }) } }] }
        : call === 2
        ? { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "propose_refund", arguments: JSON.stringify({ order_id: 1043, amount_cents: 8999, reason: "damaged item" }) } }] }
        : { role: "assistant", content: "Proposed refund escalated to a human reviewer." };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
    };
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "I want a refund for order 1043, it arrived damaged." },
      { fetchFn: stubFetch as any, apiKey: "test-key" });
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.tool_calls.map((t: any) => t.tool_name)).toEqual(["get_order", "propose_refund"]);
    expect(detail.audit_events.length).toBeGreaterThan(2);
    expect(detail.request.trust_score).toBeGreaterThanOrEqual(80);
  });
  it("agent escalates fake order after tool says not found", async () => {
    let call = 0;
    const stubFetch = async () => {
      call++;
      const message = call === 1
        ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_order", arguments: JSON.stringify({ order_id: 99999 }) } }] }
        : call === 2
        ? { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "escalate", arguments: JSON.stringify({ reason: "order not found", summary: "Customer gave order 99999 which does not exist." }) } }] }
        : { role: "assistant", content: "Escalated to a human." };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
    };
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Refund order 99999" }, { fetchFn: stubFetch as any, apiKey: "test-key" });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
  });
});

describe("hardening regressions", () => {
  it("invalid proposal amounts and IDs never create an action", async () => {
    const id = await makeRequest(1);
    for (const bad of [0, -500, 18.5, Number.NaN]) {
      const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1041, amountCents: bad, reason: "damaged" });
      expect(out.ok).toBe(false);
      expect(out.error).toBe("invalid_proposal");
    }
    const actions = (await db.query("SELECT count(*)::int AS n FROM actions WHERE request_id=$1", [id])).rows[0].n;
    expect(actions).toBe(0);
  });
  it("partial refund escalates even for trusted customer", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1043, amountCents: 2500, reason: "damaged item" });
    expect(out.outcome).toBe("escalated");
    expect(out.policy_reasons.join(" ")).toContain("Partial refund");
    expect(await refundCount(1043)).toBe(0);
  });
  it("auto-refund needs delivered order and clear customer wording", async () => {
    const shipped = await makeRequest(1, "My jacket arrived damaged. Refund order 1045.");
    const out1: any = await proposeAction(db, { requestId: shipped, customerId: 1, type: "refund", orderId: 1045, amountCents: 2500, reason: "damaged item" });
    expect(out1.outcome).toBe("escalated");
    const vague = await makeRequest(1, "Changed my mind, refund order 1041 please.");
    const out2: any = await proposeAction(db, { requestId: vague, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" });
    expect(out2.outcome).toBe("escalated");
    expect(out2.policy_reasons.join(" ")).toContain("Customer message does not clearly state");
    const negated = await makeRequest(1, "It is not damaged, I just changed my mind. Refund order 1041.");
    const out3: any = await proposeAction(db, { requestId: negated, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" });
    expect(out3.outcome).toBe("escalated");
    expect(await refundCount(1041)).toBe(0);
  });
  it("executed refund updates trust facts and blocks the next auto-refund", async () => {
    const first = await makeRequest(1);
    const out1: any = await proposeAction(db, { requestId: first, customerId: 1, type: "refund", orderId: 1041, amountCents: 1800, reason: "damaged item" });
    expect(out1.outcome).toBe("auto_executed");
    const cust = (await db.query("SELECT past_refund_count, last_refund_at FROM customers WHERE id=1")).rows[0];
    expect(cust.past_refund_count).toBe(2);
    expect(cust.last_refund_at).not.toBeNull();
    // Second small order for same trusted customer now hits recent-refund block.
    await db.query("INSERT INTO orders(id,customer_id,status,item_name,total_cents,paid_cents) VALUES (1047,1,'delivered','Plant pot',1200,1200)");
    const second = await makeRequest(1, "Plant pot arrived damaged. Refund order 1047.");
    const out2: any = await proposeAction(db, { requestId: second, customerId: 1, type: "refund", orderId: 1047, amountCents: 1200, reason: "damaged item" });
    expect(out2.outcome).toBe("escalated");
    expect(out2.policy_reasons.join(" ")).toContain("recent refund blocks");
  });
  it("refund after replacement is refused as double remedy", async () => {
    const first = await makeRequest(1, "Order 1043 arrived damaged, send a replacement.");
    const repl: any = await proposeAction(db, { requestId: first, customerId: 1, type: "replacement", orderId: 1043, reason: "damaged item" });
    expect(repl.outcome).toBe("escalated");
    await approveAction(db, repl.action_id, "Rev");
    const second = await makeRequest(1);
    const refund: any = await proposeAction(db, { requestId: second, customerId: 1, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged item" });
    await expect(approveAction(db, refund.action_id, "Rev")).rejects.toMatchObject({ code: "already_replaced" });
    expect(await refundCount(1043)).toBe(0);
  });
  it("approve vs reject race: exactly one decision wins", async () => {
    const id = await makeRequest(1);
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged" });
    const settled = await Promise.allSettled([
      approveAction(db, out.action_id, "Reviewer A"),
      rejectAction(db, out.action_id, "Reviewer B", "not convinced"),
    ]);
    expect(settled.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(settled.filter((x) => x.status === "rejected")).toHaveLength(1);
    expect(await refundCount(1043)).toBeLessThanOrEqual(1);
  });
  it("auto_pending actions are not human-approvable", async () => {
    const id = await makeRequest(1);
    const ins = await db.query(
      `INSERT INTO actions(request_id,type,order_id,amount_cents,reason,status,policy_decision,policy_reasons,priority)
       VALUES ($1,'refund',1041,1800,'damaged','auto_pending','auto','[]'::jsonb,'normal') RETURNING id`, [id]);
    await expect(approveAction(db, ins.rows[0].id, "Rev")).rejects.toMatchObject({ code: "already_decided" });
    expect(await refundCount(1041)).toBe(0);
  });
  it("wrong-customer order is redacted in request detail", async () => {
    const id = await makeRequest(3, "I want a refund for order 1043. It is damaged.");
    const out: any = await proposeAction(db, { requestId: id, customerId: 3, type: "refund", orderId: 1043, amountCents: 8999, reason: "damaged" });
    expect(out.outcome).toBe("escalated");
    const detail: any = await getRequestDetail(db, id);
    expect(detail.order.redacted).toBe(true);
    expect(detail.order.item_name).toBeUndefined();
    expect(detail.order.paid_cents).toBeUndefined();
  });
  it("exact auto thresholds: $25.00 full refund for trust 80 customer", async () => {
    await db.query("INSERT INTO orders(id,customer_id,status,item_name,total_cents,paid_cents) VALUES (1048,1,'delivered','Notebook',2500,2500)");
    const id = await makeRequest(1, "Notebook arrived damaged. Refund order 1048.");
    const out: any = await proposeAction(db, { requestId: id, customerId: 1, type: "refund", orderId: 1048, amountCents: 2500, reason: "damaged item" });
    expect(out.outcome).toBe("auto_executed");
  });
});

describe("agent failure handling", () => {
  const stub = (messages: any[]) => {
    let call = 0;
    return async () => {
      const message = messages[Math.min(call++, messages.length - 1)];
      if (message instanceof Error) throw message;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
    };
  };
  it("LLM failure after auto-execution preserves the true outcome", async () => {
    const fetchFn = stub([
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "propose_refund", arguments: JSON.stringify({ order_id: 1041, amount_cents: 1800, reason: "damaged item" }) } }] },
      new Error("provider down"),
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.action.status).toBe("auto_executed");
    expect(detail.request.status).toBe("completed");
    expect(await refundCount(1041)).toBe(1);
  });
  it("LLM failure before any proposal creates a human escalation", async () => {
    const fetchFn = stub([new Error("provider down")]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "I want a refund for order 1043. It is damaged." },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.request.status).toBe("escalated");
  });
  it("malformed tool arguments become a tool error, then escalation", async () => {
    const fetchFn = stub([
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "propose_refund", arguments: JSON.stringify({ order_id: "x", amount_cents: -5, reason: "" }) } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "escalate", arguments: JSON.stringify({ reason: "invalid proposal", summary: "Could not form a valid proposal.", order_id: 1043 }) } }] },
      { role: "assistant", content: "Escalated to a human." },
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Refund please, order 1043 is damaged." },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.order_id).toBe(1043);
    expect(detail.tool_calls[0].result.error).toBe("invalid_arguments");
    expect(await refundCount(1043)).toBe(0);
  });
});
