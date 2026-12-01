/**
 * The replay engine. `executeRun` takes a leased run, replays its journal through the flow
 * function, executes the next operations, and stops when the flow finishes, fails or parks.
 *
 * Journal: the step log rows with status `completed` or `failed` and `seq < run.cursor`.
 * The cursor counts journal entries. Every journal write is a single fenced store commit that
 * appends the row and advances the cursor together, so a position is recorded at most once.
 *
 * Parking: `sleep`, `waitForSignal` and a retry backoff write the wake condition to the run,
 * release the lease and suspend the flow function (its pending promise is abandoned). On the next
 * claim the flow function is invoked again from the top and replays to the same point.
 *
 * Attempts: before a step body runs, its attempt number is recorded on the run (`attempts`) in a
 * fenced commit. A body that never reports back (the process died, the lease was lost, the result
 * could not be recorded) has therefore still used an attempt, and a run whose attempts are used
 * up fails the step instead of running the body again.
 *
 * Decryption: a run whose data cannot be decrypted (`DecryptionError`) is released for
 * `DECRYPT_RETRY_MS` with its attempts untouched (outcome `deferred`) and fails once it has not been
 * decryptable for `DECRYPT_GIVE_UP_MS`, unless `onDecryptionError: "fail"` fails it at once. The
 * first failure time is kept in the run's error text (plaintext, never encrypted) behind
 * `DECRYPT_MARKER` and cleared when the run decrypts again.
 */
import type { CommitWrite, NewStep, StoreAdapter } from "../store/types.js"
import { resolveInstant } from "./duration.js"
import { SENSITIVE_PLACEHOLDER, isSensitive, sensitive as wrapSensitive } from "./envelope.js"
import {
  DecryptionError,
  EncryptionRequiredError,
  FlowCancelledError,
  FlowUsageError,
  LimitExceededError,
  ReplayMismatchError,
  StepFailedError,
  SteadyError,
  errorSummary,
  errorText,
} from "./errors.js"
import type { SteadyEvent } from "./events.js"
import { type FlowRegistry } from "./flow.js"
import { LIMITS, assertJsonSize, assertTextSize, capText, stripNul, summarize } from "./limits.js"
import { assertKey, assertSignalName, assertStepName } from "./validate.js"
import { backoffDelay, resolveRetryPolicy, shouldRetry } from "./retry.js"
import {
  JOURNAL_STATUSES,
  type Duration,
  type FlowContext,
  type RunRecord,
  type StepOptions,
  type StepRecord,
  type WaitOptions,
} from "./types.js"

/** What happened to a run during one execution. */
export type ExecutionStatus =
  /** The flow returned; the run is `completed`. */
  | "completed"
  /** The flow threw (or failed replay); the run is `failed` with the error text. */
  | "failed"
  /** The run parked (sleep, wait, retry backoff) and released its lease. */
  | "parked"
  /** The lease was lost (expired and taken over); nothing more was written. */
  | "lost"
  /** The run was cancelled while this runner held it; the runner stopped at its next write. */
  | "cancelled"
  /** The run could not be decrypted and was released to try again later (see `onDecryptionError`). */
  | "deferred"
  /** The store failed; the lease is left to expire so another tick resumes the run. */
  | "error"

/** Result of `executeRun`. */
export interface ExecutionOutcome {
  runId: string
  flow: string
  status: ExecutionStatus
  error?: string
}

/** Scrubs secrets out of values and texts before they are stored or emitted (see core/redact). */
export interface Scrubber {
  value(value: unknown): unknown
  text(text: string): string
}

const NO_SCRUB: Scrubber = { value: (v) => v, text: (t) => t }

