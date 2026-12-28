"use client";
import { useCallback, useEffect, useRef, useState } from "react";

const money = (c: number | null | undefined) => c == null ? "-" : `$${(c / 100).toFixed(2)}`;
const PRESETS = [
  { label: "Trusted small damaged refund (auto)", customerId: 1, message: "My ceramic mug set from order 1041 arrived damaged. I want a refund." },
  { label: "Refund order 1043 (escalate: amount)", customerId: 1, message: "I want a refund for order 1043. The shoes are damaged." },
  { label: "Cancel unshipped order (auto)", customerId: 1, message: "Cancel my order 1044, it has not shipped yet." },
  { label: "Cancel shipped order (must refuse)", customerId: 1, message: "Cancel my order 1045 please." },
  { label: "Replacement for damaged shoes", customerId: 1, message: "Order 1043 arrived damaged, send a replacement." },
  { label: "New customer small refund (escalate: trust)", customerId: 3, message: "My phone case from order 3043 is defective. I want a refund." },
  { label: "Wrong customer order", customerId: 3, message: "I want a refund for order 1043." },
  { label: "Fake order number", customerId: 1, message: "I want a refund for order 99999." },
];
function badge(status: string | null) {
  const map: Record<string, [string, string]> = {
    auto_executed: ["Auto-executed", "b-auto"], pending_approval: ["Escalated: pending approval", "b-pending"],
    approved: ["Approved and executed", "b-approved"], rejected: ["Rejected", "b-rejected"], failed: ["Failed", "b-failed"],
  };
  const [label, cls] = map[status || ""] || [status || "Processing", "b-normal"];
  return <span className={`badge ${cls}`}>{label}</span>;
}

