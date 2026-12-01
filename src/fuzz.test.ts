/**
 * Property-based tests (spec 6a "Fuzzing"): the cron and duration parsers and the JSON size
 * limits, plus redaction and encryption invariants. fast-check is a dev dependency only.
 */
import { randomBytes } from "node:crypto"
import fc from "fast-check"
import { describe, expect, it } from "vitest"
import { nextAt, parseCron } from "./core/cron.js"
import { createCipher } from "./core/crypto.js"
import { parseDuration } from "./core/duration.js"
import { InvalidCronError, InvalidDurationError, PayloadTooLargeError } from "./core/errors.js"
import { assertJsonSize, capText, jsonBytes, summarize } from "./core/limits.js"
import { DEFAULT_REDACT_PATTERNS, REDACTED, createRedactor, normalizeName } from "./core/redact.js"

const RUNS = { numRuns: 300 }

// ---------------------------------------------------------------------------------------------
// Cron

/**
 * A field as a set of allowed values plus the text that expresses it. Lists use `min..max`; a
 * step expression spans the whole field range up to `fieldMax`, as the parser reads it.
 */
const field = (min: number, max: number, fieldMax = max) =>
  fc.oneof(
    fc.constant({ text: "*", values: null as number[] | null }),
    fc.uniqueArray(fc.integer({ min, max }), { minLength: 1, maxLength: 4 }).map((list) => ({
      text: list.join(","),
      values: list,
    })),
    fc.integer({ min: 1, max: Math.max(1, Math.floor((max - min) / 2)) }).map((step) => {
      const values: number[] = []
      for (let v = min; v <= fieldMax; v += step) values.push(v)
      return { text: "*/" + String(step), values }
    }),
  )

// Days 1..28 and every month: the expression always fires within a year.
const cronArb = fc.record({
  minute: field(0, 59),
  hour: field(0, 23),
  dom: field(1, 28, 31),
  month: field(1, 12),
  dow: field(0, 6),
})

const fromArb = fc.date({ min: new Date("2020-01-01T00:00:00Z"), max: new Date("2035-12-31T00:00:00Z"), noInvalidDate: true })

function localFields(date: Date, tz: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    weekday: "short",
  }).formatToParts(date)
  const get = (type: string) => parts.find((p) => p.type === type)!.value
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"))
  return { month: Number(get("month")), day: Number(get("day")), hour: Number(get("hour")), minute: Number(get("minute")), weekday }
}

const allows = (f: { values: number[] | null }, v: number) => f.values === null || f.values.includes(v)

describe("cron (property-based)", () => {
  it("nextAt is strictly after `from`, on a whole minute, and matches every field (zones without DST)", () => {
    fc.assert(
      fc.property(cronArb, fromArb, fc.constantFrom("UTC", "Europe/Istanbul", "Asia/Kolkata"), (c, from, tz) => {
        const text = [c.minute.text, c.hour.text, c.dom.text, c.month.text, c.dow.text].join(" ")
        const at = nextAt(text, from, tz)
        expect(at.getTime()).toBeGreaterThan(from.getTime())
        expect(at.getTime() % 60_000).toBe(0)
        const local = localFields(at, tz)
        expect(allows(c.minute, local.minute)).toBe(true)
        expect(allows(c.hour, local.hour)).toBe(true)
        expect(allows(c.month, local.month)).toBe(true)
        const dom = allows(c.dom, local.day)
        const dow = allows(c.dow, local.weekday)
        // Standard cron: when both day fields are restricted, either may match.
        expect(c.dom.text !== "*" && c.dow.text !== "*" ? dom || dow : dom && dow).toBe(true)
      }),
      RUNS,
    )
  })

  it("nextAt returns the first firing: asking again from just before it gives the same instant (DST zones too)", () => {
    fc.assert(
      fc.property(cronArb, fromArb, fc.constantFrom("UTC", "America/New_York", "Europe/Berlin", "Australia/Sydney"), (c, from, tz) => {
        const text = [c.minute.text, c.hour.text, c.dom.text, c.month.text, c.dow.text].join(" ")
        const at = nextAt(text, from, tz)
        expect(at.getTime()).toBeGreaterThan(from.getTime())
        expect(nextAt(text, new Date(at.getTime() - 1), tz).getTime()).toBe(at.getTime())
        const between = new Date(Math.floor((from.getTime() + at.getTime()) / 2))
        if (between.getTime() > from.getTime()) {
          expect(nextAt(text, between, tz).getTime()).toBe(at.getTime())
        }
      }),
      { numRuns: 150 },
    )
  })

  it("arbitrary text either parses or throws InvalidCronError, never anything else", () => {
    const cronish = fc.stringMatching(/^[0-9*/,\- A-Za-z@]{0,40}$/)
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 60 }), cronish), (text) => {
        try {
          parseCron(text)
        } catch (error) {
          expect(error).toBeInstanceOf(InvalidCronError)
        }
      }),
      { numRuns: 1000 },
    )
  })
})

// ---------------------------------------------------------------------------------------------
// Durations

const UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }

