/**
 * Five-field cron expressions evaluated in an IANA time zone, with no dependencies.
 *
 * Fields: minute (0-59), hour (0-23), day of month (1-31), month (1-12 or JAN-DEC),
 * day of week (0-7 or SUN-SAT, 0 and 7 are Sunday). Each field accepts `*`, values, ranges `a-b`,
 * lists `a,b`, and steps `*\/n`, `a-b/n`, `a/n`. Macros: `@yearly`, `@annually`, `@monthly`,
 * `@weekly`, `@daily`, `@midnight`, `@hourly`. `L`, `W`, `#` and `?` are not supported.
 *
 * Day matching follows classic cron: when both day of month and day of week are restricted
 * (neither starts with `*`), a day matches if either matches.
 *
 * Time zone rules for `nextAt`:
 * - A local time that does not exist (spring forward gap) fires at the same distance after the gap
 *   (02:30 in a 02:00 to 03:00 gap fires at 03:30).
 * - A local time that occurs twice (fall back) fires once, at its first occurrence.
 */
import { InvalidCronError } from "./errors.js"

/** A parsed cron expression. */
export interface CronExpression {
  readonly source: string
  readonly minutes: readonly boolean[]
  readonly hours: readonly boolean[]
  readonly daysOfMonth: readonly boolean[]
  readonly months: readonly boolean[]
  readonly daysOfWeek: readonly boolean[]
  readonly domRestricted: boolean
  readonly dowRestricted: boolean
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"]

interface FieldSpec {
  label: string
  min: number
  max: number
  names?: string[]
  namesOffset?: number
}

const FIELDS: FieldSpec[] = [
  { label: "minute", min: 0, max: 59 },
  { label: "hour", min: 0, max: 23 },
  { label: "day of month", min: 1, max: 31 },
  { label: "month", min: 1, max: 12, names: MONTH_NAMES, namesOffset: 1 },
  { label: "day of week", min: 0, max: 7, names: DAY_NAMES, namesOffset: 0 },
]

function parseValue(text: string, spec: FieldSpec, source: string): number {
  const upper = text.toUpperCase()
  if (spec.names) {
    const idx = spec.names.indexOf(upper)
    if (idx >= 0) return idx + (spec.namesOffset ?? 0)
  }
  if (!/^\d+$/.test(text)) {
    throw new InvalidCronError(`Invalid ${spec.label} value "${text}" in cron "${source}"`)
  }
  const value = Number(text)
  if (value < spec.min || value > spec.max) {
    throw new InvalidCronError(
      `${spec.label} value ${value} is out of range ${spec.min}-${spec.max} in cron "${source}"`,
    )
  }
  return value
}

function parseField(text: string, spec: FieldSpec, source: string): boolean[] {
  const allowed: boolean[] = new Array<boolean>(spec.max + 1).fill(false)
  for (const part of text.split(",")) {
    if (part === "") throw new InvalidCronError(`Empty list item in ${spec.label} of cron "${source}"`)
    const pieces = part.split("/")
    if (pieces.length > 2) throw new InvalidCronError(`Invalid step "${part}" in cron "${source}"`)
    const rangeText = pieces[0] as string
    let step = 1
    if (pieces.length === 2) {
      const stepText = pieces[1] as string
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) {
        throw new InvalidCronError(`Invalid step "${stepText}" in ${spec.label} of cron "${source}"`)
      }
      step = Number(stepText)
    }
    let from: number
    let to: number
    if (rangeText === "*") {
      from = spec.min
      to = spec.max
    } else if (rangeText.includes("-")) {
      const [a, b, ...rest] = rangeText.split("-")
      if (rest.length > 0 || a === undefined || b === undefined) {
        throw new InvalidCronError(`Invalid range "${rangeText}" in cron "${source}"`)
      }
      from = parseValue(a, spec, source)
      to = parseValue(b, spec, source)
      if (from > to) {
        throw new InvalidCronError(`Range "${rangeText}" in ${spec.label} runs backwards in cron "${source}"`)
      }
    } else {
      from = parseValue(rangeText, spec, source)
      to = pieces.length === 2 ? spec.max : from
    }
    for (let v = from; v <= to; v += step) allowed[v] = true
  }
  return allowed
}

/** Parse and validate a five-field cron expression (or a macro). */
export function parseCron(expression: string): CronExpression {
  const source = expression.trim()
  const macro = source.toLowerCase()
  // Own keys only: "__proto__" or "constructor" must not resolve to Object.prototype members.
  const expanded = Object.prototype.hasOwnProperty.call(MACROS, macro) ? MACROS[macro]! : source
  const parts = expanded.split(/\s+/)
  if (parts.length !== 5 || parts.some((p) => p === "")) {
    throw new InvalidCronError(`Cron "${expression}" must have 5 fields: minute hour day-of-month month day-of-week`)
  }
  const [minuteText, hourText, domText, monthText, dowText] = parts as [string, string, string, string, string]
  const daysOfWeek = parseField(dowText, FIELDS[4] as FieldSpec, source)
  if (daysOfWeek[7]) daysOfWeek[0] = true
  const cron: CronExpression = {
    source,
    minutes: parseField(minuteText, FIELDS[0] as FieldSpec, source),
    hours: parseField(hourText, FIELDS[1] as FieldSpec, source),
    daysOfMonth: parseField(domText, FIELDS[2] as FieldSpec, source),
    months: parseField(monthText, FIELDS[3] as FieldSpec, source),
    daysOfWeek: daysOfWeek.slice(0, 7),
    domRestricted: !domText.startsWith("*"),
    dowRestricted: !dowText.startsWith("*"),
  }
  return cron
}

