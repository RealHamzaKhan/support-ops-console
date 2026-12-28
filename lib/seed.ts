import type { Db } from "./db";

// Demo seed data. Every reviewer scenario has a ready-made case:
// trusted small damaged refund (auto), $89.99 refund (escalate by amount),
// unshipped cancel (auto), shipped cancel (refuse), already refunded,
// expensive order, new low-trust customer small order (escalate by trust),
// frequent refunder (low trust), and other customers for wrong-customer tests.
const SEED_SQL = `
INSERT INTO customers(id,name,email,customer_since,total_orders,total_spent_cents,past_refund_count,last_refund_at) VALUES
 (1,'Sara Khan','sara@example.com','2023-02-01',24,184000,1, now() - interval '390 days'),
 (2,'Ali Raza','ali@example.com','2023-06-15',18,256000,0,NULL),
 (3,'Bilal Ahmed','bilal@example.com', now() - interval '8 days',1,1500,0,NULL),
 (4,'Fatima Noor','fatima@example.com','2025-01-10',12,42000,6, now() - interval '10 days')
ON CONFLICT (id) DO NOTHING;
INSERT INTO orders(id,customer_id,status,item_name,total_cents,paid_cents,created_at) VALUES
 (1041,1,'delivered','Ceramic mug set',1800,1800, now() - interval '5 days'),
 (1043,1,'delivered','Running shoes',8999,8999, now() - interval '9 days'),
 (1044,1,'placed','Wireless earbuds case',4200,4200, now() - interval '2 hours'),
 (1045,1,'shipped','Winter jacket',6400,6400, now() - interval '3 days'),
 (1046,1,'refunded','Desk lamp',3500,3500, now() - interval '400 days'),
 (2043,2,'delivered','Smart watch',12000,12000, now() - interval '12 days'),
 (2044,2,'placed','Mechanical keyboard',7500,7500, now() - interval '5 hours'),
 (3043,3,'delivered','Phone case',1500,1500, now() - interval '4 days'),
 (4043,4,'delivered','Scented candle',2000,2000, now() - interval '6 days')
ON CONFLICT (id) DO NOTHING;
INSERT INTO refunds(order_id,amount_cents,status,created_at) VALUES (1046,3500,'succeeded', now() - interval '390 days')
ON CONFLICT (order_id) WHERE status='succeeded' DO NOTHING;
`;

export async function seedIfEmpty(db: Db) {
  const r = await db.query("SELECT count(*)::int AS n FROM customers");
  if (r.rows[0].n === 0) await db.exec(SEED_SQL);
}

// Demo-only reset: wipe runtime data and reseed. Exposed via
// POST /api/admin/reset so reviewers can rerun scenarios from a clean state.
export async function resetDemoData(db: Db) {
  await db.transaction(async (tx) => {
    await tx.query(`TRUNCATE audit_events, tool_calls, agent_runs, refunds, replacements, actions, support_requests, orders, customers RESTART IDENTITY CASCADE`);
    await tx.exec(SEED_SQL);
  });
}
