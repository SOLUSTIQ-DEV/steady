/**
 * In-memory store for tests, examples and single-process use. Data is lost when the process exits.
 *
 * Every method yields to the event loop once and then does its work synchronously, so each method
 * is atomic (JavaScript runs one callback at a time) while concurrent callers still interleave
 * between calls, as they would against a database.
 */
import { LimitExceededError, RunNotFoundError } from "../core/errors.js"
import { LIMITS, assertJsonSize, assertStepSize } from "../core/limits.js"
import { JOURNAL_STATUSES, type RunRecord, type RunStatus, type ScheduleRecord, type SignalRecord, type StepRecord } from "../core/types.js"
import {
  ONCE_FLOW,
  type ClaimOptions,
  type CommitWrite,
  type FindSignalOptions,
  type NewRun,
  type RunFilter,
  type RunPatch,
  type ScheduleUpsert,
  type StoreAdapter,
  type SweepOptions,
} from "./types.js"

/** Options of `memoryStore`. */
export interface MemoryStoreOptions {
  /** Yield to the event loop at the start of every call (default true). */
  yieldEachCall?: boolean
}

/** A `StoreAdapter` kept in process memory. */
export interface MemoryStore extends StoreAdapter {
  /** Remove everything. */
  reset(): void
}

const clone = <T>(value: T): T => structuredClone(value)

function applyPatch(run: RunRecord, patch: RunPatch, now: Date): void {
  if (patch.status !== undefined) run.status = patch.status
  if (patch.output !== undefined) run.output = clone(patch.output)
  if (patch.error !== undefined) run.error = patch.error
  if (patch.cursor !== undefined) run.cursor = patch.cursor
  if (patch.wakeAt !== undefined) run.wakeAt = patch.wakeAt ? new Date(patch.wakeAt) : null
  if (patch.waitingSignal !== undefined) run.waitingSignal = patch.waitingSignal
  if (patch.leaseUntil !== undefined) run.leaseUntil = patch.leaseUntil ? new Date(patch.leaseUntil) : null
  if (patch.leaseOwner !== undefined) run.leaseOwner = patch.leaseOwner
  if (patch.attempts !== undefined) run.attempts = patch.attempts
  if (patch.completedAt !== undefined) run.completedAt = patch.completedAt ? new Date(patch.completedAt) : null
  run.updatedAt = new Date(now)
}

function isDue(run: RunRecord, now: number, runSignals: SignalRecord[]): boolean {
  switch (run.status) {
    case "pending":
      return run.wakeAt === null || run.wakeAt.getTime() <= now
    case "sleeping":
      return run.wakeAt !== null && run.wakeAt.getTime() <= now
    case "waiting":
      // Also due when a signal it can take is buffered, even if the wake-up was missed.
      if (run.wakeAt !== null && run.wakeAt.getTime() <= now) return true
      return (
        run.waitingSignal !== null &&
        runSignals.some((s) => s.name === run.waitingSignal && s.consumedAt === null && !s.late)
      )
    case "running":
      return run.leaseUntil !== null && run.leaseUntil.getTime() < now
    default:
      return false
  }
}

/** A signal a wait may consume (see `FindSignalOptions`). */
function eligible(signal: SignalRecord, name: string, options: FindSignalOptions = {}): boolean {
  if (signal.name !== name || signal.consumedAt !== null) return false
  if (!signal.late || options.acceptLate === true) return true
  return options.since !== undefined && signal.createdAt.getTime() >= options.since.getTime()
}

/** The run is leased to `owner` and the lease has not expired at `now`. */
function holdsLease(run: RunRecord, owner: string, now: Date): boolean {
  return (
    run.status === "running" &&
    run.leaseOwner === owner &&
    run.leaseUntil !== null &&
    run.leaseUntil.getTime() > now.getTime()
  )
}

const inTenant = (run: RunRecord, tenant: string | null): boolean => tenant === null || run.tenant === tenant

/** Order of `listRuns`: newest first, then by id descending. Negative when `a` comes first. */
function newestFirst(a: { createdAt: Date; id: string }, b: { createdAt: Date; id: string }): number {
  const byTime = b.createdAt.getTime() - a.createdAt.getTime()
  if (byTime !== 0) return byTime
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
}

