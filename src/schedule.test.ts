/**
 * Schedules: cron in an IANA zone, catch-up of exactly one missed firing (Review Focus 4).
 */
import { describe, expect, it } from "vitest"
import { InvalidCronError } from "./core/errors.js"
import { internalStore } from "./steady.js"
import { harness } from "./test-utils.js"

describe("schedules", () => {
  it("computes nextAt in the schedule's zone and starts one run per firing", async () => {
    const { steady, clock } = harness({ start: "2026-01-05T06:00:00Z" })
    const flow = steady.defineFlow("morning-plan", async (_f, input: { team: string }) => input.team)
    const schedule = await steady.schedule(flow, "30 9 * * 1-6", {
      tz: "Europe/Istanbul",
      input: { team: "ops" },
      key: "morning-plan",
    })
    expect(schedule.nextAt.toISOString()).toBe("2026-01-05T06:30:00.000Z")

    expect((await steady.tick()).scheduled).toBe(0)
    clock.set("2026-01-05T06:30:00Z")
    const tick = await steady.tick()
    expect(tick).toMatchObject({ scheduled: 1, completed: 1 })
    const { runs } = await steady.list({ flow })
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ output: "ops", key: "schedule:morning-plan:2026-01-05T06:30:00.000Z" })
    expect(runs[0]!.scheduleId).toBe(schedule.id)
    const after = await internalStore(steady).getSchedule("acme", "morning-plan")
    expect(after?.nextAt.toISOString()).toBe("2026-01-06T06:30:00.000Z")
    expect(after?.lastRunId).toBe(runs[0]!.id)
  })

  it("Review Focus 4: after a 3-hour outage across the New York DST change, fires once, then on local time", async () => {
    // 2026-03-08 02:00 EST becomes 03:00 EDT (07:00Z).
    const { steady, clock } = harness({ start: "2026-03-08T04:50:00Z" })
    const flow = steady.defineFlow("quarterly", async () => "tick")
    await steady.schedule(flow, "*/15 * * * *", { tz: "America/New_York" })
    clock.set("2026-03-08T05:00:00Z")
    expect((await steady.tick()).scheduled).toBe(1)

    // Outage: no tick from 05:00Z to 08:05Z (12 firings missed, the DST jump inside).
    clock.set("2026-03-08T08:05:00Z")
    const recovered = await steady.tick()
    expect(recovered.scheduled).toBe(1)
    expect((await steady.tick()).scheduled).toBe(0)
    const next = await internalStore(steady).getSchedule("acme", "quarterly")
    expect(next?.nextAt.toISOString()).toBe("2026-03-08T08:15:00.000Z") // 04:15 EDT

    expect((await steady.list({ flow })).runs).toHaveLength(2)
  })

  it("Review Focus 4: a daily schedule keeps 09:30 local across DST and a missed day fires once", async () => {
    const { steady, clock } = harness({ start: "2026-03-06T00:00:00Z" })
    const flow = steady.defineFlow("daily", async () => "report")
    await steady.schedule(flow, "30 9 * * *", { tz: "America/New_York", key: "daily" })
    // Tick every 10 minutes for four days, with a 3-hour outage over the 2026-03-09 firing (13:30Z).
    const end = Date.parse("2026-03-10T00:00:00Z")
    while (clock.now().getTime() < end) {
      const t = clock.now().getTime()
      const inOutage = t >= Date.parse("2026-03-09T12:00:00Z") && t < Date.parse("2026-03-09T15:00:00Z")
      if (!inOutage) await steady.tick()
      clock.advance("10m")
    }
    const runs = (await steady.list({ flow })).runs.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    expect(runs.map((r) => r.key)).toEqual([
      "schedule:daily:2026-03-06T14:30:00.000Z",
      "schedule:daily:2026-03-07T14:30:00.000Z",
      "schedule:daily:2026-03-08T13:30:00.000Z",
      "schedule:daily:2026-03-09T13:30:00.000Z",
    ])
    // The missed firing ran once, when the runner came back.
    expect(runs[3]!.createdAt.toISOString()).toBe("2026-03-09T15:00:00.000Z")
    expect(runs.every((r) => r.status === "completed")).toBe(true)
  })

  it("two runners firing the same schedule start one run", async () => {
    const { steady, clock, peer } = harness({ start: "2026-01-05T09:00:00Z" })
    const other = peer()
    const flow = steady.defineFlow("hourly", async () => {})
    other.defineFlow("hourly", flow.fn)
    await steady.schedule(flow, "0 * * * *")
    clock.set("2026-01-05T10:00:00Z")
    const [a, b] = await Promise.all([steady.tick(), other.tick()])
    expect(a.scheduled + b.scheduled).toBe(1)
    expect((await steady.list({ flow })).runs).toHaveLength(1)
  })

  it("re-registering an unchanged schedule keeps a due firing; changing it recomputes", async () => {
    const { steady, clock } = harness({ start: "2026-01-05T09:00:00Z" })
    const flow = steady.defineFlow("boot", async () => {})
    await steady.schedule(flow, "0 10 * * *")
    clock.set("2026-01-05T10:05:00Z")
    // A deploy re-registers the schedule before the next tick: the 10:00 firing is not lost.
    const same = await steady.schedule(flow, "0 10 * * *")
    expect(same.nextAt.toISOString()).toBe("2026-01-05T10:00:00.000Z")
    expect((await steady.tick()).scheduled).toBe(1)
    const changed = await steady.schedule(flow, "0 11 * * *")
    expect(changed.nextAt.toISOString()).toBe("2026-01-05T11:00:00.000Z")
  })

  it("unschedule removes it; disabled schedules do not fire", async () => {
    const { steady, clock } = harness({ start: "2026-01-05T09:00:00Z" })
    const flow = steady.defineFlow("gone", async () => {})
    await steady.schedule(flow, "* * * * *", { key: "a" })
    await steady.schedule(flow, "* * * * *", { key: "b", enabled: false })
    expect(await steady.unschedule("a")).toBe(true)
    expect(await steady.unschedule("a")).toBe(false)
    clock.advance("5m")
    expect((await steady.tick()).scheduled).toBe(0)
  })

  it("validates cron and time zone", async () => {
    const { steady } = harness()
    const flow = steady.defineFlow("bad", async () => {})
    await expect(steady.schedule(flow, "nope")).rejects.toBeInstanceOf(InvalidCronError)
    await expect(steady.schedule(flow, "* * * * *", { tz: "Nowhere/City" })).rejects.toBeInstanceOf(InvalidCronError)
  })
})
