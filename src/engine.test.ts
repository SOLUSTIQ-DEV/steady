import { readFileSync } from "node:fs"
import { join } from "node:path"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { describe, expect, it } from "vitest"
import { FlowDefinitionError, RunNotFoundError, StepFailedError, TenantAccessError, ValidationError } from "./core/errors.js"
import type { StepRecord } from "./core/types.js"
import { createSteady } from "./steady.js"
import type { FindSignalOptions } from "./store/types.js"
import { harness } from "./test-utils.js"

const journalOf = (steps: StepRecord[]) =>
  steps.filter((s) => s.status === "completed" || s.status === "failed").map((s) => `${s.seq}:${s.name}:${s.status}`)

describe("flows and steps", () => {
  it("runs steps in order, records results and completes", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("greet", async (f, input: { name: string }) => {
      const a = await f.step("upper", () => input.name.toUpperCase())
      const b = await f.step("exclaim", async () => `${a}!`)
      return { message: b }
    })
    const run = await steady.start(flow, { name: "ada" })
    expect(run.status).toBe("pending")
    expect(run.created).toBe(true)

    const tick = await steady.tick()
    expect(tick).toMatchObject({ claimed: 1, completed: 1, failed: 0, parked: 0 })

    const done = await steady.get(run.id)
    expect(done).toMatchObject({ status: "completed", output: { message: "ADA!" }, cursor: 2, leaseOwner: null })
    const history = await steady.history(run.id)
    expect(journalOf(history!.steps)).toEqual(["0:upper:completed", "1:exclaim:completed"])
    expect(history!.steps[0]!.result).toBe("ADA")
  })

  it("replays recorded results without re-running bodies; code between steps re-runs", async () => {
    const { steady, clock } = harness()
    const bodies: string[] = []
    let between = 0
    const flow = steady.defineFlow("replay", async (f) => {
      between += 1
      const a = await f.step("a", () => {
        bodies.push("a")
        return { at: new Date("2026-01-01T00:00:00Z") }
      })
      await f.sleep("1h")
      const b = await f.step("b", () => {
        bodies.push("b")
        return 2
      })
      await f.sleep("1h")
      return { a, b }
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance("1h")
    await steady.tick()
    clock.advance("1h")
    await steady.tick()
    expect(bodies).toEqual(["a", "b"])
    expect(between).toBe(3)
    const done = await steady.get(run.id)
    // A step result is normalized to JSON on the first run too, so replays see the same shape.
    expect(done).toMatchObject({ status: "completed", output: { a: { at: "2026-01-01T00:00:00.000Z" }, b: 2 } })
  })

  it("fails the run with a ReplayMismatchError naming both steps when the code changed", async () => {
    const { steady, clock, peer } = harness()
    const v1 = steady.defineFlow("deploy", async (f) => {
      await f.step("build", () => 1)
      await f.sleep("1h")
      await f.step("ship", () => 2)
    })
    const run = await steady.start(v1, undefined)
    await steady.tick()

    // A new deploy of the same flow renamed the first step.
    const next = peer()
    next.defineFlow("deploy", async (f) => {
      await f.step("compile", () => 1)
      await f.sleep("1h")
      await f.step("ship", () => 2)
    })
    clock.advance("1h")
    const tick = await next.tick()
    expect(tick.failed).toBe(1)
    const failed = await next.get(run.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.error).toContain('"build"')
    expect(failed?.error).toContain('"compile"')
    expect(failed?.error).toMatch(/Replay mismatch at step #0/)
  })

  it("detects a flow that now finishes before replaying its journal", async () => {
    const { steady, clock, peer } = harness()
    const v1 = steady.defineFlow("short", async (f) => {
      await f.step("one", () => 1)
      await f.sleep("1h")
    })
    const run = await steady.start(v1, undefined)
    await steady.tick()
    const next = peer()
    next.defineFlow("short", async () => "nothing")
    clock.advance("1h")
    await next.tick()
    const failed = await next.get(run.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.error).toContain('"one"')
  })

  it("rejects parallel steps with a clear error", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("parallel", async (f) => {
      await Promise.all([f.step("a", () => 1), f.step("b", () => 2)])
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    const failed = await steady.get(run.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.error).toMatch(/Await each step/)
  })

  it("rejects duplicate and reserved flow names", () => {
    const { steady } = harness()
    steady.defineFlow("x", async () => {})
    expect(() => steady.defineFlow("x", async () => {})).toThrow(FlowDefinitionError)
    expect(() => steady.defineFlow("$x", async () => {})).toThrow(ValidationError)
    expect(() => steady.defineFlow("Upper", async () => {})).toThrow(ValidationError)
  })

  it("only claims runs of flows defined in this process", async () => {
    const { steady, peer } = harness()
    steady.defineFlow("known", async () => {})
    const other = peer()
    other.defineFlow("unknown-here", async () => {})
    const run = await other.start("unknown-here", {})
    const tick = await steady.tick()
    expect(tick.claimed).toBe(0)
    expect((await steady.get(run.id))?.status).toBe("pending")
  })

  it("honours a start delay", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("later", async () => "ok")
    const run = await steady.start(flow, undefined, { delay: "10m" })
    expect((await steady.tick()).claimed).toBe(0)
    clock.advance("10m")
    expect((await steady.tick()).completed).toBe(1)
    expect((await steady.get(run.id))?.output).toBe("ok")
  })
})

describe("retries and dead letter", () => {
  it("retries with exponential backoff by re-parking the run", async () => {
    const { steady, clock } = harness()
    let calls = 0
    const flow = steady.defineFlow("flaky", async (f) => {
      return f.step(
        "call",
        () => {
          calls += 1
          if (calls < 3) throw new Error(`boom ${calls}`)
          return "ok"
        },
        { retry: { maxAttempts: 3, backoffMs: 1000, maxBackoffMs: 10_000 } },
      )
    })
    const run = await steady.start(flow, undefined)
    const t0 = clock.now().getTime()

    await steady.tick()
    let state = await steady.get(run.id)
    expect(state).toMatchObject({ status: "pending", attempts: 1, leaseOwner: null })
    expect(state!.wakeAt!.getTime()).toBe(t0 + 1000)

    expect((await steady.tick()).claimed).toBe(0) // not due yet
    clock.advance(1000)
    await steady.tick()
    state = await steady.get(run.id)
    expect(state).toMatchObject({ status: "pending", attempts: 2 })
    expect(state!.wakeAt!.getTime()).toBe(t0 + 1000 + 2000)

    clock.advance(2000)
    await steady.tick()
    state = await steady.get(run.id)
    expect(state).toMatchObject({ status: "completed", output: "ok", attempts: 0 })
    const history = await steady.history(run.id)
    expect(history!.steps.map((s) => `${s.status}#${s.attempt}`)).toEqual(["retrying#1", "retrying#2", "completed#3"])
    // Errors are stored as "Name: message", never with a stack.
    expect(history!.steps[0]!.error).toBe("Error: boom 1")
  })

  it("dead-letters the run when retries are exhausted", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("doomed", async (f) => {
      await f.step("always-fails", () => {
        throw new Error("upstream 500")
      }, { retry: { maxAttempts: 2, backoffMs: 10 } })
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance(10)
    const tick = await steady.tick()
    expect(tick.failed).toBe(1)
    const failed = await steady.get(run.id)
    expect(failed?.status).toBe("failed")
    expect(failed?.error).toBe('StepFailedError: Step "always-fails" failed after 2 attempts: Error: upstream 500')
    expect(failed?.completedAt).not.toBeNull()
  })

  it("does not retry non-retryable errors", async () => {
    const { steady } = harness()
    class BadInput extends Error {}
    let calls = 0
    const flow = steady.defineFlow("strict", async (f) => {
      await f.step("validate", () => {
        calls += 1
        throw new BadInput("bad email")
      }, { retry: { maxAttempts: 5, nonRetryable: (e) => e instanceof BadInput } })
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    expect(calls).toBe(1)
    expect((await steady.get(run.id))?.status).toBe("failed")
  })

  it("uses the flow-level retry policy as the default", async () => {
    const { steady } = harness()
    let calls = 0
    const flow = steady.defineFlow(
      "no-retry",
      async (f) => {
        await f.step("x", () => {
          calls += 1
          throw new Error("no")
        })
      },
      { retry: { maxAttempts: 1 } },
    )
    const run = await steady.start(flow, undefined)
    await steady.tick()
    expect(calls).toBe(1)
    expect((await steady.get(run.id))?.status).toBe("failed")
  })

  it("lets a flow catch a final step failure, and replays that failure deterministically", async () => {
    const { steady, clock } = harness()
    let calls = 0
    const flow = steady.defineFlow("fallback", async (f) => {
      let plan = "primary"
      try {
        await f.step("primary", () => {
          calls += 1
          throw new Error("down")
        }, { retry: { maxAttempts: 1 } })
      } catch (error) {
        expect(error).toBeInstanceOf(StepFailedError)
        plan = "secondary"
      }
      await f.sleep("1m")
      return f.step("finish", () => plan)
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance("1m")
    await steady.tick()
    expect(calls).toBe(1)
    expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: "secondary" })
  })

  it("retryNow re-opens a run that failed on a step", async () => {
    const { steady } = harness()
    let healthy = false
    const flow = steady.defineFlow("recover", async (f) => {
      await f.step("before", () => "x")
      return f.step("call", () => {
        if (!healthy) throw new Error("down")
        return "up"
      }, { retry: { maxAttempts: 1 } })
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    expect((await steady.get(run.id))?.status).toBe("failed")
    healthy = true
    const reopened = await steady.retryNow(run.id)
    expect(reopened).toMatchObject({ status: "pending", cursor: 1, error: null })
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: "up", cursor: 2 })
    const history = await steady.history(run.id)
    expect(history!.steps.filter((s) => s.name === "before")).toHaveLength(1)
  })
})

describe("sleep", () => {
  it("parks the run until wakeAt and releases the lease", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("nap", async (f) => {
      await f.sleep("2d")
      return "rested"
    })
    const run = await steady.start(flow, undefined)
    const t0 = clock.now().getTime()
    const tick = await steady.tick()
    expect(tick.parked).toBe(1)
    const parked = await steady.get(run.id)
    expect(parked).toMatchObject({ status: "sleeping", leaseOwner: null, leaseUntil: null })
    expect(parked!.wakeAt!.getTime()).toBe(t0 + 2 * 86_400_000)

    clock.advance("47h")
    expect((await steady.tick()).claimed).toBe(0)
    clock.advance("1h")
    expect((await steady.tick()).completed).toBe(1)
    expect((await steady.get(run.id))?.output).toBe("rested")
  })

  it("accepts a Date, and does not park for a date in the past", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("until", async (f, at: string) => {
      await f.sleep(new Date(at))
      return "done"
    })
    const past = await steady.start(flow, new Date(clock.now().getTime() - 1000).toISOString())
    const future = await steady.start(flow, new Date(clock.now().getTime() + 5000).toISOString())
    await steady.tick()
    expect((await steady.get(past.id))?.status).toBe("completed")
    expect((await steady.get(future.id))?.status).toBe("sleeping")
    clock.advance(5000)
    await steady.tick()
    expect((await steady.get(future.id))?.status).toBe("completed")
  })

  it("a run woken early (retryNow) goes back to sleep until the original wakeAt", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("steadfast", async (f) => {
      await f.sleep("1h")
      return "ok"
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    const wakeAt = (await steady.get(run.id))!.wakeAt!.getTime()
    await steady.retryNow(run.id)
    clock.advance("10m")
    await steady.tick()
    const state = await steady.get(run.id)
    expect(state?.status).toBe("sleeping")
    expect(state?.wakeAt?.getTime()).toBe(wakeAt)
  })
})

describe("signals", () => {
  it("parks a run waiting for a signal and resumes it with the payload", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("approval", async (f) => {
      const decision = await f.waitForSignal<{ ok: boolean }>("approved")
      return decision
    })
    const run = await steady.start(flow, undefined, { key: "req-1" })
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "waiting", waitingSignal: "approved", wakeAt: null })

    const sent = await steady.signal({ flow, key: "req-1" }, "approved", { ok: true })
    expect(sent).toMatchObject({ runId: run.id, woke: true })
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { ok: true } })
    const history = await steady.history(run.id)
    expect(history!.signals[0]!.consumedAt).not.toBeNull()
  })

  it("buffers a signal sent before the flow waits", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("early", async (f) => {
      await f.step("prepare", () => 1)
      return f.waitForSignal("go")
    })
    const run = await steady.start(flow, undefined)
    const sent = await steady.signal(run.id, "go", "now")
    expect(sent.woke).toBe(false)
    const tick = await steady.tick()
    expect(tick.completed).toBe(1)
    expect((await steady.get(run.id))?.output).toBe("now")
  })

  it("defaults the payload to true", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("ping", async (f) => f.waitForSignal("joined"))
    const run = await steady.start(flow, undefined)
    await steady.signal(run.id, "joined")
    await steady.tick()
    expect((await steady.get(run.id))?.output).toBe(true)
  })

  it("delivers duplicate signals to successive waits in order", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("two-waits", async (f) => {
      const first = await f.waitForSignal("tap")
      const second = await f.waitForSignal("tap")
      return [first, second]
    })
    const run = await steady.start(flow, undefined)
    await steady.signal(run.id, "tap", 1)
    await steady.signal(run.id, "tap", 2)
    await steady.tick()
    expect((await steady.get(run.id))?.output).toEqual([1, 2])
  })

  it("returns null after the timeout", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("join", async (f) => {
      const joined = await f.waitForSignal("joined", { timeout: "20m" })
      return joined ? "joined" : "no-show"
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    const waiting = await steady.get(run.id)
    expect(waiting?.wakeAt?.getTime()).toBe(clock.now().getTime() + 20 * 60_000)
    clock.advance("20m")
    await steady.tick()
    expect((await steady.get(run.id))?.output).toBe("no-show")
  })

  it("Review Focus 3: a signal after the timeout resumes with null and stays unconsumed and visible", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("late", async (f) => {
      const joined = await f.waitForSignal("joined", { timeout: "20m" })
      await f.step("record", () => (joined ? "joined" : "no-show"))
      const approved = await f.waitForSignal("approved")
      return { joined, approved }
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()

    // The runner was down: the timeout passed, then the signal arrived, then the tick ran.
    clock.advance("25m")
    await steady.signal(run.id, "joined", { at: "late" })
    await steady.tick()

    const state = await steady.get(run.id)
    expect(state).toMatchObject({ status: "waiting", waitingSignal: "approved" })
    const history = await steady.history(run.id)
    expect(history!.steps.find((s) => s.name === "record" && s.status === "completed")?.result).toBe("no-show")
    expect(history!.signals).toHaveLength(1)
    expect(history!.signals[0]).toMatchObject({ name: "joined", payload: { at: "late" }, consumedAt: null })

    // The late signal is never applied to the next (different) wait.
    await steady.signal(run.id, "approved", "yes")
    await steady.tick()
    expect(await steady.get(run.id)).toMatchObject({ status: "completed", output: { joined: null, approved: "yes" } })
    const after = await steady.history(run.id)
    expect(after!.signals.find((s) => s.name === "joined")?.consumedAt).toBeNull()
  })

  it("a signal that arrived before the deadline wins even if the tick runs after it", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("in-time", async (f) => f.waitForSignal("joined", { timeout: "20m" }))
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance("19m")
    await steady.signal(run.id, "joined", "yes")
    clock.advance("10m") // the tick is late
    await steady.tick()
    expect((await steady.get(run.id))?.output).toBe("yes")
  })

  it("does not miss a signal that arrives while the run is parking", async () => {
    const { steady, store, peer } = harness()
    let injected = false
    // A store whose findSignal sees nothing, but a signal lands right after (before the park commit).
    const racy = {
      ...store,
      async findSignal(tenant: string, runId: string, name: string, options?: FindSignalOptions) {
        const found = await store.findSignal(tenant, runId, name, options)
        if (!injected) {
          injected = true
          await store.addSignal({ id: "sig-race", tenant, runId, name, payload: "raced", now: new Date("2026-01-05T09:00:00Z") })
        }
        return found
      },
    }
    const runner = peer({ db: racy })
    const flow = runner.defineFlow("race", async (f) => f.waitForSignal("go"))
    steady.defineFlow("race", flow.fn)
    const run = await runner.start(flow, undefined)
    await runner.tick()
    // The run must already be due again, and the next tick consumes the signal.
    const parked = await steady.get(run.id)
    expect(parked?.status).toBe("waiting")
    expect(parked?.wakeAt).not.toBeNull()
    await steady.tick()
    expect((await steady.get(run.id))?.output).toBe("raced")
  })

  it("throws RunNotFoundError for an unknown target", async () => {
    const { steady } = harness()
    steady.defineFlow("f", async () => {})
    await expect(steady.signal("missing", "x")).rejects.toBeInstanceOf(RunNotFoundError)
    await expect(steady.signal({ flow: "f", key: "k" }, "x")).rejects.toBeInstanceOf(RunNotFoundError)
    await expect(steady.signal({ flow: "not-defined", key: "k" }, "x")).rejects.toBeInstanceOf(FlowDefinitionError)
  })
})

