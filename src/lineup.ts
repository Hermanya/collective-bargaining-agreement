import { classifyArchetype, positionGroupOf } from "./archetype.ts";
import { defenceRead } from "./defence.ts";
import type { LeagueState, Player, TeamState, Trade } from "./types.ts";

/**
 * Lineup-fit layer (0.18.0): role-slot coverage of a team's best five,
 * before vs after a trade. Herman's trigger (Dec 29, 2026): Barrett ->
 * Scoot Henderson + Robert Williams III seeded at plausibility 48.3,
 * ~21st of 22 Toronto deals, because fit was per-player and archetype
 * similarity penalized Barrett/Scoot resemblance. The missing signal
 * is lineup construction: Scoot fills the primary-creator slot,
 * Quickley re-slots to shooting guard/spacer, and a young prospect
 * (Collin Murray-Boyles) unlocks a starter spot when the big in front
 * of him moves. Herman's addendum: "Positional versatility is very
 * valuable, hello scottie" — a player credibly covering multiple
 * roles (Barnes: connector, secondary creator, switchable big,
 * point-of-attack defence) is valued for that versatility: multi-role
 * coverage counts toward lineup needs and versatility itself gets
 * explicit credit, not just single-role assignment.
 *
 * This is valuation, not CBA rules: a labelled heuristic over fit
 * facts only (position, age, minutes, usage, scoring, efficiency).
 * Defence and shot location are unmodelled — spacer is an efficiency
 * proxy, point-of-attack defence a minutes/role proxy, and both say
 * so. Dated with the snapshot fit facts (Dec 24, 2026).
 */

export type LineupRole =
  | "primary-creator"
  | "secondary-creator"
  | "spacer"
  | "connector"
  | "rim-protector"
  | "switchable-big"
  | "three-and-d-wing"
  | "point-of-attack-defence";

export const LINEUP_ROLE_LABELS: Record<LineupRole, string> = {
  "primary-creator": "primary creator",
  "secondary-creator": "secondary creator",
  spacer: "spacer (efficiency proxy — shot location unmodelled)",
  connector: "connector",
  "rim-protector": "rim protector",
  "switchable-big": "switchable big",
  "three-and-d-wing": "3&D wing (def RAPM-scaled, 0.23.0)",
  "point-of-attack-defence": "point-of-attack defence (def RAPM-scaled, 0.23.0)",
};

export const LINEUP_CONSTANTS = {
  /** Role strength at/above this counts as credibly covering the role. */
  credibleStrength: 0.5,
  /** Coverage needs for a best five: role -> desired credible count.
   *  Primary creator and rim/switchable coverage are the scarce ones;
   *  two spacers is the modern floor. */
  needs: {
    "primary-creator": 1,
    "secondary-creator": 1,
    spacer: 2,
    connector: 1,
    "rim-protector": 1,
    "switchable-big": 1,
    "three-and-d-wing": 1,
    "point-of-attack-defence": 1,
  } as Record<LineupRole, number>,
  /** Coverage weights per role in the 0..1 coverage score. */
  needWeights: {
    "primary-creator": 0.2,
    "secondary-creator": 0.12,
    spacer: 0.2,
    connector: 0.1,
    "rim-protector": 0.14,
    "switchable-big": 0.1,
    "three-and-d-wing": 0.07,
    "point-of-attack-defence": 0.07,
  } as Record<LineupRole, number>,
  /** Explicit versatility credit: per extra credible role beyond the
   *  first, summed over the best five, capped. The Barnes credit. */
  versatilityCreditPerExtraRole: 0.012,
  versatilityCreditCap: 0.08,
  /** Minutes unlock: young prospect crossing this projected-minutes
   *  threshold post-trade earns the development bonus. */
  starterMinutesThreshold: 26,
  unlockBonus: 0.06,
  /** Complementarity: incoming player filling a role the remaining
   *  roster's best five lacks vs duplicating a covered role. */
  emptyRoleBonus: 0.05,
  redundancyPenalty: 0.04,
} as const;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export interface PlayerRoles {
  playerId: string;
  playerName: string;
  /** Role -> strength 0..1 (only credible-ish roles listed, >= 0.35). */
  roles: Partial<Record<LineupRole, number>>;
  /** Credible roles (strength >= credibleStrength), strongest first. */
  credibleRoles: LineupRole[];
  /** Count of credible roles — the versatility measure. */
  versatility: number;
  detail: string;
}

