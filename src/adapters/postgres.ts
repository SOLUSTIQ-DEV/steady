/**
 * `SqlAdapter` for postgres.js (`postgres`).
 *
 * ```ts
 * import postgres from "postgres"
 * import { postgresAdapter } from "@solustiq/steady/postgres"
 * const steady = createSteady({ db: postgresAdapter(postgres(process.env.DATABASE_URL!)) })
 * ```
 *
 * This module does not import `postgres`; it only calls `sql.unsafe(text, params)` on what you
 * pass. `unsafe` here means "a query text that is not a tagged template": Steady's texts are
 * constants and every value is a bound `$n` parameter.
 */
import type { SqlAdapter } from "../store/sql.js"

/** The part of a postgres.js `sql` instance that Steady uses. */
export interface PostgresJsSql {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  unsafe(query: string, parameters?: any[]): PromiseLike<ArrayLike<any>>
}

/** Wrap a postgres.js `sql` instance. */
export function postgresAdapter(sql: PostgresJsSql): SqlAdapter {
  if (!sql || typeof sql.unsafe !== "function") throw new TypeError("postgresAdapter: pass a postgres.js sql instance")
  return {
    async query<T>(text: string, params: unknown[]): Promise<T[]> {
      const rows = await sql.unsafe(text, params)
      return Array.from(rows) as T[]
    },
  }
}
