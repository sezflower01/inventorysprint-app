/**
 * Regression tests for the bug that made the P&L's FBM shipping-label line
 * read $0.00 for the whole of 2026 while Amazon billed the charges all year.
 *
 * Both readers of AdjustmentEventList were `for (const item of
 * event.AdjustmentItemList || [])` and nothing else, so an event Amazon does
 * not itemise produced no iteration, no row, and no counter -- the money
 * vanished with no error anywhere.
 *
 * Measured against the live Finances API for a 5-day window: 85 adjustment
 * events, AdjustmentAmount on all 85, AdjustmentItemList on only 18, and the
 * cache held exactly those 18 rows. The 67 dropped events were 46
 * PostageBilling_* and 21 Other.
 *
 * The TYPE STRINGS below are the ones Amazon actually sends. The AMOUNTS are
 * synthetic -- this repository is public, so no real figure belongs in a
 * fixture. No assertion depends on a real value.
 *
 * The invariant these tests exist to protect: the itemised and event-level
 * branches are MUTUALLY EXCLUSIVE. Reading both and summing would double every
 * itemised event, which is worse than the bug being fixed.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { adjustmentCharges, routeAdjustment, marketplaceForCurrency } from "../../fetch-profit-loss/adjustment-router.ts";

const money = (amount: number, code = "USD") => ({
  CurrencyAmount: String(amount),
  CurrencyCode: code,
});

// ── The shape that was dropped ────────────────────────────────────────────

Deno.test("a non-itemised postage event yields one event-level charge", () => {
  const charges = adjustmentCharges({
    AdjustmentType: "PostageBilling_Postage",
    PostedDate: "2026-08-20T04:11:02.000Z",
    AdjustmentAmount: money(-7.77),
  });
  assertEquals(charges.length, 1);
  assertEquals(charges[0].itemIndex, 0);
  assertEquals(charges[0].item, null);
  assertEquals(charges[0].rawAmount, -7.77);
  assertEquals(charges[0].currency, "USD");
});

Deno.test("every PostageBilling component Amazon sends is picked up", () => {
  // All six were present in the measured window; all six were being dropped.
  const types = [
    "PostageBilling_Postage",
    "PostageBilling_DeliveryConfirmation",
    "PostageBilling_TransactionFee",
    "PostageBilling_OversizeSurcharge",
    "PostageBilling_Insurance",
    "PostageBilling_PostageAdjustment",
  ];
  for (const AdjustmentType of types) {
    const charges = adjustmentCharges({ AdjustmentType, AdjustmentAmount: money(-1.11) });
    assertEquals(charges.length, 1, AdjustmentType);
    const route = routeAdjustment(AdjustmentType, charges[0].rawAmount);
    assertEquals(route?.column, "fbm_shipping_label_fee", AdjustmentType);
    assertEquals(route?.postage, true, AdjustmentType);
    // A fee column stores magnitude, so Amazon's negative becomes positive.
    assertEquals(route?.value, 1.11, AdjustmentType);
  }
});

Deno.test("a non-itemised event of an unmapped type still produces a charge", () => {
  // 21 of the 67 dropped events were type 'Other'. They are money too, and
  // routeAdjustment sends them to the catch-all rather than discarding them.
  const charges = adjustmentCharges({ AdjustmentType: "Other", AdjustmentAmount: money(-2.22) });
  assertEquals(charges.length, 1);
  const route = routeAdjustment("Other", charges[0].rawAmount);
  assertEquals(route?.column, "reimbursements");
  assertEquals(route?.viaCatchAll, true);
  // The sign is the fact: a negative stays negative here.
  assertEquals(route?.value, -2.22);
});

// ── The shape that already worked, which must not change ──────────────────

Deno.test("an itemised event is still read item by item", () => {
  const charges = adjustmentCharges({
    AdjustmentType: "WAREHOUSE_LOST",
    AdjustmentItemList: [
      { SellerSKU: "SKU-A", Quantity: 1, TotalAmount: money(3.33) },
      { SellerSKU: "SKU-B", Quantity: 2, TotalAmount: money(4.44) },
    ],
    // Deliberately present AND deliberately ignored: summing this with the
    // items is the double-count this whole module guards against.
    AdjustmentAmount: money(7.77),
  });
  assertEquals(charges.length, 2);
  assertEquals(charges.map((c) => c.rawAmount), [3.33, 4.44]);
  assertEquals(charges.map((c) => c.itemIndex), [1, 2]);
  assertEquals((charges[0].item as Record<string, unknown>).SellerSKU, "SKU-A");
});

Deno.test("itemIndex never collides between the two shapes", () => {
  // Callers append itemIndex to the synthetic order id, and the upsert key is
  // (user_id, event_type, event_date, amazon_order_id, asin). An event-level
  // row must therefore never share a suffix with an item row.
  const eventLevel = adjustmentCharges({ AdjustmentAmount: money(-1.11) });
  const itemised = adjustmentCharges({ AdjustmentItemList: [{ TotalAmount: money(-1.11) }] });
  assertEquals(eventLevel[0].itemIndex, 0);
  assertEquals(itemised[0].itemIndex, 1);
});

Deno.test("a zero-amount ITEM is still returned, so the router decides", () => {
  // Pre-existing behaviour on the itemised path: routeAdjustment declines a
  // zero. Filtering here instead would quietly change the branch this fix is
  // meant to leave alone.
  const charges = adjustmentCharges({ AdjustmentItemList: [{ TotalAmount: money(0) }] });
  assertEquals(charges.length, 1);
  assertEquals(routeAdjustment("Other", 0), null);
});

// ── Shapes that must produce no work ──────────────────────────────────────

Deno.test("a zero-amount event-level charge produces nothing", () => {
  assertEquals(adjustmentCharges({ AdjustmentType: "Other", AdjustmentAmount: money(0) }).length, 0);
});

Deno.test("an event with neither items nor an amount produces nothing", () => {
  assertEquals(adjustmentCharges({ AdjustmentType: "Other" }).length, 0);
  assertEquals(adjustmentCharges({}).length, 0);
  assertEquals(adjustmentCharges(null).length, 0);
  assertEquals(adjustmentCharges(undefined).length, 0);
});

Deno.test("an EMPTY item list falls through to the event amount", () => {
  // `|| []` and `[]` are indistinguishable to the old loop, and Amazon has
  // sent an empty list as well as an absent one.
  const charges = adjustmentCharges({
    AdjustmentType: "PostageBilling_Postage",
    AdjustmentItemList: [],
    AdjustmentAmount: money(-5.55),
  });
  assertEquals(charges.length, 1);
  assertEquals(charges[0].itemIndex, 0);
});

Deno.test("a non-array item list does not throw", () => {
  const charges = adjustmentCharges({ AdjustmentItemList: null, AdjustmentAmount: money(-1.11) });
  assertEquals(charges.length, 1);
  assertEquals(adjustmentCharges({ AdjustmentItemList: "nope" }).length, 0);
});

// ── Amazon's loose typing ─────────────────────────────────────────────────

Deno.test("CurrencyAmount is accepted as a number as well as a string", () => {
  // Amazon has sent this field both ways.
  const asNumber = adjustmentCharges({ AdjustmentAmount: { CurrencyAmount: -9.99, CurrencyCode: "USD" } });
  assertEquals(asNumber[0].rawAmount, -9.99);
});

Deno.test("a non-numeric amount becomes 0 rather than NaN", () => {
  // NaN would survive into a numeric column as a failed insert, or worse,
  // silently poison a monthly sum.
  assertEquals(adjustmentCharges({ AdjustmentAmount: { CurrencyAmount: "abc" } }).length, 0);
  const item = adjustmentCharges({ AdjustmentItemList: [{ TotalAmount: { CurrencyAmount: "abc" } }] });
  assertEquals(item[0].rawAmount, 0);
});

Deno.test("a missing currency code defaults to USD, not undefined", () => {
  const charges = adjustmentCharges({ AdjustmentAmount: { CurrencyAmount: "-1.11" } });
  assertEquals(charges[0].currency, "USD");
});

Deno.test("a non-USD event-level charge keeps its currency for conversion", () => {
  // The caller converts; this must not silently claim USD.
  const charges = adjustmentCharges({ AdjustmentAmount: money(-1.11, "CAD") });
  assertEquals(charges[0].currency, "CAD");
});

// ---------------------------------------------------------------------------
// Postage CREDITS. Added 2026-12-05 after a dry run of August tied to Amazon
// to the cent while this case was still wrong, because August contains no
// credits. Mar-Nov 2026 holds 7 of them out of 333 Shipping Services rows, so
// abs() was overstating the label cost by twice their total -- immaterial in
// size, but a sign error, and a backfill freezes it in.
//
// The amounts below are synthetic, like the rest of this file.
// ---------------------------------------------------------------------------

Deno.test("a postage CREDIT reduces the cost instead of adding to it", () => {
  // Amazon refunds part of a label as a POSITIVE amount. abs() booked that as
  // an extra charge, i.e. wrong by twice the credit.
  const charges = adjustmentCharges({
    AdjustmentType: "PostageBilling_PostageAdjustment",
    AdjustmentAmount: money(2.50),
  });
  assertEquals(charges.length, 1);
  const route = routeAdjustment("PostageBilling_PostageAdjustment", charges[0].rawAmount);
  assertEquals(route?.column, "fbm_shipping_label_fee");
  assertEquals(route?.postage, true);
  assertEquals(route?.value, -2.50);
});

Deno.test("a postage charge and an equal credit cancel", () => {
  // The property that matters: the column must be a running total that a
  // credit can bring back down, not a monotonically growing magnitude.
  const charge = routeAdjustment("PostageBilling_Postage", -4.00);
  const credit = routeAdjustment("PostageBilling_PostageAdjustment", 4.00);
  assertEquals((charge?.value ?? 0) + (credit?.value ?? 0), 0);
});

Deno.test("a postage charge is still a positive cost", () => {
  // Guards the fix against being 'simplified' back to abs() or to a bare
  // amount: a charge arrives negative and must land positive.
  assertEquals(routeAdjustment("PostageBilling_Postage", -3.25)?.value, 3.25);
});

// ---------------------------------------------------------------------------
// Reserve movements and BuyerRecharge. Added 2026-12-05 after applying March,
// where a cancelling ReserveDebit/ReserveCredit pair had been booked into
// `reimbursements` through the catch-all. The net was zero so the month's
// figure was correct -- the hazard is a pair whose halves get separated.
// Amounts below are synthetic.
// ---------------------------------------------------------------------------

Deno.test("reserve movements produce NO row at all", () => {
  // Not income, not expense: Amazon holds the money back and later releases
  // it. Its own Unified report has no reserve row of any kind.
  assertEquals(routeAdjustment("ReserveCredit", 500), null);
  assertEquals(routeAdjustment("ReserveDebit", -500), null);
});

Deno.test("reserve movements are dropped on EITHER sign", () => {
  // The sign carries no meaning here, so neither direction may fall through
  // to the catch-all.
  for (const t of ["ReserveCredit", "ReserveDebit"]) {
    for (const amt of [250, -250]) {
      assertEquals(routeAdjustment(t, amt), null, `${t} ${amt}`);
    }
  }
});

Deno.test("a reserve pair can no longer be split by a boundary", () => {
  // The actual hazard: before the fix these two summed to zero, so any
  // operation that kept one half and lost the other exposed the full amount.
  // Now neither half exists.
  assertEquals(routeAdjustment("ReserveDebit", -1000), null);
  assertEquals(routeAdjustment("ReserveCredit", 1000), null);
});

Deno.test("BuyerRecharge is income and is NOT via the catch-all", () => {
  // Verified against Amazon's own report, so viaCatchAll must be false --
  // otherwise the counter reads non-zero forever on a type we understand.
  const route = routeAdjustment("BuyerRecharge", 6.25);
  assertEquals(route?.column, "reimbursements");
  assertEquals(route?.value, 6.25);
  assertEquals(route?.viaCatchAll, false);
  assertEquals(route?.postage, false);
});

Deno.test("an unknown type still reaches the catch-all", () => {
  // Guards against the two branches above being widened into a blanket
  // 'drop anything unfamiliar', which would recreate the original bug of
  // unrecognised money vanishing with nothing to report it.
  const route = routeAdjustment("SomeTypeAmazonHasNotSentYet", 9.99);
  assertEquals(route?.column, "reimbursements");
  assertEquals(route?.viaCatchAll, true);
});

// ---------------------------------------------------------------------------
// FailedDisbursement. Added 2026-12-05 after applying September, where two of
// them were booked as income through the catch-all. Unlike the reserve pair
// these do NOT cancel, so they were invented earnings. A disbursement is a
// transfer of money already earned and this sync books no transfers, so it
// must not book their reversal. Amounts below are synthetic.
// ---------------------------------------------------------------------------

Deno.test("a failed disbursement produces NO row", () => {
  assertEquals(routeAdjustment("FailedDisbursement", 50), null);
});

Deno.test("a failed disbursement is dropped on either sign", () => {
  // Observed positive, but the sign carries no meaning for a balance move.
  for (const amt of [50, -50]) {
    assertEquals(routeAdjustment("FailedDisbursement", amt), null, String(amt));
  }
});

Deno.test("failed disbursements do not rely on cancelling out", () => {
  // The reserve pair netted to zero, which is why it looked harmless. These
  // two are both positive and must BOTH vanish, or the month gains income.
  const a = routeAdjustment("FailedDisbursement", 11.11);
  const b = routeAdjustment("FailedDisbursement", 22.22);
  assertEquals(a, null);
  assertEquals(b, null);
});

Deno.test("a genuine reimbursement is NOT caught by the balance-move branch", () => {
  // Guards the class from being widened onto real money. These two are
  // mapped, income-bearing types and must keep their own columns.
  assertEquals(routeAdjustment("REVERSAL_REIMBURSEMENT", 12.34)?.column, "reversal_reimbursement");
  assertEquals(routeAdjustment("WAREHOUSE_LOST", 7.77)?.column, "warehouse_lost");
});

// ─────────────────────────────────────────────────────────────────────────────
// marketplaceForCurrency -- adjustment rows were all written 'UNKNOWN'
//
// An adjustment event carries no AmazonOrderId (measured: 0 of 1,991 rows in a
// re-pulled year had a real one), so the billing currency is the only signal
// there is. These tests pin the two decisions that are easy to undo by
// accident: that a recognised currency resolves, and that an AMBIGUOUS one
// must NOT.
// ─────────────────────────────────────────────────────────────────────────────

Deno.test("each single-marketplace currency resolves to its own marketplace", () => {
  for (const [cur, code, id] of [
    ["USD", "US", "ATVPDKIKX0DER"],
    ["CAD", "CA", "A2EUQ1WTGCTBG2"],
    ["MXN", "MX", "A1AM78C64UM0Y8"],
    ["BRL", "BR", "A2Q3Y263D00KWC"],
    ["GBP", "UK", "A1F83G8C2ARO7P"],
  ] as const) {
    const got = marketplaceForCurrency(cur);
    assertEquals(got?.marketplace, code, `${cur} should map to ${code}`);
    assertEquals(got?.marketplaceId, id, `${cur} should carry ${code}'s id`);
  }
});

Deno.test("EUR stays unattributed, because it is five marketplaces", () => {
  // DE, FR, IT, ES and NL all bill in euro. Returning 'DE' would move money
  // into a specific country's report on no evidence, which is strictly worse
  // than UNKNOWN: UNKNOWN is visibly unattributed, a wrong code is not.
  // If this test fails because someone added EUR, that is the bug.
  assertEquals(marketplaceForCurrency("EUR"), null);
});

Deno.test("an unrecognised, empty or missing currency never guesses", () => {
  for (const bad of ["JPY", "AUD", "ZZZ", "", "   ", undefined, null]) {
    assertEquals(
      marketplaceForCurrency(bad as string | undefined | null),
      null,
      `${JSON.stringify(bad)} must not resolve`,
    );
  }
});

Deno.test("currency codes are matched case- and whitespace-insensitively", () => {
  // Amazon has been seen to vary casing on other fields; see
  // amazon-renamed-transaction-types-july for the cost of an exact-match
  // assumption.
  assertEquals(marketplaceForCurrency(" cad ")?.marketplace, "CA");
  assertEquals(marketplaceForCurrency("Usd")?.marketplace, "US");
});

Deno.test("a resolved attribution is never the literal 'UNKNOWN'", () => {
  // Guards against a refactor that returns a placeholder object instead of
  // null -- callers test for null, and an object would defeat the fallback.
  for (const cur of ["USD", "CAD", "MXN", "BRL", "GBP"]) {
    const got = marketplaceForCurrency(cur);
    assertEquals(got !== null, true);
    assertEquals(got!.marketplace === "UNKNOWN", false);
    assertEquals(got!.marketplaceId.length > 0, true);
  }
});
