/**
 * The examples are part of the documentation: they must compile (tsc includes examples/) and run.
 * Each one is executed here against the source (vitest aliases "@solustiq/steady" to src).
 */
import { afterEach, describe, expect, it } from "vitest"

import { createApp, handleApproval, main as approvalWait, sign } from "./approval-wait/main.js"
import { main as nodeLoop } from "./node-loop/main.js"
import { GET, main as vercelCron } from "./vercel-cron/main.js"

describe("examples", () => {
  const saved = { ...process.env }
  afterEach(() => {
    process.env = { ...saved }
  })

  it("node-loop: the tick loop drives the flow through its sleep to completion", async () => {
    delete process.env.DATABASE_URL
    const lines: string[] = []
    const run = await nodeLoop({ tickEveryMs: 20, pause: "100ms", log: (l) => lines.push(l) })
    expect(run).toMatchObject({ status: "completed", output: { account: "acct-ada@example.com" } })
    expect(lines.filter((l) => l.startsWith("mail:"))).toEqual(["mail: welcome to ada@example.com", "mail: tips to ada@example.com"])
  })

  it("approval-wait: a forged approval is refused, a signed one wakes and finishes the run", async () => {
    const lines: string[] = []
    const run = await approvalWait((l) => lines.push(l))
    expect(run).toMatchObject({ status: "completed", output: { status: "paid", approver: "grace" } })
    expect(lines).toContain("forged approval: HTTP 401")
  })

  it("approval-wait handler: bad input and unknown runs never reach a flow", async () => {
    const { steady, paid } = createApp()
    const handler = handleApproval(steady, "s")
    const post = (body: string, signature = sign("s", body)) =>
      handler(new Request("http://x/approve", { method: "POST", body, headers: { "x-signature": signature } }))
    expect((await post("{}", "zz")).status).toBe(401)
    expect((await post("not json")).status).toBe(400)
    expect((await post(JSON.stringify({ runId: 1, approver: "x" }))).status).toBe(400)
    expect((await post(JSON.stringify({ runId: "nope", approver: "x" }))).status).toBe(404)
    expect((await handler(new Request("http://x/approve"))).status).toBe(405)
    expect(paid).toEqual([])
  })

  it("vercel-cron: the route refuses callers without the cron bearer and ticks with it", async () => {
    delete process.env.DATABASE_URL
    process.env.CRON_SECRET = "abc"
    expect((await GET(new Request("http://x/api/steady/tick"))).status).toBe(401)
    expect((await GET(new Request("http://x/api/steady/tick", { headers: { authorization: "Bearer nope" } }))).status).toBe(401)
    const body = (await vercelCron(() => {})) as { ok: boolean; claimed: number; completed: number }
    expect(body).toMatchObject({ ok: true, claimed: 1, completed: 1 })
  })
})
