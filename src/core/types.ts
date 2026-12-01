/**
 * Core types shared by the engine, the stores and the public API.
 */

/** Lifecycle of a run. `completed`, `failed` and `cancelled` are terminal. */
export type RunStatus =
  | "pending"
  | "running"
  | "sleeping"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"

/** Statuses a run never leaves on its own. */
export const TERMINAL_STATUSES: readonly RunStatus[] = ["completed", "failed", "cancelled"]

/** True when the status is terminal. */
export function isTerminal(status: RunStatus): boolean {
  return TERMINAL_STATUSES.includes(status)
}

/** One durable execution of a flow. Mirrors a `steady_runs` row. */
export interface RunRecord {
  id: string
  tenant: string
  flow: string
  /** Idempotency key, unique per (tenant, flow) when set. */
  key: string | null
  status: RunStatus
  input: unknown
  output: unknown
  /** Error text of a failed run (dead letter). */
  error: string | null
  /** Number of journal entries (completed or finally failed operations). */
  cursor: number
  /** When a parked run becomes due again. */
  wakeAt: Date | null
  /** Signal name the run waits for, while status is `waiting`. */
  waitingSignal: string | null
  leaseUntil: Date | null
  leaseOwner: string | null
  /** Failed attempts of the operation at the cursor (reset when it completes). */
  attempts: number
  /**
   * Per signal name, the deadline of the last `waitForSignal` of that name that timed out (ISO).
   * Removed when the next wait of that name arms. While set, new signals of that name are `late`.
   */
  lastTimeoutAt: Record<string, string>
  createdAt: Date
  updatedAt: Date
  completedAt: Date | null
  scheduleId: string | null
}

/**
 * Status of a row in the step log.
 * - `completed`: journal entry, the recorded result is replayed.
 * - `failed`: journal entry for a step whose retries are exhausted; replays as a thrown `StepFailedError`.
 * - `retrying`: an attempt failed and the run was re-parked with backoff (audit only).
 * - `parked`: a `sleep` or `waitForSignal` parked the run (audit and wake bookkeeping).
 * - `log`: a message written with `f.log` (audit only).
 */
export type StepStatus = "completed" | "failed" | "retrying" | "parked" | "log"

/** Statuses that form the replay journal. */
export const JOURNAL_STATUSES: readonly StepStatus[] = ["completed", "failed"]

/** One row of the append-only step log. Mirrors a `steady_steps` row. */
export interface StepRecord {
  id: string
  runId: string
  /** Position of the operation in the flow (0 based). */
  seq: number
  name: string
  attempt: number
  status: StepStatus
  startedAt: Date
  finishedAt: Date | null
  result: unknown
  error: string | null
}

/** A signal sent to a run. Mirrors a `steady_signals` row. */
export interface SignalRecord {
  id: string
  runId: string
  name: string
  payload: unknown
  /**
   * True when the signal arrived after a wait of this name timed out and before the next wait of
   * this name armed. A late signal is kept (visible in history) but only a wait with
   * `acceptLate: true` consumes it.
   */
  late: boolean
  createdAt: Date
  consumedAt: Date | null
}

/** A cron schedule that starts runs of a flow. Mirrors a `steady_schedules` row. */
export interface ScheduleRecord {
  id: string
  tenant: string
  flow: string
  cron: string
  tz: string
  input: unknown
  /** Unique per tenant. */
  key: string
  nextAt: Date
  lastRunId: string | null
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

/**
 * A span of time or a point in time.
 * - string: `"500ms"`, `"30s"`, `"20m"`, `"2h"`, `"2d"`, `"1w"`, combinations like `"1h30m"`, or digits only (milliseconds)
 * - number: milliseconds
 * - Date: an absolute instant
 */
export type Duration = string | number | Date

/** How a failing step is retried. */
export interface RetryPolicy {
  /** Total attempts including the first one. `1` means no retry. */
  maxAttempts: number
  /** Delay before the second attempt; doubles on every further attempt. */
  backoffMs: number
  /** Upper bound for the delay. */
  maxBackoffMs: number
  /** Return true for errors that must not be retried. */
  nonRetryable?: (error: unknown) => boolean
}

/** Options of `f.step`. */
export interface StepOptions {
  retry?: Partial<RetryPolicy>
  /**
   * The result holds a secret the flow needs (an access token, a signed link). It is stored only
   * encrypted and is NOT redacted, so the flow receives the real value on the first run and on
   * replay. `history()` and `onEvent` show `"[sensitive]"` in its place. Requires
   * `createSteady({ encryption })`: without it the step body does not run, nothing is stored and
   * the run fails with `EncryptionRequiredError`. Default false (results are redacted before store).
   */
  sensitive?: boolean
}

/** Options of `f.waitForSignal`. */
export interface WaitOptions {
  /** Resume with `null` when no signal arrived within this span (or by this date). */
  timeout?: Duration
  /**
   * Also accept a signal flagged `late` (one that arrived after an earlier wait of this name timed
   * out, before this wait started). Default false: such a signal never answers a later wait.
   */
  acceptLate?: boolean
}

/** The context a flow function receives. Every method must be awaited before the next one is called. */
export interface FlowContext {
  readonly runId: string
  readonly tenant: string
  readonly flow: string
  readonly key: string | null
  /**
   * Run `fn` once and remember its result. On replay the recorded result is returned without running `fn`.
   * The body may run more than once only if the process dies between finishing it and recording the
   * result, so it must be idempotent. The result must be JSON serializable (`undefined` becomes `null`).
   */
  step<T>(name: string, fn: () => Promise<T> | T, options?: StepOptions): Promise<T>
  /** Park the run for a span of time or until a date. */
  sleep(duration: Duration): Promise<void>
  /**
   * Park the run until a signal with this name arrives, and return its payload.
   * Returns `null` when the timeout passes first. Signals sent before the wait are buffered.
   */
  waitForSignal<T = unknown>(name: string, options?: WaitOptions): Promise<T | null>
  /** True exactly once per key within the tenant, across all runs. The answer is recorded and replayed. */
  once(key: string): Promise<boolean>
  /** Append a message to the run's history. Messages are not repeated on replay. */
  log(message: string): Promise<void>
}

/** The body of a flow. Code outside `f.*` calls re-runs on every resume and must be deterministic. */
export type FlowFn<I, O> = (f: FlowContext, input: I) => Promise<O> | O

/** A named flow, returned by `defineFlow`. */
export interface Flow<I = unknown, O = unknown> {
  readonly name: string
  readonly fn: FlowFn<I, O>
  /** Default retry policy for every step of this flow. */
  readonly retry?: Partial<RetryPolicy>
}

/** Any flow, whatever its input and output types. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyFlow = Flow<any, any>

/** Input type of a flow. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FlowInput<F> = F extends Flow<infer I, any> ? I : never

/** Output type of a flow. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FlowOutput<F> = F extends Flow<any, infer O> ? O : never
