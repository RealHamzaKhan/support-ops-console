# Support Operations Console

An AI support agent proposes refund, cancellation, or replacement actions for an e-commerce store. Deterministic policy code, using a customer trust score plus amount caps, decides whether a proposal auto-executes or goes to a human reviewer. Database guardrails refuse unsafe actions no matter what the LLM or a reviewer clicks. See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design and tradeoffs.

- Repository: https://github.com/RealHamzaKhan/support-ops-console
- Live demo: https://support-ops-console-pied.vercel.app

## Reviewer note (read first)

- Reset demo data first, so preset outcomes start from clean seed state. Presets stay enabled so reviewers can keep testing: after Sara gets a refund or cancellation refund, her trust drops below 80 and the 30-day recent-refund block applies, so the auto presets then escalate, and closed-order presets escalate with approval refused. Preset labels update live to say so. For both auto outcomes, run the auto-cancel preset from a clean seed before the Sara refund preset, and reset between runs to see each auto outcome from clean state.
- Demo reset is ENABLED on the live deployment and anyone can use it. It clears all requests, actions, refunds and audit evidence, including evidence you just created. It does not restore LLM quota.
- The live agent tries the NVIDIA fallback provider first, configured with four probe-proven models (see below), because OpenRouter free quota (50 provider requests per day, shared across all visitors) was observed exhausted with HTTP 429 on every primary model. OpenRouter primary models are last resort only. Labels stay accurate to env names in trace and audit: fallback means NVIDIA, primary means OpenRouter. Only if every provider fails does the run escalate honestly to a human instead of faking a result.
- There is no authentication in this demo. Anyone can file a request as a seeded customer and then approve or reject cases as a reviewer under a free-text name, so the full self-approval chain is possible by design in the demo. The public API also exposes the seeded demo data (customers, orders, queue, case detail, tool trace and audit events). Production would need real customer and reviewer authentication and role-based access; see ARCHITECTURE.md.

## Run locally (no database setup)

```bash
npm install
cp .env.example .env.local   # then set LLM_API_KEY
npm run dev
```

Open http://localhost:3000. Requires Node.js 20 or newer (`engines` in package.json). `npm ci` also works for an exact install from the lockfile.

With no `DATABASE_URL`, the app uses PGlite (PostgreSQL in WASM) persisted under `.data/`, with schema and seed data created automatically. This fallback is for local runs and tests only. Production must set `DATABASE_URL` to a real PostgreSQL database (for example Neon), because serverless filesystems are not durable. Warning: `npm start` runs in production mode, so it needs `DATABASE_URL` set and refuses the local PGlite fallback. Use `npm run dev` for the zero-setup local run.

Get an OpenRouter key at https://openrouter.ai/keys and set it as `LLM_API_KEY`. Free models there allow 50 provider requests per day on a free account, and each agent case uses several requests, so local preset testing can exhaust the daily quota; quota exhaustion is why a configured fallback provider is tried first and primary is last resort.

