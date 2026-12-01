/**
 * The SQL adapter: the one thing Steady needs from a Postgres driver.
 *
 * `query` runs ONE statement with `$1, $2, ...` placeholders and returns the result rows as plain
 * objects keyed by column name. Steady never sends more than one statement per call and never
 * needs an interactive transaction: every store operation is a single statement (data-modifying
 * CTEs where several tables change together), which Postgres runs atomically on its own. That is
 * why one interface fits a connection pool (`pg`), `postgres.js` and Neon's HTTP driver alike.
 *
 * Parameters are strings, numbers, booleans or null. JSON values arrive as JSON text and are cast
 * in SQL (`$n::text::jsonb`), so a driver never has to guess how to encode them.
 */
export interface SqlAdapter {
  query<T = Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]>
}
