-- @solustiq/steady optional hardening. Idempotent: safe to run again.
--
-- Run it as the owner of the Steady tables, after steady.sql (or migrate()). It adds:
--   1. steady_app, a least-privilege role for the application: no DDL, no TRUNCATE, no access
--      to anything but the four Steady tables. Grant it to your login role.
--   2. Row-level security keyed by the per-connection setting steady.tenant. A connection that
--      has not set it sees and writes no rows at all. See sql/README.md for how to set it.
--   3. Append-only steps: UPDATE and DELETE on steady_steps are refused for every role.
--
-- The owner and superusers bypass row-level security; keep them for migrations, cross-tenant
-- administration and retention jobs.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'steady_app') THEN
    CREATE ROLE steady_app NOLOGIN;
  END IF;
END
$$;

REVOKE ALL ON steady_runs, steady_steps, steady_signals, steady_schedules FROM steady_app;
GRANT SELECT, INSERT, UPDATE ON steady_runs, steady_steps, steady_signals, steady_schedules TO steady_app;
-- unschedule() removes a schedule row; schedules are configuration, not audit history.
GRANT DELETE ON steady_schedules TO steady_app;

ALTER TABLE steady_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE steady_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE steady_signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE steady_schedules ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS steady_tenant ON steady_runs;
CREATE POLICY steady_tenant ON steady_runs TO steady_app
  USING (tenant = current_setting('steady.tenant', true))
  WITH CHECK (tenant = current_setting('steady.tenant', true));

DROP POLICY IF EXISTS steady_tenant ON steady_steps;
CREATE POLICY steady_tenant ON steady_steps TO steady_app
  USING (tenant = current_setting('steady.tenant', true))
  WITH CHECK (tenant = current_setting('steady.tenant', true));

DROP POLICY IF EXISTS steady_tenant ON steady_signals;
CREATE POLICY steady_tenant ON steady_signals TO steady_app
  USING (tenant = current_setting('steady.tenant', true))
  WITH CHECK (tenant = current_setting('steady.tenant', true));

DROP POLICY IF EXISTS steady_tenant ON steady_schedules;
CREATE POLICY steady_tenant ON steady_schedules TO steady_app
  USING (tenant = current_setting('steady.tenant', true))
  WITH CHECK (tenant = current_setting('steady.tenant', true));

CREATE OR REPLACE FUNCTION steady_steps_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'steady_steps is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;

DROP TRIGGER IF EXISTS steady_steps_append_only ON steady_steps;
CREATE TRIGGER steady_steps_append_only
  BEFORE UPDATE OR DELETE ON steady_steps
  FOR EACH ROW EXECUTE FUNCTION steady_steps_append_only();
