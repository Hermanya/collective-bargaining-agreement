import type {
  DraftPick,
  DraftRight,
  DraftRightMovement,
  LeagueState,
  PickMovement,
  Player,
  RuleId,
  TeamTradeSide,
  Trade,
  ValidationResult,
  Violation,
} from "./types.ts";
import { deriveSeasonCalendar, fmt, validateTrade } from "./validate.ts";
import { tradeRationale } from "./rationale.ts";
import {
  evaluateTrade,
  type TradeValueEvaluation,
  type ValuationOptions,
} from "./value.ts";

/**
 * Completion search: partial trade in, ranked legal completions out.
 *
 * This is the autocomplete API. The caller fixes some movements
 * ("Davis to Toronto"); the search adds player movements — only player
 * movements (plus, with options.allowPicks, a bounded final stage of pick
 * additions), never cash/TPEs, and never reroutes a fixed movement —
 * until validateTrade says legal.
 *
 * Search design: iterative deepening over the number of added players,
 * guided by validateTrade's structured violations. Only a team with a
 * current fixable violation (salary-matching, hard-cap, roster-size,
 * aggregation-ban, cash-ban) is ever asked to send an added player, because
 * under the modelled rules receiving a player never fixes a violation:
 * incoming salary only raises payroll, matching load, and roster count.
 * Every minimal legal completion is therefore reachable by repeatedly
 * fixing a violating team, and candidates are ordered by closeness to that
 * team's dollar shortfall so the plausible filler salary is tried first.
 * Violations adding players cannot fix (eligibility dates, no-trade
 * clauses, cash limit, aggregation locks, unknown ids) prune the branch
 * immediately. Stepien is the exception picks can fix: receiving a held
 * first in a stranded year cures it, so with allowPicks the final stage
 * tries single-pick additions to the partial and to legal completions.
 *
 * Scoring v2 combines legality minimalism with value fairness (see
 * value.ts): score = minimalism points + valueWeight x imbalance in $M,
 * where imbalance is the surplus transferred from loser to winner under
 * caller-supplied player values (labelled heuristic surplus default
 * over fit facts when none are supplied; salary-as-value without fit
 * facts). Ranking modes: "legal" (minimalism only, the
 * pre-0.7 behaviour), "balanced" (default, 2 pts per $1M imbalance),
 * "value" (10 pts per $1M — fairness dominates). Minimalism alone ranked
 * Poeltl+Barnes as Toronto's cheapest legal Davis completion; with any
 * plausible Barnes valuation, balanced/value ranking does not.
 */

export interface CompleteTradeOptions {
  /** Max completions returned. Default 5. */
  maxResults?: number;
  /** Max added player movements per completion. Default 5. */
  maxAdditionalPlayers?: number;
  /** Team ids (present in the state) allowed to join as facilitators,
   *  absorbing or sending salary. Teams already in the partial trade are
   *  always allowed. Default: none. */
  allowFacilitatorTeams?: string[];
  /** Player ids the search must never suggest moving. */
  protectedPlayerIds?: string[];
  /** Also suggest pick additions: a bounded final stage that (a) rescues
   *  partials whose only remaining violation is Stepien by adding a held
   *  first into a stranded year, and (b) adds single-pick variants of legal
   *  completions as ranked alternatives. Default false. */
  allowPicks?: boolean;
  /** Pick ids the search must never suggest moving. */
  protectedPickIds?: string[];
  /** Max added pick movements per completion. Default 1, hard cap 2. */
  maxAdditionalPicks?: number;
  /** Validation budget; the search stops (and says so) rather than hang on
   *  full 15-man rosters. Default 20000. */
  maxSearchNodes?: number;
  /** Also suggest draft-right throw-ins (zero-salary unsigned drafted
   *  players) as ranked variants of legal completions. They fix no
   *  violation; they are the sweetener real deals use instead of cash or a
   *  second-round pick. Default false. */
  allowDraftRights?: boolean;
  /** Draft-right ids the search must never suggest moving. */
  protectedDraftRightIds?: string[];
  /** Max added draft-right movements per completion. Default 1, hard cap 2. */
  maxAdditionalDraftRights?: number;
  /** Caller player values by player id (gross valueDollars or wins).
   *  Primary value input; players without one fall back to the labelled
   *  heuristic surplus default (salary-as-value without fit facts). See value.ts. */
  values?: ValuationOptions["values"];
  /** Dollars per win for wins-denominated values. Default $4,000,000. */
  dollarsPerWin?: number;
  /** Expected draft slot by conveying team id, for pick valuation. */
  expectedSlots?: Record<string, number>;
  /** Availability-discount tuning for fairness ranking (see value.ts).
   *  Default on for caller values; false disables. */
  availabilityDiscount?: ValuationOptions["availabilityDiscount"];
  /** Heuristic default surplus model for fairness ranking (0.12.0).
   *  Default true; false restores salary-as-value. See value.ts. */
  defaultSurplusModel?: ValuationOptions["defaultSurplusModel"];
  /** Ranking mode. Default "balanced". "legal" restores pre-0.7
   *  legality-minimalism ranking exactly. */
  ranking?: "legal" | "balanced" | "value";
  /** Override the ranking mode's value weight (points per $1M of surplus
   *  imbalance). */
  valueWeightPerMillion?: number;
}

export interface AddedMovement {
  playerId: string;
  playerName: string;
  fromTeamId: string;
  toTeamId: string;
  /** Sender's outgoing matching figure (current-season salary). */
  salary: number;
}

export interface AddedPickMovement extends PickMovement {
  year: number;
  round: 1 | 2;
  conditional: boolean;
  /** Transparent pick cost in score points; see pickScorePoints. */
  points: number;
  description?: string;
}

export interface AddedDraftRightMovement extends DraftRightMovement {
  playerName: string;
  draftYear: number;
  pickNumber?: number;
  /** Transparent throw-in cost in score points. */
  points: number;
}

