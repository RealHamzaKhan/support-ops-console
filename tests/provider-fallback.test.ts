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
  it("defaults to OpenRouter model rotation and fallback inherits when only key set", () => {
    const saved = { ...process.env };
    delete process.env.LLM_API_KEY; delete process.env.LLM_BASE_URL; delete process.env.LLM_MODEL;
    delete process.env.LLM_FALLBACK_API_KEY; delete process.env.LLM_FALLBACK_BASE_URL; delete process.env.LLM_FALLBACK_MODEL;
    try {
      expect(LLM_DEFAULTS.baseUrl).toBe("https://openrouter.ai/api/v1");
      expect(LLM_DEFAULTS.model).toBe(
        "openrouter/free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-30b-a3b:free");
      const providers = resolveProviders({ apiKey: "k1", fallback: { apiKey: "k2" } });
      expect(providers).toHaveLength(2);
      expect(providers[0]).toMatchObject({ label: "primary", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free" });
      expect(providers[0].models).toHaveLength(4);
      expect(providers[1]).toMatchObject({ label: "fallback", baseUrl: "https://openrouter.ai/api/v1", model: "openrouter/free", apiKey: "k2" });
      // Fallback rotation is capped at 4 models even when inheriting.
      expect(providers[1].models).toHaveLength(4);
      // Comma lists are trimmed, deduped and capped (4 primary / 4 fallback).
      const capped = resolveProviders({ apiKey: "k1", model: " a, b ,a,c,d,e ",
        fallback: { apiKey: "k2", model: "x,y,z,w,v" } });
      expect(capped[0].models).toEqual(["a", "b", "c", "d"]);
      expect(capped[1].models).toEqual(["x", "y", "z", "w"]);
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
    // Proposal is terminal, so there is no third summary step.
    expect(calls).toEqual([PRIMARY, FALLBACK, PRIMARY, FALLBACK]);
    const fallbackEvents = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(fallbackEvents).toHaveLength(2);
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
    const calls: string[] = [];
    const fetchFn = routedStub([{ __status: 429 }], [{ __status: 503 }], calls);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.request.status).toBe("escalated");
    expect(detail.runs[0].status).toBe("failed");
    expect(detail.runs[0].error).toContain("primary primary-model: HTTP 429");
    expect(detail.runs[0].error).toContain("fallback fallback-model: HTTP 503");
    // 503 is transient, so the fallback model gets one second pass.
    expect(calls).toEqual([PRIMARY, FALLBACK, FALLBACK]);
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
    // First proposal auto-executed and is terminal: the timed-out retry
    // step never happens, so no duplicate proposal is even attempted.
    // The one-action constraint remains the second barrier (same-step
    // double proposal test in expanded.test.ts).
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("auto_executed");
    expect(detail.tool_calls).toHaveLength(1);
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].final_text).toContain("auto-executed");
    expect(await refundCount(1041)).toBe(1);
    const actions = (await db.query("SELECT count(*)::int AS n FROM actions WHERE request_id=$1", [detail.request.id])).rows[0].n;
    expect(actions).toBe(1);
    expect(detail.runs[0].provider).toBe("primary");
    expect(detail.audit_events.some((e: any) => e.event_type === "llm_provider_fallback")).toBe(false);
  });
});

