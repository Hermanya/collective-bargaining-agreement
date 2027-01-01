import {
  completeTrade,
  type TradeCompletion,
} from "./complete.ts";
import type {
  LeagueState,
  Player,
  TeamState,
  Trade,
  ValidationResult,
} from "./types.ts";
import { fmt, validateTrade } from "./validate.ts";
import {
  ARCHETYPE_CONSTANTS,
  archetypeSimilarityPenalty,
  classifyArchetype,
  type ArchetypeProfile,
} from "./archetype.ts";
import {
  LINEUP_CONSTANTS,
  bestFive,
  playerRoles,
  type LineupFitResult,
} from "./lineup.ts";
import { blockedTradeSignal } from "./blocked.ts";
import {
  ABSORPTION_CONSTANTS,
  absorptionOptions,
  teamAbsorptionInventory,
  type AbsorptionOption,
} from "./absorption.ts";
import {
  tradeRationale,
  type TradeRationale,
} from "./rationale.ts";
import {
  DEFAULT_SURPLUS_CONSTANTS,
  defaultSurplusProfile,
  evaluateTrade,
  isUnpricedYouth,
  pickCurveValueDollars,
  valuePick,
  valuePlayer,
  type TradeValueEvaluation,
  type ValuationOptions,
} from "./value.ts";
import {
  SIGN_AND_TRADE_CONSTANTS,
  estimateNextContract,
  projectOffseasonState,
  signAndTradeEligible,
  signAndTradeOptions,
} from "./signandtrade.ts";
import {
  createdProtectedPick,
  createdSwapRight,
  describeCreatedRight,
  valueProtectedPick,
  valueSwapRight,
} from "./pickcurrency.ts";

/**
 * Most-likely-trades generation: given a focus team and/or player, propose
 * ranked, legal, plausibly-fair trade packages unprompted — the fan-facing
 * "most likely trades involving my team" feed, as an agent tool.
 *
 * This is transparent heuristics, not ML and not reporting. There is no
 * transaction-history training set in this package; the signals below
 * are only what cap-sheet, contract-length, reported-health, and
 * basketball-fit data support, each one documented and exported in the
 * result. Fit data (0.11.0: position, age, season-to-date
 * minutes/usage/scoring/efficiency facts, team standings) adds a fit
 * component to plausibility — usage overlap, minutes/position role
 * realism, age vs team direction — and standings refine the
 * buyer/seller archetypes. Statistics are facts, not a rating; no
 * composite player value is bundled. Contract years (0.9.0) add
 * expiring-contract movability, a signed-extension discount, and an
 * extension-eligible uncertainty flag where sourced. Plausibility ranks
 * constructions by how well they fit those signals; it is not a
 * probability and says nothing about what any front office intends.
 * Caller-asserted market preferences (options.values[].marketPreference)
 * also move headline movability; the library asserts no preference
 * itself. Reported health (0.10.0, Player.health) suppresses headline
 * movability by status — season-ending and long-term out near zero,
 * short-term out scaled by days to the reported return, questionable
 * mildly — except the explicit focus player, whom the caller asked
 * about directly. Long-term-out players are also protected from filler
 * suggestions. Absence of health data is unknown, never healthy.
 *
 * Method: score every team on cap-sheet, contract, health, fit and
 * standings signals (apron pressure, buyer / seller / facilitator
 * archetypes, pick and trade-exception inventory, roster salary/position
 * shape, usage concentration, restriction-expiry wave, unmodelled-payroll
 * gap). Rank partner teams by complementary pressure, seed headline
 * movements (acquire a partner's movable high-salary player; sell a focus
 * team's movable mid-size contract; or move the focus player), and run
 * each seed through the completion search so every generated trade is
 * engine-legal with a value-fairness evaluation attached. Rank by
 * plausibility = fairness + pressure fit + headline movability +
 * basketball fit + simplicity (published weights), breakdown shown.
 *
 * Star protection: each team's top two salaries are protected from being
 * suggested as filler, and a focus team's top two are never seeded as
 * outgoing — unless the player is the explicit focus player. A partner's
 * star can still be the headline acquisition; that is the point of the
 * feed. Set options.protectStars=false to disable.
 *
 * Common-sense protection (0.12.0): top-two-salary protection alone let
 * the Toronto feed propose RJ Barrett for Cameron Boozer + Ty Jerome —
 * a 19-year-old cornerstone on a rookie deal and Memphis's leading
 * scorer, suggested as salary filler because neither is a top-two
 * salary. Cornerstones (young starter profile, unpriced lottery youth
 * with too small a sample to value, or modelled default surplus above
 * the published threshold) and team scoring leaders are
 * now protected from filler suggestions and discounted as headlines,
 * with documented exemptions for scoring leaders (expiring, age 32+,
 * rebuilding team — those leaders do move). The explicit focus player
 * is always excepted: asking about Boozer directly still works.
 *
 * Archetypes (0.15.0): every player carries a labelled heuristic
 * archetype from fit facts (see archetype.ts), and plausibility is
 * multiplied by an archetype similarity factor computed from the
 * completed trade — a headline replicating an outgoing player's
 * archetype without a clear upgrade (Ingram for Barrett: same
 * high-usage midrange wing, older, no more efficient) is penalized,
 * as is duplicating the destination's remaining top-usage archetype.
 * An archetype change (Hunter's low-usage efficiency for Barrett's
 * volume) is not.
 */

/**
 * Canonical identity of a trade (0.12.2), independent of seed direction,
 * headline, side order, and array order: sorted per-team outgoing player
 * ids with destinations, pick ids (both movement forms) with
 * destinations, draft-right movements, cash, waivers, and sign-and-trade
 * terms. Two constructions of the same deal — seeded from either side —
 * produce the same key.
 */
export function canonicalTradeKey(trade: Trade): string {
  const teamIds = trade.sides.map((s) => s.teamId);
  const inferredDestination = (fromTeamId: string): string =>
    teamIds.length === 2 ? (teamIds.find((id) => id !== fromTeamId) ?? "?") : "?";
  const parts: string[] = [];
  for (const side of [...trade.sides].sort((a, b) => (a.teamId < b.teamId ? -1 : 1))) {
    for (const id of [...side.outgoingPlayerIds].sort()) {
      parts.push(
        `player:${side.teamId}>${trade.playerDestinations?.[id] ?? inferredDestination(side.teamId)}:${id}`,
      );
    }
    for (const id of [...(side.outgoingPickIds ?? [])].sort()) {
      parts.push(
        `pick:${side.teamId}>${trade.pickDestinations?.[id] ?? inferredDestination(side.teamId)}:${id}`,
      );
    }
    if (side.cashOut) parts.push(`cash:${side.teamId}:${side.cashOut}`);
    if (side.waivedCount) parts.push(`waived:${side.teamId}:${side.waivedCount}`);
  }
  for (const m of trade.pickMovements ?? []) {
    parts.push(`pick:${m.fromTeamId}>${m.toTeamId}:${m.pickId}`);
  }
  for (const m of trade.draftRightMovements ?? []) {
    parts.push(`rights:${m.fromTeamId}>${m.toTeamId}:${m.draftRightId}`);
  }
  for (const [playerId, terms] of Object.entries(trade.signAndTrades ?? {})) {
    parts.push(`sign-and-trade:${playerId}:${JSON.stringify(terms)}`);
  }
  return parts.sort().join("|");
}

/**
 * Player-movement identity only (0.12.2): who goes where, ignoring
 * pick/cash/waiver sweeteners. Generation collapses variants that differ
 * only by a throw-in pick — the Toronto feed showed De'Andre Hunter for
 * RJ Barrett twice, once with a 2030 second-rounder attached, reading as
 * an exact duplicate. The highest-plausibility variant is kept;
 * completeTrade still returns pick variants to callers who ask.
 */
export function playerMovementKey(trade: Trade): string {
  const teamIds = trade.sides.map((s) => s.teamId);
  const inferredDestination = (fromTeamId: string): string =>
    teamIds.length === 2 ? (teamIds.find((id) => id !== fromTeamId) ?? "?") : "?";
  return trade.sides
    .flatMap((side) =>
      side.outgoingPlayerIds.map(
        (id) =>
          `${side.teamId}>${trade.playerDestinations?.[id] ?? inferredDestination(side.teamId)}:${id}`,
      ),
    )
    .sort()
    .join("|");
}

export interface GenerateTradesOptions {
  /** Focus team id, e.g. "TOR". With focusPlayerId on another team, seeds
   *  acquiring that player to this team. */
  focusTeamId?: string;
  /** Focus player id, e.g. "anthony-davis". Alone: packages moving him to
   *  the best-fit partners. With his own team as focusTeamId: same. */
  focusPlayerId?: string;
  /** Max generated trades returned. Default 5. */
  maxResults?: number;
  /** Caller player values for fairness ranking (see value.ts). Without
   *  them the labelled heuristic surplus default applies and fairness
   *  measures modelled surplus. */
  values?: ValuationOptions["values"];
  dollarsPerWin?: number;
  expectedSlots?: Record<string, number>;
  /** Availability-discount tuning for fairness evaluation (see value.ts).
   *  Default on for caller values; false disables. */
  availabilityDiscount?: ValuationOptions["availabilityDiscount"];
  /** Age-curve tuning for fairness evaluation (see value.ts). Default
   *  on for the default valuation only. */
  ageCurve?: ValuationOptions["ageCurve"];
  /** Heuristic default surplus model for fairness evaluation (0.12.0,
   *  see value.ts). Default true; false restores salary-as-value. */
  defaultSurplusModel?: ValuationOptions["defaultSurplusModel"];
  /** Player ids never suggested moving (in addition to star protection). */
  protectedPlayerIds?: string[];
  /** Protect each team's top two salaries — plus cornerstones and
   *  scoring leaders (0.12.0 common-sense protection) — from
   *  filler/seed suggestions (focus player excepted). Default true. */
  protectStars?: boolean;
  /** Total completion-search validation budget across all seeds. Seeds are
   *  tried best-first; the budget cuts the tail, and diagnostics say so.
   *  Default 25000. */
  maxSearchNodes?: number;
  /** Consolidation seeds (0.13.0): expiring/mid-size salary as ballast
   *  plus held first(s) and/or a young player aimed at a seller/rebuild
   *  team's best movable player — the realistic path for a contract
   *  like RJ Barrett's, which has no straight-swap market. Applies to
   *  the focus-team feed and when the focus player is on the focus
   *  team (he is the ballast). Default true. */
  consolidation?: boolean;
  /** Salary-dump seeds (0.14.0): attach pick(s) to escape a
   *  negative-surplus contract into a cap-space / trade-exception
   *  team's absorption. Focus-team feed and focus player on the focus
   *  team. Default true. */
  salaryDump?: boolean;
  /** Three-team facilitator route (0.21.0): when a two-team seed fails
   *  legality or its price is blocked (lean-or-worse fairness, roster
   *  pressure), retry through a bounded pool of facilitator teams
   *  (cap room / trade exception / open spots, rebuild-leaning) who
   *  absorb a contract for second-round compensation. Labelled
   *  kind="three-team" with a facilitator anatomy block.
   *  Default true. */
  threeTeam?: boolean;
  /** Absorption route (0.25.0): a contract absorbed whole into a
   *  partner's cap room / traded player exception (or into the focus
   *  team's), compensation picks priced from modelled surplus —
   *  expiring and positive-surplus contracts included, unlike
   *  salary-dump. Labelled kind="absorption". Default true. */
  absorption?: boolean;
  /** Sign-and-trade route (0.26.0): expiring/pending-FA candidates
   *  re-signed next summer and traded immediately, evaluated on a
   *  projected next-season state (labelled scenario). Labelled
   *  kind="sign-and-trade". Default true. */
  signAndTrade?: boolean;
}

export interface TeamSignals {
  teamId: string;
  payroll: number;
  hardCap: TeamState["hardCap"];
  /** Dollars under the hard cap, when hard-capped. */
  hardCapRoom: number | null;
  roomUnderFirstApron: number;
  roomUnderSecondApron: number;
  capRoom: number;
  apronTier:
    | "under cap"
    | "over cap"
    | "taxpayer"
    | "above first apron"
    | "above second apron";
  /** 0..1 payroll pressure: (payroll - cap) / (secondApron - cap),
   *  clamped, plus a tight-hard-cap bump. */
  pressure: number;
  /** Archetype scores, each 0..1, from the signals below. */
  buyerScore: number;
  sellerScore: number;
  facilitatorScore: number;
  heldFirstRoundPicks: number;
  heldFirstRoundYears: number[];
  tradeExceptionCount: number;
  largestTradeException: number;
  totalTradeExceptions: number;
  /** Payroll minus modelled player salaries: dead money + unlikely
   *  bonuses the snapshot does not itemise. */
  unmodelledPayrollGap: number;
  rosterCount: number;
  openRosterSpots: number;
  /** Roster shape by salary tier (positional need lives in fitSignals). */
  salaryTiers: { max: number; mid: number; small: number; minimum: number };
  /** Share of payroll in the two largest salaries (concentration). */
  topTwoSalaryShare: number;
  /** Players currently ineligible whose restriction expires within the
   *  next 45 days (the Jan 15 eligibility wave in-season). */
  restrictionsExpiringSoon: { playerId: string; playerName: string; date: string }[];
  currentlyIneligibleCount: number;
  /** Contract-length signals (0.9.0), from Player.contract where modelled.
   *  Players without contract data count only in `unmodelled`. */
  contractSignals: {
    modelled: number;
    unmodelled: number;
    /** Expiring contracts (1 year remaining), salary descending. */
    expiring: { playerId: string; playerName: string; salary: number }[];
    expiringSalary: number;
    /** Players with a signed extension on the books. */
    extensionSigned: { playerId: string; playerName: string }[];
    /** Extension-eligible with the decision outstanding, where sourced. */
    extensionEligible: { playerId: string; playerName: string }[];
  };
  /** Reported-health signals (0.10.0), from Player.health where modelled.
   *  Players with no health data count only in `unmodelled` (unknown,
   *  never asserted healthy); history-only players count in
   *  `historyModelled` with unknown current status. */
  healthSignals: {
    modelled: number;
    unmodelled: number;
    historyModelled: number;
    questionable: { playerId: string; playerName: string; injury?: string }[];
    out: { playerId: string; playerName: string; injury?: string; expectedReturn?: string }[];
    seasonEnding: { playerId: string; playerName: string; injury?: string }[];
    /** Salary currently listed out or season-ending. */
    salaryOut: number;
  };
  topSalaries: { playerId: string; playerName: string; salary: number }[];
  /** Standings facts (0.11.0) when modelled, with derived direction.
   *  Direction label from win percentage; directionScore blends win
   *  percentage (0.7) with payroll pressure (0.3) — a capped-out loser
   *  and a cheap winner are different kinds of buyer. Absent standings:
   *  direction "unknown", score from payroll pressure alone. */
  standings?: {
    wins: number;
    losses: number;
    winPct: number;
    conference?: "East" | "West";
    conferenceRank?: number;
    asOf?: string;
  };
  direction: "contender" | "playoff" | "play-in" | "rebuild" | "unknown";
  directionScore: number;
  /** Basketball-fit signals (0.11.0) from Player.fit where modelled.
   *  Players without fit data count only in `unmodelled`. */
  fitSignals: {
    modelled: number;
    unmodelled: number;
    /** Roster counts by primary position (all modelled players). */
    positionCounts: Record<string, number>;
    /** Rotation counts by primary position (15+ mpg). */
    rotationPositionCounts: Record<string, number>;
    /** Highest-usage players (usageRate desc, minutes tiebreak). */
    topUsage: { playerId: string; playerName: string; usageRate: number; minutesPerGame?: number }[];
    /** Sum of the top two usage rates: how concentrated possessions are. */
    usageTopTwo: number;
    /** Minutes-weighted average age of modelled rotation players. */
    rotationAverageAge?: number;
    /** Team scoring leader by points per game (0.12.0; 10+ games).
     *  Protected from filler suggestions unless expiring / age 32+ /
     *  rebuilding — a leading scorer is not salary ballast. */
    scoringLeader?: { playerId: string; playerName: string; pointsPerGame: number };
    /** Cornerstone-profile / high-modelled-surplus players (0.12.0),
     *  protected from filler/headline suggestions. */
    cornerstonePlayerIds: string[];
    /** Young cheap players on a rebuilding team (0.12.2): age <25,
     *  salary <= $10M, 2+ years of control, team win% below the
     *  rebuilding threshold. Protected from filler suggestions — a
     *  losing team does not waste its cheap youth as salary ballast
     *  attached to a veteran it is moving. */
    youngRebuildProtectedIds: string[];
  };
  notes: string[];
}

export interface PlausibilityBreakdown {
  /** 0..100, higher is more plausible. Weighted sum of the components. */
  score: number;
  components: {
    /** 1 / (1 + imbalance / $12M) under the supplied values. */
    fairness: number;
    /** Partner complementarity for this seed kind (archetypes + pressure
     *  difference). */
    pressureFit: number;
    /** Headline player's movability (salary band, restrictions, star
     *  status). */
    movability: number;
    /** Basketball fit of the headline at the destination (0.11.0):
     *  usage overlap, minutes/position role realism, age vs direction.
     *  Neutral 0.5 sub-scores where fit data is unmodelled. */
    fit: number;
    /** Lineup fit (0.18.0): best-five role coverage delta for the
     *  destination, complementarity vs remaining roster, minutes
     *  unlocks, versatility credit. 0.5 = neutral. */
    lineup: number;
    /** Fewer movements and teams score higher. */
    simplicity: number;
  };
  /** Fit sub-score breakdown (0.11.0), each 0..1. */
  fitBreakdown: FitBreakdown;
  weights: typeof GENERATION_WEIGHTS;
  /** Archetype similarity factor (0.15.0): multiplies the weighted
   *  score. 1 = no duplication; below 1 when the headline replicates
   *  an outgoing player's archetype without a clear upgrade (the
   *  Ingram-for-Barrett replica trade) or duplicates the destination's
   *  remaining top-usage archetype. Salary dumps are exempt. */
  archetypeFactor: number;
  /** Fact lines behind archetypeFactor. */
  archetypeDetail: string[];
  /** Lineup-fit result for the completed trade (0.18.0), all teams. */
  lineup: LineupFitResult;
  /** Blocked-player minutes-arbitrage nudge (0.20.0), 0..0.03,
   *  added inside the weighted sum before archetype factor. */
  blockedBonus: number;
  /** Facilitator compensation fairness (0.21.0), 0..0.02: three-team
   *  deals where the facilitator's net surplus after compensation
   *  lands near zero earn a capped nudge; uncompensated absorption
   *  earns none. 0 for two-team deals. */
  facilitatorBonus: number;
}

export interface FitBreakdown {
  /** 1 = headline usage slots into destination's existing usage;
   *  low = possessions already concentrated (the DeRozan-in-Denver
   *  problem). Neutral 0.5 without usage data. */
  usageOverlap: number;
  /** 1 = clear minutes/position opening; low = entrenched
   *  same-position starter already there. Neutral 0.5 without data. */
  minutesRole: number;
  /** 1 = headline age matches destination direction (contender prime,
   *  rebuild youth). Neutral 0.5 without age/standings. */
  ageWindow: number;
  weights: typeof FIT_COMPONENT_WEIGHTS;
  /** Fact lines behind the sub-scores. */
  detail: string[];
}

