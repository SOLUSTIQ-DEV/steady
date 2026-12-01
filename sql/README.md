# SQL files

| File | What it does | Required |
| --- | --- | --- |
| `steady.sql` | Creates the four Steady tables and their indexes. Idempotent; the same statements run when you call `steady.migrate()`. | Yes |
| `rls.sql` | Optional hardening: a least-privilege role, row-level security per tenant, append-only steps. Idempotent. | No |

## Hardening with `rls.sql`

Run `rls.sql` once as the owner of the tables, after `steady.sql`:

```sh
psql "$DATABASE_URL" -f node_modules/@solustiq/steady/sql/rls.sql
```

It creates the role `steady_app` (`NOLOGIN`) with `SELECT`, `INSERT` and `UPDATE` on the four
Steady tables and nothing else (plus `DELETE` on `steady_schedules`, which `unschedule` needs). It
cannot create, alter, drop or truncate tables. Let your application's login role use it:

```sql
GRANT steady_app TO my_app_login;
-- and in the application's connection setup:
SET ROLE steady_app;
```

### Setting the tenant per connection

Every row policy compares the row's `tenant` with the setting `steady.tenant` of the current
connection. A connection that has not set it sees no rows and can write none, so an unscoped
connection fails closed. Set it to the same tenant you pass to `createSteady({ tenant })`.

With node-postgres, scope each pooled connection before its first statement (one pool per
tenant). Await the setup and destroy the connection when it fails, so no statement ever runs on an
unscoped connection:

```ts
import { Pool, type PoolClient } from "pg"
import type { SqlAdapter } from "@solustiq/steady"

const pool = new Pool({ connectionString: process.env.DATABASE_URL })
const scoped = new WeakSet<PoolClient>()

// Every statement runs on a connection that is known to be scoped. If scoping fails, the
// connection is destroyed and the statement is not sent (fail closed): an unscoped connection
// of a login role that owns the tables would bypass row-level security.
const db: SqlAdapter = {
  async query(text, params) {
    const client = await pool.connect()
    if (!scoped.has(client)) {
      try {
        await client.query("SET ROLE steady_app")
        await client.query("SELECT set_config('steady.tenant', $1, false)", ["acme"])
        scoped.add(client)
      } catch (error) {
        client.release(error as Error) // destroys the connection
        throw error
      }
    }
    try {
      return (await client.query(text, params)).rows
    } finally {
      client.release()
    }
  },
}
const steady = createSteady({ db, tenant: "acme" })
```

Or put it in the connection string, which works with any driver that passes startup options
(node-postgres, postgres.js):

```
postgres://my_app_login@db.example.com/app?options=-c%20steady.tenant%3Dacme%20-c%20role%3Dsteady_app
```

Or make it the default of a dedicated login role:

```sql
ALTER ROLE acme_worker SET steady.tenant = 'acme';
ALTER ROLE acme_worker SET role = 'steady_app';
```

Use `set_config(..., false)` (session scope), not `SET LOCAL`: Steady sends single statements
outside explicit transactions, so a transaction-scoped value would be gone by the next statement.
Neon's HTTP driver opens a new session per query; use a role default (the last option) there.

A cross-tenant instance (`tenant: "*"` with `allowCrossTenant: true`) needs a role that bypasses
row-level security, such as the table owner. Keep that role for administration only.

### Append-only steps

`rls.sql` adds a trigger that refuses `UPDATE` and `DELETE` on `steady_steps` for every role,
the owner included. Steady never updates or deletes steps. A retention job that removes old runs
(their steps go with them through `ON DELETE CASCADE`) must run as the owner and switch the
trigger off for that transaction:

`ALTER TABLE ... DISABLE TRIGGER` takes an ACCESS EXCLUSIVE lock on `steady_steps` until the
transaction ends, which blocks every runner (and every read of the table) for the whole delete.
Run it in a maintenance window, in small batches.

```sql
BEGIN;
ALTER TABLE steady_steps DISABLE TRIGGER steady_steps_append_only;
DELETE FROM steady_runs WHERE status IN ('completed', 'cancelled') AND completed_at < now() - interval '90 days' AND flow <> '$once';
-- Keep the $once rows: deleting them re-enables once(key) for keys that already ran.
ALTER TABLE steady_steps ENABLE TRIGGER steady_steps_append_only;
COMMIT;
```
