import type { LeagueState, Player, TeamState, Trade } from "./types.ts";

/**
 * Future-year cap-sheet view (0.22.0). Trigger (Dec 30, 2026): Rob's
 * Pensare TDR Ep. 53 cap argument lives in 2027-28 — Toronto's big
 * four plus Battle/Walter extensions leave almost no headroom — and
 * checking it required hand-summing salariesByYear. This module is
 * that view: committed money, expirings, options and headroom by
 * season, plus the future-year delta a trade creates.
 *
 * Labelled assumptions, plainly:
 * - Committed = sum of modelled base salaries (contract.salariesByYear)
 *   for standard-contract players. It is NOT Apron Team Salary:
 *   unlikely bonuses count in Apron Team Salary (2023 CBA Art. VII
 *   §2(e)(1)(i)) but are excluded from Salary (§3(d)(1)) and are only
 *   modelled for the current season, so future apron salary will run
 *   above committed by whatever bonuses/dead money exist. Current-
 *   season gap vs team.payroll is reported as unmodelledPayroll.
 * - Thresholds (cap/tax/aprons, Art. VII §2) are only announced for
 *   the current season. Future seasons show two labelled scenarios:
 *   flat (0% growth) and +5%/yr. Neither is a forecast; the CBA caps
 *   cap growth at 10%/yr and smooths it, actual BRI decides.
 * - Option years are counted as committed (played out), matching
 *   PlayerContract.freeAgencyYear convention, and listed separately
 *   so the reader can subtract them.
 * - Roster fill: spots to a full 15 priced at the two-year minimum
 *   cap figure ($2,449,421 in 2026-27), grown at the scenario rate.
 *   A floor, not a plan — real fills cost more.
 * - Players without contract data are counted in unknownContractCount
 *   and excluded from future committed money, never invented.
 */

export const CAP_SHEET_CONSTANTS = {
  /** Default seasons shown: current + next three. */
  defaultSeasons: 4,
  /** Labelled threshold-growth scenarios (per year). */
  growthScenarios: [0, 0.05],
  /** Two-year minimum cap figure 2026-27 (signing.ts). */
  minimumCapFigure: 2_449_421,
  /** Full standard roster the fill estimate targets. */
  fillToRoster: 15,
};

export interface CapSheetPlayer {
  playerId: string;
  name: string;
  salary: number;
  /** Option type when this season is an option year. */
  option?: "player" | "team" | "eto";
  /** Contract ends after this season (free agency that summer). */
  expiringAfter: boolean;
}

export interface CapSheetScenario {
  /** Annual threshold growth assumption, e.g. 0 or 0.05. */
  growthRate: number;
  salaryCap: number;
  luxuryTax: number;
  firstApron: number;
  secondApron: number;
  /** firstApron - committed. Negative = over. */
  firstApronHeadroom: number;
  /** firstApron - committed - minimumFillCost. */
  firstApronHeadroomAfterFill: number;
  taxHeadroom: number;
  capRoom: number;
}

export interface CapSheetSeason {
  /** e.g. "2027-28" */
  season: string;
  /** Season start year, e.g. 2027. */
  startYear: number;
  /** Sum of modelled base salaries that season. */
  committed: number;
  playerCount: number;
  players: CapSheetPlayer[];
  /** Players whose contract ends after this season. */
  expirings: CapSheetPlayer[];
  expiringsTotal: number;
  /** Players on an option year this season (counted in committed). */
  options: CapSheetPlayer[];
  optionsTotal: number;
  /** Standard players with no contract data (excluded from committed
   *  in future seasons; current season uses Player.salary). */
  unknownContractCount: number;
  rosterSpotsToFill: number;
  /** Floor cost of filling to 15 at the minimum cap figure. */
  minimumFillCost: number;
  scenarios: CapSheetScenario[];
}

export interface CapSheet {
  teamId: string;
  teamName?: string;
  currentSeason: string;
  /** Current-season Apron Team Salary from the state. */
  currentPayroll: number;
  /** currentPayroll - current committed: dead money + modelled/
   *  unmodelled unlikely bonuses + other apron adjustments. Future
   *  committed money excludes this, so future apron headroom is
   *  thinner than shown by roughly this shape of amount. */
  unmodelledPayroll: number;
  seasons: CapSheetSeason[];
  notes: string[];
}

