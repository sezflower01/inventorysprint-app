/**
 * Is inventory.cost safe to read as a PER-UNIT cost on this row?
 *
 * inventory.cost carries two different meanings and the row does not say
 * which: on some rows it is the cost of one unit, on others the total paid
 * for a whole lot. Reading it raw books a cheap item at up to 100x its real
 * cost, because the multiplier is the lot quantity.
 *
 * Measured against sales_orders.unit_cost on 2026-12-01, across every SKU of
 * one live account that had both a cost and a sale:
 *
 *   unit_cost_manual   units   SKUs   cost==sold   cost/units==sold   cost>1.5x
 *   true               >1       107          43                  0           1
 *   true               <=1      661         468                  0           8
 *   false              >1       308         136                 82         106
 *   false              <=1      854         686                  0          15
 *
 * The third row is the whole problem: BOTH populations live in that bucket --
 * 136 SKUs where cost is already per-unit and 82 where it is a lot total --
 * so no rule reading only the inventory row can separate them. Dividing by
 * units is exactly as wrong as not dividing, just for the other 136. That is
 * why this returns false there instead of picking a side.
 *
 * The two safe cases:
 *   - unit_cost_manual: someone typed a unit cost. 0 of 107 divided cleanly.
 *   - units <= 1: there is no lot, so there is no total to confuse it with.
 *
 * ⚠️ Do NOT "simplify" this to `Number(row.cost) > 0`. That is the bug it
 * exists to prevent, and it fails silently -- no error, no warning, just an
 * inventory-loss figure that goes on a tax return roughly 25x too high.
 */
export function inventoryCostIsPerUnit(
  row: { units?: number | null; unit_cost_manual?: boolean | null } | null | undefined,
): boolean {
  if (!row) return false;
  if (row.unit_cost_manual === true) return true;
  return Number(row.units ?? 0) <= 1;
}
