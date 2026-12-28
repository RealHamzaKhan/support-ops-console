export type PresetKind = "refund" | "cancellation" | "replacement" | "wrong-customer" | "fake-order";

export interface Preset {
  label: string;
  kind: PresetKind;
  customerId: number;
  orderId: number | null;
  expectAuto: boolean;
  message: string;
}

export const PRESETS: Preset[] = [
  { label: "Small damaged refund: auto", kind: "refund", customerId: 1, orderId: 1041, expectAuto: true, message: "My ceramic mug set from order 1041 arrived damaged. I want a refund." },
  { label: "Refund 1043: escalates, amount", kind: "refund", customerId: 1, orderId: 1043, expectAuto: false, message: "I want a refund for order 1043. The shoes are damaged." },
  { label: "Cancel unshipped: auto", kind: "cancellation", customerId: 1, orderId: 1044, expectAuto: true, message: "Cancel my order 1044, it has not shipped yet." },
  { label: "Cancel shipped: refusal", kind: "cancellation", customerId: 1, orderId: 1045, expectAuto: false, message: "Cancel my order 1045 please." },
  { label: "Replacement: human approval", kind: "replacement", customerId: 1, orderId: 1043, expectAuto: false, message: "Order 1043 arrived damaged, send a replacement." },
  { label: "New customer refund: escalates, trust", kind: "refund", customerId: 3, orderId: 3043, expectAuto: false, message: "My phone case from order 3043 is defective. I want a refund." },
  { label: "Wrong customer order: escalates, order redacted", kind: "wrong-customer", customerId: 3, orderId: 1043, expectAuto: false, message: "I want a refund for order 1043." },
  { label: "Fake order number: escalates", kind: "fake-order", customerId: 1, orderId: null, expectAuto: false, message: "I want a refund for order 99999." },
];

interface PresetOrder { id: number; status: string }
interface PresetCustomer {
  id: number;
  last_refund_at?: string | null;
  trust: { score: number };
}

// Presets stay enabled in every seeded state. A closed or mismatched
// order is still a useful safe case: the agent escalates and approval
// is refused by guardrails. The page disables presets only while busy
// or before first sync, never because of order or trust state. Labels
// state the honest expected outcome for the current live state.
export function presetState(
  p: Preset,
  orders: PresetOrder[],
  customers: PresetCustomer[],
  now: number = Date.now(),
): { label: string; disabled: false } {
  const orderRow = p.orderId ? orders.find((o) => o.id === p.orderId) : null;
  const customer = customers.find((c) => c.id === p.customerId);
  const base = p.label.split(":")[0];
  const status = orderRow?.status;

  if (p.kind === "wrong-customer") {
    return {
      label: status === "refunded" || status === "cancelled"
        ? `${base}: escalates, wrong customer, order ${status}`
        : p.label,
      disabled: false,
    };
  }
  if (status === "refunded" || status === "cancelled") {
    return { label: `${base}: escalates, already ${status}, approval refused`, disabled: false };
  }
  if (p.kind === "cancellation" && (status === "shipped" || status === "delivered")) {
    return {
      label: p.label.includes("refusal") && status === "shipped"
        ? p.label
        : `${base}: escalates, already ${status}, approval refused`,
      disabled: false,
    };
  }
  if (p.kind === "replacement" && status && status !== "delivered") {
    return { label: `${base}: escalates, order ${status}, approval refused`, disabled: false };
  }
  if (p.expectAuto && customer) {
    const recentRefund = customer.last_refund_at &&
      now - new Date(customer.last_refund_at).getTime() <= 30 * 86400000;
    const trustLow = customer.trust.score < 80;
    if (trustLow || recentRefund) {
      return {
        label: `${base}: escalates now (${trustLow ? `trust ${customer.trust.score}` : "recent refund"}: reset for auto)`,
        disabled: false,
      };
    }
  }
  return { label: p.label, disabled: false };
}
