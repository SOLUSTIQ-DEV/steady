# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[semantic versioning](https://semver.org).

## [0.1.0] - Unreleased

First release.

### Added

- `createSteady({ db, tenant })` with flows defined as async functions: `f.step`, `f.sleep`,
  `f.waitForSignal`, `f.once`, `f.log`.
- Replay from a journal of recorded step results; `ReplayMismatchError` when flow code no longer
  matches it; `FlowUsageError` for overlapping operations.
- Retry policies per flow and per step (attempts, exponential backoff with a cap, non-retryable
  errors), dead letters, `retryNow`.
- Signals by run id or by flow and idempotency key, buffered before a wait, with timeouts, the
  deadline rule and the late-signal rule (`acceptLate`).
- Idempotent `start` with keys, `delay`, and tenant-wide `once` keys.
- Cron schedules in IANA time zones with no catch-up storm, idempotent firings and defined DST
  behaviour.
- `tick()` runner: lease sweep, schedule firing, `FOR UPDATE SKIP LOCKED` claims, heartbeats,
  fenced writes, concurrency.
- Introspection: `get`, `list` with keyset paging, `history` with a timeline, `cancel`, `onEvent`
  lifecycle events.
- Postgres store over a one-method `SqlAdapter`; adapters for `pg`, postgres.js and
  `@neondatabase/serverless`; `migrate()` and `sql/steady.sql`; a Drizzle schema export; an
  in-memory store for tests.
- Security: strict tenant isolation, flow registry, name and key validation, payload limits and
  per-run caps, secret redaction, AES-256-GCM encryption at rest, sensitive step results
  (`{ sensitive: true }`), error texts without stack traces, lease integrity, and the optional
  `sql/rls.sql` (least-privilege role, row-level security, append-only steps).
- Documentation: README, concepts, guarantees, API reference, recipes, operations, security, FAQ,
  comparison.

### Changed (review round 1)

- Default redaction matches whole words, not substrings. Property names are split at camelCase
  humps and separators, and a property is redacted when a word is `password`, `passwd`, `secret`,
  `token`, `api key`, `private key`, `authorization` or `cookie` (or a plural). `passengers`,
  `passport`, `keyword`, `dateKey` and `turkeyHotels` are no longer rewritten; `pass`, `key` and
  `idempotencyKey` alone no longer match. Custom `redact.patterns` are now tested against the name
  as written and against its normalized form. The old default was
  `/pass|secret|token|key|authorization/i`; pass it as `patterns` to keep it.
- With `encryption` configured, a stored value that is not an encrypted envelope is refused with
  `DecryptionError` (it used to be read as plaintext). `encryption.allowPlaintext: true` is the
  migration mode for databases that hold rows written before encryption was turned on. GCM tags must
  be 16 bytes and IVs 12 bytes.
- `start` refuses keys starting with `schedule:` (reserved for schedule firings).
- `Steady.store` is no longer part of the public API (it exposed sensitive step results decrypted).
- The log-line cap fails the run in the engine; a flow that catches errors can no longer log past it.

### Fixed (review round 1)

- A step attempt is recorded on the run before its body runs. A body that never reports back (the
  process died, the lease was lost, the result could not be recorded) now counts as an attempt, and
  the run dead-letters at `maxAttempts` instead of re-running the body on every lease expiry.
- Strings with a NUL character (`\u0000`) are refused as unstorable: a step result fails the step
  without retry, inputs and payloads throw `ValidationError`. NUL is removed from stored error
  texts and log lines. A commit refused with SQLSTATE class 22 (data exception) fails the run
  instead of being retried as an outage.
- Late-signal rule: a wait that times out flags every unconsumed signal of that name as late, so a
  signal stamped before the deadline but stored after the runner looked no longer answers a later
  wait.
- Parked executions no longer keep their flow closures alive (a shared never-settling promise
  collected one reaction per suspension).
- A claimed run that cannot be decrypted fails on its own with `DecryptionError` instead of making
  the claim throw and stalling the tick.
- Passing a raw `pg.Pool` as `db` is refused ("wrap a pg Pool with pgAdapter(pool)") by a
  `SELECT 1` probe before anything is written.
- `tick()` reports a failing schedule lookup in `errors[]` instead of throwing.
- A waiting run with an unconsumed, not late signal is claimed even if its wake-up was missed.
- New partial index `steady_runs_due` for the claim order over live runs.
- Docs: the `rls.sql` pool example awaits its scoping and destroys the connection on failure;
  retention states the ACCESS EXCLUSIVE lock; examples use opaque keys, not e-mail addresses.

### Changed (review round 2)

- A claimed run that cannot be decrypted is no longer failed at once. New option
  `onDecryptionError: "fail" | "retry"` (default `"retry"`): the run is released for 5 minutes with
  its attempts untouched, reported in the tick's `errors[]` and counted in the new
  `TickResult.deferred` (new `ExecutionStatus` `"deferred"`), and fails after 24 hours of failed
  decryption. A misconfigured runner can no longer dead-letter in-flight runs.
- Default redaction matches a secret word only when it is the whole name or its final word(s), and
  adds `credential(s)`. Model usage counts (`tokens`, `tokenCount`, `inputTokens`, `outputTokens`,
  `maxTokens`, `max_tokens`) and `cookieConsent` / `passwordResetRequired` are allow-listed
  (`DEFAULT_REDACT_ALLOW`), so step results that carry token usage keep their numbers.

### Fixed (review round 2)

- One schedule that cannot be decrypted (plaintext under strict encryption, another key) no longer
  stops every schedule: due schedules are decrypted one at a time and a failing one is reported in
  `errors[]` with its key and id. `schedule()` treats an existing row it cannot decrypt as absent,
  so re-registering reseals it; the docs describe the schedule step of the encryption migration.
- Docs: a lost response on the pre-body attempt write uses an attempt without running the body;
  keep `maxAttempts` at 2 or more for steps with side effects.
