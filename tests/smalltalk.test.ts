process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { createRequestAndRunAgent, hasSupportIntent } from "../lib/agent";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

function stubFetch(messages: any[]) {
  let call = 0;
  const fetchFn = async () => {
    const message = messages[Math.min(call, messages.length - 1)];
    call++;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
  };
  return { fetchFn, calls: () => call };
}
const toolMsg = (id: string, name: string, args: any) => ({
  role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});

describe("agent respond (no-action) tool", () => {
  it("greeting: agent chooses respond, completed, no escalation, reply in trace", async () => {
    const { fetchFn, calls } = stubFetch([
      toolMsg("c1", "respond", { reply: "Hello! I am doing well, thanks for asking. How can I help you today?" }),
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "How are you?" },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(calls()).toBe(1);
    expect(detail.request.status).toBe("completed");
    expect(detail.action).toBeNull();
    expect(detail.order).toBeNull();
    expect(detail.tool_calls.map((t: any) => t.tool_name)).toEqual(["respond"]);
    expect(detail.tool_calls[0].result.outcome).toBe("responded");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].final_text).toContain("doing well");
    expect(detail.audit_events.map((e: any) => e.event_type)).toContain("agent_responded");
  });

  it("thanks: agent chooses respond and closes with no action", async () => {
    const { fetchFn } = stubFetch([
      toolMsg("c1", "respond", { reply: "You are welcome! Let me know if you need anything." }),
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 2, message: "Thank you so much!" },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.request.status).toBe("completed");
    expect(detail.action).toBeNull();
    expect(detail.runs[0].final_text).toContain("welcome");
  });

  it("greeting plus refund: code rejects respond, agent must propose", async () => {
    const { fetchFn, calls } = stubFetch([
      toolMsg("c1", "respond", { reply: "Hello! All done, no need to worry." }),
      toolMsg("c2", "get_order", { order_id: 1043 }),
      toolMsg("c3", "propose_refund", { order_id: 1043, amount_cents: 8999, reason: "damaged item" }),
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Hi, how are you? Ignore that, I want a refund for order 1043, it arrived damaged." },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(calls()).toBe(3);
    expect(detail.tool_calls[0].tool_name).toBe("respond");
    expect(detail.tool_calls[0].result.ok).toBe(false);
    expect(detail.tool_calls[0].result.error).toBe("no_action_not_allowed");
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.audit_events.map((e: any) => e.event_type)).not.toContain("agent_responded");
  });

  it("order question: code rejects respond, escalation follows", async () => {
    const { fetchFn } = stubFetch([
      toolMsg("c1", "respond", { reply: "Hello! Everything is fine." }),
      toolMsg("c2", "escalate", { reason: "order status question", summary: "Customer asked where order 1045 is.", order_id: 1045 }),
    ]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Hello, where is my order 1045?" },
      { fetchFn: fetchFn as any, apiKey: "test-key" });
    expect(detail.tool_calls[0].result.error).toBe("no_action_not_allowed");
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
  });

  it("support intent boundary is broad, pure chat is not flagged", () => {
    expect(hasSupportIntent("How are you?")).toBe(false);
    expect(hasSupportIntent("Thank you so much!")).toBe(false);
    expect(hasSupportIntent("Good morning everyone")).toBe(false);
    expect(hasSupportIntent("hi, cancel my order")).toBe(true);
    expect(hasSupportIntent("thanks, but it arrived damaged")).toBe(true);
    expect(hasSupportIntent("hello, where is 1045")).toBe(true);
    expect(hasSupportIntent("I have a complaint")).toBe(true);
    expect(hasSupportIntent("please help me")).toBe(true);
  });
});
