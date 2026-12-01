/**
 * The Postgres store: `StoreAdapter` over a `SqlAdapter`.
 *
 * Rules this file keeps (spec 6a):
 * - Parameterised SQL only. Every statement is a constant built at module load from fixed
 *   identifiers; values travel as `$n` parameters. JSON goes in as text and is cast in SQL.
 * - Every statement filters on the tenant. A `null` tenant (every tenant) is only passed by a
 *   cross-tenant instance, and is written as `($n::text IS NULL OR tenant = $n)`.
 * - One statement per operation, so each operation is atomic without an interactive transaction.
 *   `claimDue` locks with `FOR UPDATE SKIP LOCKED` inside its statement; `commit` locks the run
 *   with `FOR UPDATE` and is applied only when `lease_owner = $owner AND lease_until > $now`.
 * - Times are read as epoch milliseconds and JSON as text, so the result does not depend on how a
 *   driver parses `timestamptz` or `jsonb`.
 */
import { LimitExceededError, RunNotFoundError, SteadyError } from "../core/errors.js"
import { LIMITS, assertJsonSize, assertStepSize } from "../core/limits.js"
import {
  JOURNAL_STATUSES,
  type RunRecord,
  type RunStatus,
  type ScheduleRecord,
  type SignalRecord,
  type StepRecord,
  type StepStatus,
} from "../core/types.js"
import { MIGRATION_STATEMENTS } from "./schema.js"
import type { SqlAdapter } from "./sql.js"
import { ONCE_FLOW, type CommitWrite, type RunPatch, type StoreAdapter } from "./types.js"

type Row = Record<string, unknown>

/** Join SQL fragments (all constants) with single spaces. */
const sql = (...parts: string[]): string => parts.join(" ")

/** Epoch milliseconds of a timestamptz column, as float8 (a JS number with every driver). */
const ms = (column: string, as: string): string => sql("(extract(epoch from", column, ") * 1000)::float8 AS", as)

const RUN_COLUMNS = [
  "r.id",
  "r.tenant",
  "r.flow",
  'r."key" AS key',
  "r.status",
  "r.input::text AS input",
  "r.output::text AS output",
  "r.error",
  'r."cursor" AS cursor',
  ms("r.wake_at", "wake_at"),
  "r.waiting_signal",
  "r.last_timeout_at::text AS last_timeout_at",
  ms("r.lease_until", "lease_until"),
  "r.lease_owner",
  "r.attempts",
  ms("r.created_at", "created_at"),
  ms("r.updated_at", "updated_at"),
  ms("r.completed_at", "completed_at"),
  "r.schedule_id",
].join(", ")

const STEP_COLUMNS = [
  "st.id::text AS id",
  "st.run_id",
  "st.seq",
  "st.name",
  "st.attempt",
  "st.status",
  ms("st.started_at", "started_at"),
  ms("st.finished_at", "finished_at"),
  "st.result::text AS result",
  "st.error",
].join(", ")

const SIGNAL_COLUMNS = [
  "s.id",
  "s.run_id",
  "s.name",
  "s.payload::text AS payload",
  "s.late",
  ms("s.created_at", "created_at"),
  ms("s.consumed_at", "consumed_at"),
].join(", ")

const SCHEDULE_COLUMNS = [
  "sc.id",
  "sc.tenant",
  "sc.flow",
  "sc.cron",
  "sc.tz",
  "sc.input::text AS input",
  'sc."key" AS key',
  ms("sc.next_at", "next_at"),
  "sc.last_run_id",
  "sc.enabled",
  ms("sc.created_at", "created_at"),
  ms("sc.updated_at", "updated_at"),
].join(", ")

/**
 * SET list that applies a `RunPatch` passed as JSON (`p.j`): a field present in the JSON replaces
 * the column (JSON null clears it); an absent field keeps it. `->` yields SQL NULL only for an
 * absent key, so `p.j -> 'x' IS NOT NULL` means "present".
 */
const patched = (field: string, column: string, value: string): string =>
  sql("CASE WHEN p.j ->", "'" + field + "'", "IS NOT NULL THEN", value, "ELSE", "r." + column, "END")

