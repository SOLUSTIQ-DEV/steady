/**
 * Integration tests against a real Postgres. Gated by STEADY_TEST_DATABASE_URL: when it is unset
 * the whole file is skipped. `sh scripts/test-db.sh` starts a local one in Docker.
 *
 * The database is used exclusively by this file: tables are truncated before every test.
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import pg from "pg"
import postgres from "postgres"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { postgresAdapter } from "../adapters/postgres.js"
import { pgAdapter } from "../adapters/pg.js"
import type { FlowContext } from "../core/types.js"
import { createSteady } from "../steady.js"
import { fakeClock } from "../test-utils.js"
import { storeContract } from "./contract.js"
import { migrate, postgresStore } from "./postgres.js"
import { MIGRATION_STATEMENTS } from "./schema.js"
import type { SqlAdapter } from "./sql.js"

// A test-only switch read by vitest, not by a turbo task, so it is not declared in turbo.json.
const url = process.env.STEADY_TEST_DATABASE_URL
const TRUNCATE = "TRUNCATE steady_steps, steady_signals, steady_schedules, steady_runs"

describe.skipIf(!url)("postgres integration", () => {
  let pool: pg.Pool
  let db: SqlAdapter

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 20 })
    db = pgAdapter(pool)
    for (const table of ["steady_steps", "steady_signals", "steady_schedules", "steady_runs"]) {
      await pool.query("DROP TABLE IF EXISTS " + table + " CASCADE")
    }
  })

  afterAll(async () => {
    await pool?.end()
  })

  it("migrate is idempotent and safe when several processes run it at once", async () => {
    await Promise.all(Array.from({ length: 4 }, () => migrate(db)))
    await migrate(db)
    await migrate(postgresStore(db))
    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE 'steady_%' ORDER BY table_name",
      [],
    )
    expect(tables.map((t) => t.table_name)).toEqual(["steady_runs", "steady_schedules", "steady_signals", "steady_steps"])
    const indexes = await db.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'steady_runs'",
      [],
    )
    const unique = indexes.find((i) => i.indexname === "steady_runs_tenant_flow_key")
    expect(unique?.indexdef).toMatch(/UNIQUE INDEX .*\(tenant, flow, key\) WHERE \(key IS NOT NULL\)/)
    expect(indexes.map((i) => i.indexname)).toEqual(
      expect.arrayContaining(["steady_runs_status_wake", "steady_runs_lease", "steady_runs_tenant_created"]),
    )
    expect(MIGRATION_STATEMENTS.length).toBeGreaterThan(4)
  })

  it("claimDue is one statement with FOR UPDATE SKIP LOCKED: a locked row is skipped, not waited on", async () => {
    await migrate(db)
    await pool.query(TRUNCATE)
    const clock = fakeClock()
    const steady = createSteady({ db, clock: clock.now, tenant: "acme" })
    steady.defineFlow("locked", async () => "ok")
    const a = await steady.start("locked", undefined)
    const b = await steady.start("locked", undefined)
    const client = await pool.connect()
    try {
      await client.query("BEGIN")
      await client.query("SELECT id FROM steady_runs WHERE id = $1 FOR UPDATE", [a.id])
      const store = postgresStore(db)
      const claimed = await store.claimDue({ now: clock.now(), limit: 10, leaseMs: 1000, owner: "x", tenant: "acme", flows: ["locked"] })
      expect(claimed.map((r) => r.id)).toEqual([b.id])
      await client.query("ROLLBACK")
    } finally {
      client.release()
    }
  })

  it("a signal that commits while a park waits on the run lock still wakes the run", async () => {
    await migrate(db)
    await pool.query(TRUNCATE)
    const clock = fakeClock()
    const steady = createSteady({ db, clock: clock.now, tenant: "acme" })
    const flow = steady.defineFlow("park-race", async (f) => f.waitForSignal("go"))
    const run = await steady.start(flow, undefined)
    const store = postgresStore(db)
    const [claimed] = await store.claimDue({ now: clock.now(), limit: 1, leaseMs: 60_000, owner: "r", tenant: "acme", flows: ["park-race"] })
    expect(claimed?.id).toBe(run.id)

    // Hold the run lock, then start the park; insert the signal from the lock holder and commit.
    const holder = await pool.connect()
    try {
      await holder.query("BEGIN")
      await holder.query("SELECT id FROM steady_runs WHERE id = $1 FOR UPDATE", [run.id])
      const parking = store.commit("acme", run.id, "r", {
        now: clock.now(),
        expectCursor: 0,
        armSignal: { name: "go", since: clock.now(), acceptLate: false },
        run: { status: "waiting", waitingSignal: "go", wakeAt: null, leaseOwner: null, leaseUntil: null },
      })
      await new Promise((r) => setTimeout(r, 100))
      await holder.query(
        "INSERT INTO steady_signals (id, run_id, tenant, name, payload, created_at) VALUES ('raced', $1, 'acme', 'go', '\"raced\"'::jsonb, $2)",
        [run.id, clock.now().toISOString()],
      )
      await holder.query("COMMIT")
      expect(await parking).toBe(true)
    } finally {
      holder.release()
    }
    const parked = await steady.get(run.id)
    expect(parked?.status).toBe("waiting")
    expect(parked?.wakeAt).not.toBeNull()
    await steady.tick()
    expect((await steady.get(run.id))?.output).toBe("raced")
  })

  it("createSteady accepts a SqlAdapter and wraps it in the Postgres store", async () => {
    await migrate(db)
    await pool.query(TRUNCATE)
    const steady = createSteady({ db, tenant: "acme" })
    await steady.migrate()
    const flow = steady.defineFlow("wrapped", async (f, n: number) => f.step("double", () => n * 2))
    const run = await steady.start(flow, 21)
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: 42 })
  })

  it("a raw pg Pool passed as db is refused before any row is written", async () => {
    await migrate(db)
    await pool.query(TRUNCATE)
    const steady = createSteady({ db: pool as never, tenant: "raw" })
    const flow = steady.defineFlow("raw", async (f) => f.step("a", () => 1))
    await expect(steady.start(flow, undefined)).rejects.toThrow(/wrap a pg Pool with pgAdapter\(pool\)/)
    const tick = await steady.tick()
    expect(tick.claimed).toBe(0)
    expect(tick.errors.length).toBeGreaterThan(0)
    const rows = await pool.query("SELECT count(*)::int AS n FROM steady_runs WHERE tenant = 'raw'")
    expect(rows.rows[0]).toEqual({ n: 0 })
  })

  it("the claim can use the partial index over live runs", async () => {
    await migrate(db)
    const [index] = await db.query<{ indexdef: string }>("SELECT indexdef FROM pg_indexes WHERE indexname = 'steady_runs_due'", [])
    expect(index?.indexdef).toMatch(/COALESCE\(wake_at, lease_until, created_at\).*WHERE \(status = ANY/)
  })

  it("stores JSON values whole and reads them back unchanged", async () => {
    await migrate(db)
    await pool.query(TRUNCATE)
    const steady = createSteady({ db, tenant: "acme" })
    const values = ["text", 'quote " and \\ backslash', 0, -1.5, true, null, [1, "a", null], { nested: { deep: ["x"] } }, "ü ✓ 漢字"]
    const flow = steady.defineFlow("json", async (f, input: unknown[]) => {
      const out: unknown[] = []
      for (const [i, v] of input.entries()) out.push(await f.step(`v${i}`, () => v))
      return out
    })
    const run = await steady.start(flow, values)
    await steady.tick()
    const done = await steady.get(run.id)
    expect(done?.input).toEqual(values)
    expect(done?.output).toEqual(values)
  })
})

describe.skipIf(!url)("postgres store contract", () => {
  const pool = url ? new pg.Pool({ connectionString: url, max: 20 }) : null
  storeContract("postgres (pg)", async () => {
    const db = pgAdapter(pool!)
    await migrate(db)
    return {
      store: postgresStore(db),
      reset: async () => {
        await pool!.query(TRUNCATE)
      },
      close: async () => {
        await pool!.end()
      },
    }
  })
})

describe.skipIf(!url)("postgres store contract over postgres.js", () => {
  const sql = url ? postgres(url, { max: 20, onnotice: () => {} }) : null
  storeContract("postgres (postgres.js)", async () => {
    const db = postgresAdapter(sql!)
    await migrate(db)
    return {
      store: postgresStore(db),
      reset: async () => {
        await sql!.unsafe(TRUNCATE)
      },
      close: async () => {
        await sql!.end()
      },
    }
  })
})

describe.skipIf(!url)("row-level security (sql/rls.sql)", () => {
  const pool = url ? new pg.Pool({ connectionString: url, max: 10 }) : null
  const RLS_SQL = readFileSync(join(import.meta.dirname, "..", "..", "sql", "rls.sql"), "utf8")
  const TABLES = ["steady_runs", "steady_steps", "steady_signals", "steady_schedules"]

  afterAll(async () => {
    await pool?.end()
  })

  it("under steady_app a connection sees and writes only its own tenant, and steps are append-only", async () => {
    const owner = pgAdapter(pool!)
    await migrate(owner)
    await pool!.query(TRUNCATE)
    await pool!.query(RLS_SQL)
    await pool!.query(RLS_SQL) // idempotent

    // Seed two tenants as the owner (the owner bypasses row-level security).
    const clock = fakeClock()
    const body = async (f: FlowContext) => {
      await f.step("s", () => 1)
      return f.waitForSignal("go")
    }
    const acmeAdmin = createSteady({ db: owner, tenant: "acme", clock: clock.now })
    const globexAdmin = createSteady({ db: owner, tenant: "globex", clock: clock.now })
    acmeAdmin.defineFlow("rls", body)
    globexAdmin.defineFlow("rls", body)
    const a = await acmeAdmin.start("rls", { t: "acme" }, { key: "same" })
    const g = await globexAdmin.start("rls", { t: "globex" }, { key: "same" })
    await acmeAdmin.tick()
    await globexAdmin.tick()
    await globexAdmin.signal(g.id, "other", 1)
    await globexAdmin.schedule("rls", "0 9 * * *")

    const client = await pool!.connect()
    try {
      await client.query("SET ROLE steady_app")
      // No tenant set: nothing is visible.
      for (const table of TABLES) {
        expect((await client.query("SELECT count(*)::int AS n FROM " + table)).rows[0].n, table).toBe(0)
      }
      await client.query("SELECT set_config('steady.tenant', $1, false)", ["acme"])
      const tenantsOf = async (table: string) =>
        (await client.query<{ tenant: string }>("SELECT DISTINCT tenant FROM " + table)).rows.map((r) => r.tenant)
      expect(await tenantsOf("steady_runs")).toEqual(["acme"])
      expect(await tenantsOf("steady_steps")).toEqual(["acme"])
      expect(await tenantsOf("steady_signals")).toEqual([])
      expect(await tenantsOf("steady_schedules")).toEqual([])
      expect((await client.query("SELECT id FROM steady_runs WHERE id = $1", [g.id])).rows).toEqual([])

      // Writes outside the tenant are refused or touch nothing.
      await expect(
        client.query("INSERT INTO steady_runs (id, tenant, flow, status) VALUES ('forged', 'globex', 'rls', 'pending')"),
      ).rejects.toThrow(/row-level security/)
      expect((await client.query("UPDATE steady_runs SET status = 'cancelled' WHERE id = $1", [g.id])).rowCount).toBe(0)

      // Least privilege: no DELETE on runs, no TRUNCATE, no DDL, cannot switch RLS off.
      await expect(client.query("DELETE FROM steady_runs WHERE id = $1", [a.id])).rejects.toThrow(/permission denied/)
      await expect(client.query("TRUNCATE steady_runs")).rejects.toThrow(/permission denied/)
      await expect(client.query("CREATE TABLE steady_rogue (x integer)")).rejects.toThrow(/permission denied/)
      await expect(client.query("ALTER TABLE steady_runs DISABLE ROW LEVEL SECURITY")).rejects.toThrow(/must be owner/)
      await expect(client.query("DELETE FROM steady_steps")).rejects.toThrow(/permission denied/)
      await expect(client.query("UPDATE steady_steps SET error = 'rewritten'")).rejects.toThrow(/append-only/)

      // The library works unchanged under the role, and even a cross-tenant instance sees one tenant.
      const db = pgAdapter(client)
      const steady = createSteady({ db, tenant: "acme", clock: clock.now })
      steady.defineFlow("rls", body)
      await steady.signal(a.id, "go", "approved")
      expect((await steady.tick()).completed).toBe(1)
      expect(await steady.get(a.id)).toMatchObject({ status: "completed", output: "approved" })
      expect(await steady.get(g.id)).toBeNull()
      await steady.schedule("rls", "0 9 * * *", { key: "acme-daily" })
      expect(await steady.unschedule("acme-daily")).toBe(true)
      const admin = createSteady({ db, tenant: "*", allowCrossTenant: true, clock: clock.now })
      expect((await admin.list()).runs.map((r) => r.tenant)).toEqual(["acme"])
      expect(await admin.get(g.id)).toBeNull()
    } finally {
      await client.query("RESET ROLE").catch(() => {})
      client.release()
    }

    // The append-only trigger binds the owner too.
    await expect(pool!.query("UPDATE steady_steps SET error = 'rewritten'")).rejects.toThrow(/append-only/)
    await expect(pool!.query("DELETE FROM steady_steps")).rejects.toThrow(/append-only/)
    // Owner view: the globex run is untouched.
    expect((await pool!.query("SELECT status FROM steady_runs WHERE id = $1", [g.id])).rows[0].status).toBe("waiting")
  })
})
