import { NextResponse } from "next/server";
import { getDb } from "../../../../../lib/db";
import { rejectAction } from "../../../../../lib/guardrails";
import { handleError } from "../../../../../lib/http";
export const dynamic = "force-dynamic";
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const body = await req.json().catch(() => ({}));
    const reviewer = String(body.reviewer || "Reviewer").trim() || "Reviewer";
    const db = await getDb();
    const action = await rejectAction(db, Number(id), reviewer, String(body.note || ""));
    return NextResponse.json({ action });
  } catch (e) { return handleError(e); }
}
