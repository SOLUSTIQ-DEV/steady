# Comparison

Steady is deliberately small. This page places it next to the tools people usually consider for
the same problem, including where those tools are the better choice. Statements about other
products describe their general design; check their documentation for current details.

## Summary

| | Steady | Temporal | Inngest | cron + database |
| --- | --- | --- | --- | --- |
| What you operate | a library and your Postgres | a Temporal cluster (or Temporal Cloud) and worker processes | Inngest Cloud, or its self-hosted server | your cron and your tables |
| How work reaches code | your process calls `tick()` (pull) | workers poll task queues | Inngest calls your HTTP endpoint (push) | cron calls your code |
| Resume after a crash | replay the journal of recorded steps | replay the event history | replay memoized step results | whatever you wrote |
| Sleep for days, wait for a signal or event | yes | yes | yes | by hand, with state columns |
| Resume latency | your tick interval, about a minute | near real time | near real time | your cron interval |
| Parallel steps inside one run | no | yes | yes | by hand |
| Changing code under live runs | no versioning; a mismatch fails the run loudly | versioning APIs | step ids; changes need care | n/a |
| Languages | TypeScript (Node 20+) | Go, Java, TypeScript, Python, .NET and more | TypeScript, Python, Go and more | any |
| Dashboard | none; `history()` and SQL | yes | yes | none |
| Where state lives | your Postgres, four tables | Temporal's persistence store | Inngest's state store | your tables |
| New infrastructure | none | a cluster or a cloud account | a cloud account or a server | none |

## Steady vs Temporal

Temporal is a full workflow platform: durable execution with an event history, task queues,
workers in many languages, versioning, child workflows, schedules, visibility and a UI. It scales
to very high volumes and fine-grained latency.

Choose Temporal when you need that scale or latency, workflows across services written in
different languages, or mature versioning for long-lived workflows. Choose Steady when your
processes are business-paced (minutes to days), you have one TypeScript codebase and a Postgres,
and you do not want to operate or pay for another system. Steady's model is close to Temporal's
(deterministic code, recorded activity results, replay), so flows written for Steady translate to
Temporal workflows if you outgrow it.

## Steady vs Inngest

Inngest runs your functions by calling an HTTP endpoint in your app when events arrive, with steps,
sleeps, waits for events, retries, concurrency controls and a dashboard. It is a good fit for
event-driven serverless apps that want those features managed.

Choose Inngest when you want push delivery with low latency, fan-out on events, flow control
(throttling, debouncing, concurrency keys) and a hosted dashboard. Choose Steady when you want the
state in your own database next to your data, no third party in the execution path, nothing to sign
up for, and SQL access to every step.

## Steady vs cron plus a database

The most common alternative is a cron job that queries for work and keeps progress in ad hoc
columns (`reminded_at`, `status`, `attempts`). It works until a job has several steps, waits for a
person, needs retries with backoff, or must not repeat work after a crash. Each job then grows its
own state machine and its own bugs.

Steady keeps the deployment model (a cron and a database) and replaces the hand-written state with
a journal, leases, signals and schedules that every job shares. See
[Migrating from cron jobs](recipes.md#migrating-from-cron-jobs).

Plain cron is still the right tool for a single idempotent statement ("delete expired sessions"):
it needs no journal.

## Steady vs a job queue (BullMQ, pg-boss, Graphile Worker)

Job queues deliver single jobs with retries, often faster than a one-minute tick, and some run on
Postgres too. A queue job does not remember which of its internal steps finished, cannot sleep for
days in the middle, and does not wait for a signal; you chain jobs and store state yourself.

Choose a queue for high-volume, single-step background tasks. Choose Steady when a job is a
process with steps and waits. They combine well: a Steady step can enqueue a job, and a job can
`signal` a run when it is done.

## What Steady does not do

- Sub-second scheduling or push delivery: everything advances on `tick()`.
- Parallel steps in one run, child workflows, or fan-out primitives.
- Flow versioning beyond detecting a mismatch.
- A UI or a hosted service.
- Stores other than Postgres (plus an in-memory store for tests).
- Languages other than TypeScript and JavaScript.
