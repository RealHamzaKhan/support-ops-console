import { NextResponse } from "next/server";
import { GuardrailError } from "./guardrails";

export function jsonError(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
  return NextResponse.json({ error: { code, message }, ...extra }, { status });
}
export function handleError(e: any) {
  if (e instanceof GuardrailError) {
    const status = e.code === "already_decided" ? 409 : e.code === "action_not_found" ? 404 : 422;
    return jsonError(status, e.code, e.message, (e as any).current ? { current: (e as any).current } : {});
  }
  if (e?.code === "customer_not_found") return jsonError(404, e.code, e.message);
  console.error(e);
  return jsonError(500, "internal_error", "Internal server error. The case state was not changed by this response; refresh to see current state.");
}