const PATCH = {
  status: patched("status", "status", "p.j ->> 'status'"),
  output: patched("output", "output", "p.j -> 'output'"),
  error: patched("error", "error", "p.j ->> 'error'"),
  cursor: patched("cursor", '"cursor"', "(p.j ->> 'cursor')::integer"),
  wakeAt: patched("wakeAt", "wake_at", "(p.j ->> 'wakeAt')::timestamptz"),
  waitingSignal: patched("waitingSignal", "waiting_signal", "p.j ->> 'waitingSignal'"),
  leaseUntil: patched("leaseUntil", "lease_until", "(p.j ->> 'leaseUntil')::timestamptz"),
  leaseOwner: patched("leaseOwner", "lease_owner", "p.j ->> 'leaseOwner'"),
  attempts: patched("attempts", "attempts", "(p.j ->> 'attempts')::integer"),
  completedAt: patched("completedAt", "completed_at", "(p.j ->> 'completedAt')::timestamptz"),
}

const PATCH_SET_BASE = [
  "status = " + PATCH.status,
  "output = " + PATCH.output,
  "error = " + PATCH.error,
  '"cursor" = ' + PATCH.cursor,
  "waiting_signal = " + PATCH.waitingSignal,
  "lease_until = " + PATCH.leaseUntil,
  "lease_owner = " + PATCH.leaseOwner,
  "attempts = " + PATCH.attempts,
  "completed_at = " + PATCH.completedAt,
].join(", ")

/** A signal a wait may consume. `arm` is the armSignal JSON of the write (or SQL NULL). */
const ELIGIBLE_SIGNAL = sql(
  "s.consumed_at IS NULL AND (NOT s.late",
  "OR COALESCE((p.arm ->> 'acceptLate')::boolean, false)",
  "OR s.created_at >= (p.arm ->> 'since')::timestamptz)",
)

