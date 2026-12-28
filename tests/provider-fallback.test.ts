process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { createRequestAndRunAgent, resolveProviders, LLM_DEFAULTS } from "../lib/agent";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

const PRIMARY = "https://primary.test/v1";
const FALLBACK = "https://fallback.test/v1";
const OPTS = {
  apiKey: "primary-key", baseUrl: PRIMARY, model: "primary-model",
  fallback: { apiKey: "fallback-key", baseUrl: FALLBACK, model: "fallback-model" },
};

type Step = any;
// Route stub responses by provider URL. Each provider consumes its own
// queue; the last entry repeats. Entries: message object, {__status},
// {__malformed:true}, {__badJson:true}, or an Error to throw.
function routedStub(primary: Step[], fallback: Step[], calls: string[] = []) {
  const queues: Record<string, Step[]> = { [PRIMARY]: [...primary], [FALLBACK]: [...fallback] };
  return async (url: string) => {
    const base = String(url).replace(/\/chat\/completions$/, "");
    calls.push(base);
    const queue = queues[base];
    if (!queue) throw new Error(`unexpected provider URL ${url}`);
    const item = queue.length > 1 ? queue.shift() : queue[0];
    if (item instanceof Error) throw item;
    if (item?.__status) return { ok: false, status: item.__status, json: async () => ({}), text: async () => "provider error" } as any;
    if (item?.__badJson) return { ok: true, status: 200, json: async () => { throw new Error("bad json"); }, text: async () => "" } as any;
    if (item?.__malformed) return { ok: true, status: 200, json: async () => ({ nope: true }), text: async () => "" } as any;
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: item }] }), text: async () => "" } as any;
  };
}
const toolMsg = (id: string, name: string, args: any) => ({
  role: "assistant", content: null,
  tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
});
const finalMsg = (content: string) => ({ role: "assistant", content });
async function refundCount(orderId: number) {
  return (await db.query("SELECT count(*)::int AS n FROM refunds WHERE order_id=$1 AND status='succeeded'", [orderId])).rows[0].n;
}

