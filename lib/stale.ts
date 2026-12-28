// Stale-case sweeper. Agent runs are synchronous and bounded (about 45
// second deadline budget, 60 second route limit), so anything still in
// a transient state after 120 seconds belongs to a process that died
// mid-flight. The sweeper moves such cases to a human instead of
// leaving them stuck forever. Every transition is a conditional update,
// so concurrent sweepers are safe and repeat runs change nothing.
import type { Db } from "./db";
import { audit } from "./db";

export const STALE_AFTER_SECONDS = 120;

export interface SweepResult {
  autoPendingEscalated: number;
  processingEscalated: number;
  runsFailed: number;
}

export async function sweepStale(db: Db): Promise<SweepResult> {
  const result: SweepResult = { autoPendingEscalated: 0, processingEscalated: 0, runsFailed: 0 };
  const cutoff = `now() - interval '${STALE_AFTER_SECONDS} seconds'`;

  // 1. Auto actions stuck mid-execution become human cases.
  const staleActions = await db.query(
    `UPDATE actions
     SET status='pending_approval', policy_decision='escalate', priority='high',
         policy_reasons = policy_reasons || '["Auto-execution did not finish within ${STALE_AFTER_SECONDS} seconds; escalated to human."]'::jsonb,
         updated_at=now()
     WHERE status='auto_pending' AND created_at < ${cutoff}
     RETURNING id, request_id`);
  for (const row of staleActions.rows) {
    result.autoPendingEscalated++;
    await db.query(
      "UPDATE support_requests SET status='escalated', priority='high', updated_at=now() WHERE id=$1 AND status='processing'",
      [row.request_id]);
    await audit(db, row.request_id, row.id, "stale_auto_pending_escalated",
      { stale_after_seconds: STALE_AFTER_SECONDS });
  }

  // 2. Requests stuck in processing with no action get an escalation
  // action so a human owns them. The NOT EXISTS plus ON CONFLICT makes
  // creation race-safe against a live agent proposing at the same time.
  const staleRequests = await db.query(
    `SELECT sr.id FROM support_requests sr
     WHERE sr.status='processing' AND sr.created_at < ${cutoff}
       AND NOT EXISTS (SELECT 1 FROM actions a WHERE a.request_id = sr.id)
     ORDER BY sr.id LIMIT 100`);
  for (const row of staleRequests.rows) {
    const ins = await db.query(
      `INSERT INTO actions(request_id,type,order_id,amount_cents,reason,status,policy_decision,policy_reasons,priority)
       SELECT sr.id,'escalation',NULL,NULL,
              'Agent run did not finish within ${STALE_AFTER_SECONDS} seconds. Human reviewer must decide.',
              'pending_approval','escalate',
              '["Stale processing request escalated by sweeper."]'::jsonb,'high'
       FROM support_requests sr
       WHERE sr.id=$1 AND sr.status='processing' AND sr.created_at < ${cutoff}
       ON CONFLICT (request_id) DO NOTHING
       RETURNING id`,
      [row.id]);
    if (ins.rows.length > 0) {
      const upd = await db.query(
        "UPDATE support_requests SET status='escalated', priority='high', updated_at=now() WHERE id=$1 AND status='processing' RETURNING id",
        [row.id]);
      if (upd.rows.length > 0) {
        result.processingEscalated++;
        await audit(db, row.id, ins.rows[0].id, "stale_processing_escalated",
          { stale_after_seconds: STALE_AFTER_SECONDS });
      }
    }
  }

  // 3. Requests stuck in processing that already have a pending human
  // case (crash between action insert and request update) just get
  // their request status corrected.
  const orphaned = await db.query(
    `UPDATE support_requests sr SET status='escalated', updated_at=now()
     WHERE sr.status='processing' AND sr.created_at < ${cutoff}
       AND EXISTS (SELECT 1 FROM actions a WHERE a.request_id = sr.id AND a.status='pending_approval')
     RETURNING sr.id`);
  result.processingEscalated += orphaned.rows.length;

  // 4. Agent runs stuck in running are marked failed. The request
  // outcome itself is handled above or already decided; never overwrite
  // a completed request here.
  const staleRuns = await db.query(
    `UPDATE agent_runs
     SET status='failed',
         error=COALESCE(error, 'Agent run did not finish within ${STALE_AFTER_SECONDS} seconds; marked failed by sweeper.'),
         finished_at=now()
     WHERE status='running' AND started_at < ${cutoff}
     RETURNING id, request_id`);
  for (const row of staleRuns.rows) {
    result.runsFailed++;
    await audit(db, row.request_id, null, "stale_agent_run_failed",
      { run_id: row.id, stale_after_seconds: STALE_AFTER_SECONDS });
  }

  return result;
}

// Fail-open wrapper for read routes: a sweeper failure must not break
// the queue or detail view. The next poll retries the sweep.
export async function sweepStaleQuietly(db: Db): Promise<void> {
  try {
    await sweepStale(db);
  } catch (e) {
    console.error("Stale sweeper failed:", e);
  }
}