const Q = {
  createRun: sql(
    'INSERT INTO steady_runs AS r (id, tenant, flow, "key", status, input, wake_at, schedule_id, created_at, updated_at)',
    "VALUES ($1, $2, $3, $4, 'pending', $5::text::jsonb, $6::timestamptz, $7, $8::timestamptz, $8::timestamptz)",
    'ON CONFLICT (tenant, flow, "key") WHERE "key" IS NOT NULL DO NOTHING',
    "RETURNING",
    RUN_COLUMNS,
  ),
  findRunByKey: sql(
    "SELECT",
    RUN_COLUMNS,
    'FROM steady_runs r WHERE r.tenant = $1 AND r.flow = $2 AND r."key" = $3',
  ),
  getRun: sql(
    "SELECT",
    RUN_COLUMNS,
    "FROM steady_runs r WHERE r.id = $1 AND ($2::text IS NULL OR r.tenant = $2) AND r.flow <> '" + ONCE_FLOW + "'",
  ),
  listRuns: sql(
    "SELECT",
    RUN_COLUMNS,
    "FROM steady_runs r",
    "WHERE ($1::text IS NULL OR r.tenant = $1)",
    "AND left(r.flow, 1) <> '$'",
    "AND ($2::text IS NULL OR r.flow = $2)",
    'AND ($3::text IS NULL OR r."key" = $3)',
    "AND ($4::text IS NULL OR r.status IN (SELECT jsonb_array_elements_text($4::text::jsonb)))",
    'AND ($6::timestamptz IS NULL OR (r.created_at, r.id COLLATE "C") < ($6::timestamptz, $7::text COLLATE "C"))',
    'ORDER BY r.created_at DESC, r.id COLLATE "C" DESC',
    "LIMIT $5::bigint",
  ),
  updateRun: sql(
    "WITH p AS (SELECT $4::text::jsonb AS j)",
    "UPDATE steady_runs r SET",
    PATCH_SET_BASE + ",",
    "wake_at = " + PATCH.wakeAt + ",",
    "updated_at = $5::timestamptz",
    "FROM p",
    "WHERE r.id = $1 AND ($2::text IS NULL OR r.tenant = $2) AND r.flow <> '" + ONCE_FLOW + "'",
    "AND r.status IN (SELECT jsonb_array_elements_text($3::text::jsonb))",
    "RETURNING",
    RUN_COLUMNS,
  ),
  claimDue: sql(
    "WITH due AS (",
    "SELECT r.id FROM steady_runs r",
    "WHERE ($1::text IS NULL OR r.tenant = $1)",
    "AND r.flow IN (SELECT jsonb_array_elements_text($2::text::jsonb))",
    "AND r.id NOT IN (SELECT jsonb_array_elements_text($3::text::jsonb))",
    "AND r.status IN ('pending', 'sleeping', 'waiting', 'running')",
    "AND (",
    "(r.status = 'pending' AND (r.wake_at IS NULL OR r.wake_at <= $4::timestamptz))",
    "OR (r.status IN ('sleeping', 'waiting') AND r.wake_at <= $4::timestamptz)",
    "OR (r.status = 'running' AND r.lease_until < $4::timestamptz)",
    // A waiting run with a signal it can take is due even if the wake-up was missed (a signal
    // that committed while the park waited on the run lock, and the runner died before its second look).
    "OR (r.status = 'waiting' AND r.waiting_signal IS NOT NULL AND EXISTS (SELECT 1 FROM steady_signals s",
    "WHERE s.run_id = r.id AND s.tenant = r.tenant AND s.name = r.waiting_signal AND s.consumed_at IS NULL AND NOT s.late))",
    ")",
    "ORDER BY COALESCE(r.wake_at, r.lease_until, r.created_at), r.id",
    "LIMIT $5::bigint",
    "FOR UPDATE SKIP LOCKED",
    ")",
    "UPDATE steady_runs r SET status = 'running', lease_owner = $6, lease_until = $7::timestamptz, updated_at = $4::timestamptz",
    "FROM due WHERE r.id = due.id",
    "RETURNING",
    RUN_COLUMNS,
  ),
  sweepExpired: sql(
    "UPDATE steady_runs r SET status = 'pending', lease_owner = NULL, lease_until = NULL, updated_at = $2::timestamptz",
    "WHERE ($1::text IS NULL OR r.tenant = $1)",
    "AND r.flow IN (SELECT jsonb_array_elements_text($3::text::jsonb))",
    "AND r.status = 'running' AND r.lease_until < $2::timestamptz",
    "RETURNING r.id",
  ),
  heartbeat: sql(
    "UPDATE steady_runs r SET lease_until = $4::timestamptz",
    "WHERE r.id = $1 AND r.tenant = $2 AND r.status = 'running' AND r.lease_owner = $3",
    "AND r.lease_until > $5::timestamptz",
    "RETURNING r.id",
  ),
  /**
   * The fenced commit. $1 run, $2 tenant, $3 owner, $4 now, $5 expected cursor, $6 signal to
   * consume, $7 step rows (JSON array), $8 run patch (JSON), $9 armSignal (JSON), $10 timeoutSignal (JSON).
   */
  commit: sql(
    "WITH p AS (SELECT $8::text::jsonb AS j, $9::text::jsonb AS arm, $10::text::jsonb AS tmo),",
    "target AS (",
    "SELECT r.id FROM steady_runs r",
    "WHERE r.id = $1 AND r.tenant = $2 AND r.status = 'running' AND r.lease_owner = $3",
    "AND r.lease_until > $4::timestamptz",
    'AND ($5::integer IS NULL OR r."cursor" = $5::integer)',
    "FOR UPDATE",
    "),",
    "consumed AS (",
    "UPDATE steady_signals s SET consumed_at = $4::timestamptz",
    "WHERE $6::text IS NOT NULL AND s.id = $6 AND s.run_id = $1 AND s.tenant = $2 AND s.consumed_at IS NULL",
    "AND EXISTS (SELECT 1 FROM target)",
    "RETURNING s.id",
    "),",
    "ok AS (",
    "SELECT t.id FROM target t WHERE $6::text IS NULL OR EXISTS (SELECT 1 FROM consumed)",
    "),",
    "inserted AS (",
    "INSERT INTO steady_steps (run_id, tenant, seq, name, attempt, status, started_at, finished_at, result, error)",
    "SELECT $1, $2, x.seq, x.name, x.attempt, x.status, x.started_at, x.finished_at, x.result, x.error",
    "FROM ok, jsonb_to_recordset($7::text::jsonb)",
    "AS x(i integer, seq integer, name text, attempt integer, status text, started_at timestamptz, finished_at timestamptz, result jsonb, error text)",
    "ORDER BY x.i",
    "RETURNING id",
    "),",
    "flagged AS (",
    "UPDATE steady_signals s SET late = true FROM p, ok",
    // The wait has decided (timed out): every signal of this name still unconsumed is late, whatever
    // its created_at says (that is the sender's clock, and the row may have landed after the read).
    "WHERE p.tmo IS NOT NULL AND s.run_id = $1 AND s.tenant = $2 AND s.name = p.tmo ->> 'name'",
    "AND s.consumed_at IS NULL AND NOT s.late",
    "RETURNING s.id",
    "),",
    "unflagged AS (",
    "UPDATE steady_signals s SET late = false FROM p, ok",
    "WHERE p.arm IS NOT NULL AND s.run_id = $1 AND s.tenant = $2 AND s.name = p.arm ->> 'name'",
    "AND s.consumed_at IS NULL AND s.late AND s.created_at >= (p.arm ->> 'since')::timestamptz",
    "AND s.id IS DISTINCT FROM $6::text",
    "RETURNING s.id",
    "),",
    "updated AS (",
    "UPDATE steady_runs r SET",
    PATCH_SET_BASE + ",",
    "wake_at = CASE",
    "WHEN (" + PATCH.status + ") = 'waiting' AND (" + PATCH.waitingSignal + ") IS NOT NULL",
    "AND EXISTS (SELECT 1 FROM steady_signals s WHERE s.run_id = r.id AND s.tenant = r.tenant",
    "AND s.name = (" + PATCH.waitingSignal + ") AND " + ELIGIBLE_SIGNAL + ")",
    "THEN $4::timestamptz ELSE " + PATCH.wakeAt + " END,",
    "last_timeout_at = CASE",
    "WHEN p.tmo IS NOT NULL THEN r.last_timeout_at || jsonb_build_object(p.tmo ->> 'name', p.tmo ->> 'deadline')",
    "WHEN p.arm IS NOT NULL THEN r.last_timeout_at - (p.arm ->> 'name')",
    "ELSE r.last_timeout_at END,",
    "updated_at = $4::timestamptz",
    "FROM ok, p WHERE r.id = ok.id",
    "RETURNING r.id",
    ")",
    "SELECT (SELECT count(*) FROM updated)::integer AS n,",
    "(SELECT count(*) FROM inserted)::integer AS steps,",
    "(SELECT count(*) FROM flagged)::integer AS flagged,",
    "(SELECT count(*) FROM unflagged)::integer AS unflagged",
  ),
  /**
   * After a timeout commit: flag signals that raced in (committed while the commit waited on the
   * run lock, so its snapshot missed them). Every unconsumed one, as in the commit. Only while the
   * timeout marker is still set.
   */
  flagLate: sql(
    "UPDATE steady_signals s SET late = true",
    "WHERE s.run_id = $1 AND s.tenant = $2 AND s.name = $3 AND s.consumed_at IS NULL AND NOT s.late",
    "AND EXISTS (SELECT 1 FROM steady_runs r WHERE r.id = $1 AND r.tenant = $2 AND (r.last_timeout_at -> $3::text) IS NOT NULL)",
  ),
  /** After an arming commit: the same for signals that raced in and were flagged late. */
  unflagLate: sql(
    "UPDATE steady_signals s SET late = false",
    "WHERE s.run_id = $1 AND s.tenant = $2 AND s.name = $3 AND s.consumed_at IS NULL AND s.late",
    "AND s.created_at >= $4::timestamptz",
  ),
  /**
   * After parking as `waiting`: a signal committed while the park waited on the run lock is not in
   * the park statement's snapshot. This second look (a new snapshot) makes the run due for it.
   */
  wakeIfSignalled: sql(
    "WITH p AS (SELECT $5::text::jsonb AS arm)",
    "UPDATE steady_runs r SET wake_at = $4::timestamptz, updated_at = $4::timestamptz FROM p",
    "WHERE r.id = $1 AND r.tenant = $2 AND r.status = 'waiting' AND r.waiting_signal = $3",
    "AND (r.wake_at IS NULL OR r.wake_at > $4::timestamptz)",
    "AND EXISTS (SELECT 1 FROM steady_signals s WHERE s.run_id = r.id AND s.tenant = r.tenant AND s.name = $3 AND",
    ELIGIBLE_SIGNAL + ")",
  ),
  listSteps: sql(
    "SELECT",
    STEP_COLUMNS,
    "FROM steady_steps st WHERE st.run_id = $1 AND ($2::text IS NULL OR st.tenant = $2) ORDER BY st.id",
  ),
  /**
   * Store a signal unless the run already buffers $7 unconsumed ones. One row comes back when the
   * run exists: `target_id` set, and the signal columns null when the cap refused it.
   */
  addSignal: sql(
    "WITH target AS (",
    "SELECT r.id, r.tenant, r.status, r.waiting_signal, r.last_timeout_at FROM steady_runs r",
    "WHERE r.id = $2 AND r.tenant = $3 AND r.flow <> '" + ONCE_FLOW + "'",
    "FOR UPDATE",
    "),",
    "buffered AS (",
    "SELECT count(*) AS n FROM steady_signals s WHERE s.run_id = $2 AND s.tenant = $3 AND s.consumed_at IS NULL",
    "),",
    "ins AS (",
    "INSERT INTO steady_signals AS s (id, run_id, tenant, name, payload, late, created_at)",
    "SELECT $1, t.id, t.tenant, $4, $5::text::jsonb,",
    "((t.last_timeout_at -> $4::text) IS NOT NULL AND NOT (t.status = 'waiting' AND t.waiting_signal = $4)),",
    "$6::timestamptz",
    "FROM target t, buffered b WHERE b.n < $7::bigint",
    "RETURNING",
    SIGNAL_COLUMNS,
    "),",
    "woke AS (",
    "UPDATE steady_runs r SET wake_at = $6::timestamptz, updated_at = $6::timestamptz FROM target t",
    "WHERE r.id = t.id AND t.status = 'waiting' AND t.waiting_signal = $4 AND EXISTS (SELECT 1 FROM ins)",
    "RETURNING r.id",
    ")",
    "SELECT t.id AS target_id, ins.*, EXISTS (SELECT 1 FROM woke) AS woke FROM target t LEFT JOIN ins ON true",
  ),
  findSignal: sql(
    "SELECT",
    SIGNAL_COLUMNS,
    "FROM steady_signals s",
    "WHERE s.run_id = $1 AND s.tenant = $2 AND s.name = $3 AND s.consumed_at IS NULL",
    "AND (NOT s.late OR $4::boolean OR s.created_at >= $5::timestamptz)",
    "ORDER BY s.created_at, s.ord LIMIT 1",
  ),
  listSignals: sql(
    "SELECT",
    SIGNAL_COLUMNS,
    "FROM steady_signals s WHERE s.run_id = $1 AND ($2::text IS NULL OR s.tenant = $2) ORDER BY s.ord",
  ),
  claimOnce: sql(
    'INSERT INTO steady_runs AS r (id, tenant, flow, "key", status, output, created_at, updated_at, completed_at)',
    "VALUES ($1, $2, '" + ONCE_FLOW + "', $3, 'completed', $4::text::jsonb, $5::timestamptz, $5::timestamptz, $5::timestamptz)",
    'ON CONFLICT (tenant, flow, "key") WHERE "key" IS NOT NULL DO NOTHING',
    "RETURNING r.id",
  ),
  onceHolder: sql(
    "SELECT r.output ->> 'runId' AS holder FROM steady_runs r",
    "WHERE r.tenant = $1 AND r.flow = '" + ONCE_FLOW + "' AND r.\"key\" = $2",
  ),
  upsertSchedule: sql(
    'INSERT INTO steady_schedules AS sc (id, tenant, flow, cron, tz, input, "key", next_at, enabled, created_at, updated_at)',
    "VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7, $8::timestamptz, $9::boolean, $10::timestamptz, $10::timestamptz)",
    'ON CONFLICT (tenant, "key") DO UPDATE SET',
    "flow = EXCLUDED.flow, cron = EXCLUDED.cron, tz = EXCLUDED.tz, input = EXCLUDED.input,",
    "next_at = EXCLUDED.next_at, enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at",
    "RETURNING",
    SCHEDULE_COLUMNS,
  ),
  getSchedule: sql("SELECT", SCHEDULE_COLUMNS, 'FROM steady_schedules sc WHERE sc.tenant = $1 AND sc."key" = $2'),
  listSchedules: sql(
    "SELECT",
    SCHEDULE_COLUMNS,
    "FROM steady_schedules sc WHERE ($1::text IS NULL OR sc.tenant = $1) ORDER BY sc.created_at, sc.id",
  ),
  deleteSchedule: sql('DELETE FROM steady_schedules sc WHERE sc.tenant = $1 AND sc."key" = $2 RETURNING sc.id'),
  dueSchedules: sql(
    "SELECT",
    SCHEDULE_COLUMNS,
    "FROM steady_schedules sc",
    "WHERE sc.enabled AND sc.next_at <= $1::timestamptz AND ($2::text IS NULL OR sc.tenant = $2)",
    "AND sc.flow IN (SELECT jsonb_array_elements_text($3::text::jsonb))",
    "ORDER BY sc.next_at, sc.id",
  ),
  advanceSchedule: sql(
    "UPDATE steady_schedules sc SET next_at = $4::timestamptz, last_run_id = $5, updated_at = $6::timestamptz",
    "WHERE sc.id = $1 AND sc.tenant = $2 AND sc.next_at = $3::timestamptz",
    "RETURNING sc.id",
  ),
} as const