/**
 * Map one player to weighted lineup roles from fit facts. A player
 * can credibly cover several roles; that is the point. Absence of
 * fit facts = no roles, never guessed.
 */
const rolesCache = new WeakMap<Player, PlayerRoles>();

export function playerRoles(player: Player): PlayerRoles {
  const cached = rolesCache.get(player);
  if (cached) return cached;
  const result = computePlayerRoles(player);
  rolesCache.set(player, result);
  return result;
}

function computePlayerRoles(player: Player): PlayerRoles {
  const fit = player.fit;
  const roles: Partial<Record<LineupRole, number>> = {};
  const set = (role: LineupRole, strength: number) => {
    const s = round3(clamp01(strength));
    if (s >= 0.35) roles[role] = Math.max(roles[role] ?? 0, s);
  };
  if (fit?.usageRate !== undefined && fit.minutesPerGame !== undefined) {
    const { usageRate: usage, minutesPerGame: mpg } = fit;
    const ts = fit.trueShootingPct;
    const pos = (fit.position ?? "").toUpperCase();
    const group = positionGroupOf(fit.position);
    const starter = mpg >= 24;

    // Primary creator: guard with real usage, or anyone carrying a
    // star usage load at starter minutes (Barnes/Kawhi shape).
    if (
      (pos === "PG" || pos === "SG" || pos === "G") && usage >= 21 && starter &&
      // Drive-first guard (Scoot shape) or star-usage guard; an
      // efficient 23% usage guard (Quickley shape) is a secondary
      // creator/spacer who re-slots off the ball next to a primary.
      (usage >= 26 || (ts !== undefined && ts < 0.53))
    ) {
      set("primary-creator", 0.55 + (usage - 21) / 30);
    }
    if (usage >= 28 && mpg >= 28) set("primary-creator", 0.6 + (usage - 28) / 25);
    // Secondary creator: scoring/creation load below primary, or a
    // primary who also credibly plays off the ball (versatility).
    if (usage >= 20 && mpg >= 20) set("secondary-creator", 0.5 + (usage - 20) / 35);
    if (usage >= 24 && starter && ts !== undefined && ts >= 0.54) {
      set("secondary-creator", 0.65);
    }
    // Spacer (efficiency proxy): efficient at non-primary usage, or
    // an efficient guard/wing defenses must close out on.
    if (
      ts !== undefined && ts >= 0.55 && usage <= 25 && mpg >= 15 &&
      pos !== "C"
    ) {
      set("spacer", 0.55 + (ts - 0.55) * 3);
    }
    if (
      ts !== undefined && ts >= 0.54 && usage < 28 && starter &&
      (group === "guard" || group === "wing")
    ) {
      set("spacer", 0.6);
    }
    // Connector: wing/big at starter minutes with real usage who
    // keeps the ball moving (Barnes/CMB shape).
    if ((group === "wing" || group === "big") && starter && usage >= 15) {
      set("connector", 0.5 + Math.min(0.35, (mpg - 24) / 40 + (usage - 15) / 60));
    }
    // Rim protector: centre minutes; a young switchable PF covers it
    // partially (small-ball five).
    if (pos === "C" && mpg >= 14) set("rim-protector", 0.55 + mpg / 80);
    if (pos === "PF" && starter && usage <= 24) set("rim-protector", 0.45);
    // Switchable big: PF/C who can plausibly guard in space — starter
    // minutes, not a pure drop big's usage shape; Barnes qualifies
    // via high-minute PF primary-creator shape.
    if ((pos === "PF" || pos === "C") && starter && usage <= 26) {
      set("switchable-big", 0.55 + (mpg - 24) / 50);
    }
    if (pos === "PF" && mpg >= 30 && usage >= 26) set("switchable-big", 0.7);
    // 3&D wing proxy: archetype, or efficient low-usage wing/guard.
    if (classifyArchetype(player).archetype === "three-and-d-wing") {
      set("three-and-d-wing", 0.75);
    } else if (
      (group === "wing" || pos === "SG") && usage <= 19 && starter &&
      ts !== undefined && ts >= 0.53
    ) {
      set("three-and-d-wing", 0.55);
    }
    // Point-of-attack defence proxy: low-usage guard at rotation
    // minutes (Shead shape), or the high-minute versatile forward
    // who guards the best player (Barnes shape — Herman's point).
    if (group === "guard" && usage <= 20 && mpg >= 18) {
      set("point-of-attack-defence", 0.55);
    }
    if ((group === "wing" || pos === "PF") && mpg >= 30 && usage >= 28) {
      set("point-of-attack-defence", 0.6);
    }
    if (pos === "PF" && starter && usage <= 22 && (fit.age ?? 99) <= 23) {
      set("point-of-attack-defence", 0.5);
    }
  }
  // Defence (0.23.0): RAPM strength scales defensive roles; a
  // liability defender's 3&D/POA/rim/switchable claims shrink, a
  // strong defender's grow. Unknown RAPM = proxy unchanged.
  const def = defenceRead(player);
  if (def.strength !== undefined) {
    const scale = 0.55 + def.strength * 0.8; // 0.55..1.35
    for (const role of ["three-and-d-wing","point-of-attack-defence","rim-protector","switchable-big"] as LineupRole[]) {
      if (roles[role] !== undefined) {
        const s = round3(clamp01(roles[role]! * scale));
        if (s >= 0.35) roles[role] = s; else delete roles[role];
      }
    }
    // Strong defender at rotation minutes credibly covers POA/3&D
    // even without the usage shape (Dyson Daniels shape).
    if (def.rapm !== undefined && def.rapm <= -1.2 && (fit?.minutesPerGame ?? 0) >= 18) {
      const group = positionGroupOf(fit?.position);
      if (group === "guard") set("point-of-attack-defence", 0.75);
      if (group === "wing") set("three-and-d-wing", 0.7);
      if (group === "big") set("switchable-big", 0.7);
    }
  }
  const credibleRoles = (Object.entries(roles) as [LineupRole, number][])
    .filter(([, s]) => s >= LINEUP_CONSTANTS.credibleStrength)
    .sort((a, b) => b[1] - a[1])
    .map(([r]) => r);
  return {
    playerId: player.id,
    playerName: player.name,
    roles,
    credibleRoles,
    versatility: credibleRoles.length,
    detail:
      credibleRoles.length > 0
        ? `${player.name} covers ${credibleRoles.map((r) => LINEUP_ROLE_LABELS[r]).join(", ")}` +
          (credibleRoles.length > 1
            ? ` — ${credibleRoles.length} credible roles (versatility credit applies).`
            : ".")
        : `${player.name}: no credible lineup role from modelled fit facts.`,
  };
}