The agent needs an OpenAI-compatible LLM key. Defaults target OpenRouter free models, so the deployment only needs `LLM_API_KEY`: `LLM_BASE_URL=https://openrouter.ai/api/v1` and `LLM_MODEL=openrouter/free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-30b-a3b:free`. `LLM_MODEL` is a comma-separated rotation list (max 4 models tried per step), because free models disappear: live testing saw one free model return HTTP 404, and a Mistral free-plan key return HTTP 402 because API use there needs pay-as-you-go. If a call fails with HTTP 404, 408, 410 (retired model), 429, 5xx, a timeout, or a malformed response, that step retries with the next model. When a fallback provider is configured (`LLM_FALLBACK_*`, max 4 models), its models are tried first and primary models are last resort, before any tool from the step runs, so rotation cannot duplicate a proposal. Fallback models that fail transiently (timeout, network, malformed, HTTP 408, 410, 429 or 5xx) get one second pass in the same step, in first-pass order, before primary last resort, because live NVIDIA calls have timed out or returned malformed output and then served normally. HTTP 401/403/402 are key-level failures, so remaining models on that key are skipped, only the next provider is tried, and no second pass runs on that key; HTTP 404 also gets no second pass. Each run and tool call records which provider and model served it, and rotation events are audit-logged. One run has a total deadline budget of 52 seconds across all steps and attempts, inside the route `maxDuration` of 60 seconds, leaving about 8 seconds for database work and the response; each attempt times out at min(20 seconds, remaining budget), responses are capped at 800 tokens, and at most 4 tool calls execute per step. Without any provider key, `POST /api/requests` returns a clear 503 `llm_not_configured` error naming OpenRouter as the default. The app never fakes an agent result.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset (local PGlite) | PostgreSQL connection string, for example Neon. Required in production, including `npm start` |
| `LLM_BASE_URL` | `https://openrouter.ai/api/v1` | Primary OpenAI-compatible API base URL (OpenRouter) |
| `LLM_API_KEY` | required unless a fallback key is set | Primary provider API key (OpenRouter by default) |
| `LLM_MODEL` | `openrouter/free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-30b-a3b:free` | Comma-separated primary model rotation, max 4 tried per step |
| `LLM_FALLBACK_BASE_URL` | primary base URL | Fallback provider base URL, live demo uses NVIDIA (`https://integrate.api.nvidia.com/v1`) |
| `LLM_FALLBACK_API_KEY` | unset | Fallback provider API key, live demo uses an NVIDIA key; setting only this reuses primary base URL and model with a second key. If only this key is set, `LLM_API_KEY` is not required |
| `LLM_FALLBACK_MODEL` | primary model list | Comma-separated fallback model rotation, code supports max 4 tried per step; live demo configures 4 probe-proven NVIDIA models, `thinkingmachines/inkling-2-mini,nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` |
| `ALLOW_DEMO_RESET` | unset (reset disabled in production) | Set to `true` to enable the public demo reset in production. It is enabled on the live demo; anyone can clear all demo evidence with it |

## Demo data and reset

Seed customers and orders cover every scenario: trusted Sara (trust 80+) with a small damaged order 1041 (auto-refund), order 1043 at $89.99 (escalates by amount), unshipped order 1044 (auto-cancel), shipped order 1045 (cancel must refuse), already-refunded order 1046, new low-trust Bilal with a small order 3043 (escalates by trust), frequent-refunder Fatima, and other customers for wrong-customer tests. The preset buttons in the UI run these cases in one click. Labels state the expected outcome and update from live state (for example after Sara trust drops, or when an order is already refunded or cancelled, in which case the preset stays enabled and safely escalates with approval refused); the live agent still chooses the proposal, so treat labels as expectations, not guarantees.

Reset to clean seed data (demo only, clears all requests, actions, refunds and audit evidence; does not restore LLM quota). In production reset is disabled unless `ALLOW_DEMO_RESET=true` is set in the deployment environment. On the live demo it is enabled and anyone can use it:

```bash
curl -X POST http://localhost:3000/api/admin/reset
```

## API

- `POST /api/requests` with `{customerId, message}` runs the agent and returns the full case detail. `customerId` must be a JSON number and `message` 1 to 2000 characters. Rate limit: 20 requests per minute per IP per instance.
- `GET /api/requests` returns the queue with decision, status, priority, and trust score at request time.
- `GET /api/requests/:id` returns detail with order, action, policy reasons, tool trace, and audit events.
- `GET /api/customers` returns customers with trust breakdowns and seeded orders.
- `POST /api/actions/:id/approve` with `{reviewer, note}` approves and executes through the guardrails. The note is stored on the action and in the audit detail.
- `POST /api/actions/:id/reject` with `{reviewer, note}` rejects.
- `POST /api/admin/reset` reseeds demo data.

IDs in URLs must be canonical positive int32 integers (`1e2`, `+1`, `01` and values above 2147483647 return 400). JSON bodies must be objects (null or arrays return 400). POST routes refuse a mismatched `Origin` header with 403. Responses carry `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. Queue and detail reads first run a stale-case sweeper: processing requests, auto-pending actions and running agent runs older than 120 seconds are escalated or marked failed, so a crashed run cannot leave a case stuck.

## Test guardrails and concurrency yourself

107 automated tests (guardrails, missing-reason refund proposal, direct function-command block, respond no-action boundary, double refund, double approve, concurrent different-order auto refunds, trust policy, intent wording, injection markers, stale sweeper, input validation, agent loop with a stubbed LLM, provider fallback, model rotation and fallback second pass on 404/408/410/429/malformed/timeout, terminal proposal with no extra summary call, approve-route 422 refusals for over-amount and already-refunded proposals, duplicate-proposal protection):

```bash
npm test
npm run typecheck
npm run build
```

Manual checks against a running server. Reset first so state is known. Create an escalated case, check the response action type is `refund` and status is `pending_approval` (if the agent escalated instead, reset and rerun; the automated tests prove this deterministically), note its action ID, then fire two approvals at the same time. Exactly one succeeds; the other returns 409 with current state:

```bash
curl -s -X POST http://localhost:3000/api/admin/reset
curl -s -X POST http://localhost:3000/api/requests -H 'Content-Type: application/json' \
  -d '{"customerId":1,"message":"I want a refund for order 1043. The shoes arrived damaged."}'