/** The statements this store sends, for audits and tests. */
export const POSTGRES_STATEMENTS: Readonly<Record<string, string>> = Object.freeze({ ...Q })

// ---------------------------------------------------------------------------------------------
// Row mapping

const json = (value: unknown): string => JSON.stringify(value === undefined ? null : value)
const iso = (date: Date | null | undefined): string | null => (date ? new Date(date).toISOString() : null)

function parseJson(value: unknown): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === "string") return JSON.parse(value)
  return value
}

function toDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null
  if (value instanceof Date) return value
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n)) throw new SteadyError(`Unexpected time value from the database: ${String(value)}`)
  return new Date(Math.round(n))
}

const req = (value: unknown): Date => toDate(value) ?? new Date(0)
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value))
const num = (value: unknown): number => Number(value)

function toRun(row: Row): RunRecord {
  return {
    id: String(row.id),
    tenant: String(row.tenant),
    flow: String(row.flow),
    key: str(row.key),
    status: String(row.status) as RunStatus,
    input: parseJson(row.input),
    output: parseJson(row.output),
    error: str(row.error),
    cursor: num(row.cursor),
    wakeAt: toDate(row.wake_at),
    waitingSignal: str(row.waiting_signal),
    leaseUntil: toDate(row.lease_until),
    leaseOwner: str(row.lease_owner),
    attempts: num(row.attempts),
    lastTimeoutAt: (parseJson(row.last_timeout_at) ?? {}) as Record<string, string>,
    createdAt: req(row.created_at),
    updatedAt: req(row.updated_at),
    completedAt: toDate(row.completed_at),
    scheduleId: str(row.schedule_id),
  }
}

