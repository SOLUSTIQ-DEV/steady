/**
 * Payload limits. Core checks them before calling the store, and every store checks them again
 * before writing, so an oversize payload is rejected with `PayloadTooLargeError` and never stored.
 * Sizes are UTF-8 bytes of the JSON text.
 */
import { envelopePlainBytes, isEnvelope } from "./envelope.js"
import { PayloadTooLargeError, ValidationError } from "./errors.js"

/** Limits in bytes, and the per-run caps that fail closed. */
export const LIMITS = Object.freeze({
  /** Run input and schedule input. */
  inputBytes: 64 * 1024,
  /** A step result and a flow output (stored whole, they are the replay value). */
  resultBytes: 64 * 1024,
  /** A signal payload. */
  signalBytes: 16 * 1024,
  /** One `f.log` message. */
  logBytes: 1024,
  /** A stored error text (name and message, never a stack). Longer text is cut with a marker. */
  errorBytes: 1024,
  /** A value or text shown in `history().timeline` and in `onEvent` payloads. Larger ones are summarized. */
  summaryBytes: 8 * 1024,
  /** Operations (steps, sleeps, waits, once) per run. The next one fails the run. */
  maxSteps: 10_000,
  /** `f.log` messages per run. The next one fails the run. */
  maxLogLines: 10_000,
  /** Unconsumed signals buffered per run. The next `signal` is refused and nothing is stored. */
  maxBufferedSignals: 1_000,
})

/** Plaintext bytes of an encrypted value, or `null` for a plain value. */
const envelopeBytes = (value: unknown): number | null => (isEnvelope(value) ? envelopePlainBytes(value) : null)

/** UTF-8 bytes of the JSON text of a value (`undefined` counts as `null`). An encrypted value counts its plaintext. */
export function jsonBytes(value: unknown): number {
  const sealed = envelopeBytes(value)
  if (sealed !== null) return sealed
  const text = JSON.stringify(value === undefined ? null : value) ?? "null"
  return Buffer.byteLength(text, "utf8")
}

/** True when a string or property name anywhere in a JSON value contains a NUL character. Iterative. */
export function containsNul(value: unknown): boolean {
  const work: unknown[] = [value]
  while (work.length > 0) {
    const v = work.pop()
    if (typeof v === "string") {
      if (v.includes("\0")) return true
    } else if (Array.isArray(v)) {
      for (const item of v) work.push(item)
    } else if (v !== null && typeof v === "object") {
      for (const key of Object.keys(v)) {
        if (key.includes("\0")) return true
        work.push((v as Record<string, unknown>)[key])
      }
    }
  }
  return false
}

/** Remove NUL characters from a text (Postgres `text` and `jsonb` cannot store them). */
export const stripNul = (text: string): string => (text.includes("\0") ? text.replace(/\0/g, "") : text)

/**
 * Throw when a JSON value cannot be stored: `PayloadTooLargeError` when its JSON is over `limit`
 * bytes, `ValidationError` when a string or property name in it contains a NUL character
 * (`\u0000`), which Postgres `jsonb` refuses. An encrypted value counts its plaintext and is not
 * inspected (core checks the plaintext before encrypting).
 */
export function assertJsonSize(kind: string, value: unknown, limit: number): void {
  const bytes = jsonBytes(value)
  if (bytes > limit) throw new PayloadTooLargeError(kind, bytes, limit)
  if (!isEnvelope(value) && containsNul(value)) {
    throw new ValidationError(`${kind} contains a NUL character (\\u0000), which Postgres cannot store. Nothing was stored.`)
  }
}

/** Throw `PayloadTooLargeError` when a text is over `limit` UTF-8 bytes. */
export function assertTextSize(kind: string, text: string, limit: number): void {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes > limit) throw new PayloadTooLargeError(kind, bytes, limit)
}

/** Store-side check of every payload in a step row: log messages and step results. */
export function assertStepSize(step: { status: string; result: unknown }): void {
  if (step.status === "log" && envelopeBytes(step.result) === null) {
    const message = (step.result as { message?: unknown } | null)?.message
    assertTextSize("Log message", typeof message === "string" ? message : JSON.stringify(message ?? null), LIMITS.logBytes)
  } else {
    assertJsonSize("Step result", step.result, LIMITS.resultBytes)
  }
}

/** The longest prefix of `text` that fits in `bytes` UTF-8 bytes, never splitting a character. */
function prefixBytes(text: string, bytes: number): string {
  if (bytes <= 0) return ""
  let used = 0
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, "utf8")
    if (used + size > bytes) break
    used += size
    end += char.length
  }
  return text.slice(0, end)
}

/**
 * Cut a text to at most `limit` UTF-8 bytes. A cut text ends with a marker that says how many
 * bytes were dropped, so a reader never mistakes it for the whole text.
 */
export function capText(text: string, limit: number): string {
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes <= limit) return text
  // The marker is at most 40 bytes; reserve that much.
  const kept = prefixBytes(text, Math.max(0, limit - 40))
  return kept + ` ...[truncated ${bytes - Buffer.byteLength(kept, "utf8")} bytes]`
}

/** What `summarize` returns in place of a value whose JSON is over the limit. */
export interface TruncatedValue {
  $truncated: true
  /** Size of the whole value's JSON text in bytes. */
  bytes: number
  /** The start of the JSON text. */
  preview: string
}

/**
 * The value itself when its JSON fits in `limit` bytes (default 8 KB); otherwise a
 * `TruncatedValue` marker whose own JSON fits in `limit`. Used for the history timeline and for
 * event payloads; the stored value is never changed.
 */
export function summarize(value: unknown, limit: number = LIMITS.summaryBytes): unknown {
  const text = JSON.stringify(value === undefined ? null : value) ?? "null"
  const bytes = Buffer.byteLength(text, "utf8")
  if (bytes <= limit) return value === undefined ? null : value
  let budget = Math.max(0, limit - 64)
  for (;;) {
    const summary: TruncatedValue = { $truncated: true, bytes, preview: prefixBytes(text, budget) }
    const size = Buffer.byteLength(JSON.stringify(summary), "utf8")
    if (size <= limit || budget === 0) return summary
    // JSON escaping made the preview longer than its raw bytes: shrink by the overflow.
    budget = Math.max(0, budget - (size - limit) - 8)
  }
}
