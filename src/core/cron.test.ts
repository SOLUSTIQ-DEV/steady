import { describe, expect, it } from "vitest"
import { nextAt, parseCron } from "./cron.js"
import { InvalidCronError } from "./errors.js"

const iso = (d: Date) => d.toISOString()
const next = (cron: string, from: string, tz?: string) => iso(nextAt(cron, new Date(from), tz))

/** Every firing in [from, until). */
function firings(cron: string, from: string, until: string, tz: string): string[] {
  const out: string[] = []
  let t = new Date(new Date(from).getTime() - 1)
  const end = new Date(until).getTime()
  for (;;) {
    t = nextAt(cron, t, tz)
    if (t.getTime() >= end) return out
    out.push(iso(t))
  }
}

describe("parseCron", () => {
  it("parses values, ranges, lists and steps", () => {
    const c = parseCron("0,30 9-17/4 */10 1-3,DEC mon-fri")
    expect(c.minutes.flatMap((on, i) => (on ? [i] : []))).toEqual([0, 30])
    expect(c.hours.flatMap((on, i) => (on ? [i] : []))).toEqual([9, 13, 17])
    expect(c.daysOfMonth.flatMap((on, i) => (on ? [i] : []))).toEqual([1, 11, 21, 31])
    expect(c.months.flatMap((on, i) => (on ? [i] : []))).toEqual([1, 2, 3, 12])
    expect(c.daysOfWeek.flatMap((on, i) => (on ? [i] : []))).toEqual([1, 2, 3, 4, 5])
  })

  it("treats 7 as Sunday and supports a/n", () => {
    expect(parseCron("0 0 * * 7").daysOfWeek[0]).toBe(true)
    expect(parseCron("5/20 * * * *").minutes.flatMap((on, i) => (on ? [i] : []))).toEqual([5, 25, 45])
  })

  it("does not resolve Object.prototype names as macros", () => {
    for (const expr of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      expect(() => parseCron(expr)).toThrow(InvalidCronError)
    }
  })

  it("expands macros", () => {
    expect(next("@daily", "2026-01-01T10:00:00Z")).toBe("2026-01-02T00:00:00.000Z")
    expect(next("@hourly", "2026-01-01T10:00:00Z")).toBe("2026-01-01T11:00:00.000Z")
  })

  it.each([
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * * 13 *",
    "* * * * 8",
    "5-1 * * * *",
    "*/0 * * * *",
    "L * * * *",
    "1,,2 * * * *",
    "? * * * *",
  ])("rejects %j", (expr) => {
    expect(() => parseCron(expr)).toThrow(InvalidCronError)
  })
})

describe("nextAt in UTC", () => {
  it("is strictly after `from` and lands on whole minutes", () => {
    expect(next("* * * * *", "2026-01-01T10:00:00Z")).toBe("2026-01-01T10:01:00.000Z")
    expect(next("* * * * *", "2026-01-01T10:00:30Z")).toBe("2026-01-01T10:01:00.000Z")
    expect(next("30 9 * * *", "2026-01-01T09:30:00Z")).toBe("2026-01-02T09:30:00.000Z")
  })

  it("uses OR when both day fields are restricted, AND otherwise", () => {
    // 2026-01-01 is a Thursday. "on the 15th or on Mondays".
    expect(next("0 0 15 * 1", "2026-01-01T00:00:00Z")).toBe("2026-01-05T00:00:00.000Z")
    // "*/2" day of month starts with "*", so it is AND with Monday.
    expect(next("0 0 */2 * 1", "2026-01-01T00:00:00Z")).toBe("2026-01-05T00:00:00.000Z")
    expect(next("0 0 */2 * 1", "2026-01-05T00:00:00Z")).toBe("2026-01-19T00:00:00.000Z")
  })

  it("handles month ends and leap days", () => {
    expect(next("0 0 31 * *", "2026-02-01T00:00:00Z")).toBe("2026-03-31T00:00:00.000Z")
    expect(next("0 0 29 2 *", "2026-01-01T00:00:00Z")).toBe("2028-02-29T00:00:00.000Z")
  })

  it("throws for an expression that never fires", () => {
    expect(() => nextAt("0 0 30 2 *", new Date("2026-01-01T00:00:00Z"))).toThrow(InvalidCronError)
  })

  it("throws for an unknown time zone", () => {
    expect(() => nextAt("* * * * *", new Date(), "Mars/Olympus")).toThrow(InvalidCronError)
  })
})

