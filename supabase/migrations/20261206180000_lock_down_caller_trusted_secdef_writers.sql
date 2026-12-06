-- Close the 28 SECURITY DEFINER writers that trust a caller-supplied user id.
--
-- ── WHAT THESE FUNCTIONS HAVE IN COMMON ───────────────────────────────────
--
-- Each one is SECURITY DEFINER (so it bypasses RLS), WRITES, takes a
-- user/uid/tenant argument, and contains no auth.uid(), has_role(), is_admin()
-- or current_setting() check. For this shape **the user_id argument IS the
-- authorisation decision, and it arrives from the caller**. Anyone able to
-- execute the function can name any tenant.
--
-- Blast radius is not uniform. fec_restore_month and fec_backup_month revert
-- or snapshot an arbitrary tenant's financial month; deduct_credits moves
-- another account's balance; recompute_pl_month_summary and
-- refresh_customer_profile rewrite derived financial state. The rest are
-- queue/lock bookkeeping, where the damage is denial-of-service rather than
-- data loss -- releasing another tenant's repricer lock, or marking their
-- inventory refresh "successful" so it never retries.
--
-- ── WHY THEY WERE OPEN: THE POSTGRES DEFAULT, NOT A MISTAKE ────────────────
--
-- A bare CREATE FUNCTION grants EXECUTE to PUBLIC. 204 of the 234 SECURITY
-- DEFINER functions in `public` are anon-executable for that reason alone.
-- Nobody wrote a bad GRANT; the default is permissive and 891 migrations
-- never overrode it.
--
-- ⚠️ REVOKING anon AND authenticated ALONE IS COSMETIC. The ACL reads
-- `=X/postgres | postgres=X/postgres | ...` and that leading `=X/` is the
-- PUBLIC grant. Both roles inherit through it, so has_function_privilege()
-- still returns true after revoking them by name. **PUBLIC must be revoked.**
-- This migration revokes all three and then asserts the outcome, because the
-- assertion is the only part that proves anything.
--
-- ── WHY A LOOP AND AN EXPLICIT NAME LIST, NOT EITHER ONE ALONE ─────────────
--
-- The names are pinned as a literal list rather than re-derived by predicate
-- at apply time: a filter re-evaluated later could silently cover a different
-- set than the one audited, which is the opposite of a reviewable migration.
--
-- But the SIGNATURES are resolved by looping pg_proc, because REVOKE has no
-- IF EXISTS -- a literal `REVOKE ... ON FUNCTION f(uuid, date)` aborts the
-- whole push if that overload has been dropped or re-forked. This exact trap
-- cost a failed push on 2026-12-05.
--
-- ── EVIDENCE THAT THIS BREAKS NOTHING (audited 2026-12-06) ─────────────────
--
-- Every PostgREST client was enumerated, not just src/:
--   * Frontend (src/): ZERO `.rpc('<name>')` call sites for all 28. Grepping
--     the bare name is misleading -- src/integrations/supabase/types.ts lists
--     every RPC in the schema, so it matches all of them.
--   * Chrome extensions: both background.js files reach PostgREST through a
--     generic `rest/v1/rpc/${fn}` dispatcher, so a name grep finds nothing.
--     Enumerated by call site instead: they pass only
--     get_asin_fba_fee_basis, get_asin_profit and
--     save_mobile_scan_cost_memory. None of the 28. (Skipping the extensions
--     is how an earlier PostgREST sweep missed six live call sites.)
--   * Edge functions: all callers build a SERVICE_ROLE client, including the
--     six repricer entrypoints that reach the lock functions through
--     _shared/repricer-hardening.ts -- that module takes a client rather than
--     creating one, so each caller was checked individually.
--   * pg_cron / trigger / inner-function callers are unaffected either way:
--     they execute as the owner, not as anon or authenticated.
--
-- service_role is GRANTed explicitly rather than left to inherit, so the
-- supported path is stated in the ACL instead of being implied.
--
-- ── TO ROLL BACK ──────────────────────────────────────────────────────────
--
-- GRANT EXECUTE on the affected functions back TO authenticated (do NOT
-- restore the PUBLIC grant). scripts/rollback-secdef-lockdown.sql has the
-- loop ready to paste.

DO $do$
DECLARE
  target_names text[] := ARRAY[
    'acquire_repricer_lock',
    'auto_resolve_business_health_issues',
    'bulk_apply_ship_to_hash',
    'bump_assignment_check_counter',
    'bump_source_retailer_stats',
    'deduct_credits',
    'enqueue_full_inventory_refresh',
    'enqueue_pricing_suppression_check',
    'fec_backup_month',
    'fec_restore_month',
    'fec_snapshot_fingerprints',
    'mark_inventory_refresh_error',
    'mark_inventory_refresh_skipped',
    'mark_inventory_refresh_success',
    'mark_pricing_suppression_check_error',
    'mark_pricing_suppression_check_success',
    'propagate_ship_to_hash_to_refunds',
    'recompute_pl_month_summary',
    'record_health_retry_outcome',
    'record_spapi_test_result',
    'refresh_customer_profile',
    'release_all_repricer_locks',
    'release_inv_valuation_summary_lock',
    'release_live_sales_summary_lock',
    'release_repricer_lock',
    'try_acquire_inv_valuation_summary_lock',
    'try_acquire_live_sales_summary_lock',
    'upsert_business_health_issue'
  ];
  r            record;
  n_funcs      int := 0;
  n_names      int := 0;
  missing      text[];