export interface GeneratedTrade {
  kind: "acquire" | "sell" | "focus-player" | "consolidation" | "salary-dump" | "absorption" | "three-team" | "sign-and-trade";
  headline: {
    playerId: string;
    playerName: string;
    fromTeamId: string;
    toTeamId: string;
    salary: number;
    movability: number;
    /** Contract-length facts when modelled: years remaining incl. current,
     *  free-agency summer, expiring flag, signed-extension and
     *  extension-eligible flags. */
    contract?: {
      yearsRemaining: number;
      freeAgencyYear: number;
      expiring: boolean;
      extensionSigned: boolean;
      extensionEligible: boolean;
    };
    /** Reported health facts when modelled: status (absent = unknown),
     *  injury and expected return in reported language, and games
     *  missed over the last three completed seasons when history is
     *  modelled. */
    health?: {
      status?: string;
      injury?: string;
      expectedReturn?: string;
      gamesMissedLast3Seasons?: number;
    };
    /** Basketball-fit facts when modelled (0.11.0): position, age,
     *  season-to-date minutes/usage/scoring/efficiency. Statistics,
     *  not a rating. */
    fit?: {
      position?: string;
      age?: number;
      games?: number;
      minutesPerGame?: number;
      usageRate?: number;
      pointsPerGame?: number;
      trueShootingPct?: number;
    };
    /** Archetype classification (0.15.0): labelled heuristic from fit
     *  facts + salary/contract tags; proxy limits in the label. */
    archetype: ArchetypeProfile;
  };
  partnerTeamId: string;
  /** Three-team anatomy (0.21.0, kind="three-team" only): the
   *  facilitator team, players rerouted to it, pick compensation it
   *  receives, the seed kind it grew from, and what blocked the
   *  two-team version. */
  facilitator?: {
    facilitatorTeamId: string;
    absorbedPlayerIds: string[];
    compensationPickIds: string[];
    baseKind: string;
    trigger: "two-team-illegal" | "blocked-price" | "roster-pressure";
    /** Facilitator net surplus after compensation, modelled dollars. */
    facilitatorNetSurplus: number;
  };
  /** Consolidation package anatomy (0.13.0, kind="consolidation"
   *  only): the salary ballast, young player(s) and pick(s) seeded
   *  with the target headline. Completion may add further movements;
   *  those are in addedMovements. */
  consolidation?: {
    ballastPlayerIds: string[];
    youngPlayerIds: string[];
    pickIds: string[];
    targetPlayerId: string;
  };
  /** Salary-dump anatomy (0.14.0, kind="salary-dump" only): the
   *  contract being escaped, pick(s) attached as compensation, and
   *  the absorption route at the partner (cap room or a named trade
   *  exception). */
  salaryDump?: {
    dumpPlayerId: string;
    pickIds: string[];
    absorption: "cap-room" | "trade-exception";
    tradeExceptionId?: string;
  };
  /** Absorption anatomy (0.25.0, kind="absorption" only): who absorbs
   *  the contract whole, via cap room or a named exception (amount /
   *  expiry / origin), pick compensation and who pays it, waivers the
   *  absorber needs for roster room. */
  absorption?: {
    senderTeamId: string;
    absorberTeamId: string;
    route: "cap-room" | "trade-exception";
    tradeExceptionId?: string;
    exceptionAmount?: number;
    exceptionExpires?: string;
    exceptionOrigin?: string;
    compensationPickIds: string[];
    compensationFrom: "sender" | "absorber" | "none";
    waiversNeeded: number;
    /** Created swap/protected rights in the compensation (0.26.0),
     *  labelled with modelled values — smaller denominations than a
     *  clean first. Their ids also appear in compensationPickIds. */
    compensationRights?: { label: string; value: number }[];
  };
  /** Sign-and-trade anatomy (0.26.0, kind="sign-and-trade" only):
   *  the projected offseason deal — new-contract estimate, receiver
   *  hard-cap line, return shape. Validation/value are on the
   *  projected next-season state, not the input state. */
  signAndTrade?: {
    projectedSeason: string;
    firstYearSalary: number;
    years: number;
    totalValue: number;
    previousSalary: number;
    baseYearCompensation: boolean;
    destinationPayrollAfter: number;
    projectedFirstApron: number;
    returnPlayerIds: string[];
    compensation: { label: string; value: number }[];
    createdExceptionAmount: number;
    detail: string;
  };
  /** Full legal trade; feed back into validateTrade/evaluateTrade. */
  trade: Trade;
  validation: ValidationResult;
  value: TradeValueEvaluation;
  plausibility: PlausibilityBreakdown;
  /** Plain-language rationale lines (0.19.0): problem-solved-per-team
   *  lines first (what problem each side solves, whose game it
   *  maximizes, honest why-not), then signal fact lines. Facts from
   *  the state only; no rumours, no invented intent. */
  rationale: string[];
  /** Structured problem-solved-per-team rationale (0.19.0). */
  problemSolved: TradeRationale;
  /** Movements the completion search added beyond the headline seed. */
  addedMovements: TradeCompletion["addedMovements"];
  addedPickMovements: TradeCompletion["addedPickMovements"];
}

export interface GenerateTradesResult {
  trades: GeneratedTrade[];
  focus: { teamId: string | null; playerId: string | null };
  /** Signals for the focus team (or focus player's team). */
  focusSignals: TeamSignals | null;
  /** Signals for every team that appears as a partner in the results. */
  partnerSignals: Record<string, TeamSignals>;
  diagnostics: {
    seedsTried: number;
    seedsWithCompletions: number;
    nodesVisited: number;
    budgetExhausted: boolean;
    protectedStarIds: string[];
    /** Cornerstones protected from filler/headline suggestions
     *  (0.12.0; empty when protectStars is false). */
    protectedCornerstoneIds: string[];
    /** Scoring leaders protected from filler suggestions (0.12.0,
     *  exemptions applied; empty when protectStars is false). */
    protectedScoringLeaderIds: string[];
    /** Young cheap players on rebuilding teams protected from filler
     *  suggestions (0.12.2; empty when protectStars is false). */
    protectedYoungRebuildIds: string[];
    usedDefaultValuation: boolean;
    /** Consolidation seeds constructed / with legal completions
     *  (0.13.0; zero when options.consolidation is false). */
    consolidationSeeds: number;
    consolidationSeedsWithCompletions: number;
    /** Salary-dump seeds constructed / with legal completions
     *  (0.14.0; zero when options.salaryDump is false). */
    salaryDumpSeeds: number;
    absorptionSeeds: number;
    absorptionSeedsWithCompletions: number;
    /** Sign-and-trade seeds constructed / with legal projected
     *  completions (0.26.0; zero when options.signAndTrade false). */
    signAndTradeSeeds: number;
    signAndTradeSeedsWithCompletions: number;
    salaryDumpSeedsWithCompletions: number;
    /** Three-team facilitator route (0.21.0): bounded attempts,
     *  attempts yielding a legal three-team deal, and the candidate
     *  facilitator pool (room/spots/direction pre-filter). */
    threeTeamAttempts: number;
    threeTeamWithCompletions: number;
    facilitatorCandidates: string[];
    /** Headline player ids the facilitator route attempted, in order. */
    threeTeamAttemptedHeadlines: string[];
    signalsUsed: string[];
    missingSignals: string[];
    disclaimer: string;
    notes: string[];
  };
}

/** Plausibility weights, exported so agents can explain or re-rank.
 *  0.11.0 rebalanced to make room for the fit component (was fairness
 *  0.35 / pressureFit 0.30 / movability 0.20 / simplicity 0.15). */
export const GENERATION_WEIGHTS = {
  fairness: 0.28,
  pressureFit: 0.23,
  movability: 0.13,
  fit: 0.18,
  lineup: 0.08,
  simplicity: 0.1,
} as const;

/** Fit sub-score weights inside the plausibility fit component. */
export const FIT_COMPONENT_WEIGHTS = {
  usageOverlap: 0.4,
  minutesRole: 0.3,
  ageWindow: 0.3,
} as const;

/** Fit scoring constants (0.11.0), exported for inspection. All are
 *  labelled heuristics over published statistics, not fitted values. */
export const FIT_CONSTANTS = {
  /** Usage overlap: headline usage + destination top-two usage at or
   *  below this total is no overlap concern; each point above costs
   *  1/usageOverlapScale of the sub-score. A 21.5% usage scorer joining
   *  a team whose top two already use 60% of possessions scores ~0.45;
   *  joining a team at 45% scores 1. */
  usageOverlapFreeTotal: 72,
  usageOverlapScale: 40,
  /** Headline usage below this is a role player: overlap barely binds. */
  usageRolePlayerCeiling: 18,
  /** Minutes/role: destination same-position minutes scale; a
   *  starter-minutes headline scores 1.25 - rotationMinutes/this, so
   *  ~19 mpg of same-position rotation is a clear opening and ~94 mpg
   *  (starter + two backups) is fully crowded. */
  entrenchedPositionMinutes: 75,
  /** Headline minutes at/above this count as starter minutes. */
  starterMinutes: 28,
  /** Age window: ideal age centre by direction label. Score falls
   *  1/ageWindowScale per year away from the centre. */
  idealAgeByDirection: { contender: 29, playoff: 28, "play-in": 27, rebuild: 24 },
  ageWindowScale: 14,
} as const;

/** Consolidation seeding constants (0.13.0), exported for inspection.
 *  A consolidation seed aims a focus team's expiring/mid-size salary
 *  (ballast) plus held first-round pick(s) and/or a young player at a
 *  seller/rebuild team's best movable player. Pick count is sized to
 *  the modelled gross-value gap (target gross minus ballast gross;
 *  multi-year surplus of max deals is deeply negative and would size
 *  zero picks, which is not a consolidation) with at least one first
 *  when held, so packages land near fairness instead of theft; picks are
 *  spaced at least two years apart so the seed itself respects Stepien
 *  shape. Cornerstone / scoring-leader / young-rebuild protections
 *  apply to targets exactly as to acquire headlines. */
export const CONSOLIDATION_CONSTANTS = {
  /** Ballast salary floor: below this the contract is not matching
   *  currency for a star-tier target. */
  ballastMinSalary: 15_000_000,
  /** Target salary floor (star tier). */
  targetMinSalary: 25_000_000,
  /** Target must out-earn the ballast by at least this factor — a
   *  consolidation upgrades, it does not swap sideways. */
  targetSalaryMultiple: 1.1,
  /** Max held firsts seeded in one package. */
  maxPicks: 3,
  /** Young throw-in: age at/below this, salary at/below the cap, and
   *  never a protected cornerstone. */
  youngMaxAge: 24,
  youngMaxSalary: 12_000_000,
  /** Partner teams considered, best seller-fit first. */
  maxPartners: 10,
  /** Targets seeded per partner. */
  maxTargetsPerPartner: 2,
  /** Ballast contracts seeded in the focus-team feed. */
  maxBallast: 2,
} as const;

/** Salary-dump seeding constants (0.14.0), exported for inspection.
 *  A dump seed attaches pick(s) to a negative-surplus contract and
 *  sends it into a partner's cap room or trade exception. Candidates
 *  are mid-size-or-larger, multi-year, modelled current-season and
 *  total surplus both clearly negative, and not protected classes
 *  (cornerstone/scoring-leader/young-rebuild/top-two salary): young
 *  max-extension players price deeply negative on multi-year surplus
 *  and are not dumps. Pick compensation is sized to the
 *  max(current-season shortfall, 35% of total surplus shortfall) —
 *  escaping four years costs more than escaping one — cheapest held
 *  picks first; fairness evaluation still uses total
 *  multi-year surplus, so dump packages often read lean/lopsided —
 *  escaping the future years is the point, and rationale says so. */
export const SALARY_DUMP_CONSTANTS = {
  dumpMinSalary: 10_000_000,
  dumpMaxSalary: 40_000_000,
  /** Current-season surplus at/below this (negative dollars). */
  maxCurrentSeasonSurplus: -5_000_000,
  /** Total multi-year surplus at/below this. */
  maxTotalSurplus: -10_000_000,
  /** Age floor unless expiring: young negative-surplus is upside. */
  minAge: 26,
  maxPicks: 3,
  maxPartners: 8,
  maxDumpCandidates: 2,
} as const;

/** Three-team facilitator constants (0.21.0), exported for
 *  inspection. The route is deliberately bounded: a pre-filtered
 *  candidate pool (absorption capacity + open spots, rebuild-leaning,
 *  apron-discounted), a capped number of attempts per feed, and a
 *  per-attempt node budget — facilitator search is the compute-hungry
 *  part, so it only runs when the two-team version failed legality
 *  or its price is blocked. Compensation is second-round scale:
 *  absorbing a contract for a first is a salary dump, not
 *  facilitation. A facilitator netting worse than the floor after
 *  compensation is not a plausible volunteer and the deal is
 *  dropped, however legal. */
export const FACILITATOR_CONSTANTS = {
  /** Candidate pool size after pre-filtering. */
  maxCandidates: 6,
  /** Facilitators offered to one completion search. */
  maxPerAttempt: 3,
  /** Attempts per generateTrades call. */
  maxAttempts: 8,
  /** Completion-search node budget per attempt. */
  nodeBudgetPerAttempt: 700,
  /** Imbalance above which a two-team price counts as blocked. */
  blockedImbalanceDollars: 8_000_000,
  /** Max second-round picks attached as facilitator compensation. */
  maxCompensationPicks: 2,
  /** Facilitator net-surplus floor after compensation (modelled $). */
  facilitatorNetFloor: -14_000_000,
  /** Net within this band of zero earns the plausibility nudge. */
  compensatedBandDollars: 8_000_000,
} as const;

/** Absorption seeding constants (0.25.0), exported for inspection.
 *  A contract absorbed whole into cap room / a traded player
 *  exception, priced in picks from modelled surplus (see
 *  absorption.ts). Unlike salary-dump (0.14.0) this covers expiring
 *  contracts and positive-surplus assets the absorber buys, and runs
 *  in both directions (focus team sends, focus team absorbs). */
export const ABSORPTION_GENERATION_CONSTANTS = {
  minSalary: 5_000_000,
  maxSalary: 45_000_000,
  maxCandidates: 3,
  maxAbsorbersPerCandidate: 3,
  maxCompensationPicks: 3,
} as const;

/** Sign-and-trade seeding constants (0.26.0), exported for
 *  inspection. Candidates are the focus team's expiring/pending-FA
 *  contracts (or the focus player); destinations ranked by sell
 *  pair-fit + basketball fit, capped per candidate so July shapes
 *  do not crowd out deadline deals. */
export const SIGN_AND_TRADE_GENERATION_CONSTANTS = {
  maxCandidates: 2,
  maxDestinationsPerCandidate: 3,
} as const;

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));
const round3 = (n: number) => Math.round(n * 1000) / 1000;

const SIGNALS_USED = [
  "apron/tax pressure (payroll vs cap, tax, aprons; hard-cap room)",
  "salary-band matchability (mid-size contracts move most; max salaries and minimums less)",
  "contract length (expiring deals move more; a signed extension discounts movability; extension-eligible uncertainty flagged where sourced)",
  "restriction expiry (trade-eligibility dates, incl. the Jan 15 wave; aggregation locks)",
  "roster salary-tier shape and top-two salary concentration (position data absent)",
  "draft-pick inventory (held firsts; pick-rich teams score as buyers)",
  "trade-exception inventory (absorption capacity; facilitator score)",
  "unmodelled payroll gap (dead money + unlikely bonuses)",
  "value fairness of the finished package (caller values, else the labelled heuristic surplus model over fit facts — production-implied gross shrunk toward salary plus decaying youth-potential premium — with salary-as-value where fit facts are unmodelled; multi-year surplus when contract years are modelled)",
  "common-sense protection (0.12.0): cornerstones (age <=23 starter-minutes/usage profile, or modelled default surplus >= $25M) and team scoring leaders (17+ ppg, unless expiring / age 32+ / rebuilding) are protected from filler suggestions and discounted as headlines; focus player excepted",
  "young-rebuild protection (0.12.2): age <25, salary <= $10M, 2+ years control on a rebuilding team (win% < 0.38) are protected from filler and discounted as headlines — a losing team does not waste cheap youth as salary ballast",
  "caller-asserted market preference / expected next contract, when supplied in options.values (never asserted by the library)",
  "reported health status (questionable/out/season-ending suppress headline movability; long-term-out players protected from filler; absence of health data is unknown, never healthy)",
  "games-missed history where modelled (rationale + value availability discount; games not played for any reason, not injury alone)",
  "basketball fit (0.11.0): headline usage vs destination top-two usage concentration, minutes/position role realism (entrenched same-position rotation minutes), age vs team direction; published statistics, not a rating",
  "consolidation seeding (0.13.0): expiring/mid-size ballast + held first(s) spaced for Stepien + optional young player aimed at seller/rebuild teams' best movable players; pick count sized to the modelled gross-value gap; labelled kind=consolidation",
  "salary-dump seeding (0.14.0): negative-surplus multi-year contract + pick(s) sized to surplus shortfall into cap-room/trade-exception absorption; labelled kind=salary-dump",
  "absorption route (0.25.0): contract absorbed whole into cap room / a named traded player exception (amount, expiry, origin; apron restrictions and no-stacking validated), compensation picks priced at 60% of modelled surplus either direction — expiring and positive-surplus contracts included, both directions; exception expiry within 60 days counts as use-it-or-lose-it pressure; labelled kind=absorption",
  "sign-and-trade route (0.26.0): expiring/pending-FA candidate re-signed next summer (next-contract estimate labelled heuristic, 3-4yr, 5% raise cap, base-year compensation where the raise exceeds 20%) and traded immediately on a projected next-season state (+5% constants scenario, expiring contracts off the books, receiver hard-capped at the projected first apron); return is picks/created rights and/or one contract back plus a created trade exception; labelled kind=sign-and-trade, route-discounted for July projection uncertainty",
  "pick swaps/protections as currency (0.26.0): created swap rights and protected firsts priced from slot distributions (standings-based expected slot, conveyance probability, rollover residual — labelled heuristics) attach as compensation denominations smaller than a clean first in absorption and sign-and-trade returns; Stepien enforced (swap grant keeps the grantor's held first, protected conveyance commits it)",
  "player archetypes (0.15.0): labelled heuristic classification from fit facts (primary creator / secondary scorer / bench scorer / 3&D wing proxy / low-usage efficient big / young cornerstone/prospect / rotation tiers; defence and shot location unmodelled, proxy limits in labels) + expiring-ballast and salary-tier-mismatch tags; archetype similarity penalizes plausibility when the headline replicates an outgoing player's archetype without a clear efficiency/age upgrade (Ingram-for-Barrett) or duplicates the destination's remaining top-usage archetype; salary dumps exempt",
  "standings (0.11.0): record/conference rank refine buyer/seller archetypes and set team direction (contender/playoff/play-in/rebuild) for age-window fit",
  "problem-solved rationale (0.19.0): per-team problem solved, usage redistribution (usage/TS in-out, spacer coverage delta), whose game it maximizes (remaining highest-usage star named), direction-aware framing (rebuild absorption vs star maximization), honest why-not; labelled heuristic over snapshot facts",
  "three-team facilitator route (0.21.0): when a two-team seed fails legality (roster spots, matching, apron/hard-cap) or its price is blocked (lean-or-worse fairness, roster pressure), a bounded pool of facilitator teams (cap room / trade exception / open roster spots, rebuild-leaning) absorbs a contract for second-round compensation; facilitator net surplus after compensation must clear a floor or the deal is dropped; labelled kind=three-team with facilitator anatomy and a dollarized ledger for all three teams",
  "lineup fit (0.18.0): role-slot coverage of each team's best five before/after (primary/secondary creator, spacer, connector, rim protector, switchable big, 3&D wing, point-of-attack defence — proxies labelled), complementarity vs the remaining roster rather than the outgoing player, minutes-unlock bonus when a young prospect enters the best five, and explicit versatility credit for multi-role players (Barnes shape); defence/shot location unmodelled",
];

const MISSING_SIGNALS = [
  "relationships (agent overlap, former teammates, coach history, GM trade-partner patterns — not sourceable, not bundled)",
  "ownership tax/apron appetite beyond hard caps (a preference, not a rule; payroll pressure is the only proxy)",
  "private medicals beyond reported status / expected return (no medical claims are made; return dates are reported estimates)",
  "reported interest or rumours (generation is unprompted by design)",
  "market preference and next-contract expectations unless the caller asserts them (no reporting bundled)",
  "current health status for players with no reported listing in the snapshot (unknown, not healthy)",
  "composite player ratings (EPM/DARKO/etc. deliberately not bundled; supply caller values for quality — the default surplus model is a labelled heuristic over raw minutes/usage/efficiency/age facts, offence/role only: no defence, spacing gravity or scheme value, so downside adjustments are shrunk toward salary)",
  "lineup-level fit beyond role coverage (defensive scheme, secondary positions, real spacing gravity; primary position only, spacer/POA roles are efficiency/minutes proxies)",
  "defence, shot location and playmaking quality behind archetype labels (3&D and low-usage-rotation are proxies from usage/minutes/efficiency; stretch-big vs rim-runner is not distinguished)",
];

const DISCLAIMER =
  "Heuristic plausibility from cap-sheet, contract, health, fit and standings signals — not reporting, not a prediction, " +
  "and not a probability. Every package is engine-legal and fairness-evaluated; whether any " +
  "front office wants it is outside the model.";

