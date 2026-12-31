import type { Player } from "./types.ts";

/**
 * Defence modelling (0.23.0). Herman, Dec 30, 2026: "Defense is
 * half the game, gotta model it, advanced stats?" Trigger: Battle
 * vs Wiggins — production priced Battle far ahead while Wiggins'
 * defensive reputation was invisible to the engine.
 *
 * Source audit (Dec 30, 2026):
 * - USED: Hoops Junkie 2-Year Defensive RAPM (public leaderboard,
 *   recency-weighted two seasons, qualifiers ~22-25 GP / 70% of
 *   team games / 15 MPG; negative = fewer points allowed). Impact
 *   metric: captures positioning/deterrence box scores miss.
 *   Transcribed from public pages; direct fetch is bot-blocked
 *   (403) so refresh reads pages, paced — never hammer.
 * - REJECTED: EPM/LEBRON/DARKO (proprietary/opaque, no stable
 *   public bulk feed); NBA matchup/tracking (no documented public
 *   API, scheme-dependent, noisy); DBPM/stocks (box-score proxies
 *   reward gambling, miss deterrence — floor context only, not
 *   bundled); team on/off (lineup-confounded).
 *
 * Limits, plainly: RAPM is scheme- and teammate-dependent, noisy
 * at one decimal, and only qualified players are listed — absence
 * is unknown, never average or zero. Battle -0.7 (85th of 238)
 * vs Wiggins +1.7 (233rd) vs Hunter +0.7: the data does not rescue
 * the reputation read; it says Battle has been the better
 * defender over two seasons and Hunter's "3&D" D is below average.
 */
export const DEFENCE_CONSTANTS = {
  /** RAPM at/below this = strong defender (top ~35 of 238). */
  strongRapm: -1.2,
  /** RAPM at/below this = above-average defender. */
  aboveAverageRapm: -0.3,
  /** RAPM at/above this = defensive liability. */
  liabilityRapm: 0.8,
  /** Surplus gross adjustment per RAPM point (labelled heuristic:
   *  1 pt/100 over a starter season ~ 2 wins shrunk hard for metric noise/scheme dependence (4M/pt made NOP salary-dump top its feed, 0.23.0 calibration)). */
  dollarsPerRapmPoint: 2_000_000,
  /** Cap on the surplus adjustment either way. */
  maxAdjustmentDollars: 6_000_000,
} as const;

export interface DefenceRead {
  /** 2-year defensive RAPM (negative = better), undefined = unknown. */
  rapm?: number;
  rank?: number;
  /** 0..1 strength for role scoring; undefined when unknown. */
  strength?: number;
  label: string;
  detail: string;
}

export function defenceRead(player: Player): DefenceRead {
  const rapm = player.fit?.defensiveRapm2yr;
  if (rapm === undefined) {
    return {
      label: "defence unknown (not RAPM-qualified)",
      detail: `${player.name}: no 2-year defensive RAPM in snapshot (unqualified or unlisted) — unknown, not average.`,
    };
  }
  const rank = player.fit?.defensiveRapmRank;
  // Map RAPM [-3, +2] to strength [1, 0], centred ~0 at 0.55.
  const strength = Math.round(
    Math.min(1, Math.max(0, 0.55 - rapm * 0.18)) * 1000,
  ) / 1000;
  const tier =
    rapm <= DEFENCE_CONSTANTS.strongRapm
      ? "strong defender"
      : rapm <= DEFENCE_CONSTANTS.aboveAverageRapm
        ? "above-average defender"
        : rapm >= DEFENCE_CONSTANTS.liabilityRapm
          ? "defensive liability"
          : "average-ish defender";
  return {
    rapm,
    ...(rank !== undefined ? { rank } : {}),
    strength,
    label: `${tier} (def RAPM ${rapm > 0 ? "+" : ""}${rapm}${rank ? `, #${rank}` : ""})`,
    detail:
      `${player.name}: 2-year defensive RAPM ${rapm > 0 ? "+" : ""}${rapm}` +
      `${rank ? ` (#${rank} of 238 qualified)` : ""} — ${tier}. ` +
      `Hoops Junkie, Dec 30, 2026; scheme/teammate-dependent, 1-decimal noise.`,
  };
}

/** Dollar adjustment to production gross from defence (0 unknown). */
export function defenceAdjustmentDollars(player: Player): number {
  const rapm = player.fit?.defensiveRapm2yr;
  if (rapm === undefined) return 0;
  const minutesScale = Math.min(1, (player.fit?.minutesPerGame ?? 24) / 30);
  const adj = -rapm * DEFENCE_CONSTANTS.dollarsPerRapmPoint * minutesScale;
  return Math.round(
    Math.min(
      DEFENCE_CONSTANTS.maxAdjustmentDollars,
      Math.max(-DEFENCE_CONSTANTS.maxAdjustmentDollars, adj),
    ),
  );
}
