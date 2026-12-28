# Support Operations Console: Architecture

- Repository: https://github.com/RealHamzaKhan/support-ops-console
- Live demo: https://support-ops-console-pied.vercel.app

A wrong refund or cancellation is worse than escalating too many requests. So the human reviewer is the center of the product. The agent only proposes. Code and the database enforce every safety rule that matters, never prompt text alone.

Flow: customer message, agent reads facts with tools, agent proposes one action, policy code decides auto-execute or human approval, one guarded function executes inside a database transaction, and every step is saved.

## Agent boundary

The agent has read, propose, escalate and `respond` tools only: `get_order`, `get_customer_context`, `propose_refund`, `propose_cancellation`, `propose_replacement`, `escalate`, and `respond` for pure greeting or thanks. There is no execute tool. The model cannot move money, cancel an order, or send a replacement. Code rejects `respond` if the message shows support intent, so smalltalk handling cannot bypass a real case.

After a proposal, deterministic code in `lib/policy.ts` decides. Auto-execution needs every condition to pass:

- Trust score at least 80, snapshotted at request time.
- Full refund at most $25, delivered order, and the customer's own message clearly says damaged, defective, broken, or faulty. Or cancellation at most $50, order still `placed`, and the message clearly asks to cancel.
- Correct customer, amount not above paid amount, no prior successful refund, no replacement already sent for a refund, and no refund in the last 30 days.
- No instruction-override language, and the message does not name a different order.

Partial refunds and replacements always need human approval. A partial refund closes the order under the one-refund rule, so warnings say the remainder can never be refunded. A refund with no stated cause is still proposed for the full amount with reason not stated, order attached, and policy escalates it for human approve or reject; direct tool or function commands also block auto-execution. Anything failing any condition escalates with priority and plain policy reasons.

Trust score is 0 to 100, computed by `lib/trust.ts` from database facts only: order history up to 30 points, account age up to 20, refund health up to 30, and refund recency up to 20. The model never invents or changes it. The reviewer sees the score with a line-by-line breakdown. Amount alone was not enough: a small refund is low risk only when the customer is also trusted. Executed refunds update refund count and last-refund time in the same transaction, so repeat auto-refunds block themselves.

Enforcement has three layers: no execute tool, policy code for auto versus human, and `executeAction()` in `lib/guardrails.ts` re-checking hard rules in a transaction for both auto and human paths. There is no second weaker path. Auto actions start as non-approvable `auto_pending`. If auto-execution fails, the action moves to pending human approval at high priority. Nothing stays stuck where no human can decide it.

## Tool design

Tools are narrow and typed because small tools give the model less room to misuse data. `get_order` returns full details only for the requesting customer's order. For another customer's order it returns only that the order exists and does not belong to the requester, so private details never enter model context, trace, or reviewer detail. `get_customer_context` exposes only the requesting customer and trust breakdown. Propose tools take explicit IDs, integer cents, and a reason. Money is integer cents everywhere, never floating point.

`lib/agent.ts` runs a real tool-calling loop, maximum 6 steps. The model chooses tools and order; no sequence is hardcoded. At most 4 tool calls execute per step, tool arguments are validated, and one action per request is enforced by a database unique constraint. Each tool call is saved before execution and updated with its result. If the model proposes nothing, the system creates a human escalation. A recorded proposal or escalation is terminal, so no extra summary call can fail after the decision exists. One run has a 52 second deadline budget inside the 60 second route limit, with a 20 second per-attempt timeout.

Traceability tables save the request and trust snapshot, agent runs, tool calls with arguments, results, provider and model, actions with policy reasons and reviewer decision, refunds, replacements, and audit events. Reviewers can reconstruct each outcome from the database.

## Failure handling