export interface CompletionScoreBreakdown {
  addedPlayers: { count: number; points: number };
  salaryMoved: { dollars: number; points: number };
  facilitatorTeams: { count: number; teamIds: string[]; points: number };
  warnings: { count: number; points: number };
  /** Roster spots at/near the maximum after the trade (sum over teams of
   *  max(0, rosterAfter - (maxRoster - 1))). */
  rosterPressure: { spots: number; points: number };
  picks: { count: number; points: number };
  draftRights: { count: number; points: number };
  /** Credit (negative points) for traded player exceptions the completion
   *  creates: shedding salary into a reusable exception is worth something.
   *  Capped so it never outweighs an added player. */
  tradeExceptions: { createdDollars: number; points: number };
  /** Value-fairness component: surplus imbalance under the valuation,
   *  weighted by ranking mode. points = weightPerMillion x imbalance/$1M. */
  value: {
    imbalanceDollars: number;
    weightPerMillion: number;
    points: number;
    netSurplusByTeam: Record<string, number>;
    fairnessLabel: string;
    usedDefaultValuation: boolean;
  };
}

export interface TradeCompletion {
  /** The full trade: partial movements preserved, additions merged in,
   *  destinations explicit. Feed straight back into validateTrade. */
  trade: Trade;
  addedMovements: AddedMovement[];
  addedPickMovements: AddedPickMovement[];
  addedDraftRightMovements: AddedDraftRightMovement[];
  validation: ValidationResult;
  /** Surplus-value evaluation of the full completion (line items per
   *  team). See evaluateTrade in value.ts. */
  value: TradeValueEvaluation;
  /** Lower is better: minimalism + weighted value imbalance. */
  score: number;
  scoreBreakdown: CompletionScoreBreakdown;
  explanation: string[];
}

export interface CompletionFailure {
  summary: string;
  /** Violations of the closest attempt the search reached. */
  bestAttemptViolations: Violation[];
  bestAttemptAddedPlayers: number;
  /** Rules encountered that adding players cannot fix. */
  unfixableRules: RuleId[];
}

export interface CompletionSearchResult {
  completions: TradeCompletion[];
  diagnostics: {
    /** Unique validateTrade calls made. */
    nodesVisited: number;
    maxResults: number;
    maxAdditionalPlayers: number;
    /** True when the whole bounded space was explored. False means the
     *  node budget cut the search short — absence of completions then
     *  proves nothing. */
    exhaustedSearch: boolean;
    budgetExhausted: boolean;
    /** Fewest added players in any legal completion found, or null. */
    firstLegalAddedPlayers: number | null;
    /** Teams the search was allowed to move players between. */
    allowedTeamIds: string[];
    /** Ranking mode used and whether any player fell back to the default
     *  default valuation. */
    ranking: "legal" | "balanced" | "value";
    usedDefaultValuation: boolean;
    notes: string[];
  };
  /** Present only when completions is empty. */
  failure?: CompletionFailure;
}

/** Value-imbalance weight per ranking mode, points per $1M of surplus
 *  imbalance. "balanced": a $50M theft costs one added player (100 pts).
 *  "value": a $10M imbalance costs one added player; fairness dominates. */
export const VALUE_RANKING_WEIGHTS = { legal: 0, balanced: 2, value: 10 } as const;

/** Score weights, exported so agents can explain or re-rank. Lower total
 *  is better; added-player count dominates the minimalism component by
 *  design (100 points each vs 1 point per $1M of added salary moved). */
export const COMPLETION_SCORE_WEIGHTS = {
  perAddedPlayer: 100,
  perMillionSalaryMoved: 1,
  perFacilitatorTeam: 25,
  perWarning: 5,
  perRosterPressureSpot: 2,
  /** Pick cost base, before year/conditional/protection adjustments in
   *  pickScorePoints. A near first costs about 60% of an added player;
   *  a second is a sweetener, not a centrepiece. */
  perFirstRoundPick: 60,
  perSecondRoundPick: 15,
  /** Draft-right throw-in: cheaper than a second-round pick, not free. */
  perDraftRight: 3,
  /** Credit per $1M of trade exception created, capped in total. */
  tradeExceptionCreditPerMillion: 0.2,
  tradeExceptionCreditCap: 15,
} as const;

/**
 * Transparent pick cost for completion ranking. Nearer drafts cost more
 * (first: 60 points for the next draft, -5 per year out, floor 25;
 * second: 15, -1.5/year, floor 5). Conditional rights cost half (they may
 * never convey); a top-N protection with N >= 10 costs 30% less (the
 * valuable tail is kept by the sender). This is a ranking heuristic, not
 * a pick-value model — it ignores which team's pick it is.
 */
export function pickScorePoints(pick: DraftPick, seasonStartYear: number): number {
  const w = COMPLETION_SCORE_WEIGHTS;
  const yearsOut = Math.max(0, pick.year - (seasonStartYear + 1));
  let points =
    pick.round === 1
      ? Math.max(25, w.perFirstRoundPick - 5 * yearsOut)
      : Math.max(5, w.perSecondRoundPick - 1.5 * yearsOut);
  if (pick.conditional) points *= 0.5;
  const protection = typeof pick.protection === "object" ? pick.protection : undefined;
  if (protection?.topN !== undefined && protection.topN >= 10) points *= 0.7;
  return Math.round(points * 100) / 100;
}

/** Violations that sending out another player can fix. Everything else
 *  (eligibility, no-trade, Stepien, cash limit, aggregation lock, unknown
 *  or duplicate ids) is unfixable by adding movements. */
const FIXABLE_RULES: ReadonlySet<RuleId> = new Set([
  "salary-matching",
  "hard-cap",
  "roster-size",
  "aggregation-ban",
  "cash-ban",
]);

