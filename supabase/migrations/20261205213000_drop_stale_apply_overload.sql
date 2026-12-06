-- Remove the 4-argument overload of repull_month_adjustments_apply.
--
-- WHY THIS IS NEEDED AT ALL. Migration 20261205210000 added p_allow_shrink
-- with CREATE OR REPLACE FUNCTION. Adding a parameter changes the signature,
-- so Postgres did not replace anything -- it created a SECOND function and
-- left the 4-argument one in place, still carrying the un-relaxed GUARD 1.
--
-- That is the "two definitions, one must match" trap this project has been
-- bitten by repeatedly. Both were callable, and which one ran depended on how
-- many arguments the caller named: a 4-argument PostgREST call resolved to the
-- OLD body, so the allowance would have been silently ignored rather than
-- refused -- the worst of the three possible outcomes, because it looks like
-- it worked.
--
-- WHY DROPPING IS SAFE. p_allow_shrink has DEFAULT 0, so once the 4-argument
-- overload is gone a 4-argument call falls through to the 5-argument function
-- and behaves exactly as the old one did (allowance 0 = original guard). That
-- covers the currently deployed edge function, which names only four
-- parameters, as well as the historical in-migration self-test.
--
-- Dropped by exact signature, never CASCADE: nothing depends on this function,
-- and a CASCADE here could quietly take a dependent with it.

DROP FUNCTION IF EXISTS public.repull_month_adjustments_apply(uuid, date, jsonb, int);

-- Match the explicit-grant convention every earlier revision of this function
-- used. The 5-argument form already inherited Supabase's default ACL, so this
-- changes nothing in practice; it is here so the privilege is stated in the
-- migration history rather than depending on a platform default.
GRANT EXECUTE ON FUNCTION
  public.repull_month_adjustments_apply(uuid, date, jsonb, int, int)
  TO service_role;

DO $$
DECLARE v_n int;
BEGIN
  SELECT count(*) INTO v_n FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public' AND p.proname = 'repull_month_adjustments_apply';
  IF v_n <> 1 THEN
    RAISE EXCEPTION 'expected exactly 1 definition of repull_month_adjustments_apply, found %', v_n;
  END IF;
  RAISE NOTICE 'repull_month_adjustments_apply: one definition, as intended';
END $$;
