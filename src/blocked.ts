import { positionGroupOf } from "./archetype.ts";
import { defenceRead } from "./defence.ts";
import type { LeagueState, Player } from "./types.ts";

/**
 * Blocked-player / minutes-arbitrage signal (0.20.0). Herman's
 * thesis (Dec 29, 2026): "Politics based on salaries are ruining
 * my team. Free battle" — starting lineups sorted by salary
 * suppress cheap players who should start (Jamison Battle: 20.5
 * mpg, 65.0% TS, $2.3M behind Barrett/Kawhi) and young players
 * blocked by expensive veterans (Collin Murray-Boyles behind
 * Poeltl; Scoot Henderson in Portland's four-point-guard logjam).
 * Price is set by role, not production. The arbitrage: buy blocked
 * players cheap (starter production at bench price), sell your
 * own expensive blocker (asset return + frees the better/cheaper
 * player), and rebuilding teams rent unrestricted minutes to
 * expiring high-usage players (showcase premium — see rationale
 * absorption framing).
 *
 * Labelled heuristic over fit facts only: per-minute production
 * (points/36, usage, TS%), minutes deficit vs starter level, and
 * the salary-politics gap to the blocker. Defence unmodelled — a
 * player can be benched for defensive reasons the snapshot cannot
 * see, and the detail lines say production-only.
 */

export const BLOCKED_CONSTANTS = {
  /** Starter minutes benchmark. */
  starterMinutes: 28,
  /** Minimum minutes for a production read (below = no signal). */
  minMinutes: 12,
  /** Blocked score at/above this flags the player. */
  flagThreshold: 0.45,
  /** Plausibility nudge cap for acquiring a blocked headline or
   *  moving a blocker who frees one (generateTrades). */
  plausibilityBonusCap: 0.03,
} as const;

export interface BlockedPlayer {
  playerId: string;
  playerName: string;
  teamId: string;
  /** 0..1 blocked score: production vs minutes vs salary politics. */
  score: number;
  flagged: boolean;
  minutesPerGame: number;
  pointsPer36: number;
  usageRate?: number;
  trueShootingPct?: number;
  salary: number;
  /** The expensive teammate ahead of him in minutes, same group. */
  blocker?: {
    playerId: string;
    playerName: string;
    salary: number;
    minutesPerGame: number;
    /** Blocker salary / blocked salary. */
    salaryMultiple: number;
  };
  detail: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

function productionIndex(p: Player): number {
  const mpg = p.fit?.minutesPerGame ?? 0;
  const ppg = p.fit?.pointsPerGame ?? 0;
  const pts36 = mpg > 0 ? (ppg / mpg) * 36 : 0;
  const ts = p.fit?.trueShootingPct ?? 0.54;
  const usage = p.fit?.usageRate ?? 0;
  // Starter-calibre per-minute production: ~18 pts/36 at league TS
  // with real usage scores ~0.75; Battle (17.2/36, 65% TS) ~0.85.
  return clamp01(
    (pts36 / 24) * 0.5 + Math.max(0, (ts - 0.5) / 0.18) * 0.3 + (usage / 28) * 0.2,
  );
}

/**
 * Blocked score for one player on his current team. The blocker is
 * the highest-salary same-position-group teammate playing more
 * minutes; the salary-politics gap is blocker salary vs his.
 */
export function blockedPlayer(
  state: LeagueState,
  teamId: string,
  playerId: string,
): BlockedPlayer | null {
  const team = state.teams.find((t) => t.id === teamId);
  const player = team?.players.find((p) => p.id === playerId);
  if (!team || !player) return null;
  const mpg = player.fit?.minutesPerGame ?? 0;
  const group = positionGroupOf(player.fit?.position);
  const ahead = team.players.filter(
    (p) =>
      p.id !== player.id &&
      positionGroupOf(p.fit?.position) === group &&
      (p.fit?.minutesPerGame ?? 0) > mpg &&
      p.salary > player.salary,
  );
  // The blocker is salary politics, not a star: a 28%+ usage star
  // ahead of you is simply better (Barnes over CMB, Kawhi over
  // Battle). The blocker is the expensive non-star whose minutes
  // are the ones actually contestable (Poeltl over CMB, Barrett
  // over Battle, Morant/Holiday over Scoot).
  const blockers = ahead
    .filter((p) => (p.fit?.usageRate ?? 0) < 28)
    .sort((a, b) => b.salary - a.salary);
  const blocker = blockers[0];
  const production = productionIndex(player);
  const minutesDeficit = clamp01(
    (BLOCKED_CONSTANTS.starterMinutes - mpg) /
      BLOCKED_CONSTANTS.starterMinutes,
  );
  const salaryGap = blocker
    ? clamp01(Math.log2(blocker.salary / Math.max(1, player.salary)) / 4)
    : 0;
  // Logjam: multiple expensive teammates ahead at the same group
  // (Portland's four point guards) is its own signal.
  const samePositionAhead = team.players.filter(
    (p) =>
      p.id !== player.id &&
      p.fit?.position === player.fit?.position &&
      (p.fit?.minutesPerGame ?? 0) > mpg,
  ).length;
  const logjam = clamp01(Math.max(ahead.length, samePositionAhead) / 3);
  // Defence (0.23.0): a liability defender may be benched for
  // defence, not politics — discount; a strong defender blocked
  // anyway is purer arbitrage — boost. Unknown = neutral.
  const def = defenceRead(player);
  const defAdj = def.strength === undefined ? 0 : (def.strength - 0.55) * 0.18;
  const score =
    mpg < BLOCKED_CONSTANTS.minMinutes || !blocker
      ? 0
      : round3(
          clamp01(
            production * 0.35 +
              minutesDeficit * 0.25 +
              salaryGap * 0.2 +
              logjam * 0.2 +
              defAdj,
          ),
        );
  const pts36 =
    mpg > 0 ? Math.round(((player.fit?.pointsPerGame ?? 0) / mpg) * 360) / 10 : 0;
  const flagged = score >= BLOCKED_CONSTANTS.flagThreshold;
  return {
    playerId: player.id,
    playerName: player.name,
    teamId,
    score,
    flagged,
    minutesPerGame: mpg,
    pointsPer36: pts36,
    ...(player.fit?.usageRate !== undefined
      ? { usageRate: player.fit.usageRate }
      : {}),
    ...(player.fit?.trueShootingPct !== undefined
      ? { trueShootingPct: player.fit.trueShootingPct }
      : {}),
    salary: player.salary,
    ...(blocker
      ? {
          blocker: {
            playerId: blocker.id,
            playerName: blocker.name,
            salary: blocker.salary,
            minutesPerGame: blocker.fit?.minutesPerGame ?? 0,
            salaryMultiple:
              Math.round((blocker.salary / Math.max(1, player.salary)) * 10) /
              10,
          },
        }
      : {}),
    detail: flagged
      ? `${player.name} is blocked on ${teamId}: ${mpg} mpg at ${pts36} pts/36` +
        `${player.fit?.trueShootingPct !== undefined ? `, ${Math.round(player.fit.trueShootingPct * 1000) / 10}% TS` : ""} ` +
        `for $${Math.round(player.salary / 100_000) / 10}M, behind ${blocker!.name} ` +
        `(${blocker!.fit?.minutesPerGame ?? "?"} mpg, $${Math.round(blocker!.salary / 100_000) / 10}M — ` +
        `${Math.round((blocker!.salary / Math.max(1, player.salary)) * 10) / 10}x the salary). ` +
        `Starter production at bench price; minutes are the unlock. Defence: ${def.label}.`
      : `${player.name}: blocked score ${score} on ${teamId} (production vs minutes vs salary politics; defence: ${def.label}).`,
  };
}

/** All flagged blocked players on a team, score descending. */
export function blockedPlayers(
  state: LeagueState,
  teamId: string,
): BlockedPlayer[] {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) return [];
  return team.players
    .map((p) => blockedPlayer(state, teamId, p.id))
    .filter((b): b is BlockedPlayer => b !== null && b.flagged)
    .sort((a, b) => b.score - a.score);
}

