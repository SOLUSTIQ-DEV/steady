/**
 * The store contract: one suite of behaviour tests through the public API, run against every
 * store (memory in unit tests, Postgres in integration tests). Not part of the published entry.
 */
import { randomBytes } from "node:crypto"
import { afterAll, beforeEach, describe, expect, it } from "vitest"
import { isEnvelope } from "../core/envelope.js"
import {
  DecryptionError,
  EncryptionRequiredError,
  FlowDefinitionError,
  LimitExceededError,
  PayloadTooLargeError,
  RunNotFoundError,
  StepFailedError,
  TenantAccessError,
  ValidationError,
} from "../core/errors.js"
import { createFlow } from "../core/flow.js"
import { LIMITS } from "../core/limits.js"
import type { FlowContext } from "../core/types.js"
import { createSteady, internalStore, type Steady } from "../steady.js"
import { deferred, fakeClock, type FakeClock } from "../test-utils.js"
import { ONCE_FLOW, type StoreAdapter } from "./types.js"

export interface ContractTarget {
  store: StoreAdapter
  /** Remove every row. Called before each test. */
  reset(): Promise<void>
  close?(): Promise<void>
}

interface Ctx {
  store: StoreAdapter
  clock: FakeClock
  steady: Steady
  peer(options?: { owner?: string; tenant?: string; db?: StoreAdapter; allowCrossTenant?: boolean }): Steady
}

const big = (bytes: number): string => "x".repeat(bytes)

