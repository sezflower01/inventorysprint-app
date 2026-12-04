/**
 * Regression tests for the three gaps the 2026-12-04 full-retention re-fetch
 * exposed. All three were invisible until the unmapped-row counter shipped;
 * each one made a settlement's stored lines disagree with its own deposit.
 *
 * The field strings below are the shapes Amazon actually sent, recovered from
 * live reports. The AMOUNTS are synthetic -- this repository is public, so no
 * real figure belongs in a fixture. Only the ratios between them matter, and
 * no assertion depends on a real value.
 *
 *   1. amount-type "ItemFee" (SINGULAR). Every item-fee rule tested the
 *      plural, so Commission and FBAPerUnitFulfillmentFee fell through and
 *      were dropped -- the two largest fee types there are.
 *   2. Refund/ItemPrice/RestockingFee -- money retained from the customer.
 *   3. Refund/ItemPrice/ReturnShipping -- return postage recovered.
 *
 * (2) and (3) must NOT become 'refunds': a refund line is money going out, and
 * netting a retained charge into it understates both sides.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { mapSettlementRow } from "../../_shared/settlement-mapper.ts";

const row = (
  tt: string,
  at: string,
  ad: string,
  amount: string,
): Record<string, string> => ({
  "transaction-type": tt,
  "amount-type": at,
  "amount-description": ad,
  amount,
});

// ── 1. ItemFee, singular ──────────────────────────────────────────────────

Deno.test("singular ItemFee Commission maps to referral_fees", () => {
  const m = mapSettlementRow(row("Order", "ItemFee", "Commission", "-2.22") as never);
  assertEquals(m?.category, "referral_fees");
  assertEquals(m?.amount, -2.22);
});

Deno.test("singular ItemFee FBAPerUnitFulfillmentFee maps to fba_fees", () => {
  const m = mapSettlementRow(row("Order", "ItemFee", "FBAPerUnitFulfillmentFee", "-4.44") as never);
  assertEquals(m?.category, "fba_fees");
  assertEquals(m?.amount, -4.44);
});

Deno.test("plural ItemFees still maps -- the fix widens, it does not move", () => {
  assertEquals(
    mapSettlementRow(row("Order", "ItemFees", "Commission", "-2.22") as never)?.category,
    "referral_fees",
  );
  assertEquals(
    mapSettlementRow(row("Order", "ItemFees", "FBAPerUnitFulfillmentFee", "-4.44") as never)?.category,
    "fba_fees",
  );
});

Deno.test("both spellings agree on every item-fee rule", () => {
  const cases: Array<[string, string]> = [
    ["Commission", "referral_fees"],
    ["RefundCommission", "referral_fees"],
    ["FBAPerUnitFulfillmentFee", "fba_fees"],
    ["VariableClosingFee", "variable_closing_fees"],
    ["FixedClosingFee", "fixed_closing_fees"],
    ["ShippingChargeback", "shipping_chargeback"],
  ];
  for (const [ad, expected] of cases) {
    const singular = mapSettlementRow(row("Order", "ItemFee", ad, "-1.11") as never);
    const plural = mapSettlementRow(row("Order", "ItemFees", ad, "-1.11") as never);
    assertEquals(singular?.category, expected, `singular ItemFee/${ad}`);
    assertEquals(plural?.category, expected, `plural ItemFees/${ad}`);
  }
});

Deno.test("an unknown singular ItemFee still reaches the generic fallback", () => {
  // The last-resort item-fee rule must see the singular too, so a fee type we
  // have no rule for lands in other_fees instead of vanishing.
  const m = mapSettlementRow(row("Order", "ItemFee", "SomeFeeWeHaveNoRuleFor", "-3.33") as never);
  assertEquals(m?.category, "other_fees");
  assertEquals(m?.amount, -3.33);
});

// ── 2 & 3. Credits retained on a refund ───────────────────────────────────

Deno.test("RestockingFee is its own income category, not a refund", () => {
  const m = mapSettlementRow(row("Refund", "ItemPrice", "RestockingFee", "2.22") as never);
  assertEquals(m?.category, "restocking_fee_income");
  assertEquals(m?.amount, 2.22);
});

Deno.test("ReturnShipping is its own income category, not a refund", () => {
  const m = mapSettlementRow(row("Refund", "ItemPrice", "ReturnShipping", "6.66") as never);
  assertEquals(m?.category, "return_shipping_income");
  assertEquals(m?.amount, 6.66);
});

Deno.test("the real refund lines are untouched by the two new rules", () => {
  assertEquals(
    mapSettlementRow(row("Refund", "ItemPrice", "Principal", "-11.11") as never)?.category,
    "refunds",
  );
  assertEquals(
    mapSettlementRow(row("Refund", "ItemPrice", "Shipping", "-5.55") as never)?.category,
    "shipping_credit_refunds",
  );
});

Deno.test("refund tax still beats the new ItemPrice rules", () => {
  // The broadened sales-tax rule matches ItemPrice + any description holding
  // "tax". The two new rules sit above it and are exact-match, so neither can
  // swallow a tax row.
  const m = mapSettlementRow(row("Refund", "ItemPrice", "ShippingTax", "-1.11") as never);
  assertEquals(m?.category, "sales_tax_collected");
});

Deno.test("an order-side ItemPrice row is unaffected", () => {
  assertEquals(
    mapSettlementRow(row("Order", "ItemPrice", "Principal", "7.77") as never)?.category,
    "sales",
  );
  // Restocking only ever arrives on a Refund; an Order-side one must not be
  // silently reclassified as income by a looser rule later.
  assertEquals(
    mapSettlementRow(row("Order", "ItemPrice", "RestockingFee", "2.22") as never)?.category !==
      "restocking_fee_income",
    true,
  );
});
