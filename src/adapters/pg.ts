/**
 * `SqlAdapter` for node-postgres (`pg`). Pass a `Pool` (recommended) or a connected `Client`.
 *
 * ```ts
 * import { Pool } from "pg"
 * import { pgAdapter } from "@solustiq/steady/pg"
 * const steady = createSteady({ db: pgAdapter(new Pool({ connectionString: process.env.DATABASE_URL })) })
 * ```
 *
 * This module does not import `pg`; it only calls `query(text, values)` on what you pass.
 */
import type { SqlAdapter } from "../store/sql.js"

/** The part of a `pg` Pool or Client that Steady uses. */
export interface PgQueryable {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(text: string, values?: any[]): Promise<{ rows: any[] }>
}

/** Wrap a `pg` Pool or Client. */
export function pgAdapter(pool: PgQueryable): SqlAdapter {
  if (!pool || typeof pool.query !== "function") throw new TypeError("pgAdapter: pass a pg Pool or Client")
  return {
    async query<T>(sql: string, params: unknown[]): Promise<T[]> {
      const result = await pool.query(sql, params)
      return result.rows as T[]
    },
  }
}
