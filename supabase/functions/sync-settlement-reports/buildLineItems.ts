// Turns the parsed rows of ONE settlement report into the rows we store.
//
// WHY THIS IS ITS OWN MODULE
//
// Two callers now need it: the normal discovery sync (processReport) and the
// targeted re-fetch of a single already-parsed report (refetchReport, added
// 2026-11-23 to repair the foreign reports whose dates the old date parser
// could not read). Those two paths differ only in how they come by the report
// -- discovery gets it from getReports, re-fetch reads the document id we
// already stored -- and are identical from the parsed TSV onwards.
//
// Keeping that shared tail in one place is deliberate. This repo has paid for
// the alternative more than once: the web and Excel P&L reports drifted apart
// because each grew its own copy of the category list, and the COG average
// currently has four implementations that must be kept in step by hand. A second copy of the line-item mapping would be the same mistake, and
// would show up as a re-fetched report that disagrees with a freshly synced
// one for no visible reason.
//
// It is also the only way to test any of this without a network or a database:
// the function is pure, so a synthetic report goes in and the exact payload we
// would write comes out.

import {
  mapSettlementRow,
  parseAmount,
  parsePostedDate,
  SettlementRow,
} from '../_shared/settlement-mapper.ts';

export type SettlementHeader = {
  settlementId?: string;
  settlementStart?: string;
  settlementEnd?: string;
  depositDate?: string;
  totalAmount: number;
  currency?: string;
};

/**
 * One distinct (transaction-type, amount-type, amount-description) triple that
 * `mapSettlementRow` did not recognise, with how many rows carried it and how
 * much money they moved. This is the whole diagnostic: a rule cannot be written
 * against a guess about Amazon's field values, and a settlement document is a
 * one-shot, expiring chance to look at them.
 */
export type UnmappedShape = {
  transaction_type: string;
  amount_type: string;
  amount_description: string;
  rows: number;
  amount: number;
};

/** Money rounded to cents, so accumulating floats cannot invent 79.99000000000001. */
function cents(n: number): number {
  return Math.round(n * 100) / 100;
}

/** The report's own summary row: carries the settlement total, maps to nothing. */
function isSummaryRow(r: SettlementRow): boolean {
  return Boolean(r['settlement-id'] && r['total-amount'] && !r['transaction-type']);
}

export type BuiltReport = SettlementHeader & {
  items: Record<string, unknown>[];
  /** Line items whose posted_date parsed. */
  postedDatesFilled: number;
  /**
   * Line items stored with a NULL posted_date. The monthly aggregate skips
   * these, so a non-zero count on a re-fetch means the date format in that
   * marketplace's file is still unreadable and the re-fetch did not achieve
   * what it was run for. This is the number that makes a re-fetch
   * self-verifying instead of merely "successful".
   */
  postedDatesNull: number;
  /**
   * Rows that carried money but matched no rule, so they were NOT stored.
   *
   * This is the count that was missing. `settlement_line_items` declares 24
   * categories and has only ever held 16 -- storage, long-term storage,
   * removal, disposal and inbound fees, subscription fees, fixed closing fees
   * and the adjustment catch-all never appeared once. Measured 2026-12-03 over
   * the 216 USD settlements deposited 2026-03-11..11-30, the stored lines sum
   * to ~4.75% MORE than the deposits those same settlements actually paid out,
   * because the charges that pull the total down were dropped here silently.
   *
   * The mapper already has rules for all eight, so the rules are not the bug:
   * the rows never reach them. A non-zero count here means this report is
   * still losing money lines, and `unmappedShapes` says exactly what to match.
   */
  unmappedRows: number;
  /** Net money on those dropped rows -- the size of what the report is losing. */
  unmappedAmount: number;
  /**
   * The distinct shapes behind `unmappedRows`, costliest first, capped at 50.
   * Reported faithfully and NOT judged here: a Transfer row is the deposit
   * itself and maps to nothing on purpose, so the triple identifies it and the
   * analysis decides. Judging inside this function would hide the one case we
   * are trying to see.
   */
  unmappedShapes: UnmappedShape[];
  /**
   * Rows that mapped but were dropped for a zero amount. Benign -- they carry
   * no money and cannot explain a gap -- but kept separate from unmappedRows,
   * because conflating a harmless drop with the defect makes both invisible.
   */
  mappedZeroAmountRows: number;
};

