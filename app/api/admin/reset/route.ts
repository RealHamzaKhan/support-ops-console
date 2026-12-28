import { NextResponse } from "next/server";
import { getDb } from "../../../../lib/db";
import { resetDemoData } from "../../../../lib/seed";
import { handleError, jsonError, originAllowed, originError } from "../../../../lib/http";
export const dynamic = "force-dynamic";
// Demo-only reset so reviewers can rerun scenarios from clean seed data.
export async function POST(req: Request) {
  if (!originAllowed(req)) return originError();
  // Public reset can wipe reviewer evidence. In production it is off unless
  // the deployer explicitly enables it for the demo.
  if (process.env.NODE_ENV === "production" && process.env.ALLOW_DEMO_RESET !== "true") {
    return jsonError(403, "reset_disabled",
      "Demo reset is disabled in production. Set ALLOW_DEMO_RESET=true in the deployment environment to enable it for reviewer reruns.");
  }
  try {
    const db = await getDb();
    await resetDemoData(db);
    return NextResponse.json({ ok: true, message: "Demo data reset to seed state." });
  } catch (e) { return handleError(e); }
}