BEGIN
  -- Fail loudly if a name no longer resolves. A silent no-op here would look
  -- exactly like success while leaving the function open.
  SELECT array_agg(t.name ORDER BY t.name) INTO missing
  FROM unnest(target_names) AS t(name)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public' AND p.proname = t.name AND p.prosecdef
  );

  IF missing IS NOT NULL THEN
    RAISE EXCEPTION
      'Refusing to apply: % target name(s) resolve to no SECURITY DEFINER function in public: %. Re-derive the audit before re-running.',
      array_length(missing, 1), array_to_string(missing, ', ');
  END IF;

  FOR r IN
    SELECT p.oid,
           p.proname,
           pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace ns ON ns.oid = p.pronamespace
    WHERE ns.nspname = 'public'
      AND p.prosecdef
      AND p.proname = ANY (target_names)
    ORDER BY p.proname, p.oid
  LOOP
    EXECUTE format(
      'REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated',
      r.proname, r.args);
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION public.%I(%s) TO service_role',
      r.proname, r.args);
    n_funcs := n_funcs + 1;
  END LOOP;

  SELECT count(DISTINCT p.proname) INTO n_names
  FROM pg_proc p
  JOIN pg_namespace ns ON ns.oid = p.pronamespace
  WHERE ns.nspname = 'public' AND p.prosecdef AND p.proname = ANY (target_names);

  IF n_funcs = 0 THEN
    RAISE EXCEPTION 'Refusing to apply: matched zero functions.';
  END IF;

  RAISE NOTICE 'Revoked PUBLIC/anon/authenticated and granted service_role on % overload(s) across % name(s).',
    n_funcs, n_names;
END
$do$;

-- Assert the end state rather than trusting the REVOKEs above. This is the
-- part that would have caught the PUBLIC-inheritance mistake.
DO $do$
DECLARE
  target_names text[] := ARRAY[
    'acquire_repricer_lock','auto_resolve_business_health_issues',
    'bulk_apply_ship_to_hash','bump_assignment_check_counter',
    'bump_source_retailer_stats','deduct_credits',
    'enqueue_full_inventory_refresh','enqueue_pricing_suppression_check',
    'fec_backup_month','fec_restore_month','fec_snapshot_fingerprints',
    'mark_inventory_refresh_error','mark_inventory_refresh_skipped',
    'mark_inventory_refresh_success','mark_pricing_suppression_check_error',
    'mark_pricing_suppression_check_success',
    'propagate_ship_to_hash_to_refunds','recompute_pl_month_summary',
    'record_health_retry_outcome','record_spapi_test_result',
    'refresh_customer_profile','release_all_repricer_locks',
    'release_inv_valuation_summary_lock','release_live_sales_summary_lock',
    'release_repricer_lock','try_acquire_inv_valuation_summary_lock',
    'try_acquire_live_sales_summary_lock','upsert_business_health_issue'
  ];
  still_anon  int;
  still_auth  int;
  no_svc      int;
  bad_names   text;
BEGIN
  SELECT count(*) FILTER (WHERE has_function_privilege('anon',          p.oid, 'EXECUTE')),
         count(*) FILTER (WHERE has_function_privilege('authenticated', p.oid, 'EXECUTE')),
         count(*) FILTER (WHERE NOT has_function_privilege('service_role', p.oid, 'EXECUTE')),
         string_agg(DISTINCT p.proname, ', ' ORDER BY p.proname)
           FILTER (WHERE has_function_privilege('anon', p.oid, 'EXECUTE')
                      OR has_function_privilege('authenticated', p.oid, 'EXECUTE')
                      OR NOT has_function_privilege('service_role', p.oid, 'EXECUTE'))
    INTO still_anon, still_auth, no_svc, bad_names
  FROM pg_proc p
  JOIN pg_namespace ns ON ns.oid = p.pronamespace
  WHERE ns.nspname = 'public' AND p.prosecdef AND p.proname = ANY (target_names);

  IF still_anon > 0 OR still_auth > 0 OR no_svc > 0 THEN
    RAISE EXCEPTION
      'Lockdown did not take: anon can still execute %, authenticated %, service_role cannot execute %. Offending: %',
      still_anon, still_auth, no_svc, coalesce(bad_names, '(none)');
  END IF;

  RAISE NOTICE 'Verified: anon=false, authenticated=false, service_role=true on every targeted overload.';
END
$do$;
