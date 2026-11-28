// FLOOR-BLOCKED PROFIT RAISE
//
// THE STATE THIS EXISTS FOR. The competitive target sits BELOW the user's min
// floor, so we cannot compete down, and we do not own the Buy Box. index.ts's
// GLOBAL RAISE GUARD then switches off every raise path and hands over to the
// undercut logic, which clamps to the floor on its first line. The engine
// decides to move down, is forbidden from moving down, and has already
// disabled moving up. Net effect: a permanent hold at exactly the floor.
//
// Reported 2026-11-28 on B0765V7YQF. Price $66.34 = min floor $66.34; Buy Box
// $64.09 held by another FBA seller; next FBA competitor $75.99. Identical
// guard sets logged at 06:11, 06:21 and 07:04 -- a frozen loop, the same shape
// as the suppressed-BB anchor hold that produced 10,048 frozen actions in a
// week.
//
// ONE PREMISE, THREE RAILS. Each of the three things pinning that price
// assumes the Buy Box is reachable:
//
//   1. above_bb_not_owner_no_raise -- "you are above the BB, correct it
//      downward". But the FLOOR is above the BB, so the gap is not an error to
//      correct; it is the floor.
//   2. maxRaiseAboveBuyboxPercent -- a contention guard, stopping us pricing
//      out of Buy Box reach. On MOMENTUM_SMART it is 1.5%, which here means
//      $64.09 x 1.015 = $65.05: BELOW the $66.34 floor. Applied naively it
//      clamps the raise straight back to the floor and the fix does nothing.
//      This is why bypassing rail 1 alone was not enough.
//   3. matchExactly -- "anchor to BB / lowest FBA exactly". Also unreachable:
//      the anchor is below the floor.
//
// All three are correct whenever the Buy Box can be won, and none of them can
// be satisfied when it cannot. So this path is exempt from all three, and ONLY
// in the narrow case where the floor provably puts the anchor out of reach.
// index.ts tags every override in guardsApplied so it shows up in the log
// rather than happening silently.
//
// WHY IT JUMPS RATHER THAN STEPS. Smart Raise creeps by min($0.20, 25% of gap)
// because a raise can cost you the Buy Box, so the step is a probe. Here there
// is no Buy Box to lose -- we neither own it nor can take it -- so the probe
// protects nothing. At $0.20 a run a $9.65 gap takes roughly eight hours to
// close, and every sale in between is underpriced for no gain.
//
// WHY ONE CENT UNDER THE NEXT OFFER. Ladder rank decides who sells when the
// Buy Box holder goes out of stock. One cent under the next FBA offer holds the
// rank we already have, so the position does not change and only the margin
// does. That is also the cap -- we never cross a competitor -- and maxPrice
// still applies on top.
//
// Pure and dependency-free so it is testable on its own, same as _recovery.ts
// and _presets.ts. The decision is the part worth pinning; the plumbing in
// index.ts is not.

export type FloorBlockedInput = {
  currentPrice: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  buyboxPrice: number | null;
  lowestFbaPrice: number | null;
  lowestOverallPrice: number | null;
  isBuyboxOwner: boolean;
  /** The FBM ladder owns its own case; do not reach across lanes. */
  hasLowerFbmCompetitor: boolean;
  /** The next eligible competitor ABOVE us. */
  lowestEligibleCompetitorPrice: number | null;
};

export type FloorBlockedDecision = {
  /** One cent under the next competitor, after maxPrice. */
  target: number;
  /** The competitor we priced under. */
  above: number;
  /** What we would have undercut, and cannot. */
  downTarget: number;
};

/** Why no raise was proposed. Returned so a caller can log the abstention. */
export type FloorBlockedSkip =
  | 'no_price_or_floor'
  | 'is_buybox_owner'
  | 'lower_fbm_competitor'
  | 'not_pinned_at_floor'
  | 'down_target_still_reachable'
  | 'nothing_above'
  | 'target_not_above_current';

export function evaluateFloorBlockedRaise(
  i: FloorBlockedInput,
): { decision: FloorBlockedDecision } | { skip: FloorBlockedSkip } {
  if (!i.currentPrice || !i.minPrice) return { skip: 'no_price_or_floor' };
  if (i.isBuyboxOwner) return { skip: 'is_buybox_owner' };
  if (i.hasLowerFbmCompetitor) return { skip: 'lower_fbm_competitor' };

  // Must actually be pinned at the floor, not merely near it.
  if (i.currentPrice > i.minPrice + 0.01) return { skip: 'not_pinned_at_floor' };

  // The thing we would undercut has to be genuinely out of reach. If it sits at
  // or above the floor we CAN still compete down, and the normal competitive
  // logic must keep that job -- this path must never pre-empt a legal undercut.
  const downTarget = i.buyboxPrice ?? i.lowestFbaPrice ?? i.lowestOverallPrice ?? null;
  if (downTarget == null || downTarget >= i.minPrice - 0.005) {
    return { skip: 'down_target_still_reachable' };
  }

  // And there has to be somewhere above us worth moving to.
  const above = i.lowestEligibleCompetitorPrice;
  if (above == null || above <= i.currentPrice + 0.02) return { skip: 'nothing_above' };

  let target = Math.round((above - 0.01) * 100) / 100;
  if (i.maxPrice && target > i.maxPrice) target = i.maxPrice;
  if (target <= i.currentPrice + 0.005) return { skip: 'target_not_above_current' };

  return { decision: { target, above, downTarget } };
}
