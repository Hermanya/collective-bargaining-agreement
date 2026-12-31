import type { LeagueState, Player, TeamState, Trade, TradeException } from "./types.ts";
import { fmt, incomingApronSalaryOf, incomingSalaryOf, validateTrade } from "./validate.ts";
import { valuePlayer, type ValuationOptions } from "./value.ts";

/**
 * TPE / cap-space absorption (0.25.0): the salary-dump shape as a
 * first-class route. A team with a traded player exception (2023 CBA
 * Art. VII §6(j), non-simultaneous trade) or cap room absorbs a
 * contract whole — no matching salary back — and the price is picks,
 * sized by the contract's modelled surplus and years. Salary-dump
 * seeding (0.14.0) only escaped negative-surplus multi-year deals;
 * absorption also covers expiring contracts (Barrett into Charlotte's
 * $40.8M exception is the worked example) and positive-surplus
 * contracts an absorber buys with picks.
 *
 * Apron restrictions modelled (validateTrade is the authority; every
 * option returned here is confirmed by constructing the trade and
 * validating it): no TPE usable finishing above the second apron;
 * prior-season TPEs unusable finishing above the first apron; the
 * +$250k buffer unavailable above the first apron; exceptions cannot
 * be combined on one player. Expiry is use-it-or-lose-it pressure:
 * most snapshot exceptions expire around the Feb 11, 2027 deadline.
 */

export const ABSORPTION_CONSTANTS = {
  /** Compensation target = this share of |surplus| (labelled heuristic:
   *  the sender also buys room/roster relief, the absorber also buys
   *  Bird rights / an expiring flip chip, so full surplus overprices). */
  compensationShareOfSurplus: 0.6,
  /** Surplus inside this band prices at no picks either way. */
  noCompensationBandDollars: 2_000_000,
  /** Exception expiring within this many days of the state date counts
   *  as use-it-or-lose-it pressure in generation ranking. */
  expiryPressureDays: 60,
} as const;

export interface ExceptionInventoryEntry {
  id: string;
  amount: number;
  kind: string;
  expires?: string;
  createdDate?: string;
  origin?: string;
  source?: string;
  /** Days from the state date to expiry; negative = expired. */
  daysToExpiry?: number;
  /** Largest incoming salary this exception can absorb for this team
   *  right now, apron restrictions applied at the team's current
   *  payroll (payrollAfter moves with the absorbed salary, so this is
   *  an upper bound — absorptionOptions validates exactly). 0 when
   *  unusable at current payroll. */
  absorbCapacity: number;
  usable: boolean;
  note: string;
}

export interface TeamAbsorptionInventory {
  teamId: string;
  payroll: number;
  capRoom: number;
  rosterCount: number;
  openRosterSpots: number;
  exceptions: ExceptionInventoryEntry[];
  /** Largest single-contract absorption available (cap room or best
   *  usable exception capacity). */
  largestAbsorption: number;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (new Date(`${toIso}T00:00:00Z`).getTime() -
      new Date(`${fromIso}T00:00:00Z`).getTime()) /
      86_400_000,
  );
}

function leagueYearStartOf(state: LeagueState): string {
  const year = Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  return `${year}-07-01`;
}

/** Capacity of one exception for absorbing `incomingSalary` given the
 *  absorber's payroll after the deal; 0 when a restriction bars it. */
export function exceptionCapacity(
  state: LeagueState,
  exception: TradeException,
  payrollAfter: number,
): number {
  const c = state.constants;
  const kind = exception.kind ?? "tpe";
  if (exception.expires && exception.expires < state.date) return 0;
  if (kind === "tpe" || kind === "taxpayer-mle") {
    if (payrollAfter > c.secondApron) return 0;
  } else if (payrollAfter > c.firstApron) {
    return 0;
  }
  if (
    kind === "tpe" &&
    payrollAfter > c.firstApron &&
    exception.createdDate &&
    exception.createdDate < leagueYearStartOf(state)
  ) {
    return 0;
  }
  return (
    exception.amount +
    (kind === "tpe" && payrollAfter <= c.firstApron ? c.matchingBuffer : 0)
  );
}