function toStep(row: Row): StepRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    seq: num(row.seq),
    name: String(row.name),
    attempt: num(row.attempt),
    status: String(row.status) as StepStatus,
    startedAt: req(row.started_at),
    finishedAt: toDate(row.finished_at),
    result: parseJson(row.result),
    error: str(row.error),
  }
}

function toSignal(row: Row): SignalRecord {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    name: String(row.name),
    payload: parseJson(row.payload),
    late: row.late === true || row.late === "t" || row.late === "true",
    createdAt: req(row.created_at),
    consumedAt: toDate(row.consumed_at),
  }
}

function toSchedule(row: Row): ScheduleRecord {
  return {
    id: String(row.id),
    tenant: String(row.tenant),
    flow: String(row.flow),
    cron: String(row.cron),
    tz: String(row.tz),
    input: parseJson(row.input),
    key: String(row.key),
    nextAt: req(row.next_at),
    lastRunId: str(row.last_run_id),
    enabled: row.enabled === true || row.enabled === "t" || row.enabled === "true",
    createdAt: req(row.created_at),
    updatedAt: req(row.updated_at),
  }
}

/** A `RunPatch` as JSON: absent fields stay absent, dates become ISO text. */
function patchJson(patch: RunPatch | undefined): string {
  const out: Record<string, unknown> = {}
  if (!patch) return "{}"
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) continue
    out[field] = value instanceof Date ? value.toISOString() : value
  }
  return JSON.stringify(out)
}

