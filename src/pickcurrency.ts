import type { DraftPick, LeagueState } from "./types.ts";
import { fmt } from "./validate.ts";

/**
 * Pick swaps / protections as currency (0.26.0).
 *
 * Until now the generator could only attach whole held picks as
 * compensation — a clean first is a coarse denomination, and fairness
 * gaps smaller than a first had no instrument. Real deals use swap
 * rights (beneficiary may exchange its own pick for the grantor's if
 * the grantor's lands better) and protected firsts (conveys only
 * outside the top N, usually rolling to a later year with lighter
 * protection). This module prices both from a labelled slot
 * distribution instead of flat factors:
 *
 * - Expected slot from standings win% where modelled (worse record =
 *   earlier pick; lottery smoothing keeps the worst team near slot 3,
 *   not slot 1), else the payroll-percentile proxy valuePick uses.
 * - Slot uncertainty is a discretized normal, sigma ~6.5 slots —
 *   a heuristic, not a fitted lottery model. Team quality next year
 *   is the dominant unknown and no distribution here knows it.
 * - Swap value = E[max(0, curve(grantor slot) - curve(own slot))]
 *   over independent slot draws. A swap on a projected-playoff
 *   team's pick granted to a projected-lottery team is near-worthless
 *   and prices that way; the reverse is real money.
 * - Protected-pick value = E[curve(slot) if it conveys] plus a
 *   rollover residual when it does not (the pick usually rolls a
 *   year with lighter protection, so non-conveyance is deferral,
 *   not extinction).
 *
 * Created rights (PickMovement.createdRight) are how a trade grants
 * a NEW swap/protection on the grantor's own future pick rather than
 * moving an existing inventory pick. Stepien treatment lives in
 * validate.ts: granting a swap leaves the grantor holding a first
 * that year (the worse of the two), so it cannot strand consecutive
 * drafts; conveying a protected first removes the grantor's held
 * first that year (conservative — if the pick does not convey the
 * grantor drafts, but the rule is tested on the commitment).
 */

export const PICK_CURRENCY_CONSTANTS = {
  /** Slot-distribution spread (slots, 1-sigma). Labelled heuristic. */
  slotSigma: 5,
  /** Swap realization share: raw option value overstates what swap
   *  rights fetch (encumbrance, counterparty control of the slot,
   *  thin market) — identical-team swaps priced near a clean first
   *  at full option value, which no front office pays. */
  swapRealizationShare: 0.65,
  /** Value retained when a protected pick does not convey and rolls
   *  to a later year with lighter protection, as a share of the
   *  conditional curve value in the protected tail. */
  rolloverResidualShare: 0.55,
  /** Per-draft discount, matching valuePick's pickDiscountPerYearOut. */
  discountPerYearOut: 0.92,
  /** Protection bands the generator offers as denominations. */
  protectionBands: [4, 10, 14],
} as const;

/** Expected first-round slot (1-30) for a team's own pick.
 *  Standings first: win% percentile mapped with lottery smoothing
 *  (worst team ~3, best ~29). Payroll percentile fallback, labelled
 *  by the caller. Null when neither is modelled. */
export function expectedSlotForTeam(
  state: LeagueState,
  teamId: string | undefined,
): { slot: number; source: "standings" | "payroll-proxy" } | null {
  if (!teamId) return null;
  const team = state.teams.find((t) => t.id === teamId);
  if (!team || state.teams.length < 2) return null;
  const withStandings = state.teams.filter(
    (t) => t.standings && t.standings.wins + t.standings.losses > 0,
  );
  if (team.standings && withStandings.length >= 20) {
    const winPct = (t: (typeof withStandings)[number]) =>
      t.standings!.wins / (t.standings!.wins + t.standings!.losses);
    const worse = withStandings.filter((t) => winPct(t) < winPct(team)).length;
    const pctile = worse / (withStandings.length - 1); // 0 = worst
    return { slot: Math.round(3 + 26 * pctile), source: "standings" };
  }
  const below = state.teams.filter((t) => t.payroll < team.payroll).length;
  const pctile = below / (state.teams.length - 1);
  return { slot: Math.round(1 + 29 * pctile), source: "payroll-proxy" };
}

