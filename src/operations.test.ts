import { describe, expect, it } from "vitest"
import type { SteadyEvent } from "./core/events.js"
import { LIMITS, capText, summarize } from "./core/limits.js"
import * as api from "./index.js"
import { createSteady } from "./steady.js"
import { memoryStore } from "./store/memory.js"
import { fakeClock } from "./test-utils.js"

function withEvents(onEvent?: (e: SteadyEvent) => void | Promise<void>) {
  const clock = fakeClock()
  const events: SteadyEvent[] = []
  const steady = createSteady({
    db: memoryStore(),
    tenant: "acme",
    clock: clock.now,
    onEvent: onEvent ?? ((e) => void events.push(e)),
  })
  return { clock, steady, events }
}

const brief = (e: SteadyEvent): string => {
  switch (e.type) {
    case "step.started":
    case "step.completed":
      return `${e.type}:${e.step}#${e.attempt}`
    case "step.failed":
      return `${e.type}:${e.step}#${e.attempt}:${e.willRetry ? "retry" : "final"}`
    case "run.parked":
      return `${e.type}:${e.reason}`
    default:
      return e.type
  }
}

describe("onEvent", () => {
  it("reports the lifecycle of a run in order", async () => {
    const { steady, clock, events } = withEvents()
    let calls = 0
    const flow = steady.defineFlow("lifecycle", async (f, input: { to: string }) => {
      await f.step("send", () => {
        calls += 1
        if (calls === 1) throw new Error("smtp down")
        return { sent: input.to }
      }, { retry: { maxAttempts: 2, backoffMs: 1000 } })
      await f.sleep("1h")
      const ok = await f.waitForSignal("ack", { timeout: "1d" })
      return { ok }
    })
    const run = await steady.start(flow, { to: "ada@example.com" }, { key: "k1" })
    await steady.start(flow, { to: "ada@example.com" }, { key: "k1" }) // existing run: no second run.started
    await steady.tick()
    clock.advance(1000)
    await steady.tick()
    clock.advance("1h")
    await steady.tick()
    await steady.signal(run.id, "ack", true)
    await steady.tick()
    expect(events.map(brief)).toEqual([
      "run.started",
      "step.started:send#1",
      "step.failed:send#1:retry",
      "run.parked:retry",
      "step.started:send#2",
      "step.completed:send#2",
      "run.parked:sleep",
      "run.parked:signal",
      "run.completed",
    ])
    for (const e of events) expect(e).toMatchObject({ tenant: "acme", runId: run.id, flow: "lifecycle", at: expect.any(Date) })
    expect(events[0]).toMatchObject({ type: "run.started", key: "k1", input: { to: "ada@example.com" }, scheduleId: null })
    expect(events[2]).toMatchObject({ error: "Error: smtp down", retryAt: new Date(clock.now().getTime() - 3_600_000) })
    expect(events[5]).toMatchObject({ result: { sent: "ada@example.com" } })
    expect(events[7]).toMatchObject({ signal: "ack", wakeAt: expect.any(Date) })
    expect(events[8]).toMatchObject({ output: { ok: true } })
  })

  it("reports a failed run, a cancelled run and a schedule-started run", async () => {
    const { steady, clock, events } = withEvents()
    steady.defineFlow("broken", async (f) => {
      await f.step("x", () => {
        throw new Error("nope")
      }, { retry: { maxAttempts: 1 } })
    })
    steady.defineFlow("idle", async (f) => f.waitForSignal("never"))
    const broken = await steady.start("broken", undefined)
    const idle = await steady.start("idle", undefined)
    await steady.schedule("idle", "*/5 * * * *", { key: "every-5" })
    clock.advance("5m")
    await steady.tick()
    await steady.cancel(idle.id)
    const failed = events.find((e) => e.type === "run.failed")
    expect(failed).toMatchObject({ runId: broken.id, error: expect.stringContaining("StepFailedError") })
    expect(events.find((e) => e.type === "run.cancelled")).toMatchObject({ runId: idle.id, flow: "idle" })
    const scheduled = events.filter((e) => e.type === "run.started" && e.scheduleId !== null)
    expect(scheduled).toHaveLength(1)
  })

  it("summarizes large payloads to 8 KB", async () => {
    const { steady, events } = withEvents()
    const flow = steady.defineFlow("bulky", async (f) => f.step("big", () => "y".repeat(20_000)))
    await steady.start(flow, undefined)
    await steady.tick()
    for (const e of events) expect(Buffer.byteLength(JSON.stringify(e))).toBeLessThan(LIMITS.summaryBytes + 512)
    expect(events.find((e) => e.type === "step.completed")).toMatchObject({ result: { $truncated: true, bytes: 20_002 } })
  })

  it("a hook that throws or rejects never affects a run", async () => {
    for (const hook of [
      () => {
        throw new Error("logger down")
      },
      () => Promise.reject(new Error("metrics down")),
    ]) {
      const { steady } = withEvents(hook)
      const flow = steady.defineFlow("robust", async (f) => f.step("x", () => 42))
      const run = await steady.start(flow, undefined)
      const tick = await steady.tick()
      expect(tick).toMatchObject({ completed: 1, errors: [] })
      expect((await steady.get(run.id))?.output).toBe(42)
    }
  })
})

describe("summaries", () => {
  it("keeps small values and replaces large ones with a marker that fits", () => {
    expect(summarize({ a: 1 })).toEqual({ a: 1 })
    expect(summarize(undefined)).toBeNull()
    const quoted = '"\\'.repeat(5_000) // escapes double in JSON
    const summary = summarize({ quoted }, 1000) as { $truncated: boolean; bytes: number; preview: string }
    expect(summary.$truncated).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(1000)
    expect(summary.preview.startsWith('{"quoted":')).toBe(true)
  })

  it("caps text without splitting a character and says how much was dropped", () => {
    expect(capText("short", 10)).toBe("short")
    const text = "é".repeat(1000) // 2 bytes each
    const capped = capText(text, 100)
    expect(Buffer.byteLength(capped)).toBeLessThanOrEqual(100)
    expect(capped).toMatch(/\.\.\.\[truncated \d+ bytes\]$/)
    expect(capped).not.toContain("�")
  })
})

describe("structured errors", () => {
  it("are exported and extend SteadyError", () => {
    for (const name of [
      "StepFailedError",
      "ReplayMismatchError",
      "FlowCancelledError",
      "PayloadTooLargeError",
      "TenantAccessError",
      "DecryptionError",
      "LimitExceededError",
      "ValidationError",
    ] as const) {
      const ErrorClass = api[name] as unknown as new (...args: never[]) => Error
      expect(typeof ErrorClass, name).toBe("function")
      expect(ErrorClass.prototype instanceof api.SteadyError, name).toBe(true)
    }
    const failed = new api.StepFailedError("charge", 3, "Error: declined")
    expect(failed).toMatchObject({ name: "StepFailedError", step: "charge", attempts: 3 })
    const mismatch = new api.ReplayMismatchError(2, "a", "b")
    expect(mismatch.message).toContain('"a"')
    expect(mismatch.message).toContain('"b"')
  })
})
