import { NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { createRequestAndRunAgent, llmConfigured } from "../../../lib/agent";
import { handleError, jsonError } from "../../../lib/http";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const db = await getDb();
    const r = await db.query(
      `SELECT sr.id, sr.customer_id, c.name AS customer_name, sr.message, sr.status,
              sr.trust_score, sr.priority, sr.created_at,
              a.id AS action_id, a.type AS action_type, a.status AS action_status,
              a.order_id, a.amount_cents, a.policy_decision, a.policy_reasons, a.reason AS action_reason
       FROM support_requests sr
       JOIN customers c ON c.id = sr.customer_id
       LEFT JOIN actions a ON a.request_id = sr.id
       ORDER BY CASE WHEN sr.priority='high' AND a.status='pending_approval' THEN 0 ELSE 1 END, sr.created_at DESC
       LIMIT 100`);
    return NextResponse.json({ requests: r.rows });
  } catch (e) { return handleError(e); }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const customerId = Number(body.customerId);
    const message = String(body.message || "").trim();
    if (!Number.isInteger(customerId) || !message) {
      return jsonError(400, "invalid_input", "customerId (integer) and message (non-empty) are required.");
    }
    if (!llmConfigured()) {
      return jsonError(503, "llm_not_configured",
        "LLM_API_KEY is not set on the server. The agent cannot run. Set LLM_API_KEY (and optionally LLM_BASE_URL, LLM_MODEL) and retry. No fake agent result was created.");
    }
    const db = await getDb();
    const detail = await createRequestAndRunAgent(db, { customerId, message });
    return NextResponse.json(detail, { status: 201 });
  } catch (e) { return handleError(e); }
}
