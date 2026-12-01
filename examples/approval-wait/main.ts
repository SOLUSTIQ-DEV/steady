/**
 * A flow that waits for a human approval, and the HTTP handler that delivers it as a signal.
 *
 * Run from packages/steady after `pnpm build`:
 *   node examples/approval-wait/main.ts        (Node 22.18+, or: npx tsx examples/approval-wait/main.ts)
 *
 * The demo starts an HTTP server on a free port, submits an expense, sends one forged and one
 * signed approval to the server, and prints how the run ends. `handleApproval` is a standard
 * `(Request) => Response` handler, so the same function works as a Next.js route, in Hono, Bun or
 * Deno. Steady exposes no HTTP surface itself: the handler authenticates the caller (here an HMAC
 * of the body with a shared secret) BEFORE it calls `signal`, and never passes the request body
 * straight into Steady.
 */
import { createHmac, timingSafeEqual } from "node:crypto"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { pathToFileURL } from "node:url"

import { RunNotFoundError, createSteady, memoryStore, type RunRecord, type Steady } from "@solustiq/steady"

type Expense = { id: string; amount: number; by: string }
type Approval = { approver: string }

export function createApp(db = memoryStore()) {
  const steady = createSteady({ db, tenant: "example" })
  const paid: string[] = []
  const expense = steady.defineFlow("expense", async (f, input: Expense) => {
    await f.step("submit", () => ({ submittedFor: input.by }))
    const approval = await f.waitForSignal<Approval>("approved", { timeout: "3d" })
    if (!approval) {
      await f.step("escalate", () => ({ escalatedTo: "finance-lead" }))
      return { status: "escalated" }
    }
    await f.step("pay", () => {
      paid.push(input.id)
      return { paid: input.amount }
    })
    return { status: "paid", approver: approval.approver }
  })
  return { steady, expense, paid }
}

export const sign = (secret: string, body: string): string => createHmac("sha256", secret).update(body).digest("hex")

/** POST { runId, approver } with header x-signature = hex HMAC-SHA256 of the body. */
export function handleApproval(steady: Steady, secret: string) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 })
    const body = await req.text()
    const given = Buffer.from(req.headers.get("x-signature") ?? "", "hex")
    const expected = Buffer.from(sign(secret, body), "hex")
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return new Response("Bad signature", { status: 401 })
    let parsed: unknown
    try {
      parsed = JSON.parse(body)
    } catch {
      return new Response("Bad JSON", { status: 400 })
    }
    // Pick the fields you expect; never forward the raw body.
    const { runId, approver } = (parsed ?? {}) as { runId?: unknown; approver?: unknown }
    if (typeof runId !== "string" || typeof approver !== "string" || approver.length > 200) {
      return new Response("runId and approver are required", { status: 400 })
    }
    try {
      const result = await steady.signal(runId, "approved", { approver } satisfies Approval)
      return Response.json({ ok: true, woke: result.woke })
    } catch (error) {
      if (error instanceof RunNotFoundError) return new Response("Unknown run", { status: 404 })
      throw error
    }
  }
}

/** Serve a Web handler with node:http (a framework does this for you). */
function serve(handler: (req: Request) => Promise<Response>): Promise<Server> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const request = new Request(`http://localhost${req.url ?? "/"}`, {
      method: req.method,
      headers: req.headers as Record<string, string>,
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: Buffer.concat(chunks) }),
    })
    const response = await handler(request).catch(() => new Response("Internal error", { status: 500 }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)))
}

export async function main(log: (line: string) => void = console.log): Promise<RunRecord | null> {
  const secret = process.env.APPROVAL_SECRET ?? "change-me"
  const { steady, expense } = createApp()
  const server = await serve(handleApproval(steady, secret))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/approve`
  try {
    const run = await steady.start(expense, { id: "exp-42", amount: 120, by: "ada" }, { key: "expense:exp-42" })
    await steady.tick() // submit, then park on the wait
    log(`run ${run.id} is ${(await steady.get(run.id))?.status}`)

    const forged = JSON.stringify({ runId: run.id, approver: "mallory" })
    const rejected = await fetch(url, { method: "POST", body: forged, headers: { "x-signature": sign("wrong-secret", forged) } })
    log(`forged approval: HTTP ${rejected.status}`)

    const body = JSON.stringify({ runId: run.id, approver: "grace" })
    const accepted = await fetch(url, { method: "POST", body, headers: { "x-signature": sign(secret, body) } })
    log(`signed approval: HTTP ${accepted.status} ${await accepted.text()}`)

    await steady.tick() // the signal woke the run: pay and finish
    const done = await steady.get(run.id)
    log(`run ${done?.status}: ${JSON.stringify(done?.output)}`)
    return done
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