// ---------------------------------------------------------------------------------------------
// Migrations

/** Error codes of a concurrent `CREATE ... IF NOT EXISTS` that lost the race: the object exists. */
const ALREADY_EXISTS = new Set(["23505", "42P07", "42710"])

/** Run the idempotent schema statements one by one. Safe on every boot and from several processes. */
export async function runMigration(db: SqlAdapter): Promise<void> {
  for (const statement of MIGRATION_STATEMENTS) {
    try {
      await db.query(statement, [])
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code
      if (typeof code === "string" && ALREADY_EXISTS.has(code)) continue
      throw error
    }
  }
}

/**
 * Create the Steady tables and indexes if they are missing (the content of `sql/steady.sql`).
 * Accepts a `SqlAdapter` or any `StoreAdapter` (then it calls its `migrate`).
 */
export async function migrate(db: SqlAdapter | StoreAdapter): Promise<void> {
  if (typeof (db as Partial<StoreAdapter>).claimDue === "function") return (db as StoreAdapter).migrate()
  return runMigration(db as SqlAdapter)
}

// ---------------------------------------------------------------------------------------------
// The store

/** Thrown when `db.query` does not return an array of rows (a raw driver object was passed). */
function notAnAdapter(result: unknown): SteadyError {
  const hasRows = result !== null && typeof result === "object" && Array.isArray((result as { rows?: unknown }).rows)
  return new SteadyError(
    hasRows
      ? "db.query returned a result object with `.rows`, not an array of rows: wrap a pg Pool with pgAdapter(pool) (from @solustiq/steady/pg)"
      : "db.query must resolve to an array of row objects (use pgAdapter, postgresAdapter or neonAdapter)",
  )
}

/** Probe that checks the adapter's result shape before Steady writes anything. */
const PROBE = "SELECT 1 AS ok"

