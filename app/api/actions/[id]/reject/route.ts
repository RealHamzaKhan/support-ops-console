import { NextResponse } from "next/server";
import { getDb } from "../../../../../lib/db";
import { rejectAction } from "../../../../../lib/guardrails";
import { handleError, jsonError } from "../../../../../lib/http";
export const dynamic = "force-dynamic";
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const body = await req.json().catch(() => ({}));
    const actionId = Number(id);
    if (!Number.isInteger(actionId) || actionId <= 0) return jsonError(400, "invalid_input", "Action ID must be a positive integer.");
    const reviewer = (String(body.reviewer || "Reviewer").trim() || "Reviewer").slice(0, 80);
    const db = await getDb();
    const action = await rejectAction(db, actionId, reviewer, String(body.note || "").slice(0, 500));
    return NextResponse.json({ action });
  } catch (e) { return handleError(e); }
}