export interface BestFive {
  playerIds: string[];
  playerNames: string[];
  /** Per-player credible roles within this five. */
  rolesByPlayer: PlayerRoles[];
  /** Role -> credible coverage count in the five. */
  coverage: Record<LineupRole, number>;
  /** Roles below their need count. */
  missingRoles: LineupRole[];
  /** 0..1 weighted coverage of needs. */
  coverageScore: number;
  /** Explicit versatility credit included in score (0..cap). */
  versatilityCredit: number;
  /** coverageScore + versatilityCredit, 0..1-ish. */
  score: number;
  detail: string[];
}

function coverageOf(five: PlayerRoles[]): {
  coverage: Record<LineupRole, number>;
  coverageScore: number;
  versatilityCredit: number;
} {
  const coverage = Object.fromEntries(
    Object.keys(LINEUP_CONSTANTS.needs).map((r) => [r, 0]),
  ) as Record<LineupRole, number>;
  for (const p of five) {
    for (const role of p.credibleRoles) coverage[role] += 1;
  }
  let coverageScore = 0;
  for (const [role, need] of Object.entries(LINEUP_CONSTANTS.needs) as [LineupRole, number][]) {
    // Strength-weighted with diminishing returns: a second credible
    // provider helps (creator depth), a fourth barely does. This
    // keeps coverage from saturating when a versatile star (Barnes)
    // covers half the needs alone.
    const strengths = five
      .map((p) => p.roles[role] ?? 0)
      .filter((v) => v >= LINEUP_CONSTANTS.credibleStrength)
      .sort((a, b) => b - a);
    const effective = strengths.reduce(
      (sum, v, i) => sum + v * Math.pow(0.55, i),
      0,
    );
    coverageScore +=
      LINEUP_CONSTANTS.needWeights[role] *
      Math.min(1, effective / (need * 0.85));
  }
  const extraRoles = five.reduce(
    (sum, p) => sum + Math.max(0, p.versatility - 1),
    0,
  );
  const versatilityCredit = Math.min(
    LINEUP_CONSTANTS.versatilityCreditCap,
    extraRoles * LINEUP_CONSTANTS.versatilityCreditPerExtraRole,
  );
  return { coverage, coverageScore: round3(coverageScore), versatilityCredit: round3(versatilityCredit) };
}

