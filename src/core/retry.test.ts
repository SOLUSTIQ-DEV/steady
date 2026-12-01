import { describe, expect, it } from "vitest"
import { SteadyError } from "./errors.js"
import { DEFAULT_RETRY_POLICY, backoffDelay, resolveRetryPolicy, shouldRetry } from "./retry.js"

describe("retry policy", () => {
  it("uses defaults and lets later layers win", () => {
    expect(resolveRetryPolicy()).toEqual({ ...DEFAULT_RETRY_POLICY })
    const policy = resolveRetryPolicy({ maxAttempts: 5, backoffMs: 10 }, { backoffMs: 20 })
    expect(policy.maxAttempts).toBe(5)
    expect(policy.backoffMs).toBe(20)
    expect(policy.maxBackoffMs).toBe(DEFAULT_RETRY_POLICY.maxBackoffMs)
  })

  it("validates values", () => {
    expect(() => resolveRetryPolicy({ maxAttempts: 0 })).toThrow(SteadyError)
    expect(() => resolveRetryPolicy({ maxAttempts: 1.5 })).toThrow(SteadyError)
    expect(() => resolveRetryPolicy({ backoffMs: -1 })).toThrow(SteadyError)
  })

  it("backs off exponentially up to the cap", () => {
    const policy = resolveRetryPolicy({ backoffMs: 1000, maxBackoffMs: 5000 })
    expect([1, 2, 3, 4, 5].map((a) => backoffDelay(policy, a))).toEqual([1000, 2000, 4000, 5000, 5000])
  })

  it("stops at maxAttempts and on non-retryable errors", () => {
    const policy = resolveRetryPolicy({
      maxAttempts: 3,
      nonRetryable: (e) => e instanceof TypeError,
    })
    expect(shouldRetry(policy, 1, new Error("x"))).toBe(true)
    expect(shouldRetry(policy, 2, new Error("x"))).toBe(true)
    expect(shouldRetry(policy, 3, new Error("x"))).toBe(false)
    expect(shouldRetry(policy, 1, new TypeError("x"))).toBe(false)
  })
})
