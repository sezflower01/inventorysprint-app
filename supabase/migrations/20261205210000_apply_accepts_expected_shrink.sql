-- Let repull_month_adjustments_apply accept a DECLARED shrink.
--
-- WHY. GUARD 1 refuses when the incoming row count is below the stored count,
-- because that is what a truncated fetch looks like and replacing on it would
-- delete real adjustments. It cannot distinguish a truncated fetch from a
-- DELIBERATE reduction, and on 2026-12-05 that blocked the re-pull meant to
-- apply one: the router learned that ReserveCredit/ReserveDebit are not P&L
-- events and stopped emitting rows for them, so March offered 132 rows against
-- 142 stored and was refused. The reduction was intended and the figures were
-- already correct.
--
-- ⚠️ p_min_rows COULD NOT BE USED FOR THIS. It drives GUARD 2, which is a
-- FLOOR the caller sets to make the check STRICTER. Lowering it cannot relax
-- GUARD 1. The edge function initially passed a reduced p_min_rows expecting
-- exactly that and still got 'REFUSING: 132 incoming < 142 stored' from this
-- function after its own TypeScript guard had passed. A separate parameter is
-- required; the two have opposite senses and must not be conflated.
--
-- ⚠️ THIS IS NOT A FORCE FLAG, AND MUST NOT BECOME ONE. The allowance only
-- widens GUARD 1 by the number of rows the caller declares in advance, and the
-- caller (repull-month-adjustments) independently clamps what it declares to
-- the rows it actually dropped on purpose -- a counter a truncated fetch does
-- not raise. Defaulting to 0 keeps every existing call site, including the
-- cron driver, behaving exactly as before.
--
-- GUARD 3 is deliberately left absolute: a month with stored adjustments can
-- never be replaced by zero rows, whatever is declared.

CREATE OR REPLACE FUNCTION public.repull_month_adjustments_apply(
  p_user uuid, p_month date, p_rows jsonb, p_min_rows int DEFAULT 0,
  p_allow_shrink int DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $fn$
DECLARE
  v_start date := date_trunc('month', p_month)::date;
  v_end   date := (date_trunc('month', p_month) + interval '1 month')::date;
  v_incoming int := COALESCE(jsonb_array_length(p_rows), 0);
  v_existing int; v_backed int; v_deleted int; v_inserted int; v_bad int;
  v_running int;
  v_allow int := GREATEST(COALESCE(p_allow_shrink, 0), 0);
BEGIN
  -- A declared allowance describes a handful of reclassified rows, never a
  -- month. Rejected loudly rather than clamped quietly.
  IF v_allow > 100 THEN
    RAISE EXCEPTION 'REFUSING: p_allow_shrink % exceeds the 100-row cap', v_allow;
  END IF;

  SELECT count(*) INTO v_running FROM public.pl_sync_progress
  WHERE user_id = p_user AND status IN ('running','continue');
  IF v_running > 0 THEN
    RAISE EXCEPTION 'REFUSING %: % P&L sync(s) running AT EXECUTION TIME -- a request queued earlier must not land on a sync that started since',
      to_char(v_start,'YYYY-MM'), v_running;
  END IF;

  SELECT count(*) INTO v_bad FROM jsonb_array_elements(p_rows) AS r
  WHERE COALESCE(r->>'event_type','') <> 'adjustment';
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'REFUSING: % payload rows are not event_type=adjustment', v_bad;
  END IF;

  SELECT count(*) INTO v_existing FROM public.financial_events_cache
  WHERE user_id = p_user AND event_type = 'adjustment'
    AND event_date >= v_start AND event_date < v_end;

  -- GUARD 1, now with the declared allowance. v_allow is 0 unless a caller
  -- asked for it, so this is the original check for every other call site.
  IF v_incoming < v_existing - v_allow THEN
    RAISE EXCEPTION 'REFUSING: % incoming < % stored adjustments for % (allowance %) -- fetch looks short',
      v_incoming, v_existing, to_char(v_start,'YYYY-MM'), v_allow;
  END IF;
  -- GUARD 2: a FLOOR, opposite in sense to the allowance. Untouched.
  IF v_incoming < p_min_rows THEN
    RAISE EXCEPTION 'REFUSING: % incoming < caller minimum % for %',
      v_incoming, p_min_rows, to_char(v_start,'YYYY-MM');
  END IF;
  -- GUARD 3: absolute, regardless of any allowance.
  IF v_incoming = 0 AND v_existing > 0 THEN
    RAISE EXCEPTION 'REFUSING: zero incoming would wipe % stored adjustments', v_existing;
  END IF;

  v_backed := public.fec_backup_month(p_user, v_start);

  DELETE FROM public.financial_events_cache
  WHERE user_id = p_user AND event_type = 'adjustment'
    AND event_date >= v_start AND event_date < v_end;
  GET DIAGNOSTICS v_deleted = ROW_COUNT;

  INSERT INTO public.financial_events_cache (
    user_id, event_type, event_date, amazon_order_id, asin, marketplace, marketplace_id,
    reimbursements, liquidations, warehouse_lost, warehouse_damage,
    reversal_reimbursement, free_replacement_refund_items, compensated_clawback,
    fbm_shipping_label_fee,
    adjustment_type, seller_sku, quantity, posted_at, raw_event, source
  )
  SELECT
    p_user, 'adjustment', (r->>'event_date')::date,
    COALESCE(r->>'amazon_order_id',''), COALESCE(r->>'asin',''),
    COALESCE(r->>'marketplace','UNKNOWN'), r->>'marketplace_id',
    COALESCE((r->>'reimbursements')::numeric,0),
    COALESCE((r->>'liquidations')::numeric,0),
    COALESCE((r->>'warehouse_lost')::numeric,0),
    COALESCE((r->>'warehouse_damage')::numeric,0),
    COALESCE((r->>'reversal_reimbursement')::numeric,0),
    COALESCE((r->>'free_replacement_refund_items')::numeric,0),
    COALESCE((r->>'compensated_clawback')::numeric,0),
    COALESCE((r->>'fbm_shipping_label_fee')::numeric,0),
    r->>'adjustment_type', r->>'seller_sku',
    NULLIF(r->>'quantity','')::int, NULLIF(r->>'posted_at','')::timestamptz,
    r->'raw_event', 'repull_adjustments'
  FROM jsonb_array_elements(p_rows) AS r;
  GET DIAGNOSTICS v_inserted = ROW_COUNT;

  RETURN jsonb_build_object(
    'month', to_char(v_start,'YYYY-MM'),
    'scope', 'event_type=adjustment only; liquidations untouched',
    'syncs_running_at_exec', v_running,
    'window', jsonb_build_array(v_start, v_end),
    'backed_up', v_backed, 'existing', v_existing, 'incoming', v_incoming,
    'allowance', v_allow,
    'deleted', v_deleted, 'inserted', v_inserted
  );
END
$fn$;
