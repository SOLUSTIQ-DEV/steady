/**
 * Errors thrown by Steady. All of them extend `SteadyError`.
 */

/** Base class of every error Steady throws. */
export class SteadyError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = new.target.name
  }
}

/**
 * The flow code no longer matches the recorded journal: on replay, the operation at a position
 * has a different name than the one recorded. The run fails with this error.
 */
export class ReplayMismatchError extends SteadyError {
  constructor(
    readonly seq: number,
    readonly expected: string | null,
    readonly actual: string | null,
  ) {
    super(
      expected === null
        ? `Replay mismatch at step #${seq}: the journal has no entry here but the flow called "${actual}". The flow code changed since this run started.`
        : actual === null
          ? `Replay mismatch at step #${seq}: the journal recorded "${expected}" but the flow finished without calling it. The flow code changed since this run started.`
          : `Replay mismatch at step #${seq}: the journal recorded "${expected}" but the flow called "${actual}". Code between steps must be deterministic, and a renamed step is a new step.`,
    )
  }
}

/** A step failed and its retry policy is exhausted (or the error was non-retryable). */
export class StepFailedError extends SteadyError {
  constructor(
    readonly step: string,
    readonly attempts: number,
    readonly errorText: string,
    options?: { cause?: unknown },
  ) {
    super(`Step "${step}" failed after ${attempts} attempt${attempts === 1 ? "" : "s"}: ${errorText}`, options)
  }
}

/**
 * The run was cancelled. A runner that was executing it stops at its next write and reports this
 * as the error of its `cancelled` outcome.
 */
export class FlowCancelledError extends SteadyError {
  constructor(readonly runId: string) {
    super(`Run ${runId} was cancelled`)
  }
}

/** No run matches the given id or (flow, key). */
export class RunNotFoundError extends SteadyError {
  constructor(readonly target: string) {
    super(`Run not found: ${target}`)
  }
}

/** A flow name is unknown to this Steady instance, or defined twice. */
export class FlowDefinitionError extends SteadyError {}

/** A duration string or value could not be parsed. */
export class InvalidDurationError extends SteadyError {
  constructor(readonly input: unknown) {
    super(`Invalid duration: ${JSON.stringify(input)}. Use milliseconds, a Date, or a string like "500ms", "30s", "20m", "2h", "2d", "1w", "1h30m".`)
  }
}

/** A cron expression or time zone is invalid, or the expression never matches. */
export class InvalidCronError extends SteadyError {}

/** The flow broke a usage rule of the context (for example, two steps started without awaiting). */
export class FlowUsageError extends SteadyError {}

/** Turn any thrown value into readable error text (the message only). */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message || error.name
  if (typeof error === "string") return error
  try {
    return JSON.stringify(error) ?? String(error)
  } catch {
    return String(error)
  }
}

/**
 * The text Steady records for an error: `Name: message`. Never the stack. Callers redact and cap
 * it before it is stored (see `LIMITS.errorBytes`).
 */
export function errorSummary(error: unknown): string {
  if (error instanceof Error) {
    const name = typeof error.name === "string" && error.name !== "" ? error.name : "Error"
    return error.message ? `${name}: ${error.message}` : name
  }
  return `Error: ${errorText(error)}`
}

/** Stored data could not be decrypted: the encryption key is wrong or missing, or the data was altered. */
export class DecryptionError extends SteadyError {}

/**
 * A step marked `{ sensitive: true }` ran on an instance without `encryption`. The step body did
 * not run and nothing was stored; the run fails (configure a key, then `retryNow`).
 */
export class EncryptionRequiredError extends SteadyError {
  constructor(readonly step: string) {
    super(
      `Step "${step}" is marked sensitive, so its result is stored only encrypted, but this Steady instance has no encryption key configured. The step did not run and nothing was stored.`,
    )
  }
}

/** A per-run cap was reached (operations, log lines or buffered signals). The run or call fails closed. */
export class LimitExceededError extends SteadyError {
  constructor(
    readonly kind: string,
    readonly limit: number,
  ) {
    super(`${kind}: the limit of ${limit} is reached. Nothing more was stored.`)
  }
}

/** A name, key or id passed to Steady is not valid. Nothing was stored. */
export class ValidationError extends SteadyError {}

/** A payload is larger than its limit. Nothing was stored. */
export class PayloadTooLargeError extends SteadyError {
  constructor(
    readonly kind: string,
    readonly bytes: number,
    readonly limit: number,
  ) {
    super(`${kind} is ${bytes} bytes, over the limit of ${limit} bytes. Nothing was stored.`)
  }
}

/** A call named a tenant this instance may not touch, or a cross-tenant instance was misconfigured. */
export class TenantAccessError extends SteadyError {}
