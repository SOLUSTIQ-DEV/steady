/**
 * The Steady schema. `sql/steady.sql` in the package is this text verbatim (a test keeps them
 * equal). Every statement is idempotent, so running it on every boot is safe.
 */

/** The migration, one statement per entry (drivers such as Neon HTTP take one statement per call). */
export const MIGRATION_STATEMENTS: readonly string[] = Object.freeze([
  `CREATE TABLE IF NOT EXISTS steady_runs (
  id text PRIMARY KEY,
  tenant text NOT NULL,
  flow text NOT NULL,
  "key" text,
  status text NOT NULL CHECK (status IN ('pending', 'running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled')),
  input jsonb,
  output jsonb,
  error text,
  "cursor" integer NOT NULL DEFAULT 0,
  wake_at timestamptz,
  waiting_signal text,
  last_timeout_at jsonb NOT NULL DEFAULT '{}'::jsonb,
  lease_until timestamptz,
  lease_owner text,
  attempts integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  schedule_id text
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS steady_runs_tenant_flow_key ON steady_runs (tenant, flow, "key") WHERE "key" IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS steady_runs_status_wake ON steady_runs (status, wake_at)`,
  `CREATE INDEX IF NOT EXISTS steady_runs_lease ON steady_runs (lease_until)`,
  `CREATE INDEX IF NOT EXISTS steady_runs_tenant_created ON steady_runs (tenant, created_at)`,
  `CREATE INDEX IF NOT EXISTS steady_runs_due ON steady_runs ((COALESCE(wake_at, lease_until, created_at)), id) WHERE status IN ('pending', 'sleeping', 'waiting', 'running')`,
  `CREATE TABLE IF NOT EXISTS steady_steps (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL REFERENCES steady_runs (id) ON DELETE CASCADE,
  tenant text NOT NULL,
  seq integer NOT NULL,
  name text NOT NULL,
  attempt integer NOT NULL,
  status text NOT NULL CHECK (status IN ('completed', 'failed', 'retrying', 'parked', 'log')),
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  result jsonb,
  error text
)`,
  `CREATE INDEX IF NOT EXISTS steady_steps_run ON steady_steps (run_id, id)`,
  `CREATE TABLE IF NOT EXISTS steady_signals (
  id text PRIMARY KEY,
  ord bigint GENERATED ALWAYS AS IDENTITY,
  run_id text NOT NULL REFERENCES steady_runs (id) ON DELETE CASCADE,
  tenant text NOT NULL,
  name text NOT NULL,
  payload jsonb,
  late boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL,
  consumed_at timestamptz
)`,
  `CREATE INDEX IF NOT EXISTS steady_signals_run_name ON steady_signals (run_id, name, ord)`,
  `CREATE TABLE IF NOT EXISTS steady_schedules (
  id text PRIMARY KEY,
  tenant text NOT NULL,
  flow text NOT NULL,
  cron text NOT NULL,
  tz text NOT NULL,
  input jsonb,
  "key" text NOT NULL,
  next_at timestamptz NOT NULL,
  last_run_id text,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS steady_schedules_tenant_key ON steady_schedules (tenant, "key")`,
  `CREATE INDEX IF NOT EXISTS steady_schedules_due ON steady_schedules (enabled, next_at)`,
])

/** The whole migration as one SQL text (the content of `sql/steady.sql`). */
export const STEADY_SQL: string =
  "-- @solustiq/steady schema. Idempotent: safe to run on every boot.\n\n" +
  MIGRATION_STATEMENTS.map((statement) => statement + ";\n").join("\n")