/** Create the Postgres `StoreAdapter` over a `SqlAdapter`. Call `migrate()` once before use. */
export function postgresStore(db: SqlAdapter): StoreAdapter {
  if (!db || typeof db.query !== "function") throw new SteadyError("postgresStore: a SqlAdapter ({ query(sql, params) }) is required")
  /**
   * The adapter is checked once with `SELECT 1` before the first statement, so a raw `pg.Pool`
   * (which resolves to `{ rows }`) is refused before anything is written. A probe that fails for
   * another reason (the database is down) is tried again on the next call.
   */
  let checked: Promise<void> | null = null
  const check = (): Promise<void> => {
    checked ??= (async () => {
      const result: unknown = await db.query(PROBE, [])
      if (!Array.isArray(result)) throw notAnAdapter(result)
    })().catch((error: unknown) => {
      if (!(error instanceof SteadyError)) checked = null
      throw error
    })
    return checked
  }
  const q = async (text: string, params: unknown[]): Promise<Row[]> => {
    await check()
    const result: unknown = await db.query<Row>(text, params)
    if (!Array.isArray(result)) throw notAnAdapter(result)
    return result as Row[]
  }

  const store: StoreAdapter = {
    async migrate() {
      await check()
      await runMigration(db)
    },

    async createRun(run) {
      assertJsonSize("Run input", run.input, LIMITS.inputBytes)
      const inserted = await q(Q.createRun, [
        run.id,
        run.tenant,
        run.flow,
        run.key,
        json(run.input),
        iso(run.wakeAt),
        run.scheduleId,
        iso(run.now),
      ])
      if (inserted[0]) return { run: toRun(inserted[0]), created: true }
      // Only a keyed insert can conflict; the unique index decided, so read the winner.
      if (run.key !== null) {
        const existing = await q(Q.findRunByKey, [run.tenant, run.flow, run.key])
        if (existing[0]) return { run: toRun(existing[0]), created: false }
      }
      throw new SteadyError(`createRun: insert of run ${run.id} returned nothing`)
    },

    async getRun(tenant, id) {
      const rows = await q(Q.getRun, [id, tenant])
      return rows[0] ? toRun(rows[0]) : null
    },

    async findRunByKey(tenant, flow, key) {
      if (flow === ONCE_FLOW) return null
      const rows = await q(Q.findRunByKey, [tenant, flow, key])
      return rows[0] ? toRun(rows[0]) : null
    },

    async listRuns(filter) {
      const statuses =
        filter.status === undefined ? null : json(Array.isArray(filter.status) ? filter.status : [filter.status])
      const rows = await q(Q.listRuns, [
        filter.tenant,
        filter.flow ?? null,
        filter.key ?? null,
        statuses,
        filter.limit ?? null,
        iso(filter.before?.createdAt),
        filter.before?.id ?? null,
      ])
      return rows.map(toRun)
    },

    async updateRun(tenant, id, expectStatus, patch) {
      const { now, ...rest } = patch
      const rows = await q(Q.updateRun, [id, tenant, json(expectStatus), patchJson(rest), iso(now)])
      return rows[0] ? toRun(rows[0]) : null
    },

    async claimDue(options) {
      const rows = await q(Q.claimDue, [
        options.tenant,
        json(options.flows),
        json(options.excludeIds ?? []),
        iso(options.now),
        options.limit,
        options.owner,
        iso(new Date(options.now.getTime() + options.leaseMs)),
      ])
      return rows.map(toRun)
    },

    async sweepExpired(options) {
      const rows = await q(Q.sweepExpired, [options.tenant, iso(options.now), json(options.flows)])
      return rows.length
    },

    async heartbeat(tenant, runId, owner, leaseUntil, now) {
      const rows = await q(Q.heartbeat, [runId, tenant, owner, iso(leaseUntil), iso(now)])
      return rows.length > 0
    },

    async commit(tenant, runId, owner, write: CommitWrite) {
      const steps = write.steps ?? []
      for (const step of steps) assertStepSize(step)
      if (write.run?.output !== undefined) assertJsonSize("Flow output", write.run.output, LIMITS.resultBytes)

      // A journal row is only valid at the current cursor, and the same write must advance the
      // cursor past it. The statement checks the cursor in the database; this checks the write.
      let expectCursor = write.expectCursor ?? null
      const journal = steps.filter((step) => JOURNAL_STATUSES.includes(step.status))
      if (journal.length > 1) return false
      const entry = journal[0]
      if (entry) {
        if (expectCursor !== null && expectCursor !== entry.seq) return false
        if (write.run?.cursor !== entry.seq + 1) return false
        expectCursor = entry.seq
      }

      const stepRows = steps.map((step, i) => ({
        i,
        seq: step.seq,
        name: step.name,
        attempt: step.attempt,
        status: step.status,
        started_at: iso(step.startedAt),
        finished_at: iso(step.finishedAt),
        result: step.result === undefined ? null : step.result,
        error: step.error,
      }))
      const arm = write.armSignal
        ? json({ name: write.armSignal.name, since: iso(write.armSignal.since), acceptLate: write.armSignal.acceptLate })
        : null
      const tmo = write.timeoutSignal
        ? json({ name: write.timeoutSignal.name, deadline: iso(write.timeoutSignal.deadline) })
        : null
      const now = iso(write.now)
      const rows = await q(Q.commit, [
        runId,
        tenant,
        owner,
        now,
        expectCursor,
        write.consumeSignalId ?? null,
        JSON.stringify(stepRows),
        patchJson(write.run),
        arm,
        tmo,
      ])
      if (num(rows[0]?.n ?? 0) !== 1) return false

      // Second looks with a fresh snapshot, for signals that committed while this statement
      // waited on the run lock (see the statements above). Each one is idempotent.
      if (write.timeoutSignal) {
        await q(Q.flagLate, [runId, tenant, write.timeoutSignal.name])
      }
      if (write.armSignal) {
        await q(Q.unflagLate, [runId, tenant, write.armSignal.name, iso(write.armSignal.since)])
      }
      if (write.run?.status === "waiting" && typeof write.run.waitingSignal === "string") {
        await q(Q.wakeIfSignalled, [runId, tenant, write.run.waitingSignal, now, arm])
      }
      return true
    },

    async listSteps(tenant, runId) {
      const rows = await q(Q.listSteps, [runId, tenant])
      return rows.map(toStep)
    },

    async addSignal(signal) {
      assertJsonSize("Signal payload", signal.payload, LIMITS.signalBytes)
      const rows = await q(Q.addSignal, [
        signal.id,
        signal.runId,
        signal.tenant,
        signal.name,
        json(signal.payload),
        iso(signal.now),
        LIMITS.maxBufferedSignals,
      ])
      const row = rows[0]
      if (!row) throw new RunNotFoundError(signal.runId)
      if (row.id === null || row.id === undefined) {
        throw new LimitExceededError("Buffered signals of run " + signal.runId, LIMITS.maxBufferedSignals)
      }
      return { signal: toSignal(row), woke: row.woke === true || row.woke === "t" || row.woke === "true" }
    },

    async findSignal(tenant, runId, name, options = {}) {
      const rows = await q(Q.findSignal, [runId, tenant, name, options.acceptLate === true, iso(options.since)])
      return rows[0] ? toSignal(rows[0]) : null
    },

    async listSignals(tenant, runId) {
      const rows = await q(Q.listSignals, [runId, tenant])
      return rows.map(toSignal)
    },

    async claimOnce(tenant, key, runId, now) {
      const inserted = await q(Q.claimOnce, [globalThis.crypto.randomUUID(), tenant, key, json({ runId }), iso(now)])
      if (inserted.length > 0) return true
      const holder = await q(Q.onceHolder, [tenant, key])
      return holder[0]?.holder === runId
    },

    async upsertSchedule(schedule) {
      assertJsonSize("Schedule input", schedule.input, LIMITS.inputBytes)
      const rows = await q(Q.upsertSchedule, [
        schedule.id,
        schedule.tenant,
        schedule.flow,
        schedule.cron,
        schedule.tz,
        json(schedule.input),
        schedule.key,
        iso(schedule.nextAt),
        schedule.enabled,
        iso(schedule.now),
      ])
      if (!rows[0]) throw new SteadyError(`upsertSchedule: "${schedule.key}" returned nothing`)
      return toSchedule(rows[0])
    },

    async getSchedule(tenant, key) {
      const rows = await q(Q.getSchedule, [tenant, key])
      return rows[0] ? toSchedule(rows[0]) : null
    },

    async listSchedules(tenant) {
      const rows = await q(Q.listSchedules, [tenant])
      return rows.map(toSchedule)
    },

    async deleteSchedule(tenant, key) {
      const rows = await q(Q.deleteSchedule, [tenant, key])
      return rows.length > 0
    },

    async dueSchedules(now, tenant, flows) {
      const rows = await q(Q.dueSchedules, [iso(now), tenant, json(flows)])
      return rows.map(toSchedule)
    },

    async advanceSchedule(tenant, id, expectNextAt, nextAt, lastRunId, now) {
      const rows = await q(Q.advanceSchedule, [id, tenant, iso(expectNextAt), iso(nextAt), lastRunId, iso(now)])
      return rows.length > 0
    },
  }
  return store
}
