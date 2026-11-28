// Tests for the FLOOR-BLOCKED PROFIT RAISE decision.
//
// Run: deno test --allow-read \
//   supabase/functions/_tests/repricer-ai-evaluate/floor_blocked_raise_test.ts
//
// The first test is the reported case, verbatim. The rest are the ways this
// path could do harm if its conditions were loose, because it deliberately
// overrides three safety rails and must therefore be narrow:
//
//   still able to undercut   must NOT fire -- competing down is the better move
//   not pinned at the floor  must NOT fire -- the hold is then a real decision
//   Buy Box owner            must NOT fire -- a different strategy owns that
//   lower FBM competitor     must NOT fire -- the FBM ladder owns its own case
//
// A false negative here costs margin. A false positive prices us out of a Buy
// Box we could have won, which is worse, so every guard gets its own case.

import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import {
  evaluateFloorBlockedRaise,
  type FloorBlockedInput,
} from '../../repricer-ai-evaluate/_floorBlockedRaise.ts';

/** The reported ASIN B0765V7YQF, 2026-11-28. */
function pedu(overrides: Partial<FloorBlockedInput> = {}): FloorBlockedInput {
  return {
    currentPrice: 66.34,
    minPrice: 66.34,
    maxPrice: 144.03,
    buyboxPrice: 64.09,
    lowestFbaPrice: 64.09,
    lowestOverallPrice: 64.09,
    isBuyboxOwner: false,
    hasLowerFbmCompetitor: false,
    lowestEligibleCompetitorPrice: 75.99,
    ...overrides,
  };
}

Deno.test('the reported case raises to one cent under the next FBA offer', () => {
  const r = evaluateFloorBlockedRaise(pedu());
  if (!('decision' in r)) throw new Error(`expected a decision, got skip=${r.skip}`);
  assertEquals(r.decision.target, 75.98);
  assertEquals(r.decision.above, 75.99);
  assertEquals(r.decision.downTarget, 64.09);
  // $9.64/unit, at the same rank in the ladder.
  assertEquals(Number((r.decision.target - 66.34).toFixed(2)), 9.64);
});

Deno.test('it does NOT fire while we can still compete down', () => {
  // Buy Box at or above the floor: undercutting is legal, so the normal
  // competitive logic must keep the job. This is the important false-positive
  // case -- firing here would price us out of a Buy Box we could have won.
  for (const bb of [66.34, 66.35, 70.0, 80.0]) {
    const r = evaluateFloorBlockedRaise(pedu({ buyboxPrice: bb, lowestFbaPrice: bb, lowestOverallPrice: bb }));
    assertEquals('skip' in r, true, `should not fire with BB $${bb}`);
    if ('skip' in r) assertEquals(r.skip, 'down_target_still_reachable');
  }
});

Deno.test('it does NOT fire when the price is above the floor', () => {
  // Priced above its own floor, so sitting there is a real decision by the
  // normal logic, not the frozen state this path exists to break.
  const r = evaluateFloorBlockedRaise(pedu({ currentPrice: 70.0 }));
  assertEquals('skip' in r, true);
  if ('skip' in r) assertEquals(r.skip, 'not_pinned_at_floor');
});

Deno.test('it does NOT fire for the Buy Box owner', () => {
  const r = evaluateFloorBlockedRaise(pedu({ isBuyboxOwner: true }));
  assertEquals('skip' in r, true);
  if ('skip' in r) assertEquals(r.skip, 'is_buybox_owner');
});

Deno.test('it does NOT reach across into the FBM lane', () => {
  const r = evaluateFloorBlockedRaise(pedu({ hasLowerFbmCompetitor: true }));
  assertEquals('skip' in r, true);
  if ('skip' in r) assertEquals(r.skip, 'lower_fbm_competitor');
});

Deno.test('it does NOT fire with nothing above us, or nothing worth moving to', () => {
  assertEquals('skip' in evaluateFloorBlockedRaise(pedu({ lowestEligibleCompetitorPrice: null })), true);
  // Two cents of headroom is not worth a price change.
  const tiny = evaluateFloorBlockedRaise(pedu({ lowestEligibleCompetitorPrice: 66.36 }));
  assertEquals('skip' in tiny, true);
  if ('skip' in tiny) assertEquals(tiny.skip, 'nothing_above');
});

Deno.test('maxPrice caps the raise', () => {
  const r = evaluateFloorBlockedRaise(pedu({ maxPrice: 70.0 }));
  if (!('decision' in r)) throw new Error(`expected a decision, got skip=${r.skip}`);
  assertEquals(r.decision.target, 70.0);
});

Deno.test('a maxPrice at or below the floor abstains rather than moving backwards', () => {
  // A ceiling under the floor is a misconfiguration. It must produce no action,
  // never a "raise" that is actually a cut.
  const r = evaluateFloorBlockedRaise(pedu({ maxPrice: 66.34 }));
  assertEquals('skip' in r, true);
  if ('skip' in r) assertEquals(r.skip, 'target_not_above_current');
});

Deno.test('a missing floor abstains — this path is defined by the floor', () => {
  assertEquals('skip' in evaluateFloorBlockedRaise(pedu({ minPrice: null })), true);
  assertEquals('skip' in evaluateFloorBlockedRaise(pedu({ currentPrice: null })), true);
});

Deno.test('it falls back through BB → lowest FBA → lowest overall for the down-target', () => {
  // A suppressed Buy Box still leaves a lane below the floor, and the hold is
  // just as frozen.
  const noBb = evaluateFloorBlockedRaise(pedu({ buyboxPrice: null }));
  if (!('decision' in noBb)) throw new Error(`expected a decision, got skip=${noBb.skip}`);
  assertEquals(noBb.decision.downTarget, 64.09);

  const onlyOverall = evaluateFloorBlockedRaise(pedu({ buyboxPrice: null, lowestFbaPrice: null }));
  if (!('decision' in onlyOverall)) throw new Error(`expected a decision, got skip=${onlyOverall.skip}`);
  assertEquals(onlyOverall.decision.downTarget, 64.09);

  // No lane at all: nothing establishes that the floor is what is blocking us.
  const nothing = evaluateFloorBlockedRaise(
    pedu({ buyboxPrice: null, lowestFbaPrice: null, lowestOverallPrice: null }),
  );
  assertEquals('skip' in nothing, true);
  if ('skip' in nothing) assertEquals(nothing.skip, 'down_target_still_reachable');
});

Deno.test('the target never crosses the competitor it prices under', () => {
  // Rank is the whole point: crossing would change position, not just margin.
  for (const above of [66.5, 70, 75.99, 100, 144.03]) {
    const r = evaluateFloorBlockedRaise(pedu({ lowestEligibleCompetitorPrice: above }));
    if ('decision' in r) {
      assertEquals(r.decision.target < above, true, `target ${r.decision.target} must stay under ${above}`);
    }
  }
});
