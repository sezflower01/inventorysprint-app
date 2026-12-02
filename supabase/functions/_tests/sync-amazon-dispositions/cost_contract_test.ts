// Locks the inventory.cost contract rule.
//
// Run: deno test supabase/functions/_tests/sync-amazon-dispositions/cost_contract_test.ts
//
// Each case is a shape that was actually present in live inventory when the
// rule was derived. The lot-total cases are the ones that inflated a tax
// figure by ~25x, so they are the reason this file exists.

import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { inventoryCostIsPerUnit } from "../../sync-amazon-dispositions/cost-contract.ts";

Deno.test("a manual cost is per-unit, lot size notwithstanding", () => {
  assertEquals(inventoryCostIsPerUnit({ units: 100, unit_cost_manual: true }), true);
  assertEquals(inventoryCostIsPerUnit({ units: 1, unit_cost_manual: true }), true);
});

Deno.test("a single unit cannot be a lot total", () => {
  assertEquals(inventoryCostIsPerUnit({ units: 1, unit_cost_manual: false }), true);
  assertEquals(inventoryCostIsPerUnit({ units: 0, unit_cost_manual: false }), true);
  assertEquals(inventoryCostIsPerUnit({ units: null, unit_cost_manual: false }), true);
});

Deno.test("an auto cost on a multi-unit lot is AMBIGUOUS and must be declined", () => {
  // The bucket holding both populations: 136 per-unit vs 82 lot totals, with
  // nothing on the row to tell them apart. Declining is the only safe answer.
  assertEquals(inventoryCostIsPerUnit({ units: 100, unit_cost_manual: false }), false);
  assertEquals(inventoryCostIsPerUnit({ units: 2, unit_cost_manual: false }), false);
  assertEquals(inventoryCostIsPerUnit({ units: 30, unit_cost_manual: false }), false);
});

Deno.test("a missing or null manual flag is not a manual cost", () => {
  // Postgres hands back null for a never-set boolean. `!== true` matters:
  // a truthy-test on null would be false anyway, but on the string "false"
  // it would wrongly pass, and supabase-js has handed back strings before.
  assertEquals(inventoryCostIsPerUnit({ units: 50, unit_cost_manual: null }), false);
  assertEquals(inventoryCostIsPerUnit({ units: 50 }), false);
  assertEquals(
    inventoryCostIsPerUnit({ units: 50, unit_cost_manual: "false" as unknown as boolean }),
    false,
  );
});

Deno.test("a truthy non-boolean manual flag does not count as manual", () => {
  // Guards the === true check against a future loosening to `if (manual)`.
  assertEquals(
    inventoryCostIsPerUnit({ units: 50, unit_cost_manual: 1 as unknown as boolean }),
    false,
  );
});

Deno.test("no row at all is not a per-unit cost", () => {
  assertEquals(inventoryCostIsPerUnit(null), false);
  assertEquals(inventoryCostIsPerUnit(undefined), false);
});