/**
 * Minutes-arbitrage read on a trade for one team: blocked players
 * acquired (buy cheap), blockers moved (frees a blocked teammate),
 * and the plausibility nudge. Used by generation + rationale.
 */
export interface BlockedTradeSignal {
  teamId: string;
  acquiredBlocked: BlockedPlayer[];
  freedBlocked: BlockedPlayer[];
  /** 0..cap plausibility bonus. */
  bonus: number;
  detail: string[];
}

export function blockedTradeSignal(
  state: LeagueState,
  teamId: string,
  incomingIds: string[],
  outgoingIds: string[],
): BlockedTradeSignal {
  const home = new Map<string, string>();
  for (const t of state.teams) for (const p of t.players) home.set(p.id, t.id);
  const acquiredBlocked = incomingIds
    .map((id) => blockedPlayer(state, home.get(id) ?? "", id))
    .filter((b): b is BlockedPlayer => b !== null && b.flagged);
  const outgoing = new Set(outgoingIds);
  const freedBlocked = blockedPlayers(state, teamId).filter(
    (b) =>
      !outgoing.has(b.playerId) &&
      b.blocker !== undefined &&
      outgoing.has(b.blocker.playerId),
  );
  const detail: string[] = [
    ...acquiredBlocked.map(
      (b) =>
        `Minutes arbitrage: ${teamId} acquires blocked ${b.playerName} (${b.minutesPerGame} mpg, ${b.pointsPer36} pts/36, $${Math.round(b.salary / 100_000) / 10}M behind ${b.blocker?.playerName}) — starter production at bench price, minutes unlock.`,
    ),
    ...freedBlocked.map(
      (b) =>
        `Minutes arbitrage: moving ${b.blocker?.playerName} frees blocked ${b.playerName} (${b.minutesPerGame} mpg, ${b.pointsPer36} pts/36, $${Math.round(b.salary / 100_000) / 10}M) — sell the expensive blocker, start the cheap production.`,
    ),
  ];
  const raw =
    acquiredBlocked.reduce((sum, b) => sum + b.score, 0) * 0.02 +
    freedBlocked.reduce((sum, b) => sum + b.score, 0) * 0.02;
  return {
    teamId,
    acquiredBlocked,
    freedBlocked,
    bonus: round3(Math.min(BLOCKED_CONSTANTS.plausibilityBonusCap, raw)),
    detail,
  };
}
