# Security policy

## Reporting a vulnerability

Please report security problems privately to **security@solustiq.com**. Do not open a public
issue, pull request or discussion for a suspected vulnerability.

Include what you can of: the affected version, a description of the problem and its impact, steps
or code to reproduce it, and any suggested fix. You may encrypt the report; ask for a key in a
first, content-free message.

## What happens next

| Step | Within |
| --- | --- |
| Acknowledgement of your report | 3 business days |
| First assessment (confirmed or not, severity) | 10 business days |
| Fix released for a confirmed high or critical issue | 30 days |
| Fix released for a confirmed moderate or low issue | 90 days |

We keep you informed while we work on it, credit you in the release notes unless you prefer
otherwise, and publish an advisory once a fixed version is available.

## Supported versions

| Version | Security fixes |
| --- | --- |
| 0.1.x (latest minor) | Yes |
| Older | No: upgrade to the latest minor |

Before 1.0, only the latest minor release receives fixes. From 1.0 on, the latest minor of the
current major and of the previous major (for 6 months after a new major) receive fixes.

## Scope

In scope: the published `@solustiq/steady` package (its runtime code, its SQL files and its
build). The threat model and the controls that address it are described in
[docs/security.md](docs/security.md): tenant isolation in every query, a flow registry, validated
names and keys, payload limits, redaction, optional encryption at rest, sensitive step results,
lease integrity, an append-only step log and optional row-level security (`sql/rls.sql`).

Out of scope: how a host application authenticates callers of `start`, `signal`, `cancel` and
`retryNow` (Steady has no network surface of its own), the database server, the database drivers,
and secrets placed in fields that redaction cannot recognise (for example in idempotency keys or
flow names, which are stored in plaintext by design).

## Safe harbor

We will not take legal action against research done in good faith that follows this policy: test
only against your own installations and data, do not access or modify other people's data, and
give us reasonable time to fix an issue before you disclose it.