describe("once and log", () => {
  it("once(key) is true for exactly one run per tenant and is replayed", async () => {
    const { steady, clock, store } = harness()
    const flow = steady.defineFlow("report", async (f, day: string) => {
      const first = await f.once(`report:${day}`)
      await f.sleep("1m")
      const again = await f.once(`report:${day}`)
      return { first, again }
    })
    const a = await steady.start(flow, "2026-12-01")
    const b = await steady.start(flow, "2026-12-01")
    await steady.tick()
    clock.advance("1m")
    await steady.tick()
    expect((await steady.get(a.id))?.output).toEqual({ first: true, again: true })
    expect((await steady.get(b.id))?.output).toEqual({ first: false, again: false })

    const otherTenant = createSteady({ db: store, clock: clock.now, tenant: "globex", owner: "runner-g" })
    otherTenant.defineFlow("report", flow.fn)
    const c = await otherTenant.start(flow, "2026-12-01")
    await otherTenant.tick()
    clock.advance("1m")
    await otherTenant.tick()
    expect((await otherTenant.get(c.id))?.output).toEqual({ first: true, again: true })
  })

  it("log messages are written once despite replays", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("chatty", async (f) => {
      await f.log("starting")
      await f.step("a", () => 1)
      await f.log("before sleep")
      await f.sleep("1m")
      await f.log("woke up")
    })
    const run = await steady.start(flow, undefined)
    await steady.tick()
    clock.advance("1m")
    await steady.tick()
    const history = await steady.history(run.id)
    expect(history!.steps.filter((s) => s.status === "log").map((s) => (s.result as { message: string }).message)).toEqual([
      "starting",
      "before sleep",
      "woke up",
    ])
  })
})