describe("model rotation", () => {
  // Stub keyed by base URL + model from the request body. Records every
  // attempt as "label:model" using the test base URLs.
  function modelStub(queues: Record<string, Step[]>, attempts: string[] = []) {
    const state: Record<string, Step[]> = {};
    for (const [k, v] of Object.entries(queues)) state[k] = [...v];
    return async (url: string, init: any) => {
      const base = String(url).replace(/\/chat\/completions$/, "");
      const model = JSON.parse(init.body).model;
      attempts.push(`${base === PRIMARY ? "primary" : "fallback"}:${model}`);
      const queue = state[`${base}|${model}`];
      if (!queue) throw new Error(`unexpected attempt ${base} ${model}`);
      const item = queue.length > 1 ? queue.shift() : queue[0];
      if (item instanceof Error) throw item;
      if (item?.__status) return { ok: false, status: item.__status, json: async () => ({}), text: async () => "provider error" } as any;
      if (item?.__malformed) return { ok: true, status: 200, json: async () => ({ nope: true }), text: async () => "" } as any;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: item }] }), text: async () => "" } as any;
    };
  }
  const ROT_OPTS = {
    apiKey: "primary-key", baseUrl: PRIMARY, model: "model-a,model-b,model-c",
    fallback: { apiKey: "fallback-key", baseUrl: FALLBACK, model: "fb-a,fb-b" },
  };

  it("404 on first model rotates to next model on same provider", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({
      [`${PRIMARY}|model-a`]: [{ __status: 404 }],
      [`${PRIMARY}|model-b`]: [
        toolMsg("b1", "get_order", { order_id: 1043 }),
        toolMsg("b2", "propose_refund", { order_id: 1043, amount_cents: 8999, reason: "damaged item" }),
        finalMsg("Proposed refund escalated to a human reviewer.")],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Refund order 1043, it arrived damaged." },
      { ...ROT_OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.runs[0].provider).toBe("primary");
    expect(detail.runs[0].model).toBe("model-b");
    expect(detail.tool_calls.map((t: any) => t.model)).toEqual(["model-b", "model-b"]);
    // Each step starts rotation from model-a again, then model-b serves.
    // Proposal is terminal: no third LLM call just to phrase a summary.
    expect(attempts).toEqual([
      "primary:model-a", "primary:model-b",
      "primary:model-a", "primary:model-b"]);
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].final_text).toContain("has NOT executed");
    const events = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(events).toHaveLength(2);
    expect(events[0].detail).toMatchObject({ from: "primary", from_model: "model-a", to: "primary", to_model: "model-b", reason: "http_404" });
  });

  it("429 rotates through primary models then fallback models", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({
      [`${PRIMARY}|model-a`]: [{ __status: 429 }],
      [`${PRIMARY}|model-b`]: [{ __status: 429 }],
      [`${PRIMARY}|model-c`]: [{ __status: 503 }],
      [`${FALLBACK}|fb-a`]: [{ __status: 404 }],
      [`${FALLBACK}|fb-b`]: [
        toolMsg("f1", "escalate", { reason: "unclear", summary: "Needs a human.", order_id: 1043 }),
        finalMsg("Escalated.")],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Something is wrong with order 1043." },
      { ...ROT_OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].provider).toBe("fallback");
    expect(detail.tool_calls[0].model).toBe("fb-b");
    expect(attempts.slice(0, 5)).toEqual([
      "primary:model-a", "primary:model-b", "primary:model-c", "fallback:fb-a", "fallback:fb-b"]);
  });

  it("410 retired fallback model rotates to next fallback model", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({
      [`${PRIMARY}|model-a`]: [{ __status: 429 }],
      [`${PRIMARY}|model-b`]: [{ __status: 429 }],
      [`${PRIMARY}|model-c`]: [{ __status: 429 }],
      [`${FALLBACK}|fb-a`]: [{ __status: 410 }],
      [`${FALLBACK}|fb-b`]: [
        toolMsg("f1", "escalate", { reason: "unclear", summary: "Needs a human.", order_id: 1043 }),
        finalMsg("Escalated.")],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Something is wrong with order 1043." },
      { ...ROT_OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].provider).toBe("fallback");
    expect(detail.tool_calls[0].model).toBe("fb-b");
    expect(attempts.slice(0, 5)).toEqual([
      "primary:model-a", "primary:model-b", "primary:model-c", "fallback:fb-a", "fallback:fb-b"]);
    const events = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(events.some((e: any) => e.detail.reason === "http_410" && e.detail.to_model === "fb-b")).toBe(true);
  });

  it("401 skips remaining models on same key, tries next provider only", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({
      [`${PRIMARY}|model-a`]: [{ __status: 401 }],
      [`${FALLBACK}|fb-a`]: [
        toolMsg("f1", "escalate", { reason: "unclear", summary: "Needs a human.", order_id: 1043 }),
        finalMsg("Escalated.")],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Something is wrong with order 1043." },
      { ...ROT_OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].provider).toBe("fallback");
    // model-b/model-c never attempted with the bad primary key.
    expect(attempts).toEqual(["primary:model-a", "fallback:fb-a"]);
    const events = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(events[0].detail).toMatchObject({ from_model: "model-a", to: "fallback", to_model: "fb-a", reason: "http_401" });
  });

  it("all models fail: escalation, zero refunds, every attempt in error", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({
      [`${PRIMARY}|model-a`]: [{ __status: 404 }],
      [`${PRIMARY}|model-b`]: [{ __status: 429 }],
      [`${PRIMARY}|model-c`]: [{ __malformed: true }],
      [`${FALLBACK}|fb-a`]: [{ __status: 500 }],
      [`${FALLBACK}|fb-b`]: [{ __status: 404 }],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...ROT_OPTS, fetchFn: fetchFn as any });
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.request.status).toBe("escalated");
    expect(detail.runs[0].status).toBe("failed");
    // fb-a failed with transient 500, so it gets one second pass.
    // fb-b failed with 404 (no endpoint), so it does not.
    expect(attempts).toEqual([
      "primary:model-a", "primary:model-b", "primary:model-c", "fallback:fb-a", "fallback:fb-b",
      "fallback:fb-a"]);
    for (const part of ["primary model-a: HTTP 404", "primary model-b: HTTP 429",
                        "fallback fb-a: HTTP 500", "fallback fb-b: HTTP 404"]) {
      expect(detail.runs[0].error).toContain(part);
    }
    expect(await refundCount(1041)).toBe(0);
  });

  it("single model list behaves as before: one attempt, no rotation", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub({ [`${PRIMARY}|only-model`]: [{ __status: 404 }] }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1043 damaged, refund." },
      { apiKey: "primary-key", baseUrl: PRIMARY, model: "only-model", fallback: null, fetchFn: fetchFn as any });
    expect(attempts).toEqual(["primary:only-model"]);
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].error).toContain("primary only-model: HTTP 404");
  });
});

