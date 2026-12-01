/**
 * Optional Drizzle schema of the Steady tables, for projects that manage migrations with
 * drizzle-kit or want typed queries over Steady's tables. Steady itself does not need it.
 *
 * ```ts
 * export * from "@solustiq/steady/drizzle" // in your drizzle schema file
 * ```
 *
 * Requires `drizzle-orm` (an optional peer dependency). The canonical schema is `sql/steady.sql`;
 * this file mirrors it (a test compares the two).
 */
import { sql } from "drizzle-orm"
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core"

const tz = { withTimezone: true } as const

export const steadyRuns = pgTable(
  "steady_runs",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    flow: text("flow").notNull(),
    key: text("key"),
    status: text("status").notNull(),
    input: jsonb("input"),
    output: jsonb("output"),
    error: text("error"),
    cursor: integer("cursor").notNull().default(0),
    wakeAt: timestamp("wake_at", tz),
    waitingSignal: text("waiting_signal"),
    lastTimeoutAt: jsonb("last_timeout_at").notNull().default(sql`'{}'::jsonb`),
    leaseUntil: timestamp("lease_until", tz),
    leaseOwner: text("lease_owner"),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", tz).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", tz).notNull().defaultNow(),
    completedAt: timestamp("completed_at", tz),
    scheduleId: text("schedule_id"),
  },
  (t) => [
    check(
      "steady_runs_status_check",
      sql`status IN ('pending', 'running', 'sleeping', 'waiting', 'completed', 'failed', 'cancelled')`,
    ),
    uniqueIndex("steady_runs_tenant_flow_key").on(t.tenant, t.flow, t.key).where(sql`"key" IS NOT NULL`),
    index("steady_runs_status_wake").on(t.status, t.wakeAt),
    index("steady_runs_lease").on(t.leaseUntil),
    index("steady_runs_tenant_created").on(t.tenant, t.createdAt),
    // The claim order, over live runs only.
    index("steady_runs_due")
      .on(sql`(COALESCE(${t.wakeAt}, ${t.leaseUntil}, ${t.createdAt}))`, t.id)
      .where(sql`status IN ('pending', 'sleeping', 'waiting', 'running')`),
  ],
)

export const steadySteps = pgTable(
  "steady_steps",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => steadyRuns.id, { onDelete: "cascade" }),
    tenant: text("tenant").notNull(),
    seq: integer("seq").notNull(),
    name: text("name").notNull(),
    attempt: integer("attempt").notNull(),
    status: text("status").notNull(),
    startedAt: timestamp("started_at", tz).notNull(),
    finishedAt: timestamp("finished_at", tz),
    result: jsonb("result"),
    error: text("error"),
  },
  (t) => [
    check("steady_steps_status_check", sql`status IN ('completed', 'failed', 'retrying', 'parked', 'log')`),
    index("steady_steps_run").on(t.runId, t.id),
  ],
)

export const steadySignals = pgTable(
  "steady_signals",
  {
    id: text("id").primaryKey(),
    ord: bigint("ord", { mode: "number" }).generatedAlwaysAsIdentity(),
    runId: text("run_id")
      .notNull()
      .references(() => steadyRuns.id, { onDelete: "cascade" }),
    tenant: text("tenant").notNull(),
    name: text("name").notNull(),
    payload: jsonb("payload"),
    late: boolean("late").notNull().default(false),
    createdAt: timestamp("created_at", tz).notNull(),
    consumedAt: timestamp("consumed_at", tz),
  },
  (t) => [index("steady_signals_run_name").on(t.runId, t.name, t.ord)],
)

export const steadySchedules = pgTable(
  "steady_schedules",
  {
    id: text("id").primaryKey(),
    tenant: text("tenant").notNull(),
    flow: text("flow").notNull(),
    cron: text("cron").notNull(),
    tz: text("tz").notNull(),
    input: jsonb("input"),
    key: text("key").notNull(),
    nextAt: timestamp("next_at", tz).notNull(),
    lastRunId: text("last_run_id"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", tz).notNull(),
    updatedAt: timestamp("updated_at", tz).notNull(),
  },
  (t) => [
    uniqueIndex("steady_schedules_tenant_key").on(t.tenant, t.key),
    index("steady_schedules_due").on(t.enabled, t.nextAt),
  ],
)
