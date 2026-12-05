/**
 * Tests for the Buy Shipping label harvester.
 *
 * The field strings are the shapes Amazon actually sends, recovered from live
 * payloads and from its Unified Transaction report. The AMOUNTS and order ids
 * are synthetic -- this repository is public, so no real figure or real order
 * id belongs in a fixture. No assertion depends on a real value.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { harvestLabelCosts, isLabelReason } from "../../poll-fbm-label-costs/label-harvest.ts";

const svc = (orderId: string, reason: string, amount: number, feeType = "Shipping") => ({
  AmazonOrderId: orderId,
  FeeReason: reason,
  FeeList: [{ FeeType: feeType, FeeAmount: { CurrencyAmount: amount, CurrencyCode: "USD" } }],
});

// ── the separator bug ─────────────────────────────────────────────────────

Deno.test("all three spellings Amazon has sent are recognised", () => {
  for (const r of ["ShippingServices", "Shipping Services", "SHIPPING_SERVICES", "shipping-services"]) {
    assertEquals(isLabelReason(r), true, r);
  }
});

Deno.test("the other live reasons are recognised too", () => {
  for (const r of ["ShippingLabelPurchase", "Buy Shipping", "BuyShipping", "ReturnPostageBilling", "POSTAGE"]) {
    assertEquals(isLabelReason(r), true, r);
  }
});

Deno.test("unrelated reasons are not swept in", () => {
  for (const r of ["Subscription", "FBAPerUnitFulfillmentFee", "Commission", "", null, undefined]) {
    assertEquals(isLabelReason(r), false, String(r));
  }
});

// ── harvesting ────────────────────────────────────────────────────────────

Deno.test("every order on a page is harvested, not just one", () => {
  const m = harvestLabelCosts({
    ServiceFeeEventList: [
      svc("ORDER-A", "Shipping Services", -5.55),
      svc("ORDER-B", "SHIPPING_SERVICES", -7.77),
      svc("ORDER-C", "ShippingServices", -1.11),
    ],
  });
  assertEquals(m.size, 3);
  assertEquals(m.get("ORDER-A")?.amount, 5.55);
  assertEquals(m.get("ORDER-B")?.amount, 7.77);
  assertEquals(m.get("ORDER-C")?.amount, 1.11);
});

Deno.test("the amount is stored positive, whatever sign Amazon sends", () => {
  const neg = harvestLabelCosts({ ServiceFeeEventList: [svc("ORDER-A", "Shipping Services", -5.55)] });
  const pos = harvestLabelCosts({ ServiceFeeEventList: [svc("ORDER-A", "Shipping Services", 5.55)] });
  assertEquals(neg.get("ORDER-A")?.amount, 5.55);
  assertEquals(pos.get("ORDER-A")?.amount, 5.55);
});

Deno.test("several shipments on one order are summed", () => {
  const m = harvestLabelCosts({
    ServiceFeeEventList: [
      svc("ORDER-A", "Shipping Services", -4.00),
      svc("ORDER-A", "Shipping Services", -2.50),
    ],
  });
  assertEquals(m.size, 1);
  assertEquals(m.get("ORDER-A")?.amount, 6.50);
});

Deno.test("a shipping CHARGEBACK is never counted as a label cost", () => {
  // It is its own P&L line. Folding it in pays for the same shipment twice.
  const m = harvestLabelCosts({
    ServiceFeeEventList: [{
      AmazonOrderId: "ORDER-A",
      FeeReason: "Shipping Services",
      FeeList: [
        { FeeType: "ShippingChargeback", FeeAmount: { CurrencyAmount: -9.99, CurrencyCode: "USD" } },
        { FeeType: "Shipping", FeeAmount: { CurrencyAmount: -3.33, CurrencyCode: "USD" } },
      ],
    }],
  });
  assertEquals(m.get("ORDER-A")?.amount, 3.33);
});

Deno.test("a charge with no order id is dropped, never guessed onto another order", () => {
  const m = harvestLabelCosts({
    ServiceFeeEventList: [svc("", "Shipping Services", -5.55), svc("ORDER-A", "Shipping Services", -1.00)],
  });
  assertEquals(m.size, 1);
  assertEquals(m.get("ORDER-A")?.amount, 1.00);
});

// ── the double-billing guards ─────────────────────────────────────────────

Deno.test("the same label in two shapes is NOT summed -- best evidence wins", () => {
  const m = harvestLabelCosts({
    ServiceFeeEventList: [svc("ORDER-A", "Shipping Services", -6.00)],
    ShipmentEventList: [{
      AmazonOrderId: "ORDER-A",
      ShipmentItemList: [{
        ItemChargeList: [{ ChargeType: "ShippingCharge", ChargeAmount: { CurrencyAmount: -6.00, CurrencyCode: "USD" } }],
      }],
    }],
  });
  assertEquals(m.size, 1);
  assertEquals(m.get("ORDER-A")?.amount, 6.00);
  assertEquals(m.get("ORDER-A")?.source, "service_fee");
});

Deno.test("an adjustment's items are taken instead of its total, not as well as", () => {
  const m = harvestLabelCosts({
    AdjustmentEventList: [{
      AmazonOrderId: "ORDER-A",
      AdjustmentType: "ReturnPostageBilling",
      TotalAmount: { CurrencyAmount: -5.00, CurrencyCode: "USD" },
      AdjustmentItemList: [
        { TotalAmount: { CurrencyAmount: -3.00, CurrencyCode: "USD" } },
        { TotalAmount: { CurrencyAmount: -2.00, CurrencyCode: "USD" } },
      ],
    }],
  });
  assertEquals(m.get("ORDER-A")?.amount, 5.00);
});

Deno.test("an adjustment with no itemisation falls back to its total", () => {
  const m = harvestLabelCosts({
    AdjustmentEventList: [{
      AmazonOrderId: "ORDER-A",
      AdjustmentType: "ReturnPostageBilling",
      TotalAmount: { CurrencyAmount: -4.25, CurrencyCode: "USD" },
    }],
  });
  assertEquals(m.get("ORDER-A")?.amount, 4.25);
});

// ── the shapes that must stay out ─────────────────────────────────────────

Deno.test("a POSITIVE ShippingCharge is the customer paying, not a label cost", () => {
  const m = harvestLabelCosts({
    ShipmentEventList: [{
      AmazonOrderId: "ORDER-A",
      ShipmentItemList: [{
        ItemChargeList: [{ ChargeType: "ShippingCharge", ChargeAmount: { CurrencyAmount: 4.99, CurrencyCode: "USD" } }],
      }],
    }],
  });
  assertEquals(m.size, 0);
});

Deno.test("an FBA order's fees are not mistaken for a label", () => {
  const m = harvestLabelCosts({
    ShipmentEventList: [{
      AmazonOrderId: "ORDER-A",
      ShipmentItemList: [{
        ItemChargeList: [{ ChargeType: "Principal", ChargeAmount: { CurrencyAmount: 36.00, CurrencyCode: "USD" } }],
        ItemFeeList: [
          { FeeType: "Commission", FeeAmount: { CurrencyAmount: -5.40, CurrencyCode: "USD" } },
          { FeeType: "FBAPerUnitFulfillmentFee", FeeAmount: { CurrencyAmount: -8.01, CurrencyCode: "USD" } },
        ],
      }],
    }],
    ServiceFeeEventList: [{
      AmazonOrderId: "ORDER-B",
      FeeReason: "Subscription",
      FeeList: [{ FeeType: "Subscription", FeeAmount: { CurrencyAmount: -17.60, CurrencyCode: "USD" } }],
    }],
  });
  assertEquals(m.size, 0);
});

Deno.test("an empty or junk payload yields nothing rather than throwing", () => {
  assertEquals(harvestLabelCosts({}).size, 0);
  assertEquals(harvestLabelCosts(null).size, 0);
  assertEquals(harvestLabelCosts({ ServiceFeeEventList: null }).size, 0);
  assertEquals(harvestLabelCosts({ ServiceFeeEventList: [{}] }).size, 0);
});

Deno.test("a zero amount is not written as a resolved label", () => {
  const m = harvestLabelCosts({ ServiceFeeEventList: [svc("ORDER-A", "Shipping Services", 0)] });
  assertEquals(m.size, 0);
});

// ── currency ──────────────────────────────────────────────────────────────

Deno.test("Amazon's own currency is reported back, never assumed USD", () => {
  // shipping_label_fee is a USD column, so the caller must convert. Losing the
  // currency here is how a MXN label gets stored as if it were dollars.
  const m = harvestLabelCosts({
    ServiceFeeEventList: [{
      AmazonOrderId: "ORDER-MX",
      FeeReason: "Shipping Services",
      FeeList: [{ FeeType: "Shipping", FeeAmount: { CurrencyAmount: -120.00, CurrencyCode: "MXN" } }],
    }],
  });
  assertEquals(m.get("ORDER-MX")?.currency, "MXN");
});
