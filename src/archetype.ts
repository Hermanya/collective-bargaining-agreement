import type { Player } from "./types.ts";

/**
 * Player archetypes (0.15.0): a labelled heuristic classification from
 * fit facts only — position, age, minutes, usage, scoring, efficiency —
 * plus salary tier and contract length for tags. Herman's trigger
 * (Dec 24, 2026): consolidation proposed RJ Barrett + Quickley + a
 * first for Brandon Ingram. Ingram (SF, 26.8% usage, 51.7% TS) and
 * Barrett (SF, 26.6% usage, 52.1% TS) are the same archetype — a
 * high-usage midrange wing without spacing gravity — so the deal pays
 * a first to replicate the problem at higher cost. Fans never propose
 * it; generation must not either. Archetype similarity is therefore a
 * plausibility penalty in generateTrades (see ARCHETYPE_CONSTANTS).
 *
 * Honest limits: there is no defence, shot-location, or playmaking
 * data in the snapshot. "3&D wing" is a proxy (low usage, starter
 * minutes, efficient) — the D is unmodelled and the label says so.
 * "Stretch big" is not claimed at all: without three-point data a
 * low-usage efficient big could be a rim runner or a hub, so the
 * archetype is named for what the facts show. Archetype is a role
 * description, not a rating and not a value.
 */

export type PlayerArchetype =
  | "young-cornerstone"
  | "young-prospect"
  | "primary-creator"
  | "secondary-scorer"
  | "bench-scorer"
  | "three-and-d-wing"
  | "efficient-big"
  | "low-usage-rotation"
  | "rotation-player"
  | "end-of-bench"
  | "unmodelled";

export interface ArchetypeProfile {
  archetype: PlayerArchetype;
  /** Human label, proxy limits included where they bind. */
  label: string;
  /** guard | wing | big | unknown — similarity is strongest inside a
   *  position group. */
  positionGroup: "guard" | "wing" | "big" | "unknown";
  /** Sample-size based: high = 15+ games, medium = 5+, low = fewer or
   *  missing fit facts. Threshold distance is not modelled. */
  confidence: "high" | "medium" | "low";
  /** Evidence line: the facts that produced the classification. */
  evidence: string;
  /** Contract/salary-tier tags, orthogonal to the basketball archetype:
   *  "expiring-ballast" (expiring, $15M+ — matching currency),
   *  "salary-tier-mismatch" ($28M+ at role-player usage — paid above
   *  the modelled role; defence/leadership value unmodelled). */
  tags: string[];
}

/** Archetype thresholds + similarity-penalty constants (0.15.0),
 *  exported for inspection. Labelled heuristics, not fitted values. */
export const ARCHETYPE_CONSTANTS = {
  /** Young cornerstone: age at/below, starter minutes, high usage —
   *  mirrors the common-sense cornerstone profile in value.ts. */
  cornerstoneMaxAge: 23,
  cornerstoneMinMinutes: 26,
  cornerstoneMinUsage: 22,
  /** Young prospect: age at/below without the cornerstone role yet. */
  prospectMaxAge: 22,
  /** Primary creator: usage + minutes floors. */
  primaryCreatorMinUsage: 28,
  primaryCreatorMinMinutes: 28,
  /** Secondary scorer: usage floor at rotation-plus minutes. DeRozan
   *  (21.5% usage, 20.7 mpg at 37) stays a secondary scorer whose role
   *  shrank, not a bench scorer. */
  secondaryScorerMinUsage: 20.5,
  secondaryScorerMinMinutes: 20,
  /** Bench scorer: scorer usage without starter minutes. */
  benchScorerMinUsage: 19,
  benchScorerMaxMinutes: 24,
  /** 3&D wing proxy: wing position group, usage at/below, starter-ish
   *  minutes, efficiency at/above. No defence data — proxy only. */
  threeAndDMaxUsage: 20,
  threeAndDMinMinutes: 24,
  threeAndDMinTrueShooting: 0.54,
  /** Efficient big: big position group, low usage, high efficiency
   *  (rim runner or hub — indistinguishable without shot data). */
  efficientBigMaxUsage: 21,
  efficientBigMinTrueShooting: 0.58,
  /** Low-usage rotation: starter minutes at minimal usage (the
   *  defensive-specialist shape; defence itself is unmodelled). */
  lowUsageRotationMaxUsage: 15,
  lowUsageRotationMinMinutes: 20,
  /** End of bench: minutes below this. */
  endOfBenchMaxMinutes: 12,
  /** Similarity penalty factors applied multiplicatively to the
   *  plausibility score in generateTrades. Same archetype + same
   *  position group incoming vs outgoing, without a clear upgrade:
   *  the Ingram-for-Barrett factor. Same archetype across position
   *  groups is milder. Duplicating the destination's remaining
   *  top-usage archetype is mildest. Salary dumps are exempt —
   *  absorption does not care about archetype. */
  sameArchetypeSameGroupFactor: 0.82,
  sameArchetypeDiffGroupFactor: 0.93,
  destinationDuplicationFactor: 0.92,
  /** Both players must carry real usage for similarity to bind —
   *  swapping one low-usage rotation player for another is normal. */
  similarityMinUsage: 20,
  /** Clear upgrade within an archetype (any one suffices): efficiency
   *  gap, younger-with-no-efficiency-loss, or scoring gap at no
   *  efficiency loss. LaVine (63.9% TS) for Barrett (52.1%) is an
   *  upgrade; Ingram (51.7%, three years older) is a replica. */
  upgradeTrueShootingGap: 0.03,
  upgradeAgeGapYears: 3,
  upgradePointsGap: 5,
  /** Tags. */
  expiringBallastMinSalary: 15_000_000,
  salaryTierMismatchMinSalary: 28_000_000,
  salaryTierMismatchMaxUsage: 20,
} as const;

