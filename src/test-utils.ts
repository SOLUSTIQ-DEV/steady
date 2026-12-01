/**
 * Test helpers (not part of the published entry point).
 */
import { parseDuration } from "./core/duration.js"
import { createSteady, type Steady } from "./steady.js"
import { memoryStore, type MemoryStore } from "./store/memory.js"
import type { StoreAdapter } from "./store/types.js"

export interface FakeClock {
  now: () => Date
  advance: (by: string | number) => void
  set: (iso: string) => void
}

export function fakeClock(start = "2026-01-05T09:00:00.000Z"): FakeClock {
  let t = Date.parse(start)
  return {
    now: () => new Date(t),
    advance: (by) => {
      t += parseDuration(by)
    },
    set: (iso) => {
      t = Date.parse(iso)
    },
  }
}

export interface Harness {
  clock: FakeClock
  store: MemoryStore
  steady: Steady
  /** Another Steady instance (another process) on the same store and clock. */
  peer: (options?: { owner?: string; db?: StoreAdapter }) => Steady
}

export function harness(options: { start?: string; tenant?: string } = {}): Harness {
  const clock = fakeClock(options.start)
  const store = memoryStore()
  const tenant = options.tenant ?? "acme"
  const steady = createSteady({ db: store, clock: clock.now, tenant, owner: "runner-a" })
  return {
    clock,
    store,
    steady,
    peer: (peerOptions = {}) =>
      createSteady({ db: peerOptions.db ?? store, clock: clock.now, tenant, owner: peerOptions.owner ?? "runner-b" }),
  }
}

/** A promise you resolve from outside. */
export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}
