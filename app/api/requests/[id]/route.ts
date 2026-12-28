import { NextResponse } from "next/server";
import { getDb } from "../../../../lib/db";
import { getRequestDetail } from "../../../../lib/agent";
import { handleError, jsonError } from "../../../../lib/http";
export const dynamic = "force-dynamic";
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const requestId = Number(id);
    if (!Number.isInteger(requestId) || requestId <= 0) return jsonError(400, "invalid_input", "Request ID must be a positive integer.");
    const db = await getDb();
    const detail = await getRequestDetail(db, requestId);
    if (!detail) return jsonError(404, "request_not_found", `Request ${id} does not exist.`);
    return NextResponse.json(detail);
  } catch (e) { return handleError(e); }
}