const LABELS: Record<PlayerArchetype, string> = {
  "young-cornerstone": "young cornerstone",
  "young-prospect": "young prospect",
  "primary-creator": "primary creator",
  "secondary-scorer": "secondary scorer",
  "bench-scorer": "bench scorer",
  "three-and-d-wing": "3&D wing (proxy — defence unmodelled)",
  "efficient-big": "low-usage efficient big",
  "low-usage-rotation": "low-usage rotation (defence unmodelled)",
  "rotation-player": "rotation player",
  "end-of-bench": "end of bench",
  unmodelled: "archetype unmodelled (no fit facts)",
};

export function positionGroupOf(
  position: string | undefined,
): ArchetypeProfile["positionGroup"] {
  if (!position) return "unknown";
  const p = position.toUpperCase();
  if (p === "PG" || p === "SG" || p === "G") return "guard";
  if (p === "SF" || p === "F") return "wing";
  if (p === "PF" || p === "C") return "big";
  return "unknown";
}

/**
 * Classify one player from fit facts + salary/contract tags. Pure
 * function of the player record; absence of fit facts is "unmodelled",
 * never a guessed archetype.
 */
export function classifyArchetype(player: Player): ArchetypeProfile {
  const A = ARCHETYPE_CONSTANTS;
  const fit = player.fit;
  const tags: string[] = [];
  if (
    player.contract &&
    player.contract.yearsRemaining <= 1 &&
    player.salary >= A.expiringBallastMinSalary
  ) {
    tags.push("expiring-ballast");
  }
  if (
    player.salary >= A.salaryTierMismatchMinSalary &&
    fit?.usageRate !== undefined &&
    fit.usageRate <= A.salaryTierMismatchMaxUsage
  ) {
    tags.push("salary-tier-mismatch");
  }
  const group = positionGroupOf(fit?.position);
  if (
    !fit ||
    fit.usageRate === undefined ||
    fit.minutesPerGame === undefined
  ) {
    return {
      archetype: "unmodelled",
      label: LABELS.unmodelled,
      positionGroup: group,
      confidence: "low",
      evidence: `${player.name}: no usage/minutes facts modelled — archetype unknown, not guessed.`,
      tags,
    };
  }
  const { usageRate: usage, minutesPerGame: mpg } = fit;
  const age = fit.age;
  const ts = fit.trueShootingPct;
  let archetype: PlayerArchetype;
  if (
    age !== undefined &&
    age <= A.cornerstoneMaxAge &&
    mpg >= A.cornerstoneMinMinutes &&
    usage >= A.cornerstoneMinUsage
  ) {
    archetype = "young-cornerstone";
  } else if (age !== undefined && age <= A.prospectMaxAge) {
    archetype = "young-prospect";
  } else if (usage >= A.primaryCreatorMinUsage && mpg >= A.primaryCreatorMinMinutes) {
    archetype = "primary-creator";
  } else if (usage >= A.secondaryScorerMinUsage && mpg >= A.secondaryScorerMinMinutes) {
    archetype = "secondary-scorer";
  } else if (usage >= A.benchScorerMinUsage && mpg < A.benchScorerMaxMinutes) {
    archetype = "bench-scorer";
  } else if (
    group === "wing" &&
    usage <= A.threeAndDMaxUsage &&
    mpg >= A.threeAndDMinMinutes &&
    ts !== undefined &&
    ts >= A.threeAndDMinTrueShooting
  ) {
    archetype = "three-and-d-wing";
  } else if (
    group === "big" &&
    usage <= A.efficientBigMaxUsage &&
    ts !== undefined &&
    ts >= A.efficientBigMinTrueShooting
  ) {
    archetype = "efficient-big";
  } else if (usage <= A.lowUsageRotationMaxUsage && mpg >= A.lowUsageRotationMinMinutes) {
    archetype = "low-usage-rotation";
  } else if (mpg < A.endOfBenchMaxMinutes) {
    archetype = "end-of-bench";
  } else {
    archetype = "rotation-player";
  }
  const games = fit.games ?? 0;
  const confidence = games >= 15 ? "high" : games >= 5 ? "medium" : "low";
  const facts = [
    fit.position,
    age !== undefined ? `age ${age}` : null,
    `${mpg} mpg`,
    `${usage}% usage`,
    fit.pointsPerGame !== undefined ? `${fit.pointsPerGame} ppg` : null,
    ts !== undefined ? `${Math.round(ts * 1000) / 10}% TS` : null,
  ].filter(Boolean);
  return {
    archetype,
    label: LABELS[archetype],
    positionGroup: group,
    confidence,
    evidence: `${player.name}: ${LABELS[archetype]} (${facts.join(", ")}${fit.games !== undefined ? `, ${fit.games} games` : ""}).`,
    tags,
  };
}