export interface CapSheetOptions {
  /** Seasons to show including current. Default 4. */
  seasons?: number;
  growthScenarios?: number[];
}

const seasonLabel = (startYear: number) =>
  `${startYear}-${String((startYear + 1) % 100).padStart(2, "0")}`;

function currentStartYear(state: LeagueState): number {
  const m = /^(\d{4})/.exec(state.constants.season);
  return m ? Number(m[1]) : 2026;
}

function salaryInSeason(p: Player, offset: number): number | undefined {
  const byYear = p.contract?.salariesByYear;
  if (byYear && offset < byYear.length) return byYear[offset];
  if (offset === 0) return p.salary;
  return undefined;
}

function sheetForPlayers(
  state: LeagueState,
  team: TeamState,
  players: Player[],
  options: CapSheetOptions,
): CapSheet {
  const start = currentStartYear(state);
  const count = options.seasons ?? CAP_SHEET_CONSTANTS.defaultSeasons;
  const growth = options.growthScenarios ?? CAP_SHEET_CONSTANTS.growthScenarios;
  const c = state.constants;
  const seasons: CapSheetSeason[] = [];
  for (let offset = 0; offset < count; offset++) {
    const startYear = start + offset;
    const rows: CapSheetPlayer[] = [];
    let unknown = 0;
    for (const p of players) {
      if (p.contractType === "two-way") continue;
      const salary = salaryInSeason(p, offset);
      if (salary === undefined) {
        // No salary that season: either contract ended (known) or
        // contract unmodelled (unknown, current season only counts).
        if (!p.contract) unknown++;
        continue;
      }
      const opt = p.contract?.options?.find((o) => o.year === startYear);
      rows.push({
        playerId: p.id,
        name: p.name,
        salary,
        ...(opt ? { option: opt.type } : {}),
        expiringAfter:
          p.contract !== undefined &&
          p.contract.yearsRemaining === offset + 1,
      });
    }
    rows.sort((a, b) => b.salary - a.salary);
    const committed = rows.reduce((s, r) => s + r.salary, 0);
    const expirings = rows.filter((r) => r.expiringAfter);
    const opts = rows.filter((r) => r.option);
    const spots = Math.max(0, CAP_SHEET_CONSTANTS.fillToRoster - rows.length);
    const scenarios = growth.map((g) => {
      const f = Math.pow(1 + g, offset);
      const firstApron = Math.round(c.firstApron * f);
      const fill = Math.round(
        spots * CAP_SHEET_CONSTANTS.minimumCapFigure * f,
      );
      return {
        growthRate: g,
        salaryCap: Math.round(c.salaryCap * f),
        luxuryTax: Math.round(c.luxuryTax * f),
        firstApron,
        secondApron: Math.round(c.secondApron * f),
        firstApronHeadroom: firstApron - committed,
        firstApronHeadroomAfterFill: firstApron - committed - fill,
        taxHeadroom: Math.round(c.luxuryTax * f) - committed,
        capRoom: Math.round(c.salaryCap * f) - committed,
      };
    });
    seasons.push({
      season: seasonLabel(startYear),
      startYear,
      committed,
      playerCount: rows.length,
      players: rows,
      expirings,
      expiringsTotal: expirings.reduce((s, r) => s + r.salary, 0),
      options: opts,
      optionsTotal: opts.reduce((s, r) => s + r.salary, 0),
      unknownContractCount: unknown,
      rosterSpotsToFill: spots,
      minimumFillCost: Math.round(
        spots * CAP_SHEET_CONSTANTS.minimumCapFigure,
      ),
      scenarios,
    });
  }
  return {
    teamId: team.id,
    ...(team.name ? { teamName: team.name } : {}),
    currentSeason: c.season,
    currentPayroll: team.payroll,
    unmodelledPayroll: team.payroll - (seasons[0]?.committed ?? 0),
    seasons,
    notes: [
      "Committed = modelled base salaries only; future Apron Team Salary runs higher (unlikely bonuses, Art. VII §2(e)(1)(i), dead money).",
      "Future thresholds are labelled scenarios (flat / +5% a year), not forecasts; only the current season is announced.",
      "Option years counted as committed and listed separately; roster fill priced at the minimum cap figure (a floor).",
    ],
  };
}

