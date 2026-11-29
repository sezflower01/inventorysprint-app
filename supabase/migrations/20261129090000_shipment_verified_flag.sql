-- Shipment Tracking: a persisted "I have checked this one" mark.
--
-- WHY. The operator reconciles shipments against Seller Central by hand and had
-- no way to record which ones were already done, so every pass started from the
-- top of the list again. The mark is per user and per shipment, which
-- fba_shipments already is -- it carries user_id and UNIQUE(user_id, shipment_id).
--
-- WHY A COLUMN HERE RATHER THAN A SEPARATE TABLE. The only writer that touches
-- fba_shipments from the Amazon side is the upsert in
-- backfill-fba-shipments-chunk/index.ts, and it lists its columns explicitly:
--
--   .upsert({ user_id, shipment_id, shipment_name, shipment_status,
--             destination_fulfillment_center_id, label_prep_type,
--             are_cases_required, box_contents_source, confirmed_need_by_date },
--           { onConflict: "user_id,shipment_id" })
--
-- ON CONFLICT DO UPDATE only assigns the columns present in the payload, so a
-- resync leaves verified_at untouched. Nothing in the repo deletes from this
-- table, so there is no delete-and-reinsert path that would silently drop the
-- mark either. Both were checked before choosing this over a join table.
--
-- TIMESTAMP, NOT BOOLEAN. "Checked" is only useful next to "when" -- a mark from
-- six weeks ago, against a shipment that has since been updated, is not the same
-- claim as one from this morning. NULL means not verified. It costs nothing over
-- a boolean and the UI can show the date.
--
-- RLS needs no change: the existing "Users can manage their own shipments"
-- policy is FOR ALL with auth.uid() = user_id, so the owner can already update
-- their own rows.

alter table public.fba_shipments
  add column if not exists verified_at timestamptz;

comment on column public.fba_shipments.verified_at is
  'Set when the operator has reconciled this shipment by hand. NULL = not yet checked. Written only by the user from /tools/shipment-tracking; the SP-API upsert lists its own columns, so a resync does not clear it.';

-- Partial index on exactly the query the page cares about: this user''s
-- unverified shipments, newest first. Partial because the verified rows are the
-- ones we stop looking at, and they will become the majority.
create index if not exists fba_shipments_user_unverified_idx
  on public.fba_shipments (user_id, updated_at desc)
  where verified_at is null;