/** Discretized slot distribution over 1..30 (round 1) or 31..60. */
export function slotDistribution(
  expectedSlot: number,
  round: 1 | 2 = 1,
): { slot: number; probability: number }[] {
  const lo = round === 1 ? 1 : 31;
  const hi = round === 1 ? 30 : 60;
  const sigma = PICK_CURRENCY_CONSTANTS.slotSigma;
  const raw: { slot: number; probability: number }[] = [];
  let total = 0;
  for (let slot = lo; slot <= hi; slot += 1) {
    const p = Math.exp(-((slot - expectedSlot) ** 2) / (2 * sigma * sigma));
    raw.push({ slot, probability: p });
    total += p;
  }
  return raw.map((r) => ({ slot: r.slot, probability: r.probability / total }));
}

/** P(pick lands outside the top N) under the slot distribution —
 *  the conveyance probability of a top-N protected first. */
export function conveyanceProbability(topN: number, expectedSlot: number): number {
  return slotDistribution(expectedSlot, 1)
    .filter((r) => r.slot > topN)
    .reduce((sum, r) => sum + r.probability, 0);
}

function yearsOutDiscount(state: LeagueState, year: number): number {
  const seasonStartYear =
    Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  const yearsOut = Math.max(0, year - (seasonStartYear + 1));
  return PICK_CURRENCY_CONSTANTS.discountPerYearOut ** yearsOut;
}

export interface SwapRightValue {
  value: number;
  grantorExpectedSlot: number;
  beneficiaryExpectedSlot: number;
  slotSource: string;
  /** P(grantor pick lands better than beneficiary's own). */
  exerciseProbability: number;
  detail: string;
}

/** Price a swap right: beneficiary may take grantor's `year` pick
 *  instead of its own. `curve` is value.ts pickCurveValueDollars,
 *  passed in to keep this module cycle-free. */
export function valueSwapRight(
  state: LeagueState,
  grantorTeamId: string,
  beneficiaryTeamId: string,
  year: number,
  curve: (slot: number) => number,
  round: 1 | 2 = 1,
): SwapRightValue {
  const g = expectedSlotForTeam(state, grantorTeamId);
  const b = expectedSlotForTeam(state, beneficiaryTeamId);
  const offset = round === 2 ? 30 : 0;
  const grantorSlot = (g?.slot ?? 15) + offset;
  const beneficiarySlot = (b?.slot ?? 15) + offset;
  const gDist = slotDistribution(grantorSlot, round);
  const bDist = slotDistribution(beneficiarySlot, round);
  let expected = 0;
  let exercise = 0;
  for (const gd of gDist) {
    for (const bd of bDist) {
      const gain = curve(gd.slot) - curve(bd.slot);
      if (gain > 0) {
        expected += gd.probability * bd.probability * gain;
        exercise += gd.probability * bd.probability;
      }
    }
  }
  const discount = yearsOutDiscount(state, year);
  const value = Math.round(
    expected * discount * PICK_CURRENCY_CONSTANTS.swapRealizationShare,
  );
  return {
    value,
    grantorExpectedSlot: grantorSlot,
    beneficiaryExpectedSlot: beneficiarySlot,
    slotSource: g?.source ?? b?.source ?? "round-midpoint",
    exerciseProbability: Math.round(exercise * 100) / 100,
    detail:
      `${year} round ${round} swap right on ${grantorTeamId}'s pick for ${beneficiaryTeamId}: ` +
      `expected slots ${grantorSlot} vs own ${beneficiarySlot} (${g?.source ?? "midpoint"}), ` +
      `exercises ~${Math.round(exercise * 100)}% of slot draws, ` +
      `E[gain] ${fmt(Math.round(expected))} x${discount.toFixed(2)} years-out = ${fmt(value)} ` +
      `(labelled heuristic: sigma ${PICK_CURRENCY_CONSTANTS.slotSigma} slot distribution)`,
  };
}

export interface ProtectedPickValue {
  value: number;
  expectedSlot: number;
  conveyanceProbability: number;
  detail: string;
}

/** Price a top-N protected first conveying from `grantorTeamId`:
 *  curve value in the conveyance region plus rollover residual in
 *  the protected tail. */
