import { NextResponse } from "next/server";
import { getDb } from "../../../../lib/db";
import { getRequestDetail } from "../../../../lib/agent";
import { handleError, jsonError, parseCanonicalId } from "../../../../lib/http";
import { sweepStaleQuietly } from "../../../../lib/stale";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const requestId = parseCanonicalId(id);
    if (requestId === null) return jsonError(400, "invalid_input", "Request ID must be a positive integer.");
    const db = await getDb();
    await sweepStaleQuietly(db);
    const detail = await getRequestDetail(db, requestId);
    if (!detail) return jsonError(404, "request_not_found", `Request ${id} does not exist.`);
    return NextResponse.json(detail);
  } catch (e) { return handleError(e); }
}