/** Cap-sheet signals for one team. Exported for inspection/reuse. */
export function teamSignals(state: LeagueState, teamId: string): TeamSignals {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) throw new Error(`Unknown team "${teamId}" in league state.`);
  const c = state.constants;
  const sorted = [...team.players].sort((a, b) => b.salary - a.salary);
  const modelledSalary = team.players.reduce((sum, p) => sum + p.salary, 0);
  const unmodelledPayrollGap = Math.max(0, team.payroll - modelledSalary);
  const heldFirsts = (team.picks ?? []).filter((p) => p.round === 1 && !p.conditional);
  const exceptions = team.tradeExceptions ?? [];
  const largestTradeException = exceptions.reduce((m, e) => Math.max(m, e.amount), 0);
  const totalTradeExceptions = exceptions.reduce((sum, e) => sum + e.amount, 0);
  const capRoom = Math.max(0, c.salaryCap - team.payroll);
  const hardCapRoom =
    team.hardCap === "first"
      ? c.firstApron - team.payroll
      : team.hardCap === "second"
        ? c.secondApron - team.payroll
        : null;

  let pressure = clamp01((team.payroll - c.salaryCap) / (c.secondApron - c.salaryCap));
  if (hardCapRoom !== null && hardCapRoom < 2_000_000) pressure = clamp01(pressure + 0.15);

  const topTwo = sorted.slice(0, 2).reduce((sum, p) => sum + p.salary, 0);
  const topTwoSalaryShare = team.payroll > 0 ? topTwo / team.payroll : 0;
  const absorption = Math.max(capRoom, largestTradeException);

  // Standings refinement (0.11.0): a winning team with picks/absorption
  // is a buyer; a losing capped-out team is a seller. Neutral 0.5
  // factors when standings are unmodelled (pre-0.11 behaviour shape).
  const standings = team.standings;
  const winPct =
    standings && standings.wins + standings.losses > 0
      ? standings.wins / (standings.wins + standings.losses)
      : undefined;
  const winFactor = winPct === undefined ? 0.5 : clamp01((winPct - 0.35) / 0.4);
  const losingFactor = winPct === undefined ? 0.5 : clamp01((0.55 - winPct) / 0.35);
  const buyerScore = clamp01(
    0.4 * clamp01(heldFirsts.length / 10) +
      0.4 * clamp01(absorption / 40_000_000) +
      0.2 * winFactor,
  );
  const sellerScore = clamp01(
    0.35 * pressure +
      0.25 * clamp01((topTwoSalaryShare - 0.35) / 0.35) +
      0.1 * clamp01(unmodelledPayrollGap / 40_000_000) +
      0.1 * (1 - clamp01(heldFirsts.length / 10)) +
      0.2 * losingFactor,
  );
  const direction: TeamSignals["direction"] =
    winPct === undefined
      ? "unknown"
      : winPct >= 0.58
        ? "contender"
        : winPct >= 0.5
          ? "playoff"
          : winPct >= 0.38
            ? "play-in"
            : "rebuild";
  const directionScore = round3(
    winPct === undefined
      ? pressure
      : clamp01(0.7 * clamp01((winPct - 0.3) / 0.45) + 0.3 * pressure),
  );
  let facilitatorScore = clamp01(
    0.7 * clamp01(absorption / 30_000_000) +
      0.3 * clamp01(Math.max(0, c.maxRoster - team.rosterCount) / 3),
  );
  if (team.payroll > c.firstApron) facilitatorScore *= 0.3;

  const soon = new Date(state.date + "T00:00:00Z");
  soon.setUTCDate(soon.getUTCDate() + 45);
  const soonIso = soon.toISOString().slice(0, 10);
  const restrictionsExpiringSoon = team.players
    .filter(
      (p) =>
        p.tradeEligibleDate &&
        p.tradeEligibleDate > state.date &&
        p.tradeEligibleDate <= soonIso,
    )
    .map((p) => ({ playerId: p.id, playerName: p.name, date: p.tradeEligibleDate! }))
    .sort((a, b) => (a.date < b.date ? -1 : 1));
  const currentlyIneligibleCount = team.players.filter(
    (p) => p.tradeEligibleDate && p.tradeEligibleDate > state.date,
  ).length;

  const notes: string[] = [];
  if (hardCapRoom !== null) {
    notes.push(
      `${team.id} is hard-capped at the ${team.hardCap} apron with ${fmt(Math.max(0, hardCapRoom))} of room.`,
    );
  }
  const withContract = team.players.filter((p) => p.contract);
  const expiring = withContract
    .filter((p) => p.contract!.yearsRemaining <= 1)
    .sort((a, b) => b.salary - a.salary)
    .map((p) => ({ playerId: p.id, playerName: p.name, salary: p.salary }));
  const contractSignals = {
    modelled: withContract.length,
    unmodelled: team.players.length - withContract.length,
    expiring,
    expiringSalary: expiring.reduce((sum, p) => sum + p.salary, 0),
    extensionSigned: withContract
      .filter((p) => p.contract!.extension)
      .map((p) => ({ playerId: p.id, playerName: p.name })),
    extensionEligible: withContract
      .filter((p) => p.contract!.extensionEligible)
      .map((p) => ({ playerId: p.id, playerName: p.name })),
  };
  if (expiring.length > 0) {
    notes.push(
      `${team.id} has ${expiring.length} expiring contract(s) totalling ${fmt(contractSignals.expiringSalary)} (largest: ${expiring[0]!.playerName}).`,
    );
  }
  const healthOf = (status: string) =>
    team.players
      .filter((p) => p.health?.status === status)
      .sort((a, b) => b.salary - a.salary);
  const healthSignals = {
    modelled: team.players.filter((p) => p.health).length,
    unmodelled: team.players.filter((p) => !p.health).length,
    historyModelled: team.players.filter((p) => p.health?.history?.length).length,
    questionable: healthOf("questionable").map((p) => ({
      playerId: p.id,
      playerName: p.name,
      ...(p.health!.injury ? { injury: p.health!.injury } : {}),
    })),
    out: healthOf("out").map((p) => ({
      playerId: p.id,
      playerName: p.name,
      ...(p.health!.injury ? { injury: p.health!.injury } : {}),
      ...(p.health!.expectedReturn ? { expectedReturn: p.health!.expectedReturn } : {}),
    })),
    seasonEnding: healthOf("season-ending").map((p) => ({
      playerId: p.id,
      playerName: p.name,
      ...(p.health!.injury ? { injury: p.health!.injury } : {}),
    })),
    salaryOut: [...healthOf("out"), ...healthOf("season-ending")].reduce(
      (sum, p) => sum + p.salary,
      0,
    ),
  };
  if (healthSignals.out.length + healthSignals.seasonEnding.length > 0) {
    notes.push(
      `${team.id} has ${healthSignals.out.length} player(s) reported out` +
        (healthSignals.seasonEnding.length
          ? ` and ${healthSignals.seasonEnding.length} out for the season`
          : "") +
        ` (${fmt(healthSignals.salaryOut)} of salary) as of the snapshot health overlay.`,
    );
  }
  if (unmodelledPayrollGap > 10_000_000) {
    notes.push(
      `${team.id} carries ${fmt(unmodelledPayrollGap)} of unmodelled payroll (dead money / unlikely bonuses).`,
    );
  }
  if (restrictionsExpiringSoon.length > 0) {
    notes.push(
      `${team.id} has ${restrictionsExpiringSoon.length} player(s) becoming trade-eligible by ${restrictionsExpiringSoon[restrictionsExpiringSoon.length - 1]!.date}.`,
    );
  }
  if (standings && winPct !== undefined) {
    notes.push(
      `${team.id} is ${standings.wins}-${standings.losses}` +
        (standings.conferenceRank
          ? ` (${standings.conference ?? ""} #${standings.conferenceRank})`.replace("( #", "(#")
          : "") +
        ` — direction ${direction}.`,
    );
  }
  const withFit = team.players.filter((p) => p.fit);
  const positionCounts: Record<string, number> = {};
  const rotationPositionCounts: Record<string, number> = {};
  for (const p of withFit) {
    if (!p.fit!.position) continue;
    positionCounts[p.fit!.position] = (positionCounts[p.fit!.position] ?? 0) + 1;
    if ((p.fit!.minutesPerGame ?? 0) >= 15) {
      rotationPositionCounts[p.fit!.position] =
        (rotationPositionCounts[p.fit!.position] ?? 0) + 1;
    }
  }
  const topUsage = withFit
    // 5+ games: a two-game usage spike (Kawhi 37.4% in 2 games) is not
    // a possession structure. Unknown games count as modelled.
    .filter((p) => p.fit!.usageRate !== undefined && (p.fit!.games ?? 99) >= 5)
    .sort(
      (a, b) =>
        b.fit!.usageRate! - a.fit!.usageRate! ||
        (b.fit!.minutesPerGame ?? 0) - (a.fit!.minutesPerGame ?? 0),
    )
    .slice(0, 3)
    .map((p) => ({
      playerId: p.id,
      playerName: p.name,
      usageRate: p.fit!.usageRate!,
      ...(p.fit!.minutesPerGame !== undefined
        ? { minutesPerGame: p.fit!.minutesPerGame }
        : {}),
    }));
  const rotationWithAge = withFit.filter(
    (p) => p.fit!.age !== undefined && (p.fit!.minutesPerGame ?? 0) >= 15,
  );
  const rotationMinutes = rotationWithAge.reduce(
    (sum, p) => sum + (p.fit!.minutesPerGame ?? 0),
    0,
  );
  const leader = scoringLeader(team);
  const fitSignals: TeamSignals["fitSignals"] = {
    modelled: withFit.length,
    unmodelled: team.players.length - withFit.length,
    positionCounts,
    rotationPositionCounts,
    topUsage,
    ...(leader
      ? {
          scoringLeader: {
            playerId: leader.id,
            playerName: leader.name,
            pointsPerGame: leader.fit!.pointsPerGame!,
          },
        }
      : {}),
    cornerstonePlayerIds: cornerstonePlayerIds(team),
    youngRebuildProtectedIds: youngRebuildProtectedIds(team),
    usageTopTwo:
      Math.round(topUsage.slice(0, 2).reduce((sum, p) => sum + p.usageRate, 0) * 10) / 10,
    ...(rotationMinutes > 0
      ? {
          rotationAverageAge:
            Math.round(
              (rotationWithAge.reduce(
                (sum, p) => sum + p.fit!.age! * (p.fit!.minutesPerGame ?? 0),
                0,
              ) /
                rotationMinutes) *
                10,
            ) / 10,
        }
      : {}),
  };

  return {
    teamId: team.id,
    payroll: team.payroll,
    hardCap: team.hardCap,
    hardCapRoom,
    roomUnderFirstApron: c.firstApron - team.payroll,
    roomUnderSecondApron: c.secondApron - team.payroll,
    capRoom,
    apronTier:
      team.payroll > c.secondApron
        ? "above second apron"
        : team.payroll > c.firstApron
          ? "above first apron"
          : team.payroll > c.luxuryTax
            ? "taxpayer"
            : team.payroll > c.salaryCap
              ? "over cap"
              : "under cap",
    pressure: round3(pressure),
    buyerScore: round3(buyerScore),
    sellerScore: round3(sellerScore),
    facilitatorScore: round3(facilitatorScore),
    heldFirstRoundPicks: heldFirsts.length,
    heldFirstRoundYears: [...new Set(heldFirsts.map((p) => p.year))].sort((a, b) => a - b),
    tradeExceptionCount: exceptions.length,
    largestTradeException,
    totalTradeExceptions,
    unmodelledPayrollGap,
    rosterCount: team.rosterCount,
    openRosterSpots: Math.max(0, c.maxRoster - team.rosterCount),
    salaryTiers: {
      max: team.players.filter((p) => p.salary >= 40_000_000).length,
      mid: team.players.filter((p) => p.salary >= 10_000_000 && p.salary < 40_000_000).length,
      small: team.players.filter((p) => p.salary < 10_000_000 && !p.isMinimum).length,
      minimum: team.players.filter((p) => p.isMinimum).length,
    },
    topTwoSalaryShare: round3(topTwoSalaryShare),
    restrictionsExpiringSoon,
    currentlyIneligibleCount,
    contractSignals,
    healthSignals,
    topSalaries: sorted
      .slice(0, 3)
      .map((p) => ({ playerId: p.id, playerName: p.name, salary: p.salary })),
    ...(standings && winPct !== undefined
      ? {
          standings: {
            wins: standings.wins,
            losses: standings.losses,
            winPct: round3(winPct),
            ...(standings.conference ? { conference: standings.conference } : {}),
            ...(standings.conferenceRank
              ? { conferenceRank: standings.conferenceRank }
              : {}),
            ...(standings.asOf ? { asOf: standings.asOf } : {}),
          },
        }
      : {}),
    direction,
    directionScore,
    fitSignals,
    notes,
  };
}

/**
 * Headline movability, 0..1: mid-size contracts move most. Salary band is
 * the base (peak $15-40M), discounted for top-two-salary star status,
 * trade kickers and poison pills; zero when currently ineligible or
 * no-trade without consent.
 *
 * Contract-length signals (0.9.0), when Player.contract is modelled:
 * expiring deals (1 year remaining) are the deadline's currency, x1.15;
 * a signed extension is a commitment signal the other way — x0.7 while
 * the extension seasons are still in the future, x0.85 once they have
 * started; extension-eligible with the decision outstanding is
 * uncertainty, x1.05. Caller-asserted market preference toward the
 * destination (when known): preferred x1.1, avoided x0.6 — a preference
 * is not a veto, so avoided destinations are discounted, never zeroed.
 */
/** Health movability factors (0.10.0). Reported status suppresses
 *  headline movability: questionable mildly; out scaled by days to the
 *  reported return (a player back this week is still deadline currency,
 *  a player out past the deadline is not a plausible headline);
 *  season-ending near zero. The explicit focus player is exempt via
 *  the focus floor in generateTrades — the caller asked about him. */
export const MOVABILITY_HEALTH_FACTORS = {
  questionable: 0.85,
  /** Out, reported return within 21 days. */
  outReturningSoon: 0.7,
  /** Out, reported return within 45 days. */
  outReturningMidTerm: 0.35,
  /** Out, return beyond 45 days or no dated return reported. */
  outLongTerm: 0.05,
  seasonEnding: 0.02,
} as const;

/** Days from state date to an ISO expectedReturn, or null when the
 *  return is a reported phrase / absent. */
function daysToReturn(state: LeagueState, player: Player): number | null {
  const r = player.health?.expectedReturn;
  if (!r || !/^\d{4}-\d{2}-\d{2}$/.test(r)) return null;
  return Math.round((Date.parse(r) - Date.parse(state.date)) / 86_400_000);
}

/** True when reported health makes a player an implausible filler
 *  suggestion: season-ending, or out with no return inside 21 days. */
function isLongTermOut(state: LeagueState, player: Player): boolean {
  const status = player.health?.status;
  if (status === "season-ending") return true;
  if (status !== "out") return false;
  const days = daysToReturn(state, player);
  return days === null || days > 21;
}

export const MOVABILITY_CONTRACT_FACTORS = {
  expiring: 1.15,
  extensionSignedFuture: 0.7,
  extensionSignedStarted: 0.85,
  extensionEligible: 1.05,
  preferredDestination: 1.1,
  avoidedDestination: 0.6,
} as const;

/** Common-sense movability factors (0.12.0). A cornerstone headline
 *  is near-untouchable in an unprompted feed; a scoring leader is
 *  discounted unless an exemption applies (expiring contract, age
 *  32+, rebuilding team — those leaders genuinely move). The explicit
 *  focus player keeps the 0.3 movability floor in generateTrades. */
export const MOVABILITY_COMMON_SENSE_FACTORS = {
  cornerstone: 0.25,
  scoringLeader: 0.5,
  /** Scoring-leader protection/penalty applies at/above this ppg. */
  scoringLeaderMinPoints: 17,
  /** Minimum games for scoring-leader status (a hot week is not a
   *  leading scorer). */
  scoringLeaderMinGames: 10,
  /** Age at/above which a scoring leader is exempt (veteran scorer on
   *  the move is a deadline staple). */
  scoringLeaderExemptAge: 32,
  /** Win percentage below which the team counts as rebuilding and its
   *  scoring leader is exempt. */
  rebuildingWinPct: 0.38,
  /** Young-rebuild headline discount (0.12.2). */
  youngRebuild: 0.5,
  /** Age strictly below this counts as young for rebuild protection. */
  youngRebuildMaxAgeExclusive: 25,
  /** Salary at/below this counts as cheap for rebuild protection. */
  youngRebuildMaxSalary: 10_000_000,
  /** Minimum years of team control; expiring youth can still move. */
  youngRebuildMinYearsRemaining: 2,
} as const;

/** Team scoring leader by points per game among players with a real
 *  sample (10+ games), or undefined. Exported for inspection. */
export function scoringLeader(team: TeamState): Player | undefined {
  return team.players
    .filter(
      (p) =>
        p.fit?.pointsPerGame !== undefined &&
        (p.fit.games ?? 0) >= MOVABILITY_COMMON_SENSE_FACTORS.scoringLeaderMinGames,
    )
    .sort(
      (a, b) =>
        b.fit!.pointsPerGame! - a.fit!.pointsPerGame! ||
        (b.fit!.minutesPerGame ?? 0) - (a.fit!.minutesPerGame ?? 0),
    )[0];
}

/** True when a scoring leader is exempt from protection/penalty:
 *  expiring contract, age 32+, or a rebuilding team. */
function isRebuildingTeam(team: TeamState): boolean {
  const st = team.standings;
  return Boolean(
    st &&
      st.wins + st.losses > 0 &&
      st.wins / (st.wins + st.losses) <
        MOVABILITY_COMMON_SENSE_FACTORS.rebuildingWinPct,
  );
}

function scoringLeaderExempt(team: TeamState, player: Player): boolean {
  if (player.contract && player.contract.yearsRemaining <= 1) return true;
  if ((player.fit?.age ?? 0) >= MOVABILITY_COMMON_SENSE_FACTORS.scoringLeaderExemptAge)
    return true;
  return isRebuildingTeam(team);
}

/** Young cheap players on a rebuilding team (0.12.2), protected from
 *  filler suggestions: age <25, salary <= $10M, 2+ years of control,
 *  team win% below the rebuilding threshold. Herman's example: a
 *  losing Milwaukee would not waste a young player attached to Kuzma
 *  as salary-matching ballast. Exported for inspection. */
export function youngRebuildProtectedIds(team: TeamState): string[] {
  if (!isRebuildingTeam(team)) return [];
  const f = MOVABILITY_COMMON_SENSE_FACTORS;
  return team.players
    .filter(
      (p) =>
        p.fit?.age !== undefined &&
        p.fit.age < f.youngRebuildMaxAgeExclusive &&
        p.salary <= f.youngRebuildMaxSalary &&
        (p.contract?.yearsRemaining ?? 0) >= f.youngRebuildMinYearsRemaining,
    )
    .map((p) => p.id)
    .sort();
}

/** Protected scoring leader for a team, or undefined when the leader
 *  is below the ppg threshold or exempt. */
function protectedScoringLeader(team: TeamState): Player | undefined {
  const leader = scoringLeader(team);
  if (!leader) return undefined;
  if (
    leader.fit!.pointsPerGame! <
    MOVABILITY_COMMON_SENSE_FACTORS.scoringLeaderMinPoints
  )
    return undefined;
  return scoringLeaderExempt(team, leader) ? undefined : leader;
}

/** Cornerstone player ids for a team (0.12.0): young starter profile
 *  (age/minutes/usage, see DEFAULT_SURPLUS_CONSTANTS) or modelled
 *  default total surplus at/above the published threshold. Exported
 *  for inspection; generation protects these from filler/headline
 *  suggestions unless the player is the explicit focus. */
export function cornerstonePlayerIds(team: TeamState): string[] {
  return team.players
    .filter(
      (p) =>
        defaultSurplusProfile(p)?.cornerstoneProfile ||
        isUnpricedYouth(p) ||
        valuePlayer(p).surplus >=
          DEFAULT_SURPLUS_CONSTANTS.cornerstoneSurplusDollars,
    )
    .map((p) => p.id)
    .sort();
}

function movability(
  state: LeagueState,
  team: TeamState,
  player: Player,
  destinationTeamId?: string,
  values?: ValuationOptions["values"],
): number {
  if (player.contractType === "two-way") return 0;
  if (player.tradeEligibleDate && player.tradeEligibleDate > state.date) return 0;
  if (player.noTradeClause) return 0;
  const s = player.salary;
  let band: number;
  if (s >= 15_000_000 && s <= 40_000_000) band = 1;
  else if (s > 40_000_000 && s <= 50_000_000) band = 0.8;
  else if (s > 50_000_000) band = 0.6;
  else if (s >= 10_000_000) band = 0.85;
  else if (s >= 5_000_000) band = 0.6;
  else band = player.isMinimum ? 0.25 : 0.4;
  const rank = [...team.players].sort((a, b) => b.salary - a.salary).findIndex((p) => p.id === player.id);
  if (rank === 0) band *= 0.7;
  else if (rank === 1) band *= 0.85;
  if (player.tradeKickerPct) band *= 0.9;
  if (player.poisonPillIncomingSalary) band *= 0.8;
  if (player.aggregationLockedUntil && player.aggregationLockedUntil > state.date) band *= 0.7;
  const contract = player.contract;
  if (contract) {
    if (contract.yearsRemaining <= 1) band *= MOVABILITY_CONTRACT_FACTORS.expiring;
    if (contract.extension) {
      const seasonStartYear = Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
      band *=
        contract.extension.startsYear > seasonStartYear
          ? MOVABILITY_CONTRACT_FACTORS.extensionSignedFuture
          : MOVABILITY_CONTRACT_FACTORS.extensionSignedStarted;
    }
    if (contract.extensionEligible) band *= MOVABILITY_CONTRACT_FACTORS.extensionEligible;
  }
  const healthStatus = player.health?.status;
  if (healthStatus === "questionable") {
    band *= MOVABILITY_HEALTH_FACTORS.questionable;
  } else if (healthStatus === "season-ending") {
    band *= MOVABILITY_HEALTH_FACTORS.seasonEnding;
  } else if (healthStatus === "out") {
    const days = daysToReturn(state, player);
    band *=
      days !== null && days <= 21
        ? MOVABILITY_HEALTH_FACTORS.outReturningSoon
        : days !== null && days <= 45
          ? MOVABILITY_HEALTH_FACTORS.outReturningMidTerm
          : MOVABILITY_HEALTH_FACTORS.outLongTerm;
  }
  // Common-sense discounts (0.12.0): cornerstones and (non-exempt)
  // scoring leaders are not unprompted-feed headlines.
  if (defaultSurplusProfile(player)?.cornerstoneProfile || isUnpricedYouth(player)) {
    band *= MOVABILITY_COMMON_SENSE_FACTORS.cornerstone;
  } else if (protectedScoringLeader(team)?.id === player.id) {
    band *= MOVABILITY_COMMON_SENSE_FACTORS.scoringLeader;
  } else if (youngRebuildProtectedIds(team).includes(player.id)) {
    band *= MOVABILITY_COMMON_SENSE_FACTORS.youngRebuild;
  }
  const preference = values?.[player.id]?.marketPreference;
  if (preference && destinationTeamId) {
    if (preference.preferredTeamIds?.includes(destinationTeamId)) {
      band *= MOVABILITY_CONTRACT_FACTORS.preferredDestination;
    } else if (preference.avoidTeamIds?.includes(destinationTeamId)) {
      band *= MOVABILITY_CONTRACT_FACTORS.avoidedDestination;
    }
  }
  return round3(clamp01(band));
}

