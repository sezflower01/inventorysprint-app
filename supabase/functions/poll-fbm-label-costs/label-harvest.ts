/**
 * Harvest EVERY Buy Shipping label charge out of one Financial Events payload,
 * keyed by order id.
 *
 * ── WHY THIS EXISTS (2026-12-05) ──────────────────────────────────────────
 *
 * The per-order resolver chain in index.ts works perfectly on the orders it is
 * allowed to see: every candidate it picked up had its label cost resolved.
 * The defect was never the lookup -- it was the candidate query, which filters
 * `fulfillment_channel = 'MFN'`. Measured against Amazon's own Unified
 * Transaction report for Mar-Nov 2026: of the orders Amazon actually billed a
 * shipping label on, only about 40% carry 'MFN'; the rest have
 * `fulfillment_channel` NULL, so the poller could never even consider them.
 * Every one of those orders DOES exist in sales_orders -- they are not missing
 * rows, they are invisible rows. Result: the app recorded roughly half of the
 * label cost Amazon billed, which understates expense and overstates profit.
 *
 * `tryFinancesByRange` already paged /finances/v0/financialEvents and already
 * had every order's label charge in its hands on each page -- then threw all
 * of them away except the single order it had been asked about, and did that
 * again from scratch for the next order. So the same quota that resolves ONE
 * order can resolve every order in the window.
 *
 * This harvester inverts that: give it a page of events, get back a map of
 * order id -> label cost. It needs no `fulfillment_channel`, so it is immune
 * to the root cause rather than working around it.
 *
 * ── WHY SOURCES ARE RANKED, NOT SUMMED ────────────────────────────────────
 *
 * The same label can surface as a ServiceFee event ("Shipping Services"), as
 * an Adjustment, or as a NEGATIVE ShippingCharge inside a shipment item.
 * Summing across those shapes would double-bill any order Amazon reports in
 * two of them. So amounts are summed WITHIN a shape (one order legitimately
 * has several shipments) and the highest-priority shape wins between them.
 *
 * ── WHY MATCHING IGNORES SEPARATORS ───────────────────────────────────────
 *
 * Amazon has sent this reason as "ShippingServices", "Shipping Services" and
 * "SHIPPING_SERVICES". A substring test for "shippingservice" matches only the
 * first. Strip spaces, underscores and hyphens first and all three match --
 * this is exactly the bug that left the P&L's own label field empty while the
 * poller's own copy of the matcher (which did normalise) worked fine.
 */

/** Shapes a label charge can arrive in, best evidence first. */
export type LabelSource = "service_fee" | "adjustment" | "shipment_charge";

const SOURCE_PRIORITY: Record<LabelSource, number> = {
  service_fee: 3,
  adjustment: 2,
  shipment_charge: 1,
};

export interface HarvestedLabel {
  amount: number;
  currency: string;
  source: LabelSource;
}

/** Separator-insensitive test for "this is a shipping label charge". */
export function isLabelReason(value: unknown): boolean {
  const v = String(value ?? "").toLowerCase().replace(/[\s_-]+/g, "");
  if (!v) return false;
  return (
    v.includes("shippingservice") ||
    v.includes("shippinglabel") ||
    v.includes("buyshipping") ||
    v.includes("postage")
  );
}

/**
 * A shipping CHARGEBACK is Amazon billing back an overage on a label it
 * already charged for. It is a separate P&L line and must never be folded
 * into the label cost, or the same shipment is paid for twice.
 */
function isChargeback(feeType: unknown): boolean {
  return /shippingchargeback/i.test(String(feeType ?? ""));
}

function amountOf(node: any): { value: number; currency: string } | null {
  const a = node?.FeeAmount || node?.ChargeAmount || node?.TotalAmount ||
    node?.AdjustmentAmount || node?.Amount || {};
  const raw = Number(a?.CurrencyAmount ?? NaN);
  if (!Number.isFinite(raw) || raw === 0) return null;
  return { value: Math.abs(raw), currency: String(a?.CurrencyCode || "USD").toUpperCase() };
}

