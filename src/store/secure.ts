/**
 * Transparent encryption at rest over any `StoreAdapter`. Run inputs and outputs, step results,
 * signal payloads and schedule inputs are encrypted before they reach the inner store and
 * decrypted when they come back, so the engine and the public API never see ciphertext.
 *
 * Without a key (`NO_CIPHER`) values pass through, and reading an encrypted value throws
 * `DecryptionError` instead of handing ciphertext to a flow. With a key, a stored value that is not
 * encrypted throws `DecryptionError` too, unless `allowPlaintext` (migration mode) is set.
 *
 * `claimDue` returns the claimed runs still sealed: the engine opens each one with `openRun`
 * inside its own execution, so one run that cannot be decrypted fails alone instead of making
 * the claim (and with it the whole tick) throw. `dueSchedules` does the same for schedules: tick
 * opens each due schedule with `openSchedule`, so one schedule that cannot be decrypted is
 * reported alone and the others still fire.
 */
import type { Cipher } from "../core/crypto.js"
import { EncryptionRequiredError } from "../core/errors.js"
import { isSensitive } from "../core/envelope.js"
import type { RunRecord, ScheduleRecord, SignalRecord, StepRecord } from "../core/types.js"
import type { CommitWrite, StoreAdapter } from "./types.js"

/** Associated data: each value is bound to its row and column. */
const AAD = {
  runInput: (id: string) => "steady:run:" + id + ":input",
  runOutput: (id: string) => "steady:run:" + id + ":output",
  step: (runId: string, seq: number) => "steady:step:" + runId + ":" + String(seq),
  signal: (runId: string, id: string) => "steady:signal:" + runId + ":" + id,
  scheduleInput: (tenant: string, key: string) => "steady:schedule:" + tenant + ":" + key + ":input",
}

/** Decrypt the input and output of a run read from the inner store. */
export function openRun(cipher: Cipher, run: RunRecord): RunRecord {
  return {
    ...run,
    input: cipher.decrypt(run.input, AAD.runInput(run.id)),
    // SQL NULL until the run completes.
    output: cipher.decrypt(run.output, AAD.runOutput(run.id), { nullable: true }),
  }
}

/** Decrypt the input of a schedule read from the inner store. */
export function openSchedule(cipher: Cipher, schedule: ScheduleRecord): ScheduleRecord {
  return { ...schedule, input: cipher.decrypt(schedule.input, AAD.scheduleInput(schedule.tenant, schedule.key)) }
}

/** Wrap a store so that payloads are encrypted at rest with `cipher`. */
export function secureStore(inner: StoreAdapter, cipher: Cipher, encrypt: boolean): StoreAdapter {
  const seal = (value: unknown, aad: string): unknown => (encrypt ? cipher.encrypt(value, aad) : value)
  const openRunOrNull = (run: RunRecord | null): RunRecord | null => (run ? openRun(cipher, run) : null)
  const openStep = (step: StepRecord): StepRecord => ({ ...step, result: cipher.decrypt(step.result, AAD.step(step.runId, step.seq)) })
  const openSignal = (signal: SignalRecord): SignalRecord => ({
    ...signal,
    payload: cipher.decrypt(signal.payload, AAD.signal(signal.runId, signal.id)),
  })
  const open = (schedule: ScheduleRecord): ScheduleRecord => openSchedule(cipher, schedule)

  return {
    migrate: () => inner.migrate(),

    async createRun(run) {
      const result = await inner.createRun({ ...run, input: seal(run.input, AAD.runInput(run.id)) })
      return { run: openRun(cipher, result.run), created: result.created }
    },
    getRun: async (tenant, id) => openRunOrNull(await inner.getRun(tenant, id)),
    findRunByKey: async (tenant, flow, key) => openRunOrNull(await inner.findRunByKey(tenant, flow, key)),
    listRuns: async (filter) => (await inner.listRuns(filter)).map((run) => openRun(cipher, run)),
    async updateRun(tenant, id, expectStatus, patch) {
      const sealed = patch.output === undefined ? patch : { ...patch, output: seal(patch.output, AAD.runOutput(id)) }
      return openRunOrNull(await inner.updateRun(tenant, id, expectStatus, sealed))
    },
    // Sealed on purpose (see above): the engine opens each run with `openRun`.
    claimDue: (options) => inner.claimDue(options),
    sweepExpired: (options) => inner.sweepExpired(options),
    heartbeat: (tenant, runId, owner, leaseUntil, now) => inner.heartbeat(tenant, runId, owner, leaseUntil, now),
    commit(tenant, runId, owner, write) {
      const sealed: CommitWrite = { ...write }
      if (write.steps) {
        // Defense in depth: a sensitive result never reaches a store unencrypted.
        const exposed = encrypt ? undefined : write.steps.find((step) => isSensitive(step.result))
        if (exposed) return Promise.reject(new EncryptionRequiredError(exposed.name))
        sealed.steps = write.steps.map((step) => ({ ...step, result: seal(step.result, AAD.step(runId, step.seq)) }))
      }
      if (write.run && write.run.output !== undefined) {
        sealed.run = { ...write.run, output: seal(write.run.output, AAD.runOutput(runId)) }
      }
      return inner.commit(tenant, runId, owner, sealed)
    },
    listSteps: async (tenant, runId) => (await inner.listSteps(tenant, runId)).map(openStep),

    async addSignal(signal) {
      const result = await inner.addSignal({ ...signal, payload: seal(signal.payload, AAD.signal(signal.runId, signal.id)) })
      return { signal: openSignal(result.signal), woke: result.woke }
    },
    async findSignal(tenant, runId, name, options) {
      const found = await inner.findSignal(tenant, runId, name, options)
      return found ? openSignal(found) : null
    },
    listSignals: async (tenant, runId) => (await inner.listSignals(tenant, runId)).map(openSignal),

    claimOnce: (tenant, key, runId, now) => inner.claimOnce(tenant, key, runId, now),

    async upsertSchedule(schedule) {
      const sealed = { ...schedule, input: seal(schedule.input, AAD.scheduleInput(schedule.tenant, schedule.key)) }
      return open(await inner.upsertSchedule(sealed))
    },
    async getSchedule(tenant, key) {
      const found = await inner.getSchedule(tenant, key)
      return found ? open(found) : null
    },
    listSchedules: async (tenant) => (await inner.listSchedules(tenant)).map(open),
    deleteSchedule: (tenant, key) => inner.deleteSchedule(tenant, key),
    // Sealed on purpose (see above): tick opens each schedule with `openSchedule`.
    dueSchedules: (now, tenant, flows) => inner.dueSchedules(now, tenant, flows),
    advanceSchedule: (tenant, id, expectNextAt, nextAt, lastRunId, now) =>
      inner.advanceSchedule(tenant, id, expectNextAt, nextAt, lastRunId, now),
  }
}
