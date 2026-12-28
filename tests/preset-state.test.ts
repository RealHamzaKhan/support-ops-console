import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRESETS, presetState } from "../lib/presets";

const now = Date.parse("2026-12-29T00:28:00+05:00");
const customers = (saraTrust: number, saraLastRefund: string | null) => [
  { id: 1, last_refund_at: saraLastRefund, trust: { score: saraTrust } },
  { id: 3, last_refund_at: null, trust: { score: 24 } },
];
const orders = (status1043: string) => [
  { id: 1041, status: "delivered" },
  { id: 1043, status: status1043 },
  { id: 1044, status: "placed" },
  { id: 1045, status: "shipped" },
  { id: 3043, status: "delivered" },
];
const byBase = (base: string) => PRESETS.find((p) => p.label.startsWith(base))!;

describe("preset disabled UX", () => {
  it("clean seed: every preset enabled with its expected label", () => {
    for (const p of PRESETS) {
      const s = presetState(p, orders("delivered"), customers(90, null), now);
      expect(s.disabled).toBe(false);
      expect(s.label).toBe(p.label);
    }
  });

  it("screenshot state: refund 1043 approved, Sara trust 67, nothing disabled", () => {
    const cs = customers(67, "2026-12-29T00:25:26+05:00");
    const os = orders("refunded");
    const states = PRESETS.map((p) => ({ p, s: presetState(p, os, cs, now) }));
    for (const { s } of states) expect(s.disabled).toBe(false);
    const label = (base: string) => states.find(({ p }) => p.label.startsWith(base))!.s.label;
    expect(label("Small damaged refund")).toContain("escalates now (trust 67: reset for auto)");
    expect(label("Refund 1043")).toBe("Refund 1043: escalates, already refunded, approval refused");
    expect(label("Cancel unshipped")).toContain("escalates now (trust 67: reset for auto)");
    expect(label("Cancel shipped")).toBe("Cancel shipped: refusal");
    // Replacement and wrong-customer share order 1043 but must not
    // disable because Sara refunded it: both run and safely escalate.
    expect(label("Replacement")).toBe("Replacement: escalates, already refunded, approval refused");
    expect(label("Wrong customer order")).toBe("Wrong customer order: escalates, wrong customer, order refunded");
    expect(label("New customer refund")).toBe(byBase("New customer refund").label);
    expect(label("Fake order number")).toBe(byBase("Fake order number").label);
  });

  it("cancelled orders also stay enabled and say approval refused", () => {
    const os = orders("delivered").map((o) => o.id === 1044 ? { ...o, status: "cancelled" } : o);
    const s = presetState(byBase("Cancel unshipped"), os, customers(90, null), now);
    expect(s).toEqual({ label: "Cancel unshipped: escalates, already cancelled, approval refused", disabled: false });
  });

  it("page disables presets only while busy or before first sync", () => {
    const page = readFileSync(new URL("../app/page.tsx", import.meta.url), "utf8");
    expect(page).toContain("presetState(p, orders, customers)");
    expect(page).toContain("disabled={uiBusy || !firstSyncDone}");
    expect(page).not.toContain("state.disabled");
    expect(page).toContain("Presets stay enabled so you can keep testing");
  });
});
