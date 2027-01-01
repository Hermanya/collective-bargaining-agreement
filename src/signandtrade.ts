import type {
  LeagueState,
  Player,
  TeamState,
  Trade,
} from "./types.ts";
import { fmt, validateTrade } from "./validate.ts";
import {
  pickCurveValueDollars,
  valuePick,
  valuePlayer,
  type ValuationOptions,
} from "./value.ts";
import {
  createdProtectedPick,
  createdSwapRight,
  describeCreatedRight,
  valueProtectedPick,
  valueSwapRight,
} from "./pickcurrency.ts";

/**
 * Sign-and-trade generation (0.26.0).
 *
 * A sign-and-trade is an OFFSEASON route: the player re-signs with
 * his own team (the only team that can sign-and-trade him — he must
 * have been on its roster at the prior season's end) and is traded
 * immediately, completed before the regular season (2023 CBA
 * Art. VII §6(k)). Terms the validator enforces: 3-4 seasons not
 * counting options, first season fully guaranteed, raises capped
 * at 5% even with Bird rights, receiver hard-capped at the first
 * apron for the season, sender finishing above the second apron
 * cannot take salary back, and base-year compensation when the
 * raise over the prior salary exceeds 20% (sender's outgoing
 * matching figure is the greater of prior salary and 50% of new;
 * receiver counts the full new salary).
 *
 * Generation therefore evaluates on a PROJECTED next-season state,
 * labelled as such everywhere it surfaces: expiring contracts off
 * the books, remaining salaries rolled forward, constants scaled
 * by a labelled cap-growth scenario, hard caps reset, the imminent
 * draft's picks removed. It is a shape-finder for July, not a
 * deadline deal — plausibility carries a route discount for the
 * projection uncertainty, and every option is confirmed legal by
 * validateTrade on the projected state.
 *
 * Next-contract estimate is a labelled heuristic: first-year salary
 * from the value model's gross value (production-implied, shrunk
 * toward salary), bounded by the max-salary tiers, 3 years at
 * age 30+, else 4, 5% raises. Caller values override via
 * ValuationOptions like everywhere else.
 */

export const SIGN_AND_TRADE_CONSTANTS = {
  /** Candidate floor: below this, minimum/MLE signings dominate and
   *  sign-and-trade machinery is not the route. */
  minSalary: 8_000_000,
  /** Age ceiling for a 3-4 year sign-and-trade commitment. */
  maxAge: 34,
  /** Cap-growth scenario for the projected constants (labelled;
   *  capSheet's +5% scenario). */
  capGrowthScenario: 0.05,
  /** Return target: share of the new contract's modelled surplus
   *  the sender recovers in picks (labelled heuristic — the sender
   *  also sheds the re-sign decision; the receiver buys Bird-rights
   *  certainty it could not get in open free agency). */
  returnShareOfSurplus: 0.5,
  /** Route discount in generation plausibility: July projection
   *  uncertainty (cap number, other signings, player choice). */
  routeFactor: 0.9,
} as const;

