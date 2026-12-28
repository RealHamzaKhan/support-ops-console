import { NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { createRequestAndRunAgent, llmConfigured } from "../../../lib/agent";
import { handleError, jsonError, originAllowed, originError, readObjectBody } from "../../../lib/http";
import { sweepStaleQuietly } from "../../../lib/stale";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

// Basic per-instance rate limit for the public demo endpoint. Production
// would use a gateway limiter; this only bounds LLM budget abuse.
// 20 requests per minute per IP. Expired entries are evicted on every
// call and the map is capped, so it cannot grow without bound.
const RATE_LIMIT_PER_MINUTE = 20;
const RATE_MAP_MAX_ENTRIES = 10000;
const hits = new Map<string, number[]>();
function rateLimited(req: Request): boolean {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
  const now = Date.now();
  for (const [key, times] of hits) {
    const recent = times.filter((t) => now - t < 60000);
    if (recent.length === 0) hits.delete(key);
    else if (recent.length !== times.length) hits.set(key, recent);
  }
  if (!hits.has(ip) && hits.size >= RATE_MAP_MAX_ENTRIES) {
    // Map full of unexpired entries: refuse new IPs rather than grow.
    return true;
  }
  const recent = hits.get(ip) || [];
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > RATE_LIMIT_PER_MINUTE;
}

export async function GET() {
  try {
    const db = await getDb();
    await sweepStaleQuietly(db);
    const r = await db.query(
      `SELECT sr.id, sr.customer_id, c.name AS customer_name, sr.message, sr.status,
              sr.trust_score, sr.priority, sr.created_at,
              a.id AS action_id, a.type AS action_type, a.status AS action_status,
              a.order_id, a.amount_cents, a.policy_decision, a.policy_reasons, a.reason AS action_reason
       FROM support_requests sr
       JOIN customers c ON c.id = sr.customer_id
       LEFT JOIN actions a ON a.request_id = sr.id
       ORDER BY CASE WHEN a.status='pending_approval' AND sr.priority='high' THEN 0
                     WHEN a.status='pending_approval' THEN 1 ELSE 2 END,
                CASE WHEN a.status='pending_approval' THEN sr.created_at END ASC,
                sr.created_at DESC
       LIMIT 100`);
    const counts = (await db.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE a.status='pending_approval')::int AS pending,
              count(*) FILTER (WHERE a.status='auto_executed')::int AS auto_executed,
              count(*) FILTER (WHERE a.status IN ('approved','rejected'))::int AS decided,
              count(*) FILTER (WHERE sr.status='failed')::int AS failed
       FROM support_requests sr LEFT JOIN actions a ON a.request_id = sr.id`)).rows[0];
    return NextResponse.json({ requests: r.rows, counts });
  } catch (e) { return handleError(e); }
}

export async function POST(req: Request) {
  try {
    if (!originAllowed(req)) return originError();
    const body = await readObjectBody(req);
    if (!body) return jsonError(400, "invalid_input", "Request body must be a JSON object.");
    if (rateLimited(req)) return jsonError(429, "rate_limited", "Too many requests. Wait a minute and retry.");
    // customerId must be a JSON number, not a string that coerces.
    const customerId = body.customerId;
    const message = typeof body.message === "string" ? body.message.trim() : "";
    if (typeof customerId !== "number" || !Number.isInteger(customerId) || customerId <= 0 ||
        customerId > 2147483647 || !message || message.length > 2000) {
      return jsonError(400, "invalid_input", "customerId (positive integer number) and message (1 to 2000 characters) are required.");
    }
    if (!llmConfigured()) {
      return jsonError(503, "llm_not_configured",
        "No LLM provider key is set on the server. The agent cannot run. Set LLM_API_KEY (OpenRouter by default, optionally LLM_BASE_URL and LLM_MODEL, plus LLM_FALLBACK_* for a second provider) and retry. No fake agent result was created.");
    }
    const db = await getDb();
    const detail = await createRequestAndRunAgent(db, { customerId, message });
    return NextResponse.json(detail, { status: 201 });
  } catch (e) { return handleError(e); }
}