/** Dependencies of the engine. */
export interface EngineDeps {
  store: StoreAdapter
  flows: FlowRegistry
  owner: string
  leaseMs: number
  clock: () => Date
  /** Receives lifecycle events. Must not throw (wrap with `safeEmitter`). */
  emit?: (event: SteadyEvent) => void
  /** Default: no redaction. */
  scrub?: Scrubber
  /** True when the store encrypts payloads at rest. Required for `{ sensitive: true }` steps. */
  encrypted?: boolean
  /**
   * Opens a claimed run (decrypts its input). Called inside `executeRun`, so a run that cannot be
   * decrypted fails on its own instead of stalling the claim. Default: the run as claimed.
   */
  openRun?: (run: RunRecord) => RunRecord
  /** What a `DecryptionError` does to the run. Default `"fail"` here; `createSteady` defaults to `"retry"`. */
  onDecryptionError?: "fail" | "retry"
}

/** How long a run that cannot be decrypted is released before the next try. */
export const DECRYPT_RETRY_MS = 5 * 60_000
/** How long a run may stay undecryptable before it fails. */
export const DECRYPT_GIVE_UP_MS = 24 * 60 * 60_000
/** Prefix of the error text of a run released after a `DecryptionError`; carries the first failure time. */
const DECRYPT_MARKER = "[decrypt-retry since="
const DECRYPT_MARKER_RE = /^\[decrypt-retry since=([^\]]+)\] /

/** When the run first failed to decrypt, from its error text, or null. */
function decryptFailingSince(run: RunRecord): Date | null {
  const match = run.error === null ? null : DECRYPT_MARKER_RE.exec(run.error)
  if (!match) return null
  const since = new Date(match[1]!)
  return Number.isNaN(since.getTime()) ? null : since
}

/**
 * The error text Steady stores: `Name: message`, redacted, without NUL characters, capped to
 * `LIMITS.errorBytes`. Never a stack.
 */
export function storedErrorText(error: unknown, scrub: Scrubber = NO_SCRUB): string {
  return capText(scrub.text(stripNul(errorSummary(error))), LIMITS.errorBytes)
}

/**
 * A Postgres data exception (SQLSTATE class 22, for example an invalid text or JSON value). The
 * same write would fail again, so it fails the run instead of being retried as an outage.
 */
export function isDataException(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === "string" && code.length === 5 && code.startsWith("22")
}

type Suspension =
  | { kind: "parked" }
  | { kind: "lost" }
  | { kind: "fatal"; error: unknown }
  | { kind: "infra"; error: unknown }
  | { kind: "undecryptable"; error: unknown }

/**
 * A promise that never settles, fresh for every suspension. The abandoned flow function awaits it;
 * nothing else references it, so the flow's closure is garbage once the execution returns. (A
 * shared module-level promise would collect one reaction per suspension and keep every abandoned
 * flow alive for the life of the process.)
 */
const never = (): Promise<never> => new Promise<never>(() => {})

const SLEEP = "$sleep"
const signalStep = (name: string) => `$signal:${name}`
const onceStep = (key: string) => `$once:${key}`

/** Normalize a value to what a JSON column returns, so first runs and replays see the same shape. */
export function toJson(value: unknown): unknown {
  if (value === undefined) return null
  const text = JSON.stringify(value)
  return text === undefined ? null : JSON.parse(text)
}

interface WaitResult {
  payload?: unknown
  signalId?: string
  timedOut?: boolean
}