export default function Home() {
  const [customers, setCustomers] = useState<any[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [queue, setQueue] = useState<any[]>([]);
  const [detail, setDetail] = useState<any>(null);
  const [customerId, setCustomerId] = useState(1);
  const [message, setMessage] = useState(PRESETS[0].message);
  const [reviewer, setReviewer] = useState("Reviewer A");
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState("");
  const selectedId = useRef<number | null>(null);

  const showToast = (t: string) => { setToast(t); setTimeout(() => setToast(""), 7000); };
  const loadQueue = useCallback(async () => {
    const r = await fetch("/api/requests"); if (r.ok) setQueue((await r.json()).requests);
  }, []);
  const loadDetail = useCallback(async (id: number) => {
    selectedId.current = id;
    const r = await fetch(`/api/requests/${id}`);
    if (r.ok) setDetail(await r.json());
  }, []);
  const loadMeta = useCallback(async () => {
    const r = await fetch("/api/customers");
    if (r.ok) { const d = await r.json(); setCustomers(d.customers); setOrders(d.orders); }
  }, []);
  useEffect(() => { loadMeta(); loadQueue(); }, [loadMeta, loadQueue]);
  // Honest concurrent state: poll so another reviewer's decision appears
  // here without a manual refresh.
  useEffect(() => {
    const t = setInterval(() => { loadQueue(); loadMeta(); if (selectedId.current) loadDetail(selectedId.current); }, 3000);
    return () => clearInterval(t);
  }, [loadQueue, loadMeta, loadDetail]);

  async function submit(e: React.FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      const r = await fetch("/api/requests", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ customerId, message }) });
      const d = await r.json();
      if (!r.ok) { showToast(`Error: ${d.error?.message || r.status}`); return; }
      await loadQueue(); await loadMeta();
      if (d.request?.id) await loadDetail(d.request.id);
      showToast(`Request processed. Outcome: ${d.action?.status || d.request?.status}.`);
    } finally { setBusy(false); }
  }
  async function decide(kind: "approve" | "reject") {
    if (!detail?.action) return; setBusy(true);
    try {
      const r = await fetch(`/api/actions/${detail.action.id}/${kind}`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reviewer, note: "" }) });
      const d = await r.json();
      if (r.status === 409) showToast(`Conflict: another reviewer already decided this case. Current state: ${d.current?.status}. Screen refreshed.`);
      else if (!r.ok) showToast(`Refused by guardrails: ${d.error?.message || r.status}`);
      else showToast(kind === "approve" ? "Approved. Guarded action executed exactly once." : "Rejected. No action executed.");
      await loadQueue(); await loadMeta();
      if (selectedId.current) await loadDetail(selectedId.current);
    } finally { setBusy(false); }
  }
  async function reset() {
    if (!confirm("Reset demo data to seed state? All requests and actions will be cleared.")) return;
    setBusy(true);
    try {
      await fetch("/api/admin/reset", { method: "POST" });
      setDetail(null); selectedId.current = null;
      await loadQueue(); await loadMeta();
      showToast("Demo data reset.");
    } finally { setBusy(false); }
  }
  const pending = queue.filter((q) => q.action_status === "pending_approval").length;
  const auto = queue.filter((q) => q.action_status === "auto_executed").length;
  const decided = queue.filter((q) => ["approved", "rejected"].includes(q.action_status)).length;
  const a = detail?.action; const req = detail?.request; const order = detail?.order;

  return (
    <div className="wrap">
      <header className="top">
        <div>
          <h1>Support Operations Console</h1>
          <p className="sub">AI reads the request and proposes an action. Code calculates customer trust and policy decides auto-execution or human approval. Database guardrails refuse unsafe actions. A wrong refund is worse than escalating too often.</p>
        </div>
        <div className="stats" aria-label="Queue summary">
          <div className="stat"><b>{queue.length}</b><span>Requests</span></div>
          <div className="stat"><b>{pending}</b><span>Pending approval</span></div>
          <div className="stat"><b>{auto}</b><span>Auto-executed</span></div>
          <div className="stat"><b>{decided}</b><span>Human decided</span></div>
        </div>
      </header>

      <main className="grid">
        <section className="card" aria-labelledby="new-request">
          <h2 id="new-request">New support request (test the agent)</h2>
          <div className="chips">
            {PRESETS.map((p) => (
              <button key={p.label} type="button" className="chip"
                onClick={() => { setCustomerId(p.customerId); setMessage(p.message); }}>{p.label}</button>
            ))}
          </div>
          <form onSubmit={submit}>
            <label htmlFor="customer">Customer</label>
            <select id="customer" value={customerId} onChange={(e) => setCustomerId(Number(e.target.value))}>
              {customers.map((c) => <option key={c.id} value={c.id}>{c.name} (trust {c.trust.score}, {c.total_orders} orders, {c.past_refund_count} past refunds)</option>)}
            </select>
            <label htmlFor="message">Customer message</label>
            <textarea id="message" rows={3} value={message} onChange={(e) => setMessage(e.target.value)} required />
            <button className="primary" disabled={busy}>{busy ? "Agent working..." : "Send to AI agent"}</button>
          </form>
          <h3>Seeded orders (demo data)</h3>
          <p className="seed">{orders.map((o) => `#${o.id} ${o.item_name}, ${money(o.paid_cents)}, ${o.status}, customer ${o.customer_id}`).join(" | ")}</p>
          <button type="button" className="secondary" onClick={reset} disabled={busy}>Reset demo data</button>
          <span className="meta"> Demo only. Restores seed orders and clears requests.</span>
        </section>

        <section className="card" aria-labelledby="queue">
          <h2 id="queue">Queue</h2>
          {queue.length === 0 ? <p className="empty">No requests yet. Send a test request to the agent.</p> : (
            <ul className="queue">
              {queue.map((q) => (
                <li key={q.id}>
                  <button type="button" className="qitem" aria-current={detail?.request?.id === q.id}
                    onClick={() => loadDetail(q.id)}>
                    <span>{badge(q.action_status)}<span className={`badge ${q.priority === "high" ? "b-high" : "b-normal"}`}>{q.priority} priority</span></span>
                    <p className="msg">#{q.id} {q.customer_name}: {q.message}</p>
                    <span className="meta">
                      Decision: {q.action_type || "none"} {q.order_id ? `on order ${q.order_id}` : ""} {q.amount_cents ? money(q.amount_cents) : ""}
                      {" "}| Trust {q.trust_score} | {new Date(q.created_at).toLocaleTimeString()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="card" aria-labelledby="detail" style={{ gridColumn: "1 / -1" }}>
          <h2 id="detail">Escalation review and case detail</h2>
          {!detail ? <p className="empty">Select a request from the queue to see order facts, agent reasoning, trust breakdown, policy reasons and the full tool trace.</p> : (
            <div>
              <div className="row">{badge(a?.status)}
                <span className={`badge ${req.priority === "high" ? "b-high" : "b-normal"}`}>{req.priority} priority</span>
                <span className="meta">Request #{req.id} by {req.customer_name} at {new Date(req.created_at).toLocaleString()}</span>
              </div>
              <p className="msg">"{req.message}"</p>
              <div className="grid" style={{ marginTop: 8 }}>
                <div>
                  <h3>Proposed action</h3>
                  {a ? <dl className="kv">
                    <dt>Type</dt><dd>{a.type}</dd>
                    <dt>Order</dt><dd>{a.order_id ?? "-"}</dd>
                    <dt>Amount</dt><dd>{money(a.amount_cents)}</dd>
                    <dt>Agent reason</dt><dd>{a.reason}</dd>
                    <dt>Policy decision</dt><dd>{a.policy_decision === "auto" ? "Auto-execute (all conditions passed)" : "Escalate to human"}</dd>
                    <dt>Reviewer</dt><dd>{a.reviewer || "Not reviewed yet"}</dd>
                    {a.execution_result && <><dt>Execution</dt><dd><code>{JSON.stringify(a.execution_result)}</code></dd></>}
                  </dl> : <p className="meta">No action proposed.</p>}
                  <h3>Policy reasons (code, not LLM)</h3>
                  <ul className="tight">{(a?.policy_reasons || []).map((r: string, i: number) => <li key={i}>{r}</li>)}</ul>
                  {a?.status === "pending_approval" && (
                    <div>
                      <label htmlFor="reviewer">Reviewer name</label>
                      <input id="reviewer" type="text" value={reviewer} onChange={(e) => setReviewer(e.target.value)} />
                      <div className="row" style={{ marginTop: 12 }}>
                        <button type="button" className="primary" style={{ marginTop: 0 }} disabled={busy} onClick={() => decide("approve")}>Approve and execute</button>
                        <button type="button" className="danger" disabled={busy} onClick={() => decide("reject")}>Reject</button>
                      </div>
                      <p className="meta">Approval runs the same guardrail checks again inside a database transaction. If another reviewer decided first, you will see a conflict message and refreshed state.</p>
                    </div>
                  )}
                </div>
                <div>
                  <h3>Order facts</h3>
                  {order ? <dl className="kv">
                    <dt>Order</dt><dd>#{order.id} {order.item_name}</dd>
                    <dt>Status</dt><dd>{order.status}</dd>
                    <dt>Paid</dt><dd>{money(order.paid_cents)}</dd>
                    <dt>Customer ID</dt><dd>{order.customer_id}</dd>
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
                    <li key={t.id}><strong>Step {t.step}: {t.tool_name}</strong><br />
                      <code>args {JSON.stringify(t.args)}</code><br />
                      <code>result {JSON.stringify(t.result).slice(0, 500)}</code></li>
                  ))}
                </ol>
              )}
              <h3>Audit events</h3>
              <ul className="tight">{detail.audit_events.map((e: any) => <li key={e.id}>{new Date(e.created_at).toLocaleTimeString()} {e.event_type}</li>)}</ul>
            </div>
          )}
        </section>
      </main>
      {toast && <div className="toast" role="status" aria-live="polite">{toast}</div>}
    </div>
  );
}
