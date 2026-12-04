// Rules for the settlement rows that were being dropped, written from MEASURED
// field values rather than from the flat-file documentation.
//
// ── HOW THESE SHAPES WERE OBTAINED ───────────────────────────────────────
//
// `settlement_line_items` declared 24 categories and had only ever stored 16.
// The mapper already contained rules for all eight missing ones, so the rules
// were never the bug -- the rows never reached them, and nothing recorded what
// they looked like. The unmapped-row counter shipped first for exactly that
// reason, and one re-fetch of a single USD report (a 2026-11-25..29 settlement)
// returned 52 unmapped rows in eight distinct shapes. Every fixture below is
// one of those eight, with the real field strings and a synthetic amount.
//
// Those 52 rows were ~3.5% of that report's net, consistent with the ~4.75% by
// which stored lines overshoot the deposits they came from across the 216 USD
// settlements sampled. Figures are deliberately left as ratios here.
//
// ── THE ACTUAL CAUSE ─────────────────────────────────────────────────────
//
// Amazon sends `transaction-type: "other-transaction"`. The catch-all tested
// for exactly 'other', and the service-fee branch for 'servicefee'. Neither
// matched, so every account-level fee fell through to `return null`. One
// string.
//
// Two further traps the measured data exposed, which the documentation did not:
//   * on an FBAFees row the fee's NAME is in amount-TYPE ("FBA Removal Order:
//     Return Fee"), not in amount-description, which holds only "Base fee".
//     Keyword rules that read only `ad` cannot see it.
//   * tax arrives as ShippingTax and GiftWrapTax, not only as "Tax", so an
//     equality test on 'tax' misses most of it.
//
//   deno test --allow-read \
//     supabase/functions/_tests/settlement-mapper/unmapped_shapes_test.ts

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { mapSettlementRow } from '../../_shared/settlement-mapper.ts';

function row(tt: string, at: string, ad: string, amount: string) {
  return {
    'transaction-type': tt,
    'amount-type': at,
    'amount-description': ad,
    amount,
  };
}

// ── the eight measured shapes ────────────────────────────────────────────

Deno.test('other-transaction: Inbound Transportation Fee -> fba_inbound_fees', () => {
  const m = mapSettlementRow(row('other-transaction', 'other-transaction', 'Inbound Transportation Fee', '-11.11'));
  assertEquals(m?.category, 'fba_inbound_fees');
  assertEquals(m?.amount, -11.11);
});

Deno.test('other-transaction: Shipping label purchase -> fbm_shipping_label_fee', () => {
  // Its own category on purpose. The P&L's FBM label line is sourced from
  // sales_orders via get_monthly_fbm_label_cost, NOT from settlement lines, so
  // this cannot double count there -- but folding it into other_fees would
  // hide a real cost inside an adjustments bucket.
  const m = mapSettlementRow(row('other-transaction', 'other-transaction', 'Shipping label purchase', '-2.22'));
  assertEquals(m?.category, 'fbm_shipping_label_fee');
});

Deno.test('Refund / ItemFees / RefundCommission -> referral_fees', () => {
  // A commission line, so it belongs with Amazon's cut rather than in a
  // miscellaneous bucket.
  const m = mapSettlementRow(row('Refund', 'ItemFees', 'RefundCommission', '-3.33'));
  assertEquals(m?.category, 'referral_fees');
});

Deno.test('FBAFees: the fee name is in amount-TYPE, not the description', () => {
  // ad is only "Base fee"; a rule reading ad alone finds nothing.
  const m = mapSettlementRow(row('FBAFees', 'FBA Removal Order: Return Fee', 'Base fee', '-4.44'));
  assertEquals(m?.category, 'fba_removal_fees');
});

Deno.test('ShippingTax on a refund and on an order both reach sales_tax_collected', () => {
  assertEquals(mapSettlementRow(row('Refund', 'ItemPrice', 'ShippingTax', '-5.55'))?.category, 'sales_tax_collected');
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'ShippingTax', '6.66'))?.category, 'sales_tax_collected');
});

Deno.test('GiftWrapTax -> sales_tax_collected', () => {
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'GiftWrapTax', '7.77'))?.category, 'sales_tax_collected');
});

Deno.test('GiftwrapChargeback -> other_fees via the unknown-item-fee fallback', () => {
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'GiftwrapChargeback', '-8.88'))?.category, 'other_fees');
});

// ── the rows that must KEEP mapping exactly as before ────────────────────

Deno.test('the existing order, refund and fee rules are unchanged', () => {
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'Principal', '10.00'))?.category, 'sales');
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'Shipping', '3.99'))?.category, 'shipping_credits');
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'GiftWrap', '1.00'))?.category, 'gift_wrap_credits');
  assertEquals(mapSettlementRow(row('Refund', 'ItemPrice', 'Principal', '-10.00'))?.category, 'refunds');
  assertEquals(mapSettlementRow(row('Refund', 'ItemPrice', 'Shipping', '-8.88'))?.category, 'shipping_credit_refunds');
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'Commission', '-1.50'))?.category, 'referral_fees');
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'FBAPerUnitFulfillmentFee', '-3.22'))?.category, 'fba_fees');
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'VariableClosingFee', '-0.45'))?.category, 'variable_closing_fees');
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'FixedClosingFee', '-0.99'))?.category, 'fixed_closing_fees');
  assertEquals(mapSettlementRow(row('Order', 'ItemFees', 'ShippingChargeback', '-4.50'))?.category, 'shipping_chargeback');
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'Tax', '0.80'))?.category, 'sales_tax_collected');
});

Deno.test('liquidation brokerage is not stolen by the unknown-item-fee fallback', () => {
  // This rule sits BELOW the fee rules in the mapper, so a generic ItemFees
  // fallback placed too early would swallow it.
  assertEquals(mapSettlementRow(row('Liquidations', 'ItemFees', 'anything', '-0.50'))?.category, 'liquidations_brokerage_fee');
  assertEquals(mapSettlementRow(row('Liquidations', 'ItemPrice', 'Principal', '2.00'))?.category, 'liquidations');
});

Deno.test('facilitator tax still wins over the broadened sales-tax rule', () => {
  assertEquals(mapSettlementRow(row('Order', 'ItemWithheldTax', 'MarketplaceFacilitatorTax-Principal', '-0.80'))?.category, 'marketplace_facilitator_tax');
  assertEquals(mapSettlementRow(row('Order', 'ItemPrice', 'MarketplaceFacilitatorTax-Principal', '-0.80'))?.category, 'marketplace_facilitator_tax');
});

Deno.test('a Transfer row still maps to nothing: it IS the deposit', () => {
  assertEquals(mapSettlementRow(row('Transfer', '', '', '-50.00')), null);
});

Deno.test('service-fee rows keep their existing routing', () => {
  assertEquals(mapSettlementRow(row('ServiceFee', '', 'FBA Long-Term Storage Fee', '-2.00'))?.category, 'fba_long_term_storage_fees');
  assertEquals(mapSettlementRow(row('ServiceFee', '', 'FBA Storage Fee', '-9.00'))?.category, 'fba_storage_fees');
  assertEquals(mapSettlementRow(row('ServiceFee', '', 'Subscription Fee', '-39.99'))?.category, 'subscription_fees');
  assertEquals(mapSettlementRow(row('ServiceFee', '', 'Disposal Fee', '-0.30'))?.category, 'fba_disposal_fees');
});