/**
 * Is `incoming` a clear upgrade over `outgoing` within the same
 * archetype? Efficiency gap, youth without efficiency loss, or a
 * scoring gap at no efficiency loss. Missing facts = not a clear
 * upgrade (the replica reading stands until facts say otherwise).
 */
export function isClearArchetypeUpgrade(incoming: Player, outgoing: Player): boolean {
  const A = ARCHETYPE_CONSTANTS;
  const i = incoming.fit;
  const o = outgoing.fit;
  if (!i || !o) return false;
  const tsGap =
    i.trueShootingPct !== undefined && o.trueShootingPct !== undefined
      ? i.trueShootingPct - o.trueShootingPct
      : null;
  if (tsGap !== null && tsGap >= A.upgradeTrueShootingGap) return true;
  if (
    i.age !== undefined &&
    o.age !== undefined &&
    o.age - i.age >= A.upgradeAgeGapYears &&
    tsGap !== null &&
    tsGap >= 0
  ) {
    return true;
  }
  if (
    i.pointsPerGame !== undefined &&
    o.pointsPerGame !== undefined &&
    i.pointsPerGame - o.pointsPerGame >= A.upgradePointsGap &&
    tsGap !== null &&
    tsGap >= 0
  ) {
    return true;
  }
  return false;
}

export interface ArchetypeSimilarity {
  /** Multiplicative plausibility factor, 1 = no penalty. */
  factor: number;
  /** Fact lines explaining the factor (empty when factor is 1 and
   *  nothing notable happened). */
  detail: string[];
}

/**
 * Archetype similarity between an incoming headline and the players
 * his destination sends out in the same deal. Same archetype at real
 * usage without a clear upgrade is the replica trade: penalized
 * strongly inside a position group, mildly across groups.
 */
export function archetypeSimilarityPenalty(
  incoming: Player,
  outgoing: Player[],
): ArchetypeSimilarity {
  const A = ARCHETYPE_CONSTANTS;
  const detail: string[] = [];
  let factor = 1;
  const inProfile = classifyArchetype(incoming);
  if (inProfile.archetype === "unmodelled") return { factor, detail };
  if ((incoming.fit?.usageRate ?? 0) < A.similarityMinUsage) {
    return { factor, detail };
  }
  for (const out of outgoing) {
    if (out.id === incoming.id) continue;
    if ((out.fit?.usageRate ?? 0) < A.similarityMinUsage) continue;
    const outProfile = classifyArchetype(out);
    if (outProfile.archetype !== inProfile.archetype) continue;
    if (isClearArchetypeUpgrade(incoming, out)) {
      detail.push(
        `Archetype: ${incoming.name} is the same archetype as outgoing ${out.name} (${inProfile.label}), but a clear upgrade within it (efficiency/age/scoring gap) — no similarity penalty.`,
      );
      continue;
    }
    const sameGroup =
      inProfile.positionGroup !== "unknown" &&
      inProfile.positionGroup === outProfile.positionGroup;
    const f = sameGroup
      ? A.sameArchetypeSameGroupFactor
      : A.sameArchetypeDiffGroupFactor;
    if (f < factor) factor = f;
    detail.push(
      `Archetype: ${incoming.name} duplicates outgoing ${out.name} — same archetype (${inProfile.label}${sameGroup ? `, same ${inProfile.positionGroup} group` : ""}) without a clear efficiency/age upgrade; the deal replicates the problem at new cost (similarity factor ${f}).`,
    );
  }
  return { factor, detail };
}
