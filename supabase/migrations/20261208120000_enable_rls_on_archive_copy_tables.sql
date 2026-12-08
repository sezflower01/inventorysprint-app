-- Close the 5 archive tables that are readable with the anon key.
--
-- These are the five Security Advisor ERRORS ("RLS Disabled in Public"):
--   archive_copied_auto_activate_runs_20261112   ~10,472 rows
--   archive_copied_inventory_20261112             ~3,820 rows
--   archive_copied_user_brands_20261112           ~1,322 rows
--   archive_copied_inventory_history_20261112       ~439 rows
--   archive_copied_user_module_access_20261112
--
-- Every one sits in `public`, so PostgREST exposes it, and every one returned
-- has_table_privilege('anon','SELECT') = true with relrowsecurity = false.
-- That is roughly 16k rows of catalogue, brand and module-access data readable
-- by anybody holding the anon key -- and this repo is public, with the anon key
-- hardcoded in the frontend client. A wider exposure than the 28 SECURITY
-- DEFINER functions closed in 20261206180000.
--
-- ── THIS IS A FIXED INTENT, NOT A CHANGED ONE ─────────────────────────────
--
-- 20261112160000_archive_copied_rows_backup_only.sql left RLS off ON PURPOSE,
-- and its reasoning was sound:
--
--   "The archive tables are deliberately NOT given RLS: they hold a copy of
--    the operator's own catalogue, they are reachable only with the service
--    role, and an RLS policy keyed on the ORIGINAL user_id would make them
--    readable by the very account whose rows are being removed."
--
-- The goal -- service-role-only, and specifically NOT readable by the archived
-- account -- is right and is preserved here. The implementation inverted it,
-- by treating "no RLS" as equivalent to "no policy". They are opposites:
--
--   RLS off               -> the table's grants apply, anon SELECT succeeds.
--   RLS on, zero policies -> deny-all for every non-bypassing role.
--
-- Verified on this project: service_role and postgres have rolbypassrls =
-- true; anon and authenticated have false. So RLS on with NO policy is exactly
-- "reachable only with the service role". Restores still work -- the archive's
-- own restore path is a service-role INSERT ... SELECT, which bypasses RLS.
--
-- DELIBERATELY NO POLICY IS CREATED. Adding one keyed on source_user_id is the
-- specific mistake the original migration warned about: it would hand the rows
-- back to the account they were taken from.
--
-- Also revokes the table grants, so the lockdown does not depend on RLS alone.
-- Nothing reads these tables: grepped src/, supabase/functions/, extension/
-- and extension-create/ for 'archive_copied' -- zero hits outside the
-- migrations that created them.
--
-- Loops over pg_class rather than naming each table, because ALTER TABLE and
-- REVOKE have no IF EXISTS for a missing relation and one dropped archive
-- would otherwise abort the whole push.

DO $do$
DECLARE
  target_tables text[] := ARRAY[
    'archive_copied_auto_activate_runs_20261112',
    'archive_copied_inventory_20261112',
    'archive_copied_inventory_history_20261112',
    'archive_copied_user_brands_20261112',
    'archive_copied_user_module_access_20261112'
  ];
  r        record;
  n_tables int := 0;
BEGIN
  FOR r IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relkind = 'r'
      AND c.relname = ANY (target_tables)
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', r.relname);
    EXECUTE format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated', r.relname);
    n_tables := n_tables + 1;
  END LOOP;

  IF n_tables = 0 THEN
    RAISE EXCEPTION 'Refusing to apply: matched zero archive tables. Were they dropped? Re-check before re-running.';
  END IF;

  RAISE NOTICE 'Enabled RLS and revoked PUBLIC/anon/authenticated on % archive table(s).', n_tables;
END
$do$;

-- Assert the end state instead of trusting the statements above.
DO $do$
DECLARE
  target_tables text[] := ARRAY[
    'archive_copied_auto_activate_runs_20261112',
    'archive_copied_inventory_20261112',
    'archive_copied_inventory_history_20261112',
    'archive_copied_user_brands_20261112',
    'archive_copied_user_module_access_20261112'
  ];
  bad_rls   int;
  bad_grant int;
  has_pol   int;
  offenders text;
BEGIN
  SELECT count(*) FILTER (WHERE NOT c.relrowsecurity),
         count(*) FILTER (WHERE has_table_privilege('anon', c.oid, 'SELECT')
                             OR has_table_privilege('authenticated', c.oid, 'SELECT')),
         count(*) FILTER (WHERE EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid)),
         string_agg(DISTINCT c.relname, ', ' ORDER BY c.relname)
           FILTER (WHERE NOT c.relrowsecurity
                      OR has_table_privilege('anon', c.oid, 'SELECT')
                      OR has_table_privilege('authenticated', c.oid, 'SELECT'))
    INTO bad_rls, bad_grant, has_pol, offenders
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname = ANY (target_tables);

  IF bad_rls > 0 OR bad_grant > 0 THEN
    RAISE EXCEPTION
      'Lockdown did not take: % table(s) still without RLS, % still readable by anon/authenticated. Offending: %',
      bad_rls, bad_grant, coalesce(offenders, '(none)');
  END IF;

  -- A policy here would undo the point: see the header.
  IF has_pol > 0 THEN
    RAISE EXCEPTION
      'Unexpected: % archive table(s) carry an RLS policy. These must have NONE -- a policy keyed on source_user_id would hand the rows back to the archived account.',
      has_pol;
  END IF;

  RAISE NOTICE 'Verified: RLS on, zero policies, anon/authenticated cannot SELECT. Service role still reaches them via rolbypassrls.';
END
$do$;