/**
 * Basketball fit of a headline player at a destination (0.11.0).
 * Three published sub-scores, neutral 0.5 where the underlying facts
 * are unmodelled — absence of data is not bad fit:
 * - usageOverlap: headline usage + destination top-two usage. Role
 *   players (usage under the ceiling) barely bind; a scorer joining a
 *   team whose possessions are already concentrated is the
 *   DeRozan-in-Denver failure mode.
 * - minutesRole: starter-minutes headline into entrenched same-position
 *   rotation minutes is crowded; into a thin position is an opening.
 *   Destination rotation excludes the headline himself when he is
 *   already there (sell seeds score the partner, not the seller).
 * - ageWindow: headline age vs destination direction ideal centre.
 */
export function fitBreakdownFor(
  state: LeagueState,
  headline: Player,
  destinationTeamId: string,
  destinationSignals: TeamSignals,
): FitBreakdown {
  const detail: string[] = [];
  const fit = headline.fit;
  const dest = state.teams.find((t) => t.id === destinationTeamId);

  let usageOverlap = 0.5;
  if (fit?.usageRate !== undefined && destinationSignals.fitSignals.topUsage.length > 0) {
    const destTopTwo = destinationSignals.fitSignals.topUsage
      .filter((p) => p.playerId !== headline.id)
      .slice(0, 2)
      .reduce((sum, p) => sum + p.usageRate, 0);
    if (fit.usageRate < FIT_CONSTANTS.usageRolePlayerCeiling) {
      usageOverlap = 0.9;
      detail.push(
        `${headline.name} usage ${fit.usageRate}% is role-player level; overlap with ${destinationTeamId} top-two usage ${Math.round(destTopTwo * 10) / 10}% barely binds.`,
      );
    } else {
      const total = fit.usageRate + destTopTwo;
      usageOverlap = clamp01(
        1 - Math.max(0, total - FIT_CONSTANTS.usageOverlapFreeTotal) / FIT_CONSTANTS.usageOverlapScale,
      );
      detail.push(
        `${headline.name} usage ${fit.usageRate}% + ${destinationTeamId} top-two usage ${Math.round(destTopTwo * 10) / 10}% = ${Math.round(total * 10) / 10}% of possessions to share` +
          (usageOverlap < 0.75
            ? " — concentrated; someone's role shrinks (usage-overlap penalty)."
            : " — workable overlap."),
      );
    }
  } else {
    detail.push(`Usage overlap unknown (no usage facts for ${headline.name} or ${destinationTeamId}); neutral.`);
  }

  let minutesRole = 0.5;
  if (fit?.position && fit.minutesPerGame !== undefined && dest) {
    const samePosition = dest.players.filter(
      (p) =>
        p.id !== headline.id &&
        p.fit?.position === fit.position &&
        (p.fit?.games ?? 99) >= 5,
    );
    const rotationMinutes = samePosition.reduce(
      (sum, p) => sum + Math.min(p.fit?.minutesPerGame ?? 0, 40),
      0,
    );
    const rotationCount = samePosition.filter(
      (p) => (p.fit?.minutesPerGame ?? 0) >= 15,
    ).length;
    if (fit.minutesPerGame >= FIT_CONSTANTS.starterMinutes) {
      minutesRole = clamp01(
        1.25 - rotationMinutes / FIT_CONSTANTS.entrenchedPositionMinutes,
      );
      detail.push(
        `${headline.name} plays ${fit.minutesPerGame} mpg at ${fit.position}; ${destinationTeamId} already has ${rotationCount} rotation ${fit.position}(s) totalling ${Math.round(rotationMinutes)} mpg` +
          (minutesRole < 0.5 ? " — entrenched; starter minutes must be taken from someone." : " — minutes available."),
      );
    } else {
      // Bench headline: thin position is an opening, deep position is
      // more of the same.
      minutesRole = clamp01(1.05 - 0.22 * rotationCount);
      detail.push(
        `${headline.name} plays ${fit.minutesPerGame} mpg at ${fit.position}; ${destinationTeamId} has ${rotationCount} rotation ${fit.position}(s)` +
          (rotationCount <= 1 ? " — thin position, role could grow." : "."),
      );
    }
  } else {
    detail.push(`Minutes/position fit unknown for ${headline.name}; neutral.`);
  }

  let ageWindow = 0.5;
  if (fit?.age !== undefined && destinationSignals.direction !== "unknown") {
    const ideal = FIT_CONSTANTS.idealAgeByDirection[destinationSignals.direction];
    ageWindow = clamp01(1 - Math.abs(fit.age - ideal) / FIT_CONSTANTS.ageWindowScale);
    detail.push(
      `${headline.name} is ${fit.age}; ${destinationTeamId} direction is ${destinationSignals.direction}` +
        (destinationSignals.standings
          ? ` (${destinationSignals.standings.wins}-${destinationSignals.standings.losses})`
          : "") +
        `, ideal age centre ${ideal} — age-window fit ${round3(ageWindow)}.`,
    );
  } else {
    detail.push(
      `Age-window fit unknown (age ${fit?.age ?? "unmodelled"}, ${destinationTeamId} direction ${destinationSignals.direction}); neutral.`,
    );
  }

  return {
    usageOverlap: round3(usageOverlap),
    minutesRole: round3(minutesRole),
    ageWindow: round3(ageWindow),
    weights: FIT_COMPONENT_WEIGHTS,
    detail,
  };
}

export function fitScore(breakdown: FitBreakdown): number {
  return round3(
    FIT_COMPONENT_WEIGHTS.usageOverlap * breakdown.usageOverlap +
      FIT_COMPONENT_WEIGHTS.minutesRole * breakdown.minutesRole +
      FIT_COMPONENT_WEIGHTS.ageWindow * breakdown.ageWindow,
  );
}

interface Seed {
  kind: Exclude<GeneratedTrade["kind"], "three-team">;
  consolidation?: NonNullable<GeneratedTrade["consolidation"]>;
  salaryDump?: NonNullable<GeneratedTrade["salaryDump"]>;
  absorption?: NonNullable<GeneratedTrade["absorption"]>;
  signAndTrade?: NonNullable<GeneratedTrade["signAndTrade"]>;
  /** Explicit pure-absorption construction (player + picks only). */
  absorptionTrade?: Trade;
  /** Explicit completion evaluated on a projected state
   *  (sign-and-trade, 0.26.0): completion search is skipped, the
   *  construction is already legal where it will actually happen. */
  explicitCompletion?: TradeCompletion;
  headlinePlayer: Player;
  fromTeamId: string;
  toTeamId: string;
  partnerTeamId: string;
  pressureFit: number;
  movability: number;
  fit: FitBreakdown;
  /** Lineup-need seeds (0.18.0): expiring ballast seeded outgoing
   *  from the destination so completion builds the fair package
   *  (Barrett out in the Scoot construction), not the minimal theft. */
  seededOutgoingIds?: string[];
  /** Seed priority: tried best-first under the node budget. */
  priority: number;
}