/**
 * Best five from a roster by role coverage + versatility credit +
 * a small minutes/quality term so the five is recognizably the
 * starters, not five role-players who happen to cover slots.
 * Brute force over combinations (rosters are <= ~21).
 */
const bestFiveCache = new Map<string, BestFive>();

export function bestFive(players: Player[]): BestFive {
  const key = players.map((p) => p.id).sort().join(",");
  const cached = bestFiveCache.get(key);
  if (cached) return cached;
  const result = computeBestFive(players);
  if (bestFiveCache.size > 5000) bestFiveCache.clear();
  bestFiveCache.set(key, result);
  return result;
}

function computeBestFive(players: Player[]): BestFive {
  const candidates = players
    .filter(
      (p) =>
        p.contractType !== "two-way" &&
        // Tiny-sample players (Kawhi: 2 games) do not define the
        // current best five; absence of fit facts is not a role.
        (p.fit?.games === undefined || p.fit.games >= 5),
    )
    .map((p) => ({ player: p, roles: playerRoles(p) }))
    .sort((a, b) => (b.player.fit?.minutesPerGame ?? 0) - (a.player.fit?.minutesPerGame ?? 0))
    .slice(0, 10);
  let best: { five: typeof candidates; score: number } | null = null;
  const n = candidates.length;
  const idx = [0, 1, 2, 3, 4];
  // Precomputed role vectors / quality / versatility per candidate:
  // the combination loop below is allocation-free (Herman, Dec 29:
  // "fit algorithms sound compute hungry" — they were; role vectors
  // are computed once per player via the playerRoles cache, best-five
  // results are cached per roster state, and this loop does no
  // object/array allocation per combination).
  const roleList = Object.keys(LINEUP_CONSTANTS.needs) as LineupRole[];
  const strengths = candidates.map((c) =>
    roleList.map((r) => c.roles.roles[r] ?? 0),
  );
  const qualityOf = candidates.map(
    (c) =>
      Math.min(36, c.player.fit?.minutesPerGame ?? 0) / 36 * 0.6 +
      Math.min(30, c.player.fit?.usageRate ?? 0) / 30 * 0.4,
  );
  const extraOf = candidates.map((c) => Math.max(0, c.roles.versatility - 1));
  const needArr = roleList.map((r) => LINEUP_CONSTANTS.needs[r] * 0.85);
  const weightArr = roleList.map((r) => LINEUP_CONSTANTS.needWeights[r]);
  const credible = LINEUP_CONSTANTS.credibleStrength;
  const buf = new Float64Array(5);
  const evaluateIdx = (combo: number[]): number => {
    let coverageScore = 0;
    for (let r = 0; r < roleList.length; r++) {
      let m = 0;
      for (let k = 0; k < combo.length; k++) {
        const v = strengths[combo[k]!]![r]!;
        if (v >= credible) buf[m++] = v;
      }
      // Insertion sort desc, m <= 5.
      for (let i = 1; i < m; i++) {
        const v = buf[i]!;
        let j = i - 1;
        while (j >= 0 && buf[j]! < v) { buf[j + 1] = buf[j]!; j--; }
        buf[j + 1] = v;
      }
      let effective = 0;
      let damp = 1;
      for (let i = 0; i < m; i++) { effective += buf[i]! * damp; damp *= 0.55; }
      coverageScore += weightArr[r]! * Math.min(1, effective / needArr[r]!);
    }
    let extra = 0;
    let quality = 0;
    for (const i of combo) { extra += extraOf[i]!; quality += qualityOf[i]!; }
    const versatilityCredit = Math.min(
      LINEUP_CONSTANTS.versatilityCreditCap,
      extra * LINEUP_CONSTANTS.versatilityCreditPerExtraRole,
    );
    return round3(coverageScore) + round3(versatilityCredit) + 0.55 * (quality / 5);
  };
  const evaluate = (five: typeof candidates) =>
    evaluateIdx(five.map((c) => candidates.indexOf(c)));
  if (n <= 5) {
    best = { five: candidates, score: evaluate(candidates) };
  } else {
    // Combination enumeration, deterministic order.
    const combo = [...idx];
    for (;;) {
      const score = evaluateIdx(combo);
      const five = combo.map((i) => candidates[i]!);
      if (!best || score > best.score) best = { five, score };
      let i = 4;
      while (i >= 0 && combo[i]! === n - 5 + i) i--;
      if (i < 0) break;
      combo[i] = combo[i]! + 1;
      for (let j = i + 1; j < 5; j++) combo[j] = combo[j - 1]! + 1;
    }
  }
  const five = best!.five;
  const { coverage, coverageScore, versatilityCredit } = coverageOf(
    five.map((c) => c.roles),
  );
  const missingRoles = (
    Object.entries(LINEUP_CONSTANTS.needs) as [LineupRole, number][]
  )
    .filter(([role, need]) => coverage[role] < need)
    .map(([role]) => role);
  const versatile = five
    .filter((c) => c.roles.versatility > 1)
    .map((c) => `${c.player.name} (${c.roles.versatility} roles)`);
  return {
    playerIds: five.map((c) => c.player.id),
    playerNames: five.map((c) => c.player.name),
    rolesByPlayer: five.map((c) => c.roles),
    coverage,
    missingRoles,
    coverageScore,
    versatilityCredit,
    score: round3(coverageScore + versatilityCredit),
    detail: [
      `Best five: ${five.map((c) => c.player.name).join(" / ")}.`,
      missingRoles.length > 0
        ? `Missing coverage: ${missingRoles.map((r) => LINEUP_ROLE_LABELS[r]).join(", ")}.`
        : "All role needs covered.",
      ...(versatile.length > 0
        ? [`Versatility credit ${versatilityCredit}: ${versatile.join(", ")}.`]
        : []),
    ],
  };
}

