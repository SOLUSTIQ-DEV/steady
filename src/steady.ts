/**
 * `createSteady()`: the public entry point that wires a store, a flow registry and the engine.
 */
import { assertTimeZone, nextAt, parseCron } from "./core/cron.js"
import { resolveInstant } from "./core/duration.js"
import { NO_CIPHER, createCipher, type EncryptionOptions } from "./core/crypto.js"
import { executeRun, storedErrorText, toJson, type ExecutionOutcome } from "./core/engine.js"
import { DecryptionError, FlowDefinitionError, RunNotFoundError, SteadyError, TenantAccessError, ValidationError } from "./core/errors.js"
import { safeEmitter, type EventHook } from "./core/events.js"
import { FlowRegistry, createFlow, type DefineFlowOptions } from "./core/flow.js"
import { SENSITIVE_PLACEHOLDER, isSensitive } from "./core/envelope.js"
import { buildTimeline, type TimelineEntry } from "./core/history.js"
import { LIMITS, assertJsonSize, summarize } from "./core/limits.js"
import { createRedactor, type RedactOptions } from "./core/redact.js"
import { assertFlowName, assertKey, assertRunId, assertSignalName } from "./core/validate.js"
import {
  JOURNAL_STATUSES,
  type AnyFlow,
  type Duration,
  type Flow,
  type FlowFn,
  type FlowInput,
  type RunRecord,
  type RunStatus,
  type ScheduleRecord,
  type SignalRecord,
  type StepRecord,
} from "./core/types.js"
import { postgresStore } from "./store/postgres.js"
import { openRun, openSchedule, secureStore } from "./store/secure.js"
import type { SqlAdapter } from "./store/sql.js"
import type { StoreAdapter } from "./store/types.js"

/** Options of `createSteady`. */
export interface SteadyOptions {
  /**
   * Where runs, steps, signals and schedules live: a `StoreAdapter` (for example `memoryStore()`),
   * or a `SqlAdapter` (`pgAdapter`, `postgresAdapter`, `neonAdapter`), which is wrapped into the
   * Postgres store.
   */
  db: StoreAdapter | SqlAdapter
  /**
   * The tenant this instance serves. Default `"default"`. Every call is limited to it; a call that
   * names another tenant throws `TenantAccessError`. `"*"` serves every tenant and requires
   * `allowCrossTenant: true`; writes then must name their tenant.
   */
  tenant?: string
  /** Required together with `tenant: "*"`. Has no effect otherwise. */
  allowCrossTenant?: boolean
  /** Lease owner name of this process. Default: a random id per instance. */
  owner?: string
  /** Time source, for tests. Default `() => new Date()`. */
  clock?: () => Date
  /**
   * Lifecycle events for logging and metrics (see `SteadyEvent`). Payloads are redacted and
   * summarized to 8 KB. The hook is not awaited, and an error it throws is ignored.
   */
  onEvent?: EventHook
  /**
   * Secret redaction, applied before anything is stored or emitted: inputs, step results, outputs
   * and signal payloads (by property name, at any depth) and error and log texts. By default a
   * property is redacted when its name (camelCase and separators split) is, or ends with,
   * password, passwd, secret, token, api key, private key, authorization, cookie or credential,
   * except usage counts such as `inputTokens` (`DEFAULT_REDACT_PATTERNS`, `DEFAULT_REDACT_ALLOW`). `false` turns it off. The flow receives the redacted value too, so
   * first run and replay agree; pass references to secrets, not secrets.
   */
  redact?: RedactOptions | false
  /**
   * Encrypt run inputs and outputs, step results, signal payloads and schedule inputs at rest with
   * AES-256-GCM. Transparent to the API. Without it, reading encrypted rows throws `DecryptionError`;
   * with it, reading a row that is not encrypted throws `DecryptionError` too, unless
   * `allowPlaintext: true` (migration mode). Required for steps marked `{ sensitive: true }`
   * (stored encrypted, not redacted).
   */
  encryption?: EncryptionOptions
  /**
   * What a runner does with a claimed run it cannot decrypt (wrong or missing key, plaintext row
   * under strict encryption, altered data). AES-GCM cannot tell a wrong key from tampering, so the
   * default `"retry"` releases the run for 5 minutes (attempts untouched) and reports it in the
   * tick's `errors[]`; a misconfigured runner then cannot dead-letter in-flight runs. After 24 hours
   * of failed decryption the run fails. `"fail"` fails the run at once.
   */
  onDecryptionError?: "fail" | "retry"
}