/** Future-year cap sheet for one team. Throws on unknown team. */
export function capSheet(
  state: LeagueState,
  teamId: string,
  options: CapSheetOptions = {},
): CapSheet {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) throw new Error(`unknown team: ${teamId}`);
  return sheetForPlayers(state, team, team.players, options);
}

export interface CapSheetTradeDeltaSeason {
  season: string;
  committedBefore: number;
  committedAfter: number;
  /** committedAfter - committedBefore. Positive = money added. */
  committedDelta: number;
  playerCountBefore: number;
  playerCountAfter: number;
  /** Flat-scenario first-apron headroom after minimum fill, before/after. */
  flatHeadroomAfterFillBefore: number;
  flatHeadroomAfterFillAfter: number;
}

export interface CapSheetTradeDelta {
  teamId: string;
  seasons: CapSheetTradeDeltaSeason[];
  /** One-line read of the first future season where the delta binds. */
  summary: string;
}

const fmtM = (n: number) =>
  `${n < 0 ? "-" : ""}$${Math.abs(n / 1e6).toFixed(1)}M`;

/**
 * Future-year committed-money delta a trade creates per team:
 * outgoing players' future salaries leave, incoming arrive. This is
 * the "costs Battle" number — non-expiring money back for an
 * expiring contract shows up as next season's headroom loss.
 */
export function capSheetTradeDelta(
  state: LeagueState,
  trade: Trade,
  options: CapSheetOptions = {},
): CapSheetTradeDelta[] {
  const home = new Map<string, { player: Player; teamId: string }>();
  for (const t of state.teams)
    for (const p of t.players) home.set(p.id, { player: p, teamId: t.id });
  const teamIds = trade.sides.map((s) => s.teamId);
  const outgoing = new Map<string, Player[]>();
  for (const side of trade.sides)
    outgoing.set(
      side.teamId,
      side.outgoingPlayerIds
        .map((id) => home.get(id)?.player)
        .filter((p): p is Player => p !== undefined),
    );
  const incomingFor = (teamId: string): Player[] => {
    const out: Player[] = [];
    for (const side of trade.sides) {
      if (side.teamId === teamId) continue;
      for (const id of side.outgoingPlayerIds) {
        const dest =
          trade.playerDestinations?.[id] ??
          (teamIds.length === 2 ? teamIds.find((t) => t !== side.teamId) : undefined);
        if (dest === teamId) {
          const p = home.get(id)?.player;
          if (p) out.push(p);
        }
      }
    }
    return out;
  };
  return teamIds.map((teamId) => {
    const team = state.teams.find((t) => t.id === teamId);
    if (!team) throw new Error(`unknown team: ${teamId}`);
    const before = sheetForPlayers(state, team, team.players, options);
    const outIds = new Set((outgoing.get(teamId) ?? []).map((p) => p.id));
    const afterPlayers = [
      ...team.players.filter((p) => !outIds.has(p.id)),
      ...incomingFor(teamId),
    ];
    const after = sheetForPlayers(state, team, afterPlayers, options);
    const seasons = before.seasons.map((b, i) => {
      const a = after.seasons[i]!;
      const flatB = b.scenarios.find((s) => s.growthRate === 0) ?? b.scenarios[0]!;
      const flatA = a.scenarios.find((s) => s.growthRate === 0) ?? a.scenarios[0]!;
      return {
        season: b.season,
        committedBefore: b.committed,
        committedAfter: a.committed,
        committedDelta: a.committed - b.committed,
        playerCountBefore: b.playerCount,
        playerCountAfter: a.playerCount,
        flatHeadroomAfterFillBefore: flatB.firstApronHeadroomAfterFill,
        flatHeadroomAfterFillAfter: flatA.firstApronHeadroomAfterFill,
      };
    });
    const future = seasons.slice(1);
    const binding = future.find((s) => Math.abs(s.committedDelta) >= 1_000_000);
    const summary = binding
      ? `${teamId} ${binding.season} committed ${fmtM(binding.committedBefore)} -> ${fmtM(binding.committedAfter)} (${binding.committedDelta >= 0 ? "+" : ""}${fmtM(binding.committedDelta)}); flat first-apron headroom after minimum fill ${fmtM(binding.flatHeadroomAfterFillBefore)} -> ${fmtM(binding.flatHeadroomAfterFillAfter)}.`
      : `${teamId}: no future-season committed-money change of $1M+ (expiring-for-expiring shape).`;
    return { teamId, seasons, summary };
  });
}