export interface TeamLineupFit {
  teamId: string;
  before: BestFive;
  after: BestFive;
  /** after.score - before.score. */
  coverageDelta: number;
  /** Incoming players filling roles the remaining roster lacked. */
  complementarity: number;
  /** Incoming players duplicating roles the remaining roster covers. */
  redundancy: number;
  /** Young prospects crossing the starter-minutes threshold. */
  minutesUnlocks: { playerId: string; playerName: string; detail: string }[];
  /** Combined -1..1 lineup signal for this team. */
  score: number;
  detail: string[];
}

export interface LineupFitResult {
  teams: TeamLineupFit[];
  /** Mean team score, -1..1. */
  score: number;
  /** 0..1 component for plausibility weighting (0.5 = neutral). */
  component: number;
  disclaimer: string;
  detail: string[];
}

function rosterAfterTrade(
  state: LeagueState,
  trade: Trade,
  teamId: string,
): Player[] {
  const home = new Map<string, Player>();
  for (const t of state.teams) for (const p of t.players) home.set(p.id, p);
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) return [];
  const outgoing = new Set(
    trade.sides.find((s) => s.teamId === teamId)?.outgoingPlayerIds ?? [],
  );
  const roster = team.players.filter((p) => !outgoing.has(p.id));
  const teamIds = trade.sides.map((s) => s.teamId);
  for (const side of trade.sides) {
    if (side.teamId === teamId) continue;
    for (const id of side.outgoingPlayerIds) {
      const dest =
        trade.playerDestinations?.[id] ??
        (teamIds.length === 2 ? teamIds.find((t) => t !== side.teamId) : undefined);
      if (dest === teamId) {
        const p = home.get(id);
        if (p) roster.push(p);
      }
    }
  }
  return roster;
}

