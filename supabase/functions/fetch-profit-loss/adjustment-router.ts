// WHERE an Amazon AdjustmentItem's money belongs. ONE implementation.
//
// This is imported by BOTH fetch-profit-loss (the live sync) and
// repull-month-adjustments (the one-month backfill). That is deliberate: the
// backfill must reproduce the sync's classification exactly, and the only way
// to guarantee that is for there to be one copy. A second hand-written chain
// would agree on the day it was written and quietly diverge afterwards -- and
// a backfill that classifies differently from the sync produces months that
// cannot be compared with each other, which defeats the point of backfilling.
//
// It lives in fetch-profit-loss/ rather than _shared/ because a _shared/ edit
// redeploys all ~262 edge functions; a sibling import costs one extra file in
// two bundles.
//
// THE ORDER OF THESE TESTS IS LOAD-BEARING and matches the chain it replaced:
// POSTAGE_BILLING, LIQUIDATION, REVERSAL_REIMBURSEMENT, then the LOST family,
// then the DAMAGE family, FREE_REPLACEMENT, COMPENSATED_CLAWBACK, catch-all.
// Move COMPENSATED_CLAWBACK above the LOST family and nothing breaks; move the
// LOST family above REVERSAL_REIMBURSEMENT and reversals start being filed as
// warehouse losses, because "REVERSAL_REIMBURSEMENT" does not contain "LOST"
// but future Amazon types might.

/**
 * Does this adjustment type / fee reason describe an Amazon-purchased shipping
 * label billed back to the seller?
 *
 * Moved here from fetch-profit-loss/index.ts so the router and the sync share
 * one copy. The sync still uses it for ServiceFeeEventList as well, which is
 * why it is exported rather than kept private.
 */
export function isFbmShippingLabelReason(s: string | undefined | null): boolean {
  if (!s) return false;
  const v = String(s).toLowerCase();
  // ── WHY SEPARATORS ARE STRIPPED (2026-12-05) ──────────────────────────
  //
  // Amazon sends this reason as "ShippingServices", "Shipping Services" AND
  // "SHIPPING_SERVICES". A bare substring test for 'shippingservice' matches
  // only the first, and the single hand-patched 'buy shipping' case below is
  // the fossil of someone hitting that and fixing one variant instead of the
  // class. Consequence: the P&L's fbm_shipping_label_fee read zero in every
  // month of 2026 while Amazon's own Unified Transaction report itemised the
  // charges all year -- so the label cost reached the report only through the
  // separate sales_orders RPC, and the financial-events path contributed
  // nothing at all. The poller's own copy of this matcher DID normalise, which
  // is why that path worked and this one did not.
  //
  // Normalise first, then test. Keep the raw-string tests too: 'safe-t'
  // normalises to 'safet', so an exact-match rule written against the hyphen
  // would start failing the moment it was folded in.
  const n = v.replace(/[\s_-]+/g, '');
  return (
    n.includes('shippingservice') ||
    n.includes('shippinglabel') ||
    n.includes('buyshipping') ||
    n.includes('postage') ||
    v === 'safe-t' ||
    v.includes('safe-t') ||
    n === 'safet' ||
    n.includes('safet')
  );
}

/**
 * One chargeable amount inside an AdjustmentEventList event.
 *
 * ── WHY THIS EXISTS (2026-12-05) ──────────────────────────────────────────
 *
 * Both readers of AdjustmentEventList -- the live sync in fetch-profit-loss
 * and the one-month backfill in repull-month-adjustments -- were written as:
 *
 *     for (const item of event.AdjustmentItemList || []) { ... }
 *
 * and nothing else. An event Amazon does NOT itemise therefore produced no
 * iteration, so no row, so routeAdjustment was never even consulted and the
 * money vanished with no error and no counter.
 *
 * Measured against the live Finances API for 2026-08-19..24: Amazon returned
 * 85 AdjustmentEventList events. AdjustmentType, PostedDate and
 * AdjustmentAmount were present on all 85. AdjustmentItemList was present on
 * only 18 -- and financial_events_cache held exactly 18 rows for that window.
 * The 67 dropped events were 46 PostageBilling_* and 21 Other.
 *
 * Consequence: fbm_shipping_label_fee had 0 non-zero rows in the entire table,
 * all time, because POSTAGE BILLING IS NEVER ITEMISED. The route.postage
 * branch and its POSTAGE-* synthetic id had been written in anticipation and
 * had never executed once -- `amazon_order_id LIKE 'POSTAGE-%'` returned 0
 * rows ever, against 2,753 for 'ADJ-%'.
 *
 * ⚠️ THE TWO BRANCHES MUST STAY MUTUALLY EXCLUSIVE. For an itemised event the
 * items are the money; for a non-itemised one the event-level AdjustmentAmount
 * is. Reading both and summing would double every itemised event, which is a
 * far worse bug than the one being fixed.
 *
 * ⚠️ DO NOT try to attribute a non-itemised event to an order. Amazon sends no
 * AmazonOrderId on ANY of the 85 (verified, not assumed). A range sweep built
 * on 2026-12-05 to do exactly that harvested zero and was removed. Per-order
 * attribution comes from /finances/v0/orders/{id}/financialEvents, where the
 * ENDPOINT supplies the order, not the payload.
 */
