# Support Operations Console

An AI support agent proposes refund, cancellation, or replacement actions for an e-commerce store. Deterministic policy code, using a customer trust score plus amount caps, decides whether a proposal auto-executes or goes to a human reviewer. Database guardrails refuse unsafe actions no matter what the LLM or a reviewer clicks. See [ARCHITECTURE.md](ARCHITECTURE.md) for the full design and tradeoffs.

## Run locally (zero setup)

```bash
npm install
cp .env.example .env.local   # then set LLM_API_KEY
npm run dev
```

Open http://localhost:3000.

With no `DATABASE_URL`, the app uses PGlite (PostgreSQL in WASM) persisted under `.data/`, with schema and seed data created automatically. This fallback is for local runs and tests only. Production must set `DATABASE_URL` to a real PostgreSQL database (for example Neon), because serverless filesystems are not durable.

The agent needs an OpenAI-compatible LLM key. Without `LLM_API_KEY`, `POST /api/requests` returns a clear 503 `llm_not_configured` error. The app never fakes an agent result.

## Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | unset (local PGlite) | PostgreSQL connection string, for example Neon |
| `LLM_BASE_URL` | `https://api.groq.com/openai/v1` | OpenAI-compatible API base URL |
| `LLM_API_KEY` | required for agent | Provider API key |
| `LLM_MODEL` | `llama-3.3-70b-versatile` | Model with tool-calling support |

## Demo data and reset

Seed customers and orders cover every scenario: trusted Sara (trust 80+) with a small damaged order 1041 (auto-refund), order 1043 at $89.99 (escalates by amount), unshipped order 1044 (auto-cancel), shipped order 1045 (cancel must refuse), already-refunded order 1046, new low-trust Bilal with a small order 3043 (escalates by trust), frequent-refunder Fatima, and other customers for wrong-customer tests. The preset chips in the UI run these cases in one click.

Reset to clean seed data (demo only, clears all requests):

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

Automated tests (guardrails, double refund, double approve, trust policy, agent loop with a stubbed LLM):

```bash
npm test
npm run build
```

Manual checks against a running server. First create an escalated case, note its action ID from the response, then fire two approvals at the same time. Exactly one succeeds; the other returns 409 with current state:

```bash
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

Unsafe actions to try from the UI preset chips: cancel shipped order 1045, refund another customer's order, and refund fake order 99999. Approving an unsafe escalated action returns 422 with a guardrail error code and executes nothing.

## Where the safety code lives (for debrief)

- `lib/guardrails.ts`: `executeAction()` is the single guarded execution path for auto and human approval. `approveAction()` holds the atomic double-approval protection.
- `lib/policy.ts`: auto-execute versus escalate decision, with reasons.
- `lib/trust.ts`: code-computed customer trust score and breakdown.
- `lib/agent.ts`: real tool-calling loop. Note the tool list has no execute tool.
- `db/schema.sql`: schema including the unique partial index that makes double refunds impossible at the database level.

## Deployment (Vercel plus Neon)

1. Create a Neon PostgreSQL database and copy its connection string.
2. Import this repository into Vercel.
3. Set environment variables in Vercel: `DATABASE_URL` (Neon string), `LLM_API_KEY`, and optionally `LLM_BASE_URL` and `LLM_MODEL`.
4. Deploy. Schema and seed data are created automatically on first request.
5. Open the live URL, run the preset cases, and reset demo data when done.

## Honest limits

Demo seed data with a demo reset endpoint, no reviewer authentication (name field only), synchronous agent runs, 3-second polling instead of push updates, and trust score weights chosen by judgment, not trained on data. Production notes are in ARCHITECTURE.md under Build vs buy.