describe("fallback second pass", () => {
  function modelStub2(queues: Record<string, Step[]>, attempts: string[] = []) {
    const state: Record<string, Step[]> = {};
    for (const [k, v] of Object.entries(queues)) state[k] = [...v];
    return async (url: string, init: any) => {
      const base = String(url).replace(/\/chat\/completions$/, "");
      const model = JSON.parse(init.body).model;
      attempts.push(`${base === PRIMARY ? "primary" : "fallback"}:${model}`);
      const queue = state[`${base}|${model}`];
      if (!queue) throw new Error(`unexpected attempt ${base} ${model}`);
      const item = queue.length > 1 ? queue.shift() : queue[0];
      if (item instanceof Error) throw item;
      if (item?.__status) return { ok: false, status: item.__status, json: async () => ({}), text: async () => "provider error" } as any;
      if (item?.__malformed) return { ok: true, status: 200, json: async () => ({ nope: true }), text: async () => "" } as any;
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: item }] }), text: async () => "" } as any;
    };
  }
  const SECOND_OPTS = {
    apiKey: "primary-key", baseUrl: PRIMARY, model: "primary-model",
    fallback: { apiKey: "fallback-key", baseUrl: FALLBACK, model: "lightning,nano" },
  };

  it("screenshot sequence: lightning timeout, nano malformed, lightning succeeds on second pass", async () => {
    const timeout = new Error("timed out"); timeout.name = "TimeoutError";
    const attempts: string[] = [];
    const fetchFn = modelStub2({
      [`${PRIMARY}|primary-model`]: [{ __status: 429 }],
      [`${FALLBACK}|lightning`]: [timeout,
        toolMsg("s1", "propose_refund", { order_id: 1041, amount_cents: 1800, reason: "damaged item" })],
      [`${FALLBACK}|nano`]: [{ __malformed: true }],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...SECOND_OPTS, fetchFn: fetchFn as any });
    expect(attempts).toEqual([
      "primary:primary-model", "fallback:lightning", "fallback:nano", "fallback:lightning"]);
    expect(detail.action.type).toBe("refund");
    expect(detail.action.status).toBe("auto_executed");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].model).toBe("lightning");
    // Tool ran exactly once, only after the successful response.
    expect(detail.tool_calls).toHaveLength(1);
    expect(await refundCount(1041)).toBe(1);
    const events = detail.audit_events.filter((e: any) => e.event_type === "llm_provider_fallback");
    expect(events.map((e: any) => e.detail.reason)).toEqual(["http_429", "timeout", "malformed"]);
    expect(events[2].detail).toMatchObject({ from_model: "nano", to_model: "lightning" });
  });

  it("malformed on both fallback models, then same model succeeds on second pass", async () => {
    const attempts: string[] = [];
    const fetchFn = modelStub2({
      [`${PRIMARY}|primary-model`]: [{ __status: 429 }],
      [`${FALLBACK}|lightning`]: [{ __malformed: true },
        toolMsg("s1", "escalate", { reason: "unclear", summary: "Needs a human.", order_id: 1043 })],
      [`${FALLBACK}|nano`]: [{ __malformed: true }],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Something is wrong with order 1043." },
      { ...SECOND_OPTS, fetchFn: fetchFn as any });
    expect(attempts).toEqual([
      "primary:primary-model", "fallback:lightning", "fallback:nano", "fallback:lightning"]);
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.tool_calls).toHaveLength(1);
    expect(detail.tool_calls[0].model).toBe("lightning");
  });

  it("all attempts fail including second pass: escalates, zero refunds, bounded attempts", async () => {
    const timeout = new Error("timed out"); timeout.name = "TimeoutError";
    const attempts: string[] = [];
    const fetchFn = modelStub2({
      [`${PRIMARY}|primary-model`]: [{ __status: 429 }],
      [`${FALLBACK}|lightning`]: [timeout],
      [`${FALLBACK}|nano`]: [{ __status: 503 }],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...SECOND_OPTS, fetchFn: fetchFn as any });
    // One second pass over both transiently failed fallback models,
    // then it stops. No third pass.
    expect(attempts).toEqual([
      "primary:primary-model", "fallback:lightning", "fallback:nano",
      "fallback:lightning", "fallback:nano"]);
    expect(detail.action.type).toBe("escalation");
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.runs[0].status).toBe("failed");
    expect(await refundCount(1041)).toBe(0);
  });

  it("key-level fallback failure gets no second pass on the same key", async () => {
    const timeout = new Error("timed out"); timeout.name = "TimeoutError";
    const attempts: string[] = [];
    const fetchFn = modelStub2({
      [`${PRIMARY}|primary-model`]: [{ __status: 429 }],
      [`${FALLBACK}|lightning`]: [timeout],
      [`${FALLBACK}|nano`]: [{ __status: 401 }],
    }, attempts);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1041 arrived damaged. I want a refund." },
      { ...SECOND_OPTS, fetchFn: fetchFn as any });
    // Lightning timed out, but nano then proved the fallback key is
    // bad, so the second pass is cancelled entirely.
    expect(attempts).toEqual([
      "primary:primary-model", "fallback:lightning", "fallback:nano"]);
    expect(detail.action.type).toBe("escalation");
    expect(detail.runs[0].status).toBe("failed");
    expect(await refundCount(1041)).toBe(0);
  });
});

