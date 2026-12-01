/**
 * Input validation (spec 6a). Every name, key and id that reaches the store passes one of these
 * checks first, so untrusted input cannot smuggle odd text into rows, logs or SQL parameters.
 * Payload size limits live in `./limits` and are re-exported here.
 */
import { ValidationError } from "./errors.js"

export { LIMITS, assertJsonSize, assertTextSize, jsonBytes } from "./limits.js"

/** Flow and signal names: lower case letters, digits, `.`, `_`, `-`; 1 to 64 characters, starting with a letter or digit. */
export const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/

/** Longest idempotency key, schedule key, once key, step name, run id or tenant. */
export const MAX_KEY_LENGTH = 200

const show = (value: unknown): string => {
  if (typeof value !== "string") return typeof value
  const cut = value.length > 40 ? value.slice(0, 40) + "..." : value
  return JSON.stringify(cut)
}

function assertPatternName(kind: string, name: unknown): asserts name is string {
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new ValidationError(
      `${kind} name ${show(name)} is not valid: use 1 to 64 characters of a-z, 0-9, ".", "_" or "-", starting with a letter or digit`,
    )
  }
}

/** Throw `ValidationError` unless `name` is a valid flow name. */
export function assertFlowName(name: unknown): asserts name is string {
  assertPatternName("Flow", name)
}

/** Throw `ValidationError` unless `name` is a valid signal name. */
export function assertSignalName(name: unknown): asserts name is string {
  assertPatternName("Signal", name)
}

/** Throw `ValidationError` unless `value` is a non-empty string of at most 200 characters. */
export function assertKey(kind: string, value: unknown): asserts value is string {
  if (typeof value !== "string" || value === "" || value.length > MAX_KEY_LENGTH) {
    throw new ValidationError(`${kind} must be a non-empty string of at most ${MAX_KEY_LENGTH} characters, got ${show(value)}`)
  }
}

/** Step names are free text (at most 200 characters) but may not start with `$`, which is reserved. */
export function assertStepName(name: unknown): asserts name is string {
  assertKey("Step name", name)
  if (name.trim() === "") throw new ValidationError("Step name must not be blank")
  if (name.startsWith("$")) {
    throw new ValidationError(`Step name ${show(name)} is reserved: names starting with "$" are used internally`)
  }
}

/** Throw `ValidationError` unless `id` looks like a run id (a non-empty string of at most 200 characters). */
export function assertRunId(id: unknown): asserts id is string {
  assertKey("Run id", id)
}
