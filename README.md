# Support Operations Console

An AI support agent proposes refund, cancellation, or replacement actions for an e-commerce store. Deterministic policy code, using a customer trust score plus amount caps, decides whether a proposal auto-executes or goes to a human reviewer. Database guardrails refuse unsafe actions no matter what the LLM or a reviewer clicks. See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design and tradeoffs.

## Run locally (zero setup)

```bash
npm install
cp .env.example .env.local   # then set LLM_API_KEY
npm run dev
```

Open http://localhost:3000. Requires Node.js 20 or newer. `npm ci` also works for an exact install from the lockfile.

With no `DATABASE_URL`, the app uses PGlite (PostgreSQL in WASM) persisted under `.data/`, with schema and seed data created automatically. This fallback is for local runs and tests only. Production must set `DATABASE_URL` to a real PostgreSQL database (for example Neon), because serverless filesystems are not durable.

The agent needs an OpenAI-compatible LLM key. Defaults target OpenRouter free models, so the deployment only needs `LLM_API_KEY`: `LLM_BASE_URL=https://openrouter.ai/api/v1` and `LLM_MODEL=openrouter/free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-30b-a3b:free`. `LLM_MODEL` is a comma-separated rotation list (max 4 models tried per step), because free models disappear: live testing saw one free model return HTTP 404, and a Mistral free-plan key return HTTP 402 because API use there needs pay-as-you-go. If a call fails with HTTP 404, 429, 5xx, a timeout, or a malformed response, that step retries with the next model, then with the optional fallback provider models (`LLM_FALLBACK_*`, max 2), before any tool from the step runs, so rotation cannot duplicate a proposal. HTTP 401/403/402 are key-level failures, so remaining models on that key are skipped and only the next provider is tried. Each run and tool call records which provider and model served it, and rotation events are audit-logged. Without any provider key, `POST /api/requests` returns a clear 503 `llm_not_configured` error. The app never fakes an agent result.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset (local PGlite) | PostgreSQL connection string, for example Neon |
| `LLM_BASE_URL` | `https://openrouter.ai/api/v1` | Primary OpenAI-compatible API base URL (OpenRouter) |
| `LLM_API_KEY` | required for agent | Primary provider API key |
| `LLM_MODEL` | `openrouter/free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free,nvidia/nemotron-3-nano-30b-a3b:free` | Comma-separated primary model rotation, max 4 tried per step |
| `LLM_FALLBACK_BASE_URL` | primary base URL | Fallback provider base URL, for example Groq or Mistral |
| `LLM_FALLBACK_API_KEY` | unset | Fallback provider API key; setting only this reuses primary base URL and model with a second key |
| `LLM_FALLBACK_MODEL` | primary model list | Comma-separated fallback model rotation, max 2 tried per step |

## Demo data and reset

Seed customers and orders cover every scenario: trusted Sara (trust 80+) with a small damaged order 1041 (auto-refund), order 1043 at $89.99 (escalates by amount), unshipped order 1044 (auto-cancel), shipped order 1045 (cancel must refuse), already-refunded order 1046, new low-trust Bilal with a small order 3043 (escalates by trust), frequent-refunder Fatima, and other customers for wrong-customer tests. The preset buttons in the UI run these cases in one click. Labels state the expected outcome; the live agent still chooses the proposal, so treat them as expectations, not guarantees.

Reset to clean seed data (demo only, clears all requests, actions, refunds and audit evidence). In production reset is disabled unless `ALLOW_DEMO_RESET=true` is set in the deployment environment:

```bash
curl -X POST http://localhost:3000/api/admin/reset
```

## API

- `POST /api/requests` with `{customerId, message}` runs the agent and returns the full case detail.
- `GET /api/requests` returns the queue with decision, status, priority, and trust score.
- `GET /api/requests/:id` returns detail with order, action, policy reasons, tool trace, and audit events.
- `GET /api/customers` returns customers with trust breakdowns and seeded orders.
- `POST /api/actions/:id/approve` with `{reviewer}` approves and executes through the guardrails.
- `POST /api/actions/:id/reject` with `{reviewer, note}` rejects.
- `POST /api/admin/reset` reseeds demo data.

## Test guardrails and concurrency yourself

Automated tests (guardrails, double refund, double approve, trust policy, agent loop with a stubbed LLM, provider fallback and model rotation on 404/429/malformed/timeout with duplicate-proposal protection):

```bash
npm test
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

Unsafe actions to try from the UI preset buttons: cancel shipped order 1045, refund another customer's order, and refund fake order 99999. Approving an unsafe refund or cancellation proposal returns 422 with a guardrail error code and executes nothing; the case stays pending so the reviewer can reject it. A pure escalation (for example a fake order) approves as closing the escalation, with no money moved, and the UI labels that button accordingly.

## Where the safety code lives (for debrief)

- `lib/guardrails.ts`: `executeAction()` is the single guarded execution path for auto and human approval. `approveAction()` holds the atomic double-approval protection.
- `lib/policy.ts`: auto-execute versus escalate decision, with reasons.
- `lib/trust.ts`: code-computed customer trust score and breakdown.
- `lib/agent.ts`: real tool-calling loop. Note the tool list has no execute tool.
- `db/schema.sql`: schema including the unique partial index that makes double refunds impossible at the database level.

## Deployment (Vercel plus Neon)

1. Create a Neon PostgreSQL database and copy its connection string.
2. Import this repository into Vercel.
3. Set environment variables in Vercel: `DATABASE_URL` (Neon string), `LLM_API_KEY` (OpenRouter; defaults already set base URL and model rotation, override `LLM_BASE_URL`/`LLM_MODEL` only to change provider), `LLM_FALLBACK_BASE_URL`, `LLM_FALLBACK_API_KEY` and `LLM_FALLBACK_MODEL` for a second provider so a primary rate limit or outage does not break reviewer testing, and `ALLOW_DEMO_RESET=true` only if public demo reset is wanted for reviewer reruns.
4. Deploy. Schema and seed data are created automatically on first request, under an advisory lock so concurrent cold starts cannot race.
5. Open the live URL, run the preset cases, run both concurrency checks above against the live URL, and only then share it. Do not reset after creating review evidence.

## Honest limits

Demo seed data, no reviewer or customer authentication on the public demo (free-text reviewer name, seeded customer picker, basic rate limit only), demo reset gated in production by `ALLOW_DEMO_RESET`, synchronous agent runs, 3-second polling instead of push updates, queue shows the latest 100 requests with true totals in the header, and trust score weights chosen by judgment, not trained on data. Local PGlite concurrency tests serialize transactions; re-verify double-refund and double-approval against live Neon PostgreSQL after deployment. Production notes are in ARCHITECTURE.md under Build vs buy.

## Submission summary (fill live URLs after deployment)

- Key decisions: agent proposes only and has no execute tool; code-computed customer trust score plus small amount caps decide auto-execution, everything else escalates; one guarded execution function and database unique index enforce safety under concurrency. Full reasoning in ARCHITECTURE.md.
- AI tools used: AI development tools were used to build, review and test this application, as the brief allows. The candidate directed the design decisions, including the trust-score boundary, and is responsible for explaining and defending the system in the debrief.
- Reviewer notes: seeded demo data, preset buttons run each scenario, reset is gated in production by `ALLOW_DEMO_RESET`, and there is no reviewer authentication in this demo.
- Repository URL: to be added after push.
- Live deployment URL: to be added after deployment.