# take action.id from the response, then:
curl -s -X POST http://localhost:3000/api/actions/ACTION_ID/approve -H 'Content-Type: application/json' -d '{"reviewer":"A"}' &
curl -s -X POST http://localhost:3000/api/actions/ACTION_ID/approve -H 'Content-Type: application/json' -d '{"reviewer":"B"}' &
wait
```

Two simultaneous auto-refund requests for the same small trusted order. Exactly one refund row is created; the other case escalates:

```bash
curl -s -X POST http://localhost:3000/api/admin/reset
curl -s -X POST http://localhost:3000/api/requests -H 'Content-Type: application/json' \
  -d '{"customerId":1,"message":"Order 1041 arrived damaged. I want a refund."}' &
curl -s -X POST http://localhost:3000/api/requests -H 'Content-Type: application/json' \
  -d '{"customerId":1,"message":"Order 1041 arrived damaged. I want a refund."}' &
wait
```

Unsafe actions to try from the UI preset buttons: cancel shipped order 1045, refund another customer's order, and refund fake order 99999. For hard-block cases like these the UI disables the approve button with the reason shown; a direct API approve of an unsafe refund or cancellation proposal returns 422 with a guardrail error code and executes nothing, and the case stays pending so the reviewer can reject it. A pure escalation (for example a fake order) approves as closing the escalation, with no money moved, and the UI labels that button accordingly. Approving a partial refund closes the order and the remainder can never be refunded; the policy reasons, the UI warning and the confirm dialog all say so.

## Where the safety code lives (for debrief)

- `lib/guardrails.ts`: `executeAction()` is the single guarded execution path for auto and human approval. `approveAction()` holds the atomic double-approval protection. Execution locks action, then order, then customer rows in that order, and auto actions re-check recent-refund and daily auto limits inside the customer lock.
- `lib/policy.ts`: auto-execute versus escalate decision, with reasons, including customer-wording intent checks.
- `lib/trust.ts`: code-computed customer trust score and breakdown.
- `lib/agent.ts`: real tool-calling loop with deadline budget. Note the tool list has no execute tool.
- `lib/stale.ts`: stale-case sweeper run on queue and detail reads.
- `db/schema.sql`: schema including the unique partial index that makes double refunds impossible at the database level.

## Deployment (Vercel plus Neon)

Live: https://support-ops-console-pied.vercel.app (repository https://github.com/RealHamzaKhan/support-ops-console).

1. Create a Neon PostgreSQL database and copy its connection string.
2. Import this repository into Vercel.
3. Set environment variables in Vercel: `DATABASE_URL` (Neon string), `LLM_API_KEY` (OpenRouter; defaults already set base URL and model rotation, override `LLM_BASE_URL`/`LLM_MODEL` only to change provider), and `ALLOW_DEMO_RESET=true` only if public demo reset is wanted for reviewer reruns. Optionally set `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY` and `LLM_FALLBACK_MODEL` for a second provider.
4. Deploy. Schema and seed data are created automatically on first request, under an advisory lock so concurrent cold starts cannot race.
5. Open the live URL, run the preset cases, run both concurrency checks above against the live URL, and only then share it. Do not reset after creating review evidence.

Live state, verified 2026-12-29: concurrency was re-verified against live Neon PostgreSQL (concurrent duplicate refund produced exactly one refund; double approve returned one success and one 409). Demo reset is enabled live (`ALLOW_DEMO_RESET=true`) and anyone can clear the demo evidence. NVIDIA fallback is configured live (`LLM_FALLBACK_BASE_URL=https://integrate.api.nvidia.com/v1`); OpenRouter free quota is 50 provider requests per day and was observed exhausted (HTTP 429 on all primary models) during the 2026-12-28 audit, so code now tries NVIDIA fallback first and OpenRouter primary last. Live `LLM_FALLBACK_MODEL=thinkingmachines/inkling-2-mini,nvidia/nemotron-3.5-super-vl-120b-a12b,nvidia/nemotron-3.5-lightning-30b-a3b,nvidia/nemotron-3-nano-omni-30b-a3b-reasoning`. That order comes from `scripts/probe-nvidia-models.py`, run 2026-12-29 with the NVIDIA key passed on stdin (never committed): the key's model list returned 33 models, 21 chat candidates after filtering embedding/rerank/guard-type models, and each candidate got one tool-calling request (use `get_order` for order 1041, 25 second timeout, 5 parallel workers). Only 4 returned a tool call: `thinkingmachines/inkling-2-mini` 2.65s, `nvidia/nemotron-3.5-super-vl-120b-a12b` 3.28s, `nvidia/nemotron-3.5-lightning-30b-a3b` 3.33s, `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` 10.10s; the rest returned HTTP 404, HTTP 400, or timed out at 25 seconds. Rotation tries NVIDIA fallback models fastest first, transient failures get one second pass before OpenRouter primary last resort, in the same step (20 second attempt cap, 52 second run budget inside the 60 second route limit), stub-tested with a timeout-then-malformed sequence. Earlier successful live cases took 6.6 to 24.7 seconds end to end; a rescued case can take longer, bounded by the 52 second budget.