/**
 * The first non-blank row of a settlement report is a summary row carrying the
 * settlement id, its period, the deposit date, the total and the currency.
 * Every later row is a transaction line.
 */
export function readSettlementHeader(rows: SettlementRow[]): SettlementHeader {
  for (const r of rows) {
    if (r['settlement-id'] && r['settlement-start-date'] && r['total-amount']) {
      return {
        settlementId: r['settlement-id'],
        settlementStart: parsePostedDate({ 'posted-date': r['settlement-start-date'] }) || undefined,
        settlementEnd: parsePostedDate({ 'posted-date': r['settlement-end-date'] }) || undefined,
        depositDate: parsePostedDate({ 'posted-date': r['deposit-date'] }) || undefined,
        totalAmount: parseAmount(r['total-amount']),
        currency: r['currency'],
      };
    }
  }
  return { totalAmount: 0 };
}

export function buildLineItems(
  rows: SettlementRow[],
  opts: { userId: string; reportRowId: string; amazonReportId: string },
): BuiltReport {
  const header = readSettlementHeader(rows);

  const items: Record<string, unknown>[] = [];
  let postedDatesFilled = 0;
  let postedDatesNull = 0;
  let unmappedRows = 0;
  let unmappedAmount = 0;
  let mappedZeroAmountRows = 0;
  const shapes = new Map<string, UnmappedShape>();

  for (const r of rows) {
    const mapped = mapSettlementRow(r);
    if (!mapped) {
      // Record what was lost, instead of dropping it without trace.
      // The summary row legitimately maps to nothing, and a row with no money
      // cannot explain a shortfall -- counting either would bury the signal.
      if (isSummaryRow(r)) continue;
      const lost = parseAmount(r.amount);
      if (!lost) continue;
      unmappedRows++;
      unmappedAmount = cents(unmappedAmount + lost);
      const tt = r['transaction-type'] || '';
      const at = r['amount-type'] || '';
      const ad = r['amount-description'] || '';
      // JSON, not a delimiter: no field value can collide with it, and unlike a
      // control character it leaves the source reviewable as text.
      const key = JSON.stringify([tt, at, ad]);
      const seen = shapes.get(key);
      if (seen) {
        seen.rows++;
        seen.amount = cents(seen.amount + lost);
      } else if (shapes.size < 200) {
        shapes.set(key, {
          transaction_type: tt,
          amount_type: at,
          amount_description: ad,
          rows: 1,
          amount: cents(lost),
        });
      }
      continue;
    }
    if (!mapped.amount) {
      mappedZeroAmountRows++;
      continue;
    }
    const postedDate = parsePostedDate(r);
    if (postedDate) postedDatesFilled++;
    else postedDatesNull++;
    items.push({
      user_id: opts.userId,
      settlement_report_id: opts.reportRowId,
      amazon_report_id: opts.amazonReportId,
      posted_date: postedDate,
      transaction_type: r['transaction-type'] || null,
      order_id: r['order-id'] || null,
      shipment_id: r['shipment-id'] || null,
      marketplace_name: r['marketplace-name'] || null,
      amount_type: r['amount-type'] || null,
      amount_description: r['amount-description'] || null,
      amount: mapped.amount,
      fulfillment_id: r['fulfillment-id'] || null,
      sku: r['sku'] || null,
      asin: null,
      quantity_purchased: r['quantity-purchased'] ? parseInt(r['quantity-purchased']) : null,
      category: mapped.category,
    });
  }

  const unmappedShapes = [...shapes.values()]
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount))
    .slice(0, 50);

  return {
    ...header,
    items,
    postedDatesFilled,
    postedDatesNull,
    unmappedRows,
    unmappedAmount,
    unmappedShapes,
    mappedZeroAmountRows,
  };
}
