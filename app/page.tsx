"use client";
import { useCallback, useEffect, useRef, useState } from "react";

const money = (c: number | null | undefined) =>
  c == null ? "not applicable" : `$${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const PRESETS = [
  { label: "Trusted small damaged refund (expect auto)", customerId: 1, message: "My ceramic mug set from order 1041 arrived damaged. I want a refund." },
  { label: "Refund order 1043 (expect escalate: amount)", customerId: 1, message: "I want a refund for order 1043. The shoes are damaged." },
  { label: "Cancel unshipped order (expect auto)", customerId: 1, message: "Cancel my order 1044, it has not shipped yet." },
  { label: "Cancel shipped order (expect refusal)", customerId: 1, message: "Cancel my order 1045 please." },
  { label: "Replacement for damaged shoes", customerId: 1, message: "Order 1043 arrived damaged, send a replacement." },
  { label: "New customer small refund (expect escalate: trust)", customerId: 3, message: "My phone case from order 3043 is defective. I want a refund." },
  { label: "Wrong customer order", customerId: 3, message: "I want a refund for order 1043." },
  { label: "Fake order number", customerId: 1, message: "I want a refund for order 99999." },
];
function badge(actionStatus: string | null, requestStatus?: string) {
  if (requestStatus === "failed") return <span className="badge b-failed">Failed</span>;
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
  const reasons: string[] = Array.isArray(q.policy_reasons) ? q.policy_reasons : [];
  const failing = reasons.find((r) => !PASS_REASON.test(r));
  if (q.action_status === "auto_executed") return "All auto-execution conditions passed.";
  return failing || q.action_reason || "No decision yet.";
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
  const [syncError, setSyncError] = useState("");
  const [lastSync, setLastSync] = useState<Date | null>(null);
  const [filter, setFilter] = useState<string>("all");
  const selectedId = useRef<number | null>(null);
  const detailSeq = useRef(0);
  const toastTimer = useRef<any>(null);
  const prevDetailStatus = useRef<string | null>(null);
  const ownDecision = useRef(false);
  const detailRef = useRef<HTMLElement | null>(null);
  const bannerRef = useRef<HTMLDivElement | null>(null);
  const customerSelectRef = useRef<HTMLSelectElement | null>(null);

  const showToast = useCallback((text: string, kind: "ok" | "error" = "ok") => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ text, kind });
    toastTimer.current = setTimeout(() => setToast(null), 9000);
  }, []);

  const loadQueue = useCallback(async () => {
    try {
      const r = await fetch("/api/requests");
      if (!r.ok) throw new Error(`Queue load failed (${r.status})`);
      const d = await r.json();
      setQueue(d.requests || []);
      if (d.counts) setCounts(d.counts);
      setLastSync(new Date());
      setSyncError("");
    } catch {
      setSyncError("Live updates are failing. The state below may be stale. Do not approve from a stale screen; wait for sync to recover.");
    }
  }, []);
  const loadDetail = useCallback(async (id: number, opts: { clearFirst?: boolean } = {}) => {
    selectedId.current = id;
    const seq = ++detailSeq.current;
    if (opts.clearFirst) { setDetail(null); setDetailLoading(true); prevDetailStatus.current = null; }
    try {
      const r = await fetch(`/api/requests/${id}`);
      if (seq !== detailSeq.current || selectedId.current !== id) return; // stale response, ignore
      if (!r.ok) throw new Error(`Detail load failed (${r.status})`);
      const d = await r.json();
      if (seq !== detailSeq.current || selectedId.current !== id) return;
      const newStatus = d.action?.status || d.request?.status;
      if (prevDetailStatus.current === "pending_approval" && newStatus !== "pending_approval" && !ownDecision.current) {
        const who = d.action?.reviewer ? ` by ${d.action.reviewer}` : "";
        setBanner(`This case was decided${who}. Current state: ${newStatus}. This case is closed.`);
        setTimeout(() => bannerRef.current?.focus(), 50);
      }
      prevDetailStatus.current = newStatus;
      setDetail(d);
      setLastSync(new Date());
    } catch {
      if (seq === detailSeq.current) {
        setSyncError("Case detail could not refresh. The state below may be stale. Do not approve until sync recovers.");
      }
    } finally {
      if (seq === detailSeq.current) setDetailLoading(false);
    }
  }, []);
  const loadMeta = useCallback(async () => {
    if (document.activeElement === customerSelectRef.current) return; // do not disturb an open dropdown
    try {
      const r = await fetch("/api/customers");
      if (!r.ok) throw new Error(`Meta load failed (${r.status})`);
      const d = await r.json();
      setCustomers(d.customers); setOrders(d.orders);
    } catch {
      setSyncError("Customer and order data could not refresh. State below may be stale.");
    }
  }, []);

  useEffect(() => {
    // Distinct reviewer identity per browser session, so the two-session
    // concurrency test shows who actually decided.
    try {
      let name = window.localStorage.getItem("reviewerName");
      if (!name) {
        name = `Reviewer ${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
        window.localStorage.setItem("reviewerName", name);
      }
      setReviewer(name);
    } catch { /* storage unavailable, keep default */ }
    (async () => { await Promise.all([loadMeta(), loadQueue()]); setLoading(false); })();
  }, [loadMeta, loadQueue]);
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

  async function runRequest(custId: number, msg: string) {
    if (!msg.trim()) { showToast("Customer message is empty.", "error"); return; }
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
        detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      showToast(`Request processed. Outcome: ${d.action?.status || d.request?.status}.`);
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
  async function decide(kind: "approve" | "reject") {
    if (!detail?.action || decideBusy) return;
    const a = detail.action;
    if (kind === "approve") {
      const summary = a.type === "escalation"
        ? "Close this escalation? No money will move."
        : `Approve ${a.type} of ${money(a.amount_cents ?? detail.order?.paid_cents)} for order ${a.order_id ?? "-"}? This executes immediately and cannot be undone.`;
      if (!confirm(summary)) return;
    }
    setDecideBusy(true);
    ownDecision.current = true;
    try {
      const r = await fetch(`/api/actions/${a.id}/${kind}`, { method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewer: reviewer.trim() || "Reviewer", note: reviewNote.trim() }) });
      const d = await r.json().catch(() => ({}));
      if (r.status === 409) {
        const who = d.current?.reviewer ? ` by ${d.current.reviewer}` : "";
        const when = d.current?.reviewed_at ? ` at ${new Date(d.current.reviewed_at).toLocaleTimeString()}` : "";
        showToast(`Conflict: another reviewer already decided this case${who}${when}. Current state: ${d.current?.status}. Screen refreshed.`, "error");
      } else if (r.status === 422) {
        showToast(`Guardrails refused this approval: ${d.error?.message || "unsafe action"}. Nothing executed. Reject to close the case.`, "error");
      } else if (!r.ok) {
        showToast(`Decision failed (${r.status}): ${d.error?.message || "unknown error"}. Refreshing to show true state.`, "error");
      } else {
        showToast(kind === "approve"
          ? (a.type === "escalation" ? "Escalation closed. No money moved." : "Approved. Guarded action executed exactly once.")
          : "Rejected. No action executed.");
        setReviewNote("");
      }
      await loadQueue(); await loadMeta();
      if (selectedId.current) await loadDetail(selectedId.current);
    } catch {
      showToast("Network error during decision. Outcome unknown; do not click again until the screen refreshes.", "error");
      loadQueue();
      if (selectedId.current) loadDetail(selectedId.current);
    } finally {
      setDecideBusy(false);
      setTimeout(() => { ownDecision.current = false; }, 4000);
    }
  }
  async function reset() {
    if (!confirm("Reset demo data to seed state? All requests, actions, refunds and audit evidence will be cleared.")) return;
    setResetBusy(true);
    try {
      const r = await fetch("/api/admin/reset", { method: "POST" });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { showToast(`Reset refused: ${d.error?.message || r.status}`, "error"); return; }
      detailSeq.current++;
      setDetail(null); selectedId.current = null; prevDetailStatus.current = null; setBanner("");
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
    detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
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
  const approveLabel = !a ? "Approve"
    : a.type === "escalation" ? "Close escalation (no money moves)"
    : `Approve ${a.type} of ${money(a.amount_cents ?? order?.paid_cents)} for order ${a.order_id ?? "-"}`;

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>Support Operations Console</h1>
          <p className="sub">AI reads the request and proposes an action. Code calculates customer trust and policy decides auto-execution or human approval. Database guardrails refuse unsafe actions. A wrong refund is worse than escalating too often.</p>
          <p className="meta" role="status">
            {syncError ? "Sync problem, see warning below." : lastSync ? `Live. Last synced ${lastSync.toLocaleTimeString()}.` : "Connecting..."}
          </p>
        </div>
        <div className="stats" role="group" aria-label="Queue summary">
          <div className="stat"><b>{total}</b><span>Requests</span></div>
          <div className="stat"><b>{pending}</b><span>Pending approval</span></div>
          <div className="stat"><b>{auto}</b><span>Auto-executed</span></div>
          <div className="stat"><b>{decided}</b><span>Human decided</span></div>
          <div className="stat"><b>{failed}</b><span>Failed</span></div>
        </div>
      </header>
      {syncError && <div className="banner banner-error" role="alert">{syncError}</div>}
      {banner && <div className="banner" role="status" aria-live="polite" tabIndex={-1} ref={bannerRef}>{banner}</div>}

      <main className="grid">
        <section className="card" aria-labelledby="new-request">
          <h2 id="new-request">New support request (test the agent)</h2>
          <p className="meta">Preset buttons run the case immediately. Expected outcome is shown, but the live agent decides the proposal.</p>
          <div className="chips">
            {PRESETS.map((p) => (
              <button key={p.label} type="button" className="chip" disabled={submitBusy}
                onClick={() => { setCustomerId(p.customerId); setMessage(p.message); runRequest(p.customerId, p.message); }}>{p.label}</button>
            ))}
          </div>
          <form onSubmit={submit}>
            <label htmlFor="customer">Customer</label>
            <select id="customer" ref={customerSelectRef} value={customerId} onChange={(e) => setCustomerId(Number(e.target.value))}>
              {customers.length === 0 && <option value={1}>Loading customers...</option>}
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name} (trust {c.trust.score}, {c.total_orders} {c.total_orders === 1 ? "order" : "orders"}, {c.past_refund_count} past {c.past_refund_count === 1 ? "refund" : "refunds"})</option>)}
            </select>
            <label htmlFor="message">Customer message</label>
            <textarea id="message" rows={3} value={message} maxLength={2000}
              onChange={(e) => setMessage(e.target.value)} required />
            <span className="meta">{message.length} of 2000 characters</span>
            <button className="primary" disabled={submitBusy || !message.trim()}>{submitBusy ? "Agent working..." : "Send to AI agent"}</button>
          </form>
          <h3>Seeded orders (demo data)</h3>
          <p className="seed">{orders.length === 0 ? "Loading orders..." : orders.map((o) => `#${o.id} ${o.item_name}, ${money(o.paid_cents)}, ${o.status}, ${customerName(o.customer_id)}`).join(" | ")}</p>
          <button type="button" className="secondary" onClick={reset} disabled={resetBusy}>{resetBusy ? "Resetting..." : "Reset demo data"}</button>
          <span className="meta"> Demo only. Restores seed orders and clears all requests and evidence.</span>
        </section>

        <section className="card" aria-labelledby="queue">
          <h2 id="queue">Queue</h2>
          <div className="chips" role="group" aria-label="Queue filter">
            {FILTERS.map((f) => (
              <button key={f.id} type="button" className={`chip ${filter === f.id ? "chip-active" : ""}`}
                aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>{f.label}</button>
            ))}
          </div>
          {total > queue.length && <p className="meta">Showing latest {queue.length} of {total} requests. Pending cases are listed first.</p>}
          {loading ? <p className="empty">Loading queue...</p>
          : visibleQueue.length === 0 ? <p className="empty">{queue.length === 0 ? "No requests yet. Send a test request to the agent." : "No requests in this filter."}</p> : (
            <ul className="queue">
              {visibleQueue.map((q) => (
                <li key={q.id}>
                  <button type="button" className="qitem" aria-current={detail?.request?.id === q.id ? "true" : undefined}
                    onClick={() => selectCase(q.id)}>
                    <span>{badge(q.action_status, q.status)}
                      {q.priority === "high" && q.action_status === "pending_approval" && <span className="badge b-high">high priority</span>}
                    </span>
                    <p className="msg">#{q.id} {q.customer_name}: {q.message}</p>
                    <span className="meta">
                      Decision: {q.action_type || "none"} {q.order_id ? `on order ${q.order_id}` : ""} {q.amount_cents != null ? money(q.amount_cents) : ""}
                      {" "}| Trust {q.trust_score} | {new Date(q.created_at).toLocaleString()}
                    </span>
                    <span className="meta qreason">Reason: {queueReason(q)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card" aria-labelledby="detail" style={{ gridColumn: "1 / -1" }} ref={detailRef} aria-busy={detailLoading}>
          <h2 id="detail">Escalation review and case detail</h2>
          {detailLoading ? <p className="empty">Loading case...</p>
          : !detail ? <p className="empty">Select a request from the queue to see order facts, agent reasoning, trust breakdown, policy reasons and the full tool trace.</p> : (
            <div>
              <div className="row">{badge(a?.status, req.status)}
                {req.priority === "high" && a?.status === "pending_approval" && <span className="badge b-high">high priority</span>}
                <span className="meta">Request #{req.id} by {req.customer_name} at {new Date(req.created_at).toLocaleString()}</span>
              </div>
              <p className="msg">"{req.message}"</p>
              {req.status === "failed" && (
                <div className="banner banner-error" role="alert">
                  This agent run failed. {detail.runs?.[detail.runs.length - 1]?.error || "No error detail recorded."}
                </div>
              )}
              <div className="decision-summary" aria-label="Decision summary">
                <strong>Decision summary:</strong>{" "}
                {a ? `${a.type} ${a.order_id ? `on order ${a.order_id}` : ""}, amount ${money(a.amount_cents ?? order?.paid_cents)}, ` : "no action proposed, "}
                customer {req.customer_name}, trust {req.trust_score} of 100
                {order && !order.redacted ? `, order ${order.status}, paid ${money(order.paid_cents)}` : ""}
                {order?.redacted ? ", order belongs to a different customer (details hidden)" : ""}.
                {" "}Why: {a ? queueReason({ ...a, action_status: a.status, policy_reasons: a.policy_reasons, action_reason: a.reason }) : "agent made no proposal."}
              </div>
              <div className="grid" style={{ marginTop: 8 }}>
                <div>
                  <h3>Proposed action</h3>
                  {a ? <dl className="kv">
                    <dt>Type</dt><dd>{a.type}</dd>
                    <dt>Order</dt><dd>{a.order_id ?? "none"}</dd>
                    <dt>Amount</dt><dd>{a.type === "replacement" ? `replacement item, order paid ${money(order?.paid_cents)}` : money(a.amount_cents)}</dd>
                    <dt>Agent reason</dt><dd>{a.reason}</dd>
                    <dt>Policy decision</dt><dd>{a.policy_decision === "auto" ? "Auto-execute (all conditions passed)" : "Escalate to human"}</dd>
                    <dt>Reviewer</dt><dd>{a.reviewer ? `${a.reviewer}${a.reviewed_at ? ` at ${new Date(a.reviewed_at).toLocaleString()}` : ""}` : "Not reviewed yet"}</dd>
                    {a.review_note && <><dt>Review note</dt><dd>{a.review_note}</dd></>}
                    {a.execution_result && <><dt>Execution</dt><dd>{a.execution_result.executed || "executed"}{a.execution_result.amount_cents != null ? `, ${money(a.execution_result.amount_cents)}` : ""}{a.execution_result.refund_id ? `, refund #${a.execution_result.refund_id}` : ""}</dd></>}
                  </dl> : <p className="meta">No action proposed.</p>}
                  <h3>Policy reasons (code, not LLM)</h3>
                  <ul className="tight">{(a?.policy_reasons || []).map((r: string, i: number) => (
                    <li key={i}>{PASS_REASON.test(r) ? "Pass: " : "Block: "}{r}</li>
                  ))}</ul>
                  {a?.status === "pending_approval" && (
                    <div>
                      <label htmlFor="reviewer">Reviewer name</label>
                      <input id="reviewer" type="text" value={reviewer} maxLength={80} onChange={(e) => setReviewer(e.target.value)} />
                      <label htmlFor="review-note">Review note (optional, saved in audit)</label>
                      <input id="review-note" type="text" value={reviewNote} maxLength={500} onChange={(e) => setReviewNote(e.target.value)} />
                      {hardBlock && <div className="banner banner-error" role="alert">Cannot approve: {hardBlock}</div>}
                      <div className="row" style={{ marginTop: 12 }}>
                        <button type="button" className="primary" style={{ marginTop: 0 }} disabled={decideBusy || Boolean(hardBlock)} onClick={() => decide("approve")}>{decideBusy ? "Working..." : approveLabel}</button>
                        <button type="button" className="danger" disabled={decideBusy} onClick={() => decide("reject")}>Reject</button>
                      </div>
                      <p className="meta">Approval runs the same guardrail checks again inside a database transaction. If another reviewer decided first, you will see a conflict message and refreshed state.</p>
                    </div>
                  )}
                </div>
                <div>
                  <h3>Order facts</h3>
                  {order?.redacted ? (
                    <p className="meta">Order #{order.id} belongs to a different customer. Item and amount details are hidden. Reject this case.</p>
                  ) : order ? <dl className="kv">
                    <dt>Order</dt><dd>#{order.id} {order.item_name}</dd>
                    <dt>Status</dt><dd>{order.status}</dd>
                    <dt>Paid</dt><dd>{money(order.paid_cents)}</dd>
                    <dt>Customer</dt><dd>{customerName(order.customer_id)} (ID {order.customer_id})</dd>
                    <dt>Order date</dt><dd>{new Date(order.created_at).toLocaleString()}</dd>
                  </dl> : <p className="meta">No order attached to this action.</p>}
                  <h3>Trust score breakdown: {req.trust_score} of 100</h3>
                  <ul className="tight">{(req.trust_reasons || []).map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>
                  <h3>Agent final summary</h3>
                  <p className="meta">{detail.runs?.[detail.runs.length - 1]?.final_text || detail.runs?.[detail.runs.length - 1]?.error || "No summary."}</p>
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
              <ul className="tight">{detail.audit_events.map((e: any) => <li key={e.id}>{new Date(e.created_at).toLocaleString()} {e.event_type}</li>)}</ul>
            </div>
          )}
        </section>
      </main>
      <div aria-live="polite" role="status">
        {toast && <div className={`toast ${toast.kind === "error" ? "toast-error" : ""}`}>{toast.text}</div>}
      </div>
    </div>
  );
}
