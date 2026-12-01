/**
 * Lifecycle events for logging and metrics (`createSteady({ onEvent })`).
 *
 * Payloads carry only what was stored, after redaction: inputs, results and outputs are the
 * redacted values, summarized to 8 KB (`LIMITS.summaryBytes`); errors are the stored `Name: message`
 * text. A hook that throws or rejects is ignored; it never affects a run.
 */

interface EventBase {
  /** When the event happened, by the instance clock. */
  at: Date
  tenant: string
  runId: string
  flow: string
}

/** A run was created by `start` or by a schedule (not emitted when `start` returned an existing run). */
export interface RunStartedEvent extends EventBase {
  type: "run.started"
  key: string | null
  input: unknown
  scheduleId: string | null
}

/** A step body is about to run (not emitted on replay). */
export interface StepStartedEvent extends EventBase {
  type: "step.started"
  step: string
  seq: number
  attempt: number
}

/** A step body finished and its result was recorded. */
export interface StepCompletedEvent extends EventBase {
  type: "step.completed"
  step: string
  seq: number
  attempt: number
  durationMs: number
  result: unknown
}

/** A step attempt failed. `willRetry` tells whether the run was parked for another attempt. */
export interface StepFailedEvent extends EventBase {
  type: "step.failed"
  step: string
  seq: number
  attempt: number
  durationMs: number
  error: string
  willRetry: boolean
  /** When the next attempt is due, if `willRetry`. */
  retryAt: Date | null
}

/** The run released its lease until a time or a signal. */
export interface RunParkedEvent extends EventBase {
  type: "run.parked"
  reason: "sleep" | "signal" | "retry"
  /** When the run becomes due again; `null` for a wait without timeout. */
  wakeAt: Date | null
  /** The awaited signal name, for `reason: "signal"`. */
  signal: string | null
}

export interface RunCompletedEvent extends EventBase {
  type: "run.completed"
  output: unknown
}

export interface RunFailedEvent extends EventBase {
  type: "run.failed"
  error: string
}

/** `cancel` stopped the run. */
export interface RunCancelledEvent extends EventBase {
  type: "run.cancelled"
}

/** Every event `onEvent` receives. */
export type SteadyEvent =
  | RunStartedEvent
  | StepStartedEvent
  | StepCompletedEvent
  | StepFailedEvent
  | RunParkedEvent
  | RunCompletedEvent
  | RunFailedEvent
  | RunCancelledEvent

/** The `onEvent` hook. May return a promise; it is not awaited. */
export type EventHook = (event: SteadyEvent) => void | Promise<void>

/** Wrap a hook so that it can never throw into Steady. */
export function safeEmitter(hook: EventHook | undefined): (event: SteadyEvent) => void {
  if (!hook) return () => {}
  return (event) => {
    try {
      const result = hook(event)
      if (result && typeof (result as Promise<void>).then === "function") {
        ;(result as Promise<void>).then(undefined, () => {})
      }
    } catch {
      // A failing hook must never break a run.
    }
  }
}
