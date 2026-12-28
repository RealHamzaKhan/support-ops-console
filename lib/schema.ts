// Database schema. Keep in sync with db/schema.sql (reviewer-facing copy).
// The unique partial index on refunds is the final database-level barrier
// against double refunds. Application checks run first for clear errors,
// but correctness under concurrency does not depend on them.
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  customer_since TIMESTAMPTZ NOT NULL,
  total_orders INTEGER NOT NULL DEFAULT 0 CHECK (total_orders >= 0),
  total_spent_cents INTEGER NOT NULL DEFAULT 0 CHECK (total_spent_cents >= 0),
  past_refund_count INTEGER NOT NULL DEFAULT 0 CHECK (past_refund_count >= 0),
  last_refund_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  status TEXT NOT NULL CHECK (status IN ('placed','packed','shipped','delivered','cancelled','refunded')),
  item_name TEXT NOT NULL,
  total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
  paid_cents INTEGER NOT NULL CHECK (paid_cents >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS support_requests (
  id SERIAL PRIMARY KEY,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'processing',
  trust_score INTEGER,
  trust_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  priority TEXT NOT NULL DEFAULT 'normal',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS agent_runs (
  id SERIAL PRIMARY KEY,
  request_id INTEGER NOT NULL REFERENCES support_requests(id),
  model TEXT NOT NULL,
  provider TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  final_text TEXT,
  error TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS tool_calls (
  id SERIAL PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES agent_runs(id),
  request_id INTEGER NOT NULL REFERENCES support_requests(id),
  step INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  args JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  provider TEXT,
  model TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Migration for databases created before provider tracing existed.
-- provider records primary, fallback, or primary+fallback per run, and
-- the exact provider/model that produced each tool call.
ALTER TABLE agent_runs ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS provider TEXT;
ALTER TABLE tool_calls ADD COLUMN IF NOT EXISTS model TEXT;
CREATE TABLE IF NOT EXISTS actions (
  id SERIAL PRIMARY KEY,
  request_id INTEGER NOT NULL UNIQUE REFERENCES support_requests(id),
  type TEXT NOT NULL CHECK (type IN ('refund','cancellation','replacement','escalation')),
  order_id INTEGER REFERENCES orders(id),
  amount_cents INTEGER CHECK (amount_cents IS NULL OR amount_cents > 0),
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending_approval'
    CHECK (status IN ('pending_approval','auto_pending','auto_executed','approved','rejected','failed')),
  policy_decision TEXT NOT NULL DEFAULT 'escalate',
  policy_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  priority TEXT NOT NULL DEFAULT 'normal',
  reviewer TEXT,
  review_note TEXT,
  reviewed_at TIMESTAMPTZ,
  execution_result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Migration for databases created before the auto_pending status existed.
-- auto_pending actions are policy-approved and executing; they are never
-- visible to reviewers as approvable pending cases.
ALTER TABLE actions DROP CONSTRAINT IF EXISTS actions_status_check;
ALTER TABLE actions ADD CONSTRAINT actions_status_check
  CHECK (status IN ('pending_approval','auto_pending','auto_executed','approved','rejected','failed'));
CREATE TABLE IF NOT EXISTS refunds (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  request_id INTEGER REFERENCES support_requests(id),
  action_id INTEGER REFERENCES actions(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status TEXT NOT NULL DEFAULT 'succeeded' CHECK (status IN ('succeeded','failed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- PASS/FAIL barrier: at most one successful refund per order, enforced by
-- PostgreSQL itself. Two concurrent refund transactions cannot both insert.
CREATE UNIQUE INDEX IF NOT EXISTS refunds_one_success_per_order
  ON refunds(order_id) WHERE status = 'succeeded';
CREATE TABLE IF NOT EXISTS replacements (
  id SERIAL PRIMARY KEY,
  order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id),
  action_id INTEGER REFERENCES actions(id),
  status TEXT NOT NULL DEFAULT 'sent',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS audit_events (
  id SERIAL PRIMARY KEY,
  request_id INTEGER REFERENCES support_requests(id),
  action_id INTEGER REFERENCES actions(id),
  event_type TEXT NOT NULL,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_requests_created ON support_requests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_actions_status ON actions(status);
CREATE INDEX IF NOT EXISTS idx_tool_calls_request ON tool_calls(request_id, step);
CREATE INDEX IF NOT EXISTS idx_audit_request ON audit_events(request_id, id);
`;