describe("start, cancel, list", () => {
  it("start with an existing key returns the existing run and writes nothing", async () => {
    const { steady, clock } = harness()
    const flow = steady.defineFlow("intro", (f, input: { email: string }) => `${f.runId}:${input.email}`)
    const first = await steady.start(flow, { email: "a@x.com" }, { key: "intro:a" })
    clock.advance("1m")
    const second = await steady.start(flow, { email: "changed@x.com" }, { key: "intro:a" })
    expect(second.created).toBe(false)
    expect(second.id).toBe(first.id)
    expect(second.input).toEqual({ email: "a@x.com" })
    expect(second.updatedAt.getTime()).toBe(first.updatedAt.getTime())
    expect((await steady.list({ flow })).runs).toHaveLength(1)
  })

  it("the same key in another flow or tenant is a different run", async () => {
    const { steady, store } = harness()
    const other = createSteady({ db: store, tenant: "other" })
    const a = steady.defineFlow("a", async () => {})
    const b = steady.defineFlow("b", async () => {})
    const r1 = await steady.start(a, undefined, { key: "k" })
    const r2 = await steady.start(b, undefined, { key: "k" })
    other.defineFlow("a", a.fn)
    const r3 = await other.start(a, undefined, { key: "k" })
    expect(new Set([r1.id, r2.id, r3.id]).size).toBe(3)
  })

  it("cancel stops a pending run from being claimed", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("c", async () => "ran")
    const run = await steady.start(flow, undefined)
    expect((await steady.cancel(run.id))?.status).toBe("cancelled")
    expect((await steady.tick()).claimed).toBe(0)
    expect(await steady.cancel(run.id)).toBeNull()
  })

  it("cancel during a step: the runner's next write is refused", async () => {
    const { steady } = harness()
    let runId = ""
    const flow = steady.defineFlow("cancel-mid", async (f) => {
      await f.step("work", async () => {
        await steady.cancel(runId)
        return 1
      })
      await f.step("never", () => 2)
    })
    runId = (await steady.start(flow, undefined)).id
    const tick = await steady.tick()
    expect(tick).toMatchObject({ cancelled: 1, lost: 0, completed: 0 })
    expect(tick.runs[0]).toMatchObject({ status: "cancelled", error: `FlowCancelledError: Run ${runId} was cancelled` })
    const history = await steady.history(runId)
    expect(history!.run.status).toBe("cancelled")
    expect(history!.steps).toHaveLength(0)
  })

  it("list filters by flow and status", async () => {
    const { steady } = harness()
    const a = steady.defineFlow("la", async () => {})
    const b = steady.defineFlow("lb", async (f) => {
      await f.sleep("1h")
    })
    await steady.start(a, undefined)
    await steady.start(b, undefined)
    await steady.tick()
    expect((await steady.list({ status: "completed" })).runs).toHaveLength(1)
    expect((await steady.list({ flow: b, status: ["sleeping", "waiting"] })).runs).toHaveLength(1)
    await expect(steady.list({ tenant: "nobody" })).rejects.toBeInstanceOf(TenantAccessError)
  })
})

