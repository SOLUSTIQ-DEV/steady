/**
 * The run timeline returned by `history(runId)`: every step attempt with timing, every park, log
 * line and signal (late ones included), in time order. Values and texts are summarized to 8 KB
 * (`LIMITS.summaryBytes`) so a timeline is always safe to render or ship to a log.
 */
import { SENSITIVE_PLACEHOLDER, isSensitive } from "./envelope.js"
import { LIMITS, capText, summarize } from "./limits.js"
import type { SignalRecord, StepRecord } from "./types.js"

/** One attempt of an operation: a step, or the recorded outcome of a sleep, wait or once. */
export interface TimelineStep {
  kind: "step"
  /** What the operation was. */
  op: "step" | "sleep" | "wait" | "once"
  seq: number
  /** The step name; the signal name for a wait; the key for a once; `"sleep"` for a sleep. */
  name: string
  attempt: number
  /** `completed` and `failed` are journal entries; `retrying` is a failed attempt that was retried. */
  status: "completed" | "failed" | "retrying"
  at: Date
  startedAt: Date
  finishedAt: Date | null
  durationMs: number | null
  /** The recorded result (summarized). For a wait: `{ payload, signalId }` or `{ timedOut: true }`. */
  result: unknown
  error: string | null
}

/** The run released its lease for a sleep or a wait. */
export interface TimelinePark {
  kind: "park"
  seq: number
  reason: "sleep" | "signal"
  /** The awaited signal, for a wait. */
  signal: string | null
  at: Date
  /** When it becomes due by time: the wake time of a sleep or the deadline of a wait, if any. */
  until: Date | null
}

/** A message written with `f.log`. */
export interface TimelineLog {
  kind: "log"
  seq: number
  at: Date
  message: string
}

/** A signal sent to the run. `late` ones were never consumed by a wait unless it accepted late signals. */
export interface TimelineSignal {
  kind: "signal"
  id: string
  name: string
  at: Date
  payload: unknown
  late: boolean
  consumedAt: Date | null
}

export type TimelineEntry = TimelineStep | TimelinePark | TimelineLog | TimelineSignal

const opOf = (name: string): { op: TimelineStep["op"]; name: string } => {
  if (name === "$sleep") return { op: "sleep", name: "sleep" }
  if (name.startsWith("$signal:")) return { op: "wait", name: name.slice("$signal:".length) }
  if (name.startsWith("$once:")) return { op: "once", name: name.slice("$once:".length) }
  return { op: "step", name }
}

const dateOrNull = (value: unknown): Date | null => {
  if (typeof value !== "string") return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Build the timeline from the step log and the signals of one run. */
export function buildTimeline(steps: StepRecord[], signals: SignalRecord[]): TimelineEntry[] {
  const entries: Array<{ entry: TimelineEntry; order: number }> = []
  let order = 0
  for (const row of steps) {
    order += 1
    if (row.status === "log") {
      const message = (row.result as { message?: unknown } | null)?.message
      entries.push({
        order,
        entry: { kind: "log", seq: row.seq, at: row.startedAt, message: capText(String(message ?? ""), LIMITS.summaryBytes) },
      })
      continue
    }
    if (row.status === "parked") {
      const result = (row.result ?? {}) as { wakeAt?: unknown; deadline?: unknown; signal?: unknown }
      const isSleep = row.name === "$sleep"
      entries.push({
        order,
        entry: {
          kind: "park",
          seq: row.seq,
          reason: isSleep ? "sleep" : "signal",
          signal: isSleep ? null : opOf(row.name).name,
          at: row.startedAt,
          until: dateOrNull(isSleep ? result.wakeAt : result.deadline),
        },
      })
      continue
    }
    const { op, name } = opOf(row.name)
    entries.push({
      order,
      entry: {
        kind: "step",
        op,
        seq: row.seq,
        name,
        attempt: row.attempt,
        status: row.status,
        at: row.startedAt,
        startedAt: row.startedAt,
        finishedAt: row.finishedAt,
        durationMs: row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : null,
        result: isSensitive(row.result) ? SENSITIVE_PLACEHOLDER : summarize(row.result),
        error: row.error === null ? null : capText(row.error, LIMITS.summaryBytes),
      },
    })
  }
  for (const signal of signals) {
    order += 1
    entries.push({
      order,
      entry: {
        kind: "signal",
        id: signal.id,
        name: signal.name,
        at: signal.createdAt,
        payload: summarize(signal.payload),
        late: signal.late,
        consumedAt: signal.consumedAt,
      },
    })
  }
  // Time order; rows written at the same instant keep their log order, steps before signals.
  entries.sort((a, b) => a.entry.at.getTime() - b.entry.at.getTime() || a.order - b.order)
  return entries.map((e) => e.entry)
}
