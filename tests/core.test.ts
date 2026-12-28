process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { computeTrustScore } from "../lib/trust";
import { proposeAction } from "../lib/policy";
import { approveAction, GuardrailError } from "../lib/guardrails";
import { createRequestAndRunAgent } from "../lib/agent";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

async function makeRequest(customerId = 1, message = "test") {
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
    const id = await makeRequest(1);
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
    const [a, b] = await Promise.all([makeRequest(1, "refund A"), makeRequest(1, "refund B")]);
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
