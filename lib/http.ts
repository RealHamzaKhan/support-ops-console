import { NextResponse } from "next/server";
import { GuardrailError } from "./guardrails";

export function jsonError(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: { code, message }, ...extra }, { status });
}

// Canonical positive int32 IDs only. Rejects "1e2", "+1", "01", " 1",
// "0", negatives and anything above 2147483647, so an ID in the URL is
// exactly the ID that reaches the database.
export function parseCanonicalId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const n = Number(value);
  return n <= 2147483647 ? n : null;
}

// JSON bodies must be plain objects. null, arrays and primitives are a
// client error, never silently treated as an empty object.
export function isObjectBody(body: unknown): body is Record<string, any> {
  return typeof body === "object" && body !== null && !Array.isArray(body);
}
export async function readObjectBody(req: Request): Promise<Record<string, any> | null> {
  const body = await req.json().catch(() => null);
  return isObjectBody(body) ? body : null;
}

// Same-origin check for POST routes. Browsers send Origin on POST; a
// mismatched Origin means a cross-site form or script, so refuse. No
// Origin header (curl, server-to-server) is allowed, because this demo
// API has no cookies or ambient credentials to protect.
export function originAllowed(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    const originHost = new URL(origin).host;
    const host = req.headers.get("host") || new URL(req.url).host;
    return originHost === host;
  } catch {
    return false;
  }
}
export function originError() {
  return jsonError(403, "origin_mismatch", "Request origin does not match this site. Cross-site posts are refused.");
}

export function handleError(e: any) {
  if (e instanceof GuardrailError) {
    const status = e.code === "already_decided" ? 409 : e.code === "action_not_found" ? 404 : 422;
    return jsonError(status, e.code, e.message, (e as any).current ? { current: (e as any).current } : {});
  }
  if (e?.code === "customer_not_found") return jsonError(404, e.code, e.message);
  // PostgreSQL lock timeout (55P03) and deadlock (40P01) are concurrency
  // conflicts, not server faults. The transaction rolled back, so the
  // caller can refresh and retry safely.
  if (e?.code === "55P03" || e?.code === "40P01") {
    return jsonError(409, "conflict",
      "Another update to this case is in progress. Nothing was changed by this request. Refresh to see the current state, then retry.");
  }
  console.error(e);
  return jsonError(500, "internal_error", "Internal server error. The case state was not changed by this response; refresh to see current state.");
}
