// Database access layer.
// Production: real PostgreSQL via DATABASE_URL (Neon), driver `pg`.
// Local zero-setup fallback: PGlite (PostgreSQL compiled to WASM) persisted
// under .data/, used only when DATABASE_URL is absent outside production.
// The same SQL,
// transactions, row locks and unique indexes run on both.
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { SCHEMA_SQL } from "./schema";
import { seedIfEmpty } from "./seed";

export interface QueryResult<T = any> { rows: T[] }
export interface Db {
  query<T = any>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<void>; // multi-statement SQL, no parameters
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

let dbPromise: Promise<Db> | null = null;

async function createDb(): Promise<Db> {
  const url = process.env.DATABASE_URL;
  let db: Db;
  if (url) {
    const { Pool } = await import("pg");
    const pool = new Pool({ connectionString: url, max: 5, statement_timeout: 15000, lock_timeout: 5000, connectionTimeoutMillis: 5000 } as any);
    // An idle client error must not crash the process as an unhandled
    // pool error event. Log it; the pool replaces the client.
    pool.on("error", (err: Error) => { console.error("PostgreSQL pool idle client error:", err.message); });
    const wrap = (client: any, inTransaction: boolean): Db => ({
      query: async (sql, params) => client.query(sql, params),
      exec: async (sql) => { await client.query(sql); },
      transaction: async (fn) => {
        // Nested call: reuse the same client so it stays atomic instead of
        // grabbing a second pool connection.
        if (inTransaction) return fn(wrap(client, true));
        const c = await pool.connect();
        let failure: unknown = null;
        try {
          await c.query("BEGIN");
          const out = await fn(wrap(c, true));
          await c.query("COMMIT");
          return out;
        } catch (e) {
          failure = e;
          await c.query("ROLLBACK").catch(() => {});
          throw e;
        } finally {
          // Release with the error on failure so a client in a bad state
          // is destroyed instead of returning to the pool.
          if (failure) c.release(failure as Error); else c.release();
        }
      },
    });
    db = wrap(pool, false);
  } else {
    if (process.env.NODE_ENV === "production") {
      // Never silently fall back to a per-instance local database in
      // production: two instances would hold split state and could each
      // refund the same order. Fail loudly instead.
      throw new Error("DATABASE_URL is required in production. Refusing to use the local PGlite fallback.");
    }
    const { PGlite } = await import("@electric-sql/pglite");
    const inMemory = process.env.PGLITE_MEMORY === "1";
    const dataDir = process.env.PGLITE_DATA_DIR || path.join(process.cwd(), ".data", "pglite");
    if (!inMemory) { const fs = await import("node:fs"); fs.mkdirSync(dataDir, { recursive: true }); }
    const pg = inMemory ? new PGlite() : new PGlite(dataDir);
    await pg.waitReady;
    // PGlite is a single connection. Serialize ALL operations through one
    // queue so a plain query from a concurrent request cannot leak into an
    // open transaction, see uncommitted state, or be rolled back with it.
    // Calls from inside a transaction run directly (AsyncLocalStorage) so
    // they do not queue behind themselves.
    const inTx = new AsyncLocalStorage<boolean>();
    let queue: Promise<unknown> = Promise.resolve();
    const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
      if (inTx.getStore()) return fn();
      const run = queue.then(fn);
      queue = run.catch(() => {});
      return run;
    };
    const base: Db = {
      query: (sql, params) => enqueue(async () => {
        const r: any = await pg.query(sql, params as any[]);
        return { rows: r.rows };
      }),
      exec: (sql) => enqueue(async () => { await pg.exec(sql); }),
      transaction: (fn) => enqueue(() => inTx.run(true, async () => {
        await pg.query("BEGIN");
        try {
          const out = await fn(base);
          await pg.query("COMMIT");
          return out;
        } catch (e) {
          await pg.query("ROLLBACK").catch(() => {});
          throw e;
        }
      })),
    };
    db = base;
  }
  // Schema plus seed under an advisory lock, so concurrent serverless cold
  // starts cannot race CREATE TABLE / CREATE INDEX against each other.
  await db.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(727272)");
    await tx.exec(SCHEMA_SQL);
    await seedIfEmpty(tx);
  });
  return db;
}

export function getDb(): Promise<Db> {
  if (!dbPromise) {
    dbPromise = createDb().catch((e) => {
      // Do not cache a rejected promise forever: one transient cold-start
      // failure must not brick the instance until restart.
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

export async function audit(db: Db, requestId: number | null, actionId: number | null, eventType: string, detail: unknown = {}) {
  await db.query(
    "INSERT INTO audit_events(request_id, action_id, event_type, detail) VALUES ($1,$2,$3,$4::jsonb)",
    [requestId, actionId, eventType, JSON.stringify(detail)],
  );
}