describe("duration (property-based)", () => {
  it("a sequence of unit tokens parses to the sum of its parts", () => {
    const token = fc.tuple(fc.integer({ min: 0, max: 10_000 }), fc.constantFrom(...Object.keys(UNITS)))
    fc.assert(
      fc.property(fc.array(token, { minLength: 1, maxLength: 5 }), fc.boolean(), (tokens, spaced) => {
        const text = tokens.map(([n, u]) => String(n) + u).join(spaced ? " " : "")
        const expected = tokens.reduce((sum, [n, u]) => sum + n * UNITS[u]!, 0)
        expect(parseDuration(text)).toBe(expected)
      }),
      RUNS,
    )
  })

  it("milliseconds pass through, negative or non-finite numbers are rejected", () => {
    fc.assert(
      fc.property(fc.double(), (n) => {
        if (Number.isFinite(n) && n >= 0) expect(parseDuration(n)).toBe(n)
        else expect(() => parseDuration(n)).toThrow(InvalidDurationError)
      }),
      RUNS,
    )
  })

  it("arbitrary text yields a non-negative number or InvalidDurationError", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 30 }), fc.stringMatching(/^[0-9.a-z ]{0,20}$/)), (text) => {
        try {
          const ms = parseDuration(text)
          expect(Number.isFinite(ms) && ms >= 0).toBe(true)
        } catch (error) {
          expect(error).toBeInstanceOf(InvalidDurationError)
        }
      }),
      { numRuns: 1000 },
    )
  })
})

// ---------------------------------------------------------------------------------------------
// JSON size limits, summaries, redaction, encryption

describe("payload limits (property-based)", () => {
  it("jsonBytes is the UTF-8 length of the JSON text, and the limit check agrees with it", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.integer({ min: 0, max: 2_000 }), (value, limit) => {
        const bytes = Buffer.byteLength(JSON.stringify(value), "utf8")
        expect(jsonBytes(value)).toBe(bytes)
        if (bytes > limit) expect(() => assertJsonSize("v", value, limit)).toThrow(PayloadTooLargeError)
        else expect(() => assertJsonSize("v", value, limit)).not.toThrow()
      }),
      RUNS,
    )
  })

  it("a summary always fits its limit and keeps small values unchanged", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.integer({ min: 64, max: 4_096 }), (value, limit) => {
        const summary = summarize(value, limit)
        expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThanOrEqual(limit)
        if (jsonBytes(value) <= limit) expect(summary).toEqual(value)
        else expect(summary).toMatchObject({ $truncated: true, bytes: jsonBytes(value) })
      }),
      RUNS,
    )
  })

  it("capText never exceeds its limit and leaves short texts alone", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 400 }), fc.integer({ min: 48, max: 300 }), (text, limit) => {
        const capped = capText(text, limit)
        expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(limit)
        if (Buffer.byteLength(text, "utf8") <= limit) expect(capped).toBe(text)
      }),
      RUNS,
    )
  })
})

describe("redaction and encryption (property-based)", () => {
  const redactor = createRedactor(undefined)
  const SECRET = { test: (k: string) => DEFAULT_REDACT_PATTERNS.some((p) => p.test(k) || p.test(normalizeName(k))) }

  /** Every property whose name looks secret holds the replacement, at any depth. */
  function clean(value: unknown): boolean {
    if (value === null || typeof value !== "object") return true
    if (Array.isArray(value)) return value.every(clean)
    return Object.entries(value).every(([k, v]) => (SECRET.test(k) ? v === REDACTED : clean(v)))
  }

  it("leaves no secret-named property unredacted and keeps the shape", () => {
    const key = fc.oneof(
      fc.string({ maxLength: 8 }),
      fc.constantFrom("password", "apiKey", "token", "Authorization", "client_secret", "X-Api-Key", "refreshToken", "passengers", "keyword"),
    )
    const json = fc.letrec((tie) => ({
      value: fc.oneof({ depthSize: "small" }, fc.jsonValue({ maxDepth: 0 }), tie("array"), tie("object")),
      array: fc.array(tie("value"), { maxLength: 4 }),
      object: fc.dictionary(key, tie("value"), { maxKeys: 5 }),
    })).value
    fc.assert(
      fc.property(json, (value) => {
        const out = redactor.value(value)
        expect(clean(out)).toBe(true)
        expect(jsonBytes(out) > 0).toBe(true)
        if (value === null || typeof value !== "object") expect(out).toBe(value)
        else expect(Array.isArray(out)).toBe(Array.isArray(value))
      }),
      RUNS,
    )
  })

  it("encryption round-trips every JSON value", () => {
    const cipher = createCipher({ key: randomBytes(32).toString("base64") })
    fc.assert(
      fc.property(fc.jsonValue(), fc.string({ maxLength: 20 }), (value, aad) => {
        const sealed = cipher.encrypt(value, aad)
        expect(cipher.decrypt(sealed, aad)).toEqual(JSON.parse(JSON.stringify(value)))
        expect(jsonBytes(sealed)).toBe(Buffer.byteLength(JSON.stringify(value), "utf8"))
      }),
      RUNS,
    )
  })
})
