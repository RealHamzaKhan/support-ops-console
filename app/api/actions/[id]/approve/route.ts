import { NextResponse } from "next/server";
import { getDb } from "../../../../../lib/db";
import { approveAction } from "../../../../../lib/guardrails";
import { handleError, jsonError, originAllowed, originError, parseCanonicalId, readObjectBody } from "../../../../../lib/http";
export const dynamic = "force-dynamic";
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    if (!originAllowed(req)) return originError();
    const { id } = await ctx.params;
    const actionId = parseCanonicalId(id);
    if (actionId === null) return jsonError(400, "invalid_input", "Action ID must be a positive integer.");
    const body = await readObjectBody(req);
    if (!body) return jsonError(400, "invalid_input", "Request body must be a JSON object.");
    const reviewer = (String(body.reviewer || "Reviewer").trim() || "Reviewer").slice(0, 80);
    const note = String(body.note || "").slice(0, 500);
    const db = await getDb();
    const action = await approveAction(db, actionId, reviewer, note);
    return NextResponse.json({ action });
  } catch (e) { return handleError(e); }
}
