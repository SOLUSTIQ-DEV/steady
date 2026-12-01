/**
 * The main example of README.md, compiled and run against the in-memory store.
 *
 * The block between the README markers below is a verbatim copy of the README snippet (only the
 * import specifier differs: "./index.js" here, "@solustiq/steady" in the README). The first test
 * fails when the two drift apart, so the README never shows code that does not compile or run.
 */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it, vi } from "vitest"
import { memoryStore } from "./store/memory.js"

// The snippet's surroundings: a database and the two functions it calls.
vi.useFakeTimers({ toFake: ["Date"] })
vi.setSystemTime(new Date("2026-03-02T09:00:00.000Z"))
const db = memoryStore()
const emails: Array<{ to: string; template: string }> = []
let accounts = 0
async function createAccount(email: string): Promise<{ id: string; email: string }> {
  accounts += 1
  return { id: `acct-${accounts}`, email }
}
async function sendEmail(to: string, template: string): Promise<void> {
  emails.push({ to, template })
}

// README:start
import { createSteady } from "./index.js"

const steady = createSteady({ db, tenant: "acme" }) // db: pgAdapter(pool), postgresAdapter(sql) or neonAdapter(url)

const onboarding = steady.defineFlow("onboarding", async (f, user: { email: string }) => {
  const account = await f.step("create-account", () => createAccount(user.email))
  await f.step("send-welcome", () => sendEmail(user.email, "welcome"))
  const verified = await f.waitForSignal("email-verified", { timeout: "3d" })
  if (!verified) await f.step("send-reminder", () => sendEmail(user.email, "reminder"))
  await f.sleep("7d")
  await f.step("send-tips", () => sendEmail(user.email, "tips"))
  return { accountId: account.id }
})

await steady.start(onboarding, { email: "ada@example.com" }, { key: "user-42" }) // key: an opaque id, never personal data
await steady.tick() // call this every minute: a cron route, a loop, a worker
// README:end

const advance = (ms: number): void => {
  vi.setSystemTime(new Date(Date.now() + ms))
}
const DAY = 86_400_000

afterAll(() => {
  vi.useRealTimers()
})

/** The ts block between the markers of a file, trimmed of trailing spaces. */
function region(text: string, start: string, end: string): string {
  const from = text.indexOf(start)
  const to = text.indexOf(end, from + start.length)
  if (from < 0 || to < 0) throw new Error(`markers ${start} / ${end} not found`)
  return text
    .slice(from + start.length, to)
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim()
}

describe("README example", () => {
  it("is a verbatim copy of the README snippet", () => {
    const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8")
    const self = readFileSync(fileURLToPath(import.meta.url), "utf8")
    const inReadme = region(readme, "<!-- readme-example:start -->", "<!-- readme-example:end -->")
      .replace(/^```ts\n/, "")
      .replace(/\n```$/, "")
    const inTest = region(self, "// README:start", "// README:end").replace('"./index.js"', '"@solustiq/steady"')
    expect(inReadme).toBe(inTest)
  })

  it("runs: the verified path", async () => {
    const run = (await steady.list({ flow: onboarding })).runs.find((r) => r.key === "user-42")!
    // The tick above created the account, sent the welcome mail and parked on the wait.
    expect(run.status).toBe("waiting")
    expect(emails).toEqual([{ to: "ada@example.com", template: "welcome" }])

    const sent = await steady.signal({ flow: onboarding, key: "user-42" }, "email-verified")
    expect(sent.woke).toBe(true)
    await steady.tick()
    expect((await steady.get(run.id))?.status).toBe("sleeping")

    advance(7 * DAY + 60_000)
    await steady.tick()
    const done = await steady.get(run.id)
    expect(done).toMatchObject({ status: "completed", output: { accountId: "acct-1" } })
    expect(emails.map((e) => e.template)).toEqual(["welcome", "tips"])
    // Recorded steps were replayed, not run again.
    expect(accounts).toBe(1)
  })

  it("runs: the timeout path sends a reminder", async () => {
    emails.length = 0
    const started = await steady.start(onboarding, { email: "bob@example.com" }, { key: "bob@example.com" })
    expect(started.created).toBe(true)
    // Starting again with the same key returns the same run and writes nothing.
    const again = await steady.start(onboarding, { email: "bob@example.com" }, { key: "bob@example.com" })
    expect(again).toMatchObject({ id: started.id, created: false })

    await steady.tick()
    expect((await steady.get(started.id))?.status).toBe("waiting")
    advance(3 * DAY + 60_000)
    await steady.tick()
    expect((await steady.get(started.id))?.status).toBe("sleeping")
    advance(7 * DAY + 60_000)
    await steady.tick()
    expect(await steady.get(started.id)).toMatchObject({ status: "completed", output: { accountId: "acct-2" } })
    expect(emails.map((e) => e.template)).toEqual(["welcome", "reminder", "tips"])
  })
})
