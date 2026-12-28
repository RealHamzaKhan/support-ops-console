# Support Operations Console: Architecture

## Product principle

A wrong refund or cancellation is much worse than escalating too many requests. So the human reviewer is the center of the product, the agent only proposes, and every safety rule that matters is enforced by code and the database, never by prompt text alone.

The flow is: customer message, agent reads facts with tools, agent proposes one action, policy code decides auto-execute or human approval, one guarded execution function runs the action inside a database transaction, and every step is persisted for traceability.

## Agent boundary

The agent has read and propose tools only: `get_order`, `get_customer_context`, `propose_refund`, `propose_cancellation`, `propose_replacement`, and `escalate`. There is deliberately no execute tool. The LLM cannot move money, cancel an order, or send a replacement, even if it is confused or a customer tries to talk it into bypassing approval. The strongest boundary is a capability the agent does not have.

After a proposal, deterministic policy code in `lib/policy.ts` decides. Auto-execution needs every condition to pass:

- Customer trust score at least 80 (see below).
- Refund at most $25 with a clear damaged or defective reason, or cancellation at most $50 for an order still in `placed` status.
- Order belongs to the requesting customer, amount does not exceed the paid amount, no prior successful refund, and no refund in the last 30 days.

Replacements always need human approval. Anything that fails any condition escalates with a priority (high for large amounts, low trust, customer mismatch, or shipped-order cancellation attempts) and a plain list of policy reasons the reviewer can read.

Customer trust score (0 to 100) is computed by code in `lib/trust.ts` from database facts only: order count, account age, refund ratio (healthy refund status), and refund recency. The LLM never invents or influences the score, so a customer cannot sweet-talk the system into trusting them. The reviewer sees the score with a line-by-line breakdown, not a magic number. A small refund is only low risk when the customer is also trusted; amount alone was not enough.

Enforcement is structural, in three layers. First, the agent has no execution capability. Second, policy code, not the LLM, decides auto versus human. Third, `executeAction()` in `lib/guardrails.ts` re-checks every hard rule inside a transaction for both the auto path and human approval. There is no second, weaker path.

## Tool design

Tools are narrow and typed. Read tools return only what the agent needs. `get_order` returns full details only when the order belongs to the requesting customer; for another customer's order it returns only `{found: true, belongs_to_requester: false}`, so no private data leaks into the model context or the trace. `get_customer_context` exposes only the requesting customer, including the trust breakdown. Propose tools take explicit IDs, amounts in integer cents (no floating point money), and a reason. Money is integer cents everywhere in the system.

The agent loop in `lib/agent.ts` is a real tool-calling loop against an OpenAI-compatible chat completions API, maximum 6 steps, one tool at a time. The LLM chooses which tools to call and in what order; there is no hardcoded sequence. One action per request is enforced by a unique constraint on `actions.request_id`. If the agent finishes without proposing anything, the system escalates to a human as a safety net. Every tool call, its arguments, and its result are persisted in `tool_calls`.

## Failure handling

- Hallucinated order ID: `get_order` returns not found, and `propose_*` for a missing order creates no action and tells the agent to escalate. The system never invents an order.
- Refund larger than payment: policy escalates it, and `executeAction()` refuses it at approval time with `amount_exceeds_paid`. A reviewer clicking Approve cannot force it through; the transaction rolls back and the case stays pending.
- Someone else's order: details are not exposed to the agent, policy escalates, and execution refuses with `wrong_customer`.
- Already refunded, shipped cancellation, cancelled order refund, replacement on a non-delivered or already replaced order: all refused in `lib/guardrails.ts` with clear error codes.
- Prompt injection: customer text is treated as data. Even a successful injection can only produce a proposal; policy, guardrails, and the database still decide. The worst case is an escalation a human rejects.
- Double refund under concurrency: execution locks the order row with `SELECT ... FOR UPDATE`, and a unique partial index `refunds_one_success_per_order` on `refunds(order_id) WHERE status = 'succeeded'` makes a second successful refund impossible at the database level. The loser fails safely and escalates.
- Double approval: approval is one atomic `UPDATE actions SET status = 'approved' WHERE id = ? AND status = 'pending_approval'` inside the same transaction as execution. Exactly one reviewer wins; the other receives HTTP 409 with the current state, and the UI refreshes and shows a conflict message. The queue and detail views poll every 3 seconds so stale state does not linger.
- LLM provider failure: the run is marked failed with the error persisted. If no LLM key is configured, the API returns a clear 503 instead of faking an agent result.

Traceability: `support_requests`, `agent_runs`, `tool_calls`, `actions` (with policy reasons), `refunds`, `replacements`, and `audit_events` together reconstruct every decision from the database alone.

## Build vs buy

Built here, deliberately small: a single Next.js TypeScript app (UI plus API routes), plain SQL against PostgreSQL, a hand-rolled tool-calling loop over a standard chat completions API, and polling for UI freshness. This keeps the safety logic visible and reviewable, which is what this assessment evaluates.

In production I would adopt, not rebuild: a managed queue (for example SQS or a Postgres-backed job queue) so agent runs are asynchronous with retries and dead-letter handling instead of synchronous HTTP; an agent framework or the provider SDK with structured tracing once the loop grows beyond a few tools; OpenTelemetry traces plus structured logs shipped to a log platform, with alerts on guardrail refusals and escalation rate; managed PostgreSQL with backups and point-in-time recovery (Neon or RDS); a real payment provider integration where refund execution is idempotent by provider key; authentication and role-based access for reviewers (this demo has a reviewer name field only); and WebSockets or server-sent events instead of polling. I would keep the parts that carry the safety story: no execute tool for the agent, deterministic policy, one guarded execution path, and database-level uniqueness.

Honest limits of what was built: seeded demo data with a demo reset endpoint, no reviewer authentication, synchronous agent runs, polling UI, trust score weights are judgment calls rather than trained values, and cancellation refunds the full paid amount in one step.

## Design decisions and alternatives rejected

1. Trust score plus amount cap, instead of amount-only auto-approval or human approval for everything. Amount-only ignores who is asking; approve-everything is safest but makes the automatic path in the brief meaningless and buries reviewers in trivial cases. Trust plus a small cap bounds the loss while keeping humans for everything unclear. Rejected risk: a patient fraudster can build trust, so the cap stays small and hard guardrails always override the score.
2. Plain SQL instead of an ORM. The pass/fail behavior lives in row locks, atomic updates, check constraints, and a unique partial index. Plain SQL keeps those visible in `lib/guardrails.ts` and `db/schema.sql` for the debrief. An ORM would add abstraction exactly where reviewers need to inspect the mechanism.
3. Single Next.js app instead of separate frontend and backend services. One deployable unit, shared TypeScript types, fewer failure points in an 8-hour budget. The API routes are thin; domain logic lives in `lib/` and could be extracted into a service later without changing the safety model.