/** Options of `start`. */
export interface StartOptions {
  /**
   * Idempotency key, unique per (tenant, flow). Starting again with the same key returns the
   * existing run. Keys starting with `schedule:` are reserved for schedule firings. Keys are stored
   * in plaintext: use an opaque id, not an e-mail address or other personal data.
   */
  key?: string
  tenant?: string
  /** Do not run before this span from now, or this date. */
  delay?: Duration
}

/** A run returned by `start`, with whether this call created it. */
export type StartedRun = RunRecord & { created: boolean }

/** Who a signal is for: a run id, or a flow and idempotency key. */
export type SignalTarget = string | { flow: string | AnyFlow; key: string; tenant?: string }

/** Result of `signal`. */
export interface SignalResult {
  runId: string
  signalId: string
  /** True when the run was waiting for this signal and is now due. */
  woke: boolean
}

/** Options of `schedule`. */
export interface ScheduleOptions<I = unknown> {
  /** IANA time zone the cron expression is read in. Default `"UTC"`. */
  tz?: string
  /** Input of every run the schedule starts. */
  input?: I
  /** Unique per tenant. Default: the flow name. */
  key?: string
  tenant?: string
  /** Default true. */
  enabled?: boolean
}

/** Options of `tick`. */
export interface TickOptions {
  /** Runs executed in parallel. Default 4. */
  concurrency?: number
  /** Lease length; a runner that dies loses its runs after this long. Default 60000. */
  leaseMs?: number
  /** Tenant to serve; `null` serves every tenant (cross-tenant instances only). Default: the instance tenant. */
  tenant?: string | null
  /** Lease owner for this tick. Default: the instance owner. */
  owner?: string
  /** Stop after executing this many runs. Default: no limit (each run executes at most once per tick). */
  maxRuns?: number
  /** Fire due schedules first. Default true. */
  schedules?: boolean
}

/** Result of `tick`. */
export interface TickResult {
  /** Runs started by schedules in this tick. */
  scheduled: number
  /** Expired leases released before claiming (runs whose runner died); they are claimed again in this tick. */
  swept: number
  /** Runs claimed and executed. */
  claimed: number
  completed: number
  failed: number
  parked: number
  lost: number
  /** Runs cancelled while this tick executed them; the runner stopped at its next write. */
  cancelled: number
  /**
   * Runs that could not be decrypted and were released to try again later (see
   * `onDecryptionError`). Each one is also reported in `errors[]`.
   */
  deferred: number
  errors: Array<{ runId: string | null; error: string }>
  runs: ExecutionOutcome[]
}

/** Options of `list`. */
export interface ListOptions {
  flow?: string | AnyFlow
  status?: RunStatus | RunStatus[]
  key?: string
  /** Tenant to list; `null` lists every tenant (cross-tenant instances only). Default: the instance tenant. */
  tenant?: string | null
  /** Page size. Default: every matching run in one page. */
  limit?: number
  /** `nextCursor` of the previous page. */
  cursor?: string
}

/** One page of `list`: newest runs first. */
export interface RunPage {
  runs: RunRecord[]
  /** Pass as `cursor` to get the next page; `null` when this is the last page. */
  nextCursor: string | null
}

/** Everything recorded about a run. */
export interface RunHistory {
  run: RunRecord
  /**
   * What happened, in time order: each step attempt with timing, parks, log lines and signals
   * (late ones included). Results, payloads and errors are summarized to 8 KB.
   */
  timeline: TimelineEntry[]
  /** The raw step log in insertion order: journal entries, retries, parks and log messages. */
  steps: StepRecord[]
  /** Every signal sent to the run, in arrival order, consumed or not. */
  signals: SignalRecord[]
}

