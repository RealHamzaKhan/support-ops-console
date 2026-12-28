import { NextResponse } from "next/server";
import { getDb } from "../../../../lib/db";
import { resetDemoData } from "../../../../lib/seed";
import { handleError } from "../../../../lib/http";
export const dynamic = "force-dynamic";
// Demo-only reset so reviewers can rerun scenarios from clean seed data.
export async function POST() {
  try {
    const db = await getDb();
    await resetDemoData(db);
    return NextResponse.json({ ok: true, message: "Demo data reset to seed state." });
  } catch (e) { return handleError(e); }
}