/**
 * @param events a FinancialEvents payload (one page)
 * @returns order id -> the label cost Amazon billed on it, in Amazon's own
 *          currency. Callers MUST convert to USD before writing, because
 *          `sales_orders.shipping_label_fee` is a USD column.
 */
export function harvestLabelCosts(events: any): Map<string, HarvestedLabel> {
  // order id -> shape -> running total
  const byOrder = new Map<string, Map<LabelSource, { amount: number; currency: string }>>();

  const add = (
    orderId: unknown,
    source: LabelSource,
    amt: { value: number; currency: string } | null,
  ) => {
    const id = String(orderId ?? "").trim();
    // An unattributed label charge cannot be written to an order, and guessing
    // which order it belongs to is how money lands on the wrong row.
    if (!id || !amt) return;
    let shapes = byOrder.get(id);
    if (!shapes) { shapes = new Map(); byOrder.set(id, shapes); }
    const cur = shapes.get(source);
    if (cur) { cur.amount = Math.round((cur.amount + amt.value) * 100) / 100; }
    else { shapes.set(source, { amount: amt.value, currency: amt.currency }); }
  };

  for (const event of events?.ServiceFeeEventList ?? []) {
    const eventIsLabel = isLabelReason(event?.FeeReason);
    for (const fee of event?.FeeList ?? event?.FeeComponentList ?? event?.ChargeComponentList ?? []) {
      const feeType = fee?.FeeType || fee?.ChargeType || fee?.Type || "";
      if (isChargeback(feeType)) continue;
      // Either the event as a whole is a label event, or this individual fee
      // names itself one. Both shapes are live.
      if (!eventIsLabel && !isLabelReason(`${feeType} ${event?.FeeDescription ?? ""}`)) continue;
      add(event?.AmazonOrderId, "service_fee", amountOf(fee));
    }
  }

  for (const event of events?.AdjustmentEventList ?? []) {
    const reason = event?.AdjustmentType || event?.Reason || event?.Description || "";
    if (!isLabelReason(reason)) continue;
    const items = event?.AdjustmentItemList ?? [];
    // Prefer the itemised amounts when present; the event total is the sum of
    // them, so taking both would double the order.
    if (items.length > 0) {
      for (const item of items) add(event?.AmazonOrderId, "adjustment", amountOf(item));
    } else {
      add(event?.AmazonOrderId, "adjustment", amountOf(event));
    }
  }

  for (const event of events?.ShipmentEventList ?? []) {
    for (const item of event?.ShipmentItemList ?? []) {
      for (const charge of item?.ItemChargeList ?? []) {
        // A POSITIVE ShippingCharge is the customer paying for shipping. Only
        // a negative one is Amazon billing the seller for the label.
        if (String(charge?.ChargeType || "") !== "ShippingCharge") continue;
        const raw = Number(charge?.ChargeAmount?.CurrencyAmount ?? 0);
        if (!(raw < 0)) continue;
        add(event?.AmazonOrderId, "shipment_charge", amountOf(charge));
      }
      for (const fee of item?.ItemFeeList ?? []) {
        const feeType = fee?.FeeType || fee?.ChargeType || "";
        if (isChargeback(feeType) || !isLabelReason(feeType)) continue;
        add(event?.AmazonOrderId, "shipment_charge", amountOf(fee));
      }
    }
  }

  const out = new Map<string, HarvestedLabel>();
  for (const [orderId, shapes] of byOrder) {
    let best: HarvestedLabel | null = null;
    for (const [source, v] of shapes) {
      if (!best || SOURCE_PRIORITY[source] > SOURCE_PRIORITY[best.source]) {
        best = { amount: v.amount, currency: v.currency, source };
      }
    }
    if (best && best.amount > 0) out.set(orderId, best);
  }
  return out;
}