/** A Steady instance bound to one store and a default tenant. */
export interface Steady {
  readonly tenant: string
  readonly owner: string
  /** Define and register a flow. Names are unique per instance. */
  defineFlow<I = void, O = unknown>(name: string, fn: FlowFn<I, O>, options?: DefineFlowOptions): Flow<I, O>
  /** Create a run (status `pending`). With a key, returns the existing run instead and writes nothing. */
  start<F extends AnyFlow>(flow: F | string, input: FlowInput<F>, options?: StartOptions): Promise<StartedRun>
  /** Send a signal. It wakes a run waiting for it, or is buffered until the run waits. Payload defaults to `true`. */
  signal(target: SignalTarget, name: string, payload?: unknown): Promise<SignalResult>
  /** Create or update a cron schedule. Re-registering with the same cron and zone keeps the next firing time. */
  schedule<F extends AnyFlow>(
    flow: F | string,
    cron: string,
    options?: ScheduleOptions<FlowInput<F>>,
  ): Promise<ScheduleRecord>
  /** Remove a schedule by key. Returns false when it did not exist. */
  unschedule(key: string, options?: { tenant?: string }): Promise<boolean>
  /** Fire due schedules, then claim and execute due runs until none is left. */
  tick(options?: TickOptions): Promise<TickResult>
  get(runId: string): Promise<RunRecord | null>
  /** Runs, newest first, filtered and paged with a cursor. */
  list(options?: ListOptions): Promise<RunPage>
  /** The run and its timeline, or null when it does not exist in this tenant. */
  history(runId: string): Promise<RunHistory | null>
  /**
   * Cancel a run that has not finished (pending, parked or running). A running run stops at its
   * next write: its runner reports the outcome `cancelled` and records nothing more. Returns the
   * run, or null when it was already terminal or missing.
   */
  cancel(runId: string): Promise<RunRecord | null>
  /**
   * Re-open a failed (dead-letter) run: attempts are reset and the run is queued at the step that
   * failed, which runs again from attempt one. A parked run is made due now. Returns the run, or
   * null when there is nothing to retry.
   */
  retryNow(runId: string): Promise<RunRecord | null>
  /** Create the tables if missing. Safe on every boot. */
  migrate(): Promise<void>
}

/** Key prefix of the runs that schedules start; `start` refuses it. */
const SCHEDULE_KEY_PREFIX = "schedule:"

/** Where an instance keeps its store (decrypting, unmasked). Not part of the public API. */
const STORE = Symbol("steady.store")

/**
 * The store behind an instance, for the package's own tests and tooling. Internal: it returns
 * sensitive step results decrypted and unmasked, so it is not exported from the package entry.
 */
export function internalStore(steady: Steady): StoreAdapter {
  const store = (steady as Steady & { [STORE]?: StoreAdapter })[STORE]
  if (!store) throw new SteadyError("internalStore: not a Steady instance")
  return store
}

/** True for a full `StoreAdapter`, false for a bare `SqlAdapter`. */
function isStoreAdapter(db: StoreAdapter | SqlAdapter): db is StoreAdapter {
  return typeof (db as Partial<StoreAdapter>).claimDue === "function"
}

/** Turn whatever was passed as `db` into a `StoreAdapter`. */
export function toStore(db: StoreAdapter | SqlAdapter): StoreAdapter {
  if (!db) throw new SteadyError("createSteady: `db` is required")
  if (isStoreAdapter(db)) return db
  if (typeof (db as Partial<SqlAdapter>).query === "function") return postgresStore(db)
  throw new SteadyError("createSteady: `db` must be a StoreAdapter or a SqlAdapter ({ query(sql, params) })")
}

function assertTenant(value: unknown): asserts value is string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 200) {
    throw new TenantAccessError("Tenant must be a non-empty string of at most 200 characters")
  }
}

const flowName = (flow: AnyFlow | string): string => (typeof flow === "string" ? flow : flow.name)

const newId = (): string => globalThis.crypto.randomUUID()

/** Opaque keyset cursor of `list`: the sort key of the last run of a page. */
function encodeCursor(run: RunRecord): string {
  return Buffer.from(JSON.stringify([run.createdAt.getTime(), run.id]), "utf8").toString("base64url")
}

function decodeCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
    if (Array.isArray(value) && value.length === 2 && Number.isFinite(value[0]) && typeof value[1] === "string") {
      return { createdAt: new Date(value[0] as number), id: value[1] }
    }
  } catch {
    // Fall through to the error below.
  }
  throw new ValidationError("list: `cursor` is not a cursor returned by list")
}

