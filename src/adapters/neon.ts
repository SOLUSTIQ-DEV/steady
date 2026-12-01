/**
 * `SqlAdapter` for Neon's serverless driver (`@neondatabase/serverless`), over HTTP.
 *
 * ```ts
 * import { neonAdapter } from "@solustiq/steady/neon"
 * const steady = createSteady({ db: neonAdapter(process.env.DATABASE_URL!), tenant: "acme" })
 * ```
 *
 * Pass a connection string (the driver is loaded on the first query) or a function made with
 * `neon(url)`. Steady sends one statement per call and needs no interactive transaction, so the
 * HTTP driver is enough.
 */
import type { SqlAdapter } from "../store/sql.js"

/** The part of a `neon(url)` query function that Steady uses. */
export interface NeonQueryFunctionLike {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(text: string, params?: any[]): Promise<any>
}

type NeonModule = { neon: (url: string) => NeonQueryFunctionLike }

/** Wrap a Neon connection string or `neon(url)` function. */
export function neonAdapter(source: string | NeonQueryFunctionLike): SqlAdapter {
  let load: () => Promise<NeonQueryFunctionLike>
  if (typeof source === "string") {
    if (source.trim() === "") throw new TypeError("neonAdapter: the connection string is empty")
    let loaded: Promise<NeonQueryFunctionLike> | null = null
    load = () =>
      (loaded ??= import("@neondatabase/serverless").then(
        (mod) => (mod as unknown as NeonModule).neon(source),
        (error: unknown) => {
          loaded = null
          throw new Error('neonAdapter: install "@neondatabase/serverless" to connect with a URL (' + String(error) + ")")
        },
      ))
  } else if (source && typeof source.query === "function") {
    load = () => Promise.resolve(source)
  } else {
    throw new TypeError("neonAdapter: pass a connection string or a neon(url) function")
  }
  return {
    async query<T>(text: string, params: unknown[]): Promise<T[]> {
      const sql = await load()
      const result: unknown = await sql.query(text, params)
      // `neon()` returns the rows; with `fullResults: true` it returns `{ rows }`.
      if (Array.isArray(result)) return result as T[]
      return ((result as { rows?: T[] } | null)?.rows ?? []) as T[]
    },
  }
}
