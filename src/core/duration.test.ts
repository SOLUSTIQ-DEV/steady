import { describe, expect, it } from "vitest"
import { parseDuration, resolveInstant } from "./duration.js"
import { InvalidDurationError } from "./errors.js"

describe("parseDuration", () => {
  it.each([
    ["500ms", 500],
    ["30s", 30_000],
    ["20m", 1_200_000],
    ["2h", 7_200_000],
    ["2d", 172_800_000],
    ["1w", 604_800_000],
    ["1h30m", 5_400_000],
    ["1d 2h", 93_600_000],
    ["1.5h", 5_400_000],
    ["250", 250],
    [" 2M ", 120_000],
    [0, 0],
    [1234, 1234],
  ] as const)("parses %j", (input, expected) => {
    expect(parseDuration(input)).toBe(expected)
  })

  it.each(["", "abc", "10x", "1h-5m", "m", "-5m", "1h 30"])("rejects %j", (input) => {
    expect(() => parseDuration(input)).toThrow(InvalidDurationError)
  })

  it("rejects negative and non-finite numbers", () => {
    expect(() => parseDuration(-1)).toThrow(InvalidDurationError)
    expect(() => parseDuration(Number.NaN)).toThrow(InvalidDurationError)
    expect(() => parseDuration(Number.POSITIVE_INFINITY)).toThrow(InvalidDurationError)
  })
})

describe("resolveInstant", () => {
  const now = new Date("2026-12-01T10:00:00Z")

  it("adds a relative duration to now", () => {
    expect(resolveInstant("20m", now).toISOString()).toBe("2026-12-01T10:20:00.000Z")
    expect(resolveInstant(1000, now).toISOString()).toBe("2026-12-01T10:00:01.000Z")
  })

  it("returns a Date as an absolute instant", () => {
    const at = new Date("2027-01-01T00:00:00Z")
    expect(resolveInstant(at, now).getTime()).toBe(at.getTime())
  })

  it("rejects an invalid Date", () => {
    expect(() => resolveInstant(new Date("nope"), now)).toThrow(InvalidDurationError)
  })
})