/**
 * Lineup fit of a trade for every involved team: best-five role
 * coverage before/after, complementarity vs the REMAINING roster
 * (not vs the outgoing player), redundancy against who's staying,
 * and minutes-unlock development bonuses. Labelled heuristic.
 */
export function lineupFit(state: LeagueState, trade: Trade): LineupFitResult {
  const home = new Map<string, { player: Player; team: TeamState }>();
  for (const t of state.teams) {
    for (const p of t.players) home.set(p.id, { player: p, team: t });
  }
  const teams: TeamLineupFit[] = [];
  for (const side of trade.sides) {
    const team = state.teams.find((t) => t.id === side.teamId);
    if (!team) continue;
    const before = bestFive(team.players);
    const afterRoster = rosterAfterTrade(state, trade, side.teamId);
    const after = bestFive(afterRoster);
    const coverageDelta = round3(after.score - before.score);

    // Complementarity vs remaining roster: roles the stayers' best
    // five lacks that an incoming player credibly fills = bonus;
    // duplicating a covered role at starter strength = redundancy.
    const outgoingIds = new Set(side.outgoingPlayerIds);
    const remaining = team.players.filter((p) => !outgoingIds.has(p.id));
    const remainingFive = bestFive(remaining);
    const incoming = afterRoster.filter(
      (p) => !team.players.some((q) => q.id === p.id),
    );
    let complementarity = 0;
    let redundancy = 0;
    const detail: string[] = [
      `${side.teamId} best five before: ${before.playerNames.join(" / ")} (coverage ${before.score}).`,
      `${side.teamId} best five after: ${after.playerNames.join(" / ")} (coverage ${after.score}, delta ${coverageDelta >= 0 ? "+" : ""}${coverageDelta}).`,
    ];
    for (const p of incoming) {
      const roles = playerRoles(p);
      for (const role of roles.credibleRoles) {
        const guardPrimaryGap =
          role === "primary-creator" &&
          positionGroupOf(p.fit?.position) === "guard" &&
          !remaining.some(
            (q) =>
              positionGroupOf(q.fit?.position) === "guard" &&
              playerRoles(q).credibleRoles.includes("primary-creator"),
          );
        if (
          remainingFive.coverage[role] < LINEUP_CONSTANTS.needs[role] ||
          guardPrimaryGap
        ) {
          complementarity += LINEUP_CONSTANTS.emptyRoleBonus;
          detail.push(
            guardPrimaryGap
              ? `Complementarity: ${p.name} is a guard primary creator; ${side.teamId}'s remaining creation came from forwards — Quickley-type guards re-slot off the ball.`
              : `Complementarity: ${p.name} fills ${LINEUP_ROLE_LABELS[role]}, a role ${side.teamId}'s remaining roster lacked.`,
          );
        } else if (
          remainingFive.coverage[role] >= LINEUP_CONSTANTS.needs[role] + 2 &&
          (p.fit?.usageRate ?? 0) >= 20
        ) {
          redundancy += LINEUP_CONSTANTS.redundancyPenalty;
          detail.push(
            `Redundancy: ${p.name} duplicates ${LINEUP_ROLE_LABELS[role]} already covered by ${side.teamId}'s remaining roster.`,
          );
        }
      }
      if (roles.versatility > 1) {
        detail.push(
          `Versatility: ${roles.detail}`,
        );
      }
    }
    complementarity = round3(Math.min(0.15, complementarity));
    redundancy = round3(Math.min(0.12, redundancy));

    // Minutes unlock: young prospect whose path clears because an
    // outgoing player ahead of him at his position group leaves.
    const minutesUnlocks: TeamLineupFit["minutesUnlocks"] = [];
    const outgoingPlayers = side.outgoingPlayerIds
      .map((id) => home.get(id)?.player)
      .filter(Boolean) as Player[];
    for (const p of remaining) {
      const arch = classifyArchetype(p).archetype;
      if (arch !== "young-prospect" && arch !== "young-cornerstone") continue;
      const mpg = p.fit?.minutesPerGame ?? 0;
      if (mpg >= LINEUP_CONSTANTS.starterMinutesThreshold) continue;
      const group = positionGroupOf(p.fit?.position);
      const blocker = outgoingPlayers.find(
        (o) =>
          positionGroupOf(o.fit?.position) === group &&
          (o.fit?.minutesPerGame ?? 0) >= 20,
      );
      if (blocker && after.playerIds.includes(p.id) && !before.playerIds.includes(p.id)) {
        minutesUnlocks.push({
          playerId: p.id,
          playerName: p.name,
          detail: `Minutes unlock: ${p.name} (${mpg} mpg, ${arch}) enters ${side.teamId}'s best five with ${blocker.name} outgoing — starter spot opens.`,
        });
        detail.push(minutesUnlocks[minutesUnlocks.length - 1]!.detail);
      }
    }

    const score = round3(
      Math.max(
        -1,
        Math.min(
          1,
          coverageDelta * 1.6 +
            complementarity -
            redundancy +
            minutesUnlocks.length * LINEUP_CONSTANTS.unlockBonus,
        ),
      ),
    );
    teams.push({
      teamId: side.teamId,
      before,
      after,
      coverageDelta,
      complementarity,
      redundancy,
      minutesUnlocks,
      score,
      detail,
    });
  }
  const score =
    teams.length > 0
      ? round3(teams.reduce((s, t) => s + t.score, 0) / teams.length)
      : 0;
  return {
    teams,
    score,
    component: round3(clamp01(0.5 + score / 2)),
    disclaimer:
      "Lineup fit (0.18.0) is a labelled heuristic over fit facts (position/minutes/usage/efficiency, Dec 24, 2026 snapshot): role-slot coverage of the best five before/after, complementarity vs the remaining roster, minutes-unlock bonuses, and explicit versatility credit for multi-role players. Defence and shot location are unmodelled; spacer and point-of-attack roles are proxies and say so. Valuation signal, not a CBA rule.",
    detail: teams.flatMap((t) => t.detail),
  };
}