describe("memory of abandoned executions", () => {
  it("has no shared never-settling promise in the engine", () => {
    const engine = readFileSync(join(import.meta.dirname, "core", "engine.ts"), "utf8")
    expect(engine).not.toMatch(/const NEVER\b/)
    expect(engine).toMatch(/const never = \(\): Promise<never> => new Promise<never>\(\(\) => \{\}\)/)
  })

  it("300 parked executions in one process do not keep their flows alive", async () => {
    setFlagsFromString("--expose-gc")
    const gc = runInNewContext("gc") as () => void
    const { steady } = harness()
    const held: Array<WeakRef<object>> = []
    const flow = steady.defineFlow("parker", async (f) => {
      // Held by the flow's frame across the park: retained only while the abandoned frame is.
      const big = { payload: new Array<number>(5_000).fill(1) }
      held.push(new WeakRef(big))
      await f.sleep("1d")
      return big.payload.length
    })
    for (let i = 0; i < 300; i++) await steady.start(flow, undefined)
    expect(await steady.tick({ concurrency: 8 })).toMatchObject({ claimed: 300, parked: 300 })
    expect(held).toHaveLength(300)
    for (let i = 0; i < 5; i++) {
      gc()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const alive = held.filter((ref) => ref.deref() !== undefined).length
    expect(alive).toBeLessThan(10)
  }, 30_000)
})
