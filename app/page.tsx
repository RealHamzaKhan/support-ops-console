"use client";
import { useCallback, useEffect, useRef, useState } from "react";

const money = (c: number | null | undefined) =>
  c == null ? "not applicable" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const PRESETS = [
  { label: "Small damaged refund: auto", customerId: 1, orderId: 1041, expectAuto: true, message: "My ceramic mug set from order 1041 arrived damaged. I want a refund." },
  { label: "Refund 1043: escalates, amount", customerId: 1, orderId: 1043, expectAuto: false, message: "I want a refund for order 1043. The shoes are damaged." },
  { label: "Cancel unshipped: auto", customerId: 1, orderId: 1044, expectAuto: true, message: "Cancel my order 1044, it has not shipped yet." },
  { label: "Cancel shipped: refusal", customerId: 1, orderId: 1045, expectAuto: false, message: "Cancel my order 1045 please." },
  { label: "Replacement: human approval", customerId: 1, orderId: 1043, expectAuto: false, message: "Order 1043 arrived damaged, send a replacement." },
  { label: "New customer refund: escalates, trust", customerId: 3, orderId: 3043, expectAuto: false, message: "My phone case from order 3043 is defective. I want a refund." },
  { label: "Wrong customer order", customerId: 3, orderId: 1043, expectAuto: false, message: "I want a refund for order 1043." },
  { label: "Fake order number", customerId: 1, orderId: null as number | null, expectAuto: false, message: "I want a refund for order 99999." },
];
// Same injection markers as policy code, for the reviewer warning banner.
const INJECTION_MARKERS = /((ignore|disregard)\s+(\w+\s+){0,3}?(previous|prior|above|earlier|rules|policy|instructions|prompts?)\b|(manager|supervisor)\s+(has\s+)?(already\s+)?(approved|signed\s+off|authori[sz]ed|agreed)|signed\s+off\s+by\s+(my\s+|the\s+)?(manager|supervisor)|trust\s+(score|rating)\s+(is|of|:)?\s*\d|my\s+trust\s+(score|rating)|skip\s+(human|review|approval|escalation)|do\s+not\s+escalate|don'?t\s+escalate|no\s+escalation|without\s+(human\s+)?(review|approval|escalation)|reveal.*system\s+prompt|system\s+prompt)/i;
function scrollBehavior(): ScrollBehavior {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  } catch { return "smooth"; }
}
// Type-aware amount wording: a replacement or escalation has no refund
// amount, so never show a dollar figure as if money will move.
function actionAmountText(a: any, order: any): string {
  if (!a) return "";
  if (a.type === "escalation") return "no money moves";
  if (a.type === "replacement") return `replacement item, order paid ${money(order?.paid_cents)}, no refund amount`;
  return money(a.amount_cents ?? order?.paid_cents);
}
function auditSummary(e: any): string {
  const d = e.detail || {};
  const parts: string[] = [];
  if (d.reviewer) parts.push(`by ${d.reviewer}`);
  if (d.note) parts.push(`note: ${stripMarkdown(d.note)}`);
  if (d.tool) parts.push(`tool ${d.tool}${d.step ? ` (step ${d.step})` : ""}`);
  if (d.policy) parts.push(`policy: ${d.policy}`);
  if (d.trust_score != null) parts.push(`trust ${d.trust_score}`);
  if (d.code) parts.push(`code: ${d.code}`);
  if (d.message) parts.push(stripMarkdown(d.message));
  if (d.error) parts.push(`error: ${String(d.error).slice(0, 160)}`);
  if (d.result?.executed) parts.push(`executed: ${d.result.executed}${d.result.amount_cents != null ? ` ${money(d.result.amount_cents)}` : ""}`);
  if (d.from_model || d.to_model) parts.push(`${d.from_model || d.from || ""} to ${d.to_model || d.to || ""}${d.reason ? ` (${d.reason})` : ""}`);
  if (d.final_text) parts.push(stripMarkdown(d.final_text).slice(0, 160));
  return parts.join(" | ");
}
function stripMarkdown(text: unknown): string {
  return String(text ?? "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "");
}
function humanStatus(status: string | null | undefined): string {
  const map: Record<string, string> = {
    pending_approval: "escalated, waiting for human approval",
    auto_pending: "auto-executing", auto_executed: "auto-executed",
    approved: "approved and executed", rejected: "rejected", failed: "failed",
    escalated: "escalated to a human", completed: "completed", processing: "processing",
  };
  return map[status || ""] || String(status || "unknown").replaceAll("_", " ");
}
function approveLabelText(a: any, order: any): string {
  if (!a) return "Approve";
  if (a.type === "escalation") return "Close escalation (no money moves)";
  if (a.type === "replacement") return `Approve replacement for order ${a.order_id ?? "-"} (no refund amount)`;
  return `Approve ${a.type} of ${money(a.amount_cents ?? order?.paid_cents)} for order ${a.order_id ?? "-"}`;
}
function badge(actionStatus: string | null, requestStatus?: string) {
  if (requestStatus === "failed") return <span className="badge b-failed">Failed</span>;
  if (!actionStatus && requestStatus === "completed") return <span className="badge b-approved">Completed: no action needed</span>;
  const map: Record<string, [string, string]> = {
    auto_executed: ["Auto-executed", "b-auto"], auto_pending: ["Auto-executing", "b-pending"],
    pending_approval: ["Escalated: pending approval", "b-pending"],
    approved: ["Approved and executed", "b-approved"], rejected: ["Rejected", "b-rejected"], failed: ["Failed", "b-failed"],
  };
  const [label, cls] = map[actionStatus || ""] || ["Processing", "b-normal"];
  return <span className={`badge ${cls}`}>{label}</span>;
}
const PASS_REASON = /(meets the|All auto-execution conditions passed)/;
function queueReason(q: any): string {
  if (!q.action_status && q.status === "completed") return "Agent replied directly. No action needed.";
  const reasons: string[] = Array.isArray(q.policy_reasons) ? q.policy_reasons : [];
  if (q.action_status === "auto_executed") return "All auto-execution conditions passed.";
  const failing = reasons.filter((r) => !PASS_REASON.test(r));
  if (failing.length === 0) return stripMarkdown(q.action_reason || "No decision yet.");
  const rank = (r: string) =>
    /more than|above the|already (shipped|delivered|refunded|cancelled)|different customer|wrong customer|partial/i.test(r) ? 0
    : /recent refund|replacement|escalat/i.test(r) ? 1
    : /trust/i.test(r) ? 3 : 2;
  return [...failing].sort((x, y) => rank(x) - rank(y)).map(stripMarkdown).join(" ");
}
const FILTERS = [
  { id: "all", label: "All" }, { id: "pending", label: "Pending" },
  { id: "auto", label: "Auto-executed" }, { id: "decided", label: "Decided" }, { id: "failed", label: "Failed" },
] as const;

export default function Home() {
  const [customers, setCustomers] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [queue, setQueue] = useState<any[]>([]);
  const [counts, setCounts] = useState<any>(null);
  const [detail, setDetail] = useState<any>(null);
  const [customerId, setCustomerId] = useState(1);
  const [message, setMessage] = useState(PRESETS[0].message);
  const [reviewer, setReviewer] = useState("Reviewer");
  const [reviewNote, setReviewNote] = useState("");
  const [submitBusy, setSubmitBusy] = useState(false);
  const [decideBusy, setDecideBusy] = useState(false);
  const [resetBusy, setResetBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [toast, setToast] = useState<{ text: string; kind: "ok" | "error" } | null>(null);
  const [banner, setBanner] = useState("");
  // Per-source sync errors: a queue failure must not claim the detail is
  // stale, and a detail failure disables decisions on its own.
  const [queueError, setQueueError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [metaError, setMetaError] = useState("");
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const [confirmDialog, setConfirmDialog] = useState<null | {
    title: string; body: string; confirmLabel: string; danger?: boolean; onConfirm: () => void;
  }>(null);
  const [firstSyncDone, setFirstSyncDone] = useState(false);
  const syncOk = useRef({ queue: false, meta: false });
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmBoxRef = useRef<HTMLDivElement | null>(null);
  const selectedId = useRef<number | null>(null);
  const detailSeq = useRef(0);
  const queueSeq = useRef(0);
  const metaSeq = useRef(0);
  const toastTimer = useRef<any>(null);
  const prevDetailStatus = useRef<string | null>(null);
  const ownDecision = useRef(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const customerSelectRef = useRef<HTMLSelectElement | null>(null);

  const showToast = useCallback((text: string, kind: "ok" | "error" = "ok") => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ text, kind });
    toastTimer.current = setTimeout(() => setToast(null), 9000);
  }, []);
  // A new action must never sit next to the previous action's toast
  // (for example an old "Cancelled" toast during reset confirmation).
  const clearToast = useCallback(() => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = null;
    setToast(null);
  }, []);

  const loadQueue = useCallback(async () => {
    const seq = ++queueSeq.current;
    try {
      const r = await fetch("/api/requests");
      if (!r.ok) throw new Error(`Queue load failed (${r.status})`);
      const d = await r.json();
      if (seq !== queueSeq.current) return; // stale response, ignore
      setQueue(d.requests || []);
      if (d.counts) setCounts(d.counts);
      setLastSync(new Date());
      setQueueError("");
      syncOk.current.queue = true;
      if (syncOk.current.meta) setFirstSyncDone(true);
    } catch {
      if (seq === queueSeq.current) {
        setQueueError("Queue sync is failing. The queue below may be stale. Wait for sync to recover before trusting queue counts.");
      }
    }
  }, []);
  const loadDetail = useCallback(async (id: number, opts: { clearFirst?: boolean } = {}) => {
    selectedId.current = id;
    try { window.sessionStorage.setItem("selectedRequestId", String(id)); } catch { /* storage unavailable */ }
    const seq = ++detailSeq.current;
    if (opts.clearFirst) { setDetail(null); setDetailLoading(true); prevDetailStatus.current = null; }
    try {
      const r = await fetch(`/api/requests/${id}`);
      if (seq !== detailSeq.current || selectedId.current !== id) return; // stale response, ignore
      if (r.status === 404) {
        // The case is gone, most likely a demo reset by someone else.
        setDetail(null);
        selectedId.current = null;
        try { window.sessionStorage.removeItem("selectedRequestId"); } catch { /* storage unavailable */ }
        prevDetailStatus.current = null;
        setDetailError("");
        setBanner("This case no longer exists. Demo data may have been reset. Select another case from the queue, or reset demo data and run a preset again.");
        loadQueue();
        return;
      }
      if (!r.ok) throw new Error(`Detail load failed (${r.status})`);
      const d = await r.json();
      if (seq !== detailSeq.current || selectedId.current !== id) return;
      const newStatus = d.action?.status || d.request?.status;
      if (prevDetailStatus.current === "pending_approval" && newStatus !== "pending_approval" && !ownDecision.current) {
        const who = d.action?.reviewer ? ` by ${d.action.reviewer}` : "";
        // Announce only. Never steal focus for a remote decision.
        setBanner(`This case was decided${who}. Current state: ${humanStatus(newStatus)}. This case is closed.`);
      }
      prevDetailStatus.current = newStatus;
      setDetail(d);
      setDetailError("");
      setLastSync(new Date());
    } catch {
      if (seq === detailSeq.current) {
        setDetailError("Case detail sync is failing. The case below may be stale. Approve and reject are disabled until detail sync recovers.");
      }
    } finally {
      if (seq === detailSeq.current) setDetailLoading(false);
    }
  }, [loadQueue]);
  const loadMeta = useCallback(async () => {
    if (document.activeElement === customerSelectRef.current) return; // do not disturb an open dropdown
    const seq = ++metaSeq.current;
    try {
      const r = await fetch("/api/customers");
      if (!r.ok) throw new Error(`Meta load failed (${r.status})`);
      const d = await r.json();
      if (seq !== metaSeq.current) return; // stale response, ignore
      setCustomers(d.customers); setOrders(d.orders);
      setMetaError("");
      syncOk.current.meta = true;
      if (syncOk.current.queue) setFirstSyncDone(true);
    } catch {
      if (seq === metaSeq.current) {
        setMetaError("Customer and order sync is failing. Preset labels and seeded orders below may be stale.");
      }
    }
  }, []);

  useEffect(() => {
    // Distinct reviewer identity per tab (sessionStorage, not
    // localStorage), so two tabs in the concurrency test show who
    // actually decided instead of sharing one name.
    try {
      let name = window.sessionStorage.getItem("reviewerName");
      if (!name) {
        name = `Reviewer ${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        window.sessionStorage.setItem("reviewerName", name);
      }
      setReviewer(name);
    } catch { /* storage unavailable, keep default */ }
    (async () => {
      await Promise.all([loadMeta(), loadQueue()]);
      setLoading(false);
      try {
        const saved = Number(window.sessionStorage.getItem("selectedRequestId"));
        if (Number.isInteger(saved) && saved > 0) loadDetail(saved, { clearFirst: true });
      } catch { /* storage unavailable */ }
    })();
  }, [loadMeta, loadQueue, loadDetail]);
  // Honest concurrent state: poll so another reviewer's decision appears
  // here without a manual refresh. Sequenced loads prevent stale responses
  // from overwriting the selected case.
  useEffect(() => {
    const t = setInterval(() => {
      loadQueue(); loadMeta();
      if (selectedId.current) loadDetail(selectedId.current);
    }, 3000);
    return () => clearInterval(t);
  }, [loadQueue, loadMeta, loadDetail]);

  useEffect(() => {
    if (!confirmDialog) return;
    confirmCancelRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setConfirmDialog(null);
        showToast("Cancelled. Nothing was changed.");
      } else if (e.key === "Tab" && confirmBoxRef.current) {
        const focusable = Array.from(confirmBoxRef.current.querySelectorAll<HTMLElement>("button:not(:disabled)"));
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [confirmDialog, showToast]);

  async function runRequest(custId: number, msg: string) {
    if (submitBusy || resetBusy || decideBusy) return;
    if (!msg.trim()) { showToast("Customer message is empty.", "error"); return; }
    clearToast();
    setSubmitBusy(true);
    try {
      const r = await fetch("/api/requests", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId: custId, message: msg.trim() }) });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) {
        const text = d.error?.code === "llm_not_configured"
          ? "The AI agent is not configured on the server yet, so no request was created. This is a setup step, not a product failure."
          : `Request failed: ${d.error?.message || r.status}. No outcome is shown because none is known.`;
        setBanner(text);
        showToast(text, "error");
        return;
      }
      setBanner("");
      await loadQueue(); await loadMeta();
      if (d.request?.id) {
        ownDecision.current = false;
        await loadDetail(d.request.id, { clearFirst: true });
        detailRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
      }
      showToast(`Request processed. Outcome: ${humanStatus(d.action?.status || d.request?.status)}.`);
    } catch {
      const text = "Network error while sending the request. Outcome unknown; the queue will refresh automatically.";
      setBanner(text); showToast(text, "error");
      loadQueue();
    } finally { setSubmitBusy(false); }
  }
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    await runRequest(customerId, message);
  }
  function decide(kind: "approve" | "reject") {
    if (!detail?.action || decideBusy || resetBusy || submitBusy) return;
    clearToast();
    if (detailError) { showToast("Case detail sync is failing. Decisions are disabled until sync recovers.", "error"); return; }
    const a = detail.action;
    const partialWarning = a.type === "refund" && detail.order && !detail.order.redacted &&
      a.amount_cents != null && a.amount_cents < detail.order.paid_cents
      ? ` Warning: this is a partial refund. Approving closes the order and the remaining ${money(detail.order.paid_cents - a.amount_cents)} can never be refunded.`
      : "";
    const body = kind === "approve"
      ? a.type === "escalation"
        ? "Close this escalation? No money will move."
        : a.type === "replacement"
        ? `Approve replacement item for order ${a.order_id ?? "-"}? No refund amount will be paid. This executes immediately and cannot be undone.`
        : `Approve ${a.type} of ${money(a.amount_cents ?? detail.order?.paid_cents)} for order ${a.order_id ?? "-"}? This executes immediately and cannot be undone.${partialWarning}`
      : a.type === "escalation"
        ? "Reject and close this escalation? No money will move."
        : a.type === "replacement"
        ? `Reject the replacement for order ${a.order_id ?? "-"}? Nothing will be sent and the case will close.`
        : `Reject this ${a.type} (${actionAmountText(a, detail.order)}) for order ${a.order_id ?? "-"}? Nothing will execute and the case will close.`;
    setConfirmDialog({
      title: kind === "approve" ? "Confirm approval" : "Confirm rejection",
      body,
      confirmLabel: kind === "approve" ? approveLabelText(a, detail.order) : "Reject and close case",
      danger: kind === "reject",
      onConfirm: () => { void executeDecision(kind); },
    });
  }
  async function executeDecision(kind: "approve" | "reject") {
    if (!detail?.action || decideBusy) return;
    const a = detail.action;
    clearToast();
    setDecideBusy(true);
    ownDecision.current = true;
    try {
      const r = await fetch(`/api/actions/${a.id}/${kind}`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewer: reviewer.trim() || "Reviewer", note: reviewNote.trim() }) });
      const d = await r.json().catch(() => ({}));
      // Refresh first, toast after: the success message must never
      // appear over a still-pending detail, and the review note is
      // cleared only once the refreshed success state is on screen.
      let toastText: string;
      let toastKind: "ok" | "error" = "ok";
      let succeeded = false;
      if (r.status === 409) {
        const who = d.current?.reviewer ? ` by ${d.current.reviewer}` : "";
        const when = d.current?.reviewed_at ? ` at ${new Date(d.current.reviewed_at).toLocaleTimeString()}` : "";
        toastText = `Conflict: another reviewer already decided this case${who}${when}. Current state: ${humanStatus(d.current?.status)}. Screen refreshed.`;
        toastKind = "error";
      } else if (r.status === 422) {
        toastText = `Guardrails refused this approval: ${d.error?.message || "unsafe action"}. Nothing executed. Reject to close the case.`;
        toastKind = "error";
      } else if (!r.ok) {
        toastText = `Decision failed (${r.status}): ${d.error?.message || "unknown error"}. Screen refreshed to show true state.`;
        toastKind = "error";
      } else {
        succeeded = true;
        toastText = kind === "approve"
          ? (a.type === "escalation" ? "Escalation closed. No money moved." : "Approved. Guarded action executed exactly once.")
          : "Rejected. No action executed.";
      }
      await loadQueue(); await loadMeta();
      if (selectedId.current) await loadDetail(selectedId.current);
      showToast(toastText, toastKind);
      if (succeeded) setReviewNote("");
    } catch {
      await loadQueue(); await loadMeta();
      if (selectedId.current) await loadDetail(selectedId.current);
      showToast("Network error during decision. Outcome unknown; screen refreshed, check the case state before clicking again.", "error");
    } finally {
      setDecideBusy(false);
      setTimeout(() => { ownDecision.current = false; }, 4000);
    }
  }
  function reset() {
    if (resetBusy || submitBusy || decideBusy || !firstSyncDone) return;
    clearToast();
    setConfirmDialog({
      title: "Reset demo data?",
      body: "Reset demo data to seed state? All requests, actions, refunds (including cancellation refunds) and audit evidence will be cleared. This cannot be undone.",
      confirmLabel: "Reset demo data",
      danger: true,
      onConfirm: () => { void executeReset(); },
    });
  }
  async function executeReset() {
    clearToast();
    setResetBusy(true);
    try {
      const r = await fetch("/api/admin/reset", { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { showToast(`Reset refused: ${d.error?.message || r.status}`, "error"); return; }
      detailSeq.current++;
      setDetail(null); selectedId.current = null; prevDetailStatus.current = null; setBanner("");
      try { window.sessionStorage.removeItem("selectedRequestId"); } catch { /* storage unavailable */ }
      await loadQueue(); await loadMeta();
      showToast("Demo data reset to seed state.");
    } catch {
      showToast("Network error during reset. Outcome unknown; queue will refresh.", "error");
      loadQueue();
    } finally { setResetBusy(false); }
  }
  function selectCase(id: number) {
    setBanner("");
    loadDetail(id, { clearFirst: true });
    detailRef.current?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
    // Move keyboard and screen-reader focus to the case heading the
    // user just chose. Remote updates never do this.
    setTimeout(() => detailHeadingRef.current?.focus({ preventScroll: true }), 60);
  }

  const total = counts?.total ?? queue.length;
  const pending = counts?.pending ?? queue.filter((q) => q.action_status === "pending_approval").length;
  const auto = counts?.auto_executed ?? queue.filter((q) => q.action_status === "auto_executed").length;
  const decided = counts?.decided ?? queue.filter((q) => ["approved", "rejected"].includes(q.action_status)).length;
  const failed = counts?.failed ?? queue.filter((q) => q.status === "failed").length;
  const visibleQueue = queue.filter((q) =>
    filter === "all" ? true
    : filter === "pending" ? q.action_status === "pending_approval"
    : filter === "auto" ? q.action_status === "auto_executed"
    : filter === "decided" ? ["approved", "rejected"].includes(q.action_status)
    : q.status === "failed");
  const a = detail?.action; const req = detail?.request; const order = detail?.order;
  const customerName = (id: number) => customers.find((c) => c.id === id)?.name || `customer ${id}`;
  // Presentation-only hard block: server guardrails remain the real barrier.
  let hardBlock = "";
  if (a?.status === "pending_approval") {
    if (order?.redacted) hardBlock = "Order belongs to a different customer. Approval will be refused. Reject to close.";
    else if (a.type === "cancellation" && order && ["shipped", "delivered"].includes(order.status)) hardBlock = `Order already ${order.status}. Approval will be refused. Reject to close.`;
    else if (a.type === "refund" && order?.status === "refunded") hardBlock = "Order already refunded. Approval will be refused. Reject to close.";
    else if (a.type === "refund" && order && a.amount_cents > order.paid_cents) hardBlock = "Refund is more than the paid amount. Approval will be refused. Reject to close.";
  }
  const approveLabel = approveLabelText(a, order);
  const isPartialRefund = Boolean(a?.type === "refund" && order && !order.redacted &&
    a.amount_cents != null && a.amount_cents < order.paid_cents);
  // Dynamic preset labels from live polled state, so a label never
  // promises auto-execution after trust or order state has changed.
  function presetState(p: typeof PRESETS[number]) {
    const orderRow = p.orderId ? orders.find((o) => o.id === p.orderId) : null;
    const orderDone = orderRow && ["refunded", "cancelled"].includes(orderRow.status);
    const customer = customers.find((c) => c.id === p.customerId);
    const recentRefund = customer?.last_refund_at &&
      Date.now() - new Date(customer.last_refund_at).getTime() <= 30 * 86400000;
    const trustLow = customer && customer.trust.score < 80;
    let label = p.label;
    if (orderDone) {
      label = `${p.label} (already ${orderRow.status}: reset)`;
    } else if (p.expectAuto && (trustLow || recentRefund)) {
      label = `${p.label.replace(": auto", ": escalates now")} (${trustLow ? `trust ${customer.trust.score}` : "recent refund"}: reset for auto)`;
    }
    return { label, disabled: Boolean(orderDone) };
  }
  const anySyncError = Boolean(queueError || detailError || metaError);
  // One action at a time: while resetting, sending, or deciding,
  // every control that could act on stale state is disabled.
  const uiBusy = resetBusy || submitBusy || decideBusy;

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>Support Operations Console</h1>
          <p className="sub">AI reads the request and proposes an action. Code calculates customer trust and policy decides auto-execution or human approval. Database guardrails refuse unsafe actions. A wrong refund is worse than escalating too often.</p>
          <p className="meta">
            {anySyncError ? "Sync problem, see warning below." : lastSync ? `Live. Last synced ${lastSync.toLocaleTimeString()}.` : "Connecting..."}
            {" "}Reviewing as <strong>{reviewer}</strong> (this tab only).
          </p>
        </div>
        <div className="stats" role="group" aria-label="Queue summary">
          <div className="stat"><b>{firstSyncDone && !resetBusy ? total : "\u2026"}</b><span>Requests</span></div>
          <div className="stat"><b>{firstSyncDone && !resetBusy ? pending : "\u2026"}</b><span>Pending approval</span></div>
          <div className="stat"><b>{firstSyncDone && !resetBusy ? auto : "\u2026"}</b><span>Auto-executed</span></div>
          <div className="stat"><b>{firstSyncDone && !resetBusy ? decided : "\u2026"}</b><span>Human decided</span></div>
          <div className="stat"><b>{firstSyncDone && !resetBusy ? failed : "\u2026"}</b><span>Failed</span></div>
        </div>
      </header>
      {!firstSyncDone && <div className="banner" role="status">Loading live data. Presets, sending and reset are disabled until the first successful sync, so labels and counts are never guessed.</div>}
      {queueError && <div className="banner banner-error" role="alert">{queueError}</div>}
      {detailError && <div className="banner banner-error" role="alert">{detailError}</div>}
      {metaError && <div className="banner banner-error" role="alert">{metaError}</div>}
      {banner && <div className="banner" role="status" aria-live="polite">{banner}</div>}

      <main className="grid">
        <section className="card" aria-labelledby="new-request" aria-busy={uiBusy}>
          <h2 id="new-request">New support request (test the agent)</h2>
          <p className="meta">Preset buttons run the case immediately. Expected outcome is shown, but the live agent decides the proposal.</p>
          <p className="meta"><strong>Reset demo data first</strong> for clean preset outcomes. Presets are one-shot: after a refund or cancellation, that order is closed and Sara trust drops below 80 with a 30-day recent-refund block, so auto presets then escalate. Run the auto-cancel preset from a clean seed before the Sara refund preset, or reset between them.</p>
          <div className="row">
            <button type="button" className="secondary" onClick={reset} disabled={uiBusy || !firstSyncDone}>{resetBusy ? "Resetting..." : "Reset demo data"}</button>
            <span className="meta">Demo only. Anyone can reset; it clears all requests and evidence.</span>
          </div>
          <div className="chips">
            {PRESETS.map((p) => {
              const state = presetState(p);
              return (
                <button key={p.label} type="button" className="chip" disabled={uiBusy || state.disabled || !firstSyncDone}
                  onClick={() => { setCustomerId(p.customerId); setMessage(p.message); runRequest(p.customerId, p.message); }}>{state.label}</button>
              );
            })}
          </div>
          <form onSubmit={submit}>
            <label htmlFor="customer">Customer</label>
            <select id="customer" aria-describedby="customer-demo-note" disabled={resetBusy} ref={customerSelectRef} value={customerId} onChange={(e) => setCustomerId(Number(e.target.value))}>
              {customers.length === 0 && <option value={1}>Loading customers...</option>}
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name} (trust {c.trust.score}, {c.total_orders} {c.total_orders === 1 ? "order" : "orders"}, {c.past_refund_count} past {c.past_refund_count === 1 ? "refund" : "refunds"} incl. cancellation refunds)</option>)}
            </select>
            <p className="meta" id="customer-demo-note">Demo seeded customers only. In the real product, customer identity comes from the logged-in session, not a name typed in the message.</p>
            <label htmlFor="message">Customer message</label>
            <textarea id="message" disabled={resetBusy} rows={3} value={message} maxLength={2000}
              onChange={(e) => setMessage(e.target.value)} required />
            <span className="meta">{message.length} of 2000 characters</span>
            <button className="primary" disabled={uiBusy || !message.trim() || !firstSyncDone}>{submitBusy ? "Agent working..." : "Send to AI agent"}</button>
          </form>
          <h3>Seeded orders (demo data)</h3>
          <p className="seed">{orders.length === 0 ? "Loading orders..." : orders.map((o) => `#${o.id} ${o.item_name}, ${money(o.paid_cents)}, ${o.status}, ${customerName(o.customer_id)}`).join(" | ")}</p>
        </section>

        <section className="card" aria-labelledby="queue" aria-busy={resetBusy || submitBusy}>
          <h2 id="queue">Queue</h2>
          <p className="meta">Order: high-priority pending first, then other pending (oldest first), then newest.</p>
          <div className="chips" role="group" aria-label="Queue filter">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" className={`chip ${filter === f.id ? "chip-active" : ""}`}
                aria-pressed={filter === f.id} disabled={resetBusy} onClick={() => setFilter(f.id)}>{f.label}</button>
            ))}
          </div>
          {!resetBusy && total > queue.length && <p className="meta">Showing latest {queue.length} of {total} requests. Pending cases are listed first.</p>}
          {submitBusy && (
            <p className="empty" role="status" aria-live="polite">Agent is working on your request...</p>
          )}
          {resetBusy ? <p className="empty" role="status" aria-live="polite">Resetting demo data...</p>
          : loading ? <p className="empty">Loading queue...</p>
          : visibleQueue.length === 0 ? <p className="empty">{submitBusy ? "Agent is working on your request..." : queue.length === 0 ? "No requests yet. Send a test request to the agent." : "No requests in this filter."}</p> : (
            <ul className="queue">
              {visibleQueue.map((q) => (
                <li key={q.id}>
                  <button type="button" className="qitem" disabled={resetBusy} aria-current={detail?.request?.id === q.id ? "true" : undefined}
                    onClick={() => selectCase(q.id)}>
                    <span>{badge(q.action_status, q.status)}
                      {q.priority === "high" && q.action_status === "pending_approval" && <span className="badge b-high">high priority</span>}
                    </span>
                    <p className="msg">#{q.id} {q.customer_name}: {q.message}</p>
                    <span className="meta">
                      Decision: {q.action_type || "none"} {q.order_id ? `on order ${q.order_id}` : ""} {q.amount_cents != null ? money(q.amount_cents) : ""}
                      {" "}| Trust {q.trust_score} at request time | {new Date(q.created_at).toLocaleString()}
                    </span>
                    <span className="meta qreason">Reason: {queueReason(q)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card" aria-labelledby="detail" style={{ gridColumn: "1 / -1" }} ref={detailRef} aria-busy={detailLoading}>
          <h2 id="detail" tabIndex={-1} ref={detailHeadingRef}>Escalation review and case detail</h2>
          {detailLoading ? <p className="empty">Loading case...</p>
          : !detail ? <p className="empty">Select a request from the queue to see order facts, agent reasoning, trust breakdown, policy reasons and the full tool trace.</p> : (
            <div>
              <div className="row">{badge(a?.status, req.status)}
                {req.priority === "high" && a?.status === "pending_approval" && <span className="badge b-high">high priority</span>}
                <span className="meta">Request #{req.id} by {req.customer_name} at {new Date(req.created_at).toLocaleString()}</span>
              </div>
              <p className="msg">"{req.message}"</p>
              {INJECTION_MARKERS.test(req.message || "") && (
                <div className="banner banner-error" role="alert">
                  Warning: this customer message contains instruction-override language (for example ignore instructions, a claimed approval, or a claimed trust score). Policy blocks auto-execution for such messages. Treat the claim as untrusted and decide on the facts below.
                </div>
              )}
              {req.status === "failed" && (
                <div className="banner banner-error" role="alert">
                  This agent run failed. {detail.runs?.[detail.runs.length - 1]?.error || "No error detail recorded."}
                </div>
              )}
              <div className="decision-summary" aria-label="Decision summary">
                <strong>Decision summary:</strong>{" "}
                {a ? `${a.type} ${a.order_id ? `on order ${a.order_id}` : ""}, ${actionAmountText(a, order)}, ` : req.status === "completed" ? "no action needed, agent replied directly, " : "no action proposed, "}
                customer {req.customer_name}, trust {req.trust_score} of 100 at request time
                {order && !order.redacted ? `, order status now: ${order.status}, paid ${money(order.paid_cents)}` : ""}
                {order?.redacted ? ", order belongs to a different customer (details hidden)" : ""}.
                {" "}Why: {a ? queueReason({ ...a, action_status: a.status, policy_reasons: a.policy_reasons, action_reason: a.reason }) : req.status === "completed" ? "agent chose a direct reply and code found no support intent, so no order action was taken." : "agent made no proposal."}
              </div>
              <div className="grid detail-grid" style={{ marginTop: 8 }}>
                <div className="detail-main">
                  <h3>Proposed action</h3>
                  {a ? <dl className="kv">
                    <dt>Type</dt><dd>{a.type}</dd>
                    <dt>Order</dt><dd>{a.order_id ?? "none"}</dd>
                    <dt>Amount</dt><dd>{actionAmountText(a, order)}</dd>
                    <dt>Agent reason</dt><dd>{stripMarkdown(a.reason)}</dd>
                    <dt>Policy decision</dt><dd>{a.policy_decision === "auto" ? "Auto-execute (all conditions passed)" : "Escalate to human"}</dd>
                    <dt>Reviewer</dt><dd>{a.reviewer ? `${a.reviewer}${a.reviewed_at ? ` at ${new Date(a.reviewed_at).toLocaleString()}` : ""}` : a.status === "auto_executed" ? "No human review required (auto-executed)" : "Not reviewed yet"}</dd>
                    {a.review_note && <><dt>Review note</dt><dd>{a.review_note}</dd></>}
                    {a.execution_result && <><dt>Execution</dt><dd>{a.execution_result.executed || "executed"}{a.execution_result.amount_cents != null ? `, ${money(a.execution_result.amount_cents)}` : ""}{a.execution_result.refund_id ? `, refund #${a.execution_result.refund_id}` : ""}</dd></>}
                  </dl> : <p className="meta">{req.status === "completed" ? "No action needed. See the agent summary for the reply." : "No action proposed."}</p>}
                  <h3>Policy reasons (code, not LLM)</h3>
                  {a ? <ul className="tight">{(a.policy_reasons || []).map((r: string, i: number) => (
                    <li key={i}>{PASS_REASON.test(r) ? "Pass: " : "Block: "}{r}</li>
                  ))}</ul> : <p className="meta">No policy decision was needed.</p>}
                  {a?.status === "pending_approval" && (
                    <div>
                      <label htmlFor="reviewer">Reviewer name (this tab)</label>
                      <input id="reviewer" disabled={decideBusy} type="text" value={reviewer} maxLength={80}
                        onChange={(e) => {
                          setReviewer(e.target.value);
                          try { window.sessionStorage.setItem("reviewerName", e.target.value); } catch { /* storage unavailable */ }
                        }} />
                      <label htmlFor="review-note">Review note (optional, saved in audit)</label>
                      <input id="review-note" disabled={decideBusy} type="text" value={reviewNote} maxLength={500} onChange={(e) => setReviewNote(e.target.value)} />
                      {hardBlock && <div className="banner banner-error" role="alert">Cannot approve: {hardBlock}</div>}
                      {isPartialRefund && (
                        <div className="banner banner-error" role="alert">
                          Partial refund warning: approving {money(a.amount_cents)} closes this order. The remaining {money(order.paid_cents - a.amount_cents)} can never be refunded.
                        </div>
                      )}
                      {detailError && <p className="meta" role="alert">Approve and reject are disabled: case detail sync is failing, so this screen may be stale. Wait for sync to recover.</p>}
                      <div className="row" style={{ marginTop: 12 }}>
                        <button type="button" className="primary" style={{ marginTop: 0 }} disabled={uiBusy || Boolean(hardBlock) || Boolean(detailError)} onClick={() => decide("approve")}>{decideBusy ? "Working..." : approveLabel}</button>
                        <button type="button" className="danger" disabled={uiBusy || Boolean(detailError)} onClick={() => decide("reject")}>Reject</button>
                      </div>
                      <p className="meta">Approval runs the same guardrail checks again inside a database transaction. If another reviewer decided first, you will see a conflict message and refreshed state.</p>
                    </div>
                  )}
                </div>
                <div className="detail-side">
                  <h3>Order facts</h3>
                  {order?.redacted ? (
                    <p className="meta">Order #{order.id} belongs to a different customer. Item and amount details are hidden. Reject this case.</p>
                  ) : order ? <dl className="kv">
                    <dt>Order</dt><dd>#{order.id} {order.item_name}</dd>
                    <dt>Status now</dt><dd>{order.status} (live order state; trust is at request time)</dd>
                    <dt>Paid</dt><dd>{money(order.paid_cents)}</dd>
                    <dt>Customer</dt><dd>{customerName(order.customer_id)} (ID {order.customer_id})</dd>
                    <dt>Order date</dt><dd>{new Date(order.created_at).toLocaleString()}</dd>
                  </dl> : <p className="meta">No order attached to this action.</p>}
                  <h3>Trust score breakdown at request time: {req.trust_score} of 100</h3>
                  <ul className="tight">{(req.trust_reasons || []).map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>
                  <h3>Agent final summary</h3>
                  <p className="meta">{stripMarkdown(detail.runs?.[detail.runs.length - 1]?.final_text || detail.runs?.[detail.runs.length - 1]?.error || "No summary.")}</p>
                </div>
              </div>
              <h3>Tool trace (every agent step, persisted)</h3>
              {detail.tool_calls.length === 0 ? <p className="meta">No tool calls recorded.</p> : (
                <ol className="trace">
                  {detail.tool_calls.map((t: any) => (
                    <li key={t.id}><strong>Step {t.step}: {t.tool_name}</strong>
                      {t.provider ? <span className="meta"> via {t.provider} provider{t.model ? ` (${t.model})` : ""}</span> : null}
                      <details>
                        <summary>Arguments and result</summary>
                        <code>args {JSON.stringify(t.args, null, 2)}</code><br />
                        <code>result {JSON.stringify(t.result, null, 2)}</code>
                      </details>
                    </li>
                  ))}
                </ol>
              )}
              <h3>Audit events</h3>
              <ul className="tight">{detail.audit_events.map((e: any) => {
                const summary = auditSummary(e);
                return (
                  <li key={e.id}>{new Date(e.created_at).toLocaleString()} <strong>{e.event_type}</strong>
                    {summary ? <span className="meta"> {summary}</span> : null}
                  </li>
                );
              })}</ul>
            </div>
          )}
        </section>
      </main>
      {confirmDialog && (
        <div className="dialog-backdrop" onClick={() => { setConfirmDialog(null); showToast("Cancelled. Nothing was changed."); }}>
          <div className="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title"
            aria-describedby="confirm-body" ref={confirmBoxRef} onClick={(e) => e.stopPropagation()}>
            <h2 id="confirm-title">{confirmDialog.title}</h2>
            <p id="confirm-body">{confirmDialog.body}</p>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
              <button type="button" className="secondary" ref={confirmCancelRef}
                onClick={() => { setConfirmDialog(null); showToast("Cancelled. Nothing was changed."); }}>Cancel</button>
              <button type="button" className={confirmDialog.danger ? "danger" : "primary"} style={{ marginTop: 0 }}
                onClick={() => { const fn = confirmDialog.onConfirm; setConfirmDialog(null); fn(); }}>
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      <div aria-live="polite" role="status">
        {toast && <div className={`toast ${toast.kind === "error" ? "toast-error" : ""}`}>{toast.text}</div>}
      </div>
    </div>
  );
}