export function generateTrades(
  state: LeagueState,
  options: GenerateTradesOptions = {},
): GenerateTradesResult {
  const maxResults = Math.max(1, options.maxResults ?? 5);
  const protectStars = options.protectStars ?? true;
  const nodeBudget = Math.max(1000, options.maxSearchNodes ?? 25_000);
  const callerProtected = new Set(options.protectedPlayerIds ?? []);
  const notes: string[] = [];

  const teamById = new Map(state.teams.map((t) => [t.id, t]));
  const playerHome = new Map<string, { player: Player; team: TeamState }>();
  for (const team of state.teams) {
    for (const player of team.players) playerHome.set(player.id, { player, team });
  }

  const focusPlayer = options.focusPlayerId
    ? playerHome.get(options.focusPlayerId)
    : undefined;
  if (options.focusPlayerId && !focusPlayer) {
    throw new Error(
      `Unknown focus player "${options.focusPlayerId}" in league state. ` +
        `Player ids are slugified names; call league_snapshot with includeRosters to learn them.`,
    );
  }
  if (options.focusTeamId && !teamById.has(options.focusTeamId)) {
    throw new Error(`Unknown focus team "${options.focusTeamId}" in league state.`);
  }
  if (!options.focusTeamId && !options.focusPlayerId) {
    throw new Error("generateTrades needs a focusTeamId and/or focusPlayerId.");
  }
  const focusTeamId =
    options.focusTeamId ?? focusPlayer!.team.id;
  const focusTeam = teamById.get(focusTeamId)!;

  const signals = new Map(state.teams.map((t) => [t.id, teamSignals(state, t.id)]));
  const focusSignals = signals.get(focusTeamId)!;

  // Star protection: top two salaries per team, focus player excepted.
  const starIdsByTeam = new Map<string, string[]>();
  for (const team of state.teams) {
    starIdsByTeam.set(
      team.id,
      [...team.players]
        .sort((a, b) => b.salary - a.salary)
        .slice(0, 2)
        .map((p) => p.id),
    );
  }
  const protectedStarIds = protectStars
    ? [...new Set([...starIdsByTeam.values()].flat())].filter(
        (id) => id !== options.focusPlayerId,
      )
    : [];
  // Common-sense protection (0.12.0): cornerstones + scoring leaders,
  // per team, focus player excepted.
  const cornerstoneIdsByTeam = new Map<string, string[]>();
  // Hard cornerstones (young starter profile / unpriced lottery youth)
  // are never relaxed; surplus-threshold cornerstones and scoring
  // leaders relax only when no legal package exists otherwise (a
  // Davis-sized construction legitimately needs star salary back).
  const hardCornerstoneIdsByTeam = new Map<string, string[]>();
  const scoringLeaderIdsByTeam = new Map<string, string[]>();
  const youngRebuildIdsByTeam = new Map<string, string[]>();
  for (const team of state.teams) {
    cornerstoneIdsByTeam.set(team.id, cornerstonePlayerIds(team));
    hardCornerstoneIdsByTeam.set(
      team.id,
      team.players
        .filter(
          (pl) =>
            defaultSurplusProfile(pl)?.cornerstoneProfile || isUnpricedYouth(pl),
        )
        .map((pl) => pl.id),
    );
    const leader = protectedScoringLeader(team);
    scoringLeaderIdsByTeam.set(team.id, leader ? [leader.id] : []);
    youngRebuildIdsByTeam.set(team.id, youngRebuildProtectedIds(team));
  }
  const protectedCornerstoneIds = protectStars
    ? [...new Set([...cornerstoneIdsByTeam.values()].flat())].filter(
        (id) => id !== options.focusPlayerId,
      )
    : [];
  const protectedScoringLeaderIds = protectStars
    ? [...new Set([...scoringLeaderIdsByTeam.values()].flat())].filter(
        (id) => id !== options.focusPlayerId,
      )
    : [];
  const protectedYoungRebuildIds = protectStars
    ? [...new Set([...youngRebuildIdsByTeam.values()].flat())].filter(
        (id) => id !== options.focusPlayerId,
      )
    : [];
  const commonSenseProtected = (teamId: string, relax = false): string[] =>
    protectStars
      ? relax
        ? [...(hardCornerstoneIdsByTeam.get(teamId) ?? [])]
        : [
            ...(cornerstoneIdsByTeam.get(teamId) ?? []),
            ...(scoringLeaderIdsByTeam.get(teamId) ?? []),
            ...(youngRebuildIdsByTeam.get(teamId) ?? []),
          ]
      : [];

  // Archetype scores live on different absolute scales (a pick-rich team
  // with a huge exception maxes buyerScore; sellerScore rarely exceeds
  // 0.6), so pair fit uses each score's percentile rank across the league
  // to keep acquire and sell seeds comparable in one ranking.
  const percentile = (pick: (s: TeamSignals) => number) => {
    const values = [...signals.values()].map(pick).sort((a, b) => a - b);
    return (teamId: string) => {
      const v = pick(signals.get(teamId)!);
      const below = values.filter((x) => x < v).length;
      return values.length > 1 ? below / (values.length - 1) : 0.5;
    };
  };
  const buyerPct = percentile((s) => s.buyerScore);
  const sellerPct = percentile((s) => s.sellerScore);
  const facilitatorPct = percentile((s) => s.facilitatorScore);

  const pairFit = (partnerId: string, kind: Seed["kind"]): number => {
    const partner = signals.get(partnerId)!;
    const pressureDiff = Math.abs(focusSignals.pressure - partner.pressure);
    if (kind === "acquire" || kind === "consolidation") {
      return clamp01(0.55 * sellerPct(partnerId) + 0.45 * pressureDiff);
    }
    if (kind === "salary-dump" || kind === "absorption") {
      return clamp01(0.6 * facilitatorPct(partnerId) + 0.4 * pressureDiff);
    }
    // Selling (or moving the focus player): buyers with absorption fit.
    return clamp01(
      0.55 * buyerPct(partnerId) + 0.25 * facilitatorPct(partnerId) + 0.2 * pressureDiff,
    );
  };

  const partnersByFit = (kind: Seed["kind"], exclude: Set<string>): string[] =>
    state.teams
      .map((t) => t.id)
      .filter((id) => id !== focusTeamId && !exclude.has(id))
      .sort((a, b) => {
        const d = pairFit(b, kind) - pairFit(a, kind);
        return d !== 0 ? d : a < b ? -1 : 1;
      });

  // Facilitator candidate pool (0.21.0): pre-filtered by absorption
  // capacity and open spots, rebuild-leaning, apron-discounted.
  // Cached once per call; the search itself is attempt-capped.
  const facilitatorScoreOf = (id: string): number => {
    const sig = signals.get(id)!;
    return (
      sig.facilitatorScore +
      (sig.direction === "rebuild" ? 0.15 : sig.direction === "play-in" ? 0.07 : 0) +
      0.05 * sig.openRosterSpots -
      (sig.payroll > state.constants.firstApron ? 0.2 : 0)
    );
  };
  const facilitatorIds = state.teams
    .map((t) => t.id)
    .filter((id) => id !== focusTeamId && signals.get(id)!.facilitatorScore > 0.12)
    .sort((a, b) => {
      const d = facilitatorScoreOf(b) - facilitatorScoreOf(a);
      return d !== 0 ? d : a < b ? -1 : 1;
    })
    .slice(0, FACILITATOR_CONSTANTS.maxCandidates);

  const valuationOptionsForSeeds: ValuationOptions = {
    ...(options.values ? { values: options.values } : {}),
    ...(options.dollarsPerWin !== undefined ? { dollarsPerWin: options.dollarsPerWin } : {}),
    ...(options.expectedSlots ? { expectedSlots: options.expectedSlots } : {}),
    ...(options.availabilityDiscount !== undefined
      ? { availabilityDiscount: options.availabilityDiscount }
      : {}),
    ...(options.ageCurve !== undefined ? { ageCurve: options.ageCurve } : {}),
    ...(options.defaultSurplusModel !== undefined
      ? { defaultSurplusModel: options.defaultSurplusModel }
      : {}),
  };

  // --- Seeds ---------------------------------------------------------------
  const seeds: Seed[] = [];
  const addSeed = (seed: Omit<Seed, "priority" | "fit">) => {
    const fit = fitBreakdownFor(
      state,
      seed.headlinePlayer,
      seed.toTeamId,
      signals.get(seed.toTeamId)!,
    );
    seeds.push({
      ...seed,
      fit,
      priority: round3(
        0.45 * seed.pressureFit + 0.3 * seed.movability + 0.25 * fitScore(fit),
      ),
    });
  };

  if (focusPlayer && focusPlayer.team.id !== focusTeamId) {
    // Acquire the focus player to the focus team: one seed.
    addSeed({
      kind: "focus-player",
      headlinePlayer: focusPlayer.player,
      fromTeamId: focusPlayer.team.id,
      toTeamId: focusTeamId,
      partnerTeamId: focusPlayer.team.id,
      pressureFit: pairFit(focusPlayer.team.id, "acquire"),
      movability: Math.max(0.3, movability(state, focusPlayer.team, focusPlayer.player, focusTeamId, options.values)),
    });
  } else if (focusPlayer) {
    // Move the focus player: best-fit buyer partners.
    for (const partnerId of partnersByFit("focus-player", new Set()).slice(0, 10)) {
      if ((focusPlayer.player.restrictedDestinations ?? []).includes(partnerId)) continue;
      addSeed({
        kind: "focus-player",
        headlinePlayer: focusPlayer.player,
        fromTeamId: focusTeamId,
        toTeamId: partnerId,
        partnerTeamId: partnerId,
        pressureFit: pairFit(partnerId, "focus-player"),
        movability: Math.max(0.3, movability(state, focusTeam, focusPlayer.player, partnerId, options.values)),
      });
    }
  } else {
    // Focus team feed: acquire seeds from seller-fit partners (top two
    // movable high-salary headlines each) + sell seeds for the focus
    // team's movable mid-size contracts to buyer-fit partners.
    for (const partnerId of partnersByFit("acquire", new Set()).slice(0, 8)) {
      const partner = teamById.get(partnerId)!;
      const headlines = partner.players
        .filter(
          (p) =>
            p.salary >= 12_000_000 &&
            !callerProtected.has(p.id) &&
            !commonSenseProtected(partnerId).includes(p.id) &&
            !(p.restrictedDestinations ?? []).includes(focusTeamId),
        )
        .map((p) => ({ player: p, move: movability(state, partner, p, focusTeamId, options.values) }))
        .filter((h) => h.move > 0)
        .sort((a, b) => {
          const d =
            b.move * (0.5 + b.player.salary / 60_000_000) -
            a.move * (0.5 + a.player.salary / 60_000_000);
          return d !== 0 ? d : a.player.id < b.player.id ? -1 : 1;
        })
        .slice(0, 2);
      // Always seed the partner's top-salary star as a headline candidate
      // when movable: star availability is the feed's point, and pure
      // movability ranking would bury max contracts under mid-size ones.
      const topSalary = [...partner.players].sort((a, b) => b.salary - a.salary)[0];
      if (
        topSalary &&
        topSalary.salary >= 25_000_000 &&
        !headlines.some((h) => h.player.id === topSalary.id) &&
        !callerProtected.has(topSalary.id) &&
        !commonSenseProtected(partnerId).includes(topSalary.id) &&
        !(topSalary.restrictedDestinations ?? []).includes(focusTeamId)
      ) {
        const move = movability(state, partner, topSalary, focusTeamId, options.values);
        // A season-ending / long-term-out star is not seeded as an
        // acquisition headline (movability near zero); focusPlayerId
        // remains the way to ask about him directly.
        if (move >= 0.1) headlines.push({ player: topSalary, move });
      }
      for (const h of headlines) {
        addSeed({
          kind: "acquire",
          headlinePlayer: h.player,
          fromTeamId: partnerId,
          toTeamId: focusTeamId,
          partnerTeamId: partnerId,
          pressureFit: pairFit(partnerId, "acquire"),
          movability: h.move,
        });
      }
    }
    const sellable = focusTeam.players
      .filter(
        (p) =>
          p.salary >= 10_000_000 &&
          !callerProtected.has(p.id) &&
          !(protectStars && starIdsByTeam.get(focusTeamId)!.includes(p.id)) &&
          !commonSenseProtected(focusTeamId).includes(p.id),
      )
      .map((p) => ({ player: p, move: movability(state, focusTeam, p) }))
      .filter((h) => h.move > 0)
      .sort((a, b) => (b.move !== a.move ? b.move - a.move : a.player.id < b.player.id ? -1 : 1))
      .slice(0, 3);
    for (const h of sellable) {
      for (const partnerId of partnersByFit("sell", new Set()).slice(0, 3)) {
        if ((h.player.restrictedDestinations ?? []).includes(partnerId)) continue;
        addSeed({
          kind: "sell",
          headlinePlayer: h.player,
          fromTeamId: focusTeamId,
          toTeamId: partnerId,
          partnerTeamId: partnerId,
          pressureFit: pairFit(partnerId, "sell"),
          movability: movability(state, focusTeam, h.player, partnerId, options.values),
        });
      }
    }
  }

  // --- Lineup-need seeds (0.18.0) --------------------------------------
  // Acquire headlines chosen by role coverage, not partner pressure:
  // players elsewhere who fill a role the focus team's best five
  // lacks (or the guard-primary-creator gap: creation only from
  // forwards). This is how Scoot Henderson surfaces for Toronto —
  // Portland is a playoff buyer, never a top acquire partner, but he
  // is the drive-first guard Toronto's lineup lacks.
  if (!focusPlayer) {
    const focusFive = bestFive(focusTeam.players);
    const guardPrimaryGap = !focusTeam.players.some(
      (pl) =>
        (pl.fit?.position === "PG" || pl.fit?.position === "SG") &&
        playerRoles(pl).credibleRoles.includes("primary-creator"),
    );
    const alreadySeeded = new Set(
      seeds.map((sd) => `${sd.headlinePlayer.id}>${sd.toTeamId}`),
    );
    const candidates: { player: Player; teamId: string; move: number; fills: number }[] = [];
    for (const partner of state.teams) {
      if (partner.id === focusTeamId) continue;
      for (const pl of partner.players) {
        if (pl.salary < 10_000_000 || callerProtected.has(pl.id)) continue;
        if (commonSenseProtected(partner.id).includes(pl.id)) continue;
        if ((pl.restrictedDestinations ?? []).includes(focusTeamId)) continue;
        const roles = playerRoles(pl).credibleRoles;
        let fills = 0;
        for (const role of roles) {
          if (focusFive.coverage[role] < LINEUP_CONSTANTS.needs[role]) fills++;
          if (
            role === "primary-creator" && guardPrimaryGap &&
            (pl.fit?.position === "PG" || pl.fit?.position === "SG")
          ) fills++;
        }
        if (fills === 0) continue;
        const move = movability(state, partner, pl, focusTeamId, options.values);
        if (move < 0.5) continue;
        if (alreadySeeded.has(`${pl.id}>${focusTeamId}`)) continue;
        candidates.push({ player: pl, teamId: partner.id, move, fills });
      }
    }
    candidates
      .sort((a, b) => {
        const d = b.fills * b.move - a.fills * a.move;
        return d !== 0 ? d : a.player.id < b.player.id ? -1 : 1;
      })
      .slice(0, 4)
      .forEach((c) => {
        const ballast = focusTeam.players
          .filter(
            (pl) =>
              pl.salary >= 15_000_000 &&
              pl.contract?.yearsRemaining !== undefined &&
              pl.contract.yearsRemaining <= 1 &&
              !callerProtected.has(pl.id) &&
              !(protectStars && starIdsByTeam.get(focusTeamId)!.includes(pl.id)) &&
              !commonSenseProtected(focusTeamId).includes(pl.id),
          )
          .sort((a, b) => b.salary - a.salary)[0];
        addSeed({
          kind: "acquire",
          headlinePlayer: c.player,
          fromTeamId: c.teamId,
          toTeamId: focusTeamId,
          partnerTeamId: c.teamId,
          pressureFit: pairFit(c.teamId, "acquire"),
          movability: c.move,
          ...(ballast ? { seededOutgoingIds: [ballast.id] } : {}),
        });
      });
  }

  // --- Consolidation seeds (0.13.0) ---------------------------------------
  // Expiring/mid-size salary as ballast + held first(s) and/or a young
  // player for a seller/rebuild team's best movable player. Runs for the
  // focus-team feed and when the focus player is on the focus team (he
  // is the ballast — Barrett's realistic path). Not when acquiring a
  // focus player from elsewhere: that ask is already a single headline.
  const consolidationEnabled = options.consolidation ?? true;
  let consolidationSeedCount = 0;
  const acquiringFocusPlayer = Boolean(focusPlayer && focusPlayer.team.id !== focusTeamId);
  if (consolidationEnabled && !acquiringFocusPlayer) {
    const C = CONSOLIDATION_CONSTANTS;
    const ballastCandidates: Player[] = focusPlayer
      ? focusPlayer.player.salary >= 10_000_000 &&
        // A long-term-out / season-ending focus player is not ballast
        // currency (Kawhi/Barnes focus feeds stay focus-player deals).
        !isLongTermOut(state, focusPlayer.player) &&
        // A cornerstone focus player is the prize, not ballast.
        !cornerstoneIdsByTeam.get(focusTeamId)!.includes(focusPlayer.player.id) &&
        !callerProtected.has(focusPlayer.player.id)
        ? [focusPlayer.player]
        : []
      : focusTeam.players
          .filter(
            (pl) =>
              pl.salary >= C.ballastMinSalary &&
              !callerProtected.has(pl.id) &&
              !(protectStars && starIdsByTeam.get(focusTeamId)!.includes(pl.id)) &&
              !commonSenseProtected(focusTeamId).includes(pl.id),
          )
          .map((pl) => ({ pl, move: movability(state, focusTeam, pl) }))
          .filter((h) => h.move > 0)
          .sort((a, b) => {
            // Expiring ballast first (deadline currency), then salary.
            const ea = a.pl.contract && a.pl.contract.yearsRemaining <= 1 ? 1 : 0;
            const eb = b.pl.contract && b.pl.contract.yearsRemaining <= 1 ? 1 : 0;
            if (eb !== ea) return eb - ea;
            return b.pl.salary !== a.pl.salary
              ? b.pl.salary - a.pl.salary
              : a.pl.id < b.pl.id ? -1 : 1;
          })
          .slice(0, C.maxBallast)
          .map((h) => h.pl);
    const heldFirsts = (focusTeam.picks ?? [])
      .filter((pk) => pk.round === 1 && !pk.conditional && !pk.frozen)
      .sort((a, b) => a.year - b.year || (a.id < b.id ? -1 : 1));
    // Young throw-in: a real rotation young player (15+ mpg), least
    // modelled surplus first — the sweetener a team can actually part
    // with, not its best prospect (Murray-Boyles is not ballast).
    const youngCandidates = focusTeam.players
      .filter(
        (pl) =>
          (pl.fit?.age ?? 99) <= C.youngMaxAge &&
          pl.salary <= C.youngMaxSalary &&
          (pl.fit?.minutesPerGame ?? 0) >= 15 &&
          !callerProtected.has(pl.id) &&
          !commonSenseProtected(focusTeamId).includes(pl.id) &&
          !(protectStars && starIdsByTeam.get(focusTeamId)!.includes(pl.id)),
      )
      .sort((a, b) => {
        const d =
          valuePlayer(a, valuationOptionsForSeeds).surplus -
          valuePlayer(b, valuationOptionsForSeeds).surplus;
        return d !== 0 ? d : a.id < b.id ? -1 : 1;
      });
    for (const ballast of ballastCandidates) {
      const consolidationPartners = state.teams
        .map((t) => t.id)
        .filter((id) => id !== focusTeamId)
        .sort((a, b) => {
          const score = (id: string) =>
            sellerPct(id) +
            (signals.get(id)!.direction === "rebuild"
              ? 0.35
              : signals.get(id)!.direction === "play-in"
                ? 0.15
                : 0);
          const d = score(b) - score(a);
          return d !== 0 ? d : a < b ? -1 : 1;
        })
        .slice(0, C.maxPartners);
      for (const partnerId of consolidationPartners) {
        const partner = teamById.get(partnerId)!;
        const partnerSignals = signals.get(partnerId)!;
        // Sellers/rebuilds only: a contender does not take ballast+picks
        // for its best movable player in an unprompted feed.
        if (
          partnerSignals.direction !== "rebuild" &&
          partnerSignals.direction !== "play-in" &&
          sellerPct(partnerId) < 0.6
        )
          continue;
        const targets = partner.players
          .filter(
            (pl) =>
              pl.salary >= Math.max(C.targetMinSalary, ballast.salary * C.targetSalaryMultiple) &&
              !callerProtected.has(pl.id) &&
              !commonSenseProtected(partnerId).includes(pl.id) &&
              !(pl.restrictedDestinations ?? []).includes(focusTeamId),
          )
          .map((pl) => ({
            pl,
            move: movability(state, partner, pl, focusTeamId, options.values),
          }))
          .filter((h) => h.move >= 0.1)
          .sort((a, b) => {
            const d =
              b.move * (0.5 + b.pl.salary / 60_000_000) -
              a.move * (0.5 + a.pl.salary / 60_000_000);
            return d !== 0 ? d : a.pl.id < b.pl.id ? -1 : 1;
          })
          .slice(0, C.maxTargetsPerPartner);
        for (const { pl: target, move } of targets) {
          // Size the sweetener to the modelled gross-value gap so the
          // package lands near fairness: picks first (spaced >=2 years
          // for Stepien shape), at least one first when held (ballast
          // alone is a swap, not a consolidation), one young player if
          // picks alone cannot close the gap or no picks are held.
          const gap =
            valuePlayer(target, valuationOptionsForSeeds).grossValue -
            valuePlayer(ballast, valuationOptionsForSeeds).grossValue;
          const pickIds: string[] = [];
          let pickValue = 0;
          for (const pk of heldFirsts) {
            if (pickIds.length >= C.maxPicks) break;
            if (pickIds.length >= 1 && pickValue >= gap) break;
            const lastYear = pickIds.length
              ? heldFirsts.find((x) => x.id === pickIds[pickIds.length - 1])!.year
              : -Infinity;
            if (pk.year - lastYear < 2) continue;
            pickIds.push(pk.id);
            pickValue += valuePick(state, pk, valuationOptionsForSeeds, focusTeamId).value;
          }
          const youngPlayerIds: string[] = [];
          if (pickValue < gap && youngCandidates.length > 0) {
            const young = youngCandidates.find((y) => y.id !== ballast.id);
            if (young) youngPlayerIds.push(young.id);
          }
          if (pickIds.length === 0 && youngPlayerIds.length === 0) continue;
          consolidationSeedCount += 1;
          addSeed({
            kind: "consolidation",
            headlinePlayer: target,
            fromTeamId: partnerId,
            toTeamId: focusTeamId,
            partnerTeamId: partnerId,
            pressureFit: pairFit(partnerId, "consolidation"),
            movability: move,
            consolidation: {
              ballastPlayerIds: [ballast.id],
              youngPlayerIds,
              pickIds,
              targetPlayerId: target.id,
            },
          });
        }
      }
    }
  }

  // --- Salary-dump seeds (0.14.0) -----------------------------------------
  // Attach pick(s) to escape a negative-surplus contract into cap-room /
  // trade-exception absorption. Focus-team feed + focus player on focus
  // team; not when acquiring a focus player from elsewhere.
  const salaryDumpEnabled = options.salaryDump ?? true;
  let salaryDumpSeedCount = 0;
  if (salaryDumpEnabled && !acquiringFocusPlayer) {
    const D = SALARY_DUMP_CONSTANTS;
    const dumpCandidates = (focusPlayer ? [focusPlayer.player] : focusTeam.players)
      .filter((pl) => {
        if (callerProtected.has(pl.id)) return false;
        if (pl.salary < D.dumpMinSalary || pl.salary > D.dumpMaxSalary) return false;
        if (protectStars && starIdsByTeam.get(focusTeamId)!.includes(pl.id) && pl.id !== options.focusPlayerId) return false;
        if (commonSenseProtected(focusTeamId).includes(pl.id) && pl.id !== options.focusPlayerId) return false;
        if (isLongTermOut(state, pl)) return false;
        const years = pl.contract?.yearsRemaining;
        if (!focusPlayer && years !== undefined && years <= 1) return false; // expiring is ballast, not a dump
        if ((pl.fit?.age ?? 99) < D.minAge && !(years !== undefined && years <= 1)) return false;
        const v = valuePlayer(pl, valuationOptionsForSeeds);
        return (
          v.currentSeasonSurplus <= D.maxCurrentSeasonSurplus &&
          v.surplus <= D.maxTotalSurplus
        );
      })
      .sort((a, b) => {
        const d =
          valuePlayer(a, valuationOptionsForSeeds).surplus -
          valuePlayer(b, valuationOptionsForSeeds).surplus;
        return d !== 0 ? d : a.id < b.id ? -1 : 1;
      })
      .slice(0, focusPlayer ? 1 : D.maxDumpCandidates);
    const heldPicks = (focusTeam.picks ?? [])
      .filter((pk) => !pk.conditional && !pk.frozen)
      .map((pk) => ({ pk, value: valuePick(state, pk, valuationOptionsForSeeds, focusTeamId).value }))
      .sort((a, b) => a.value - b.value || (a.pk.id < b.pk.id ? -1 : 1));
    for (const dump of dumpCandidates) {
      const dumpValue = valuePlayer(dump, valuationOptionsForSeeds);
      const shortfall = Math.max(
        Math.abs(dumpValue.currentSeasonSurplus),
        0.35 * Math.abs(dumpValue.surplus),
      );
      // Compensation subset (<= maxPicks held picks, firsts spaced
      // >=2 years for Stepien shape) with the least value that covers
      // the shortfall; if none covers it, the most valuable subset.
      // Cheapest-first greedy attached three seconds to a four-year
      // escape and called it compensation.
      let pickIds: string[] = [];
      let bestCover = Number.POSITIVE_INFINITY;
      let bestUnder = -1;
      const subsets: { ids: string[]; value: number }[] = [];
      const choose = (start: number, ids: string[], value: number, firstYears: number[]) => {
        if (ids.length > 0) subsets.push({ ids: [...ids], value });
        if (ids.length >= D.maxPicks) return;
        for (let i = start; i < heldPicks.length; i++) {
          const { pk, value: v } = heldPicks[i]!;
          if (pk.round === 1 && firstYears.some((y) => Math.abs(y - pk.year) < 2)) continue;
          ids.push(pk.id);
          if (pk.round === 1) firstYears.push(pk.year);
          choose(i + 1, ids, value + v, firstYears);
          ids.pop();
          if (pk.round === 1) firstYears.pop();
        }
      };
      choose(0, [], 0, []);
      // Stepien-safe subsets only: after sending, no two consecutive
      // future draft years may both lack a held first (Toronto already
      // owes 2031/2033, so 2028+2030+2032 strands 2030-31).
      const heldFirstYears = new Set(
        (focusTeam.picks ?? [])
          .filter((pk) => pk.round === 1 && !pk.conditional)
          .map((pk) => pk.year),
      );
      const seasonStartYear =
        Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
      const stepienSafe = (ids: string[]) => {
        const sentYears = new Set(
          ids
            .map((id) => (focusTeam.picks ?? []).find((pk) => pk.id === id))
            .filter((pk) => pk?.round === 1)
            .map((pk) => pk!.year),
        );
        for (let y = seasonStartYear + 1; y <= seasonStartYear + 6; y++) {
          const held = (yy: number) => heldFirstYears.has(yy) && !sentYears.has(yy);
          if (!held(y) && !held(y + 1)) return false;
        }
        return true;
      };
      const safeSubsets = subsets.filter((sub) => stepienSafe(sub.ids));
      for (const sub of safeSubsets) {
        if (sub.value >= shortfall && sub.value < bestCover) {
          bestCover = sub.value;
          pickIds = sub.ids;
        }
      }
      if (pickIds.length === 0) {
        for (const sub of safeSubsets) {
          if (sub.value > bestUnder) {
            bestUnder = sub.value;
            pickIds = sub.ids;
          }
        }
      }
      if (pickIds.length === 0) continue;
      const partners = state.teams
        .map((t) => t.id)
        .filter((id) => id !== focusTeamId)
        .map((id) => {
          const sig = signals.get(id)!;
          const team = teamById.get(id)!;
          const tpe = (team.tradeExceptions ?? [])
            .filter((e) => e.amount >= dump.salary)
            .sort((a, b) => a.amount - b.amount)[0];
          const absorption: NonNullable<GeneratedTrade["salaryDump"]>["absorption"] | null =
            sig.capRoom >= dump.salary
              ? "cap-room"
              : tpe
                ? "trade-exception"
                : null;
          return { id, sig, tpe, absorption };
        })
        .filter((x) => x.absorption !== null)
        .sort((a, b) => {
          const d = pairFit(b.id, "salary-dump") - pairFit(a.id, "salary-dump");
          return d !== 0 ? d : a.id < b.id ? -1 : 1;
        })
        .slice(0, D.maxPartners);
      for (const partner of partners) {
        if ((dump.restrictedDestinations ?? []).includes(partner.id)) continue;
        const move = movability(state, focusTeam, dump, partner.id, options.values);
        if (move <= 0 && dump.id !== options.focusPlayerId) continue;
        salaryDumpSeedCount += 1;
        addSeed({
          kind: "salary-dump",
          headlinePlayer: dump,
          fromTeamId: focusTeamId,
          toTeamId: partner.id,
          partnerTeamId: partner.id,
          pressureFit: pairFit(partner.id, "salary-dump"),
          movability: dump.id === options.focusPlayerId ? Math.max(0.3, move) : move,
          salaryDump: {
            dumpPlayerId: dump.id,
            pickIds: [...pickIds],
            absorption: partner.absorption!,
            ...(partner.absorption === "trade-exception" && partner.tpe
              ? { tradeExceptionId: partner.tpe.id }
              : {}),
          },
        });
      }
    }
  }
  // --- Absorption seeds (0.25.0) ------------------------------------------
  // Contract absorbed whole into cap room / a traded player exception,
  // compensation picks priced from modelled surplus either direction.
  // Explicit pure construction (player + picks, waivers for roster
  // room); completion search adds nothing, so the shape stays legible.
  const absorptionEnabled = options.absorption ?? true;
  let absorptionSeedCount = 0;
  if (absorptionEnabled) {
    const A = ABSORPTION_GENERATION_CONSTANTS;
    // Compensation menu (0.26.0): held picks plus created swap /
    // protected rights on the payer's future firsts — denominations
    // smaller than a clean first, priced from slot distributions.
    interface CompItem {
      id: string;
      value: number;
      year: number;
      round: 1 | 2;
      createdRight?: ReturnType<typeof createdSwapRight>;
      label?: string;
    }
    const pickSubset = (
      payerTeamId: string,
      beneficiaryTeamId: string,
      targetDollars: number,
    ): { pickIds: string[]; rights: { label: string; value: number }[]; movements: { pickId: string; createdRight?: CompItem["createdRight"] }[] } => {
      if (targetDollars <= 0) return { pickIds: [], rights: [], movements: [] };
      const payer = teamById.get(payerTeamId)!;
      const held: CompItem[] = (payer.picks ?? [])
        .filter((pk) => !pk.conditional && !pk.frozen)
        .map((pk) => ({
          id: pk.id,
          year: pk.year,
          round: pk.round,
          value: valuePick(state, pk, valuationOptionsForSeeds, payerTeamId).value,
        }));
      const heldFirstYears = new Set(
        (payer.picks ?? [])
          .filter((pk) => pk.round === 1 && !pk.conditional && !pk.frozen)
          .map((pk) => pk.year),
      );
      for (const year of [...heldFirstYears].sort((a, b) => a - b).slice(0, 4)) {
        const swap = createdSwapRight(payerTeamId, beneficiaryTeamId, year, 1);
        held.push({
          id: swap.id,
          year,
          round: 1,
          createdRight: swap,
          label: describeCreatedRight(swap),
          value: valueSwapRight(state, payerTeamId, beneficiaryTeamId, year, pickCurveValueDollars).value,
        });
        for (const topN of [10, 4]) {
          const prot = createdProtectedPick(payerTeamId, beneficiaryTeamId, year, topN);
          held.push({
            id: prot.id,
            year,
            round: 1,
            createdRight: prot,
            label: describeCreatedRight(prot),
            value: valueProtectedPick(state, payerTeamId, year, topN, pickCurveValueDollars).value,
          });
        }
      }
      held.sort((a, b) => a.value - b.value || (a.id < b.id ? -1 : 1));
      const menu = held.slice(0, 20);
      const seasonStartYear =
        Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
      const stepienSafe = (items: CompItem[]) => {
        // Clean firsts and protected conveyances commit the held
        // first; granted swaps do not (0.26.0 Stepien accounting).
        const sentYears = new Set(
          items
            .filter((it) => it.round === 1 && !(it.createdRight && it.createdRight.swap))
            .map((it) => it.year),
        );
        for (let y = seasonStartYear + 1; y <= seasonStartYear + 6; y++) {
          const heldYear = (yy: number) =>
            heldFirstYears.has(yy) && !sentYears.has(yy);
          if (!heldYear(y) && !heldYear(y + 1)) return false;
        }
        return true;
      };
      let best: { items: CompItem[]; cost: number } | null = null;
      const choose = (start: number, items: CompItem[], value: number) => {
        if (items.length > 0 && stepienSafe(items)) {
          const cost =
            value >= targetDollars
              ? value - targetDollars
              : (targetDollars - value) * 2 + 1_000_000;
          if (!best || cost < best.cost) best = { items: [...items], cost };
        }
        if (items.length >= A.maxCompensationPicks) return;
        for (let i = start; i < menu.length; i++) {
          const item = menu[i]!;
          // One encumbrance per first-round year: no clean first +
          // swap/protected on the same pick, no double rights.
          if (
            item.round === 1 &&
            items.some((it) => it.round === 1 && it.year === item.year)
          ) {
            continue;
          }
          items.push(item);
          choose(i + 1, items, value + item.value);
          items.pop();
        }
      };
      choose(0, [], 0);
      const chosen = best ? (best as { items: CompItem[] }).items : [];
      return {
        pickIds: chosen.map((it) => it.id),
        rights: chosen
          .filter((it) => it.createdRight)
          .map((it) => ({ label: it.label!, value: it.value })),
        movements: chosen.map((it) => ({
          pickId: it.id,
          ...(it.createdRight ? { createdRight: it.createdRight } : {}),
        })),
      };
    };
    const seedAbsorption = (
      player: Player,
      senderTeamId: string,
      option: AbsorptionOption,
    ) => {
      const absorberTeamId = option.absorberTeamId;
      const payerTeamId =
        option.compensationFrom === "sender"
          ? senderTeamId
          : option.compensationFrom === "absorber"
            ? absorberTeamId
            : null;
      const beneficiaryTeamId =
        payerTeamId === senderTeamId ? absorberTeamId : senderTeamId;
      const compensation = payerTeamId
        ? pickSubset(payerTeamId, beneficiaryTeamId, option.compensationDollars)
        : { pickIds: [], rights: [], movements: [] };
      const compensationPickIds = compensation.pickIds;
      const trade: Trade = {
        sides: option.trade.sides.map((side) => ({
          ...side,
          outgoingPlayerIds: [...side.outgoingPlayerIds],
        })),
        playerDestinations: { [player.id]: absorberTeamId },
        ...(compensation.movements.length && payerTeamId
          ? {
              pickMovements: compensation.movements.map((m) => ({
                pickId: m.pickId,
                fromTeamId: payerTeamId,
                toTeamId: beneficiaryTeamId,
                ...(m.createdRight ? { createdRight: m.createdRight } : {}),
              })),
            }
          : {}),
      };
      const expiryPressure =
        option.daysToExpiry !== undefined &&
        option.daysToExpiry <= ABSORPTION_CONSTANTS.expiryPressureDays
          ? 0.12
          : 0;
      const partnerTeamId =
        senderTeamId === focusTeamId ? absorberTeamId : senderTeamId;
      absorptionSeedCount += 1;
      addSeed({
        kind: "absorption",
        headlinePlayer: player,
        fromTeamId: senderTeamId,
        toTeamId: absorberTeamId,
        partnerTeamId,
        pressureFit: clamp01(pairFit(partnerTeamId, "absorption") + expiryPressure),
        movability:
          player.id === options.focusPlayerId
            ? 0.9
            : Math.max(
                0.35,
                movability(
                  state,
                  teamById.get(senderTeamId)!,
                  player,
                  absorberTeamId,
                  options.values,
                ),
              ),
        absorption: {
          senderTeamId,
          absorberTeamId,
          route: option.route,
          ...(option.tradeExceptionId
            ? { tradeExceptionId: option.tradeExceptionId }
            : {}),
          ...(option.exceptionAmount !== undefined
            ? { exceptionAmount: option.exceptionAmount }
            : {}),
          ...(option.exceptionExpires
            ? { exceptionExpires: option.exceptionExpires }
            : {}),
          ...(option.exceptionOrigin
            ? { exceptionOrigin: option.exceptionOrigin }
            : {}),
          compensationPickIds,
          ...(compensation.rights.length
            ? { compensationRights: compensation.rights }
            : {}),
          compensationFrom: option.compensationFrom,
          waiversNeeded: option.waiversNeeded,
        },
        absorptionTrade: trade,
      });
    };
    // Focus team sends: focus player on the focus team, else its
    // movable mid/large contracts (expiring included — the Barrett
    // shape salary-dump could not seed).
    if (!acquiringFocusPlayer) {
      const candidates = (focusPlayer ? [focusPlayer.player] : focusTeam.players)
        .filter((pl) => {
          if (callerProtected.has(pl.id)) return false;
          if (pl.salary < A.minSalary || pl.salary > A.maxSalary) return false;
          if (pl.isMinimum) return false;
          if (
            protectStars &&
            starIdsByTeam.get(focusTeamId)!.includes(pl.id) &&
            pl.id !== options.focusPlayerId
          )
            return false;
          if (
            commonSenseProtected(focusTeamId).includes(pl.id) &&
            pl.id !== options.focusPlayerId
          )
            return false;
          if (isLongTermOut(state, pl) && pl.id !== options.focusPlayerId)
            return false;
          return true;
        })
        .sort((a, b) => b.salary - a.salary)
        .slice(0, focusPlayer ? 1 : A.maxCandidates);
      for (const candidate of candidates) {
        const opts = absorptionOptions(state, candidate.id, valuationOptionsForSeeds)
          .sort((a, b) => {
            const pressure = (o: AbsorptionOption) =>
              (o.daysToExpiry !== undefined &&
              o.daysToExpiry <= ABSORPTION_CONSTANTS.expiryPressureDays
                ? 1
                : 0) +
              pairFit(o.absorberTeamId, "absorption");
            const d = pressure(b) - pressure(a);
            return d !== 0 ? d : a.absorberTeamId < b.absorberTeamId ? -1 : 1;
          })
          .slice(0, A.maxAbsorbersPerCandidate);
        for (const option of opts) seedAbsorption(candidate, focusTeamId, option);
      }
    }
    // Focus team absorbs: its own cap room / exception buys a contract
    // (and the compensation picks when surplus is negative).
    const inventory = teamAbsorptionInventory(state, focusTeamId);
    if (inventory.largestAbsorption >= A.minSalary) {
      const incoming = state.teams
        .filter((t) => t.id !== focusTeamId)
        .flatMap((t) =>
          t.players
            .filter(
              (pl) =>
                pl.salary >= A.minSalary &&
                pl.salary <= inventory.largestAbsorption &&
                !pl.isMinimum &&
                !callerProtected.has(pl.id) &&
                !(protectStars && starIdsByTeam.get(t.id)!.includes(pl.id)) &&
                !commonSenseProtected(t.id).includes(pl.id) &&
                !isLongTermOut(state, pl) &&
                (focusPlayer ? pl.id === focusPlayer.player.id : true),
            )
            .map((pl) => ({ pl, teamId: t.id })),
        )
        .map((x) => ({
          ...x,
          surplus: valuePlayer(x.pl, valuationOptionsForSeeds).surplus,
        }))
        .filter((x) => focusPlayer || x.surplus <= -3_000_000)
        .sort((a, b) => a.surplus - b.surplus)
        .slice(0, A.maxCandidates);
      for (const { pl, teamId } of incoming) {
        const option = absorptionOptions(state, pl.id, valuationOptionsForSeeds).find(
          (o) => o.absorberTeamId === focusTeamId,
        );
        if (option) seedAbsorption(pl, teamId, option);
      }
    }
  }
  // --- Sign-and-trade seeds (0.26.0) --------------------------------------
  // July shapes on a projected next-season state (signandtrade.ts).
  // Explicit constructions: completion search on the current state
  // cannot build these (the window is closed in-season and the
  // money is next season's), so each seed carries its projected
  // validation/value as an explicit completion.
  const signAndTradeEnabled = options.signAndTrade ?? true;
  let signAndTradeSeedCount = 0;
  if (signAndTradeEnabled) {
    const ST = SIGN_AND_TRADE_GENERATION_CONSTANTS;
    const candidates = (
      focusPlayer
        ? [focusPlayer.player]
        : focusTeam.players
    )
      .filter((pl) => {
        if (!signAndTradeEligible(pl)) return false;
        if (callerProtected.has(pl.id)) return false;
        const homeId = playerHome.get(pl.id)!.team.id;
        if (
          protectStars &&
          starIdsByTeam.get(homeId)!.includes(pl.id) &&
          pl.id !== options.focusPlayerId &&
          !focusPlayer
        )
          return false;
        if (isLongTermOut(state, pl) && pl.id !== options.focusPlayerId)
          return false;
        return true;
      })
      .sort((a, b) => b.salary - a.salary)
      .slice(0, focusPlayer ? 1 : ST.maxCandidates);
    for (const candidate of candidates) {
      const homeId = playerHome.get(candidate.id)!.team.id;
      const estimate = estimateNextContract(state, candidate.id, valuationOptionsForSeeds);
      const projected = projectOffseasonState(state, candidate.id, estimate);
      const opts = signAndTradeOptions(state, candidate.id, valuationOptionsForSeeds)
        .filter((o) =>
          acquiringFocusPlayer ? o.destinationTeamId === focusTeamId : true,
        )
        .map((o) => {
          const fit = fitBreakdownFor(
            state,
            candidate,
            o.destinationTeamId,
            signals.get(o.destinationTeamId)!,
          );
          const value = evaluateTrade(projected, o.trade, {
            ...valuationOptionsForSeeds,
            skipRationale: true,
          });
          return {
            option: o,
            value,
            rank:
              pairFit(o.destinationTeamId, "sell") * 0.5 +
              fitScore(fit) * 0.5 -
              Math.min(0.3, value.imbalanceDollars / 40_000_000),
          };
        })
        .sort((a, b) => b.rank - a.rank);
      // One shape per destination (best-ranked), capped destinations.
      const seenDest = new Set<string>();
      let seeded = 0;
      for (const { option, value } of opts) {
        if (seenDest.has(option.destinationTeamId)) continue;
        if (seeded >= ST.maxDestinationsPerCandidate) break;
        seenDest.add(option.destinationTeamId);
        seeded += 1;
        signAndTradeSeedCount += 1;
        const validation = validateTrade(projected, option.trade);
        addSeed({
          kind: "sign-and-trade",
          headlinePlayer: candidate,
          fromTeamId: homeId,
          toTeamId: option.destinationTeamId,
          partnerTeamId:
            homeId === focusTeamId ? option.destinationTeamId : homeId,
          pressureFit: pairFit(option.destinationTeamId, "sell"),
          movability:
            candidate.id === options.focusPlayerId
              ? 0.85
              : Math.max(
                  0.35,
                  movability(
                    state,
                    teamById.get(homeId)!,
                    candidate,
                    option.destinationTeamId,
                    options.values,
                  ),
                ),
          signAndTrade: {
            projectedSeason: option.projectedSeason,
            firstYearSalary: estimate.firstYearSalary,
            years: estimate.years,
            totalValue: estimate.totalValue,
            previousSalary: estimate.previousSalary,
            baseYearCompensation: estimate.baseYearCompensation,
            destinationPayrollAfter: option.destinationPayrollAfter,
            projectedFirstApron: option.projectedFirstApron,
            returnPlayerIds: option.returnPlayerIds,
            compensation: option.compensation,
            createdExceptionAmount: option.createdExceptionAmount,
            detail: option.detail,
          },
          explicitCompletion: {
            trade: option.trade,
            validation,
            value,
            addedMovements: option.returnPlayerIds.map((id) => ({
              playerId: id,
              playerName: playerHome.get(id)?.player.name ?? id,
              fromTeamId: option.destinationTeamId,
              toTeamId: homeId,
              salary:
                projected.teams
                  .find((t) => t.id === option.destinationTeamId)
                  ?.players.find((p) => p.id === id)?.salary ?? 0,
            })),
            addedPickMovements: (option.trade.pickMovements ?? []).map((m) => ({
              ...m,
              year: m.createdRight?.year ?? 0,
              round: m.createdRight?.round ?? 2,
              conditional: m.createdRight?.conditional ?? false,
              points: 0,
              ...(m.createdRight?.description
                ? { description: m.createdRight.description }
                : {}),
            })),
            addedDraftRightMovements: [],
            score: 0,
            scoreBreakdown: {
              addedPlayers: { count: option.returnPlayerIds.length, points: 0 },
              salaryMoved: { dollars: estimate.firstYearSalary, points: 0 },
              facilitatorTeams: { count: 0, teamIds: [], points: 0 },
              warnings: { count: validation.warnings.length, points: 0 },
              rosterPressure: { spots: 0, points: 0 },
              picks: { count: option.compensation.length, points: 0 },
              draftRights: { count: 0, points: 0 },
              tradeExceptions: {
                createdDollars: option.createdExceptionAmount,
                points: 0,
              },
              value: {
                imbalanceDollars: value.imbalanceDollars,
                weightPerMillion: 2,
                points: 0,
                netSurplusByTeam: Object.fromEntries(
                  value.teams.map((t) => [t.teamId, t.netSurplus]),
                ),
                fairnessLabel: value.fairness.label,
                usedDefaultValuation: value.valuation.usedDefaultValuation,
              },
            },
            explanation: [option.detail],
          },
        });
      }
    }
  }
  seeds.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    if (a.headlinePlayer.id !== b.headlinePlayer.id)
      return a.headlinePlayer.id < b.headlinePlayer.id ? -1 : 1;
    return a.partnerTeamId < b.partnerTeamId ? -1 : 1;
  });

  // --- Run seeds through completion search ---------------------------------
  const valuationOptions = valuationOptionsForSeeds;
  const rationaleFor = (
    seed: Seed,
    completion: TradeCompletion,
    archetypeDetail: string[] = [],
  ): string[] => {
    const partner = signals.get(seed.partnerTeamId)!;
    const lines: string[] = [];
    lines.push(
      `${focusTeamId} payroll ${fmt(focusSignals.payroll)} (${focusSignals.apronTier})` +
        (focusSignals.hardCapRoom !== null
          ? `, hard-capped at the ${focusSignals.hardCap} apron with ${fmt(Math.max(0, focusSignals.hardCapRoom))} of room`
          : "") +
        `; ${seed.partnerTeamId} payroll ${fmt(partner.payroll)} (${partner.apronTier}).`,
    );
    const partnerFacts: string[] = [];
    if (partner.standings) {
      partnerFacts.push(
        `${partner.standings.wins}-${partner.standings.losses}${partner.standings.conferenceRank ? `, ${partner.standings.conference ?? ""} #${partner.standings.conferenceRank}`.replace(",  #", ", #") : ""}, direction ${partner.direction}`,
      );
    }
    if (partner.heldFirstRoundPicks >= 8)
      partnerFacts.push(`holds ${partner.heldFirstRoundPicks} first-round picks (buyer inventory)`);
    if (partner.heldFirstRoundPicks <= 4)
      partnerFacts.push(`holds only ${partner.heldFirstRoundPicks} first-round picks`);
    if (partner.largestTradeException >= 8_000_000)
      partnerFacts.push(`largest trade exception ${fmt(partner.largestTradeException)}`);
    if (partner.topTwoSalaryShare >= 0.45)
      partnerFacts.push(
        `${Math.round(partner.topTwoSalaryShare * 100)}% of payroll in its top two salaries`,
      );
    if (partner.unmodelledPayrollGap > 10_000_000)
      partnerFacts.push(`${fmt(partner.unmodelledPayrollGap)} unmodelled payroll (dead money/bonuses)`);
    if (partner.restrictionsExpiringSoon.length > 0)
      partnerFacts.push(
        `${partner.restrictionsExpiringSoon.length} player(s) becoming trade-eligible by ${partner.restrictionsExpiringSoon[partner.restrictionsExpiringSoon.length - 1]!.date}`,
      );
    if (partnerFacts.length > 0) {
      lines.push(`${seed.partnerTeamId} signals: ${partnerFacts.join("; ")}.`);
    }
    const hp = seed.headlinePlayer;
    lines.push(
      `Headline: ${hp.name} (${fmt(hp.salary)}) ${seed.fromTeamId} -> ${seed.toTeamId}` +
        (hp.tradeKickerPct ? `, ${Math.round(hp.tradeKickerPct * 100)}% trade kicker` : "") +
        `; movability ${seed.movability} (salary band + restrictions + contract length).`,
    );
    if (hp.contract) {
      const c = hp.contract;
      const facts: string[] = [
        c.yearsRemaining <= 1
          ? `expiring contract (free agent summer ${c.freeAgencyYear}) — the expiring deal is the movable shape — flip, re-sign, or clean books`
          : `${c.yearsRemaining} years remaining, free agent summer ${c.freeAgencyYear}`,
      ];
      if (c.extension) {
        facts.push(
          `signed extension on the books (${c.extension.years} yr from ${c.extension.startsYear}-${String(c.extension.startsYear + 1).slice(2)}` +
            (c.extension.totalValue ? `, ${fmt(c.extension.totalValue)}` : "") +
            `) — commitment signal, movability discounted`,
        );
      }
      if (c.extensionEligible) {
        facts.push(
          "extension-eligible with the decision outstanding (sourced) — uncertainty flag, not a prediction he moves",
        );
      }
      const futureOptions = (c.options ?? []).filter(
        (o) => o.year > (Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026),
      );
      if (futureOptions.length > 0) {
        facts.push(
          `option year(s): ${futureOptions.map((o) => `${o.year}-${String(o.year + 1).slice(2)} ${o.type}`).join(", ")}`,
        );
      }
      lines.push(`Contract: ${facts.join("; ")}.`);
    }
    if (hp.health && (hp.health.status || hp.health.gamesMissedLast3Seasons !== undefined)) {
      const h = hp.health;
      const facts: string[] = [];
      if (h.status) {
        facts.push(
          `reported ${h.status}${h.injury ? ` (${h.injury})` : ""}` +
            (h.since ? ` since ${h.since}` : "") +
            (h.expectedReturn ? `, expected return ${h.expectedReturn}` : "") +
            (h.asOf ? ` (as of ${h.asOf})` : "") +
            (seed.kind === "focus-player" && (h.status === "out" || h.status === "season-ending")
              ? " — focus player: status suppression still applies but movability is floored at 0.3 for the explicit ask"
              : h.status === "out" || h.status === "season-ending"
                ? " — headline movability suppressed by status"
                : h.status === "questionable"
                  ? " — headline movability mildly discounted"
                  : ""),
        );
      }
      if (h.gamesMissedLast3Seasons !== undefined) {
        facts.push(
          `missed ${h.gamesMissedLast3Seasons} games over the last three completed seasons (games not played for any reason)`,
        );
      }
      if (facts.length > 0) lines.push(`Health: ${facts.join("; ")}.`);
    }
    const preference = options.values?.[hp.id]?.marketPreference;
    if (preference?.preferredTeamIds?.includes(seed.toTeamId)) {
      lines.push(
        `Caller-asserted market preference: ${hp.name} prefers ${seed.toTeamId} (supplied in options.values; not library reporting).`,
      );
    } else if (preference?.avoidTeamIds?.includes(seed.toTeamId)) {
      lines.push(
        `Caller-asserted market preference: ${hp.name} avoids ${seed.toTeamId} (supplied in options.values; discounted, not blocked — only a no-trade clause vetoes).`,
      );
    }
    if (hp.fit) {
      const f = hp.fit;
      const facts: string[] = [];
      if (f.position) facts.push(f.position);
      if (f.age !== undefined) facts.push(`age ${f.age}`);
      if (f.minutesPerGame !== undefined) facts.push(`${f.minutesPerGame} mpg`);
      if (f.usageRate !== undefined) facts.push(`${f.usageRate}% usage`);
      if (f.pointsPerGame !== undefined) facts.push(`${f.pointsPerGame} ppg`);
      if (f.trueShootingPct !== undefined) facts.push(`${f.trueShootingPct} TS%`);
      if (facts.length > 0) {
        lines.push(
          `Fit facts (season to date${f.asOf ? `, as of ${f.asOf}` : ""}): ${facts.join(", ")}. Fit score ${fitScore(seed.fit)} (usage overlap ${seed.fit.usageOverlap}, minutes/role ${seed.fit.minutesRole}, age window ${seed.fit.ageWindow}).`,
        );
      }
      for (const line of seed.fit.detail) lines.push(`Fit: ${line}`);
    }
    lines.push(`Archetype: ${classifyArchetype(hp).evidence}`);
    for (const line of archetypeDetail) lines.push(line);
    if (seed.kind === "consolidation" && seed.consolidation) {
      const nameOf = (id: string) => playerHome.get(id)?.player.name ?? id;
      const ballast = seed.consolidation.ballastPlayerIds
        .map((id) => playerHome.get(id)?.player)
        .filter(Boolean) as Player[];
      const ballastFacts = ballast.map(
        (b) =>
          `${b.name} ${fmt(b.salary)}` +
          (b.contract
            ? b.contract.yearsRemaining <= 1
              ? ` expiring (free agent summer ${b.contract.freeAgencyYear})`
              : `, ${b.contract.yearsRemaining} years remaining`
            : ""),
      );
      lines.push(
        `Consolidation: ${focusTeamId} sends salary ballast (${ballastFacts.join(", ")})` +
          (seed.consolidation.youngPlayerIds.length
            ? ` plus young player ${seed.consolidation.youngPlayerIds.map(nameOf).join(", ")}`
            : "") +
          (seed.consolidation.pickIds.length
            ? ` plus ${seed.consolidation.pickIds.length} held first-round pick(s) (${seed.consolidation.pickIds.join(", ")}; ${focusTeamId} holds ${focusSignals.heldFirstRoundPicks} firsts)`
            : "") +
          ` for ${hp.name}. Ballast is matching currency, not the return; pick count is sized to the modelled gross-value gap.`,
      );
      const partnerSignals = signals.get(seed.partnerTeamId)!;
      if (partnerSignals.standings) {
        lines.push(
          `${seed.partnerTeamId} has played like a ${partnerSignals.direction} (${partnerSignals.standings.wins}-${partnerSignals.standings.losses}${partnerSignals.standings.asOf ? ` as of ${partnerSignals.standings.asOf}` : ""}) — direction is an assumption from the record, not reported intent; this deal only makes sense if that holds.`,
        );
      }
    }
    if (seed.kind === "salary-dump" && seed.salaryDump) {
      const v = valuePlayer(hp, valuationOptions);
      const partnerSignals = signals.get(seed.partnerTeamId)!;
      lines.push(
        `Salary dump: ${focusTeamId} attaches ${seed.salaryDump.pickIds.length} pick(s) (${seed.salaryDump.pickIds.join(", ")}) to escape ${hp.name} (${fmt(hp.salary)}` +
          (hp.contract ? `, ${hp.contract.yearsRemaining} years remaining` : "") +
          `; modelled current-season surplus ${fmt(v.currentSeasonSurplus)}, total ${fmt(v.surplus)} under the default heuristic). ` +
          `${seed.partnerTeamId} absorbs via ${seed.salaryDump.absorption}` +
          (seed.salaryDump.tradeExceptionId
            ? ` (${seed.salaryDump.tradeExceptionId}, largest exception ${fmt(partnerSignals.largestTradeException)})`
            : partnerSignals.capRoom > 0
              ? ` (cap room ${fmt(partnerSignals.capRoom)})`
              : "") +
          `; pick compensation is sized to the surplus shortfall — fairness under total multi-year surplus will read worse, because escaping the future years is the point.`,
      );
    }
    if (seed.kind === "absorption" && seed.absorption) {
      const ab = seed.absorption;
      const senderResult = completion.validation.teams.find(
        (t) => t.teamId === ab.senderTeamId,
      );
      const absorberResult = completion.validation.teams.find(
        (t) => t.teamId === ab.absorberTeamId,
      );
      const created = senderResult?.createdTradeExceptions[0];
      lines.push(
        `Absorption: ${ab.absorberTeamId} absorbs ${hp.name} (${fmt(hp.salary)}` +
          (hp.contract ? `, ${hp.contract.yearsRemaining} years remaining` : "") +
          `) whole via ` +
          (ab.route === "cap-room"
            ? "cap room"
            : `${fmt(ab.exceptionAmount ?? 0)} traded player exception${ab.exceptionOrigin ? ` (${ab.exceptionOrigin})` : ""}${ab.exceptionExpires ? ` expiring ${ab.exceptionExpires}` : ""}`) +
          ` — no matching salary back. ${ab.senderTeamId} payroll -> ${fmt(senderResult?.payrollAfter ?? 0)}` +
          (created
            ? ` and creates a ${fmt(created.amount)} exception expiring ${created.expires}`
            : "") +
          `; ${ab.absorberTeamId} payroll -> ${fmt(absorberResult?.payrollAfter ?? 0)}` +
          (ab.waiversNeeded
            ? `, waiving ${ab.waiversNeeded} end-of-bench player(s) for roster room (dead money not modelled)`
            : "") +
          `. Compensation: ` +
          (ab.compensationFrom === "none"
            ? "none — surplus inside the no-compensation band"
            : `${ab.compensationPickIds.length} pick(s)/right(s) (${ab.compensationRights?.length ? ab.compensationRights.map((r) => `${r.label} ~${fmt(r.value)}`).join(", ") : ab.compensationPickIds.join(", ") || "none available"}) from the ${ab.compensationFrom}, priced at 60% of modelled surplus; swap/protected denominations priced from slot distributions`) +
          `.`,
      );
    }
    if (seed.kind === "sign-and-trade" && seed.signAndTrade) {
      lines.push(`Sign-and-trade: ${seed.signAndTrade.detail}`);
    }
    const focusResult = completion.validation.teams.find((t) => t.teamId === focusTeamId);
    lines.push(
      `Legal construction with ${completion.addedMovements.length} added player(s)` +
        (completion.addedPickMovements.length > 0
          ? ` and ${completion.addedPickMovements.length} pick(s)`
          : "") +
        `; fairness ${completion.value.fairness.label}, imbalance ${fmt(completion.value.imbalanceDollars)}` +
        (completion.value.valuation.usedDefaultValuation
          ? " under the default heuristic surplus model (supply values for real fairness)"
          : " under caller values") +
        (focusResult
          ? `; ${focusTeamId} payroll after${seed.kind === "sign-and-trade" ? " (projected next-season state)" : ""}: ${fmt(focusResult.payrollAfter)}.`
          : "."),
    );
    return lines;
  };

  const runSeeds = (relaxCommonSense: boolean) => {
    let nodesVisited = 0;
    let seedsTried = 0;
    let seedsWithCompletions = 0;
    let consolidationSeedsWithCompletions = 0;
    let salaryDumpSeedsWithCompletions = 0;
    let absorptionSeedsWithCompletions = 0;
    let signAndTradeSeedsWithCompletions = 0;
    let threeTeamAttempts = 0;
    const threeTeamAttemptedHeadlines: string[] = [];
    let threeTeamWithCompletions = 0;
    let budgetExhausted = false;
    const facilitatorMeta = new Map<
      string,
      NonNullable<GeneratedTrade["facilitator"]>
    >();
    const generated: GeneratedTrade[] = [];
    const seenSignatures = new Set<string>();
    for (const seed of seeds) {
      if (nodesVisited >= nodeBudget) {
        budgetExhausted = true;
        break;
      }
      seedsTried += 1;
      const seededPlayerIds = seed.consolidation
        ? [
            seed.headlinePlayer.id,
            ...seed.consolidation.ballastPlayerIds,
            ...seed.consolidation.youngPlayerIds,
          ]
        : [seed.headlinePlayer.id, ...(seed.seededOutgoingIds ?? [])];
      const partial: Trade = seed.absorptionTrade
        ? seed.absorptionTrade
        : seed.salaryDump
        ? {
            sides: [
              {
                teamId: seed.fromTeamId,
                outgoingPlayerIds: [seed.headlinePlayer.id],
                ...(seed.salaryDump.pickIds.length
                  ? { outgoingPickIds: [...seed.salaryDump.pickIds] }
                  : {}),
              },
              {
                teamId: seed.toTeamId,
                outgoingPlayerIds: [],
                ...(seed.salaryDump.tradeExceptionId
                  ? { useTradeExceptionIds: [seed.salaryDump.tradeExceptionId] }
                  : {}),
              },
            ],
            playerDestinations: { [seed.headlinePlayer.id]: seed.toTeamId },
            ...(seed.salaryDump.pickIds.length
              ? {
                  pickDestinations: Object.fromEntries(
                    seed.salaryDump.pickIds.map((id) => [id, seed.toTeamId]),
                  ),
                }
              : {}),
          }
        : seed.consolidation
        ? {
            sides: [
              {
                teamId: seed.fromTeamId,
                outgoingPlayerIds: [seed.headlinePlayer.id],
              },
              {
                teamId: seed.toTeamId,
                outgoingPlayerIds: [
                  ...seed.consolidation.ballastPlayerIds,
                  ...seed.consolidation.youngPlayerIds,
                ],
                ...(seed.consolidation.pickIds.length
                  ? { outgoingPickIds: [...seed.consolidation.pickIds] }
                  : {}),
              },
            ],
            playerDestinations: Object.fromEntries([
              [seed.headlinePlayer.id, seed.toTeamId],
              ...[...seed.consolidation.ballastPlayerIds, ...seed.consolidation.youngPlayerIds].map(
                (id) => [id, seed.fromTeamId] as const,
              ),
            ]),
            ...(seed.consolidation.pickIds.length
              ? {
                  pickDestinations: Object.fromEntries(
                    seed.consolidation.pickIds.map((id) => [id, seed.fromTeamId]),
                  ),
                }
              : {}),
          }
        : {
            sides: [
              {
                teamId: seed.fromTeamId,
                outgoingPlayerIds: [seed.headlinePlayer.id],
              },
              {
                teamId: seed.toTeamId,
                outgoingPlayerIds: [...(seed.seededOutgoingIds ?? [])],
              },
            ],
            playerDestinations: {
              [seed.headlinePlayer.id]: seed.toTeamId,
              ...Object.fromEntries(
                (seed.seededOutgoingIds ?? []).map(
                  (id) => [id, seed.fromTeamId] as const,
                ),
              ),
            },
          };
      const involved = new Set([seed.fromTeamId, seed.toTeamId]);
      const protectedIds = [
        ...callerProtected,
        ...(protectStars
          ? [...involved].flatMap((id) => starIdsByTeam.get(id) ?? [])
          : []),
        ...[...involved].flatMap((id) => commonSenseProtected(id, relaxCommonSense)),
        // Long-term-out / season-ending players are not suggested as
        // filler salary (0.10.0); the headline/focus player is excepted
        // by the filter below.
        ...[...involved].flatMap((id) =>
          (teamById.get(id)?.players ?? [])
            .filter((p) => isLongTermOut(state, p))
            .map((p) => p.id),
        ),
        // Consolidation completions must not attach the focus team's
        // best young rotation player as matching filler (0.13.0):
        // age <=24, 15+ mpg, modelled surplus >= $8M stays home unless
        // explicitly seeded.
        ...(seed.kind === "consolidation"
          ? focusTeam.players
              .filter(
                (p) =>
                  (p.fit?.age ?? 99) <= CONSOLIDATION_CONSTANTS.youngMaxAge &&
                  (p.fit?.minutesPerGame ?? 0) >= 15 &&
                  valuePlayer(p, valuationOptions).surplus >= 8_000_000,
              )
              .map((p) => p.id)
          : []),
      ].filter((id) => !seededPlayerIds.includes(id) && id !== options.focusPlayerId);

      const perSeedBudget = Math.min(1200, nodeBudget - nodesVisited);
      let result = seed.explicitCompletion
        ? {
            completions: [seed.explicitCompletion],
            diagnostics: { nodesVisited: 1 },
          }
        : completeTrade(state, partial, {
        maxResults: seed.kind === "absorption" ? 1 : 4,
        maxAdditionalPlayers: seed.kind === "absorption" ? 0 : 3,
        allowPicks: seed.kind !== "absorption",
        protectedPlayerIds: protectedIds,
        maxSearchNodes: perSeedBudget,
        ...valuationOptions,
      });
      nodesVisited += result.diagnostics.nodesVisited;
      // --- Three-team facilitator route (0.21.0) -------------------------
      // Two-team failed legality, or its price is blocked (lean-or-
      // worse fairness / roster pressure): construct facilitator
      // variants explicitly — reroute a non-headline contract to a
      // facilitator who sends a smaller/expiring contract back to the
      // original destination (or absorbs outright), paid in seconds.
      // Explicit construction, not blind search: completion DFS
      // cannot find these within a sane node budget (the Davis
      // roster-overflow shape needs two reroutes at once).
      const threeTeamEnabled = options.threeTeam ?? true;
      const bestTwoTeam = result.completions[0];
      const rosterPressure = bestTwoTeam?.validation.teams.some(
        (t) => t.rosterAfter >= state.constants.maxRoster,
      );
      const trigger: NonNullable<GeneratedTrade["facilitator"]>["trigger"] | null =
        !bestTwoTeam
          ? "two-team-illegal"
          : bestTwoTeam.value.fairness.label === "lean" ||
              (bestTwoTeam.value.imbalanceDollars >
                FACILITATOR_CONSTANTS.blockedImbalanceDollars &&
                bestTwoTeam.value.imbalanceDollars <= 25_000_000)
            ? "blocked-price"
            : rosterPressure &&
                bestTwoTeam.value.imbalanceDollars > 4_000_000
              ? "roster-pressure"
              : null;
      if (
        threeTeamEnabled &&
        trigger &&
        seed.kind !== "salary-dump" &&
        seed.kind !== "absorption" &&
        seed.kind !== "sign-and-trade" &&
        seed.headlinePlayer.salary >= 15_000_000 &&
        threeTeamAttempts < FACILITATOR_CONSTANTS.maxAttempts &&
        !threeTeamAttemptedHeadlines.includes(seed.headlinePlayer.id) &&
        nodesVisited < nodeBudget
      ) {
        const facilitators = facilitatorIds
          .filter((id) => !involved.has(id))
          .slice(0, FACILITATOR_CONSTANTS.maxPerAttempt + 1);
        // Base trade: best two-team completion, or a naive matching
        // construction when two-team found nothing (destination sends
        // its largest unprotected salaries until the headline is
        // matched — the Davis shape: Green/Porzingis/Moody money,
        // Washington roster overflow rerouted to a facilitator).
        let baseTrade: Trade | null = bestTwoTeam?.trade ?? null;
        if (!baseTrade) {
          const destTeam = teamById.get(seed.toTeamId)!;
          const seeded = [...(seed.seededOutgoingIds ?? [])];
          const seededSalary = seeded.reduce(
            (sum, id) => sum + (playerHome.get(id)?.player.salary ?? 0),
            0,
          );
          const greedy = destTeam.players
            .filter(
              (pl) =>
                pl.id !== seed.headlinePlayer.id &&
                !seeded.includes(pl.id) &&
                !protectedIds.includes(pl.id) &&
                !callerProtected.has(pl.id),
            )
            .sort((a, b) => b.salary - a.salary);
          const outgoing = [...seeded];
          let outgoingSalary = seededSalary;
          for (const pl of greedy) {
            if (outgoingSalary >= seed.headlinePlayer.salary) break;
            if (outgoing.length >= 4) break;
            outgoing.push(pl.id);
            outgoingSalary += pl.salary;
          }
          if (outgoingSalary >= seed.headlinePlayer.salary * 0.75) {
            baseTrade = {
              sides: [
                { teamId: seed.fromTeamId, outgoingPlayerIds: [seed.headlinePlayer.id] },
                { teamId: seed.toTeamId, outgoingPlayerIds: outgoing },
              ],
              playerDestinations: Object.fromEntries([
                [seed.headlinePlayer.id, seed.toTeamId],
                ...outgoing.map((id) => [id, seed.fromTeamId] as const),
              ]),
            };
          }
        }
        if (facilitators.length > 0 && baseTrade) {
          threeTeamAttempts += 1;
          threeTeamAttemptedHeadlines.push(seed.headlinePlayer.id);
          const destOf = (trade: Trade, playerId: string, fromTeamId: string) =>
            trade.playerDestinations?.[playerId] ??
            trade.sides.find((x) => x.teamId !== fromTeamId)?.teamId;
          const rerouteCandidates = baseTrade.sides
            .flatMap((side) =>
              side.outgoingPlayerIds
                .filter((id) => id !== seed.headlinePlayer.id)
                .map((id) => ({
                  playerId: id,
                  fromTeamId: side.teamId,
                  toTeamId: destOf(baseTrade!, id, side.teamId)!,
                  salary: playerHome.get(id)?.player.salary ?? 0,
                })),
            )
            .filter((m) => m.salary >= 8_000_000 && m.toTeamId)
            .sort((a, b) => b.salary - a.salary)
            .slice(0, 3);
          interface Variant {
            trade: Trade;
            facilitatorTeamId: string;
            absorbedPlayerIds: string[];
            closeness: number;
          }
          const variants: Variant[] = [];
          for (const reroute of rerouteCandidates) {
            for (const facilitatorTeamId of facilitators) {
              if ((playerHome.get(reroute.playerId)?.player.restrictedDestinations ?? []).includes(facilitatorTeamId)) continue;
              const facTeam = teamById.get(facilitatorTeamId)!;
              const facProtected = new Set([
                ...callerProtected,
                ...(protectStars ? starIdsByTeam.get(facilitatorTeamId) ?? [] : []),
                ...commonSenseProtected(facilitatorTeamId, relaxCommonSense),
                ...facTeam.players
                  .filter((pl) => isLongTermOut(state, pl))
                  .map((pl) => pl.id),
              ]);
              const replacements = facTeam.players
                .filter(
                  (pl) =>
                    !facProtected.has(pl.id) &&
                    // Young rotation players are not facilitator
                    // throw-ins (Edey shape).
                    !(
                      (pl.fit?.age ?? 99) <= 24 &&
                      pl.salary <= 12_000_000 &&
                      (pl.fit?.minutesPerGame ?? 0) >= 15
                    ) &&
                    pl.salary <= reroute.salary * 1.05 &&
                    pl.salary >= reroute.salary * 0.3 &&
                    !(pl.restrictedDestinations ?? []).includes(reroute.toTeamId),
                )
                .sort((a, b) => {
                  const expA = a.contract && a.contract.yearsRemaining <= 1 ? 0 : 1;
                  const expB = b.contract && b.contract.yearsRemaining <= 1 ? 0 : 1;
                  if (expA !== expB) return expA - expB;
                  return Math.abs(a.salary - reroute.salary) - Math.abs(b.salary - reroute.salary) || (a.id < b.id ? -1 : 1);
                })
                .slice(0, 4);
              const replacementDests = [
                reroute.toTeamId,
                ...[...involved].filter((id) => id !== reroute.toTeamId),
              ];
              for (const replacement of [null, ...replacements]) {
               for (const replacementDest of replacement ? replacementDests : [reroute.toTeamId]) {
                const sides = baseTrade.sides.map((side) => ({
                  ...side,
                  outgoingPlayerIds: [...side.outgoingPlayerIds],
                  ...(side.outgoingPickIds
                    ? { outgoingPickIds: [...side.outgoingPickIds] }
                    : {}),
                }));
                sides.push({
                  teamId: facilitatorTeamId,
                  outgoingPlayerIds: replacement ? [replacement.id] : [],
                });
                const destinations: Record<string, string> = {};
                for (const side of baseTrade.sides) {
                  for (const id of side.outgoingPlayerIds) {
                    destinations[id] = destOf(baseTrade, id, side.teamId)!;
                  }
                }
                destinations[reroute.playerId] = facilitatorTeamId;
                if (replacement) destinations[replacement.id] = replacementDest;
                variants.push({
                  trade: {
                    ...baseTrade,
                    sides,
                    playerDestinations: destinations,
                  },
                  facilitatorTeamId,
                  absorbedPlayerIds: [reroute.playerId],
                  closeness: replacement
                    ? Math.abs(replacement.salary - reroute.salary)
                    : reroute.salary,
                });
               }
              }
            }
          }
          // Roster-overflow shapes need two reroutes at once (Davis:
          // Washington at 17 as a straight deal — rerouting one
          // contract still leaves 16). Pair variants, absorb-only or
          // one replacement back.
          if (trigger === "two-team-illegal" && rerouteCandidates.length >= 2) {
            for (let i = 0; i < rerouteCandidates.length; i++) {
              for (let j = i + 1; j < rerouteCandidates.length; j++) {
                const pair = [rerouteCandidates[i]!, rerouteCandidates[j]!];
                if (pair[0]!.toTeamId !== pair[1]!.toTeamId) continue;
                for (const facilitatorTeamId of facilitators) {
                  const sides = baseTrade.sides.map((side) => ({
                    ...side,
                    outgoingPlayerIds: [...side.outgoingPlayerIds],
                    ...(side.outgoingPickIds
                      ? { outgoingPickIds: [...side.outgoingPickIds] }
                      : {}),
                  }));
                  sides.push({ teamId: facilitatorTeamId, outgoingPlayerIds: [] });
                  const destinations: Record<string, string> = {};
                  for (const side of baseTrade.sides) {
                    for (const id of side.outgoingPlayerIds) {
                      destinations[id] = destOf(baseTrade, id, side.teamId)!;
                    }
                  }
                  for (const m of pair) destinations[m.playerId] = facilitatorTeamId;
                  variants.push({
                    trade: { ...baseTrade, sides, playerDestinations: destinations },
                    facilitatorTeamId,
                    absorbedPlayerIds: pair.map((m) => m.playerId),
                    closeness: pair.reduce((sum, m) => sum + m.salary, 0) / 2,
                  });
                }
              }
            }
          }
          variants.sort((a, b) => a.closeness - b.closeness);
          const threeTeamCompletions: TradeCompletion[] = [];
          let evaluated = 0;
          for (const variant of variants) {
            if (threeTeamCompletions.length >= 2 || evaluated >= 14) break;
            if (nodesVisited >= nodeBudget) break;
            nodesVisited += 1;
            const validation0 = validateTrade(state, variant.trade);
            if (!validation0.legal) continue;
            evaluated += 1;
            let trade = variant.trade;
            let validation = validation0;
            let value = evaluateTrade(state, trade, {
              ...valuationOptions,
              skipRationale: true,
            });
            const facilitatorTeamId = variant.facilitatorTeamId;
            const compensationPickIds: string[] = [];
            const netOf = () =>
              value.teams.find((t) => t.teamId === facilitatorTeamId)?.netSurplus ?? 0;
            while (
              netOf() < -2_000_000 &&
              compensationPickIds.length < FACILITATOR_CONSTANTS.maxCompensationPicks
            ) {
              const movingPickIds = new Set([
                ...(trade.pickMovements ?? []).map((m) => m.pickId),
                ...trade.sides.flatMap((x) => x.outgoingPickIds ?? []),
              ]);
              const candidates = [...involved]
                .flatMap((teamId) =>
                  (teamById.get(teamId)?.picks ?? [])
                    .filter(
                      (pk) =>
                        pk.round === 2 && !pk.frozen && !movingPickIds.has(pk.id),
                    )
                    .map((pk) => ({
                      pk,
                      teamId,
                      value: valuePick(state, pk, valuationOptions, teamId).value,
                    })),
                )
                .sort((a, b) => a.value - b.value || (a.pk.id < b.pk.id ? -1 : 1));
              let attached = false;
              for (const cand of candidates.slice(0, 6)) {
                const trial: Trade = {
                  ...trade,
                  pickMovements: [
                    ...(trade.pickMovements ?? []),
                    {
                      pickId: cand.pk.id,
                      fromTeamId: cand.teamId,
                      toTeamId: facilitatorTeamId,
                    },
                  ],
                };
                nodesVisited += 1;
                const trialValidation = validateTrade(state, trial);
                if (!trialValidation.legal) continue;
                const trialValue = evaluateTrade(state, trial, {
                  ...valuationOptions,
                  skipRationale: true,
                });
                const trialNet =
                  trialValue.teams.find((t) => t.teamId === facilitatorTeamId)
                    ?.netSurplus ?? 0;
                if (trialNet <= netOf()) continue;
                trade = trial;
                value = trialValue;
                validation = trialValidation;
                compensationPickIds.push(cand.pk.id);
                attached = true;
                break;
              }
              if (!attached) break;
            }
            if (netOf() < FACILITATOR_CONSTANTS.facilitatorNetFloor) continue;
            // Proactive facilitator deals must not surface lopsided/
            // theft constructions when two-team alternatives exist;
            // the illegal-trigger route is exempt (it is the only
            // legal shape, and the label says what it is).
            if (
              bestTwoTeam &&
              (value.fairness.label === "lopsided" ||
                value.fairness.label === "theft")
            )
              continue;
            if (bestTwoTeam && trigger !== "two-team-illegal") {
              // Facilitation buys legality/roster/payroll shape, not
              // surplus: imbalance may drift slightly, not blow up.
              const improvesImbalance =
                value.imbalanceDollars <=
                bestTwoTeam.value.imbalanceDollars + 2_000_000;
              const relievesRoster =
                Math.max(...validation.teams.map((t) => t.rosterAfter)) <
                Math.max(
                  ...bestTwoTeam.validation.teams.map((t) => t.rosterAfter),
                );
              if (!improvesImbalance && !relievesRoster) continue;
            }
            const addedMovements = trade.sides.flatMap((side) =>
              side.outgoingPlayerIds
                .filter(
                  (id) =>
                    id !== seed.headlinePlayer.id &&
                    !(seed.seededOutgoingIds ?? []).includes(id),
                )
                .map((id) => ({
                  playerId: id,
                  playerName: playerHome.get(id)?.player.name ?? id,
                  fromTeamId: side.teamId,
                  toTeamId: trade.playerDestinations?.[id] ?? facilitatorTeamId,
                  salary: playerHome.get(id)?.player.salary ?? 0,
                })),
            );
            facilitatorMeta.set(canonicalTradeKey(trade), {
              facilitatorTeamId,
              absorbedPlayerIds: variant.absorbedPlayerIds,
              compensationPickIds,
              baseKind: seed.kind,
              trigger,
              facilitatorNetSurplus: Math.round(netOf()),
            });
            threeTeamCompletions.push({
              trade,
              validation,
              value,
              addedMovements,
              addedPickMovements: compensationPickIds.map((pickId) => {
                const movement = (trade.pickMovements ?? []).find(
                  (m) => m.pickId === pickId,
                )!;
                const pick = [...involved]
                  .flatMap((id) => teamById.get(id)?.picks ?? [])
                  .find((pk) => pk.id === pickId)!;
                return {
                  ...movement,
                  year: pick.year,
                  round: pick.round,
                  conditional: pick.conditional ?? false,
                  points: 0,
                  ...(pick.description ? { description: pick.description } : {}),
                };
              }),
              addedDraftRightMovements: [],
              score: 0,
              scoreBreakdown: bestTwoTeam?.scoreBreakdown ?? {
                addedPlayers: { count: addedMovements.length, points: 0 },
                salaryMoved: { dollars: 0, points: 0 },
                facilitatorTeams: { count: 1, teamIds: [facilitatorTeamId], points: 25 },
                warnings: { count: validation.warnings.length, points: 0 },
                rosterPressure: { spots: 0, points: 0 },
                picks: { count: compensationPickIds.length, points: 0 },
                draftRights: { count: 0, points: 0 },
                tradeExceptions: { createdDollars: 0, points: 0 },
                value: {
                  imbalanceDollars: value.imbalanceDollars,
                  weightPerMillion: 2,
                  points: 0,
                  netSurplusByTeam: Object.fromEntries(
                    value.teams.map((t) => [t.teamId, t.netSurplus]),
                  ),
                  fairnessLabel: value.fairness.label,
                  usedDefaultValuation: value.valuation.usedDefaultValuation,
                },
              },
              explanation: [
                `Three-team facilitator construction (0.21.0): ${facilitatorTeamId} absorbs ${variant.absorbedPlayerIds.join(", ")}.`,
              ],
            });
          }
          if (threeTeamCompletions.length > 0) {
            threeTeamWithCompletions += 1;
            result = {
              ...result,
              completions: [...result.completions, ...threeTeamCompletions],
            };
          }
        }
      }
      if (result.completions.length === 0) continue;
      seedsWithCompletions += 1;
      if (seed.kind === "consolidation") consolidationSeedsWithCompletions += 1;
      if (seed.kind === "salary-dump") salaryDumpSeedsWithCompletions += 1;
      if (seed.kind === "absorption") absorptionSeedsWithCompletions += 1;
      if (seed.kind === "sign-and-trade") signAndTradeSeedsWithCompletions += 1;

      for (const completion of result.completions) {
        const signature = canonicalTradeKey(completion.trade);
        if (seenSignatures.has(signature)) continue;
        seenSignatures.add(signature);

        const movements =
          completion.trade.sides.reduce((n, s) => n + s.outgoingPlayerIds.length, 0) +
          (completion.trade.pickMovements ?? []).length;
        const teamCount = completion.trade.sides.length;
        const lineup = completion.value.lineup;
        const destLineup = lineup.teams.find((t) => t.teamId === seed.toTeamId);
        const components = {
          fairness: round3(1 / (1 + completion.value.imbalanceDollars / 12_000_000)),
          pressureFit: round3(seed.pressureFit),
          movability: seed.movability,
          fit: fitScore(seed.fit),
          lineup: round3(0.5 + (destLineup?.score ?? 0) / 2),
          simplicity: round3(
            1 / (1 + 0.35 * Math.max(0, movements - 1) + 0.25 * Math.max(0, teamCount - 2)),
          ),
        };
        // Archetype similarity (0.15.0): computed from the completed
        // trade, not the seed — an acquire seed can become a replica
        // trade when completion sends the same-archetype player out
        // (Ingram in, Barrett out). Salary dumps are exempt:
        // absorption does not care about archetype.
        let archetypeFactor = 1;
        const archetypeDetail: string[] = [];
        if (seed.kind !== "salary-dump" && seed.kind !== "absorption") {
          const destSide = completion.trade.sides.find(
            (s) => s.teamId === seed.toTeamId,
          );
          const outgoing = (destSide?.outgoingPlayerIds ?? [])
            .map((id) => playerHome.get(id)?.player)
            .filter(Boolean) as Player[];
          const similarity = archetypeSimilarityPenalty(
            seed.headlinePlayer,
            outgoing,
          );
          archetypeFactor = Math.min(archetypeFactor, similarity.factor);
          archetypeDetail.push(...similarity.detail);
          // Destination duplication: headline replicates the archetype
          // of the destination's remaining top-usage player.
          const destTeam = teamById.get(seed.toTeamId);
          const outgoingIds = new Set(outgoing.map((p) => p.id));
          const remainingTop = (destTeam?.players ?? [])
            .filter(
              (p) =>
                p.id !== seed.headlinePlayer.id &&
                !outgoingIds.has(p.id) &&
                (p.fit?.games ?? 0) >= 5 &&
                (p.fit?.usageRate ?? 0) >= ARCHETYPE_CONSTANTS.similarityMinUsage,
            )
            .sort(
              (a, b) => (b.fit?.usageRate ?? 0) - (a.fit?.usageRate ?? 0),
            )[0];
          if (
            remainingTop &&
            (seed.headlinePlayer.fit?.usageRate ?? 0) >=
              ARCHETYPE_CONSTANTS.similarityMinUsage &&
            classifyArchetype(remainingTop).archetype ===
              classifyArchetype(seed.headlinePlayer).archetype &&
            classifyArchetype(seed.headlinePlayer).archetype !== "unmodelled"
          ) {
            archetypeFactor = Math.min(
              archetypeFactor,
              ARCHETYPE_CONSTANTS.destinationDuplicationFactor,
            );
            archetypeDetail.push(
              `Archetype: ${seed.headlinePlayer.name} duplicates ${seed.toTeamId}'s remaining top-usage archetype (${remainingTop.name}, ${classifyArchetype(remainingTop).label}) — duplication factor ${ARCHETYPE_CONSTANTS.destinationDuplicationFactor}.`,
            );
          }
        }
        // Blocked-player minutes arbitrage (0.20.0): acquiring a
        // blocked headline or moving a blocker who frees one earns
        // a capped plausibility nudge (max +3 points).
        const destSideForBlocked = completion.trade.sides.find(
          (x) => x.teamId === seed.toTeamId,
        );
        const blockedSignal = blockedTradeSignal(
          state,
          seed.toTeamId,
          [seed.headlinePlayer.id],
          destSideForBlocked?.outgoingPlayerIds ?? [],
        );
        // Acquiring a blocked headline always counts; freeing a
        // blocked teammate counts when the destination is the focus
        // team (a partner's internal unlock does not make Toronto's
        // feed deal more plausible).
        const blockedBonus =
          blockedSignal.acquiredBlocked.length > 0 ||
          seed.toTeamId === focusTeamId
            ? blockedSignal.bonus
            : 0;
        const facilitator = facilitatorMeta.get(signature);
        const facilitatorBonus =
          facilitator &&
          Math.abs(facilitator.facilitatorNetSurplus) <=
            FACILITATOR_CONSTANTS.compensatedBandDollars
            ? 0.02
            : 0;
        // Absorption discount (0.25.0): pure absorption is simple and
        // often fair on surplus, which inflated plausibility past
        // swaps front offices actually make; the route is real but
        // rarer than matching-salary deals.
        const absorptionFactor =
          seed.kind === "absorption"
            ? 0.92
            : seed.kind === "sign-and-trade"
              ? SIGN_AND_TRADE_CONSTANTS.routeFactor
              : 1;
        const score =
          Math.round(
            1000 *
              absorptionFactor *
              archetypeFactor *
              (blockedBonus +
                facilitatorBonus +
                GENERATION_WEIGHTS.fairness * components.fairness +
                GENERATION_WEIGHTS.pressureFit * components.pressureFit +
                GENERATION_WEIGHTS.movability * components.movability +
                GENERATION_WEIGHTS.fit * components.fit +
                GENERATION_WEIGHTS.lineup * components.lineup +
                GENERATION_WEIGHTS.simplicity * components.simplicity),
          ) / 10;
        generated.push({
          kind: facilitator ? "three-team" : seed.kind,
          headline: {
            playerId: seed.headlinePlayer.id,
            playerName: seed.headlinePlayer.name,
            fromTeamId: seed.fromTeamId,
            toTeamId: seed.toTeamId,
            salary: seed.headlinePlayer.salary,
            movability: seed.movability,
            ...(seed.headlinePlayer.contract
              ? {
                  contract: {
                    yearsRemaining: seed.headlinePlayer.contract.yearsRemaining,
                    freeAgencyYear: seed.headlinePlayer.contract.freeAgencyYear,
                    expiring: seed.headlinePlayer.contract.yearsRemaining <= 1,
                    extensionSigned: Boolean(seed.headlinePlayer.contract.extension),
                    extensionEligible: Boolean(seed.headlinePlayer.contract.extensionEligible),
                  },
                }
              : {}),
            ...(seed.headlinePlayer.health
              ? {
                  health: {
                    ...(seed.headlinePlayer.health.status
                      ? { status: seed.headlinePlayer.health.status }
                      : {}),
                    ...(seed.headlinePlayer.health.injury
                      ? { injury: seed.headlinePlayer.health.injury }
                      : {}),
                    ...(seed.headlinePlayer.health.expectedReturn
                      ? { expectedReturn: seed.headlinePlayer.health.expectedReturn }
                      : {}),
                    ...(seed.headlinePlayer.health.gamesMissedLast3Seasons !== undefined
                      ? {
                          gamesMissedLast3Seasons:
                            seed.headlinePlayer.health.gamesMissedLast3Seasons,
                        }
                      : {}),
                  },
                }
              : {}),
            ...(seed.headlinePlayer.fit
              ? {
                  fit: {
                    ...(seed.headlinePlayer.fit.position
                      ? { position: seed.headlinePlayer.fit.position }
                      : {}),
                    ...(seed.headlinePlayer.fit.age !== undefined
                      ? { age: seed.headlinePlayer.fit.age }
                      : {}),
                    ...(seed.headlinePlayer.fit.games !== undefined
                      ? { games: seed.headlinePlayer.fit.games }
                      : {}),
                    ...(seed.headlinePlayer.fit.minutesPerGame !== undefined
                      ? { minutesPerGame: seed.headlinePlayer.fit.minutesPerGame }
                      : {}),
                    ...(seed.headlinePlayer.fit.usageRate !== undefined
                      ? { usageRate: seed.headlinePlayer.fit.usageRate }
                      : {}),
                    ...(seed.headlinePlayer.fit.pointsPerGame !== undefined
                      ? { pointsPerGame: seed.headlinePlayer.fit.pointsPerGame }
                      : {}),
                    ...(seed.headlinePlayer.fit.trueShootingPct !== undefined
                      ? { trueShootingPct: seed.headlinePlayer.fit.trueShootingPct }
                      : {}),
                  },
                }
              : {}),
            archetype: classifyArchetype(seed.headlinePlayer),
          },
          partnerTeamId: seed.partnerTeamId,
          ...(facilitator ? { facilitator } : {}),
          ...(seed.consolidation ? { consolidation: seed.consolidation } : {}),
          ...(seed.salaryDump ? { salaryDump: seed.salaryDump } : {}),
          ...(seed.absorption ? { absorption: seed.absorption } : {}),
          ...(seed.signAndTrade ? { signAndTrade: seed.signAndTrade } : {}),
          trade: completion.trade,
          validation: completion.validation,
          value: completion.value,
          plausibility: {
            score,
            components,
            fitBreakdown: seed.fit,
            weights: GENERATION_WEIGHTS,
            archetypeFactor,
            archetypeDetail,
            lineup,
            blockedBonus,
            facilitatorBonus,
          },
          rationale: [
            ...(facilitator
              ? [
                  `Three-team facilitator deal (0.21.0): ${facilitator.facilitatorTeamId} absorbs ${facilitator.absorbedPlayerIds.map((id) => playerHome.get(id)?.player.name ?? id).join(", ")}` +
                    (facilitator.compensationPickIds.length
                      ? ` for second-round compensation (${facilitator.compensationPickIds.join(", ")})`
                      : " with no pick compensation attached") +
                    `; trigger: ${facilitator.trigger}; facilitator modelled net surplus ${fmt(facilitator.facilitatorNetSurplus)} after compensation.`,
                ]
              : []),
            ...rationaleFor(seed, completion, archetypeDetail),
            ...(destLineup?.detail.map((d) => `Lineup: ${d}`) ?? []),
          ],
          // Filled for returned trades only (0.19.0 perf: rationale
          // for every candidate completion was the slow path).
          problemSolved: {
            teams: [],
            whyNot: "",
            lines: [],
            disclaimer: "",
          },
          addedMovements: completion.addedMovements,
          addedPickMovements: completion.addedPickMovements,
        });
      }
    }

    return {
      generated,
      nodesVisited,
      seedsTried,
      seedsWithCompletions,
      consolidationSeedsWithCompletions,
      salaryDumpSeedsWithCompletions,
      absorptionSeedsWithCompletions,
      signAndTradeSeedsWithCompletions,
      threeTeamAttempts,
      threeTeamWithCompletions,
      threeTeamAttemptedHeadlines,
      budgetExhausted,
    };
  };
  let run = runSeeds(false);
  // 0.23.0: defence valuation can leave a thin feed (PHI) with only
  // lopsided constructions; relaxed protection widens the pool.
  const onlyLopsided =
    run.generated.length > 0 &&
    run.generated.every(
      (t) => t.value.fairness.label === "lopsided" || t.value.fairness.label === "theft",
    );
  if ((run.generated.length === 0 || onlyLopsided) && protectStars) {
    // No legal package exists under full common-sense protection
    // (star-sized constructions need star salary back). Relax
    // scoring-leader / surplus-cornerstone protection — hard
    // cornerstones stay protected — and say so in diagnostics.
    const relaxed = runSeeds(true);
    if (onlyLopsided && relaxed.generated.length > 0) {
      run = {
        ...run,
        generated: [...run.generated, ...relaxed.generated],
        nodesVisited: run.nodesVisited + relaxed.nodesVisited,
      };
    } else if (relaxed.generated.length > 0) {
      notes.push(
        "Common-sense protection relaxed: no legal package existed with scoring leaders / surplus cornerstones protected from filler, so they were allowed as matching salary (young-profile and unpriced-youth cornerstones stayed protected).",
      );
      run = {
        ...relaxed,
        nodesVisited: run.nodesVisited + relaxed.nodesVisited,
        seedsTried: Math.max(run.seedsTried, relaxed.seedsTried),
      };
    }
  }
  const {
    generated,
    nodesVisited,
    seedsTried,
    seedsWithCompletions,
    consolidationSeedsWithCompletions,
    salaryDumpSeedsWithCompletions,
    absorptionSeedsWithCompletions,
    signAndTradeSeedsWithCompletions,
    threeTeamAttempts,
    threeTeamWithCompletions,
    threeTeamAttemptedHeadlines,
    budgetExhausted,
  } = run;

  // Fairness demotion (0.23.0): defence modelling made some
  // constructions genuinely lopsided (PHI: two strong defenders for
  // a liability scorer). Lopsided/theft deals sort below even/lean
  // when alternatives exist — they stay in the feed, labelled.
  const fairnessTier = (t: (typeof generated)[number]) =>
    t.value.fairness.label === "lopsided" || t.value.fairness.label === "theft" ? 1 : 0;
  generated.sort((a, b) => {
    if (fairnessTier(a) !== fairnessTier(b)) return fairnessTier(a) - fairnessTier(b);
    if (b.plausibility.score !== a.plausibility.score)
      return b.plausibility.score - a.plausibility.score;
    if (a.headline.playerId !== b.headline.playerId)
      return a.headline.playerId < b.headline.playerId ? -1 : 1;
    return a.partnerTeamId < b.partnerTeamId ? -1 : 1;
  });

  // Variant collapse (0.12.2): constructions with identical player
  // movements that differ only by pick/cash/waiver sweeteners are one
  // deal for feed purposes — keep the highest-plausibility instance
  // (list is score-sorted above). Without this, throw-in-second-rounder
  // variants read as exact duplicates and crowd out distinct deals.
  const seenPlayerMovements = new Set<string>();
  let collapsedVariants = 0;
  // Absorption supersedes salary-dump for the same headline+partner:
  // the pure construction is the legible version of the same escape.
  const absorptionKeys = new Set(
    generated
      .filter((t) => t.kind === "absorption")
      .map((t) => `${t.headline.playerId}:${t.partnerTeamId}`),
  );
  const deduped = generated
    .filter(
      (t) =>
        t.kind !== "salary-dump" ||
        !absorptionKeys.has(`${t.headline.playerId}:${t.partnerTeamId}`),
    )
    .filter((trade) => {
    const key = playerMovementKey(trade.trade);
    if (seenPlayerMovements.has(key)) {
      collapsedVariants += 1;
      return false;
    }
      seenPlayerMovements.add(key);
      return true;
    });
  if (collapsedVariants > 0) {
    notes.push(
      `Collapsed ${collapsedVariants} pick/cash-sweetener variant(s) of deals already in the feed (identical player movements; highest plausibility kept).`,
    );
  }

  // Diversity: at most two packages per headline player and per partner
  // team in the returned list, so one star's or one partner's variants
  // cannot crowd out the feed.
  const perHeadline = new Map<string, number>();
  const perPartner = new Map<string, number>();
  const trades: GeneratedTrade[] = [];
  for (const trade of deduped) {
    // Three-team variants get their own diversity bucket: they are a
    // different route class, not a filler variant of the two-team deal.
    const headlineKey =
      trade.kind === "three-team" || trade.kind === "absorption" || trade.kind === "sign-and-trade"
        ? `${trade.headline.playerId}:${trade.kind}`
        : trade.headline.playerId;
    const partnerKey =
      trade.kind === "three-team" || trade.kind === "absorption" || trade.kind === "sign-and-trade"
        ? `${trade.partnerTeamId}:${trade.kind}`
        : trade.partnerTeamId;
    const headlineCount = perHeadline.get(headlineKey) ?? 0;
    const partnerCount = perPartner.get(partnerKey) ?? 0;
    if (headlineCount >= 2 || partnerCount >= 2) continue;
    perHeadline.set(headlineKey, headlineCount + 1);
    perPartner.set(partnerKey, partnerCount + 1);
    trades.push(trade);
    if (trades.length >= maxResults) break;
  }

  for (const trade of trades) {
    const rationaleState =
      trade.kind === "sign-and-trade" && trade.signAndTrade
        ? projectOffseasonState(
            state,
            trade.headline.playerId,
            estimateNextContract(state, trade.headline.playerId, valuationOptions),
          )
        : state;
    trade.problemSolved = tradeRationale(rationaleState, trade.trade, {
      lineup: trade.plausibility.lineup,
      fairnessLabel: trade.value.fairness.label,
      kind: trade.kind,
      ...(trade.facilitator
        ? { facilitatorTeamId: trade.facilitator.facilitatorTeamId }
        : {}),
    });
    trade.rationale = [...trade.problemSolved.lines, ...trade.rationale];
    // The completion's embedded value evaluation skipped rationale
    // during search; attach the same object for consistency.
    trade.value.rationale = trade.problemSolved;
  }

  if (budgetExhausted) {
    notes.push(
      `Node budget ${nodeBudget} cut seed exploration short (${seedsTried}/${seeds.length} seeds tried, best-first). Raise options.maxSearchNodes for a deeper feed.`,
    );
  }
  if (trades.length === 0) {
    notes.push(
      "No legal generated packages found within the seed/budget bounds. Try protectStars=false, a different focus, or a larger maxSearchNodes.",
    );
  }

  return {
    trades,
    focus: { teamId: focusTeamId, playerId: options.focusPlayerId ?? null },
    focusSignals,
    partnerSignals: Object.fromEntries(
      [
        ...new Set(
          trades.flatMap((t) => [
            t.partnerTeamId,
            ...(t.facilitator ? [t.facilitator.facilitatorTeamId] : []),
          ]),
        ),
      ].map((id) => [id, signals.get(id)!]),
    ),
    diagnostics: {
      seedsTried,
      seedsWithCompletions,
      nodesVisited,
      budgetExhausted,
      protectedStarIds: protectedStarIds.sort(),
      protectedCornerstoneIds: protectedCornerstoneIds.sort(),
      protectedScoringLeaderIds: protectedScoringLeaderIds.sort(),
      protectedYoungRebuildIds: protectedYoungRebuildIds.sort(),
      usedDefaultValuation: trades.some((t) => t.value.valuation.usedDefaultValuation),
      consolidationSeeds: consolidationSeedCount,
      consolidationSeedsWithCompletions,
      salaryDumpSeeds: salaryDumpSeedCount,
      absorptionSeeds: absorptionSeedCount,
      absorptionSeedsWithCompletions,
      signAndTradeSeeds: signAndTradeSeedCount,
      signAndTradeSeedsWithCompletions,
      salaryDumpSeedsWithCompletions,
      threeTeamAttempts,
      threeTeamWithCompletions,
      facilitatorCandidates: facilitatorIds,
      threeTeamAttemptedHeadlines,
      signalsUsed: SIGNALS_USED,
      missingSignals: MISSING_SIGNALS,
      disclaimer: DISCLAIMER,
      notes,
    },
  };
}
