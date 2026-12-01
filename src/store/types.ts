/**
 * The storage contract. The engine is store agnostic; every method below must be atomic on its own.
 * The in-memory store implements it for tests and local use; the Postgres store implements each
 * method as one SQL statement (atomic by itself), with row locks and `FOR UPDATE SKIP LOCKED`.
 *
 * Tenancy: every method takes the tenant and must only touch rows of that tenant. A `null` tenant
 * (where a signature allows it) means every tenant; `createSteady` only passes `null` for an
 * instance created with `tenant: "*"` and `allowCrossTenant: true`.
 *
 * Payload limits (`LIMITS` in core/limits) are checked by core and again by every store before it
 * writes: an oversize payload throws `PayloadTooLargeError` and nothing is stored.
 */
import type {
  RunRecord,
  RunStatus,
  ScheduleRecord,
  SignalRecord,
  StepRecord,
  StepStatus,
} from "../core/types.js"

/** A run to insert. */
export interface NewRun {
  id: string
  tenant: string
  flow: string
  key: string | null
  input: unknown
  /** When the run becomes due; `null` means now. */
  wakeAt: Date | null
  scheduleId: string | null
  now: Date
}

/** A step log row to append. `id` is assigned by the store. */
export interface NewStep {
  seq: number
  name: string
  attempt: number
  status: StepStatus
  startedAt: Date
  finishedAt: Date | null
  result: unknown
  error: string | null
}

/** Fields of a run the engine may change. Omitted fields are left as they are. */
export interface RunPatch {
  status?: RunStatus
  output?: unknown
  error?: string | null
  cursor?: number
  wakeAt?: Date | null
  waitingSignal?: string | null
  leaseUntil?: Date | null
  leaseOwner?: string | null
  attempts?: number
  completedAt?: Date | null
}

/**
 * One atomic write by the lease holder of a run. The store applies it only when the run is
 * `running`, `leaseOwner` equals `owner`, and (when given) `cursor` equals `expectCursor`;
 * otherwise it writes nothing and returns `false`.
 */
export interface CommitWrite {
  now: Date
  expectCursor?: number
  steps?: NewStep[]
  run?: RunPatch
  /** Mark this signal consumed. The commit fails if it is already consumed or belongs to another run. */
  consumeSignalId?: string
  /**
   * A wait of this signal name armed (it consumes a signal now, or parks). The store removes the
   * name from `lastTimeoutAt` and clears `late` on unconsumed signals of this name created at or
   * after `since` (the moment the wait started). When the patch parks the run as `waiting`, a
   * signal counts as already present if it is unconsumed and not late, or `acceptLate` is true, or
   * it was created at or after `since`.
   */
  armSignal?: { name: string; since: Date; acceptLate: boolean }
  /**
   * A wait of this signal name timed out at `deadline`. The store sets `lastTimeoutAt[name]` to it
   * and flags every unconsumed signal of this name as `late` (the wait has decided; `createdAt` is
   * the sender's clock and is not consulted).
   */
  timeoutSignal?: { name: string; deadline: Date }
}

/** Options of `findSignal`. */
export interface FindSignalOptions {
  /** Also return signals flagged `late`. */
  acceptLate?: boolean
  /** A late signal created at or after this instant is still eligible (it arrived after the wait started). */
  since?: Date
}

/** A signal to store. */
export interface NewSignal {
  id: string
  tenant: string
  runId: string
  name: string
  payload: unknown
  now: Date
}

/** Filter for `listRuns`. */
export interface RunFilter {
  /** `null` means every tenant. */
  tenant: string | null
  flow?: string
  status?: RunStatus | RunStatus[]
  key?: string
  /** At most this many runs. Default: all. */
  limit?: number
  /**
   * Keyset paging: only runs that sort after this one in the order of `listRuns` (created
   * before it, or at the same instant with a smaller id).
   */
  before?: { createdAt: Date; id: string }
}

/** Options for `sweepExpired`. */
export interface SweepOptions {
  now: Date
  /** `null` means every tenant. */
  tenant: string | null
  flows: string[]
}

/** Options for `claimDue`. */
export interface ClaimOptions {
  now: Date
  limit: number
  leaseMs: number
  owner: string
  /** `null` means every tenant. */
  tenant: string | null
  /** Only claim runs of these flows (the flows this process can execute). */
  flows: string[]
  /** Never claim these run ids (runs this tick already executed). */
  excludeIds?: string[]
}

/** A schedule to insert or replace (matched on tenant + key). */
export interface ScheduleUpsert {
  id: string
  tenant: string
  flow: string
  cron: string
  tz: string
  input: unknown
  key: string
  nextAt: Date
  enabled: boolean
  now: Date
}

/** Everything the engine needs from storage. */
export interface StoreAdapter {
  /** Create tables and indexes if missing. Safe to call on every boot. */
  migrate(): Promise<void>

