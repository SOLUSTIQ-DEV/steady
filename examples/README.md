# Examples

Small, self-contained programs that use `@solustiq/steady` the way an application would. Build the
package first (`pnpm build` in `packages/steady`), then run an example from `packages/steady` with
Node 22.18 or newer (`node examples/<name>/main.ts`) or with `npx tsx examples/<name>/main.ts`.
Without `DATABASE_URL` they use the in-memory store; `examples/examples.test.ts` runs all three in CI.

| Example | What it shows | Run |
| --- | --- | --- |
| `node-loop` | A long-running Node process that calls `tick()` in a loop; a welcome flow with a step, a `sleep` and another step; clean shutdown on Ctrl+C; Postgres through `pg` when `DATABASE_URL` is set. | `node examples/node-loop/main.ts` |
| `approval-wait` | A flow parked on `waitForSignal("approved", { timeout: "3d" })` and a standard `(Request) => Response` handler that verifies an HMAC signature before it calls `signal` (a forged call gets 401, a signed one wakes the run). | `node examples/approval-wait/main.ts` |
| `vercel-cron` | The API route a Vercel cron calls every minute: bearer check, one-time boot (`migrate`, `schedule`), one `tick()`; the Neon HTTP adapter when `DATABASE_URL` is set. Copy `GET` into `app/api/steady/tick/route.ts`. | `node examples/vercel-cron/main.ts` |