/** Create a Steady instance. */
export function createSteady(options: SteadyOptions): Steady {
  const cipher = options.encryption === undefined ? NO_CIPHER : createCipher(options.encryption)
  const store = secureStore(toStore(options.db), cipher, options.encryption !== undefined)
  const scrub = createRedactor(options.redact)
  const onDecryptionError = options.onDecryptionError ?? "retry"
  if (onDecryptionError !== "fail" && onDecryptionError !== "retry") {
    throw new SteadyError('createSteady: `onDecryptionError` must be "fail" or "retry"')
  }
  const tenant = options.tenant ?? "default"
  assertTenant(tenant)
  const crossTenant = tenant === "*"
  if (crossTenant && options.allowCrossTenant !== true) {
    throw new TenantAccessError('createSteady: tenant "*" serves every tenant and requires allowCrossTenant: true')
  }
  /** Tenant filter for a read: the instance tenant, or (cross-tenant only) a named tenant or null for all. */
  const readScope = (requested?: string | null): string | null => {
    if (crossTenant) {
      if (requested === undefined || requested === null) return null
      assertTenant(requested)
      return requested === "*" ? null : requested
    }
    if (requested === undefined || requested === tenant) return tenant
    throw new TenantAccessError(`This instance serves tenant "${tenant}" only`)
  }
  /** Concrete tenant for a write. A cross-tenant instance must be told which. */
  const writeTenant = (requested?: string): string => {
    if (crossTenant) {
      if (requested === undefined) throw new TenantAccessError('A cross-tenant instance needs an explicit `tenant` for this call')
      assertTenant(requested)
      if (requested === "*") throw new TenantAccessError('"*" is not a tenant')
      return requested
    }
    if (requested === undefined || requested === tenant) return tenant
    throw new TenantAccessError(`This instance serves tenant "${tenant}" only`)
  }
  const owner = options.owner ?? `steady-${newId()}`
  const clock = options.clock ?? (() => new Date())
  const flows = new FlowRegistry()
  const emit = safeEmitter(options.onEvent)
  const errorText = (error: unknown): string => storedErrorText(error, scrub)

  /** Registry check: only flows defined on this instance may be started, scheduled or signalled by name. */
  const requireFlow = (name: string): void => {
    assertFlowName(name)
    if (!flows.has(name)) {
      throw new FlowDefinitionError(`Flow "${name}" is not defined on this Steady instance: call defineFlow first`)
    }
  }

  const createRun = async (
    name: string,
    input: unknown,
    opts: { key: string | null; tenant: string; wakeAt: Date | null; scheduleId: string | null },
  ): Promise<StartedRun> => {
    const json = scrub.value(toJson(input))
    assertJsonSize("Run input", json, LIMITS.inputBytes)
    const { run, created } = await store.createRun({
      id: newId(),
      tenant: opts.tenant,
      flow: name,
      key: opts.key,
      input: json,
      wakeAt: opts.wakeAt,
      scheduleId: opts.scheduleId,
      now: clock(),
    })
    if (created) {
      emit({
        type: "run.started",
        at: clock(),
        tenant: run.tenant,
        runId: run.id,
        flow: run.flow,
        key: run.key,
        input: summarize(run.input),
        scheduleId: run.scheduleId,
      })
    }
    return { ...run, created }
  }

  const resolveTarget = async (target: SignalTarget): Promise<RunRecord> => {
    if (typeof target === "string") {
      assertRunId(target)
      const run = await store.getRun(readScope(), target)
      if (!run) throw new RunNotFoundError(target)
      return run
    }
    const name = flowName(target.flow)
    requireFlow(name)
    assertKey("Signal target key", target.key)
    const run = await store.findRunByKey(writeTenant(target.tenant), name, target.key)
    if (!run) throw new RunNotFoundError(`${name} with key "${target.key}"`)
    return run
  }

  const steady: Steady = {
    tenant,
    owner,

    defineFlow(name, fn, defineOptions) {
      const flow = createFlow(name, fn, defineOptions)
      flows.register(flow)
      return flow
    },

    async start(flow, input, startOptions = {}) {
      const name = flowName(flow)
      requireFlow(name)
      if (startOptions.key !== undefined) {
        assertKey("start: `key`", startOptions.key)
        if (startOptions.key.startsWith(SCHEDULE_KEY_PREFIX)) {
          throw new ValidationError(`start: keys starting with "${SCHEDULE_KEY_PREFIX}" are reserved for schedule firings`)
        }
      }
      const wakeAt = startOptions.delay === undefined ? null : resolveInstant(startOptions.delay, clock())
      return createRun(name, input, {
        key: startOptions.key ?? null,
        tenant: writeTenant(startOptions.tenant),
        wakeAt,
        scheduleId: null,
      })
    },

    async signal(target, name, payload = true) {
      assertSignalName(name)
      const json = scrub.value(toJson(payload))
      assertJsonSize("Signal payload", json, LIMITS.signalBytes)
      const run = await resolveTarget(target)
      const { signal, woke } = await store.addSignal({
        id: newId(),
        tenant: run.tenant,
        runId: run.id,
        name,
        payload: json,
        now: clock(),
      })
      return { runId: run.id, signalId: signal.id, woke }
    },

    async schedule(flow, cron, scheduleOptions = {}) {
      const name = flowName(flow)
      requireFlow(name)
      const tz = scheduleOptions.tz ?? "UTC"
      const parsed = parseCron(cron)
      assertTimeZone(tz)
      const scheduleTenant = writeTenant(scheduleOptions.tenant)
      const key = scheduleOptions.key ?? name
      assertKey("Schedule key", key)
      const input = scrub.value(toJson(scheduleOptions.input))
      assertJsonSize("Schedule input", input, LIMITS.inputBytes)
      const now = clock()
      let existing: ScheduleRecord | null
      try {
        existing = await store.getSchedule(scheduleTenant, key)
      } catch (error) {
        // A row this instance cannot decrypt (plaintext written before encryption, another key):
        // treat it as absent, so the upsert below replaces it with a row sealed by this instance.
        if (!(error instanceof DecryptionError)) throw error
        existing = null
      }
      const keepNext = existing !== null && existing.cron === parsed.source && existing.tz === tz && existing.flow === name
      return store.upsertSchedule({
        id: newId(),
        tenant: scheduleTenant,
        flow: name,
        cron: parsed.source,
        tz,
        input,
        key,
        nextAt: keepNext && existing ? existing.nextAt : nextAt(parsed, now, tz),
        enabled: scheduleOptions.enabled ?? true,
        now,
      })
    },

    async unschedule(key, unscheduleOptions = {}) {
      assertKey("Schedule key", key)
      return store.deleteSchedule(writeTenant(unscheduleOptions.tenant), key)
    },

    async tick(tickOptions = {}) {
      const concurrency = Math.max(1, Math.floor(tickOptions.concurrency ?? 4))
      const leaseMs = tickOptions.leaseMs ?? 60_000
      const scope = readScope(tickOptions.tenant)
      const tickOwner = tickOptions.owner ?? owner
      const result: TickResult = {
        scheduled: 0,
        swept: 0,
        claimed: 0,
        completed: 0,
        failed: 0,
        parked: 0,
        lost: 0,
        cancelled: 0,
        deferred: 0,
        errors: [],
        runs: [],
      }
      const names = flows.names()
      if (names.length === 0) return result

      // Release the leases of runners that died, so their runs are claimed again below.
      try {
        result.swept = await store.sweepExpired({ now: clock(), tenant: scope, flows: names })
      } catch (error) {
        result.errors.push({ runId: null, error: `sweep: ${errorText(error)}` })
      }

      if (tickOptions.schedules !== false) {
        const now = clock()
        let due: ScheduleRecord[] = []
        try {
          due = await store.dueSchedules(now, scope, names)
        } catch (error) {
          result.errors.push({ runId: null, error: `schedules: ${errorText(error)}` })
        }
        for (const sealed of due) {
          try {
            // Opened one at a time: a schedule that cannot be decrypted is reported alone.
            const schedule = openSchedule(cipher, sealed)
            // The run key names the firing, so racing runners (or a crash before the schedule
            // advances) start the same run instead of a duplicate.
            const run = await createRun(schedule.flow, schedule.input, {
              key: `${SCHEDULE_KEY_PREFIX}${schedule.key}:${schedule.nextAt.toISOString()}`,
              tenant: schedule.tenant,
              wakeAt: null,
              scheduleId: schedule.id,
            })
            // Missed firings collapse into this one: the next firing is computed from now.
            await store.advanceSchedule(schedule.tenant, schedule.id, schedule.nextAt, nextAt(schedule.cron, now, schedule.tz), run.id, now)
            if (run.created) result.scheduled += 1
          } catch (error) {
            result.errors.push({ runId: null, error: `schedule "${sealed.key}" (${sealed.id}): ${errorText(error)}` })
          }
        }
      }

      const seen = new Set<string>()
      let budget = tickOptions.maxRuns ?? Number.POSITIVE_INFINITY
      const deps = {
        store,
        flows,
        owner: tickOwner,
        leaseMs,
        clock,
        emit,
        scrub,
        encrypted: options.encryption !== undefined,
        // Claimed runs come back sealed; each execution opens its own (one bad row fails one run).
        openRun: (run: RunRecord) => openRun(cipher, run),
        onDecryptionError,
      }
      const worker = async (): Promise<void> => {
        while (budget > 0) {
          budget -= 1
          let claimed: RunRecord[]
          try {
            claimed = await store.claimDue({
              now: clock(),
              limit: 1,
              leaseMs,
              owner: tickOwner,
              tenant: scope,
              flows: names,
              excludeIds: [...seen],
            })
          } catch (error) {
            budget += 1
            result.errors.push({ runId: null, error: `claim: ${errorText(error)}` })
            return
          }
          const run = claimed[0]
          if (!run) {
            budget += 1
            return
          }
          seen.add(run.id)
          result.claimed += 1
          const outcome = await executeRun(deps, run)
          result.runs.push(outcome)
          if (outcome.status === "completed") result.completed += 1
          else if (outcome.status === "failed") result.failed += 1
          else if (outcome.status === "parked") result.parked += 1
          else if (outcome.status === "lost") result.lost += 1
          else if (outcome.status === "cancelled") result.cancelled += 1
          else if (outcome.status === "deferred") {
            result.deferred += 1
            result.errors.push({ runId: run.id, error: outcome.error ?? "deferred" })
          }
          else result.errors.push({ runId: run.id, error: outcome.error ?? "store error" })
        }
      }
      await Promise.all(Array.from({ length: concurrency }, worker))
      return result
    },

    async get(runId) {
      assertRunId(runId)
      return store.getRun(readScope(), runId)
    },

    async list(listOptions = {}) {
      const { limit, cursor } = listOptions
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
        throw new ValidationError("list: `limit` must be a positive integer")
      }
      const tenantScope = readScope(listOptions.tenant)
      const runs = await store.listRuns({
        tenant: tenantScope,
        ...(listOptions.flow === undefined ? {} : { flow: flowName(listOptions.flow) }),
        ...(listOptions.status === undefined ? {} : { status: listOptions.status }),
        ...(listOptions.key === undefined ? {} : { key: listOptions.key }),
        // One extra row tells whether another page exists.
        ...(limit === undefined ? {} : { limit: limit + 1 }),
        ...(cursor === undefined ? {} : { before: decodeCursor(cursor) }),
      })
      if (limit === undefined || runs.length <= limit) return { runs, nextCursor: null }
      const page = runs.slice(0, limit)
      return { runs: page, nextCursor: encodeCursor(page[page.length - 1]!) }
    },

    async history(runId) {
      assertRunId(runId)
      const run = await store.getRun(readScope(), runId)
      if (!run) return null
      const [rows, signals] = await Promise.all([store.listSteps(run.tenant, runId), store.listSignals(run.tenant, runId)])
      // Sensitive step results never leave the engine: history shows a placeholder.
      const steps = rows.map((row) => (isSensitive(row.result) ? { ...row, result: SENSITIVE_PLACEHOLDER } : row))
      return { run, timeline: buildTimeline(rows, signals), steps, signals }
    },

    async cancel(runId) {
      assertRunId(runId)
      const now = clock()
      const cancelled = await store.updateRun(readScope(), runId, ["pending", "running", "sleeping", "waiting"], {
        now,
        status: "cancelled",
        completedAt: now,
        leaseOwner: null,
        leaseUntil: null,
        wakeAt: null,
        waitingSignal: null,
      })
      if (cancelled) {
        emit({ type: "run.cancelled", at: now, tenant: cancelled.tenant, runId: cancelled.id, flow: cancelled.flow })
      }
      return cancelled
    },

    async retryNow(runId) {
      assertRunId(runId)
      const run = await store.getRun(readScope(), runId)
      if (!run) return null
      const now = clock()
      if (run.status === "pending" || run.status === "sleeping" || run.status === "waiting") {
        return store.updateRun(run.tenant, runId, [run.status], { now, wakeAt: now })
      }
      if (run.status !== "failed") return null
      // If the run failed on a step (the last journal entry is a failed step), rewind over it.
      const steps = await store.listSteps(run.tenant, runId)
      const last = steps.filter((s) => JOURNAL_STATUSES.includes(s.status) && s.seq === run.cursor - 1).pop()
      const cursor = last?.status === "failed" ? run.cursor - 1 : run.cursor
      return store.updateRun(run.tenant, runId, ["failed"], {
        now,
        status: "pending",
        cursor,
        attempts: 0,
        error: null,
        completedAt: null,
        wakeAt: null,
      })
    },

    async migrate() {
      await store.migrate()
    },
  }
  Object.defineProperty(steady, STORE, { value: store, enumerable: false })
  return steady
}