export interface AdjustmentCharge {
  /** The AdjustmentItem this came from, or null for an event-level charge. */
  item: Record<string, unknown> | null;
  /**
   * 1-based position in the item list; 0 for an event-level charge.
   *
   * Callers append this to the synthetic order id, so an event-level row ends
   * '#0' and an itemised one starts at '#1' -- the two shapes can never
   * collide on the (user_id, event_type, event_date, amazon_order_id, asin)
   * upsert key.
   */
  itemIndex: number;
  currency: string;
  /** Amazon's own figure, in Amazon's currency and with Amazon's sign. */
  rawAmount: number;
}

/**
 * Every amount one adjustment event charges, from whichever shape carries it.
 *
 * Zero-amount ITEMS are returned unfiltered, exactly as before, because
 * routeAdjustment already declines them -- changing that here would quietly
 * alter the itemised path this fix is meant to leave alone. A zero-amount
 * EVENT-level charge returns nothing at all, so an event carrying neither
 * items nor money produces no work.
 */
export function adjustmentCharges(event: unknown): AdjustmentCharge[] {
  const e = (event ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => {
    const n = Number.parseFloat(String(v ?? "0"));
    return Number.isFinite(n) ? n : 0;
  };

  const rawList = e.AdjustmentItemList;
  const list: unknown[] = Array.isArray(rawList) ? rawList : [];

  if (list.length > 0) {
    return list.map((item, i) => {
      const it = (item ?? {}) as Record<string, unknown>;
      const total = (it.TotalAmount ?? {}) as Record<string, unknown>;
      return {
        item: it,
        itemIndex: i + 1,
        currency: String(total.CurrencyCode || "USD"),
        rawAmount: num(total.CurrencyAmount),
      };
    });
  }

  const total = (e.AdjustmentAmount ?? {}) as Record<string, unknown>;
  const rawAmount = num(total.CurrencyAmount);
  if (rawAmount === 0) return [];
  return [{
    item: null,
    itemIndex: 0,
    currency: String(total.CurrencyCode || "USD"),
    rawAmount,
  }];
}

/** Columns on financial_events_cache an adjustment can land in. */
export type AdjustmentColumn =
  | "fbm_shipping_label_fee"
  | "liquidations"
  | "reversal_reimbursement"
  | "warehouse_lost"
  | "warehouse_damage"
  | "free_replacement_refund_items"
  | "compensated_clawback"
  | "reimbursements";

export interface AdjustmentRoute {
  /** financial_events_cache.event_type for the row. */
  eventType: "adjustment" | "liquidation";
  column: AdjustmentColumn;
  /** The value to ADD to that column, sign already decided. */
  value: number;
  /** POSTAGE_BILLING uses its own synthetic order-id prefix. */
  postage: boolean;
  /**
   * TRUE only for the final unrecognised-type branch.
   *
   * This exists because `column === 'reimbursements'` is NOT evidence of an
   * unrecognised type: a NEGATIVE WAREHOUSE_LOST or WAREHOUSE_DAMAGE is
   * deliberately routed there too, by a branch that knows exactly what it is
   * looking at. Conflating the two made a gate fire on two perfectly ordinary
   * negative rows (2026-05-04 at -6.83 and 2026-06-03 at -5.78) and report an
   * unmapped AdjustmentType that does not exist.
   *
   * Only this flag separates "Amazon sent a type we have never mapped" from
   * "a mapped type arrived with the opposite sign".
   */
  viaCatchAll: boolean;
}

/**
 * Classify one adjustment item. `null` means write no row at all.
 *
 * `amount` must already be converted to USD and must carry AMAZON'S SIGN.
 * Passing an absolute value here is how clawbacks were invisible for 22
 * months.
 */
export function routeAdjustment(
  adjustmentTypeRaw: unknown,
  amount: number,
): AdjustmentRoute | null {
  const t = String(adjustmentTypeRaw ?? "").toUpperCase();

  // Amazon-purchased postage billed back to the seller. Uses the SAME predicate
  // the sync has always used -- it matches six spellings, not just
  // POSTAGE_BILLING, and narrowing it here would have quietly reclassified
  // SAFE-T and Buy Shipping charges.
  //
  // NEGATED, NOT abs(). The column is a cost, and Amazon sends a charge as a
  // NEGATIVE amount, so -amount turns a charge into a positive cost. It also
  // keeps a CREDIT working: Amazon refunds part of a label as a POSITIVE
  // amount, which must REDUCE the cost, and abs() booked it as an extra charge
  // instead -- wrong by twice the credit.
  //
  // This was abs() until 2026-12-05. Measured over Mar-Nov 2026 in Amazon's
  // Unified report: of 333 `type = Shipping Services` rows, 7 are positive, so
  // the old code overstated the label cost by twice their total -- only a few
  // dollars over nine months, but it is a sign error, and a backfill freezes
  // it in.
  //
  // August 2026 happens to contain NO credits, which is why a dry run of that
  // month tied to Amazon to the cent with abs() still in place. Do not take a
  // single-month tie as evidence this branch is right.
  if (isFbmShippingLabelReason(t)) {
    return { eventType: "adjustment", column: "fbm_shipping_label_fee", value: -amount, postage: true, viaCatchAll: false };
  }

  if (t.includes("LIQUIDATION")) {
    // Only proceeds count; a negative here is the brokerage fee, handled by
    // RemovalShipmentEventList instead.
    return { eventType: "liquidation", column: "liquidations", value: amount > 0 ? amount : 0, postage: false, viaCatchAll: false };
  }

  // Despite the name this arrives POSITIVE -- money TO the seller, what
  // InventoryLab labels CustomerReturn. Measured 2026-10-22 over 63 items:
  // 6 of them, all positive, +$97.46, matching InventoryLab's CustomerReturn
  // total exactly. abs() is therefore a no-op and it is correctly income.
  if (t.includes("REVERSAL_REIMBURSEMENT")) {
    return { eventType: "adjustment", column: "reversal_reimbursement", value: Math.abs(amount), postage: false, viaCatchAll: false };
  }

  if (t.includes("WAREHOUSE_LOST") || t.includes("MISSING_FROM_INBOUND") || t.includes("LOST")) {
    return amount > 0
      ? { eventType: "adjustment", column: "warehouse_lost", value: amount, postage: false, viaCatchAll: false }
      // Negative LOST/DAMAGE into reimbursements is a KNOWN path, not the catch-all.
      : { eventType: "adjustment", column: "reimbursements", value: amount, postage: false, viaCatchAll: false };
  }

  if (t.includes("WAREHOUSE_DAMAGE") || t.includes("DAMAGE")) {
    return amount > 0
      ? { eventType: "adjustment", column: "warehouse_damage", value: amount, postage: false, viaCatchAll: false }
      // Negative LOST/DAMAGE into reimbursements is a KNOWN path, not the catch-all.
      : { eventType: "adjustment", column: "reimbursements", value: amount, postage: false, viaCatchAll: false };
  }

  if (t.includes("FREE_REPLACEMENT")) {
    return { eventType: "adjustment", column: "free_replacement_refund_items", value: amount > 0 ? amount : 0, postage: false, viaCatchAll: false };
  }

  // Amazon reclaiming a reimbursement. Arrives NEGATIVE and is stored verbatim:
  // the sign is the fact. Before this branch existed the type matched nothing
  // and fell to the catch-all's `amount > 0`, which it failed, so no row was
  // ever written -- 0 rows and $0.00 across 22 months while Amazon really was
  // sending them.
  if (t.includes("COMPENSATED_CLAWBACK")) {
    return { eventType: "adjustment", column: "compensated_clawback", value: amount, postage: false, viaCatchAll: false };
  }

  // ── BALANCE MOVEMENTS ARE NOT P&L EVENTS (2026-12-05) ─────────────────
  //
  // THIS IS A CLASS, NOT A LIST OF ODDITIES. Some AdjustmentTypes move money
  // between the seller's own balances -- held vs available, Amazon vs bank --
  // without anything being earned or spent. They arrive in
  // AdjustmentEventList alongside genuine reimbursements and fall through the
  // catch-all into `reimbursements`, where they read as income.
  //
  // Three found so far, all in the same week, all by the catch-all counter:
  //
  //   ReserveCredit / ReserveDebit -- money into and out of the balance
  //     Amazon holds back. Found in March, 5 rows each way, exactly equal and
  //     opposite, so the month's TOTAL was right and only a split would have
  //     exposed it.
  //
  //   FailedDisbursement -- a payout to the bank that bounced, so the money
  //     returns to the Amazon balance. Found in September, 2 rows, and these
  //     do NOT cancel: they were pure invented income. A disbursement is a
  //     TRANSFER of already-earned money and this sync does not book transfers
  //     at all, so it must not book their reversal either.
  //
  // ⚠️ WHEN A FOURTH TURNS UP, ADD IT HERE -- and expect it to look harmless
  // first. The reserve pair netted to zero and the failed disbursements did
  // not; the test for membership is "does this move money the seller already
  // had", never "is the total small".
  //
  // Amazon agrees on all three: there is no reserve, disbursement or transfer
  // row of any kind among the adjustment descriptions in its Unified
  // Transaction report for Mar-Nov 2026, while every type this router genuinely
  // maps IS itemised there. Transfers appear only under `type = Transfer`,
  // which the P&L excludes by design.
  //
  // Both FailedDisbursement rows were Mexican-peso events, which is also why
  // no US-only report could have caught them: every adjustment row is written
  // with marketplace = 'UNKNOWN', so non-US money cannot be separated out.
  //
  // They reached `reimbursements` through the catch-all and were counted as
  // income. March 2026, measured: 5 ReserveDebit rows and 5 ReserveCredit
  // rows, equal and exactly opposite, a four-figure amount each way.
  //
  // ⚠️ THE NET WAS ZERO, SO THE MONTH'S FIGURE WAS RIGHT. That is exactly why
  // this is worth removing rather than leaving: a cancelling pair is only
  // harmless while nothing separates the halves. A pair straddling a month
  // boundary, a one-sided date filter, or a re-pull of one month and not its
  // neighbour turns it into phantom income or expense in a report that still
  // looks internally consistent. The pair also made `api_items_via_catchall`
  // read 12 for a month whose only genuinely unmapped type was two rows,
  // which is how it hid -- and is why FailedDisbursement was then visible.
  //
  // Dropped rows stay visible: the caller counts them as
  // api_items_routed_to_nothing.
  if (
    t.includes("RESERVECREDIT") ||
    t.includes("RESERVEDEBIT") ||
    t.includes("FAILEDDISBURSEMENT")
  ) {
    return null;
  }

  // BuyerRecharge IS income, and is NOT routed via the catch-all any more.
  // Verified 2026-12-05: Amazon's Unified report carries it as
  // `type = Adjustment, description = Buyer Recharge`, 2 rows for March 2026,
  // and its total matches this column's March movement exactly. Routing it
  // explicitly leaves viaCatchAll to mean what it says -- a type nobody has
  // ever looked at -- instead of being permanently non-zero because of two
  // rows that are in fact understood.
  if (t.includes("BUYERRECHARGE")) {
    return { eventType: "adjustment", column: "reimbursements", value: amount, postage: false, viaCatchAll: false };
  }

  // Everything else, EITHER SIGN. This used to be `amount > 0`, which silently
  // discarded unrecognised negatives -- no row, so nothing downstream could
  // even report them missing. Zero still writes nothing: a row carrying no
  // money is noise.
  if (amount !== 0) {
    // THE ONLY genuine catch-all: the type matched nothing above.
    return { eventType: "adjustment", column: "reimbursements", value: amount, postage: false, viaCatchAll: true };
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// MARKETPLACE FROM CURRENCY (2026-12-05)
//
// WHY THIS EXISTS AT ALL
//   Every adjustment row was written with marketplace = 'UNKNOWN', so non-US
//   money could not be separated from US money anywhere -- not in the P&L
//   (which treats NULL/'US'/'UNKNOWN' as US, so foreign charges silently
//   landed in the US report), and not in the international panel (which sums
//   per marketplace and therefore saw nothing).
//
// WHY CURRENCY, AND NOT THE ORDER ID
//   An AdjustmentEventList event exposes only AdjustmentType, PostedDate,
//   AdjustmentAmount and AdjustmentItemList. There is NO AmazonOrderId on any
//   of them -- the same fact that makes a range sweep useless for attributing
//   postage to an order. Measured 2026-12-05 over a full re-pulled year: of
//   1,991 adjustment rows, 389 carry a synthetic POSTAGE- id, 1,602 a
//   synthetic ADJ- id, and **zero** carry a real order id. So
//   attributeMarketplace()'s sales_orders lookup can never resolve one, and
//   the currency on the charge is not merely the best signal available, it is
//   the only one.
//
//   That is also what makes it safe for the live sync and the backfill to
//   share this single rule: with no order id to disagree about, the two cannot
//   classify a row differently. Callers still apply it only where the event
//   has no real AmazonOrderId, so that if Amazon ever starts sending one, the
//   authoritative order lookup keeps priority over this proxy.
//
// EVIDENCE THE MAPPING IS RIGHT, not assumed
//   Non-USD rows betray themselves: a fixed FX rate leaves sub-cent precision
//   that a real Amazon amount never has. All 22 detectable rows in 2026
//   reverse-divide to a clean 2-decimal original under exactly one rate, and
//   they are CAD, MXN and BRL -- precisely the account's three non-US
//   marketplaces, and it trades in no euro marketplace at all.
//
//   No postage row is among them, which is why the label reconciliation was
//   unaffected: Buy Shipping is billed in USD. That is independently confirmed
//   by the reconciliation itself -- the stored label totals matched Amazon's
//   US-ONLY report exactly in every month while every row was still tagged
//   'UNKNOWN' and therefore counted as US, which could not happen if any
//   foreign postage sat in the bucket.
//
//   22 is a FLOOR, not a count. A foreign amount that happens to convert
//   cleanly (CAD 100.00 -> 73.00) is invisible to that test, which is the
//   whole reason this belongs at ingestion rather than in a one-off repair
//   query over stored values.
//
// ⚠️ EUR DELIBERATELY RETURNS null
//   DE, FR, IT, ES and NL all bill in euro, so EUR identifies a currency and
//   not a marketplace. Guessing 'DE' would be a fabricated attribution, and a
//   wrong marketplace is worse than UNKNOWN: UNKNOWN is visibly unattributed,
//   whereas 'DE' silently moves money into a report nobody is checking. Same
//   reasoning for any currency not listed. See
//   [[snapshot-currency-tag-means-marketplace]] for the inverse of this trap,
//   where a currency tag was read as describing the amount when it described
//   the market.
// ─────────────────────────────────────────────────────────────────────────────

export interface MarketplaceAttribution {
  marketplace: string;
  marketplaceId: string;
}

/** Currencies that identify exactly ONE Amazon marketplace. */
const CURRENCY_TO_MARKETPLACE: Record<string, MarketplaceAttribution> = {
  USD: { marketplace: "US", marketplaceId: "ATVPDKIKX0DER" },
  CAD: { marketplace: "CA", marketplaceId: "A2EUQ1WTGCTBG2" },
  MXN: { marketplace: "MX", marketplaceId: "A1AM78C64UM0Y8" },
  BRL: { marketplace: "BR", marketplaceId: "A2Q3Y263D00KWC" },
  GBP: { marketplace: "UK", marketplaceId: "A1F83G8C2ARO7P" },
  // EUR is absent ON PURPOSE -- see the header. Do not add it.
};

/**
 * Marketplace for an adjustment charge, from the currency Amazon billed it in.
 * Returns null when the currency maps to more than one marketplace (EUR) or is
 * unrecognised -- callers must leave such rows 'UNKNOWN' rather than guess.
 */
export function marketplaceForCurrency(
  currency: string | undefined | null,
): MarketplaceAttribution | null {
  const c = String(currency ?? "").trim().toUpperCase();
  if (!c) return null;
  return CURRENCY_TO_MARKETPLACE[c] ?? null;
}