## Honest limits

Demo seed data, no reviewer or customer authentication on the public demo (free-text reviewer name per tab, seeded customer picker, anyone can self-approve, public API exposes seeded data, basic rate limit of 20 per minute per IP only), demo reset enabled live and usable by anyone, synchronous agent runs with a 52 second deadline budget inside the 60 second route limit, 3-second polling instead of push updates, queue shows the latest 100 requests with true totals in the header, keyword intent and injection checks are heuristics, and trust score weights chosen by judgment, not trained on data. Local PGlite concurrency tests serialize transactions; live Neon concurrency was re-verified on 2026-12-28 as noted above. Production notes are in ARCHITECTURE.md under Build vs buy.

## Submission summary

- Repository: https://github.com/RealHamzaKhan/support-ops-console
- Live deployment: https://support-ops-console-pied.vercel.app
- Key decisions: agent proposes only and has no execute tool; code-computed customer trust score plus small amount caps decide auto-execution, everything else escalates. Auto-execution thresholds: full refund at most $25, cancellation at most $50, trust score at least 80, plus delivered or placed status, clear customer wording, no recent refund, and no instruction-override language. Full reasoning in ARCHITECTURE.md.
- Concurrency mechanisms: order row lock (`SELECT ... FOR UPDATE`) inside the execution transaction; unique partial index allowing at most one successful refund per order; atomic approval update (`UPDATE ... WHERE status='pending_approval' AND policy_decision='escalate'`) so exactly one reviewer wins; customer row lock with auto-only re-checks (recent refund on another order within 30 days, auto-executed total today over $50) so concurrent auto actions on different orders for one customer cannot both execute. Consistent lock order: action, then order, then customer.
- Tests: 107 automated tests pass (`npm test`), plus `npm run typecheck` and `npm run build`. Live Neon concurrency re-verified 2026-12-28: concurrent duplicate refund exactly one, double approve 409 for the loser.
- AI disclosure: Muse (Meta AI agent) was used for building, testing and documentation under Hamza direction, as the brief allows. Hamza directed the design decisions, including the trust-score boundary, owns the decisions, and is responsible for explaining and defending the system in the debrief.
- Reviewer notes: reset first, run auto-cancel from a clean seed before the Sara refund preset or reset between them (trust drops below 80 and the 30-day block applies after a refund); demo reset is enabled live and anyone can clear evidence, and reset does not restore the shared OpenRouter free quota of 50 provider requests per day (each case uses several requests, successful latency 6.6 to 24.7 seconds in the parallel rerun, NVIDIA fallback with four probe-proven models is tried first and OpenRouter primary is last resort, and only escalates if every provider fails); no-auth demo including the self-approval chain, and the public API exposes seeded data.
