// Database access layer.
// Production: real PostgreSQL via DATABASE_URL (Neon), driver `pg`.
// Local zero-setup fallback: PGlite (PostgreSQL compiled to WASM) persisted
// under .data/, used only when DATABASE_URL is absent. The same SQL,
// transactions, row locks and unique indexes run on both.
import path from "node:path";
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
    const pool = new Pool({ connectionString: url, max: 5 });
    const wrap = (client: any): Db => ({
      query: async (sql, params) => client.query(sql, params),
      exec: async (sql) => { await client.query(sql); },
      transaction: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const out = await fn(wrap(c));
          await c.query("COMMIT");
          return out;
        } catch (e) {
          await c.query("ROLLBACK").catch(() => {});
          throw e;
        } finally { c.release(); }
      },
    });
    db = wrap(pool);
  } else {
    const { PGlite } = await import("@electric-sql/pglite");
    const inMemory = process.env.PGLITE_MEMORY === "1";
    const dataDir = process.env.PGLITE_DATA_DIR || path.join(process.cwd(), ".data", "pglite");
    if (!inMemory) { const fs = await import("node:fs"); fs.mkdirSync(dataDir, { recursive: true }); }
    const pg = inMemory ? new PGlite() : new PGlite(dataDir);
    await pg.waitReady;
    // PGlite is a single connection. Serialize top-level transactions with a
    // simple queue so concurrent callers cannot interleave BEGIN/COMMIT.
    // Atomic UPDATEs and unique indexes still decide the winner.
    let queue: Promise<unknown> = Promise.resolve();
    const base: Db = {
      query: async (sql, params) => {
        const r: any = await pg.query(sql, params as any[]);
        return { rows: r.rows };
      },
      exec: async (sql) => { await pg.exec(sql); },
      transaction: (fn) => {
        const run = queue.then(async () => {
          await pg.query("BEGIN");
          try {
            const out = await fn(base);
            await pg.query("COMMIT");
            return out;
          } catch (e) {
            await pg.query("ROLLBACK").catch(() => {});
            throw e;
          }
        });
        queue = run.catch(() => {});
        return run;
      },
    };
    db = base;
  }
  // Schema is idempotent. exec-style multi-statement works on both drivers
  // when sent without parameters.
  await db.exec(SCHEMA_SQL);
  await seedIfEmpty(db);
  return db;
}

export function getDb(): Promise<Db> {
  if (!dbPromise) dbPromise = createDb();
  return dbPromise;
}

export async function audit(db: Db, requestId: number | null, actionId: number | null, eventType: string, detail: unknown = {}) {
  await db.query(
    "INSERT INTO audit_events(request_id, action_id, event_type, detail) VALUES ($1,$2,$3,$4::jsonb)",
    [requestId, actionId, eventType, JSON.stringify(detail)],
  );
}
