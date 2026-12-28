import { NextResponse } from "next/server";
import { getDb } from "../../../lib/db";
import { computeTrustScore } from "../../../lib/trust";
import { handleError } from "../../../lib/http";
export const dynamic = "force-dynamic";
export async function GET() {
  try {
    const db = await getDb();
    const customers = (await db.query("SELECT * FROM customers ORDER BY id")).rows;
    const orders = (await db.query("SELECT * FROM orders ORDER BY id")).rows;
    return NextResponse.json({
      customers: customers.map((c: any) => ({ ...c, trust: computeTrustScore(c) })),
      orders,
    });
  } catch (e) { return handleError(e); }
}