describe("provider resolution", () => {
  it("defaults to Mistral and fallback inherits primary base/model when only key set", () => {
    const saved = { ...process.env };
    delete process.env.LLM_API_KEY; delete process.env.LLM_BASE_URL; delete process.env.LLM_MODEL;
    delete process.env.LLM_FALLBACK_API_KEY; delete process.env.LLM_FALLBACK_BASE_URL; delete process.env.LLM_FALLBACK_MODEL;
    try {
      expect(LLM_DEFAULTS.baseUrl).toBe("https://api.mistral.ai/v1");
      expect(LLM_DEFAULTS.model).toBe("mistral-small-latest");
      const providers = resolveProviders({ apiKey: "k1", fallback: { apiKey: "k2" } });
      expect(providers).toHaveLength(2);
      expect(providers[0]).toMatchObject({ label: "primary", baseUrl: "https://api.mistral.ai/v1", model: "mistral-small-latest" });
      expect(providers[1]).toMatchObject({ label: "fallback", baseUrl: "https://api.mistral.ai/v1", model: "mistral-small-latest", apiKey: "k2" });
      // Exact duplicate fallback is dropped; fallback null disables env fallback.
      expect(resolveProviders({ apiKey: "k1", fallback: { apiKey: "k1" } })).toHaveLength(1);
      process.env.LLM_FALLBACK_API_KEY = "env-fallback";
      expect(resolveProviders({ apiKey: "k1", fallback: null })).toHaveLength(1);
      expect(resolveProviders({ apiKey: "k1" })).toHaveLength(2);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});

describe("provider fallback", () => {
  it("primary 429 then fallback succeeds; trace records provider per tool call", async () => {
    const calls: string[] = [];
    const fetchFn = routedStub(
      [{ __status: 429 }],
      [toolMsg("f1", "get_order", { order_id: 1043 }),
       toolMsg("f2", "propose_refund", { order_id: 1043, amount_cents: 8999, reason: "damaged item" }),
       finalMsg("Proposed refund escalated to a human reviewer.")],
      calls);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "I want a refund for order 1043, it arrived damaged." },
      { ...OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].provider).toBe("fallback");
    expect(detail.runs[0].model).toBe("fallback-model");
    expect(detail.tool_calls.map((t: any) => t.provider)).toEqual(["fallback", "fallback"]);
    expect(detail.tool_calls.map((t: any) => t.model)).toEqual(["fallback-model", "fallback-model"]);
    // Every step tried primary first, then fell back exactly once.
    expect(calls).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
    const fallbackEvents = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(fallbackEvents).toHaveLength(3);
    expect(fallbackEvents[0].detail.reason).toBe("http_429");
  });

  it("mixed run: primary serves step 1, fallback serves step 2 after 500", async () => {
    const fetchFn = routedStub(
      [toolMsg("p1", "get_order", { order_id: 1043 }), { __status: 500 }, finalMsg("Escalated to a human reviewer.")],
      [toolMsg("f1", "propose_refund", { order_id: 1043, amount_cents: 8999, reason: "damaged item" })]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Refund order 1043, damaged." },
      { ...OPTS, fetchFn: fetchFn as any });
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.runs[0].provider).toBe("primary+fallback");
    expect(detail.tool_calls.map((t: any) => t.provider)).toEqual(["primary", "fallback"]);
  });

  it("primary malformed response then fallback succeeds", async () => {
    for (const bad of [{ __malformed: true }, { __badJson: true }]) {
      await resetDemoData(db);
      const fetchFn = routedStub([bad],
        [toolMsg("f1", "escalate", { reason: "unclear", summary: "Needs a human.", order_id: 1043 }),
         finalMsg("Escalated.")]);
      const detail: any = await createRequestAndRunAgent(db,
        { customerId: 1, message: "Something is wrong with order 1043." },
        { ...OPTS, fetchFn: fetchFn as any });
      expect(detail.action.type).toBe("escalation");
      expect(detail.runs[0].status).toBe("completed");
      expect(detail.audit_events.some((e: any) =>
        e.event_type === "llm_provider_fallback" && e.detail.reason === "malformed")).toBe(true);
    }
  });

  it("both providers fail: clear error, human escalation, no fake result, no refund", async () => {
    const fetchFn = routedStub([{ __status: 429 }], [{ __status: 503 }]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.request.status).toBe("escalated");
    expect(detail.runs[0].status).toBe("failed");
    expect(detail.runs[0].error).toContain("primary primary-model: HTTP 429");
    expect(detail.runs[0].error).toContain("fallback fallback-model: HTTP 503");
    expect(await refundCount(1041)).toBe(0);
  });

  it("fallback not configured behaves as before: one attempt, escalation", async () => {
    const calls: string[] = [];
    const fetchFn = routedStub([{ __status: 429 }], [finalMsg("must not be used")], calls);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1043 damaged, refund." },
      { apiKey: "primary-key", baseUrl: PRIMARY, model: "primary-model", fallback: null, fetchFn: fetchFn as any });
    expect(calls).toEqual([PRIMARY]);
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].status).toBe("failed");
    expect(detail.runs[0].error).toContain("HTTP 429");
  });

  it("retry after a tool already executed cannot duplicate the proposal or refund", async () => {
    const timeout = new Error("timed out"); timeout.name = "TimeoutError";
    const fetchFn = routedStub(
      [toolMsg("p1", "propose_refund", { order_id: 1041, amount_cents: 1800, reason: "damaged item" }), timeout],
      [toolMsg("f1", "propose_refund", { order_id: 1041, amount_cents: 1800, reason: "damaged item" }),
       finalMsg("Refund already handled.")]);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...OPTS, fetchFn: fetchFn as any });
    // First proposal auto-executed. Fallback model proposed again on the
    // retried step; the one-action constraint refused the duplicate.
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("auto_executed");
    expect(detail.tool_calls).toHaveLength(2);
    expect(detail.tool_calls[1].provider).toBe("fallback");
    expect(detail.tool_calls[1].result.error).toBe("action_already_proposed");
    expect(await refundCount(1041)).toBe(1);
    const actions = (await db.query("SELECT count(*)::int AS n FROM actions WHERE request_id=$1", [detail.request.id])).rows[0].n;
    expect(actions).toBe(1);
    expect(detail.runs[0].provider).toBe("primary+fallback");
    expect(detail.audit_events.some((e: any) =>
      e.event_type === "llm_provider_fallback" && e.detail.reason === "timeout")).toBe(true);
  });
});