/** Execute a run that `owner` holds the lease on. Never throws. */
export async function executeRun(deps: EngineDeps, claimed: RunRecord): Promise<ExecutionOutcome> {
  let run = claimed
  const { store, owner, clock } = deps
  const scrub = deps.scrub ?? NO_SCRUB
  const emitRaw = deps.emit ?? (() => {})
  const base = { tenant: run.tenant, runId: run.id, flow: run.flow }
  type Payload<E> = E extends SteadyEvent ? Omit<E, "at" | "tenant" | "runId" | "flow"> : never
  const emit = (event: Payload<SteadyEvent>): void => emitRaw({ ...base, at: clock(), ...event } as SteadyEvent)
  const storedError = (error: unknown): string => storedErrorText(error, scrub)
  const outcome = (status: ExecutionStatus, error?: unknown): ExecutionOutcome => ({
    runId: run.id,
    flow: run.flow,
    status,
    ...(error === undefined ? {} : { error: storedError(error) }),
  })
  /** After a refused write: a cancelled run is reported as such, anything else as a lost lease. */
  const lostOrCancelled = async (): Promise<ExecutionOutcome> => {
    try {
      const current = await store.getRun(run.tenant, run.id)
      if (current?.status === "cancelled") return outcome("cancelled", new FlowCancelledError(run.id))
    } catch {
      // Unknown: report the lease as lost.
    }
    return outcome("lost")
  }

  /** Record a terminal state (fenced). A rejected write is reported as lost or cancelled. */
  const terminal = async (write: CommitWrite, status: "completed" | "failed", error?: unknown): Promise<ExecutionOutcome> => {
    let ok: boolean
    try {
      ok = await store.commit(run.tenant, run.id, owner, write)
    } catch (storeError) {
      // A completion the database refuses as data (class 22) would be refused again: fail instead.
      if (status === "completed" && isDataException(storeError)) return fail(storeError)
      return outcome("error", storeError)
    }
    if (!ok) return lostOrCancelled()
    if (status === "completed") emit({ type: "run.completed", output: summarize(write.run?.output ?? null) })
    else emit({ type: "run.failed", error: write.run?.error ?? "" })
    return outcome(status, error)
  }
  /** Fail the run (dead letter) with the error text. */
  const fail = (error: unknown): Promise<ExecutionOutcome> => {
    const now = clock()
    return terminal(
      {
        now,
        run: {
          status: "failed",
          error: storedError(error),
          completedAt: now,
          leaseOwner: null,
          leaseUntil: null,
          wakeAt: null,
          waitingSignal: null,
        },
      },
      "failed",
      error,
    )
  }

  /**
   * A `DecryptionError`: fail the run, or (retry mode) release it for `DECRYPT_RETRY_MS` with its
   * attempts untouched, until it has failed to decrypt for `DECRYPT_GIVE_UP_MS`.
   */
  const undecryptable = async (error: unknown): Promise<ExecutionOutcome> => {
    if (deps.onDecryptionError !== "retry") return fail(error)
    const now = clock()
    const since = decryptFailingSince(run) ?? now
    if (now.getTime() - since.getTime() >= DECRYPT_GIVE_UP_MS) return fail(error)
    const wakeAt = new Date(now.getTime() + DECRYPT_RETRY_MS)
    let ok: boolean
    try {
      ok = await store.commit(run.tenant, run.id, owner, {
        now,
        run: {
          status: "pending",
          wakeAt,
          waitingSignal: null,
          leaseOwner: null,
          leaseUntil: null,
          error: capText(`${DECRYPT_MARKER}${since.toISOString()}] ${storedError(error)}`, LIMITS.errorBytes),
        },
      })
    } catch (storeError) {
      return outcome("error", storeError)
    }
    if (!ok) return lostOrCancelled()
    emit({ type: "run.parked", reason: "retry", wakeAt, signal: null })
    return outcome("deferred", error)
  }

  const flow = deps.flows.get(run.flow)
  if (!flow) return outcome("error", new SteadyError(`Flow "${run.flow}" is not defined in this process`))

  let rows: StepRecord[]
  try {
    // Decrypt here, per run: a run that cannot be decrypted is handled alone (see EngineDeps.openRun).
    if (deps.openRun) run = deps.openRun(run)
    rows = await store.listSteps(run.tenant, run.id)
    if (decryptFailingSince(run)) {
      // It decrypts again: clear the marker, so a later failure starts a fresh 24 hours.
      if (!(await store.commit(run.tenant, run.id, owner, { now: clock(), run: { error: null } }))) return lostOrCancelled()
      run = { ...run, error: null }
    }
  } catch (error) {
    if (error instanceof DecryptionError) return undecryptable(error)
    return outcome("error", error)
  }

  const journal = new Map<number, StepRecord>()
  const parkedRows = new Map<number, StepRecord>()
  const logCounts = new Map<number, number>()
  for (const row of rows) {
    if (JOURNAL_STATUSES.includes(row.status)) {
      if (row.seq < run.cursor) journal.set(row.seq, row)
    } else if (row.status === "parked") {
      parkedRows.set(row.seq, row)
    } else if (row.status === "log") {
      logCounts.set(row.seq, (logCounts.get(row.seq) ?? 0) + 1)
    }
  }

  let cursor = run.cursor
  let attempts = run.attempts
  let seq = 0
  let inFlight: string | null = null
  const logOrdinals = new Map<number, number>()
  let logLines = [...logCounts.values()].reduce((a, b) => a + b, 0)

  let suspension: Suspension | null = null
  let resolveSuspension: (s: Suspension) => void = () => {}
  const suspended = new Promise<Suspension>((resolve) => {
    resolveSuspension = resolve
  })
  const suspend = (s: Suspension): Promise<never> => {
    if (!suspension) {
      suspension = s
      resolveSuspension(s)
    }
    return never()
  }

  /**
   * Run a store call; a store failure suspends the flow instead of reaching user code. An outage
   * leaves the lease to expire (another tick resumes the run). Data that cannot be stored (class
   * 22) would fail the same way again, so it fails the run. Data that cannot be read back
   * (`DecryptionError`) is handled by `onDecryptionError`.
   */
  const io = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call()
    } catch (error) {
      if (error instanceof DecryptionError) return suspend({ kind: "undecryptable", error })
      if (isDataException(error)) return suspend({ kind: "fatal", error })
      return suspend({ kind: "infra", error })
    }
  }
  const commit = async (write: CommitWrite): Promise<void> => {
    const ok = await io(() => store.commit(run.tenant, run.id, owner, write))
    if (!ok) await suspend({ kind: "lost" })
  }
  const journalRow = (
    mySeq: number,
    name: string,
    status: NewStep["status"],
    startedAt: Date,
    finishedAt: Date | null,
    result: unknown,
    error: string | null = null,
    attempt = attempts + 1,
  ): NewStep => ({ seq: mySeq, name, attempt, status, startedAt, finishedAt, result, error })

  /** Record a journal entry at the cursor and advance it. */
  const record = async (
    row: NewStep,
    extra: CommitWrite["run"] = {},
    more: Pick<CommitWrite, "consumeSignalId" | "armSignal" | "timeoutSignal"> = {},
  ): Promise<void> => {
    await commit({
      now: row.finishedAt ?? clock(),
      expectCursor: cursor,
      steps: [row],
      run: { ...extra, cursor: cursor + 1, attempts: 0 },
      ...more,
    })
    cursor += 1
    attempts = 0
  }

  /** Enter an operation: assign its position and check it against the journal. */
  const begin = async (name: string): Promise<{ mySeq: number; entry?: StepRecord; parked?: StepRecord }> => {
    if (suspension) return never()
    if (inFlight !== null) {
      throw new FlowUsageError(
        `"${name}" was called while "${inFlight}" is still running. Await each step before starting the next one; parallel steps are not supported.`,
      )
    }
    // Set synchronously, so a second operation started without awaiting the first is caught.
    inFlight = name
    const mySeq = seq
    seq += 1
    if (mySeq >= LIMITS.maxSteps) {
      return suspend({ kind: "fatal", error: new LimitExceededError("Operations per run", LIMITS.maxSteps) })
    }
    if (mySeq < cursor) {
      const entry = journal.get(mySeq)
      if (!entry) return suspend({ kind: "fatal", error: new SteadyError(`Journal entry #${mySeq} is missing`) })
      if (entry.name !== name) {
        return suspend({ kind: "fatal", error: new ReplayMismatchError(mySeq, entry.name, name) })
      }
      return { mySeq, entry }
    }
    const parked = parkedRows.get(mySeq)
    if (parked && parked.name !== name) {
      return suspend({ kind: "fatal", error: new ReplayMismatchError(mySeq, parked.name, name) })
    }
    return parked ? { mySeq, parked } : { mySeq }
  }

  const park = async (
    write: CommitWrite,
    event: { reason: "sleep" | "signal"; wakeAt: Date | null; signal: string | null },
  ): Promise<never> => {
    await commit(write)
    emit({ type: "run.parked", ...event })
    return suspend({ kind: "parked" })
  }

  const ctx: FlowContext = {
    runId: run.id,
    tenant: run.tenant,
    flow: run.flow,
    key: run.key,

    async step<T>(name: string, fn: () => Promise<T> | T, options?: StepOptions): Promise<T> {
      assertStepName(name)
      const policy = resolveRetryPolicy(flow.retry, options?.retry)
      const isSecret = options?.sensitive === true
      const { mySeq, entry } = await begin(name)
      try {
        if (entry) {
          if (entry.status === "failed") {
            throw new StepFailedError(entry.name, entry.attempt, entry.error ?? "unknown error")
          }
          return (isSensitive(entry.result) ? entry.result.value : entry.result) as T
        }
        if (isSecret && deps.encrypted !== true) {
          // Fail closed before the body runs: a secret result is never stored in plaintext.
          return suspend({ kind: "fatal", error: new EncryptionRequiredError(name) })
        }
        const attempt = attempts + 1
        if (attempt > policy.maxAttempts) {
          // The last allowed attempt started but never reported back: the runner died, lost its
          // lease, or its result could not be recorded. Do not run the body again.
          const now = clock()
          const used = attempts
          const text = storedError(
            new SteadyError(
              `Attempt ${attempts} of step "${name}" did not finish (the runner stopped, lost its lease or could not record the result) and no attempts are left`,
            ),
          )
          await record(journalRow(mySeq, name, "failed", now, now, null, text, used))
          emit({ type: "step.failed", step: name, seq: mySeq, attempt: used, durationMs: 0, error: text, willRetry: false, retryAt: null })
          throw new StepFailedError(name, used, text)
        }
        // Count the attempt before the body runs, so a body that never reports back still used it.
        await commit({ now: clock(), expectCursor: cursor, run: { attempts: attempt } })
        attempts = attempt
        const startedAt = clock()
        emit({ type: "step.started", step: name, seq: mySeq, attempt })
        let failure: { error: unknown; retryable: boolean } | null = null
        let value: unknown = null
        let stored: unknown = null
        try {
          const raw = await fn()
          try {
            // The flow gets what is stored (normalized and redacted), so replays see the same value.
            // A sensitive result is stored whole and encrypted instead of redacted.
            value = isSecret ? toJson(raw) : scrub.value(toJson(raw))
            stored = isSecret ? wrapSensitive(value) : value
            // Results are stored whole (they are the replay value), so an oversize one fails the
            // step without retry instead of being truncated.
            assertJsonSize(`Result of step "${name}"`, stored, LIMITS.resultBytes)
          } catch (error) {
            failure = {
              error:
                error instanceof SteadyError
                  ? error
                  : new SteadyError(`Result of step "${name}" is not JSON serializable: ${errorText(error)}`),
              retryable: false,
            }
          }
        } catch (error) {
          failure = { error, retryable: true }
        }
        if (suspension) return never()
        const finishedAt = clock()
        const durationMs = finishedAt.getTime() - startedAt.getTime()
        if (!failure) {
          await record(journalRow(mySeq, name, "completed", startedAt, finishedAt, stored, null, attempt))
          const shown = isSecret ? SENSITIVE_PLACEHOLDER : summarize(value)
          emit({ type: "step.completed", step: name, seq: mySeq, attempt, durationMs, result: shown })
          return value as T
        }
        // The same text is stored and thrown, so a replayed failure has the same message.
        const text = storedError(failure.error)
        if (failure.retryable && shouldRetry(policy, attempt, failure.error)) {
          const wakeAt = new Date(finishedAt.getTime() + backoffDelay(policy, attempt))
          await commit({
            now: finishedAt,
            expectCursor: cursor,
            steps: [journalRow(mySeq, name, "retrying", startedAt, finishedAt, null, text, attempt)],
            run: { status: "pending", wakeAt, attempts: attempt, leaseOwner: null, leaseUntil: null },
          })
          emit({ type: "step.failed", step: name, seq: mySeq, attempt, durationMs, error: text, willRetry: true, retryAt: wakeAt })
          emit({ type: "run.parked", reason: "retry", wakeAt, signal: null })
          return suspend({ kind: "parked" })
        }
        await record(journalRow(mySeq, name, "failed", startedAt, finishedAt, null, text, attempt))
        emit({ type: "step.failed", step: name, seq: mySeq, attempt, durationMs, error: text, willRetry: false, retryAt: null })
        throw new StepFailedError(name, attempt, text, { cause: failure.error })
      } finally {
        inFlight = null
      }
    },

    async sleep(duration: Duration): Promise<void> {
      resolveInstant(duration, clock()) // validate before taking a position
      const { mySeq, entry, parked } = await begin(SLEEP)
      try {
        if (entry) return
        const now = clock()
        const wakeAt = parked
          ? new Date((parked.result as { wakeAt: string }).wakeAt)
          : resolveInstant(duration, now)
        if (wakeAt.getTime() <= now.getTime()) {
          await record(journalRow(mySeq, SLEEP, "completed", parked?.startedAt ?? now, now, { wakeAt: wakeAt.toISOString() }))
          return
        }
        return park(
          {
            now,
            expectCursor: cursor,
            steps: parked ? [] : [journalRow(mySeq, SLEEP, "parked", now, null, { wakeAt: wakeAt.toISOString() })],
            run: { status: "sleeping", wakeAt, waitingSignal: null, leaseOwner: null, leaseUntil: null },
          },
          { reason: "sleep", wakeAt, signal: null },
        )
      } finally {
        inFlight = null
      }
    },

    async waitForSignal<T = unknown>(name: string, options: WaitOptions = {}): Promise<T | null> {
      assertSignalName(name)
      if (options.timeout !== undefined) resolveInstant(options.timeout, clock())
      const acceptLate = options.acceptLate === true
      const stepName = signalStep(name)
      const { mySeq, entry, parked } = await begin(stepName)
      try {
        if (entry) {
          const result = (entry.result ?? {}) as WaitResult
          return result.timedOut ? null : ((result.payload ?? null) as T | null)
        }
        const now = clock()
        let deadline: Date | null
        if (parked) {
          const stored = (parked.result as { deadline: string | null }).deadline
          deadline = stored ? new Date(stored) : null
        } else {
          deadline = options.timeout === undefined ? null : resolveInstant(options.timeout, now)
        }
        const startedAt = parked?.startedAt ?? now
        // The wait is armed from the moment it started: a signal created since then is for it even
        // if a racing timeout marker flagged it late.
        const armSignal = { name, since: startedAt, acceptLate }
        const signal = await io(() => store.findSignal(run.tenant, run.id, name, { acceptLate, since: startedAt }))
        // Only a signal that arrived by the deadline answers this wait. A later one stays
        // unconsumed (and visible in history) instead of being applied after the fact.
        if (signal && (deadline === null || signal.createdAt.getTime() <= deadline.getTime())) {
          const result: WaitResult = { payload: signal.payload, signalId: signal.id }
          await record(
            journalRow(mySeq, stepName, "completed", startedAt, now, result),
            { waitingSignal: null, wakeAt: null },
            { consumeSignalId: signal.id, armSignal },
          )
          return (signal.payload ?? null) as T | null
        }
        if (deadline !== null && deadline.getTime() <= now.getTime()) {
          // Signals of this name that arrive after the deadline and before the next wait of this
          // name arms are flagged late, so they never answer that later wait.
          await record(
            journalRow(mySeq, stepName, "completed", startedAt, now, { timedOut: true }),
            { waitingSignal: null, wakeAt: null },
            { timeoutSignal: { name, deadline } },
          )
          return null
        }
        return park(
          {
            now,
            expectCursor: cursor,
            armSignal,
            steps: parked
              ? []
              : [
                  journalRow(mySeq, stepName, "parked", now, null, {
                    signal: name,
                    deadline: deadline?.toISOString() ?? null,
                  }),
                ],
            run: { status: "waiting", waitingSignal: name, wakeAt: deadline, leaseOwner: null, leaseUntil: null },
          },
          { reason: "signal", wakeAt: deadline, signal: name },
        )
      } finally {
        inFlight = null
      }
    },

    async once(key: string): Promise<boolean> {
      assertKey("once() key", key)
      const stepName = onceStep(key)
      const { mySeq, entry } = await begin(stepName)
      try {
        if (entry) return entry.result === true
        const now = clock()
        const claimed = await io(() => store.claimOnce(run.tenant, key, run.id, now))
        await record(journalRow(mySeq, stepName, "completed", now, clock(), claimed))
        return claimed
      } finally {
        inFlight = null
      }
    },

    async log(message: string): Promise<void> {
      const text = scrub.text(stripNul(String(message)))
      assertTextSize("Log message", text, LIMITS.logBytes)
      if (suspension) return never()
      if (seq < cursor) return
      const ordinal = logOrdinals.get(seq) ?? 0
      logOrdinals.set(seq, ordinal + 1)
      if (ordinal < (logCounts.get(seq) ?? 0)) return
      // The cap fails the run in the engine; a flow that catches errors cannot log past it.
      if (logLines >= LIMITS.maxLogLines) {
        return suspend({ kind: "fatal", error: new LimitExceededError("Log lines per run", LIMITS.maxLogLines) })
      }
      const now = clock()
      await commit({
        now,
        steps: [{ seq, name: "$log", attempt: 0, status: "log", startedAt: now, finishedAt: now, result: { message: text }, error: null }],
      })
      logLines += 1
    },
  }

  // Keep the lease alive while long step bodies run.
  const heartbeatEvery = Math.max(1_000, Math.floor(deps.leaseMs / 3))
  const heartbeat = setInterval(() => {
    store
      .heartbeat(run.tenant, run.id, owner, new Date(clock().getTime() + deps.leaseMs), clock())
      .then((ok) => {
        if (!ok) void suspend({ kind: "lost" })
      })
      .catch(() => {})
  }, heartbeatEvery)
  heartbeat.unref?.()

  try {
    type Finished = { kind: "done"; value: unknown } | { kind: "threw"; error: unknown }
    const finished: Promise<Finished> = (async () => flow.fn(ctx, run.input))().then(
      (value): Finished => ({ kind: "done", value }),
      (error): Finished => ({ kind: "threw", error }),
    )
    const result = await Promise.race([finished, suspended])

    if (result.kind === "parked") return outcome("parked")
    if (result.kind === "lost") return lostOrCancelled()
    if (result.kind === "infra") return outcome("error", result.error)
    if (result.kind === "undecryptable") return undecryptable(result.error)
    if (result.kind === "fatal" || result.kind === "threw") return fail(result.error)
    // The flow returned. Every recorded position must have been replayed.
    if (seq < cursor) {
      return fail(new ReplayMismatchError(seq, journal.get(seq)?.name ?? "?", null))
    }
    let output: unknown
    try {
      output = scrub.value(toJson(result.value))
    } catch (error) {
      return fail(new SteadyError(`Flow output is not JSON serializable: ${errorText(error)}`))
    }
    try {
      assertJsonSize("Flow output", output, LIMITS.resultBytes)
    } catch (error) {
      return fail(error)
    }
    const now = clock()
    return terminal(
      {
        now,
        run: {
          status: "completed",
          output,
          error: null,
          completedAt: now,
          leaseOwner: null,
          leaseUntil: null,
          wakeAt: null,
          waitingSignal: null,
        },
      },
      "completed",
    )
  } finally {
    clearInterval(heartbeat)
  }
}
