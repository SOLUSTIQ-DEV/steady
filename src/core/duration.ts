import { InvalidDurationError } from "./errors.js"
import type { Duration } from "./types.js"

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
}

const TOKEN = /(\d+(?:\.\d+)?)(ms|s|m|h|d|w)/y

/**
 * Parse a relative duration into milliseconds.
 * Accepts a non-negative number of milliseconds, digits only (milliseconds), or unit tokens:
 * `"500ms"`, `"30s"`, `"20m"`, `"2h"`, `"2d"`, `"1w"`, and combinations such as `"1h30m"` or `"1d 2h"`.
 */
export function parseDuration(input: string | number): number {
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) throw new InvalidDurationError(input)
    return input
  }
  if (typeof input !== "string") throw new InvalidDurationError(input)
  const text = input.trim().toLowerCase().replace(/\s+/g, "")
  if (text === "") throw new InvalidDurationError(input)
  if (/^\d+$/.test(text)) return Number(text)
  let total = 0
  let index = 0
  while (index < text.length) {
    TOKEN.lastIndex = index
    const match = TOKEN.exec(text)
    if (!match) throw new InvalidDurationError(input)
    const amount = Number(match[1])
    const unit = UNIT_MS[match[2] as string]
    if (unit === undefined || !Number.isFinite(amount)) throw new InvalidDurationError(input)
    total += amount * unit
    index = TOKEN.lastIndex
  }
  return Math.round(total)
}

/** Resolve a duration relative to `now` into an absolute instant. A Date is returned as is (copied). */
export function resolveInstant(duration: Duration, now: Date): Date {
  if (duration instanceof Date) {
    const ms = duration.getTime()
    if (Number.isNaN(ms)) throw new InvalidDurationError(duration)
    return new Date(ms)
  }
  return new Date(now.getTime() + parseDuration(duration))
}