describe("proposal is terminal", () => {
  it("provider failure after a partial-refund proposal cannot fail the run", async () => {
    const calls: string[] = [];
    // Third call would fail on every provider; it must never happen.
    const fetchFn = routedStub([
      toolMsg("p1", "get_order", { order_id: 1043 }),
      toolMsg("p2", "propose_refund", { order_id: 1043, amount_cents: 1000, reason: "partial refund for damaged item" }),
      { __status: 500 },
    ], [{ __status: 503 }], calls);
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "Order 1043 arrived damaged. Refund $10 of it please." },
      { ...OPTS, fetchFn: fetchFn as any });
    expect(calls).toEqual([PRIMARY, PRIMARY]);
    expect(detail.action.type).toBe("refund");
    expect(detail.action.amount_cents).toBe(1000);
    expect(detail.action.status).toBe("pending_approval");
    expect(detail.request.status).toBe("escalated");
    expect(detail.runs[0].status).toBe("completed");
    expect(detail.runs[0].error).toBeNull();
    expect(detail.runs[0].final_text).toContain("refund for order 1043, 1000 cents");
    expect(detail.runs[0].final_text).toContain("has NOT executed");
    expect(detail.audit_events.some((e: any) => e.event_type === "agent_run_failed")).toBe(false);
    expect(detail.audit_events.some((e: any) => e.event_type === "agent_run_completed")).toBe(true);
    expect(await refundCount(1043)).toBe(0);
  });
});