interface Candidate extends AddedMovement {
  /** Sort key: closeness to the sending team's need. Lower is tried first. */
  fit: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export function completeTrade(
  state: LeagueState,
  partial: Trade,
  options: CompleteTradeOptions = {},
): CompletionSearchResult {
  const maxResults = Math.max(1, options.maxResults ?? 5);
  const maxAdditionalPlayers = Math.max(0, options.maxAdditionalPlayers ?? 5);
  const maxSearchNodes = Math.max(1, options.maxSearchNodes ?? 20_000);
  const protectedIds = new Set(options.protectedPlayerIds ?? []);
  const allowPicks = options.allowPicks ?? false;
  const protectedPickIds = new Set(options.protectedPickIds ?? []);
  const maxAdditionalPicks = Math.min(2, Math.max(0, options.maxAdditionalPicks ?? 1));
  const allowDraftRights = options.allowDraftRights ?? false;
  const protectedDraftRightIds = new Set(options.protectedDraftRightIds ?? []);
  const maxAdditionalDraftRights = Math.min(
    2,
    Math.max(0, options.maxAdditionalDraftRights ?? 1),
  );
  const seasonStartYear = Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  const ranking = options.ranking ?? "balanced";
  const valueWeightPerMillion =
    options.valueWeightPerMillion ?? VALUE_RANKING_WEIGHTS[ranking];
  const valuationOptions: ValuationOptions = {
    // Rationale is attached to returned completions only (0.19.0 perf).
    skipRationale: true,
    ...(options.values ? { values: options.values } : {}),
    ...(options.dollarsPerWin !== undefined
      ? { dollarsPerWin: options.dollarsPerWin }
      : {}),
    ...(options.expectedSlots ? { expectedSlots: options.expectedSlots } : {}),
    ...(options.availabilityDiscount !== undefined
      ? { availabilityDiscount: options.availabilityDiscount }
      : {}),
    ...(options.defaultSurplusModel !== undefined
      ? { defaultSurplusModel: options.defaultSurplusModel }
      : {}),
  };
  const notes: string[] = [
    allowPicks
      ? "Search adds player movements, plus a bounded final stage of pick additions (Stepien rescue + single-pick variants). No cash or trade exceptions are generated, and fixed movements are never rerouted."
      : "Search adds player movements only: no picks, cash, or trade exceptions are generated, and fixed movements are never rerouted. Pass options.allowPicks to also suggest pick additions.",
    ranking === "legal"
      ? "Ranking: legal (legality minimalism only — fewest added players, least salary moved, cheapest picks). Value evaluations are attached but do not affect rank. Created trade exceptions earn a capped credit (0.2 pts per $1M, max 15)."
      : `Ranking: ${ranking} (legality minimalism + ${valueWeightPerMillion} pts per $1M of surplus imbalance under ${options.values ? "caller-supplied player values" : "the default heuristic surplus valuation — supply options.values for real fairness ranking"}). Created trade exceptions earn a capped credit (0.2 pts per $1M, max 15).`,
    "Value ranks among the minimal-addition completions the search collects; a fairer construction needing more added players is not explored once minimal legal completions exist.",
    ...(allowDraftRights
      ? ["Draft-right throw-ins are suggested as variants of legal completions (3 pts each); they fix no violation."]
      : []),
  ];

  const teamById = new Map(state.teams.map((t) => [t.id, t]));

  // --- Normalise the partial trade ---------------------------------------
  const partialSideOrder: string[] = [];
  const partialSides = new Map<string, TeamTradeSide>();
  for (const side of partial.sides) {
    if (!partialSides.has(side.teamId)) partialSideOrder.push(side.teamId);
    partialSides.set(side.teamId, side);
  }
  const partialDestinations = new Map<string, string>();
  for (const side of partial.sides) {
    for (const playerId of side.outgoingPlayerIds) {
      const explicit = partial.playerDestinations?.[playerId];
      if (explicit) partialDestinations.set(playerId, explicit);
      else if (partial.sides.length === 2) {
        const other = partial.sides.find((s) => s.teamId !== side.teamId);
        if (other) partialDestinations.set(playerId, other.teamId);
      }
    }
  }
  const partialTeamIds = new Set<string>([
    ...partialSideOrder,
    ...partialDestinations.values(),
    ...(partial.pickMovements ?? []).flatMap((m) => [m.fromTeamId, m.toTeamId]),
    ...(partial.draftRightMovements ?? []).flatMap((m) => [m.fromTeamId, m.toTeamId]),
    ...Object.values(partial.pickDestinations ?? {}),
  ]);
  const fixedDraftRightIds = new Set<string>(
    (partial.draftRightMovements ?? []).map((m) => m.draftRightId),
  );
  const fixedPickIds = new Set<string>([
    ...(partial.pickMovements ?? []).map((m) => m.pickId),
    ...partial.sides.flatMap((side) => side.outgoingPickIds ?? []),
  ]);
  const facilitatorIds: string[] = [];
  for (const teamId of options.allowFacilitatorTeams ?? []) {
    if (!teamById.has(teamId)) {
      notes.push(`Facilitator team "${teamId}" is not in the league state and was ignored.`);
    } else if (!partialTeamIds.has(teamId) && !facilitatorIds.includes(teamId)) {
      facilitatorIds.push(teamId);
    }
  }
  const allowedTeamIds = [...partialTeamIds, ...facilitatorIds].filter((id) =>
    teamById.has(id),
  );
  const allowedSet = new Set(allowedTeamIds);
  const consentedIds = new Set(
    partial.sides.flatMap((s) => s.consentedPlayerIds ?? []),
  );
  const fixedPlayerIds = new Set(
    partial.sides.flatMap((s) => s.outgoingPlayerIds),
  );

  /** Merge partial + added movements into a complete, explicit Trade. */
  const buildTrade = (
    added: AddedMovement[],
    addedPicks: AddedPickMovement[] = [],
    addedRights: AddedDraftRightMovement[] = [],
  ): Trade => {
    const addedSorted = [...added].sort((a, b) =>
      a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0,
    );
    const involved = new Set<string>(partialTeamIds);
    for (const m of added) {
      involved.add(m.fromTeamId);
      involved.add(m.toTeamId);
    }
    for (const m of addedPicks) {
      involved.add(m.fromTeamId);
      involved.add(m.toTeamId);
    }
    for (const m of addedRights) {
      involved.add(m.fromTeamId);
      involved.add(m.toTeamId);
    }
    const sideOrder = [
      ...partialSideOrder.filter((id) => involved.has(id)),
      ...[...involved].filter((id) => !partialSideOrder.includes(id)).sort(),
    ];
    const sides: TeamTradeSide[] = sideOrder.map((teamId) => {
      const base = partialSides.get(teamId);
      const outgoing = [
        ...(base?.outgoingPlayerIds ?? []),
        ...addedSorted.filter((m) => m.fromTeamId === teamId).map((m) => m.playerId),
      ];
      return {
        teamId,
        outgoingPlayerIds: outgoing,
        ...(base?.outgoingPickIds ? { outgoingPickIds: [...base.outgoingPickIds] } : {}),
        ...(base?.cashOut !== undefined ? { cashOut: base.cashOut } : {}),
        ...(base?.consentedPlayerIds
          ? { consentedPlayerIds: [...base.consentedPlayerIds] }
          : {}),
        ...(base?.useTradeExceptionIds
          ? { useTradeExceptionIds: [...base.useTradeExceptionIds] }
          : {}),
        // Waivers declared in the partial (0.25.0: absorption into a
        // full roster) must survive completion — dropping them made
        // legal absorptions read as roster violations.
        ...(base?.waivedCount ? { waivedCount: base.waivedCount } : {}),
      };
    });
    const playerDestinations: Record<string, string> = {};
    for (const playerId of [...partialDestinations.keys()].sort()) {
      playerDestinations[playerId] = partialDestinations.get(playerId)!;
    }
    for (const m of addedSorted) playerDestinations[m.playerId] = m.toTeamId;
    const pickMovements: PickMovement[] = [
      ...(partial.pickMovements ?? []).map((m) => ({ ...m })),
      ...[...addedPicks]
        .sort((a, b) => (a.pickId < b.pickId ? -1 : 1))
        .map((m) => ({ pickId: m.pickId, fromTeamId: m.fromTeamId, toTeamId: m.toTeamId })),
    ];
    const draftRightMovements: DraftRightMovement[] = [
      ...(partial.draftRightMovements ?? []).map((m) => ({ ...m })),
      ...[...addedRights]
        .sort((a, b) => (a.draftRightId < b.draftRightId ? -1 : 1))
        .map((m) => ({
          draftRightId: m.draftRightId,
          fromTeamId: m.fromTeamId,
          toTeamId: m.toTeamId,
        })),
    ];
    return {
      sides,
      playerDestinations,
      ...(partial.pickDestinations
        ? { pickDestinations: { ...partial.pickDestinations } }
        : {}),
      ...(pickMovements.length > 0 ? { pickMovements } : {}),
      ...(draftRightMovements.length > 0 ? { draftRightMovements } : {}),
      ...(partial.signAndTrades ? { signAndTrades: { ...partial.signAndTrades } } : {}),
    };
  };

  // --- Candidate generation ----------------------------------------------
  const isSuggestible = (player: Player): boolean => {
    if (protectedIds.has(player.id) || fixedPlayerIds.has(player.id)) return false;
    // Two-way contracts count $0 and free no standard roster spot, so they
    // never fix a modelled violation; never suggested as filler.
    if (player.contractType === "two-way") return false;
    if (player.tradeEligibleDate && player.tradeEligibleDate > state.date) return false;
    if (player.noTradeClause && !consentedIds.has(player.id)) return false;
    return true;
  };

  const candidatesFor = (
    added: AddedMovement[],
    validation: ValidationResult,
  ): Candidate[] => {
    const movedIds = new Set([...fixedPlayerIds, ...added.map((m) => m.playerId)]);
    const outgoingCount = new Map<string, number>();
    for (const side of partial.sides) {
      outgoingCount.set(side.teamId, (outgoingCount.get(side.teamId) ?? 0) + side.outgoingPlayerIds.length);
    }
    for (const m of added) outgoingCount.set(m.fromTeamId, (outgoingCount.get(m.fromTeamId) ?? 0) + 1);
    const resultByTeam = new Map(validation.teams.map((t) => [t.teamId, t]));

    // Dollar need per violating team: the largest shortfall sending salary
    // out must cover. Roster-only violations need a body out, cheapest first.
    const needByTeam = new Map<string, number>();
    for (const v of validation.violations) {
      if (!FIXABLE_RULES.has(v.rule) || !allowedSet.has(v.teamId)) continue;
      let need = 0;
      if (v.rule === "salary-matching" || v.rule === "hard-cap") need = v.shortfall ?? 0;
      if (v.rule === "aggregation-ban" || v.rule === "cash-ban") {
        const result = resultByTeam.get(v.teamId);
        if (result) need = Math.max(0, result.payrollAfter - state.constants.secondApron);
      }
      needByTeam.set(v.teamId, Math.max(needByTeam.get(v.teamId) ?? 0, need));
    }

    const candidates: Candidate[] = [];
    for (const teamId of [...needByTeam.keys()].sort()) {
      const team = teamById.get(teamId);
      if (!team) continue;
      const need = needByTeam.get(teamId)!;
      const teamCandidates: Candidate[] = [];
      for (const player of team.players) {
        if (movedIds.has(player.id) || !isSuggestible(player)) continue;
        // Aggregation-locked salary is never suggested into an aggregating
        // package: if the team already sends someone out, adding this player
        // would aggregate him. As a sole outgoing player he is fine.
        if (
          player.aggregationLockedUntil &&
          player.aggregationLockedUntil > state.date &&
          (outgoingCount.get(teamId) ?? 0) >= 1
        ) {
          continue;
        }
        // Fit: covering the shortfall with the smallest excess first, then
        // falling short by the least. Roster-only need: cheapest body first.
        const fit =
          need > 0
            ? player.salary >= need
              ? player.salary - need
              : 1e12 + (need - player.salary)
            : player.salary;
        for (const toTeamId of allowedTeamIds) {
          if (toTeamId === teamId) continue;
          if ((player.restrictedDestinations ?? []).includes(toTeamId)) continue;
          teamCandidates.push({
            playerId: player.id,
            playerName: player.name,
            fromTeamId: teamId,
            toTeamId,
            salary: player.salary,
            fit,
          });
        }
      }
      // Destination room: emptier roster, then lower payroll, then team id.
      const room = (teamId2: string) => {
        const result = resultByTeam.get(teamId2);
        const team2 = teamById.get(teamId2)!;
        return {
          roster: result?.rosterAfter ?? team2.rosterCount,
          payroll: result?.payrollAfter ?? team2.payroll,
        };
      };
      teamCandidates.sort((a, b) => {
        if (a.fit !== b.fit) return a.fit - b.fit;
        if (a.playerId !== b.playerId) return a.playerId < b.playerId ? -1 : 1;
        const ra = room(a.toTeamId);
        const rb = room(b.toTeamId);
        if (ra.roster !== rb.roster) return ra.roster - rb.roster;
        if (ra.payroll !== rb.payroll) return ra.payroll - rb.payroll;
        return a.toTeamId < b.toTeamId ? -1 : 1;
      });
      candidates.push(...teamCandidates);
    }
    return candidates;
  };

  /** Eligible salaries a team could still send, largest first (for pruning). */
  const remainingSalaries = (teamId: string, added: AddedMovement[]): number[] => {
    const movedIds = new Set([...fixedPlayerIds, ...added.map((m) => m.playerId)]);
    const team = teamById.get(teamId);
    if (!team) return [];
    return team.players
      .filter((p) => !movedIds.has(p.id) && isSuggestible(p))
      .map((p) => p.salary)
      .sort((a, b) => b - a);
  };

  // --- Scoring -------------------------------------------------------------
  const scoreCompletion = (
    added: AddedMovement[],
    validation: ValidationResult,
    addedPicks: AddedPickMovement[] = [],
    addedRights: AddedDraftRightMovement[] = [],
  ): {
    score: number;
    breakdown: CompletionScoreBreakdown;
    explanation: string[];
    value: TradeValueEvaluation;
  } => {
    const value = evaluateTrade(
      state,
      buildTrade(added, addedPicks, addedRights),
      valuationOptions,
    );
    const w = COMPLETION_SCORE_WEIGHTS;
    const salaryMoved = added.reduce((sum, m) => sum + m.salary, 0);
    const facilitatorTeamIds = [
      ...new Set(
        [...added, ...addedPicks, ...addedRights]
          .flatMap((m) => [m.fromTeamId, m.toTeamId])
          .filter((id) => !partialTeamIds.has(id)),
      ),
    ].sort();
    const rosterPressureSpots = validation.teams.reduce(
      (sum, t) => sum + Math.max(0, t.rosterAfter - (state.constants.maxRoster - 1)),
      0,
    );
    const breakdown: CompletionScoreBreakdown = {
      addedPlayers: { count: added.length, points: round2(added.length * w.perAddedPlayer) },
      salaryMoved: {
        dollars: salaryMoved,
        points: round2((salaryMoved / 1_000_000) * w.perMillionSalaryMoved),
      },
      facilitatorTeams: {
        count: facilitatorTeamIds.length,
        teamIds: facilitatorTeamIds,
        points: round2(facilitatorTeamIds.length * w.perFacilitatorTeam),
      },
      warnings: { count: validation.warnings.length, points: round2(validation.warnings.length * w.perWarning) },
      rosterPressure: { spots: rosterPressureSpots, points: round2(rosterPressureSpots * w.perRosterPressureSpot) },
      picks: {
        count: addedPicks.length,
        points: round2(addedPicks.reduce((sum, m) => sum + m.points, 0)),
      },
      draftRights: {
        count: addedRights.length,
        points: round2(addedRights.reduce((sum, m) => sum + m.points, 0)),
      },
      value: {
        imbalanceDollars: 0,
        weightPerMillion: valueWeightPerMillion,
        points: 0,
        netSurplusByTeam: {},
        fairnessLabel: "even",
        usedDefaultValuation: false,
      },
      tradeExceptions: (() => {
        const createdDollars = validation.teams.reduce(
          (sum, t) =>
            sum + t.createdTradeExceptions.reduce((a, e) => a + e.amount, 0),
          0,
        );
        return {
          createdDollars,
          points: round2(
            -Math.min(
              w.tradeExceptionCreditCap,
              (createdDollars / 1_000_000) * w.tradeExceptionCreditPerMillion,
            ),
          ),
        };
      })(),
    };
    breakdown.value = {
      imbalanceDollars: value.imbalanceDollars,
      weightPerMillion: valueWeightPerMillion,
      points: round2((value.imbalanceDollars / 1_000_000) * valueWeightPerMillion),
      netSurplusByTeam: Object.fromEntries(
        value.teams.map((t) => [t.teamId, t.netSurplus]),
      ),
      fairnessLabel: value.fairness.label,
      usedDefaultValuation: value.valuation.usedDefaultValuation,
    };
    const score = round2(
      breakdown.addedPlayers.points +
        breakdown.salaryMoved.points +
        breakdown.facilitatorTeams.points +
        breakdown.warnings.points +
        breakdown.rosterPressure.points +
        breakdown.picks.points +
        breakdown.draftRights.points +
        breakdown.tradeExceptions.points +
        breakdown.value.points,
    );
    const explanation = [
      added.length === 0
        ? "Partial trade is already legal; no players added."
        : `Adds ${added.length} player(s): ` +
          [...added]
            .sort((a, b) => (a.playerId < b.playerId ? -1 : 1))
            .map((m) => `${m.playerName} (${m.fromTeamId} -> ${m.toTeamId}, ${fmt(m.salary)})`)
            .join("; ") +
          ".",
      `Score ${score} (lower is better): ${breakdown.addedPlayers.count} added x ${w.perAddedPlayer} = ${breakdown.addedPlayers.points}; ` +
        `${fmt(salaryMoved)} salary moved = ${breakdown.salaryMoved.points}; ` +
        `${breakdown.facilitatorTeams.count} facilitator team(s) = ${breakdown.facilitatorTeams.points}; ` +
        `${breakdown.warnings.count} warning(s) = ${breakdown.warnings.points}; ` +
        `roster pressure ${breakdown.rosterPressure.spots} = ${breakdown.rosterPressure.points}; ` +
        `${breakdown.picks.count} added pick(s) = ${breakdown.picks.points}; ` +
        `${breakdown.draftRights.count} draft right(s) = ${breakdown.draftRights.points}; ` +
        `${fmt(breakdown.tradeExceptions.createdDollars)} trade exception created = ${breakdown.tradeExceptions.points} credit; ` +
        `value imbalance ${fmt(breakdown.value.imbalanceDollars)} (${breakdown.value.fairnessLabel}) x ${valueWeightPerMillion}/$1M = ${breakdown.value.points}.`,
      `Value: ${value.fairness.summary}` +
        (value.valuation.usedDefaultValuation
          ? " (Some players at the default heuristic valuation; supply values for real fairness.)"
          : ""),
      ...(addedPicks.length > 0
        ? [
            `Adds pick(s): ` +
              [...addedPicks]
                .sort((a, b) => (a.pickId < b.pickId ? -1 : 1))
                .map(
                  (m) =>
                    `${m.year} round ${m.round}${m.conditional ? " conditional" : ""} ` +
                    `(${m.fromTeamId} -> ${m.toTeamId}, ${m.points} pts)`,
                )
                .join("; ") +
              ".",
          ]
        : []),
      ...(addedRights.length > 0
        ? [
            `Adds draft right(s): ` +
              [...addedRights]
                .sort((a, b) => (a.draftRightId < b.draftRightId ? -1 : 1))
                .map(
                  (m) =>
                    `${m.playerName} (${m.draftYear}${m.pickNumber ? ` #${m.pickNumber}` : ""}, ` +
                    `${m.fromTeamId} -> ${m.toTeamId}, ${m.points} pts)`,
                )
                .join("; ") +
              ".",
          ]
        : []),
      ...validation.teams
        .filter((t) => t.createdTradeExceptions.length > 0)
        .map(
          (t) =>
            `${t.teamId} creates trade exception(s): ` +
            t.createdTradeExceptions
              .map((e) => `${fmt(e.amount)} expiring ${e.expires}`)
              .join(", ") +
            ".",
        ),
      ...validation.teams.map(
        (t) =>
          `${t.teamId}: payroll ${fmt(t.payrollBefore)} -> ${fmt(t.payrollAfter)}, roster -> ${t.rosterAfter}.`,
      ),
    ];
    return { score, breakdown, explanation, value };
  };

  // --- Search ---------------------------------------------------------------
  const validationCache = new Map<string, ValidationResult>();
  let nodesVisited = 0;
  let budgetExhausted = false;
  const completions: TradeCompletion[] = [];
  const completionKeys = new Set<string>();
  const unfixableRules = new Set<RuleId>();
  interface BestAttempt {
    violations: Violation[];
    addedPlayers: number;
    shortfall: number;
    movements: AddedMovement[];
  }
  // Assigned inside the validateAdded closure; read through a getter so
  // control-flow narrowing does not collapse the type to null.
  let bestAttempt: BestAttempt | null = null;
  const getBestAttempt = (): BestAttempt | null => bestAttempt;

  const keyOf = (
    added: AddedMovement[],
    addedPicks: AddedPickMovement[] = [],
    addedRights: AddedDraftRightMovement[] = [],
  ) =>
    [
      ...added.map((m) => `${m.playerId}>${m.toTeamId}`),
      ...addedPicks.map((m) => `pick:${m.pickId}>${m.toTeamId}`),
      ...addedRights.map((m) => `right:${m.draftRightId}>${m.toTeamId}`),
    ]
      .sort()
      .join("|");

  const validateAdded = (
    added: AddedMovement[],
    addedPicks: AddedPickMovement[] = [],
    addedRights: AddedDraftRightMovement[] = [],
  ): ValidationResult => {
    const key = keyOf(added, addedPicks, addedRights);
    const cached = validationCache.get(key);
    if (cached) return cached;
    nodesVisited += 1;
    const validation = validateTrade(state, buildTrade(added, addedPicks, addedRights));
    validationCache.set(key, validation);
    const shortfall = validation.violations.reduce(
      (sum, v) => sum + (v.rule === "roster-size" ? 0 : (v.shortfall ?? 0)),
      0,
    );
    if (
      !bestAttempt ||
      validation.violations.length < bestAttempt.violations.length ||
      (validation.violations.length === bestAttempt.violations.length &&
        (shortfall < bestAttempt.shortfall ||
          (shortfall === bestAttempt.shortfall && added.length < bestAttempt.addedPlayers)))
    ) {
      bestAttempt = {
        violations: validation.violations,
        addedPlayers: added.length,
        shortfall,
        movements: [...added],
      };
    }
    return validation;
  };

  let exhaustedSearch = true;
  let firstLegalAddedPlayers: number | null = null;
  // Once this many completions are in hand, stop exploring: ranking a few
  // dozen minimal completions beats exhaustively enumerating a depth on
  // full rosters. diagnostics.exhaustedSearch reports the shortcut.
  const collectionCap =
    ranking === "legal" ? Math.max(maxResults * 8, 40) : Math.max(maxResults * 24, 120);
  let collectionCapped = false;

  for (let limit = 0; limit <= maxAdditionalPlayers; limit += 1) {
    const visited = new Set<string>();
    let canGoDeeper = false;

    const dfs = (added: AddedMovement[]): void => {
      if (budgetExhausted || collectionCapped) return;
      const key = keyOf(added);
      if (visited.has(key)) return;
      visited.add(key);
      if (!validationCache.has(key) && nodesVisited >= maxSearchNodes) {
        budgetExhausted = true;
        exhaustedSearch = false;
        return;
      }
      const validation = validateAdded(added);

      if (validation.legal) {
        if (!completionKeys.has(key)) {
          completionKeys.add(key);
          const { score, breakdown, explanation, value } = scoreCompletion(added, validation);
          completions.push({
            value,
            trade: buildTrade(added),
            addedPickMovements: [],
            addedDraftRightMovements: [],
            addedMovements: [...added].sort((a, b) =>
              a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0,
            ),
            validation,
            score,
            scoreBreakdown: breakdown,
            explanation,
          });
          if (firstLegalAddedPlayers === null) firstLegalAddedPlayers = added.length;
          if (completions.length >= collectionCap) {
            collectionCapped = true;
            exhaustedSearch = false;
          }
        }
        return;
      }

      const unfixable = validation.violations.filter((v) => !FIXABLE_RULES.has(v.rule));
      if (unfixable.length > 0) {
        for (const v of unfixable) unfixableRules.add(v.rule);
        return;
      }
      if (added.length >= limit) {
        if (limit < maxAdditionalPlayers && candidatesFor(added, validation).length > 0) {
          canGoDeeper = true;
        }
        return;
      }

      // Prune: hard-cap shortfall larger than the biggest salaries the team
      // could still send within this iteration's remaining moves; roster
      // overage larger than the remaining moves (each move out frees one
      // spot, receiving only makes it worse).
      const remaining = limit - added.length;
      for (const v of validation.violations) {
        if (v.rule === "hard-cap" && v.shortfall !== undefined) {
          const coverable = remainingSalaries(v.teamId, added)
            .slice(0, remaining)
            .reduce((sum, s) => sum + s, 0);
          if (coverable < v.shortfall) {
            if (limit < maxAdditionalPlayers) canGoDeeper = true;
            return;
          }
        }
        if (v.rule === "roster-size" && (v.shortfall ?? 0) > remaining) {
          if (limit < maxAdditionalPlayers) canGoDeeper = true;
          return;
        }
      }

      for (const candidate of candidatesFor(added, validation)) {
        if (budgetExhausted || collectionCapped) return;
        const { fit: _fit, ...movement } = candidate;
        dfs([...added, movement]);
      }
    };

    dfs([]);
    if (budgetExhausted || collectionCapped) break;
    if (firstLegalAddedPlayers === 0) {
      exhaustedSearch = false; // already legal: canonical answer, space unexplored
      break;
    }
    if (completions.length >= maxResults) {
      exhaustedSearch = false; // stopped at a fully-explored depth, deeper space unexplored
      break;
    }
    if (!canGoDeeper && limit < maxAdditionalPlayers) {
      // No frontier node could use another added player: space exhausted.
      // (Still need the final iteration's verdict if limit == maxAdditional.)
      break;
    }
  }


  // --- Pick stage (bounded, final) -----------------------------------------
  // Picks never fix salary/roster violations, so they are not part of the
  // player DFS. Two jobs: (a) rescue a base whose only violations are
  // Stepien by adding a held first into a stranded year; (b) single-pick
  // variants of legal completions as ranked alternatives. Candidates are
  // cheapest-first by pickScorePoints and hard-bounded.
  if (allowPicks && maxAdditionalPicks > 0) {
    const toAddedPick = (pick: DraftPick, fromTeamId: string, toTeamId: string): AddedPickMovement => ({
      pickId: pick.id,
      fromTeamId,
      toTeamId,
      year: pick.year,
      round: pick.round,
      conditional: pick.conditional ?? false,
      points: pickScorePoints(pick, seasonStartYear),
      ...(pick.description ? { description: pick.description } : {}),
    });
    const candidatePicks: { pick: DraftPick; fromTeamId: string; points: number }[] = [];
    for (const teamId of allowedTeamIds) {
      for (const pick of teamById.get(teamId)?.picks ?? []) {
        if (fixedPickIds.has(pick.id) || protectedPickIds.has(pick.id) || pick.frozen) continue;
        candidatePicks.push({ pick, fromTeamId: teamId, points: pickScorePoints(pick, seasonStartYear) });
      }
    }
    candidatePicks.sort((a, b) =>
      a.points !== b.points ? a.points - b.points : a.pick.id < b.pick.id ? -1 : 1,
    );

    const pushPickCompletion = (
      added: AddedMovement[],
      addedPicks: AddedPickMovement[],
      validation: ValidationResult,
    ) => {
      const key = keyOf(added, addedPicks);
      if (completionKeys.has(key)) return;
      completionKeys.add(key);
      const { score, breakdown, explanation, value } = scoreCompletion(added, validation, addedPicks);
      completions.push({
        value,
        trade: buildTrade(added, addedPicks),
        addedMovements: [...added].sort((a, b) => (a.playerId < b.playerId ? -1 : 1)),
        addedPickMovements: [...addedPicks].sort((a, b) => (a.pickId < b.pickId ? -1 : 1)),
        addedDraftRightMovements: [],
        validation,
        score,
        scoreBreakdown: breakdown,
        explanation,
      });
      if (firstLegalAddedPlayers === null) firstLegalAddedPlayers = added.length;
    };

    interface Base { added: AddedMovement[]; validation: ValidationResult }
    const bases: Base[] = [{ added: [], validation: validateAdded([]) }];
    const best = getBestAttempt();
    if (best && best.movements.length > 0) {
      bases.push({ added: best.movements, validation: validateAdded(best.movements) });
    }
    for (const c of completions.slice(0, maxResults)) {
      bases.push({ added: c.addedMovements, validation: c.validation });
    }

    // Same derivation as the validator's Stepien window (June offseason
    // shifts future drafts a year out); pre-0.11.1 this hardcoded +1 and
    // the rescue stage searched stranded years the validator disagreed with.
    const nextDraftYear =
      deriveSeasonCalendar(state.constants, state.date).nextDraftYear ??
      seasonStartYear + 1;
    for (const base of bases) {
      if (nodesVisited >= maxSearchNodes) { budgetExhausted = true; exhaustedSearch = false; break; }
      if (base.validation.legal) {
        // Ranked alternatives: cheapest single-pick additions, bounded.
        let tried = 0;
        for (const cand of candidatePicks) {
          if (tried >= 12 || nodesVisited >= maxSearchNodes) break;
          for (const toTeamId of allowedTeamIds) {
            if (toTeamId === cand.fromTeamId || tried >= 12) continue;
            tried += 1;
            const addedPicks = [toAddedPick(cand.pick, cand.fromTeamId, toTeamId)];
            const validation = validateAdded(base.added, addedPicks);
            if (validation.legal) pushPickCompletion(base.added, addedPicks, validation);
          }
        }
      } else if (base.validation.violations.every((v) => v.rule === "stepien")) {
        // Stepien rescue: a held first into a stranded year of the
        // violating team. Stranded = no held first that year or adjacent.
        const violatingTeamIds = [...new Set(base.validation.violations.map((v) => v.teamId))];
        for (const teamId of violatingTeamIds) {
          const yearsAfter = new Set(
            base.validation.teams.find((t) => t.teamId === teamId)?.firstRoundYearsAfter ?? [],
          );
          const strandedYears = new Set<number>();
          for (let y = nextDraftYear; y <= nextDraftYear + 6; y += 1) {
            if (!yearsAfter.has(y) && (!yearsAfter.has(y - 1) || !yearsAfter.has(y + 1))) {
              strandedYears.add(y);
            }
          }
          const rescueCandidates = candidatePicks
            .filter(
              (c) =>
                c.fromTeamId !== teamId &&
                c.pick.round === 1 &&
                !c.pick.conditional &&
                strandedYears.has(c.pick.year),
            )
            .slice(0, 20);
          for (const cand of rescueCandidates) {
            if (nodesVisited >= maxSearchNodes) break;
            const addedPicks = [toAddedPick(cand.pick, cand.fromTeamId, teamId)];
            const validation = validateAdded(base.added, addedPicks);
            if (validation.legal) {
              pushPickCompletion(base.added, addedPicks, validation);
            } else if (
              maxAdditionalPicks >= 2 &&
              validation.violations.every((v) => v.rule === "stepien")
            ) {
              for (const cand2 of rescueCandidates) {
                if (cand2.pick.id === cand.pick.id || nodesVisited >= maxSearchNodes) continue;
                const pair = [...addedPicks, toAddedPick(cand2.pick, cand2.fromTeamId, teamId)];
                const pairValidation = validateAdded(base.added, pair);
                if (pairValidation.legal) pushPickCompletion(base.added, pair, pairValidation);
              }
            }
          }
        }
      }
    }
    if (completions.some((c) => c.addedPickMovements.length > 0)) {
      notes.push("Pick additions were suggested in the final stage; pick points are a ranking heuristic (see pickScorePoints), not a value model.");
    }
  }

  // --- Draft-right stage (bounded, final) -----------------------------------
  // Draft rights fix no violation; they are throw-in sweeteners. Variants of
  // the best legal completions with one (or two) rights added, cheapest and
  // most recent first, hard-bounded like the pick stage.
  if (allowDraftRights && maxAdditionalDraftRights > 0 && completions.length > 0) {
    const candidateRights: { right: DraftRight; fromTeamId: string }[] = [];
    for (const teamId of allowedTeamIds) {
      for (const right of teamById.get(teamId)?.draftRights ?? []) {
        if (fixedDraftRightIds.has(right.id) || protectedDraftRightIds.has(right.id)) continue;
        candidateRights.push({ right, fromTeamId: teamId });
      }
    }
    candidateRights.sort((a, b) => {
      if (a.right.draftYear !== b.right.draftYear) return b.right.draftYear - a.right.draftYear;
      const pa = a.right.pickNumber ?? 99;
      const pb = b.right.pickNumber ?? 99;
      if (pa !== pb) return pa - pb;
      return a.right.id < b.right.id ? -1 : 1;
    });
    const toAddedRight = (
      right: DraftRight,
      fromTeamId: string,
      toTeamId: string,
    ): AddedDraftRightMovement => ({
      draftRightId: right.id,
      fromTeamId,
      toTeamId,
      playerName: right.playerName,
      draftYear: right.draftYear,
      ...(right.pickNumber !== undefined ? { pickNumber: right.pickNumber } : {}),
      points: COMPLETION_SCORE_WEIGHTS.perDraftRight,
    });
    const bases = [...completions]
      .sort((a, b) => a.score - b.score)
      .slice(0, maxResults);
    for (const base of bases) {
      if (nodesVisited >= maxSearchNodes) {
        budgetExhausted = true;
        exhaustedSearch = false;
        break;
      }
      let tried = 0;
      for (const cand of candidateRights) {
        if (tried >= 12 || nodesVisited >= maxSearchNodes) break;
        for (const toTeamId of allowedTeamIds) {
          if (toTeamId === cand.fromTeamId || tried >= 12) continue;
          tried += 1;
          const addedRights = [toAddedRight(cand.right, cand.fromTeamId, toTeamId)];
          const validation = validateAdded(
            base.addedMovements,
            base.addedPickMovements,
            addedRights,
          );
          if (!validation.legal) continue;
          const key = keyOf(base.addedMovements, base.addedPickMovements, addedRights);
          if (completionKeys.has(key)) continue;
          completionKeys.add(key);
          const { score, breakdown, explanation, value } = scoreCompletion(
            base.addedMovements,
            validation,
            base.addedPickMovements,
            addedRights,
          );
          completions.push({
            value,
            trade: buildTrade(base.addedMovements, base.addedPickMovements, addedRights),
            addedMovements: base.addedMovements,
            addedPickMovements: base.addedPickMovements,
            addedDraftRightMovements: addedRights,
            validation,
            score,
            scoreBreakdown: breakdown,
            explanation,
          });
        }
      }
    }
    if (completions.some((c) => c.addedDraftRightMovements.length > 0)) {
      notes.push("Draft-right throw-ins were suggested as variants of legal completions (3 pts each).");
    }
  }

  completions.sort((a, b) => {
    if (a.score !== b.score) return a.score - b.score;
    const ka = keyOf(a.addedMovements, a.addedPickMovements, a.addedDraftRightMovements);
    const kb = keyOf(b.addedMovements, b.addedPickMovements, b.addedDraftRightMovements);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });

  const returned = completions.slice(0, maxResults);
  for (const c of returned) {
    c.value.rationale = tradeRationale(state, c.trade, {
      lineup: c.value.lineup,
      fairnessLabel: c.value.fairness.label,
    });
  }
  const result: CompletionSearchResult = {
    completions: returned,
    diagnostics: {
      nodesVisited,
      maxResults,
      maxAdditionalPlayers,
      exhaustedSearch,
      budgetExhausted,
      firstLegalAddedPlayers,
      allowedTeamIds,
      ranking,
      usedDefaultValuation: completions.some(
        (c) => c.value.valuation.usedDefaultValuation,
      ),
      notes,
    },
  };

  if (result.completions.length === 0) {
    const partialValidation = validateAdded([]);
    const partialUnfixable = partialValidation.violations.filter(
      (v) => !FIXABLE_RULES.has(v.rule),
    );
    const best = getBestAttempt();
    const closest = best?.violations.map((v) => v.detail).join(" ") ?? "";
    let summary: string;
    if (budgetExhausted) {
      summary =
        `No legal completion found before the search budget of ${maxSearchNodes} validations ` +
        `was exhausted (maxAdditionalPlayers=${maxAdditionalPlayers}). This does not prove none ` +
        `exists; raise maxSearchNodes or maxAdditionalPlayers, or protect fewer players. ` +
        `Closest attempt still had: ${closest}`;
    } else if (partialUnfixable.length > 0) {
      summary =
        `The partial trade itself contains violations adding players cannot fix: ` +
        partialUnfixable.map((v) => `[${v.rule}] ${v.detail}`).join(" ") +
        (!allowPicks && partialUnfixable.every((v) => v.rule === "stepien")
          ? " Stepien is the one violation a pick can fix: retry with options.allowPicks to search for a held first into a stranded year."
          : allowPicks && partialUnfixable.every((v) => v.rule === "stepien")
            ? " No held first among the allowed teams cures it within maxAdditionalPicks; allow a facilitator holding one, or raise maxAdditionalPicks."
            : "");
    } else {
      summary =
        `No legal completion exists within ${maxAdditionalPlayers} added player(s) moving ` +
        `between ${allowedTeamIds.join(", ") || "the partial trade's teams"}` +
        (facilitatorIds.length === 0
          ? " (no facilitator teams allowed; allowFacilitatorTeams may unlock one)"
          : "") +
        `. Closest attempt still had: ${closest}`;
    }
    result.failure = {
      summary,
      bestAttemptViolations: best?.violations ?? [],
      bestAttemptAddedPlayers: best?.addedPlayers ?? 0,
      unfixableRules: [...unfixableRules].sort(),
    };
  }

  return result;
}
