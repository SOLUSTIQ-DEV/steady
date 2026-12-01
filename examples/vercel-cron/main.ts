/**
 * Steady on Vercel (or any serverless host with a cron): a cron calls an API route every minute
 * and the route runs one `tick()`.
 *
 * In a Next.js app, put `GET` (and the instance above it) in `app/api/steady/tick/route.ts`, and add
 * to vercel.json:
 *   { "crons": [{ "path": "/api/steady/tick", "schedule": "* * * * *" }] }
 * Vercel sends `Authorization: Bearer $CRON_SECRET` when CRON_SECRET is set; the route refuses any
 * other caller. Use the Neon HTTP adapter (DATABASE_URL) so a cold start needs no connection pool.
 * Keep `leaseMs` above your longest step and `maxDuration` above the tick.
 *
 * Try it locally from packages/steady after `pnpm build` (simulates the cron calling the route):
 *   node examples/vercel-cron/main.ts          (Node 22.18+, or: npx tsx examples/vercel-cron/main.ts)
 */
import { pathToFileURL } from "node:url"

import { createSteady, memoryStore, type ScheduleRecord } from "@solustiq/steady"
import { neonAdapter } from "@solustiq/steady/neon"

// One instance per serverless instance (module scope), shared by every invocation.
const url = process.env.DATABASE_URL
export const steady = createSteady({ db: url ? neonAdapter(url) : memoryStore(), tenant: "example" })

export const dailyReport = steady.defineFlow("daily-report", async (f, input: { team: string }) => {
  const numbers = await f.step("collect", () => ({ team: input.team, bookings: 12 }))
  await f.step("send", () => ({ sentTo: `${input.team}@example.com`, bookings: numbers.bookings }))
  return numbers
})

// Boot work, once per cold start: tables (safe every time) and the schedule (re-registering the
// same cron keeps its next firing, so a cold start never loses or repeats one).
let ready: Promise<ScheduleRecord> | null = null
const boot = () =>
  (ready ??= (async () => {
    await steady.migrate()
    return steady.schedule(dailyReport, "0 9 * * 1-5", { tz: "Europe/Istanbul", input: { team: "sales" }, key: "daily-report:sales" })
  })())

export const maxDuration = 300

/** The cron route: authenticate, then one tick. */
export async function GET(req: Request): Promise<Response> {
  const secret = process.env.CRON_SECRET
  if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) {
    return Response.json({ error: "Unauthorized" }, { status: 401 })
  }
  await boot()
  const result = await steady.tick({ concurrency: 4, leaseMs: 60_000 })
  const { scheduled, swept, claimed, completed, failed, parked, lost, cancelled, errors } = result
  const counts = { scheduled, swept, claimed, completed, failed, parked, lost, cancelled, errors }
  return Response.json({ ok: errors.length === 0, ...counts }, { status: errors.length ? 500 : 200 })
}

export async function main(log: (line: string) => void = console.log): Promise<unknown> {
  process.env.CRON_SECRET ??= "local-cron-secret"
  const call = (auth?: string) =>
    GET(new Request("http://localhost/api/steady/tick", auth ? { headers: { authorization: auth } } : {}))

  log(`no bearer: HTTP ${(await call()).status}`)
  // Work enqueued by the app (for example from a sign-up handler) runs on the next cron call.
  const run = await steady.start(dailyReport, { team: "ops" }, { key: "report:ops:manual" })
  const response = await call(`Bearer ${process.env.CRON_SECRET}`)
  const body = await response.json()
  log(`cron tick: HTTP ${response.status} ${JSON.stringify(body)}`)
  const schedule = await boot()
  log(`run ${(await steady.get(run.id))?.status}; next scheduled report: ${schedule.nextAt.toISOString()}`)
  return body
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