export function teamAbsorptionInventory(
  state: LeagueState,
  teamId: string,
): TeamAbsorptionInventory {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) throw new Error(`Unknown team "${teamId}" in league state.`);
  const c = state.constants;
  const capRoom = Math.max(0, c.salaryCap - team.payroll);
  const exceptions = (team.tradeExceptions ?? []).map((e) => {
    const capacity = exceptionCapacity(state, e, team.payroll);
    const daysToExpiry = e.expires ? daysBetween(state.date, e.expires) : undefined;
    const note =
      daysToExpiry !== undefined && daysToExpiry < 0
        ? `expired ${e.expires}`
        : capacity === 0
          ? team.payroll > c.secondApron
            ? "unusable above the second apron"
            : "unusable at current payroll (apron restriction)"
          : daysToExpiry !== undefined &&
              daysToExpiry <= ABSORPTION_CONSTANTS.expiryPressureDays
            ? `use-it-or-lose-it: expires ${e.expires} (${daysToExpiry}d)`
            : `absorbs up to ${fmt(capacity)}`;
    return {
      id: e.id,
      amount: e.amount,
      kind: e.kind ?? "tpe",
      ...(e.expires ? { expires: e.expires } : {}),
      ...(e.createdDate ? { createdDate: e.createdDate } : {}),
      ...(e.origin ? { origin: e.origin } : {}),
      ...(e.source ? { source: e.source } : {}),
      ...(daysToExpiry !== undefined ? { daysToExpiry } : {}),
      absorbCapacity: capacity,
      usable: capacity > 0,
      note,
    };
  });
  return {
    teamId,
    payroll: team.payroll,
    capRoom,
    rosterCount: team.rosterCount,
    openRosterSpots: Math.max(0, c.maxRoster - team.rosterCount),
    exceptions,
    largestAbsorption: Math.max(
      capRoom + (capRoom > 0 ? c.matchingBuffer : 0),
      ...exceptions.map((e) => e.absorbCapacity),
      0,
    ),
  };
}

export interface AbsorptionOption {
  absorberTeamId: string;
  route: "cap-room" | "trade-exception";
  tradeExceptionId?: string;
  exceptionAmount?: number;
  exceptionExpires?: string;
  exceptionOrigin?: string;
  daysToExpiry?: number;
  /** Apron payroll the absorber takes on / sender sheds. */
  absorbedApronSalary: number;
  absorberPayrollAfter: number;
  senderPayrollAfter: number;
  /** Roster spots the absorber must clear by waiving end-of-bench
   *  players (modelled waivedCount; dead money not modelled). */
  waiversNeeded: number;
  /** Modelled surplus of the contract (negative = sender pays). */
  contractSurplus: number;
  /** Pick compensation target in modelled dollars, and who pays it. */
  compensationDollars: number;
  compensationFrom: "sender" | "absorber" | "none";
  /** The exact legal construction (player + declared exception;
   *  compensation picks not yet attached). */
  trade: Trade;
  detail: string;
}

function findPlayer(
  state: LeagueState,
  playerId: string,
): { player: Player; team: TeamState } {
  for (const team of state.teams) {
    const player = team.players.find((p) => p.id === playerId);
    if (player) return { player, team };
  }
  throw new Error(`Unknown player "${playerId}" in league state.`);
}

/**
 * Every team that can absorb this player's contract whole right now,
 * via cap room or a single declared exception, confirmed legal by
 * validateTrade. Compensation is priced from modelled surplus:
 * negative surplus, the sender attaches picks; positive, the absorber
 * buys the asset with picks; inside the band, straight absorption.
 */