// ---------------------------------------------------------------------------
// Time zone math with Intl.DateTimeFormat
// ---------------------------------------------------------------------------

interface LocalFields {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(tz: string): Intl.DateTimeFormat {
  let formatter = formatters.get(tz)
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        second: "numeric",
      })
    } catch {
      throw new InvalidCronError(`Unknown time zone "${tz}". Use an IANA name such as "Europe/Istanbul".`)
    }
    formatters.set(tz, formatter)
  }
  return formatter
}

/** Throw `InvalidCronError` unless `tz` is a known IANA time zone. */
export function assertTimeZone(tz: string): void {
  formatterFor(tz)
}

function localFields(utcMs: number, tz: string): LocalFields {
  const fields: LocalFields = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 }
  for (const part of formatterFor(tz).formatToParts(new Date(utcMs))) {
    if (part.type in fields) fields[part.type as keyof LocalFields] = Number(part.value)
  }
  if (fields.hour === 24) fields.hour = 0
  return fields
}

/** Offset of the zone from UTC at an instant, in milliseconds (local minus UTC). */
function offsetAt(utcMs: number, tz: string): number {
  const f = localFields(utcMs, tz)
  const asUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second)
  return asUtc - Math.floor(utcMs / 1000) * 1000
}

const HALF_DAY = 12 * 3_600_000

/**
 * The earliest instant after `afterMs` whose wall time in `tz` is the given local minute,
 * or `null` when no such instant exists after `afterMs`. Gap times are shifted forward by the gap.
 */
function localMinuteToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  tz: string,
  afterMs: number,
): number | null {
  const wall = Date.UTC(year, month - 1, day, hour, minute)
  const offsets = new Set([offsetAt(wall - HALF_DAY, tz), offsetAt(wall, tz), offsetAt(wall + HALF_DAY, tz)])
  const candidates = [...offsets].map((o) => wall - o).sort((a, b) => a - b)
  const valid = candidates.filter((c) => {
    const f = localFields(c, tz)
    return f.year === year && f.month === month && f.day === day && f.hour === hour && f.minute === minute
  })
  if (valid.length > 0) {
    // Fall back: the same wall time twice. Fire at the first occurrence only, so if the first
    // occurrence is already behind us the wall time has fired and the second one is skipped.
    const first = valid[0] as number
    return first > afterMs ? first : null
  }
  // Spring forward gap: use the offset in force before the transition.
  const shifted = wall - offsetAt(wall - HALF_DAY, tz)
  return shifted > afterMs ? shifted : null
}

function dayMatches(cron: CronExpression, day: number, weekday: number): boolean {
  const dom = cron.daysOfMonth[day] === true
  const dow = cron.daysOfWeek[weekday] === true
  if (cron.domRestricted && cron.dowRestricted) return dom || dow
  return dom && dow
}

/**
 * The first instant strictly after `from` at which the cron expression fires in time zone `tz`
 * (default `"UTC"`). Always lands on a whole minute.
 */
export function nextAt(cron: string | CronExpression, from: Date, tz = "UTC"): Date {
  const expr = typeof cron === "string" ? parseCron(cron) : cron
  const fromMs = from.getTime()
  if (Number.isNaN(fromMs)) throw new InvalidCronError("nextAt: `from` is an invalid Date")
  const start = localFields(fromMs, tz)
  // Walk local wall time as a naive calendar (a UTC Date stands in for the wall clock).
  let cursor = Date.UTC(start.year, start.month - 1, start.day, start.hour, start.minute) + 60_000
  // An earlier local minute can still map to an instant after `from` (a gap time is shifted
  // forward past the gap), so start a little earlier and rely on the "strictly after" check.
  cursor -= 2 * 3_600_000
  const limitYear = start.year + 9
  for (;;) {
    const wall = new Date(cursor)
    const year = wall.getUTCFullYear()
    const month = wall.getUTCMonth() + 1
    const day = wall.getUTCDate()
    const hour = wall.getUTCHours()
    const minute = wall.getUTCMinutes()
    if (year > limitYear) {
      throw new InvalidCronError(`Cron "${expr.source}" never fires`)
    }
    if (!expr.months[month]) {
      cursor = Date.UTC(year, month, 1)
      continue
    }
    if (!dayMatches(expr, day, wall.getUTCDay())) {
      cursor = Date.UTC(year, month - 1, day + 1)
      continue
    }
    if (!expr.hours[hour]) {
      cursor = Date.UTC(year, month - 1, day, hour + 1)
      continue
    }
    if (!expr.minutes[minute]) {
      cursor += 60_000
      continue
    }
    const instant = localMinuteToUtc(year, month, day, hour, minute, tz, fromMs)
    if (instant !== null) return new Date(instant)
    cursor += 60_000
  }
}