describe("nextAt in IANA zones", () => {
  it("Europe/Istanbul is UTC+3 all year", () => {
    expect(next("30 9 * * 1-6", "2026-01-03T06:30:00Z", "Europe/Istanbul")).toBe("2026-01-05T06:30:00.000Z")
    expect(next("30 9 * * *", "2026-07-01T00:00:00Z", "Europe/Istanbul")).toBe("2026-07-01T06:30:00.000Z")
  })

  it("keeps local wall time across the America/New_York spring change (2026-03-08)", () => {
    expect(firings("30 9 * * *", "2026-03-06T00:00:00Z", "2026-03-11T00:00:00Z", "America/New_York")).toEqual([
      "2026-03-06T14:30:00.000Z",
      "2026-03-07T14:30:00.000Z",
      "2026-03-08T13:30:00.000Z",
      "2026-03-09T13:30:00.000Z",
      "2026-03-10T13:30:00.000Z",
    ])
  })

  it("keeps local wall time across the America/New_York fall change (2026-11-01)", () => {
    expect(firings("30 9 * * *", "2026-10-31T00:00:00Z", "2026-11-03T00:00:00Z", "America/New_York")).toEqual([
      "2026-10-31T13:30:00.000Z",
      "2026-11-01T14:30:00.000Z",
      "2026-11-02T14:30:00.000Z",
    ])
  })

  it("shifts a time inside the spring gap forward by the gap", () => {
    // 02:30 does not exist on 2026-03-08 in New York; it fires at 03:30 EDT (07:30Z).
    expect(firings("30 2 * * *", "2026-03-07T00:00:00Z", "2026-03-10T00:00:00Z", "America/New_York")).toEqual([
      "2026-03-07T07:30:00.000Z",
      "2026-03-08T07:30:00.000Z",
      "2026-03-09T06:30:00.000Z",
    ])
    // Asking after the gap but before the shifted time still finds it.
    expect(next("30 2 * * *", "2026-03-08T07:10:00Z", "America/New_York")).toBe("2026-03-08T07:30:00.000Z")
  })

  it("fires a repeated fall-back time once, at its first occurrence", () => {
    // 01:30 happens twice on 2026-11-01: 05:30Z (EDT) and 06:30Z (EST).
    expect(firings("30 1 * * *", "2026-10-31T12:00:00Z", "2026-11-03T00:00:00Z", "America/New_York")).toEqual([
      "2026-11-01T05:30:00.000Z",
      "2026-11-02T06:30:00.000Z",
    ])
  })

  it("an interval schedule does not repeat the fall-back hour", () => {
    expect(firings("*/30 * * * *", "2026-11-01T04:00:00Z", "2026-11-01T08:00:00Z", "America/New_York")).toEqual([
      "2026-11-01T04:00:00.000Z", // 00:00 EDT
      "2026-11-01T04:30:00.000Z",
      "2026-11-01T05:00:00.000Z", // 01:00 EDT
      "2026-11-01T05:30:00.000Z", // 01:30 EDT
      "2026-11-01T07:00:00.000Z", // 02:00 EST (01:00 and 01:30 EST are skipped)
      "2026-11-01T07:30:00.000Z",
    ])
  })

  it("an interval schedule skips the missing spring hour", () => {
    expect(firings("0 * * * *", "2026-03-08T05:00:00Z", "2026-03-08T09:00:00Z", "America/New_York")).toEqual([
      "2026-03-08T05:00:00.000Z", // 00:00 EST
      "2026-03-08T06:00:00.000Z", // 01:00 EST
      "2026-03-08T07:00:00.000Z", // 03:00 EDT (02:00 shifted to 03:00 and 03:00 itself coincide)
      "2026-03-08T08:00:00.000Z", // 04:00 EDT
    ])
  })
})