- Hallucinated order ID: `get_order` returns not found, proposal tools create no action for a missing order, and the agent is told to escalate. The system never invents an order.
- Refund above paid amount: policy escalates, and execution refuses with `amount_exceeds_paid`. Direct API approval returns 422, rolls back, and leaves the case pending for rejection.
- Another customer's order: details stay hidden, policy escalates, and execution refuses with `wrong_customer`.
- Already refunded, shipped cancellation, refund after replacement, and invalid replacement: guardrails refuse with clear codes. Shipped-cancel approval was proven live to return 422. Business rules where the brief is silent: one successful refund per order, refund and replacement are mutually exclusive, human-approved cancellation allows `packed`, and human-approved refund allows non-cancelled statuses other than the auto path.
- Prompt injection: customer text is data. Even a successful injection can only create a proposal. Override language also blocks auto-execution and shows a reviewer warning. Keyword checks are heuristics, not proof, so trust, caps, and guardrails still bound the worst case.
- Double refund: execution locks action, then order, then customer rows with `SELECT ... FOR UPDATE`. A unique partial index allows at most one successful refund per order. Concurrent duplicate refund was live-verified to execute exactly once; the loser escalates safely. Customer locking also re-checks recent-refund and daily auto-total limits for concurrent auto actions on different orders.
- Double approval: one atomic update only approves an escalated pending action, inside the execution transaction. Exactly one reviewer wins; the other gets 409 with current state. The UI polls every 3 seconds and shows the decided state.
- Provider failure: NVIDIA fallback is tried first, OpenRouter primary is last resort, OpenRouter quota was exhausted; labels stay accurate. Each provider rotates through max 4 models per step on 404, 408, 410, 429, 5xx, timeout, or malformed response; transiently failed fallback models get one second pass before primary. Key-level 401, 403, and 402 skip to the next provider and never retry on that key. Tools run only after a provider response, so rotation cannot duplicate tool execution. OpenRouter's shared free quota, 50 requests per day, was observed exhausted on 2026-12-28. Live NVIDIA order was probe-selected on 2026-12-29 with `scripts/probe-nvidia-models.py` (key on stdin, never committed): 33 models listed for the key, 21 chat candidates tool-call probed, only 4 succeeded: `thinkingmachines/inkling-2-mini` 2.65s, `nvidia/nemotron-3.5-super-vl-120b-a12b` 3.28s, `nvidia/nemotron-3.5-lightning-30b-a3b` 3.33s, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` 10.10s; others 404, 400, or 25s timeout. All fail: honest escalation. No key returns a clear 503; the app never fakes an agent result.
- Stale work: transient requests, runs, and auto actions older than 120 seconds are swept into safe human-visible states on queue or detail reads. Updates are conditional, so sweeping is idempotent and race-safe.

This is a public seeded demo with no authentication. Anyone can file as a seeded customer, decide as a reviewer, and use the enabled demo reset. That is a documented demo limit, not a production privacy model.

## Build vs buy

Built here: one Next.js TypeScript app for UI and API, plain SQL on PostgreSQL, a small hand-rolled tool loop, model rotation, and polling. This keeps safety logic visible for review. Vercel hosts the app and Neon hosts managed PostgreSQL, both free tier, with no server to operate. Local PGlite gives zero-setup runs, but production requires `DATABASE_URL` because serverless filesystems are not durable.

In production I would adopt a managed queue for asynchronous agent runs with retries and dead-letter handling, an agent framework or provider SDK with structured tracing when tools grow, OpenTelemetry and structured logs with alerts, managed PostgreSQL backups, a payment provider with idempotent refund keys, real authentication and roles, and WebSockets or server-sent events instead of polling. I would keep no execute tool, deterministic policy, one guarded execution path, and database uniqueness.

Honest limits: seeded public data, public reset, no authentication, synchronous agent runs, shared free-provider quota, keyword intent and injection checks, judgment-based trust weights, and cancellation refunding the full paid amount in one step.

## Design decisions and alternatives rejected

1. Trust score plus amount cap, instead of amount-only auto-approval or human approval for everything. Amount-only ignores who is asking. Approve-everything is safest but makes the automatic path meaningless and buries reviewers. Trust plus a small cap bounds loss while humans handle unclear cases. A patient fraudster can build trust, so caps stay small and hard guardrails override score.
2. Plain SQL instead of an ORM. Row locks, atomic updates, constraints, and the unique refund index carry the pass or fail behavior. Plain SQL keeps them visible in `lib/guardrails.ts` and `db/schema.sql`. An ORM would hide exactly what reviewers must inspect.
3. Single Next.js app instead of separate frontend and backend services. One deployable unit and one language reduce failure points in the time budget. Domain logic stays in `lib/` and could move to a service later without changing the safety model.