export interface NextContractEstimate {
  playerId: string;
  playerName: string;
  /** Estimated first-year salary of the new deal. */
  firstYearSalary: number;
  years: number;
  annualRaisePct: number;
  totalValue: number;
  previousSalary: number;
  /** Raise over previous salary triggers base-year compensation. */
  baseYearCompensation: boolean;
  /** Sender's outgoing matching figure under BYC (else full salary). */
  outgoingMatchingFigure: number;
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

/** Is this player a sign-and-trade candidate next summer? Expiring
 *  (or a player option for next season he could decline into free
 *  agency), salary above the machinery floor, age inside a 3-4
 *  year commitment. Absence of contract data = unknown, not eligible. */
export function signAndTradeEligible(player: Player): boolean {
  const c = player.contract;
  if (!c) return false;
  if (player.isMinimum || player.contractType === "two-way") return false;
  // Long-term-out players do not get July sign-and-trade shapes
  // seeded (post-surgery Kawhi is not a sign-and-trade candidate).
  const health = player.health?.status;
  if (health === "out" || health === "season-ending") return false;
  if (player.salary < SIGN_AND_TRADE_CONSTANTS.minSalary) return false;
  const age = player.fit?.age;
  if (age !== undefined && age > SIGN_AND_TRADE_CONSTANTS.maxAge) return false;
  if (c.yearsRemaining <= 1) return true;
  // Player option next season: declining makes him a free agent his
  // team can sign-and-trade. (Option year = next season's start year
  // is approximated by freeAgencyYear - 1 when yearsRemaining is 2.)
  return (
    c.yearsRemaining === 2 &&
    (c.options ?? []).some((o) => o.type === "player" || o.type === "eto")
  );
}

export function estimateNextContract(
  state: LeagueState,
  playerId: string,
  valuationOptions: ValuationOptions = {},
): NextContractEstimate {
  const { player } = findPlayer(state, playerId);
  const gross = valuePlayer(player, valuationOptions).grossValue;
  const cap = state.constants.salaryCap;
  // Max-salary tiers by service are unmodelled; bound at 35% of cap
  // and floor at the non-taxpayer MLE neighbourhood — a sign-and-
  // trade candidate below that signs outright somewhere.
  const firstYearSalary = Math.round(
    Math.min(Math.max(gross, cap * 0.09), cap * 0.35),
  );
  const age = player.fit?.age ?? 28;
  const years = age >= 30 ? 3 : 4;
  const annualRaisePct = 0.05;
  let totalValue = 0;
  for (let i = 0; i < years; i += 1) {
    totalValue += firstYearSalary * (1 + annualRaisePct * i);
  }
  const previousSalary = player.salary;
  const baseYearCompensation = firstYearSalary > previousSalary * 1.2;
  return {
    playerId,
    playerName: player.name,
    firstYearSalary,
    years,
    annualRaisePct,
    totalValue: Math.round(totalValue),
    previousSalary,
    baseYearCompensation,
    outgoingMatchingFigure: baseYearCompensation
      ? Math.max(previousSalary, Math.round(firstYearSalary / 2))
      : firstYearSalary,
    detail:
      `${player.name} next contract estimate (labelled heuristic): ` +
      `${years}yr/${fmt(Math.round(totalValue))} from ${fmt(firstYearSalary)} ` +
      `(modelled gross ${fmt(gross)}, 5% raises — the sign-and-trade cap); ` +
      `previous salary ${fmt(previousSalary)}` +
      (baseYearCompensation
        ? `; raise over 20% triggers base-year compensation, sender outgoing figure ${fmt(Math.max(previousSalary, Math.round(firstYearSalary / 2)))}`
        : `; no base-year compensation`),
  };
}

/**
 * Project the league into next July for sign-and-trade evaluation.
 * Labelled scenario, not a forecast: constants +5%, expiring
 * contracts removed, remaining salaries rolled to next season's
 * figure where modelled, the candidate re-signed on his sender at
 * the estimated first-year salary, hard caps reset, picks from the
 * imminent draft removed, expired exceptions dropped. Unmodelled
 * payroll (dead money, bonuses) is NOT carried — projected payrolls
 * are committed-salary floors, stated wherever they surface.
 */
export function projectOffseasonState(
  state: LeagueState,
  candidateId: string,
  estimate: NextContractEstimate,
): LeagueState {
  const seasonStartYear =
    Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  const nextStart = seasonStartYear + 1;
  const growth = 1 + SIGN_AND_TRADE_CONSTANTS.capGrowthScenario;
  const scale = (n: number) => Math.round(n * growth);
  const constants: LeagueState["constants"] = {
    season: `${nextStart}-${String(nextStart + 1).slice(2)}`,
    salaryCap: scale(state.constants.salaryCap),
    luxuryTax: scale(state.constants.luxuryTax),
    firstApron: scale(state.constants.firstApron),
    secondApron: scale(state.constants.secondApron),
    matchingCushion: scale(state.constants.matchingCushion),
    matchingBuffer: state.constants.matchingBuffer,
    cashLimit: scale(state.constants.cashLimit),
    maxRoster: state.constants.maxRoster,
    minRoster: state.constants.minRoster,
    maxOffseasonRoster: state.constants.maxOffseasonRoster ?? 21,
    maxTwoWay: state.constants.maxTwoWay ?? 3,
    tradeDeadline: `${nextStart + 1}-02-11`,
    regularSeasonStart: `${nextStart}-10-19`,
    regularSeasonEnd: `${nextStart + 1}-04-11`,
  };
  const date = `${nextStart}-07-06`;
  const teams: TeamState[] = state.teams.map((team) => {
    const players: Player[] = [];
    for (const p of team.players) {
      if (p.id === candidateId) {
        players.push({
          ...p,
          salary: estimate.firstYearSalary,
          unlikelyBonuses: undefined,
          tradeKickerPct: undefined,
          contract: {
            yearsRemaining: estimate.years,
            salariesByYear: Array.from({ length: estimate.years }, (_, i) =>
              Math.round(estimate.firstYearSalary * (1 + 0.05 * i)),
            ),
            freeAgencyYear: nextStart + estimate.years,
          },
        });
        continue;
      }
      const yearsRemaining = p.contract?.yearsRemaining;
      if (yearsRemaining !== undefined && yearsRemaining <= 1) continue;
      const nextSalary =
        p.contract?.salariesByYear?.[1] ??
        (yearsRemaining === undefined ? p.salary : Math.round(p.salary * 1.05));
      players.push({
        ...p,
        salary: nextSalary,
        unlikelyBonuses: undefined,
        ...(p.contract
          ? {
              contract: {
                ...p.contract,
                yearsRemaining: Math.max(1, p.contract.yearsRemaining - 1),
                salariesByYear: p.contract.salariesByYear?.slice(1),
              },
            }
          : {}),
      });
    }
    return {
      id: team.id,
      ...(team.name ? { name: team.name } : {}),
      payroll: players.reduce((sum, p) => sum + p.salary, 0),
      hardCap: null,
      rosterCount: players.length,
      players,
      picks: (team.picks ?? []).filter((pk) => pk.year > nextStart),
      tradeExceptions: (team.tradeExceptions ?? []).filter(
        (e) => !e.expires || e.expires >= date,
      ),
      ...(team.standings ? { standings: team.standings } : {}),
    };
  });
  return { constants, teams, date };
}

export interface SignAndTradeOption {
  destinationTeamId: string;
  estimate: NextContractEstimate;
  /** Projected season the deal completes in, e.g. "2027-28". */
  projectedSeason: string;
  /** Receiver payroll after, on the projected state; must finish at
   *  or below the projected first apron (hard cap trigger). */
  destinationPayrollAfter: number;
  projectedFirstApron: number;
  /** Salary coming back to the sender, if any (player ids). */
  returnPlayerIds: string[];
  /** Pick compensation to the sender: existing pick ids and/or
   *  created swap/protected rights, with modelled values. */
  compensation: { label: string; value: number }[];
  /** Trade exception the sender creates from the matching gap. */
  createdExceptionAmount: number;
  /** The exact construction, legal on the projected state. */
  trade: Trade;
  detail: string;
}

/**
 * Every destination that can receive this player via sign-and-trade
 * next summer on the projected state, confirmed legal by
 * validateTrade there. Two return shapes per destination at most:
 * picks-only (sender creates a trade exception from the gap) and
 * one contract back plus pick compensation sized to fairness.
 * Compensation denominations include created swap/protected rights
 * (0.26.0) when a clean first overshoots the target.
 */
export function signAndTradeOptions(
  state: LeagueState,
  playerId: string,
  valuationOptions: ValuationOptions = {},
): SignAndTradeOption[] {
  const { player, team: sender } = findPlayer(state, playerId);
  if (!signAndTradeEligible(player)) return [];
  const estimate = estimateNextContract(state, playerId, valuationOptions);
  const projected = projectOffseasonState(state, playerId, estimate);
  const pc = projected.constants;
  const projectedSender = projected.teams.find((t) => t.id === sender.id)!;
  const candidateProjected = projectedSender.players.find(
    (p) => p.id === playerId,
  )!;
  // Surplus of the new deal at the destination: gross (current model)
  // grown one year vs first-year salary, over the deal's years with
  // age decay ignored — labelled heuristic, sizes the return only.
  const gross = valuePlayer(player, valuationOptions).grossValue;
  const surplusPerYear = gross - estimate.firstYearSalary;
  // Facilitation floor: even at zero modelled surplus the sender
  // recovers something — the destination is buying Bird-rights
  // certainty / cap mechanics it cannot get in open free agency,
  // and real sign-and-trade returns cluster around seconds plus
  // the created exception.
  const returnTarget = Math.max(
    Math.round(estimate.firstYearSalary * 0.1),
    Math.round(
      surplusPerYear * estimate.years * SIGN_AND_TRADE_CONSTANTS.returnShareOfSurplus,
    ),
  );

  const options: SignAndTradeOption[] = [];
  for (const dest of projected.teams) {
    if (dest.id === sender.id) continue;
    if ((player.restrictedDestinations ?? []).includes(dest.id)) continue;
    const payrollAfterNoReturn = dest.payroll + estimate.firstYearSalary;
    if (payrollAfterNoReturn > pc.firstApron) continue;

    // Compensation menu from the destination: held seconds, created
    // swap rights on its future firsts, created protected firsts.
    // Priced on the CURRENT state (standings/slots are current
    // facts; the projection only moves money).
    const menu: {
      label: string;
      value: number;
      pickId?: string;
      createdRight?: ReturnType<typeof createdSwapRight>;
    }[] = [];
    const destCurrent = state.teams.find((t) => t.id === dest.id)!;
    for (const pk of destCurrent.picks ?? []) {
      if (pk.round !== 2 || pk.conditional || pk.frozen) continue;
      if (pk.year <= Number.parseInt(pc.season.slice(0, 4), 10)) continue;
      menu.push({
        label: `${pk.year} second-round pick (${pk.id})`,
        value: valuePick(state, pk, valuationOptions, dest.id).value,
        pickId: pk.id,
      });
    }
    const heldFirstYears = (destCurrent.picks ?? [])
      .filter((pk) => pk.round === 1 && !pk.conditional && !pk.frozen)
      .map((pk) => pk.year)
      .filter((y) => y > Number.parseInt(pc.season.slice(0, 4), 10));
    for (const year of [...new Set(heldFirstYears)].slice(0, 4)) {
      const swap = createdSwapRight(dest.id, sender.id, year, 1);
      menu.push({
        label: describeCreatedRight(swap),
        value: valueSwapRight(state, dest.id, sender.id, year, pickCurveValueDollars).value,
        createdRight: swap,
      });
      for (const topN of [10, 4]) {
        const prot = createdProtectedPick(dest.id, sender.id, year, topN);
        menu.push({
          label: describeCreatedRight(prot),
          value: valueProtectedPick(state, dest.id, year, topN, pickCurveValueDollars).value,
          createdRight: prot,
        });
      }
    }
    menu.sort((a, b) => a.value - b.value);
    const pickCompensation = (target: number) => {
      if (target <= 0) return [];
      let best: typeof menu = [];
      let bestCost = Infinity;
      const choose = (start: number, chosen: typeof menu, value: number) => {
        if (chosen.length > 0) {
          const cost =
            value >= target ? value - target : (target - value) * 2 + 500_000;
          if (cost < bestCost) {
            bestCost = cost;
            best = [...chosen];
          }
        }
        if (chosen.length >= 3) return;
        for (let i = start; i < menu.length; i += 1) {
          // One created right per year: swap + protected on the same
          // pick double-encumbers it.
          if (
            menu[i]!.createdRight &&
            chosen.some(
              (c) => c.createdRight && c.createdRight.year === menu[i]!.createdRight!.year,
            )
          ) {
            continue;
          }
          chosen.push(menu[i]!);
          choose(i + 1, chosen, value + menu[i]!.value);
          chosen.pop();
        }
      };
      choose(0, [], 0);
      return best;
    };

    const buildTrade = (
      returnPlayerIds: string[],
      compensation: typeof menu,
    ): Trade => ({
      sides: [
        { teamId: sender.id, outgoingPlayerIds: [playerId] },
        { teamId: dest.id, outgoingPlayerIds: returnPlayerIds },
      ],
      playerDestinations: Object.fromEntries([
        [playerId, dest.id],
        ...returnPlayerIds.map((id) => [id, sender.id] as const),
      ]),
      ...(compensation.length
        ? {
            pickMovements: compensation.map((c) => ({
              pickId: c.pickId ?? c.createdRight!.id,
              fromTeamId: dest.id,
              toTeamId: sender.id,
              ...(c.createdRight ? { createdRight: c.createdRight } : {}),
            })),
          }
        : {}),
      signAndTrades: {
        [playerId]: {
          years: estimate.years,
          firstYearGuaranteed: true,
          wasOnSenderRosterAtSeasonEnd: true,
          previousSalary: estimate.previousSalary,
          annualRaisePct: estimate.annualRaisePct,
        },
      },
    });

    const shapes: { returnPlayerIds: string[]; compensation: typeof menu }[] = [
      { returnPlayerIds: [], compensation: pickCompensation(returnTarget) },
    ];
    // One contract back: destination's mid-size salary that keeps
    // the receiver under the apron and the sender's matching legal.
    const returnCandidates = dest.players
      .filter((p) => {
        if (
          p.salary < estimate.firstYearSalary * 0.35 ||
          p.salary > estimate.firstYearSalary * 0.95 ||
          p.noTradeClause
        ) {
          return false;
        }
        // Common-sense protection: a cornerstone / young starter /
        // scoring leader is not sign-and-trade return filler.
        const age = p.fit?.age ?? 99;
        if (age <= 23 && (p.fit?.minutesPerGame ?? 0) >= 24) return false;
        if ((p.fit?.pointsPerGame ?? 0) >= 17 && age < 32) return false;
        if (valuePlayer(p, valuationOptions).surplus >= 25_000_000) return false;
        return true;
      })
      .sort((a, b) => b.salary - a.salary)
      .slice(0, 2);
    for (const rc of returnCandidates) {
      shapes.push({
        returnPlayerIds: [rc.id],
        compensation: pickCompensation(
          Math.max(0, returnTarget - Math.max(0, valuePlayer(rc, valuationOptions).surplus)),
        ),
      });
    }

    for (const shape of shapes) {
      const trade = buildTrade(shape.returnPlayerIds, shape.compensation);
      const validation = validateTrade(projected, trade);
      if (!validation.legal) continue;
      const destResult = validation.teams.find((t) => t.teamId === dest.id)!;
      const senderResult = validation.teams.find((t) => t.teamId === sender.id)!;
      const created = senderResult.createdTradeExceptions[0]?.amount ?? 0;
      const returnNames = shape.returnPlayerIds.map(
        (id) => dest.players.find((p) => p.id === id)?.name ?? id,
      );
      options.push({
        destinationTeamId: dest.id,
        estimate,
        projectedSeason: pc.season,
        destinationPayrollAfter: destResult.payrollAfter,
        projectedFirstApron: pc.firstApron,
        returnPlayerIds: shape.returnPlayerIds,
        compensation: shape.compensation.map((c) => ({
          label: c.label,
          value: c.value,
        })),
        createdExceptionAmount: created,
        trade,
        detail:
          `Sign-and-trade (projected ${pc.season}, constants +${Math.round(SIGN_AND_TRADE_CONSTANTS.capGrowthScenario * 100)}% scenario): ` +
          `${sender.id} re-signs ${player.name} ${estimate.years}yr/${fmt(estimate.totalValue)} ` +
          `(from ${fmt(estimate.firstYearSalary)}, 5% raises) and trades him to ${dest.id}; ` +
          `${dest.id} finishes at ${fmt(destResult.payrollAfter)} vs projected first apron ` +
          `${fmt(pc.firstApron)} and is hard-capped there. Return: ` +
          (returnNames.length ? `${returnNames.join(", ")} plus ` : "") +
          (shape.compensation.length
            ? shape.compensation
                .map((c) => `${c.label} (~${fmt(c.value)})`)
                .join(", ")
            : "no pick compensation") +
          (created
            ? `; ${sender.id} creates a ${fmt(created)} trade exception from the matching gap`
            : "") +
          (estimate.baseYearCompensation
            ? `; base-year compensation: ${sender.id} outgoing figure ${fmt(estimate.outgoingMatchingFigure)}`
            : "") +
          `. Projected payrolls are committed-salary floors (unmodelled dead money/bonuses not carried).`,
      });
      void candidateProjected;
    }
  }
  return options.sort(
    (a, b) =>
      a.destinationPayrollAfter - b.destinationPayrollAfter ||
      (a.destinationTeamId < b.destinationTeamId ? -1 : 1),
  );
}
