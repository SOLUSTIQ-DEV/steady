/**
 * Crash, race and lease scenarios against the in-memory store (Review Focus 1, 2 and 5).
 */
import { describe, expect, it } from "vitest"
import type { FlowContext } from "./core/types.js"
import type { StoreAdapter } from "./store/types.js"
import { deferred, harness } from "./test-utils.js"

describe("Review Focus 1: crash between a step body and its journal write", () => {
  it("re-runs the body on resume and keeps one journal row per step", async () => {
    const { steady, store, clock, peer } = harness()
    const calls = { reserve: 0, charge: 0, email: 0 }
    let crashed = false
    // The first journal write for "charge" dies with the process.
    const crashy: StoreAdapter = {
      ...store,
      async commit(tenant, runId, owner, write) {
        if (!crashed && write.steps?.some((s) => s.name === "charge" && s.status === "completed")) {
          crashed = true
          throw new Error("process killed")
        }
        return store.commit(tenant, runId, owner, write)
      },
    }
    const crashing = peer({ db: crashy, owner: "doomed" })
    const define = (s: typeof steady) =>
      s.defineFlow("checkout", async (f) => {
        await f.step("reserve", () => ++calls.reserve)
        await f.step("charge", () => ++calls.charge)
        await f.step("email", () => ++calls.email)
        return "done"
      })
    const flow = define(crashing)
    define(steady)
    const run = await crashing.start(flow, undefined)

    const first = await crashing.tick({ leaseMs: 30_000 })
    expect(first.errors).toHaveLength(1)
    expect(calls).toEqual({ reserve: 1, charge: 1, email: 0 })
    const stuck = await steady.get(run.id)
    expect(stuck).toMatchObject({ status: "running", leaseOwner: "doomed", cursor: 1 })

    // While the dead runner's lease is valid, nobody else takes the run.
    expect((await steady.tick()).claimed).toBe(0)

    clock.advance(30_001)
    const second = await steady.tick()
    expect(second.completed).toBe(1)
    // At-least-once body: "charge" ran again; "reserve" was replayed from the journal.
    expect(calls).toEqual({ reserve: 1, charge: 2, email: 1 })

    const history = await steady.history(run.id)
    const journal = history!.steps.filter((s) => s.status === "completed")
    expect(journal.map((s) => `${s.seq}:${s.name}`)).toEqual(["0:reserve", "1:charge", "2:email"])
    expect(history!.run).toMatchObject({ status: "completed", cursor: 3, output: "done" })
  })
})

describe("Review Focus 2: two runners and leases", () => {
  it("two tick loops on 100 due runs execute every run exactly once", async () => {
    const { steady, peer } = harness()
    const other = peer()
    const executions = new Map<string, number>()
    const active = new Set<string>()
    let overlaps = 0
    const body = async (f: FlowContext, input: { n: number }) => {
      if (active.has(f.runId)) overlaps += 1
      active.add(f.runId)
      try {
        await f.step("work", async () => {
          executions.set(f.runId, (executions.get(f.runId) ?? 0) + 1)
          await new Promise((r) => setImmediate(r))
          return input.n * 2
        })
        return input.n
      } finally {
        active.delete(f.runId)
      }
    }
    const flow = steady.defineFlow("batch", body)
    other.defineFlow("batch", body)
    const runs = await Promise.all(Array.from({ length: 100 }, (_, n) => steady.start(flow, { n })))

    const [a, b] = await Promise.all([steady.tick({ concurrency: 8 }), other.tick({ concurrency: 8 })])
    expect(a.claimed + b.claimed).toBe(100)
    expect(a.claimed).toBeGreaterThan(0)
    expect(b.claimed).toBeGreaterThan(0)
    expect(a.completed + b.completed).toBe(100)
    expect(overlaps).toBe(0)
    expect(runs.every((r) => executions.get(r.id) === 1)).toBe(true)
    expect((await steady.list({ status: "completed" })).runs).toHaveLength(100)
  })

  it("an expired lease is picked up by another runner, and the old owner is fenced out", async () => {
    const { steady, store, clock } = harness()
    const flow = steady.defineFlow("lease", async (f) => f.step("x", () => "ok"))
    const run = await steady.start(flow, undefined)

    // A runner claims the run and dies.
    const [claimed] = await store.claimDue({
      now: clock.now(),
      limit: 1,
      leaseMs: 30_000,
      owner: "dead",
      tenant: "acme",
      flows: ["lease"],
    })
    expect(claimed?.id).toBe(run.id)
    expect((await steady.tick()).claimed).toBe(0)

    clock.advance(30_001)
    const tick = await steady.tick()
    expect(tick.completed).toBe(1)
    // The dead runner comes back and tries to write: refused.
    const late = await store.commit("acme", run.id, "dead", { now: clock.now(), run: { status: "failed" } })
    expect(late).toBe(false)
    expect((await steady.get(run.id))?.status).toBe("completed")
  })

  it("a slow runner that lost its lease mid-step cannot write; the journal stays single", async () => {
    const { steady, clock, peer } = harness()
    const other = peer()
    const gate = deferred()
    let slowCalls = 0
    const slowBody = steady.defineFlow("slow", async (f) =>
      f.step("work", async () => {
        slowCalls += 1
        if (slowCalls === 1) await gate.promise
        return slowCalls
      }),
    )
    other.defineFlow("slow", slowBody.fn)
    const run = await steady.start(slowBody, undefined)

    const slowTick = steady.tick({ leaseMs: 10_000 })
    // Let runner A claim and enter the body.
    while (slowCalls === 0) await new Promise((r) => setImmediate(r))
    clock.advance(10_001)
    const fast = await other.tick()
    expect(fast.completed).toBe(1)
    gate.resolve()
    const slow = await slowTick
    expect(slow.lost).toBe(1)

    const history = await steady.history(run.id)
    expect(history!.steps.filter((s) => s.status === "completed")).toHaveLength(1)
    expect(history!.run).toMatchObject({ status: "completed", output: 2 })
  })

  it("a run is not executed twice in one tick even if it is immediately due again", async () => {
    const { steady } = harness()
    let calls = 0
    const flow = steady.defineFlow("hot", async (f) => {
      await f.step("x", () => {
        calls += 1
        throw new Error("again")
      }, { retry: { maxAttempts: 10, backoffMs: 0 } })
    })
    await steady.start(flow, undefined)
    const tick = await steady.tick()
    expect(tick.claimed).toBe(1)
    expect(calls).toBe(1)
  })
})

describe("Review Focus 5: concurrent start with the same key", () => {
  it("creates exactly one run and every caller gets it", async () => {
    const { steady, peer } = harness()
    const other = peer()
    const flow = steady.defineFlow("intro-meeting", (f, input: { i: number }) => `${f.runId}:${input.i}`)
    other.defineFlow("intro-meeting", flow.fn)
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        (i % 2 === 0 ? steady : other).start(flow, { i }, { key: "intro:ada@x.com:2026-12-01" }),
      ),
    )
    expect(new Set(results.map((r) => r.id)).size).toBe(1)
    expect(results.filter((r) => r.created)).toHaveLength(1)
    const winner = results.find((r) => r.created)!
    expect(results.every((r) => JSON.stringify(r.input) === JSON.stringify(winner.input))).toBe(true)
    expect((await steady.list({ flow })).runs).toHaveLength(1)
  })
})
