import { describe, expect, it } from "vitest"
import { TenantAccessError } from "../core/errors.js"
import { createSteady, toStore } from "../steady.js"
import { memoryStore } from "../store/memory.js"
import { neonAdapter } from "./neon.js"
import { pgAdapter } from "./pg.js"
import { postgresAdapter } from "./postgres.js"

describe("SQL adapters", () => {
  it("a raw pg Pool passed as db is refused before anything is written", async () => {
    const statements: string[] = []
    const pool = {
      async query(text: string) {
        statements.push(text)
        return { rows: [{ ok: 1 }], rowCount: 1 }
      },
    }
    const steady = createSteady({ db: pool as never, tenant: "acme" })
    const flow = steady.defineFlow("raw", async () => 1)
    await expect(steady.start(flow, undefined)).rejects.toThrow(/wrap a pg Pool with pgAdapter\(pool\)/)
    const tick = await steady.tick()
    expect(tick.claimed).toBe(0)
    expect(tick.errors.length).toBeGreaterThan(0)
    for (const e of tick.errors) expect(e.error).toMatch(/pgAdapter\(pool\)/)
    await expect(steady.migrate()).rejects.toThrow(/pgAdapter\(pool\)/)
    // Only the probe reached the "database", once: no insert, no claim, no DDL.
    expect(statements).toEqual(["SELECT 1 AS ok"])
  })

  it("the adapter probe is retried after a transient failure", async () => {
    let down = true
    const statements: string[] = []
    const steady = createSteady({
      db: {
        async query<T>(text: string): Promise<T[]> {
          statements.push(text)
          if (down) throw new Error("connection refused")
          return [] as T[]
        },
      },
      tenant: "acme",
    })
    await expect(steady.get("7b0a6f3e-0000-4000-8000-000000000000")).rejects.toThrow(/connection refused/)
    down = false
    await expect(steady.get("7b0a6f3e-0000-4000-8000-000000000000")).resolves.toBeNull()
    expect(statements.filter((s) => s === "SELECT 1 AS ok")).toHaveLength(2)
  })

  it("pgAdapter passes text and params and returns rows", async () => {
    const calls: unknown[][] = []
    const db = pgAdapter({
      async query(text: string, values?: unknown[]) {
        calls.push([text, values])
        return { rows: [{ n: 1 }] }
      },
    })
    expect(await db.query("SELECT $1::int AS n", [1])).toEqual([{ n: 1 }])
    expect(calls).toEqual([["SELECT $1::int AS n", [1]]])
    expect(() => pgAdapter({} as never)).toThrow(TypeError)
  })

  it("postgresAdapter calls unsafe(text, params) and returns a plain array", async () => {
    const calls: unknown[][] = []
    const db = postgresAdapter({
      unsafe(text: string, params?: unknown[]) {
        calls.push([text, params])
        return Promise.resolve(Object.assign([{ n: 2 }], { count: 1 }))
      },
    })
    const rows = await db.query("SELECT $1", ["x"])
    expect(rows).toEqual([{ n: 2 }])
    expect(Array.isArray(rows)).toBe(true)
    expect(calls).toEqual([["SELECT $1", ["x"]]])
    expect(() => postgresAdapter({} as never)).toThrow(TypeError)
  })

  it("neonAdapter takes a neon(url) function, with plain rows or full results", async () => {
    const calls: unknown[][] = []
    const plain = neonAdapter({
      async query(text: string, params?: unknown[]) {
        calls.push([text, params])
        return [{ n: 3 }]
      },
    })
    expect(await plain.query("SELECT $1", [3])).toEqual([{ n: 3 }])
    expect(calls).toEqual([["SELECT $1", [3]]])
    const full = neonAdapter({ query: async () => ({ rows: [{ n: 4 }] }) })
    expect(await full.query("SELECT 4", [])).toEqual([{ n: 4 }])
    expect(() => neonAdapter("")).toThrow(TypeError)
    expect(() => neonAdapter({} as never)).toThrow(TypeError)
  })

  it("neonAdapter with a URL loads the driver lazily on the first query", () => {
    // Creating it must not touch the network or import the driver.
    const db = neonAdapter("postgres://user:pass@example.invalid/db")
    expect(typeof db.query).toBe("function")
  })
})

describe("createSteady db option", () => {
  it("uses a StoreAdapter as is and wraps a SqlAdapter in the Postgres store", () => {
    const memory = memoryStore()
    expect(toStore(memory)).toBe(memory)
    const wrapped = toStore(pgAdapter({ query: async () => ({ rows: [] }) }))
    expect(typeof wrapped.claimDue).toBe("function")
    expect(() => toStore({} as never)).toThrow(/StoreAdapter or a SqlAdapter/)
  })

  it("tenant '*' requires allowCrossTenant", () => {
    expect(() => createSteady({ db: memoryStore(), tenant: "*" })).toThrow(TenantAccessError)
    expect(createSteady({ db: memoryStore(), tenant: "*", allowCrossTenant: true }).tenant).toBe("*")
    expect(() => createSteady({ db: memoryStore(), tenant: "" })).toThrow(TenantAccessError)
  })
})