  /**
   * Insert a run, or return the existing one when a run with the same (tenant, flow, key) exists.
   * Must be enforced by a unique constraint (not read then write) so concurrent calls create one run.
   * An existing run is returned untouched.
   */
  createRun(run: NewRun): Promise<{ run: RunRecord; created: boolean }>
  getRun(tenant: string | null, id: string): Promise<RunRecord | null>
  findRunByKey(tenant: string, flow: string, key: string): Promise<RunRecord | null>
  /** Runs, newest first (`createdAt` then `id`, descending). Internal rows (flow names starting with `$`) are never listed. */
  listRuns(filter: RunFilter): Promise<RunRecord[]>
  /**
   * Administrative update (cancel, retry now). Applied only when the current status is one of
   * `expectStatus`. Returns the updated run, or `null` when the run is missing or the status did not match.
   */
  updateRun(
    tenant: string | null,
    id: string,
    expectStatus: RunStatus[],
    patch: RunPatch & { now: Date },
  ): Promise<RunRecord | null>

  /**
   * Atomically lease up to `limit` due runs to `owner` (status becomes `running`, lease until
   * `now + leaseMs`). Due means:
   * - `pending`, `sleeping` or `waiting` with `wakeAt` null (pending only) or `wakeAt <= now`, or
   * - `waiting` with an unconsumed, not late signal of `waitingSignal` (a missed wake-up), or
   * - `running` with an expired lease (`leaseUntil < now`): its runner died.
   * Two concurrent callers never receive the same run. The runs are returned as stored: a wrapping
   * store that encrypts returns them still sealed, and the engine opens each one itself.
   */
  claimDue(options: ClaimOptions): Promise<RunRecord[]>
  /**
   * Release the leases that expired before `now` (`running` runs whose runner died): such runs go
   * back to `pending` with no owner, so the next claim picks them up. Returns how many were released.
   */
  sweepExpired(options: SweepOptions): Promise<number>
  /** Extend a lease. Returns false when `owner` no longer holds a live lease (`leaseUntil > now`). */
  heartbeat(tenant: string, runId: string, owner: string, leaseUntil: Date, now: Date): Promise<boolean>
  /**
   * Fenced write by the lease holder, see `CommitWrite`. Applied only when the run is `running`,
   * `leaseOwner` is `owner` and the lease is live (`leaseUntil > write.now`). When the patch parks
   * the run as `waiting` on a signal that is already present (see `CommitWrite.armSignal`), the
   * store sets `wakeAt` to `now` so the signal is not missed.
   */
  commit(tenant: string, runId: string, owner: string, write: CommitWrite): Promise<boolean>
  /** Every step log row of a run, ordered by insertion. */
  listSteps(tenant: string | null, runId: string): Promise<StepRecord[]>

  /**
   * Store a signal. It is flagged `late` when the run has `lastTimeoutAt[name]` set. If the run is
   * `waiting` on this name, set its `wakeAt` to `now` in the same atomic operation and report
   * `woke: true`. Throws `RunNotFoundError` when the run does not exist in the tenant.
   */
  addSignal(signal: NewSignal): Promise<{ signal: SignalRecord; woke: boolean }>
  /** The oldest unconsumed eligible signal of a run with this name (see `FindSignalOptions`). */
  findSignal(tenant: string, runId: string, name: string, options?: FindSignalOptions): Promise<SignalRecord | null>
  /** Every signal of a run, in arrival order. */
  listSignals(tenant: string | null, runId: string): Promise<SignalRecord[]>

  /**
   * Claim a tenant-wide once key. True for the first run that claims it, and again for that same
   * run. Stored as a `steady_runs` row with flow `$once`, made atomic by the (tenant, flow, key)
   * unique constraint.
   */
  claimOnce(tenant: string, key: string, runId: string, now: Date): Promise<boolean>

  upsertSchedule(schedule: ScheduleUpsert): Promise<ScheduleRecord>
  getSchedule(tenant: string, key: string): Promise<ScheduleRecord | null>
  listSchedules(tenant: string | null): Promise<ScheduleRecord[]>
  deleteSchedule(tenant: string, key: string): Promise<boolean>
  /** Enabled schedules with `nextAt <= now`, for the given flows. */
  dueSchedules(now: Date, tenant: string | null, flows: string[]): Promise<ScheduleRecord[]>
  /**
   * Compare and set: move `nextAt` from `expectNextAt` to `nextAt` and record the run.
   * Returns false when another runner already advanced it.
   */
  advanceSchedule(
    tenant: string,
    id: string,
    expectNextAt: Date,
    nextAt: Date,
    lastRunId: string | null,
    now: Date,
  ): Promise<boolean>
}

/** Flow name of the rows that hold `once()` claims in `steady_runs`. */
export const ONCE_FLOW = "$once"
