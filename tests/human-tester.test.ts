process.env.PGLITE_MEMORY = "1";
delete process.env.DATABASE_URL;
import { readFileSync } from "node:fs";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getDb, type Db } from "../lib/db";
import { resetDemoData } from "../lib/seed";
import { createRequestAndRunAgent } from "../lib/agent";

let db: Db;
beforeAll(async () => { db = await getDb(); });
beforeEach(async () => { await resetDemoData(db); });

describe("human tester regressions", () => {
  it("audit chronology: tool intent, proposal, execution in order", async () => {
    let call = 0;
    const stubFetch = async () => {
      call++;
      const message = call === 1
        ? { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_order", arguments: JSON.stringify({ order_id: 1041 }) } }] }
        : call === 2
        ? { role: "assistant", content: null, tool_calls: [{ id: "c2", type: "function", function: { name: "propose_refund", arguments: JSON.stringify({ order_id: 1041, amount_cents: 1800, reason: "damaged item" }) } }] }
        : { role: "assistant", content: "**Refund auto-executed.**" };
      return { ok: true, status: 200, json: async () => ({ choices: [{ message }] }), text: async () => "" } as any;
    };
    const detail: any = await createRequestAndRunAgent(db,
      { customerId: 1, message: "My order 1041 arrived damaged. I want a refund." },
      { fetchFn: stubFetch as any, apiKey: "test-key" });
    expect(detail.action.status).toBe("auto_executed");
    const events = detail.audit_events.map((e: any) =>
      e.event_type === "tool_called" ? `tool_called:${e.detail.tool}` : e.event_type);
    const proposeTool = events.indexOf("tool_called:propose_refund");
    const proposed = events.indexOf("action_proposed");
    const executed = events.indexOf("action_auto_executed");
    expect(proposeTool).toBeGreaterThanOrEqual(0);
    expect(proposed).toBeGreaterThan(proposeTool);
    expect(executed).toBeGreaterThan(proposed);
    // Exactly one tool_called audit per executed tool, no duplicate after.
    expect(events.filter((e: string) => e === "tool_called:propose_refund")).toHaveLength(1);
  });

  it("UI uses in-app confirmation dialog, never native confirm", () => {
    const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    expect(page).not.toContain("window.confirm");
    expect(page).not.toMatch(/[^a-zA-Z]confirm\(/);
    expect(page).toContain('role="alertdialog"');
    expect(page).toContain("Cancelled. Nothing was changed.");
    expect(page).toContain("firstSyncDone");
    expect(page).toContain("selectedRequestId");
    expect(page).toContain("No human review required (auto-executed)");
    expect(page).toContain("Demo seeded customers only. In the real product, customer identity comes from the logged-in session, not a name typed in the message.");
    expect(page).toContain('aria-describedby="customer-demo-note"');
  });

  it("transient UI: toast cleared on new action, controls locked while busy", () => {
    const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    const css = readFileSync(new URL("../app/globals.css", import.meta.url), "utf8");
    // clearToast defined and called when starting send/decide/reset
    expect(page).toContain("const clearToast");
    expect(page.match(/clearToast\(\);/g)?.length).toBeGreaterThanOrEqual(5);
    // one busy flag disables presets, send, reset, approve, reject
    expect(page).toContain("const uiBusy = resetBusy || submitBusy || decideBusy");
    expect(page.match(/disabled=\{uiBusy/g)?.length).toBeGreaterThanOrEqual(5);
    // resetting and processing states replace stale queue text
    expect(page).toContain("Resetting demo data...");
    expect(page).toContain("Agent is working on your request...");
    expect(page).toContain("firstSyncDone && !resetBusy ? total");
    // approval: refresh before toast, note cleared after success toast
    const refreshAt = page.indexOf("await loadDetail(selectedId.current);\n      showToast(toastText, toastKind);");
    expect(refreshAt).toBeGreaterThanOrEqual(0);
    expect(page.indexOf('if (succeeded) setReviewNote("");')).toBeGreaterThan(refreshAt);
    // toast bottom-anchored, never blocks controls, no top override
    expect(css).toContain("bottom:18px");
    expect(css).toContain("pointer-events:none");
    expect(css).not.toContain(".toast{top:");
  });
});