export function valueProtectedPick(
  state: LeagueState,
  grantorTeamId: string,
  year: number,
  topN: number,
  curve: (slot: number) => number,
  expectedSlotOverride?: number,
): ProtectedPickValue {
  const est = expectedSlotForTeam(state, grantorTeamId);
  const expectedSlot = expectedSlotOverride ?? est?.slot ?? 15;
  const dist = slotDistribution(expectedSlot, 1);
  let conveyValue = 0;
  let tailValue = 0;
  let pConvey = 0;
  for (const r of dist) {
    if (r.slot > topN) {
      conveyValue += r.probability * curve(r.slot);
      pConvey += r.probability;
    } else {
      tailValue += r.probability * curve(r.slot);
    }
  }
  const discount = yearsOutDiscount(state, year);
  // Normalize by the full-distribution expectation: E[curve(slot)]
  // exceeds curve(E[slot]) (convex curve, Jensen), so raw protected
  // expectation can price above the clean pick at the expected
  // slot. The protection discount is the ratio; the level stays
  // curve(expectedSlot), consistent with valuePick.
  const fullExpectation = conveyValue + tailValue;
  const ratio =
    fullExpectation > 0
      ? (conveyValue +
          PICK_CURRENCY_CONSTANTS.rolloverResidualShare * tailValue) /
        fullExpectation
      : 1;
  const value = Math.round(curve(expectedSlot) * ratio * discount);
  return {
    value,
    expectedSlot,
    conveyanceProbability: Math.round(pConvey * 100) / 100,
    detail:
      `${year} first-round pick, top-${topN} protected (${grantorTeamId} expected slot ` +
      `${expectedSlot}, ${expectedSlotOverride !== undefined ? "caller" : est?.source ?? "midpoint"}): conveys ~${Math.round(pConvey * 100)}%, ` +
      `E[curve|convey] ${fmt(Math.round(conveyValue))} + rollover residual ` +
      `${fmt(Math.round(PICK_CURRENCY_CONSTANTS.rolloverResidualShare * tailValue))}, ` +
      `x${discount.toFixed(2)} years-out = ${fmt(value)} (labelled heuristic)`,
  };
}

/** Deterministic id for a created swap right. */
export function createdSwapRightId(
  grantorTeamId: string,
  beneficiaryTeamId: string,
  year: number,
  round: 1 | 2 = 1,
): string {
  return `swap-${year}-r${round}-${grantorTeamId.toLowerCase()}-to-${beneficiaryTeamId.toLowerCase()}`;
}

/** Deterministic id for a created protected-pick conveyance. */
export function createdProtectedPickId(
  grantorTeamId: string,
  beneficiaryTeamId: string,
  year: number,
  topN: number,
): string {
  return `protected-${year}-r1-top${topN}-${grantorTeamId.toLowerCase()}-to-${beneficiaryTeamId.toLowerCase()}`;
}

/** The DraftPick describing a newly granted swap right on the
 *  grantor's own pick (PickMovement.createdRight). The grantor
 *  keeps a first that year — the less favourable of the two. */
export function createdSwapRight(
  grantorTeamId: string,
  beneficiaryTeamId: string,
  year: number,
  round: 1 | 2 = 1,
): DraftPick {
  return {
    id: createdSwapRightId(grantorTeamId, beneficiaryTeamId, year, round),
    year,
    round,
    originalTeamId: grantorTeamId,
    currentTeamId: beneficiaryTeamId,
    swap: {
      withTeamIds: [grantorTeamId, beneficiaryTeamId],
      favorable: "more",
      description: `${beneficiaryTeamId} may swap its ${year} round ${round} pick for ${grantorTeamId}'s if ${grantorTeamId}'s is more favourable`,
    },
    description: `${year} round ${round} swap right: ${beneficiaryTeamId} takes the more favourable of its own and ${grantorTeamId}'s pick`,
  };
}

/** The DraftPick describing a newly conveyed protected first.
 *  Conditional from the beneficiary's side (may not convey);
 *  the grantor's held first that year is committed. */
export function createdProtectedPick(
  grantorTeamId: string,
  beneficiaryTeamId: string,
  year: number,
  topN: number,
): DraftPick {
  return {
    id: createdProtectedPickId(grantorTeamId, beneficiaryTeamId, year, topN),
    year,
    round: 1,
    originalTeamId: grantorTeamId,
    currentTeamId: beneficiaryTeamId,
    protection: {
      topN,
      range: `${topN + 1}-30`,
      description: `top-${topN} protected; rolls to a later year with lighter protection if it does not convey (rollover terms not modelled)`,
    },
    conditional: true,
    description: `${year} first-round pick from ${grantorTeamId}, top-${topN} protected`,
  };
}

/** Plain-language label for a created right, for rationale/tradehim. */
export function describeCreatedRight(right: DraftPick): string {
  if (right.swap) {
    return `${right.year} round ${right.round} swap right (${right.originalTeamId} pick, more favourable)`;
  }
  const topN =
    typeof right.protection === "object" ? right.protection.topN : undefined;
  if (topN !== undefined) {
    return `${right.year} first-round pick, top-${topN} protected (${right.originalTeamId})`;
  }
  return right.description ?? `${right.year} round ${right.round} pick right`;
}
