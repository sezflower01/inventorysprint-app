-- ─────────────────────────────────────────────────────────────────────────────
-- Take repull_month_adjustments_apply off the public API surface (2026-12-05)
--
-- WHAT WAS WRONG
--   The function is SECURITY DEFINER. It DELETEs a month of financial_events_cache
--   rows for whatever user_id the CALLER passes and replaces them from a
--   caller-supplied jsonb payload. It checks nothing about who is calling: no
--   auth.uid(), no has_role(), no current_setting() on the JWT. The p_user
--   argument IS the authorisation decision, and it comes from the caller.
--
--   Its ACL was the Postgres default, which reads:
--       =X/postgres | postgres=X/postgres | anon=X/postgres | ...
--   The leading "=X/" is the grant to PUBLIC. Because of it, an unauthenticated
--   PostgREST request with only the anon key could rewrite any tenant's month.
--
-- WHY THIS REVOKES *PUBLIC*, NOT JUST anon/authenticated
--   Revoking anon and authenticated alone would be cosmetic: both inherit
--   EXECUTE through PUBLIC, so has_function_privilege('anon', ...) would still
--   return true and the endpoint would still be callable. The PUBLIC grant is
--   the one that actually matters; the role-level revokes below are belt and
--   braces in case a later migration grants them back explicitly.
--
-- WHY THIS IS SAFE
--   One caller exists in the whole repo: supabase/functions/repull-month-
--   adjustments/index.ts, which builds its client from SUPABASE_SERVICE_ROLE_KEY.
--   service_role keeps its grant explicitly below. No frontend code calls this
--   RPC (grepped src/ for the name: zero hits).
--
-- SCOPE
--   Both live overloads are revoked. The 4-arg one is a leftover from a
--   CREATE OR REPLACE that added a parameter and therefore FORKED the function
--   instead of replacing it; 20261205213000 drops it. Revoking both here means
--   the order the two migrations are applied in does not matter.
--
--   This function is not the only one shaped like this -- an audit on
--   2026-12-05 found 31 anon-executable SECURITY DEFINER functions in public
--   that write, take a caller-supplied user id, and check nothing about the
--   caller. This migration deliberately fixes only the one in hand rather than
--   mass-revoking, because some of those 31 may have real frontend callers and
--   a blanket revoke would break them silently.
-- ─────────────────────────────────────────────────────────────────────────────

-- Revoked dynamically, over whatever overloads actually exist.
--
--   A literal "REVOKE EXECUTE ON FUNCTION ...(uuid, date, jsonb, int)" would
--   be a landmine: REVOKE has no IF EXISTS, and migration 20261205213000 --
--   which sorts BEFORE this one -- drops that 4-arg fork. Applied in order,
--   the literal form would try to revoke a function that no longer exists and
--   abort the whole push. Looping over pg_proc instead means this migration
--   is correct whether the fork is already gone, still present, or dropped
--   later.
DO $$
DECLARE
  r record;
  n int := 0;
BEGIN
  FOR r IN
    SELECT p.oid, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace nsp ON nsp.oid = p.pronamespace
    WHERE nsp.nspname = 'public'
      AND p.proname = 'repull_month_adjustments_apply'
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION public.repull_month_adjustments_apply(%s) FROM PUBLIC, anon, authenticated',
      r.args);
    EXECUTE format(
      'GRANT EXECUTE ON FUNCTION public.repull_month_adjustments_apply(%s) TO service_role',
      r.args);
    n := n + 1;
  END LOOP;

  -- The function must exist. If it does not, something has gone wrong with the
  -- migration history and silently revoking nothing would be the worst outcome.
  IF n = 0 THEN
    RAISE EXCEPTION 'repull_month_adjustments_apply not found in public -- refusing to report success having revoked nothing';
  END IF;

  RAISE NOTICE 'locked down % overload(s) of repull_month_adjustments_apply', n;
END $$;

-- Prove it, rather than trusting that the REVOKEs did what they say. If a
-- future default-privilege change or a stray GRANT re-opens the function, this
-- block fails the migration instead of letting it pass quietly.
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid, pg_get_function_identity_arguments(p.oid) AS args
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'repull_month_adjustments_apply'
  LOOP
    IF has_function_privilege('anon', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'anon can still EXECUTE repull_month_adjustments_apply(%)', r.args;
    END IF;
    IF has_function_privilege('authenticated', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'authenticated can still EXECUTE repull_month_adjustments_apply(%)', r.args;
    END IF;
    IF NOT has_function_privilege('service_role', r.oid, 'EXECUTE') THEN
      RAISE EXCEPTION 'service_role LOST EXECUTE on repull_month_adjustments_apply(%) -- the backfill would break', r.args;
    END IF;
  END LOOP;
END $$;
