// Customer trust score, 0 to 100.
// Hamza's design idea: a small refund is only low risk when the customer is
// also trusted. The score is computed by code from database facts only.
// The LLM never invents or influences this number, so a customer cannot
// talk the agent into a higher score.
export interface CustomerFacts {
  customer_since: string | Date;
  total_orders: number;
  total_spent_cents: number;
  past_refund_count: number;
  last_refund_at: string | Date | null;
}
export interface TrustResult { score: number; reasons: string[] }

export function computeTrustScore(c: CustomerFacts, now = new Date()): TrustResult {
  const reasons: string[] = [];
  // Order history: up to 30 points.
  const orderPts = Math.round((Math.min(c.total_orders, 30) / 30) * 30);
  reasons.push(`${c.total_orders} past orders: +${orderPts} points`);
  // Account age: up to 20 points, full marks at 3 years.
  const ageYears = Math.max(0, (now.getTime() - new Date(c.customer_since).getTime()) / (365.25 * 24 * 3600 * 1000));
  const agePts = Math.round((Math.min(ageYears, 3) / 3) * 20);
  reasons.push(`Customer for ${ageYears.toFixed(1)} years: +${agePts} points`);
  // Healthy refund status: up to 30 points. A low refund ratio only counts
  // when there is enough order history to judge it.
  const ratio = c.total_orders > 0 ? c.past_refund_count / c.total_orders : 0;
  const historyWeight = Math.min(c.total_orders, 10) / 10;
  const healthPts = Math.round(Math.max(0, 30 * (1 - ratio * 3)) * historyWeight);
  reasons.push(`${c.past_refund_count} past refunds (including cancellation refunds) on ${c.total_orders} orders (${Math.round(ratio * 100)}% refund rate including cancellation refunds): +${healthPts} points`);
  // Refund recency: up to 20 points. A recent refund lowers trust.
  let recencyPts = 20;
  let recencyText = "No past refund (including cancellation refund) on record";
  if (c.last_refund_at) {
    const days = Math.floor((now.getTime() - new Date(c.last_refund_at).getTime()) / (24 * 3600 * 1000));
    recencyPts = days > 365 ? 20 : days > 180 ? 15 : days > 90 ? 10 : days > 30 ? 5 : 0;
    recencyText = `Last refund ${days} days ago`;
  }
  reasons.push(`${recencyText}: +${recencyPts} points`);
  const score = Math.max(0, Math.min(100, orderPts + agePts + healthPts + recencyPts));
  reasons.push(`Total trust score: ${score} of 100 (auto-execution needs 80 or more)`);
  return { score, reasons };
}