export function storeContract(label: string, setup: () => Promise<ContractTarget>): void {
  describe(`store contract: ${label}`, () => {
    let target: ContractTarget | null = null
    let ctx: Ctx

    beforeEach(async () => {
      target ??= await setup()
      await target.reset()
      const store = target.store
      const clock = fakeClock()
      ctx = {
        store,
        clock,
        steady: createSteady({ db: store, clock: clock.now, tenant: "acme", owner: "runner-a" }),
        peer: (o = {}) =>
          createSteady({
            db: o.db ?? store,
            clock: clock.now,
            tenant: o.tenant ?? "acme",
            owner: o.owner ?? "runner-b",
            ...(o.allowCrossTenant === undefined ? {} : { allowCrossTenant: o.allowCrossTenant }),
          }),
      }
    })

    afterAll(async () => {
      await target?.close?.()
    })

    it("runs steps, parks on sleep, replays and completes", async () => {
      const { steady, clock } = ctx
      let calls = 0
      const flow = steady.defineFlow("greet", async (f, input: { name: string }) => {
        const a = await f.step("upper", () => {
          calls += 1
          return { at: new Date(0), name: input.name.toUpperCase() }
        })
        await f.sleep("1h")
        const b = await f.step("exclaim", () => `${a.name}!`)
        return { a, b }
      })
      const run = await steady.start(flow, { name: "ada" })
      expect(run).toMatchObject({ status: "pending", created: true, cursor: 0, lastTimeoutAt: {} })
      await steady.tick()
      expect(await steady.get(run.id)).toMatchObject({ status: "sleeping", cursor: 1 })
      clock.advance("1h")
      await steady.tick()
      const done = await steady.get(run.id)
      expect(done).toMatchObject({
        status: "completed",
        cursor: 3,
        output: { a: { at: "1970-01-01T00:00:00.000Z", name: "ADA" }, b: "ADA!" },
      })
      expect(calls).toBe(1)
      const history = await steady.history(run.id)
      expect(history!.steps.map((s) => `${s.seq}:${s.name}:${s.status}`)).toEqual([
        "0:upper:completed",
        "1:$sleep:parked",
        "1:$sleep:completed",
        "2:exclaim:completed",
      ])
    })

    it("retries with backoff, then dead-letters with the error text", async () => {
      const { steady, clock } = ctx
      const flow = steady.defineFlow("flaky", async (f) => {
        await f.step("call", () => {
          throw new Error("boom")
        }, { retry: { maxAttempts: 2, backoffMs: 1000 } })
      })
      const run = await steady.start(flow, undefined)
      await steady.tick()
      expect(await steady.get(run.id)).toMatchObject({ status: "pending", attempts: 1 })
      clock.advance(1000)
      await steady.tick()
      const failed = await steady.get(run.id)
      expect(failed?.status).toBe("failed")
      expect(failed?.error).toContain("boom")
    })

    it("Review Focus 1: a crash between body and journal write re-runs the body and keeps one row", async () => {
      const { steady, store, clock, peer } = ctx
      const calls = { reserve: 0, charge: 0 }
      let crashed = false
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
      const doomed = peer({ db: crashy, owner: "doomed" })
      const body = async (f: FlowContext) => {
        await f.step("reserve", () => ++calls.reserve)
        await f.step("charge", () => ++calls.charge)
        return "done"
      }
      const flow = doomed.defineFlow("checkout", body)
      steady.defineFlow("checkout", body)
      const run = await doomed.start(flow, undefined)
      expect((await doomed.tick({ leaseMs: 30_000 })).errors).toHaveLength(1)
      expect((await steady.tick()).claimed).toBe(0)
      clock.advance(30_001)
      expect((await steady.tick()).completed).toBe(1)
      expect(calls).toEqual({ reserve: 1, charge: 2 })
      const history = await steady.history(run.id)
      expect(history!.steps.filter((s) => s.status === "completed").map((s) => `${s.seq}:${s.name}`)).toEqual([
        "0:reserve",
        "1:charge",
      ])
      expect(history!.run).toMatchObject({ status: "completed", cursor: 2 })
    })

    it("Review Focus 2: two tick loops on 100 due runs execute every run exactly once", async () => {
      const { steady, peer } = ctx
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
      expect(a.errors).toEqual([])
      expect(b.errors).toEqual([])
      expect(a.claimed + b.claimed).toBe(100)
      expect(a.claimed).toBeGreaterThan(0)
      expect(b.claimed).toBeGreaterThan(0)
      expect(overlaps).toBe(0)
      expect(runs.every((r) => executions.get(r.id) === 1)).toBe(true)
      expect((await steady.list({ status: "completed" })).runs).toHaveLength(100)
    })

    it("Review Focus 2: an expired lease is picked up by another runner and the old owner is fenced out", async () => {
      const { steady, store, clock } = ctx
      const flow = steady.defineFlow("lease", async (f) => f.step("x", () => "ok"))
      const run = await steady.start(flow, undefined)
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
      expect((await steady.tick()).completed).toBe(1)
      expect(await store.commit("acme", run.id, "dead", { now: clock.now(), run: { status: "failed" } })).toBe(false)
      expect(await store.heartbeat("acme", run.id, "dead", new Date(clock.now().getTime() + 60_000), clock.now())).toBe(false)
      expect((await steady.get(run.id))?.status).toBe("completed")
    })

    it("lease integrity: the owner's own write after its lease expired is refused", async () => {
      const { steady, store, clock } = ctx
      steady.defineFlow("expire", async () => "x")
      const run = await steady.start("expire", undefined)
      await store.claimDue({ now: clock.now(), limit: 1, leaseMs: 10_000, owner: "slow", tenant: "acme", flows: ["expire"] })
      const live = await store.commit("acme", run.id, "slow", { now: clock.now() })
      expect(live).toBe(true)
      clock.advance(10_000)
      expect(await store.commit("acme", run.id, "slow", { now: clock.now(), run: { status: "completed" } })).toBe(false)
      expect(await store.heartbeat("acme", run.id, "slow", new Date(clock.now().getTime() + 10_000), clock.now())).toBe(false)
      // A write for another tenant's id is refused too.
      expect(await store.commit("globex", run.id, "slow", { now: clock.now() })).toBe(false)
    })

    it("a slow runner that lost its lease mid-step cannot write; the journal stays single", async () => {
      const { steady, clock, peer } = ctx
      const other = peer()
      const gate = deferred()
      let calls = 0
      const flow = steady.defineFlow("slow", async (f) =>
        f.step("work", async () => {
          calls += 1
          if (calls === 1) await gate.promise
          return calls
        }),
      )
      other.defineFlow("slow", flow.fn)
      const run = await steady.start(flow, undefined)
      const slowTick = steady.tick({ leaseMs: 10_000 })
      while (calls === 0) await new Promise((r) => setTimeout(r, 1))
      clock.advance(10_001)
      expect((await other.tick()).completed).toBe(1)
      gate.resolve()
      expect((await slowTick).lost).toBe(1)
      const history = await steady.history(run.id)
      expect(history!.steps.filter((s) => s.status === "completed")).toHaveLength(1)
      expect(history!.run).toMatchObject({ status: "completed", output: 2 })
    })

    it("Review Focus 5: concurrent starts with one key create one run; the existing run is returned untouched", async () => {
      const { steady, peer, clock } = ctx
      const other = peer()
      const flow = steady.defineFlow("intro-meeting", (f, input: { i: number }) => input.i)
      other.defineFlow("intro-meeting", flow.fn)
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) => (i % 2 === 0 ? steady : other).start(flow, { i }, { key: "intro:ada:2026-12-01" })),
      )
      expect(new Set(results.map((r) => r.id)).size).toBe(1)
      expect(results.filter((r) => r.created)).toHaveLength(1)
      const winner = results.find((r) => r.created)!
      expect(results.every((r) => JSON.stringify(r.input) === JSON.stringify(winner.input))).toBe(true)
      clock.advance("1m")
      const again = await steady.start(flow, { i: 999 }, { key: "intro:ada:2026-12-01" })
      expect(again).toMatchObject({ id: winner.id, created: false, input: winner.input })
      expect(again.updatedAt.getTime()).toBe(winner.updatedAt.getTime())
      expect((await steady.list({ flow })).runs).toHaveLength(1)
    })

    describe("signals", () => {
      it("buffers a signal sent before the wait and delivers duplicates in order", async () => {
        const { steady } = ctx
        const flow = steady.defineFlow("taps", async (f) => [await f.waitForSignal("tap"), await f.waitForSignal("tap")])
        const run = await steady.start(flow, undefined, { key: "t" })
        await steady.signal(run.id, "tap", 1)
        await steady.signal({ flow, key: "t" }, "tap", 2)
        await steady.tick()
        expect((await steady.get(run.id))?.output).toEqual([1, 2])
        const history = await steady.history(run.id)
        expect(history!.signals.map((s) => [s.payload, s.late, s.consumedAt !== null])).toEqual([
          [1, false, true],
          [2, false, true],
        ])
      })

      it("wakes a waiting run", async () => {
        const { steady } = ctx
        const flow = steady.defineFlow("approve", async (f) => f.waitForSignal<{ ok: boolean }>("approved"))
        const run = await steady.start(flow, undefined)
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "waiting", waitingSignal: "approved", wakeAt: null })
        const sent = await steady.signal(run.id, "approved", { ok: true })
        expect(sent.woke).toBe(true)
        await steady.tick()
        expect((await steady.get(run.id))?.output).toEqual({ ok: true })
      })

      it("Review Focus 3: a signal after the timeout resumes with null and stays unconsumed, late and visible", async () => {
        const { steady, clock } = ctx
        const flow = steady.defineFlow("late", async (f) => {
          const joined = await f.waitForSignal("joined", { timeout: "20m" })
          const approved = await f.waitForSignal("approved")
          return { joined, approved }
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance("25m") // the runner was down past the deadline
        await steady.signal(run.id, "joined", { at: "late" })
        await steady.tick()
        const history = await steady.history(run.id)
        expect(history!.run).toMatchObject({ status: "waiting", waitingSignal: "approved" })
        expect(history!.run.lastTimeoutAt).toEqual({ joined: "2026-01-05T09:20:00.000Z" })
        expect(history!.signals).toHaveLength(1)
        expect(history!.signals[0]).toMatchObject({ name: "joined", payload: { at: "late" }, consumedAt: null, late: true })
        await steady.signal(run.id, "approved", "yes")
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { joined: null, approved: "yes" } })
      })

      const intro = (s: Steady, acceptLate: boolean) =>
        s.defineFlow("intro", async (f) => {
          const joined = await f.waitForSignal("joined", { timeout: "20m" })
          if (joined) return { first: joined }
          await f.step("mark-no-show", () => "no-show")
          await f.sleep("2d")
          await f.step("reinvite", () => "sent")
          const again = await f.waitForSignal("joined", { timeout: "20m", acceptLate })
          return { first: null, again }
        })

      it("late-signal rule: a day-1 late join does not answer the day-3 wait", async () => {
        const { steady, clock } = ctx
        const flow = intro(steady, false)
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance("20m")
        await steady.tick() // times out, sleeps 2d
        expect(await steady.get(run.id)).toMatchObject({ status: "sleeping" })
        clock.advance("2h")
        const day1 = await steady.signal(run.id, "joined", { day: 1 })
        expect(day1.woke).toBe(false)
        clock.advance("2d")
        await steady.tick() // re-invites and waits: the day-1 join must not answer
        expect(await steady.get(run.id)).toMatchObject({ status: "waiting", waitingSignal: "joined", lastTimeoutAt: {} })
        clock.advance("5m")
        const day3 = await steady.signal(run.id, "joined", { day: 3 })
        expect(day3.woke).toBe(true)
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { first: null, again: { day: 3 } } })
        const signals = (await steady.history(run.id))!.signals
        expect(signals.map((s) => [s.payload, s.late, s.consumedAt !== null])).toEqual([
          [{ day: 1 }, true, false],
          [{ day: 3 }, false, true],
        ])
      })

      it("late-signal rule: a join that lands after the deadline while the runner is down is late too", async () => {
        const { steady, clock } = ctx
        const flow = intro(steady, false)
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance("30m")
        await steady.signal(run.id, "joined", { day: 1 }) // after the deadline, before the timeout is recorded
        await steady.tick()
        clock.advance("2d")
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "waiting" })
        clock.advance("20m")
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { first: null, again: null } })
        const signals = (await steady.history(run.id))!.signals
        expect(signals).toHaveLength(1)
        expect(signals[0]).toMatchObject({ late: true, consumedAt: null })
      })

      it("late-signal rule: a signal stamped before the deadline but stored after the runner's read is late, and never answers the next wait", async () => {
        const { store, clock, peer } = ctx
        const deadline = clock.now().getTime() + 20 * 60_000
        let race = false
        // The sender computed `now` just before the deadline; its insert lands after the runner
        // found no signal (and before the timeout is recorded).
        const racy: StoreAdapter = {
          ...store,
          async findSignal(tenant, runId, name, options) {
            const found = await store.findSignal(tenant, runId, name, options)
            if (race) {
              race = false
              await store.addSignal({ id: "sig-race", tenant, runId, name, payload: { at: "before deadline" }, now: new Date(deadline - 1000) })
            }
            return found
          },
        }
        const runner = peer({ db: racy })
        let second: unknown = "unset"
        const flow = runner.defineFlow("wait-twice", async (f) => {
          const first = await f.waitForSignal("joined", { timeout: "20m" })
          if (first !== null) return { first }
          await f.sleep("2d")
          second = await f.waitForSignal("joined", { timeout: "20m" })
          return { first, second }
        })
        const run = await runner.start(flow, undefined)
        await runner.tick()
        clock.advance(20 * 60_000 + 1000)
        race = true
        await runner.tick() // finds nothing, the stamped signal lands, the wait times out
        expect(race).toBe(false)
        clock.advance("3d")
        await runner.tick() // the second wait arms; the stale signal must not answer it
        expect(await runner.get(run.id)).toMatchObject({ status: "waiting", waitingSignal: "joined" })
        clock.advance("21m")
        await runner.tick()
        expect(second).toBeNull()
        expect(await runner.get(run.id)).toMatchObject({ status: "completed", output: { first: null, second: null } })
        const signals = (await runner.history(run.id))!.signals
        expect(signals).toEqual([expect.objectContaining({ id: "sig-race", late: true, consumedAt: null })])
      })

      it("late-signal rule: a wait with acceptLate takes the late signal", async () => {
        const { steady, clock } = ctx
        const flow = intro(steady, true)
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance("21m")
        await steady.tick()
        clock.advance("1h")
        await steady.signal(run.id, "joined", { day: 1 })
        clock.advance("2d")
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { first: null, again: { day: 1 } } })
        const signals = (await steady.history(run.id))!.signals
        expect(signals[0]).toMatchObject({ late: true })
        expect(signals[0]!.consumedAt).not.toBeNull()
      })

      it("throws RunNotFoundError for an unknown target", async () => {
        const { steady } = ctx
        steady.defineFlow("f", async () => {})
        await expect(steady.signal("missing", "x")).rejects.toBeInstanceOf(RunNotFoundError)
        await expect(steady.signal({ flow: "f", key: "k" }, "x")).rejects.toBeInstanceOf(RunNotFoundError)
        await expect(
          ctx.store.addSignal({ id: "s1", tenant: "acme", runId: "missing", name: "x", payload: 1, now: ctx.clock.now() }),
        ).rejects.toBeInstanceOf(RunNotFoundError)
      })
    })

    it("once(key) persists as a $once row: true for one run per tenant, replayed, never listed", async () => {
      const { steady, store, clock, peer } = ctx
      const body = async (f: FlowContext, day: string) => {
        const first = await f.once(`report:${day}`)
        await f.sleep("1m")
        const again = await f.once(`report:${day}`)
        return { first, again }
      }
      const flow = steady.defineFlow("report", body)
      const a = await steady.start(flow, "2026-12-01")
      const b = await steady.start(flow, "2026-12-01")
      await steady.tick()
      clock.advance("1m")
      await steady.tick()
      // Both runs are due at the same instant; whichever ran first holds the key.
      const outputs = [(await steady.get(a.id))?.output, (await steady.get(b.id))?.output]
      const winner = outputs[0] && (outputs[0] as { first: boolean }).first ? a : b
      const loser = winner === a ? b : a
      expect(outputs).toEqual(
        expect.arrayContaining([
          { first: true, again: true },
          { first: false, again: false },
        ]),
      )
      expect((await steady.list()).runs).toHaveLength(2)
      expect(await store.findRunByKey("acme", ONCE_FLOW, "report:2026-12-01")).toBeNull()
      expect(await store.claimOnce("acme", "report:2026-12-01", winner.id, clock.now())).toBe(true)
      expect(await store.claimOnce("acme", "report:2026-12-01", loser.id, clock.now())).toBe(false)

      const globex = peer({ tenant: "globex", owner: "runner-g" })
      globex.defineFlow("report", body)
      const c = await globex.start("report", "2026-12-01")
      await globex.tick()
      clock.advance("1m")
      await globex.tick()
      expect((await globex.get(c.id))?.output).toEqual({ first: true, again: true })
    })

    it("tenant isolation: an instance never reads, signals, claims or changes another tenant's runs", async () => {
      const { steady, store, peer } = ctx
      const globex = peer({ tenant: "globex", owner: "runner-g" })
      const body = async (f: FlowContext) => f.waitForSignal("go")
      steady.defineFlow("iso", body)
      globex.defineFlow("iso", body)
      const mine = await steady.start("iso", undefined, { key: "same" })
      const theirs = await globex.start("iso", undefined, { key: "same" })
      expect(mine.id).not.toBe(theirs.id)

      expect(await steady.get(theirs.id)).toBeNull()
      expect(await steady.history(theirs.id)).toBeNull()
      expect(await steady.cancel(theirs.id)).toBeNull()
      expect(await steady.retryNow(theirs.id)).toBeNull()
      await expect(steady.signal(theirs.id, "go")).rejects.toBeInstanceOf(RunNotFoundError)
      expect((await steady.list()).runs.map((r) => r.id)).toEqual([mine.id])
      await expect(steady.list({ tenant: "globex" })).rejects.toBeInstanceOf(TenantAccessError)
      await expect(steady.list({ tenant: null })).rejects.toBeInstanceOf(TenantAccessError)
      await expect(steady.start("iso", undefined, { tenant: "globex" })).rejects.toBeInstanceOf(TenantAccessError)
      await expect(steady.signal({ flow: "iso", key: "same", tenant: "globex" }, "go")).rejects.toBeInstanceOf(TenantAccessError)
      await expect(steady.tick({ tenant: null })).rejects.toBeInstanceOf(TenantAccessError)

      // The store layer filters too.
      expect(await store.getRun("acme", theirs.id)).toBeNull()
      expect(await store.listSteps("acme", theirs.id)).toEqual([])
      expect(await store.listSignals("acme", theirs.id)).toEqual([])
      expect(await store.findSignal("acme", theirs.id, "go")).toBeNull()
      expect(await store.updateRun("acme", theirs.id, ["pending"], { now: ctx.clock.now(), status: "cancelled" })).toBeNull()
      await expect(
        store.addSignal({ id: "x-tenant", tenant: "acme", runId: theirs.id, name: "go", payload: 1, now: ctx.clock.now() }),
      ).rejects.toBeInstanceOf(RunNotFoundError)

      const tick = await steady.tick()
      expect(tick.runs.map((r) => r.runId)).toEqual([mine.id])
      expect((await globex.get(theirs.id))?.status).toBe("pending")

      // Cross-tenant access needs tenant "*" and allowCrossTenant.
      expect(() => peer({ tenant: "*" })).toThrow(TenantAccessError)
      const admin = peer({ tenant: "*", allowCrossTenant: true, owner: "admin" })
      admin.defineFlow("iso", body)
      expect((await admin.list()).runs.map((r) => r.tenant).sort()).toEqual(["acme", "globex"])
      expect((await admin.list({ tenant: "globex" })).runs.map((r) => r.id)).toEqual([theirs.id])
      expect((await admin.get(theirs.id))?.tenant).toBe("globex")
      await expect(admin.start("iso", undefined)).rejects.toBeInstanceOf(TenantAccessError)
      await admin.signal({ flow: "iso", key: "same", tenant: "globex" }, "go", "from-admin")
      await admin.tick()
      expect((await globex.get(theirs.id))?.output).toBe("from-admin")
    })

    describe("payload limits", () => {
      it("rejects an oversize input, signal and log line before anything is stored", async () => {
        const { steady, store, clock } = ctx
        steady.defineFlow("sized", async (f) => f.waitForSignal("s"))
        await expect(steady.start("sized", big(LIMITS.inputBytes))).rejects.toBeInstanceOf(PayloadTooLargeError)
        expect((await steady.list()).runs).toHaveLength(0)
        // The store refuses it too, whoever calls it.
        await expect(
          store.createRun({ id: "direct", tenant: "acme", flow: "sized", key: null, input: big(LIMITS.inputBytes), wakeAt: null, scheduleId: null, now: clock.now() }),
        ).rejects.toBeInstanceOf(PayloadTooLargeError)
        const run = await steady.start("sized", big(LIMITS.inputBytes - 100))
        await expect(steady.signal(run.id, "s", big(LIMITS.signalBytes))).rejects.toBeInstanceOf(PayloadTooLargeError)
        await expect(
          store.addSignal({ id: "big", tenant: "acme", runId: run.id, name: "s", payload: big(LIMITS.signalBytes), now: clock.now() }),
        ).rejects.toBeInstanceOf(PayloadTooLargeError)
        expect((await steady.history(run.id))!.signals).toHaveLength(0)
        await expect(steady.schedule("sized", "0 9 * * *", { input: big(LIMITS.inputBytes) })).rejects.toBeInstanceOf(
          PayloadTooLargeError,
        )
      })

      it("a step result over 64 KB fails the step without retry and is never stored; 64 KB fits", async () => {
        const { steady } = ctx
        let attempts = 0
        const flow = steady.defineFlow("results", async (f) => {
          const fits = await f.step("fits", () => big(LIMITS.resultBytes - 2))
          try {
            await f.step("too-big", () => {
              attempts += 1
              return big(LIMITS.resultBytes)
            })
          } catch (error) {
            return { fits: fits.length, error: error instanceof StepFailedError, cause: (error as Error).message }
          }
          return null
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        const done = await steady.get(run.id)
        expect(done?.status).toBe("completed")
        expect(done?.output).toMatchObject({ fits: LIMITS.resultBytes - 2, error: true })
        expect(attempts).toBe(1)
        const history = await steady.history(run.id)
        const row = history!.steps.find((s) => s.name === "too-big")
        expect(row).toMatchObject({ status: "failed", result: null })
        expect(row?.error).toContain("over the limit")
      })

      it("a log line over 1 KB fails the run with PayloadTooLargeError", async () => {
        const { steady } = ctx
        const flow = steady.defineFlow("chatty", async (f) => {
          await f.log(big(LIMITS.logBytes + 1))
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        const failed = await steady.get(run.id)
        expect(failed?.status).toBe("failed")
        expect(failed?.error).toContain("Log message")
        expect((await steady.history(run.id))!.steps.filter((s) => s.status === "log")).toHaveLength(0)
      })
    })

    it("schedules: a 3-hour outage fires once on recovery, and racing runners start one run", async () => {
      const { steady, clock, peer } = ctx
      const other = peer()
      const body = async () => "tick"
      steady.defineFlow("quarter", body)
      other.defineFlow("quarter", body)
      const schedule = await steady.schedule("quarter", "*/15 * * * *")
      expect(schedule.nextAt.toISOString()).toBe("2026-01-05T09:15:00.000Z")
      clock.advance("3h")
      const [a, b] = await Promise.all([steady.tick(), other.tick()])
      expect(a.scheduled + b.scheduled).toBe(1)
      expect((await steady.list({ flow: "quarter" })).runs).toHaveLength(1)
      const after = (await internalStore(steady).getSchedule("acme", "quarter"))!
      expect(after.nextAt.toISOString()).toBe("2026-01-05T12:15:00.000Z")
      expect(await internalStore(steady).listSchedules("acme")).toHaveLength(1)
      expect(await steady.unschedule("quarter")).toBe(true)
      expect(await steady.unschedule("quarter")).toBe(false)
    })

    describe("operations", () => {
      it("history: a timeline with timing, parks, retries, logs and late signals; values summarized to 8 KB", async () => {
        const { steady, clock } = ctx
        let flakyCalls = 0
        const flow = steady.defineFlow("timeline", async (f) => {
          await f.step("fetch", () => {
            clock.advance(250)
            return big(10_000)
          })
          await f.log("fetched")
          const joined = await f.waitForSignal("joined", { timeout: "20m" })
          await f.step("flaky", () => {
            flakyCalls += 1
            if (flakyCalls === 1) throw new Error("once")
            return "ok"
          }, { retry: { maxAttempts: 2, backoffMs: 1000 } })
          await f.sleep("1h")
          return joined
        })
        const run = await steady.start(flow, undefined)
        const t0 = clock.now().getTime()
        await steady.tick()
        clock.advance("25m")
        await steady.signal(run.id, "joined", { late: true })
        await steady.tick() // timeout, then the first flaky attempt fails
        clock.advance(1000)
        await steady.tick() // flaky succeeds, sleep parks
        clock.advance("1h")
        await steady.tick()
        const history = (await steady.history(run.id))!
        expect(history.run.status).toBe("completed")
        const { timeline } = history
        const times = timeline.map((e) => e.at.getTime())
        expect(times).toEqual([...times].sort((a, b) => a - b))

        const fetch = timeline.find((e) => e.kind === "step" && e.name === "fetch")
        expect(fetch).toMatchObject({ op: "step", status: "completed", attempt: 1, durationMs: 250, seq: 0 })
        expect(fetch?.kind === "step" && fetch.result).toMatchObject({ $truncated: true, bytes: 10_002 })
        expect(Buffer.byteLength(JSON.stringify(fetch?.kind === "step" ? fetch.result : null))).toBeLessThanOrEqual(LIMITS.summaryBytes)
        // The stored step result is whole; only the timeline summarizes it.
        expect(history.steps.find((s) => s.name === "fetch")?.result).toBe(big(10_000))

        expect(timeline.find((e) => e.kind === "log")).toMatchObject({ message: "fetched", seq: 1 })
        expect(timeline.find((e) => e.kind === "park" && e.reason === "signal")).toMatchObject({
          signal: "joined",
          until: new Date(t0 + 250 + 20 * 60_000),
        })
        expect(timeline.find((e) => e.kind === "step" && e.op === "wait")).toMatchObject({
          name: "joined",
          status: "completed",
          result: { timedOut: true },
        })
        const flaky = timeline.filter((e) => e.kind === "step" && e.name === "flaky")
        expect(flaky.map((e) => e.kind === "step" && [e.status, e.attempt, e.error])).toEqual([
          ["retrying", 1, "Error: once"],
          ["completed", 2, null],
        ])
        expect(timeline.find((e) => e.kind === "park" && e.reason === "sleep")).toMatchObject({ until: expect.any(Date) })
        expect(timeline.find((e) => e.kind === "step" && e.op === "sleep")).toMatchObject({ status: "completed" })
        expect(timeline.find((e) => e.kind === "signal")).toMatchObject({
          name: "joined",
          payload: { late: true },
          late: true,
          consumedAt: null,
        })
      })

      it("list pages newest first with a keyset cursor, including runs created at the same instant", async () => {
        const { steady, clock } = ctx
        const flow = steady.defineFlow("paged", async (f, input: { i: number }) => f.waitForSignal(input.i >= 0 ? "never" : "other"))
        const created: string[] = []
        for (let i = 0; i < 4; i++) {
          created.push((await steady.start(flow, { i })).id)
          clock.advance(1000)
        }
        for (let i = 4; i < 7; i++) created.push((await steady.start(flow, { i })).id) // same instant
        const all = (await steady.list({ flow })).runs.map((r) => r.id)
        expect(all).toHaveLength(7)
        expect(new Set(all)).toEqual(new Set(created))
        const seen: string[] = []
        let cursor: string | undefined
        let pages = 0
        do {
          const page = await steady.list({ flow, limit: 3, ...(cursor === undefined ? {} : { cursor }) })
          pages += 1
          expect(page.runs.length).toBeLessThanOrEqual(3)
          seen.push(...page.runs.map((r) => r.id))
          cursor = page.nextCursor ?? undefined
        } while (cursor !== undefined)
        expect(pages).toBe(3)
        expect(seen).toEqual(all)
        // The last page of an exact multiple has no cursor.
        const exact = await steady.list({ flow, limit: 7 })
        expect(exact).toMatchObject({ nextCursor: null })
        // Filters combine with paging.
        await steady.tick()
        const waiting = await steady.list({ flow, status: "waiting", limit: 5 })
        expect(waiting.runs).toHaveLength(5)
        expect(waiting.nextCursor).not.toBeNull()
        await expect(steady.list({ cursor: "not-a-cursor" })).rejects.toBeInstanceOf(ValidationError)
        await expect(steady.list({ limit: 0 })).rejects.toBeInstanceOf(ValidationError)
      })

      it("cancel: pending and parked runs stop at once; a running run stops at its next write", async () => {
        const { steady, clock } = ctx
        const events: string[] = []
        const flow = steady.defineFlow("cancellable", async (f, mode: string) => {
          if (mode === "sleep") await f.sleep("1h")
          if (mode === "wait") await f.waitForSignal("go")
          if (mode === "running") {
            await f.step("work", async () => {
              await steady.cancel(f.runId)
              events.push("body finished")
              return 1
            })
            await f.step("never", () => events.push("never"))
          }
          return mode
        })
        const pending = await steady.start(flow, "pending", { delay: "1d" })
        const sleeping = await steady.start(flow, "sleep")
        const waiting = await steady.start(flow, "wait")
        await steady.tick()
        expect((await steady.get(sleeping.id))?.status).toBe("sleeping")
        expect((await steady.get(waiting.id))?.status).toBe("waiting")
        for (const run of [pending, sleeping, waiting]) {
          expect(await steady.cancel(run.id)).toMatchObject({ status: "cancelled", wakeAt: null, waitingSignal: null })
        }
        clock.advance("2d")
        expect((await steady.tick()).claimed).toBe(0)

        const running = await steady.start(flow, "running")
        const tick = await steady.tick()
        expect(tick).toMatchObject({ claimed: 1, cancelled: 1, completed: 0, lost: 0 })
        expect(events).toEqual(["body finished"])
        const history = (await steady.history(running.id))!
        expect(history.run).toMatchObject({ status: "cancelled", leaseOwner: null })
        expect(history.steps).toHaveLength(0)
        // A finished run cannot be cancelled.
        expect(await steady.cancel(running.id)).toBeNull()
        await expect(steady.signal(waiting.id, "go")).resolves.toMatchObject({ woke: false })
        expect((await steady.tick()).claimed).toBe(0)
      })

      it("retryNow re-queues a dead-letter run at the failed step with attempts reset", async () => {
        const { steady, clock } = ctx
        let healthy = false
        const calls = { before: 0, call: 0 }
        const flow = steady.defineFlow("dead-letter", async (f) => {
          await f.step("before", () => ++calls.before)
          return f.step("call", () => {
            calls.call += 1
            if (!healthy) throw new Error("down")
            return "up"
          }, { retry: { maxAttempts: 2, backoffMs: 1000 } })
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance(1000)
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "failed", cursor: 2 })
        expect(await steady.retryNow("missing-run")).toBeNull()
        healthy = true
        expect(await steady.retryNow(run.id)).toMatchObject({ status: "pending", cursor: 1, attempts: 0, error: null, completedAt: null })
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: "up", cursor: 2 })
        expect(calls).toEqual({ before: 1, call: 3 })
        const attempts = (await steady.history(run.id))!.steps.filter((s) => s.name === "call").map((s) => `${s.status}#${s.attempt}`)
        expect(attempts).toEqual(["retrying#1", "failed#2", "completed#1"])
        expect(await steady.retryNow(run.id)).toBeNull()
      })

      it("tick sweeps expired leases, reports the count, and leaves live leases alone", async () => {
        const { steady, store, clock } = ctx
        const flow = steady.defineFlow("swept", async (f) => f.step("x", () => "ok"))
        const dead = await steady.start(flow, undefined)
        await store.claimDue({ now: clock.now(), limit: 1, leaseMs: 1000, owner: "dead", tenant: "acme", flows: ["swept"] })
        clock.advance(500)
        const live = await steady.start(flow, undefined)
        await store.claimDue({ now: clock.now(), limit: 1, leaseMs: 60_000, owner: "alive", tenant: "acme", flows: ["swept"] })
        clock.advance(501)
        const tick = await steady.tick()
        expect(tick).toMatchObject({ swept: 1, claimed: 1, completed: 1 })
        expect((await steady.get(dead.id))?.status).toBe("completed")
        expect(await steady.get(live.id)).toMatchObject({ status: "running", leaseOwner: "alive" })
        expect(await store.sweepExpired({ now: clock.now(), tenant: "globex", flows: ["swept"] })).toBe(0)
      })
    })

    describe("security", () => {
      it("lease integrity: a stale runner's late commit is rejected", async () => {
        const { steady, store, clock } = ctx
        steady.defineFlow("stale", async (f) => f.step("x", () => "fresh"))
        const run = await steady.start("stale", undefined)
        const claim = (owner: string, leaseMs: number) =>
          store.claimDue({ now: clock.now(), limit: 1, leaseMs, owner, tenant: "acme", flows: ["stale"] })
        expect((await claim("stale-runner", 10_000))[0]?.leaseOwner).toBe("stale-runner")
        clock.advance(10_001)
        expect((await claim("new-runner", 60_000))[0]?.id).toBe(run.id)
        const write = (result: string) => ({
          now: clock.now(),
          expectCursor: 0,
          steps: [{ seq: 0, name: "x", attempt: 1, status: "completed" as const, startedAt: clock.now(), finishedAt: clock.now(), result, error: null }],
          run: { cursor: 1, attempts: 0 },
        })
        // The stale runner finished its step body late: its write is refused, whatever it carries.
        expect(await store.commit("acme", run.id, "stale-runner", write("stale"))).toBe(false)
        expect(await store.heartbeat("acme", run.id, "stale-runner", new Date(clock.now().getTime() + 60_000), clock.now())).toBe(false)
        expect(await store.commit("acme", run.id, "new-runner", write("fresh"))).toBe(true)
        expect((await store.listSteps("acme", run.id)).map((s) => s.result)).toEqual(["fresh"])
        expect(await store.getRun("acme", run.id)).toMatchObject({ leaseOwner: "new-runner", cursor: 1 })
      })

      it("registry and validation: bad or unregistered names are refused before any store call", async () => {
        const { store, clock } = ctx
        let calls = 0
        const counting = new Proxy(store, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver) as unknown
            if (typeof value !== "function") return value
            return (...args: unknown[]) => {
              calls += 1
              return (value as (...a: unknown[]) => unknown).apply(target, args)
            }
          },
        })
        const s = createSteady({ db: counting, tenant: "acme", clock: clock.now })
        s.defineFlow("known", async () => "ok")
        const rogue = createFlow("rogue", async () => "never registered")
        const refused: Array<[Promise<unknown>, new (...args: never[]) => Error]> = [
          [s.start("unknown", {}), FlowDefinitionError],
          [s.start(rogue, undefined), FlowDefinitionError],
          [s.schedule("unknown", "* * * * *"), FlowDefinitionError],
          [s.signal({ flow: "unknown", key: "k" }, "go"), FlowDefinitionError],
          [s.start("Bad Name!", {}), ValidationError],
          [s.start("known", {}, { key: "k".repeat(201) }), ValidationError],
          [s.start("known", {}, { key: "" }), ValidationError],
          [s.signal("run-id", "Bad Signal"), ValidationError],
          [s.signal("r".repeat(201), "go"), ValidationError],
          [s.signal({ flow: "known", key: "k".repeat(201) }, "go"), ValidationError],
          [s.schedule("known", "* * * * *", { key: "k".repeat(201) }), ValidationError],
          [s.get(""), ValidationError],
          [s.cancel(42 as unknown as string), ValidationError],
        ]
        for (const [promise, ErrorClass] of refused) await expect(promise).rejects.toBeInstanceOf(ErrorClass)
        expect(calls).toBe(0)
        // A valid call does reach the store.
        await s.start("known", {})
        expect(calls).toBeGreaterThan(0)
      })

      it("buffered signals: past 1,000 unconsumed signals the next one is refused and nothing is stored", async () => {
        const { steady } = ctx
        steady.defineFlow("flood", async (f) => f.waitForSignal("go"))
        const run = await steady.start("flood", undefined, { delay: "1d" })
        for (let i = 0; i < LIMITS.maxBufferedSignals; i++) await steady.signal(run.id, "noise", i)
        await expect(steady.signal(run.id, "go")).rejects.toBeInstanceOf(LimitExceededError)
        const signals = (await steady.history(run.id))!.signals
        expect(signals).toHaveLength(LIMITS.maxBufferedSignals)
        expect(signals.some((s) => s.name === "go")).toBe(false)
        // About 1,000 round trips in a row: more than the default 5 s on a slow Postgres.
      }, 30_000)

      it("redaction: secrets never reach the store, and the flow sees the redacted value", async () => {
        const { steady, store } = ctx
        const flow = steady.defineFlow("secrets", async (f, input: { user: string; password: string }) => {
          const session = await f.step("login", () => ({ user: input.user, accessToken: "tok-123", nested: [{ apiKey: "k-456", n: 1 }] }))
          await f.log("calling with Authorization: Bearer abc.def and secret=s3cr3t")
          const approval = await f.waitForSignal<{ by: string; secret: string }>("approved")
          const failure = await f
            .step("call", () => {
              throw new Error("upstream said password=hunter2")
            }, { retry: { maxAttempts: 1 } })
            .catch((error: Error) => error.message)
          return { session, approval, saw: input.password, failure }
        })
        const run = await steady.start(flow, { user: "ada", password: "p@ss-word" })
        await steady.tick()
        await steady.signal(run.id, "approved", { by: "grace", secret: "launch-code" })
        await steady.tick()
        const done = await steady.get(run.id)
        expect(done).toMatchObject({
          status: "completed",
          input: { user: "ada", password: "[redacted]" },
          output: {
            session: { user: "ada", accessToken: "[redacted]", nested: [{ apiKey: "[redacted]", n: 1 }] },
            approval: { by: "grace", secret: "[redacted]" },
            saw: "[redacted]",
          },
        })
        const raw = JSON.stringify([
          await store.getRun("acme", run.id),
          await store.listSteps("acme", run.id),
          await store.listSignals("acme", run.id),
        ])
        for (const secret of ["p@ss-word", "tok-123", "k-456", "abc.def", "s3cr3t", "launch-code", "hunter2"]) {
          expect(raw, secret).not.toContain(secret)
        }
        expect(raw).toContain("password=[redacted]")
      })

      it("errors are stored as name and a capped message, never a stack", async () => {
        const { steady } = ctx
        class QuotaError extends Error {
          override name = "QuotaError"
        }
        const flow = steady.defineFlow("noisy-error", async (f) => {
          await f.step("x", () => {
            throw new QuotaError("q".repeat(5_000))
          }, { retry: { maxAttempts: 1 } })
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        const failed = (await steady.history(run.id))!
        const stepError = failed.steps.find((s) => s.name === "x")!.error!
        for (const text of [failed.run.error!, stepError]) {
          expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMITS.errorBytes)
          expect(text).toMatch(/\[truncated \d+ bytes\]$/)
          expect(text).not.toMatch(/\n\s+at /)
        }
        expect(stepError.startsWith("QuotaError: qqq")).toBe(true)
        expect(failed.run.error!.startsWith("StepFailedError: ")).toBe(true)
      })

      it("encryption at rest: ciphertext in the store, plaintext through the API, a wrong key fails clearly", async () => {
        const { store, clock } = ctx
        const key = randomBytes(32).toString("base64")
        const enc = createSteady({ db: store, tenant: "acme", clock: clock.now, owner: "enc", encryption: { key } })
        const flow = enc.defineFlow("vault", async (f, input: { iban: string }) => {
          const account = await f.step("lookup", () => ({ balance: 1234, iban: input.iban }))
          await f.log("checked PRIVATE-LOG")
          const note = await f.waitForSignal<{ note: string }>("go")
          return { account, note }
        })
        await enc.schedule(flow, "0 9 * * *", { input: { iban: "SCHEDULED-IBAN" }, key: "vault-daily" })
        const run = await enc.start(flow, { iban: "TR00-SECRET-IBAN" })
        const twin = await enc.start(flow, { iban: "TR00-SECRET-IBAN" })
        await enc.tick()
        await enc.signal(run.id, "go", { note: "PRIVATE-NOTE" })
        await enc.tick()

        expect(await enc.get(run.id)).toMatchObject({
          status: "completed",
          input: { iban: "TR00-SECRET-IBAN" },
          output: { account: { balance: 1234, iban: "TR00-SECRET-IBAN" }, note: { note: "PRIVATE-NOTE" } },
        })
        expect((await enc.history(run.id))!.timeline.find((e) => e.kind === "log")).toMatchObject({ message: "checked PRIVATE-LOG" })
        expect((await internalStore(enc).getSchedule("acme", "vault-daily"))?.input).toEqual({ iban: "SCHEDULED-IBAN" })

        const rawRun = (await store.getRun("acme", run.id))!
        const rawSteps = await store.listSteps("acme", run.id)
        const rawSignals = await store.listSignals("acme", run.id)
        const rawSchedule = await store.getSchedule("acme", "vault-daily")
        for (const value of [rawRun.input, rawRun.output, ...rawSteps.map((s) => s.result), ...rawSignals.map((s) => s.payload), rawSchedule?.input]) {
          expect(isEnvelope(value)).toBe(true)
        }
        const raw = JSON.stringify([rawRun, rawSteps, rawSignals, rawSchedule])
        for (const secret of ["TR00-SECRET-IBAN", "SCHEDULED-IBAN", "PRIVATE-NOTE", "PRIVATE-LOG", "1234"]) {
          expect(raw, secret).not.toContain(secret)
        }
        // A fresh IV per row: the same plaintext encrypts differently.
        const rawTwin = (await store.getRun("acme", twin.id))!
        expect((rawTwin.input as { data: string }).data).not.toBe((rawRun.input as { data: string }).data)

        const wrong = createSteady({ db: store, tenant: "acme", clock: clock.now, encryption: { key: randomBytes(32).toString("base64") } })
        await expect(wrong.get(run.id)).rejects.toBeInstanceOf(DecryptionError)
        const none = createSteady({ db: store, tenant: "acme", clock: clock.now })
        await expect(none.history(run.id)).rejects.toBeInstanceOf(DecryptionError)
        // A ciphertext copied into another row does not decrypt there (it is bound to its row).
        await store.createRun({ id: "copied", tenant: "acme", flow: "vault", key: null, input: rawRun.input, wakeAt: null, scheduleId: null, now: clock.now() })
        await expect(enc.get("copied")).rejects.toBeInstanceOf(DecryptionError)
        expect(() => createSteady({ db: store, encryption: { key: "too-short" } })).toThrow(/32 bytes/)
      })

      it("sensitive steps: stored encrypted and unredacted, real value on first run and replay, hidden in history and events", async () => {
        const { store, clock } = ctx
        const key = randomBytes(32).toString("base64")
        const events: unknown[] = []
        const enc = createSteady({ db: store, tenant: "acme", clock: clock.now, owner: "enc", encryption: { key }, onEvent: (e) => { events.push(e) } })
        const seen: Array<{ token: string }> = []
        const flow = enc.defineFlow("signed-link", async (f) => {
          const secret = await f.step("issue", () => ({ token: "tok-REAL-SECRET" }), { sensitive: true })
          seen.push(secret)
          const plain = await f.step("plain", () => ({ token: "tok-PLAIN" }))
          await f.sleep("1m")
          return { usedFor: secret.token.length, plainToken: plain.token }
        })
        const run = await enc.start(flow, undefined)
        await enc.tick()
        clock.advance("2m")
        await enc.tick()
        // First run and replay both see the real value; the normal step stays redacted.
        expect(seen).toEqual([{ token: "tok-REAL-SECRET" }, { token: "tok-REAL-SECRET" }])
        expect(await enc.get(run.id)).toMatchObject({ status: "completed", output: { usedFor: 15, plainToken: "[redacted]" } })
        const rawSteps = await store.listSteps("acme", run.id)
        const issueRow = rawSteps.find((s) => s.name === "issue")!
        expect(isEnvelope(issueRow.result)).toBe(true)
        expect(JSON.stringify(rawSteps)).not.toContain("tok-REAL-SECRET")
        const history = (await enc.history(run.id))!
        expect(history.steps.find((s) => s.name === "issue")?.result).toBe("[sensitive]")
        expect(history.timeline.find((e) => e.kind === "step" && e.name === "issue")).toMatchObject({ result: "[sensitive]" })
        expect(JSON.stringify(history)).not.toContain("tok-REAL-SECRET")
        expect(JSON.stringify(events)).not.toContain("tok-REAL-SECRET")
      })

      it("sensitive steps refuse to run without encryption: body not run, nothing stored, run fails", async () => {
        const { steady, store, clock } = ctx
        let ran = 0
        const flow = steady.defineFlow("no-key", async (f) => {
          await f.step("before", () => 1)
          try {
            await f.step("issue", () => {
              ran += 1
              return { token: "tok-NEVER" }
            }, { sensitive: true })
          } catch {
            // A flow cannot swallow it: the run fails closed.
          }
          return "unreachable"
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        expect(ran).toBe(0)
        const failed = (await steady.get(run.id))!
        expect(failed.status).toBe("failed")
        expect(failed.error).toMatch(/^EncryptionRequiredError: Step "issue" is marked sensitive/)
        const rows = await store.listSteps("acme", run.id)
        expect(rows.map((r) => r.name)).toEqual(["before"])
        // Configure a key and retry: the step runs and the value is stored encrypted.
        // The run's earlier rows were written without a key: read them in migration mode.
        const enc = createSteady({
          db: store,
          tenant: "acme",
          clock: clock.now,
          owner: "enc",
          encryption: { key: randomBytes(32).toString("base64"), allowPlaintext: true },
        })
        enc.defineFlow("no-key", flow.fn)
        await enc.retryNow(run.id)
        await enc.tick()
        expect(ran).toBe(1)
        expect(await enc.get(run.id)).toMatchObject({ status: "completed", output: "unreachable" })
        expect(isEnvelope((await store.listSteps("acme", run.id)).find((s) => s.name === "issue")?.result)).toBe(true)
        // The store wrapper refuses a sensitive value even if the engine check were bypassed.
        await expect(
          internalStore(steady).commit("acme", run.id, "x", {
            now: clock.now(),
            steps: [{ seq: 9, name: "leak", attempt: 1, status: "completed", startedAt: clock.now(), finishedAt: clock.now(), result: { "$steady.sensitive": true, value: "tok" }, error: null }],
          }),
        ).rejects.toBeInstanceOf(EncryptionRequiredError)
      })
    })

    describe("review round 1", () => {
      /** Let abandoned executions reach the point they hang at. */
      const settle = async (until: () => boolean): Promise<void> => {
        for (let i = 0; i < 200 && !until(); i++) await new Promise((resolve) => setTimeout(resolve, 5))
      }

      it("attempts: a body that never reports back uses its attempt, and the run dead-letters at maxAttempts", async () => {
        const { clock, peer } = ctx
        let bodies = 0
        const body = async (f: FlowContext) => {
          await f.step("hang", () => {
            bodies += 1
            return new Promise<never>(() => {})
          }, { retry: { maxAttempts: 2 } })
          return "never"
        }
        const runners = ["died-1", "died-2", "survivor"].map((owner) => {
          const s = peer({ owner })
          s.defineFlow("hang", body)
          return s
        })
        const run = await runners[0]!.start("hang", undefined)
        // Each of the first two runners dies inside the body: its tick never returns.
        void runners[0]!.tick({ leaseMs: 1000 })
        await settle(() => bodies === 1)
        expect(await runners[2]!.get(run.id)).toMatchObject({ status: "running", attempts: 1 })
        clock.advance(5000)
        void runners[1]!.tick({ leaseMs: 1000 })
        await settle(() => bodies === 2)
        expect(await runners[2]!.get(run.id)).toMatchObject({ status: "running", attempts: 2 })
        clock.advance(5000)
        const last = await runners[2]!.tick({ leaseMs: 1000 })
        expect(bodies).toBe(2)
        expect(last).toMatchObject({ claimed: 1, failed: 1, errors: [] })
        const failed = (await runners[2]!.history(run.id))!
        expect(failed.run.status).toBe("failed")
        expect(failed.run.error).toMatch(/Step "hang" failed after 2 attempts: .*Attempt 2 of step "hang" did not finish/)
        expect(failed.steps.filter((s) => s.name === "hang").map((s) => [s.status, s.attempt])).toEqual([["failed", 2]])
      })

      it("a NUL character in a step result fails the run once, without retry; one in an error text is stripped", async () => {
        const { steady } = ctx
        let bodies = 0
        const nulResult = steady.defineFlow("nul-result", async (f) => {
          await f.step("text", () => {
            bodies += 1
            return { text: "a\u0000b" }
          })
        })
        const nulError = steady.defineFlow("nul-error", async (f) => {
          await f.step("throw", () => {
            throw new Error("bad\u0000byte")
          }, { retry: { maxAttempts: 1 } })
        })
        const a = await steady.start(nulResult, undefined)
        const b = await steady.start(nulError, undefined)
        const tick = await steady.tick()
        expect(tick).toMatchObject({ claimed: 2, failed: 2, errors: [] })
        expect(bodies).toBe(1)
        expect((await steady.get(a.id))?.error).toMatch(/Result of step "text" contains a NUL character/)
        expect((await steady.get(b.id))?.error).toBe('StepFailedError: Step "throw" failed after 1 attempt: Error: badbyte')
        expect((await steady.tick()).claimed).toBe(0)
        // Inputs and payloads with NUL are refused before anything is stored.
        await expect(steady.start("nul-result", { name: "x\u0000" } as never)).rejects.toBeInstanceOf(ValidationError)
        await expect(steady.signal(a.id, "go", { ["k\u0000"]: 1 })).rejects.toBeInstanceOf(ValidationError)
      })

      it("a commit the database refuses as data (SQLSTATE class 22) fails the run instead of re-running the step", async () => {
        const { store, peer } = ctx
        let bodies = 0
        const refusing: StoreAdapter = {
          ...store,
          async commit(tenant, runId, owner, write) {
            if (write.steps?.some((s) => s.name === "save" && s.status === "completed")) {
              throw Object.assign(new Error("unsupported Unicode escape sequence"), { code: "22P05" })
            }
            return store.commit(tenant, runId, owner, write)
          },
        }
        const runner = peer({ db: refusing })
        const flow = runner.defineFlow("refused", async (f) => {
          await f.step("save", () => {
            bodies += 1
            return "ok"
          })
        })
        const run = await runner.start(flow, undefined)
        const tick = await runner.tick()
        expect(tick).toMatchObject({ failed: 1, errors: [] })
        expect(bodies).toBe(1)
        expect(await runner.get(run.id)).toMatchObject({ status: "failed", error: "Error: unsupported Unicode escape sequence" })
      })

      it("a run that cannot be decrypted is released with a backoff (attempts untouched) and fails after 24 hours", async () => {
        const { store, clock } = ctx
        const instance = (owner: string, onDecryptionError?: "fail" | "retry") => {
          const s = createSteady({
            db: store,
            tenant: "acme",
            clock: clock.now,
            owner,
            encryption: { key: randomBytes(32).toString("base64") },
            ...(onDecryptionError ? { onDecryptionError } : {}),
          })
          s.defineFlow("sealed", async (f, input: { n: number }) => f.step("double", () => input.n * 2))
          return s
        }
        const runner = instance("runner")
        const other = instance("other-key") // a runner with another (or a rotated) key wrote this one
        const good = await runner.start("sealed", { n: 1 })
        const foreign = await other.start("sealed", { n: 2 })
        const tick = await runner.tick({ concurrency: 1 })
        expect(tick).toMatchObject({ claimed: 2, completed: 1, failed: 0, deferred: 1 })
        expect(tick.errors).toEqual([{ runId: foreign.id, error: expect.stringMatching(/^DecryptionError: /) }])
        expect(await runner.get(good.id)).toMatchObject({ status: "completed", output: 2 })
        const released = (await store.getRun("acme", foreign.id))!
        expect(released).toMatchObject({ status: "pending", attempts: 0, leaseOwner: null, error: expect.stringMatching(/^\[decrypt-retry since=.*\] DecryptionError: /) })
        expect(released.wakeAt?.getTime()).toBe(clock.now().getTime() + 5 * 60_000)
        expect((await runner.tick()).claimed).toBe(0)
        // Retried every 5 minutes, then failed once it has not decrypted for 24 hours.
        clock.advance("5m")
        expect(await runner.tick()).toMatchObject({ claimed: 1, deferred: 1, failed: 0 })
        clock.advance("24h")
        expect(await runner.tick()).toMatchObject({ claimed: 1, deferred: 0, failed: 1, errors: [] })
        expect(await store.getRun("acme", foreign.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/^DecryptionError: /) })

        // The runner with the right key picks a released run up and the marker is cleared.
        const later = await other.start("sealed", { n: 3 })
        expect((await runner.tick()).deferred).toBe(1)
        clock.advance("5m")
        expect(await other.tick()).toMatchObject({ completed: 1, errors: [] })
        expect(await other.get(later.id)).toMatchObject({ status: "completed", output: 6, error: null })

        // onDecryptionError: "fail" fails at once.
        const strict = instance("strict", "fail")
        const third = await other.start("sealed", { n: 4 })
        expect(await strict.tick()).toMatchObject({ claimed: 1, failed: 1, deferred: 0, errors: [] })
        expect(await store.getRun("acme", third.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/^DecryptionError: /) })
      })

      it("a signal payload that cannot be decrypted mid-flow releases the run instead of failing it", async () => {
        const { store, clock } = ctx
        const key = randomBytes(32).toString("base64")
        let bodies = 0
        const make = (allowPlaintext: boolean) => {
          const s = createSteady({ db: store, tenant: "acme", clock: clock.now, encryption: { key, allowPlaintext } })
          s.defineFlow("gate", async (f) => {
            await f.step("prepare", () => {
              bodies += 1
              return 1
            })
            return f.waitForSignal<string>("go")
          })
          return s
        }
        const strict = make(false)
        const run = await strict.start("gate", undefined)
        await strict.tick()
        // A writer without the key stores the signal in plaintext.
        await store.addSignal({ id: "plain-signal", tenant: "acme", runId: run.id, name: "go", payload: "yes", now: clock.now() })
        const tick = await strict.tick()
        expect(tick).toMatchObject({ claimed: 1, deferred: 1, failed: 0 })
        expect(tick.errors).toEqual([{ runId: run.id, error: expect.stringMatching(/^DecryptionError: Stored data is not encrypted/) }])
        expect(await store.getRun("acme", run.id)).toMatchObject({ status: "pending", attempts: 0 })
        clock.advance("5m")
        expect(await make(true).tick()).toMatchObject({ completed: 1, errors: [] })
        expect(await strict.get(run.id)).toMatchObject({ status: "completed", output: "yes", error: null })
        expect(bodies).toBe(1)
      })

      it("a schedule that cannot be decrypted is reported alone; schedule() reseals it (migration)", async () => {
        const { store, clock } = ctx
        const key = randomBytes(32).toString("base64")
        let fired = 0
        const define = (s: Steady) => s.defineFlow("job", async () => {
          fired += 1
          return 1
        })
        const plain = createSteady({ db: store, tenant: "acme", clock: clock.now })
        define(plain)
        await plain.schedule("job", "*/5 * * * *", { key: "old", input: { a: 1 } })
        const enc = createSteady({ db: store, tenant: "acme", clock: clock.now, encryption: { key } })
        define(enc)
        await enc.schedule("job", "*/10 * * * *", { key: "new", input: { b: 1 } })
        clock.advance("11m")
        const tick = await enc.tick()
        const old = (await store.getSchedule("acme", "old"))!
        expect(tick.scheduled).toBe(1)
        expect(tick.errors).toEqual([{ runId: null, error: expect.stringMatching(new RegExp(`^schedule "old" \\(${old.id}\\): DecryptionError: `)) }])
        expect(fired).toBe(1)
        // schedule() treats the unreadable row as absent and the upsert seals it.
        await enc.schedule("job", "*/5 * * * *", { key: "old", input: { a: 1 } })
        expect(isEnvelope((await store.getSchedule("acme", "old"))!.input)).toBe(true)
        expect((await internalStore(enc).getSchedule("acme", "old"))?.input).toEqual({ a: 1 })
        clock.advance("10m")
        const after = await enc.tick()
        expect(after.errors).toEqual([])
        expect(after.scheduled).toBe(2)
        // A non-decryption error from the lookup still throws.
        const broken = createSteady({
          db: { ...store, getSchedule: () => Promise.reject(new Error("db down")) },
          tenant: "acme",
          clock: clock.now,
          encryption: { key },
        })
        define(broken)
        await expect(broken.schedule("job", "*/5 * * * *", { key: "old" })).rejects.toThrow("db down")
      })

      it("a waiting run with a buffered signal is due even when its wake-up was missed", async () => {
        const { steady, store, clock } = ctx
        const flow = steady.defineFlow("approval", async (f) => f.waitForSignal<string>("decision"))
        const run = await steady.start(flow, undefined)
        await steady.tick()
        expect(await steady.get(run.id)).toMatchObject({ status: "waiting", wakeAt: null })
        // The interleaving: the signal committed while the park waited on the run lock (outside the
        // park's snapshot) and the process died before its second look. The signal is stored, the
        // run is waiting and nothing set its wake time.
        await store.addSignal({ id: "missed-wake", tenant: "acme", runId: run.id, name: "decision", payload: "yes", now: clock.now() })
        await store.updateRun("acme", run.id, ["waiting"], { now: clock.now(), wakeAt: null })
        expect((await store.getRun("acme", run.id))?.wakeAt).toBeNull()
        expect(await steady.tick()).toMatchObject({ claimed: 1, completed: 1 })
        expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: "yes" })
      })

      it("a waiting run whose only buffered signal is late is not claimed again and again", async () => {
        const { steady, clock } = ctx
        const flow = steady.defineFlow("two-waits", async (f) => {
          await f.waitForSignal("decision", { timeout: "1m" })
          return f.waitForSignal("decision")
        })
        const run = await steady.start(flow, undefined)
        await steady.tick()
        clock.advance("2m")
        await steady.signal(run.id, "decision", "after the deadline")
        clock.advance("1s")
        await steady.tick() // the first wait times out (the signal is late), the second parks
        expect(await steady.get(run.id)).toMatchObject({ status: "waiting" })
        expect((await steady.tick()).claimed).toBe(0)
      })

      it("schedule firing keys are reserved: start refuses a key starting with schedule:", async () => {
        const { steady } = ctx
        const flow = steady.defineFlow("report", async () => "ok")
        await expect(steady.start(flow, undefined, { key: "schedule:report:2026-01-05T09:00:00.000Z" })).rejects.toThrow(/reserved/)
        await expect(steady.start(flow, undefined, { key: "schedule:x" })).rejects.toBeInstanceOf(ValidationError)
        expect((await steady.list()).runs).toHaveLength(0)
        expect((await steady.start(flow, undefined, { key: "report-schedule:x" })).created).toBe(true)
      })

      it("a failing schedule lookup is reported in errors[] and due runs still execute", async () => {
        const { store, peer } = ctx
        const broken: StoreAdapter = {
          ...store,
          dueSchedules: () => Promise.reject(new Error("schedules table unavailable")),
        }
        const runner = peer({ db: broken })
        const flow = runner.defineFlow("plain", async () => "ok")
        await runner.start(flow, undefined)
        const tick = await runner.tick()
        expect(tick.errors).toEqual([{ runId: null, error: "schedules: Error: schedules table unavailable" }])
        expect(tick.completed).toBe(1)
      })

      it("the store is not part of the public instance", () => {
        const { steady } = ctx
        expect("store" in steady).toBe(false)
        expect(Object.keys(steady)).not.toContain("store")
      })
    })

    it("cancel and retryNow", async () => {
      const { steady } = ctx
      let fail = true
      const flow = steady.defineFlow("ops", async (f) => {
        await f.step("x", () => {
          if (fail) throw new Error("nope")
          return 1
        }, { retry: { maxAttempts: 1 } })
        return "ok"
      })
      const run = await steady.start(flow, undefined)
      await steady.tick()
      expect((await steady.get(run.id))?.status).toBe("failed")
      fail = false
      expect((await steady.retryNow(run.id))?.status).toBe("pending")
      await steady.tick()
      expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: "ok" })
      const other = await steady.start(flow, undefined)
      expect((await steady.cancel(other.id))?.status).toBe("cancelled")
      expect(await steady.cancel(other.id)).toBeNull()
      expect((await steady.tick()).claimed).toBe(0)
    })
  })
}
