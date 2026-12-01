import { SteadyError } from "./errors.js"
import type { RetryPolicy } from "./types.js"

/** Retry policy used when neither the step nor the flow sets one. */
export const DEFAULT_RETRY_POLICY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 3,
  backoffMs: 1_000,
  maxBackoffMs: 5 * 60_000,
})

/** Merge partial policies (later ones win) over the defaults and validate the result. */
export function resolveRetryPolicy(...layers: Array<Partial<RetryPolicy> | undefined>): RetryPolicy {
  const policy: RetryPolicy = { ...DEFAULT_RETRY_POLICY }
  for (const layer of layers) {
    if (!layer) continue
    if (layer.maxAttempts !== undefined) policy.maxAttempts = layer.maxAttempts
    if (layer.backoffMs !== undefined) policy.backoffMs = layer.backoffMs
    if (layer.maxBackoffMs !== undefined) policy.maxBackoffMs = layer.maxBackoffMs
    if (layer.nonRetryable !== undefined) policy.nonRetryable = layer.nonRetryable
  }
  if (!Number.isInteger(policy.maxAttempts) || policy.maxAttempts < 1) {
    throw new SteadyError(`retry.maxAttempts must be an integer >= 1, got ${policy.maxAttempts}`)
  }
  if (!Number.isFinite(policy.backoffMs) || policy.backoffMs < 0) {
    throw new SteadyError(`retry.backoffMs must be >= 0, got ${policy.backoffMs}`)
  }
  if (!Number.isFinite(policy.maxBackoffMs) || policy.maxBackoffMs < 0) {
    throw new SteadyError(`retry.maxBackoffMs must be >= 0, got ${policy.maxBackoffMs}`)
  }
  return policy
}

/**
 * Delay before the next attempt after attempt number `failedAttempt` (1 based) failed:
 * `backoffMs * 2^(failedAttempt - 1)`, capped at `maxBackoffMs`. Deterministic, no jitter.
 */
export function backoffDelay(policy: RetryPolicy, failedAttempt: number): number {
  const exponent = Math.max(0, failedAttempt - 1)
  const raw = policy.backoffMs * 2 ** exponent
  return Math.min(raw, policy.maxBackoffMs)
}

/** True when attempt number `failedAttempt` failed with `error` and another attempt is allowed. */
export function shouldRetry(policy: RetryPolicy, failedAttempt: number, error: unknown): boolean {
  if (failedAttempt >= policy.maxAttempts) return false
  if (policy.nonRetryable) {
    try {
      if (policy.nonRetryable(error)) return false
    } catch {
      return false
    }
  }
  return true
}