function dueOrder(run: RunRecord): number {
  return (run.wakeAt ?? run.leaseUntil ?? run.createdAt).getTime()
}

/** Create an in-memory store. */
export function memoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const yieldEachCall = options.yieldEachCall ?? true
  const runs = new Map<string, RunRecord>()
  const runKeys = new Map<string, string>()
  const steps = new Map<string, StepRecord[]>()
  const signals = new Map<string, SignalRecord[]>()
  const schedules = new Map<string, ScheduleRecord>()
  let stepCounter = 0

  const tick = async (): Promise<void> => {
    if (yieldEachCall) await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const keyOf = (tenant: string, flow: string, key: string) => JSON.stringify([tenant, flow, key])
  const scheduleKeyOf = (tenant: string, key: string) => JSON.stringify([tenant, key])

  const store: MemoryStore = {
    reset() {
      runs.clear()
      runKeys.clear()
      steps.clear()
      signals.clear()
      schedules.clear()
    },

    async migrate() {
      await tick()
    },

    async createRun(input: NewRun) {
      await tick()
      assertJsonSize("Run input", input.input, LIMITS.inputBytes)
      if (input.key !== null) {
        const existingId = runKeys.get(keyOf(input.tenant, input.flow, input.key))
        const existing = existingId ? runs.get(existingId) : undefined
        if (existing) return { run: clone(existing), created: false }
      }
      const now = new Date(input.now)
      const run: RunRecord = {
        id: input.id,
        tenant: input.tenant,
        flow: input.flow,
        key: input.key,
        status: "pending",
        input: clone(input.input),
        output: null,
        error: null,
        cursor: 0,
        wakeAt: input.wakeAt ? new Date(input.wakeAt) : null,
        waitingSignal: null,
        leaseUntil: null,
        leaseOwner: null,
        attempts: 0,
        lastTimeoutAt: {},
        createdAt: now,
        updatedAt: now,
        completedAt: null,
        scheduleId: input.scheduleId,
      }
      runs.set(run.id, run)
      if (input.key !== null) runKeys.set(keyOf(input.tenant, input.flow, input.key), run.id)
      steps.set(run.id, [])
      signals.set(run.id, [])
      return { run: clone(run), created: true }
    },

    async getRun(tenant, id) {
      await tick()
      const run = runs.get(id)
      return run && run.flow !== ONCE_FLOW && inTenant(run, tenant) ? clone(run) : null
    },

    async findRunByKey(tenant, flow, key) {
      await tick()
      if (flow === ONCE_FLOW) return null
      const id = runKeys.get(keyOf(tenant, flow, key))
      const run = id ? runs.get(id) : undefined
      return run ? clone(run) : null
    },

    async listRuns(filter: RunFilter) {
      await tick()
      const statuses = filter.status === undefined ? null : Array.isArray(filter.status) ? filter.status : [filter.status]
      const matched = [...runs.values()]
        .filter(
          (run) =>
            inTenant(run, filter.tenant) &&
            !run.flow.startsWith("$") &&
            (filter.flow === undefined || run.flow === filter.flow) &&
            (filter.key === undefined || run.key === filter.key) &&
            (statuses === null || statuses.includes(run.status)) &&
            (filter.before === undefined || newestFirst(run, filter.before) > 0),
        )
        .sort(newestFirst)
      const sliced = filter.limit === undefined ? matched : matched.slice(0, filter.limit)
      return sliced.map(clone)
    },

    async updateRun(tenant, id, expectStatus, patch) {
      await tick()
      const run = runs.get(id)
      if (!run || run.flow === ONCE_FLOW || !inTenant(run, tenant) || !expectStatus.includes(run.status)) return null
      const { now, ...rest } = patch
      applyPatch(run, rest, now)
      return clone(run)
    },

    async claimDue(options: ClaimOptions) {
      await tick()
      const now = options.now.getTime()
      const exclude = new Set(options.excludeIds ?? [])
      const flows = new Set(options.flows)
      const due = [...runs.values()]
        .filter(
          (run) =>
            !exclude.has(run.id) &&
            flows.has(run.flow) &&
            inTenant(run, options.tenant) &&
            isDue(run, now, signals.get(run.id) ?? []),
        )
        .sort((a, b) => dueOrder(a) - dueOrder(b))
        .slice(0, options.limit)
      const leaseUntil = new Date(now + options.leaseMs)
      for (const run of due) {
        applyPatch(run, { status: "running", leaseOwner: options.owner, leaseUntil }, options.now)
      }
      return due.map(clone)
    },

    async sweepExpired(options: SweepOptions) {
      await tick()
      const now = options.now.getTime()
      const flows = new Set(options.flows)
      let released = 0
      for (const run of runs.values()) {
        if (
          run.status === "running" &&
          flows.has(run.flow) &&
          inTenant(run, options.tenant) &&
          run.leaseUntil !== null &&
          run.leaseUntil.getTime() < now
        ) {
          applyPatch(run, { status: "pending", leaseOwner: null, leaseUntil: null }, options.now)
          released += 1
        }
      }
      return released
    },

    async heartbeat(tenant, runId, owner, leaseUntil, now) {
      await tick()
      const run = runs.get(runId)
      if (!run || run.tenant !== tenant || !holdsLease(run, owner, now)) return false
      run.leaseUntil = new Date(leaseUntil)
      return true
    },

    async commit(tenant, runId, owner, write: CommitWrite) {
      await tick()
      for (const step of write.steps ?? []) assertStepSize(step)
      if (write.run?.output !== undefined) assertJsonSize("Flow output", write.run.output, LIMITS.resultBytes)
      const run = runs.get(runId)
      if (!run || run.tenant !== tenant || !holdsLease(run, owner, write.now)) return false
      if (write.expectCursor !== undefined && run.cursor !== write.expectCursor) return false
      let signal: SignalRecord | undefined
      if (write.consumeSignalId !== undefined) {
        signal = (signals.get(runId) ?? []).find((s) => s.id === write.consumeSignalId)
        if (!signal || signal.consumedAt !== null) return false
      }
      const log = steps.get(runId) ?? []
      for (const step of write.steps ?? []) {
        // A journal row is only valid at the current cursor, and the same write must advance the
        // cursor past it. This keeps one live journal row per position.
        if (JOURNAL_STATUSES.includes(step.status)) {
          if (step.seq !== run.cursor || write.run?.cursor !== run.cursor + 1) return false
        }
      }
      if (signal) signal.consumedAt = new Date(write.now)
      const runSignals = signals.get(runId) ?? []
      if (write.timeoutSignal) {
        const { name, deadline } = write.timeoutSignal
        run.lastTimeoutAt = { ...run.lastTimeoutAt, [name]: deadline.toISOString() }
        // The wait has decided: every unconsumed signal of this name is late, whatever its createdAt.
        for (const s of runSignals) {
          if (s.name === name && s.consumedAt === null) s.late = true
        }
      }
      if (write.armSignal) {
        const { name, since } = write.armSignal
        const rest = { ...run.lastTimeoutAt }
        delete rest[name]
        run.lastTimeoutAt = rest
        for (const s of runSignals) {
          if (s.name === name && s.consumedAt === null && s.createdAt.getTime() >= since.getTime()) s.late = false
        }
      }
      for (const step of write.steps ?? []) {
        stepCounter += 1
        log.push({ id: String(stepCounter), runId, ...clone(step) })
      }
      steps.set(runId, log)
      if (write.run) {
        applyPatch(run, write.run, write.now)
        if ((run.status as RunStatus) === "waiting" && run.waitingSignal !== null) {
          const name = run.waitingSignal
          const pending = runSignals.some((s) => eligible(s, name, write.armSignal ?? {}))
          if (pending) run.wakeAt = new Date(write.now)
        }
      } else {
        run.updatedAt = new Date(write.now)
      }
      return true
    },

    async listSteps(tenant, runId) {
      await tick()
      const run = runs.get(runId)
      if (!run || !inTenant(run, tenant)) return []
      return (steps.get(runId) ?? []).map(clone)
    },

    async addSignal({ id, tenant, runId, name, payload, now }) {
      await tick()
      assertJsonSize("Signal payload", payload, LIMITS.signalBytes)
      const run = runs.get(runId)
      if (!run || run.flow === ONCE_FLOW || run.tenant !== tenant) throw new RunNotFoundError(runId)
      const buffered = (signals.get(runId) ?? []).filter((s) => s.consumedAt === null).length
      if (buffered >= LIMITS.maxBufferedSignals) {
        throw new LimitExceededError("Buffered signals of run " + runId, LIMITS.maxBufferedSignals)
      }
      const waitingOnIt = run.status === "waiting" && run.waitingSignal === name
      const record: SignalRecord = {
        id,
        runId,
        name,
        payload: clone(payload),
        late: run.lastTimeoutAt[name] !== undefined && !waitingOnIt,
        createdAt: new Date(now),
        consumedAt: null,
      }
      const list = signals.get(runId) ?? []
      list.push(record)
      signals.set(runId, list)
      let woke = false
      if (waitingOnIt) {
        run.wakeAt = new Date(now)
        run.updatedAt = new Date(now)
        woke = true
      }
      return { signal: clone(record), woke }
    },

    async findSignal(tenant, runId, name, options = {}) {
      await tick()
      const run = runs.get(runId)
      if (!run || run.tenant !== tenant) return null
      const found = (signals.get(runId) ?? []).find((s) => eligible(s, name, options))
      return found ? clone(found) : null
    },

    async listSignals(tenant, runId) {
      await tick()
      const run = runs.get(runId)
      if (!run || !inTenant(run, tenant)) return []
      return (signals.get(runId) ?? []).map(clone)
    },

    async claimOnce(tenant, key, runId, now) {
      await tick()
      // Same shape as Postgres: a completed `$once` row keyed (tenant, "$once", key) that names its holder.
      const k = keyOf(tenant, ONCE_FLOW, key)
      const existingId = runKeys.get(k)
      if (existingId !== undefined) {
        return (runs.get(existingId)?.output as { runId?: string } | null)?.runId === runId
      }
      const at = new Date(now)
      const row: RunRecord = {
        id: globalThis.crypto.randomUUID(),
        tenant,
        flow: ONCE_FLOW,
        key,
        status: "completed",
        input: null,
        output: { runId },
        error: null,
        cursor: 0,
        wakeAt: null,
        waitingSignal: null,
        leaseUntil: null,
        leaseOwner: null,
        attempts: 0,
        lastTimeoutAt: {},
        createdAt: at,
        updatedAt: at,
        completedAt: at,
        scheduleId: null,
      }
      runs.set(row.id, row)
      runKeys.set(k, row.id)
      return true
    },

    async upsertSchedule(input: ScheduleUpsert) {
      await tick()
      assertJsonSize("Schedule input", input.input, LIMITS.inputBytes)
      const k = scheduleKeyOf(input.tenant, input.key)
      const existing = schedules.get(k)
      const now = new Date(input.now)
      const record: ScheduleRecord = {
        id: existing?.id ?? input.id,
        tenant: input.tenant,
        flow: input.flow,
        cron: input.cron,
        tz: input.tz,
        input: clone(input.input),
        key: input.key,
        nextAt: new Date(input.nextAt),
        lastRunId: existing?.lastRunId ?? null,
        enabled: input.enabled,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      schedules.set(k, record)
      return clone(record)
    },

    async getSchedule(tenant, key) {
      await tick()
      const found = schedules.get(scheduleKeyOf(tenant, key))
      return found ? clone(found) : null
    },

    async listSchedules(tenant) {
      await tick()
      return [...schedules.values()].filter((s) => tenant === null || s.tenant === tenant).map(clone)
    },

    async deleteSchedule(tenant, key) {
      await tick()
      return schedules.delete(scheduleKeyOf(tenant, key))
    },

    async dueSchedules(now, tenant, flows) {
      await tick()
      const flowSet = new Set(flows)
      return [...schedules.values()]
        .filter(
          (s) =>
            s.enabled &&
            flowSet.has(s.flow) &&
            (tenant === null || s.tenant === tenant) &&
            s.nextAt.getTime() <= now.getTime(),
        )
        .sort((a, b) => a.nextAt.getTime() - b.nextAt.getTime())
        .map(clone)
    },

    async advanceSchedule(tenant, id, expectNextAt, nextAt, lastRunId, now) {
      await tick()
      const schedule = [...schedules.values()].find((s) => s.id === id && s.tenant === tenant)
      if (!schedule || schedule.nextAt.getTime() !== expectNextAt.getTime()) return false
      schedule.nextAt = new Date(nextAt)
      schedule.lastRunId = lastRunId
      schedule.updatedAt = new Date(now)
      return true
    },
  }
  return store
}
