/**
 * Steady in a long-running Node process: a tick loop drives a welcome flow
 * (create the account, send a welcome mail, wait, send tips).
 *
 * Run from packages/steady after `pnpm build`:
 *   node examples/node-loop/main.ts                                  (Node 22.18+, or: npx tsx examples/node-loop/main.ts)
 *   DATABASE_URL=postgres://user:pass@host/db node examples/node-loop/main.ts   (real Postgres through `pg`)
 *
 * Without DATABASE_URL the in-memory store is used, so nothing survives the process. With it, stop
 * the process during the wait (Ctrl+C) and start it again: the run resumes where it parked and the
 * welcome mail is not sent twice.
 */
import { pathToFileURL } from "node:url"

import { createSteady, memoryStore, type RunRecord, type SqlAdapter, type StoreAdapter } from "@solustiq/steady"
import { pgAdapter } from "@solustiq/steady/pg"

/** The in-memory store, or Postgres through `pg` when DATABASE_URL is set. */
async function database(): Promise<{ db: StoreAdapter | SqlAdapter; close: () => Promise<void> }> {
  const url = process.env.DATABASE_URL
  if (!url) return { db: memoryStore(), close: async () => {} }
  const pg = (await import("pg")).default
  const pool = new pg.Pool({ connectionString: url })
  return { db: pgAdapter(pool), close: () => pool.end() }
}

export interface NodeLoopOptions {
  /** Pause between ticks. A real service ticks every few seconds to a minute. */
  tickEveryMs?: number
  /** How long the flow waits between the two mails. */
  pause?: string
  log?: (line: string) => void
}

export async function main(options: NodeLoopOptions = {}): Promise<RunRecord | null> {
  const log = options.log ?? console.log
  const tickEveryMs = options.tickEveryMs ?? 500
  const { db, close } = await database()
  const steady = createSteady({ db, tenant: "example" })
  await steady.migrate() // creates the tables if missing; safe on every boot

  const welcome = steady.defineFlow("welcome", async (f, input: { email: string }) => {
    const account = await f.step("create-account", () => ({ id: `acct-${input.email}` }))
    await f.step("send-welcome", () => log(`mail: welcome to ${input.email}`))
    await f.sleep(options.pause ?? "2s") // parks the run; no process is held while it sleeps
    await f.step("send-tips", () => log(`mail: tips to ${input.email}`))
    return { account: account.id }
  })

  // Idempotent: starting again with the same key returns the existing run.
  const run = await steady.start(welcome, { email: "ada@example.com" }, { key: "welcome:user-42" })
  log(`run ${run.id} ${run.created ? "started" : "already exists"}`)

  let stopping = false
  const stop = () => {
    stopping = true
  }
  process.once("SIGINT", stop)
  process.once("SIGTERM", stop)
  try {
    while (!stopping) {
      const result = await steady.tick({ concurrency: 4 })
      if (result.claimed > 0) log(`tick: claimed ${result.claimed}, completed ${result.completed}, parked ${result.parked}`)
      const current = await steady.get(run.id)
      if (current && (current.status === "completed" || current.status === "failed" || current.status === "cancelled")) {
        log(`run ${current.status}: ${JSON.stringify(current.output ?? current.error)}`)
        return current
      }
      await new Promise((resolve) => setTimeout(resolve, tickEveryMs))
    }
    log("stopped; the run resumes on the next start")
    return null
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    await close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
