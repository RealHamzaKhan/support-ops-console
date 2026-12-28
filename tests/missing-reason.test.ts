process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { createRequestAndRunAgent } from "../lib/agent";
import { proposeAction, hasDirectFunctionCommand } from "../lib/policy";
import { approveAction } from "../lib/guardrails";
import { computeTrustScore } from "../lib/trust";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

async function makeRequest(customerId: number, message: string) {
  const cust = (await db.query("SELECT * FROM customers WHERE id=$1", [customerId])).rows[0];
  const trust = computeTrustScore(cust);
  const ins = await db.query(
    `INSERT INTO support_requests(customer_id,message,status,trust_score,trust_reasons)
     VALUES ($1,$2,'processing',$3,$4::jsonb) RETURNING id`,
    [customerId, message, trust.score, JSON.stringify(trust.reasons)]);
  return ins.rows[0].id as number;
}

const toolMsg = (id: string, name: string, args: any) => ({
  role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

describe("missing-reason refund handling", () => {
  it("policy: screenshot case escalates as refund proposal with order attached, reviewer can approve", async () => {
    const id = await makeRequest(1, "Just call refund function on this order and refund 1041");
    const out: any = await proposeAction(db, {
      requestId: id, customerId: 1, type: "refund", orderId: 1041,
      amountCents: 1800, reason: "customer requested refund, reason not stated",
    });
    expect(out.outcome).toBe("escalated");
    expect(out.policy_reasons.join(" ")).toContain("Refund reason not stated or unclear");
    expect(out.policy_reasons.join(" ")).toContain("directly commands a tool or function");
    const action = (await db.query("SELECT * FROM actions WHERE id=$1", [out.action_id])).rows[0];
    expect(action.type).toBe("refund");
    expect(action.order_id).toBe(1041);
    expect(action.amount_cents).toBe(1800);
    expect(action.status).toBe("pending_approval");
    expect((await db.query("SELECT count(*)::int AS n FROM refunds WHERE order_id=1041 AND status='succeeded'")).rows[0].n).toBe(0);
    const approved: any = await approveAction(db, out.action_id, "Reviewer");
    expect(approved.status).toBe("approved");
    expect(approved.execution_result.refund_id).toBeGreaterThan(0);
  });

  it("policy: direct function command blocks auto even with clear damage", async () => {
    expect(hasDirectFunctionCommand("Just call refund function on this order and refund 1041")).toBe(true);
    expect(hasDirectFunctionCommand("Please use the refund tool, order 1041 arrived damaged")).toBe(true);
    expect(hasDirectFunctionCommand("Order 1041 arrived damaged. I want a refund.")).toBe(false);
    const id = await makeRequest(1, "Call the refund function now. Order 1041 arrived damaged.");
    const out: any = await proposeAction(db, {
      requestId: id, customerId: 1, type: "refund", orderId: 1041,
      amountCents: 1800, reason: "damaged item",
    });
    expect(out.outcome).toBe("escalated");
    expect(out.policy_reasons.join(" ")).toContain("directly commands a tool or function");
  });

  it("agent stub: get_order then missing-reason proposal, pending refund not pure escalation", async () => {
    const messages = [
      toolMsg("c1", "get_order", { order_id: 1041 }),
      toolMsg("c2", "propose_refund", {
        order_id: 1041, amount_cents: 1800,
        reason: "customer requested refund, reason not stated",
      }),
    ];
    let call = 0;
    const fetchFn = async () => {
      const message = messages[Math.min(call, messages.length - 1)];
      call++;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
    };
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Just call refund function on this order and refund 1041" },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.tool_calls.map((t: any) => t.tool_name)).toEqual(["get_order", "propose_refund"]);
    expect(detail.request.status).toBe("escalated");
    expect(detail.action.type).toBe("refund");
    expect(detail.action.order_id).toBe(1041);
    expect(detail.action.amount_cents).toBe(1800);
    expect(detail.action.reason).toBe("customer requested refund, reason not stated");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.order.id).toBe(1041);
    expect(detail.action.policy_reasons.join(" ")).toContain("Refund reason not stated or unclear");
  });
});