export function absorptionOptions(
  state: LeagueState,
  playerId: string,
  valuationOptions: ValuationOptions = {},
): AbsorptionOption[] {
  const { player, team: sender } = findPlayer(state, playerId);
  const c = state.constants;
  const incoming = incomingSalaryOf(player);
  const apron = incomingApronSalaryOf(player);
  const surplus = valuePlayer(player, valuationOptions).surplus;
  const compensationDollars =
    Math.abs(surplus) <= ABSORPTION_CONSTANTS.noCompensationBandDollars
      ? 0
      : Math.round(
          Math.abs(surplus) * ABSORPTION_CONSTANTS.compensationShareOfSurplus,
        );
  const compensationFrom: AbsorptionOption["compensationFrom"] =
    compensationDollars === 0 ? "none" : surplus < 0 ? "sender" : "absorber";

  const options: AbsorptionOption[] = [];
  for (const absorber of state.teams) {
    if (absorber.id === sender.id) continue;
    if ((player.restrictedDestinations ?? []).includes(absorber.id)) continue;
    const payrollAfter = absorber.payroll + apron;
    const waiversNeeded = Math.max(
      0,
      absorber.rosterCount + 1 - c.maxRoster,
    );
    const routes: {
      route: AbsorptionOption["route"];
      exception?: TradeException;
    }[] = [];
    if (payrollAfter <= c.salaryCap + c.matchingBuffer) {
      routes.push({ route: "cap-room" });
    }
    for (const e of absorber.tradeExceptions ?? []) {
      if (exceptionCapacity(state, e, payrollAfter) >= incoming) {
        routes.push({ route: "trade-exception", exception: e });
      }
    }
    // Prefer the smallest sufficient exception (preserve the big one),
    // cap room first when it fits (no exception burned).
    routes.sort((a, b) => {
      if (a.route !== b.route) return a.route === "cap-room" ? -1 : 1;
      return (a.exception?.amount ?? 0) - (b.exception?.amount ?? 0);
    });
    const chosen = routes[0];
    if (!chosen) continue;
    const trade: Trade = {
      sides: [
        { teamId: sender.id, outgoingPlayerIds: [player.id] },
        {
          teamId: absorber.id,
          outgoingPlayerIds: [],
          ...(chosen.exception
            ? { useTradeExceptionIds: [chosen.exception.id] }
            : {}),
          ...(waiversNeeded ? { waivedCount: waiversNeeded } : {}),
        },
      ],
      playerDestinations: { [player.id]: absorber.id },
    };
    const validation = validateTrade(state, trade);
    if (!validation.legal) continue;
    const senderAfter =
      validation.teams.find((t) => t.teamId === sender.id)?.payrollAfter ??
      sender.payroll - apron;
    const e = chosen.exception;
    options.push({
      absorberTeamId: absorber.id,
      route: chosen.route,
      ...(e
        ? {
            tradeExceptionId: e.id,
            exceptionAmount: e.amount,
            ...(e.expires ? { exceptionExpires: e.expires } : {}),
            ...(e.origin ? { exceptionOrigin: e.origin } : {}),
            ...(e.expires
              ? { daysToExpiry: daysBetween(state.date, e.expires) }
              : {}),
          }
        : {}),
      absorbedApronSalary: apron,
      absorberPayrollAfter: payrollAfter,
      senderPayrollAfter: senderAfter,
      waiversNeeded,
      contractSurplus: surplus,
      compensationDollars,
      compensationFrom,
      trade,
      detail:
        `${absorber.id} absorbs ${player.name} (${fmt(player.salary)}` +
        `${player.contract ? `, ${player.contract.yearsRemaining} yr` : ""}) via ` +
        (chosen.route === "cap-room"
          ? `cap room`
          : `${fmt(e!.amount)} traded player exception${e!.origin ? ` (${e!.origin})` : ""}${e!.expires ? ` expiring ${e!.expires}` : ""}`) +
        `; ${sender.id} payroll ${fmt(sender.payroll)} -> ${fmt(senderAfter)} and creates a ${fmt(incoming)} exception; ` +
        `${absorber.id} payroll -> ${fmt(payrollAfter)}` +
        (waiversNeeded ? `, waiving ${waiversNeeded} to make roster room` : "") +
        `; modelled surplus ${fmt(surplus)}, compensation ~${fmt(compensationDollars)} in picks from the ${compensationFrom}.`,
    });
  }
  return options.sort((a, b) => {
    const expiry = (o: AbsorptionOption) => o.daysToExpiry ?? 9999;
    return expiry(a) - expiry(b) || (a.absorberTeamId < b.absorberTeamId ? -1 : 1);
  });
}
