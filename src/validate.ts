import type {
  CreatedTradeException,
  DraftPick,
  DraftRight,
  HardCap,
  LeagueState,
  PickMovement,
  Player,
  SignAndTradeTerms,
  TeamResult,
  TeamState,
  Trade,
  TradeWarning,
  ValidationResult,
  Violation,
} from "./types.ts";

export function fmt(n: number): string {
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(Math.round(n));
  return `${sign}$${abs.toLocaleString("en-US")}`;
}

/** Salary figure the receiving team counts for matching (Art. VII
 *  §6(j)): poison-pill average if set, plus any trade kicker. Unlikely
 *  bonuses are excluded from Salary (Art. VII §3(d)(1)) and therefore
 *  from matching. Two-way contracts count $0. */
export function incomingSalaryOf(player: Player): number {
  if (player.contractType === "two-way") return 0;
  const base = player.poisonPillIncomingSalary ?? player.salary;
  const kicker = player.tradeKickerPct ? player.salary * player.tradeKickerPct : 0;
  return Math.round(base + kicker);
}

/** Salary figure the sending team counts as outgoing for matching.
 *  Two-way contracts count $0. In a sign-and-trade with a raise over 20%
 *  (base-year compensation), the figure is the greater of the previous
 *  salary and 50% of the new salary; the receiver counts the full salary. */
export function outgoingSalaryOf(
  player: Player,
  signAndTrade?: SignAndTradeTerms,
): number {
  if (player.contractType === "two-way") return 0;
  if (
    signAndTrade?.previousSalary !== undefined &&
    player.salary > signAndTrade.previousSalary * 1.2
  ) {
    return Math.max(signAndTrade.previousSalary, Math.round(player.salary / 2));
  }
  return player.salary;
}

/** Apron Team Salary figure a player carries (2023 CBA Art. VII
 *  §2(e)(1)(i)): Salary plus all Performance Bonuses excluded from
 *  Salary under §3(d) — i.e. unlikely bonuses. This is the amount that
 *  leaves the sender's apron payroll and joins the receiver's, which
 *  is what hard-cap tests measure. Before 0.16.0 the validator moved
 *  only `salary`, leaving a traded player's unlikely bonuses stranded
 *  in the sender's payrollAfter (Toronto/Barrett: $3.6M), which
 *  falsely failed hard-cap-legal trades. Two-way contracts count $0. */
export function apronSalaryOf(player: Player): number {
  if (player.contractType === "two-way") return 0;
  return player.salary + (player.unlikelyBonuses ?? 0);
}

/** Apron payroll the receiving team takes on: incoming matching figure
 *  (kicker/poison-pill included) plus unlikely bonuses, which count
 *  toward Apron Team Salary (Art. VII §2(e)(1)(i)) even though they
 *  are excluded from matching Salary (§3(d)(1)). */
export function incomingApronSalaryOf(player: Player): number {
  if (player.contractType === "two-way") return 0;
  return incomingSalaryOf(player) + (player.unlikelyBonuses ?? 0);
}

function addOneYear(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return isoDate;
  d.setUTCFullYear(d.getUTCFullYear() + 1);
  return d.toISOString().slice(0, 10);
}

/**
 * Maximum incoming salary for a team, by where its payroll lands after the trade.
 *
 * - Resulting payroll at/below the cap: absorb into cap room + $250k.
 * - Over the cap, resulting payroll below the first apron: expanded matching —
 *   the greater of (a) the lesser of 200% + $250k and outgoing + cushion,
 *   and (b) 125% + $250k. (CBA Art. VII §6(j), expanded Traded Player exception.)
 * - Resulting payroll above the first apron: 100% of outgoing, no buffer.
 *
 * `payrollBefore` is Apron Team Salary before the trade.
 * `outgoingApronSalary` is the apron payroll the outgoing players
 * carry away (salary + unlikely bonuses, Art. VII §2(e)(1)(i)); it
 * defaults to `outgoingSalary`. The apron ceiling on expanded
 * matching must be measured after that full apron relief, not after
 * matching salary alone — otherwise a hard-capped team trading a
 * player with unlikely bonuses is denied room the CBA gives it.
 */
export function maxIncomingSalary(
  constants: LeagueState["constants"],
  payrollBefore: number,
  outgoingSalary: number,
  outgoingApronSalary: number = outgoingSalary,
): number {
  const { salaryCap, firstApron, matchingCushion, matchingBuffer } = constants;
  const payrollWithoutOutgoing = payrollBefore - outgoingApronSalary;

  // Cap-room absorption: incoming that keeps the team at/below cap + buffer.
  const capRoomMax = salaryCap + matchingBuffer - payrollWithoutOutgoing;

  const expanded = Math.max(
    Math.min(2 * outgoingSalary + matchingBuffer, outgoingSalary + matchingCushion),
    Math.floor(1.25 * outgoingSalary) + matchingBuffer,
  );

  // The expanded bands are only available if the resulting payroll stays
  // below the first apron; above it, matching is a strict 100%.
  const expandedCeiling = firstApron - payrollWithoutOutgoing; // exclusive-ish bound
  const expandedMax = Math.min(expanded, Math.max(expandedCeiling, 0));

  return Math.max(capRoomMax, expandedMax, outgoingSalary);
}

function apronLine(constants: LeagueState["constants"], hardCap: HardCap): number | null {
  if (hardCap === "first") return constants.firstApron;
  if (hardCap === "second") return constants.secondApron;
  return null;
}

/**
 * The league-calendar phase a trade date falls in — declared once here
 * instead of re-derived per rule. Before 0.11.1 this state machine was
 * implicit: the trade-window block, roster limits, Stepien's June
 * window, the sign-and-trade window, and the prior-season-TPE test each
 * re-parsed the season and re-compared dates, with different guards for
 * missing constants (roster limits default to in-season; the trade
 * window stays silent; complete.ts never applied the June window at
 * all). deriveSeasonCalendar is now the single derivation; the boolean
 * fields preserve each rule's historical default exactly, and `phase`
 * names the state — including "unknown" for missing/stale constants,
 * which the scattered comparisons could not express.
 */
export type SeasonPhase =
  | "prior-league-year"
  | "preseason"
  | "in-season-open"
  | "in-season-closed"
  | "offseason"
  | "unknown";

export interface SeasonCalendar {
  phase: SeasonPhase;
  /** Start year parsed from constants.season ("2026-27" -> 2026), or
   *  null when unparseable. Other modules fall back to 2026 for scoring
   *  heuristics; legality rules treat it as unknown. */
  seasonStartYear: number | null;
  /** `${seasonStartYear}-07-01`, or null when the season is unparseable. */
  leagueYearStart: string | null;
  /** `${seasonStartYear + 1}-06-30`, or null when unparseable. */
  leagueYearEnd: string | null;
  /** Date is before the league year: prior-season salaries/rules apply. */
  priorLeagueYear: boolean;
  /** After the trade deadline through the regular-season end: in-season
   *  trading is closed. Requires both dates modelled. */
  tradingClosed: boolean;
  /** After the regular season through the league-year end: trading has
   *  reopened under next-season rules this engine only warns about.
   *  Stepien's "June window" is this same state (the imminent draft is
   *  current, not future) — one state, previously two derivations. */
  offseasonAfterSeason: boolean;
  /** Roster-limit sense of in-season. Defaults true when the season
   *  dates are unmodelled (historical behaviour, preserved). */
  inSeason: boolean;
  /** Sign-and-trades must complete before the regular season; closed
   *  from regularSeasonStart onward. Requires the date modelled. Note
   *  this stays closed in the following offseason under stale constants
   *  — preserved behaviour, surfaced by phase "unknown" there. */
  signAndTradeClosed: boolean;
  /** First future draft year for Stepien purposes: seasonStartYear + 1,
   *  or + 2 in the offseason June window. Null when unparseable. */
  nextDraftYear: number | null;
}

export function deriveSeasonCalendar(
  constants: LeagueState["constants"],
  date: string,
): SeasonCalendar {
  const parsed = Number.parseInt(constants.season.slice(0, 4), 10);
  const seasonStartYear = Number.isFinite(parsed) ? parsed : null;
  const leagueYearStart = seasonStartYear !== null ? `${seasonStartYear}-07-01` : null;
  const leagueYearEnd = seasonStartYear !== null ? `${seasonStartYear + 1}-06-30` : null;
  const { tradeDeadline, regularSeasonStart, regularSeasonEnd } = constants;

  const priorLeagueYear = leagueYearStart !== null && date < leagueYearStart;
  const tradingClosed =
    tradeDeadline !== undefined &&
    regularSeasonEnd !== undefined &&
    date > tradeDeadline &&
    date <= regularSeasonEnd;
  const offseasonAfterSeason =
    regularSeasonEnd !== undefined &&
    leagueYearEnd !== null &&
    date > regularSeasonEnd &&
    date <= leagueYearEnd;
  const inSeason =
    (regularSeasonStart === undefined || date >= regularSeasonStart) &&
    (regularSeasonEnd === undefined || date <= regularSeasonEnd);
  const signAndTradeClosed =
    regularSeasonStart !== undefined && date >= regularSeasonStart;
  const nextDraftYear =
    seasonStartYear !== null
      ? seasonStartYear + (offseasonAfterSeason ? 2 : 1)
      : null;

  const phase: SeasonPhase = priorLeagueYear
    ? "prior-league-year"
    : tradingClosed
      ? "in-season-closed"
      : offseasonAfterSeason
        ? "offseason"
        : regularSeasonStart !== undefined && date < regularSeasonStart
          ? "preseason"
          : inSeason && regularSeasonStart !== undefined && regularSeasonEnd !== undefined
            ? "in-season-open"
            : "unknown";

  return {
    phase,
    seasonStartYear,
    leagueYearStart,
    leagueYearEnd,
    priorLeagueYear,
    tradingClosed,
    offseasonAfterSeason,
    inSeason,
    signAndTradeClosed,
    nextDraftYear,
  };
}

export function validateTrade(state: LeagueState, trade: Trade): ValidationResult {
  const { constants } = state;
  const violations: Violation[] = [];
  const warnings: TradeWarning[] = [];
  const explanation: string[] = [];

  const teamById = new Map(state.teams.map((t) => [t.id, t]));
  const playerOwner = new Map<string, { team: TeamState; player: Player }>();
  for (const team of state.teams) {
    for (const player of team.players) playerOwner.set(player.id, { team, player });
    for (const player of team.twoWayPlayers ?? []) {
      if (!playerOwner.has(player.id)) {
        playerOwner.set(player.id, { team, player: { ...player, contractType: "two-way" } });
      }
    }
  }

  // --- Trade window --------------------------------------------------------
  // Phase from deriveSeasonCalendar (single derivation; see its doc).
  // In-season trades close at the deadline and reopen after the regular
  // season under offseason rules (next-season salaries, expiring-contract
  // restrictions) this engine does not model — hence violation only for
  // the certain window, warnings outside it.
  const calendar = deriveSeasonCalendar(constants, state.date);
  if (calendar.tradingClosed) {
    violations.push({
      rule: "trade-window",
      teamId: trade.sides[0]?.teamId ?? "",
      detail:
        `Trade date ${state.date} is after the ${constants.season} trade deadline ` +
        `(${constants.tradeDeadline}) and before the regular season ends ` +
        `(${constants.regularSeasonEnd}); in-season trading is closed.`,
    });
  } else if (calendar.offseasonAfterSeason) {
    warnings.push({
      rule: "trade-window",
      teamId: trade.sides[0]?.teamId ?? "",
      detail:
        `Trade date ${state.date} is in the offseason window after the regular season: ` +
        `trading has reopened, but next-season salaries and expiring-contract rules ` +
        `apply and are not modelled; figures here use current-season salary.`,
    });
  } else if (calendar.priorLeagueYear) {
    warnings.push({
      rule: "trade-window",
      teamId: trade.sides[0]?.teamId ?? "",
      detail:
        `Trade date ${state.date} precedes the ${constants.season} league year ` +
        `(starts ${calendar.leagueYearStart}); prior-season salaries and rules would apply.`,
    });
  }

  const sideByTeam = new Map(trade.sides.map((s) => [s.teamId, s]));
  for (const side of trade.sides) {
    if (!teamById.has(side.teamId)) {
      violations.push({
        rule: "unknown-team",
        teamId: side.teamId,
        detail: `Team "${side.teamId}" is not in the league state.`,
      });
    }
  }

  // Resolve destinations.
  const destinationOf = (playerId: string, fromTeamId: string): string | undefined => {
    const explicit = trade.playerDestinations?.[playerId];
    if (explicit) return explicit;
    if (trade.sides.length === 2) {
      return trade.sides.find((s) => s.teamId !== fromTeamId)?.teamId;
    }
    return undefined;
  };

  interface Flow {
    player: Player;
    fromTeamId: string;
    toTeamId: string;
  }
  const flows: Flow[] = [];
  const seenOutgoing = new Set<string>();

  for (const side of trade.sides) {
    for (const playerId of side.outgoingPlayerIds) {
      if (seenOutgoing.has(playerId)) {
        violations.push({
          rule: "duplicate-player",
          teamId: side.teamId,
          detail: `Player "${playerId}" is listed as outgoing more than once.`,
        });
        continue;
      }
      seenOutgoing.add(playerId);
      const owned = playerOwner.get(playerId);
      if (!owned || owned.team.id !== side.teamId) {
        violations.push({
          rule: "unknown-player",
          teamId: side.teamId,
          detail: `Player "${playerId}" is not on ${side.teamId}'s roster in the league state.`,
        });
        continue;
      }
      const toTeamId = destinationOf(playerId, side.teamId);
      if (!toTeamId || !sideByTeam.has(toTeamId)) {
        violations.push({
          rule: "unknown-team",
          teamId: side.teamId,
          detail: `No destination team resolved for player "${owned.player.name}" (multi-team trades need playerDestinations).`,
        });
        continue;
      }
      flows.push({ player: owned.player, fromTeamId: side.teamId, toTeamId });
    }
  }

  // --- Pick movements ------------------------------------------------------
  // Normalise the two input forms (Trade.pickMovements, and legacy
  // outgoingPickIds + pickDestinations) into one flow list, checking
  // ownership, duplicates, destinations, and frozen picks.
  const pickOwner = new Map<string, { team: TeamState; pick: DraftPick }>();
  for (const team of state.teams) {
    for (const pick of team.picks ?? []) {
      if (!pickOwner.has(pick.id)) pickOwner.set(pick.id, { team, pick });
    }
  }
  const rawPickMovements: PickMovement[] = [...(trade.pickMovements ?? [])];
  for (const side of trade.sides) {
    for (const pickId of side.outgoingPickIds ?? []) {
      const toTeamId =
        trade.pickDestinations?.[pickId] ??
        (trade.sides.length === 2
          ? trade.sides.find((s) => s.teamId !== side.teamId)?.teamId
          : undefined);
      rawPickMovements.push({ pickId, fromTeamId: side.teamId, toTeamId: toTeamId ?? "" });
    }
  }
  interface PickFlow {
    pick: DraftPick;
    fromTeamId: string;
    toTeamId: string;
    /** Newly granted swap/protected right on the grantor's own pick
     *  (0.26.0): not an inventory pick. Stepien accounting differs —
     *  a granted swap leaves the grantor holding a first that year;
     *  a protected conveyance commits it. */
    createdRight?: boolean;
  }
  const pickFlows: PickFlow[] = [];
  const seenPickIds = new Set<string>();
  for (const movement of rawPickMovements) {
    if (seenPickIds.has(movement.pickId)) {
      violations.push({
        rule: "duplicate-pick",
        teamId: movement.fromTeamId,
        detail: `Pick "${movement.pickId}" is listed as moving more than once.`,
      });
      continue;
    }
    seenPickIds.add(movement.pickId);
    if (movement.createdRight) {
      // Created right (0.26.0): a new swap/protected right granted on
      // the grantor's own future pick. The grantor must hold a pick
      // that year/round to encumber (a swap on a pick already owed
      // away is not the grantor's to grant), the pick must not be
      // frozen, and the year must be within the seven-draft window
      // teams may trade into.
      const right = movement.createdRight;
      const grantor = teamById.get(movement.fromTeamId);
      if (!movement.toTeamId || !sideByTeam.has(movement.toTeamId)) {
        violations.push({
          rule: "unknown-team",
          teamId: movement.fromTeamId,
          detail: `No destination team resolved for created pick right "${movement.pickId}".`,
        });
        continue;
      }
      if (right.id !== movement.pickId) {
        violations.push({
          rule: "unknown-pick",
          teamId: movement.fromTeamId,
          detail: `Created pick right id "${right.id}" does not match movement pickId "${movement.pickId}".`,
        });
        continue;
      }
      const held = (grantor?.picks ?? []).find(
        (pk) => pk.year === right.year && pk.round === right.round && !pk.conditional,
      );
      if (!held) {
        violations.push({
          rule: "unknown-pick",
          teamId: movement.fromTeamId,
          detail:
            `${movement.fromTeamId} holds no ${right.year} round ${right.round} pick to ` +
            `encumber with ${right.swap ? "a swap right" : "a protected conveyance"}; ` +
            `a team cannot grant rights on a pick it does not hold.`,
        });
        continue;
      }
      if (held.frozen) {
        violations.push({
          rule: "frozen-pick",
          teamId: movement.fromTeamId,
          detail:
            `${movement.fromTeamId}'s ${right.year} first-round pick is frozen` +
            (held.frozenThrough ? ` through ${held.frozenThrough}` : "") +
            ` (second-apron penalty) and cannot be encumbered.`,
        });
      }
      const seasonStartYear = calendar.seasonStartYear;
      if (seasonStartYear !== null && right.year > seasonStartYear + 7) {
        violations.push({
          rule: "unknown-pick",
          teamId: movement.fromTeamId,
          detail:
            `Created right on ${movement.fromTeamId}'s ${right.year} pick is beyond the ` +
            `seven-draft window teams may trade into (through ${seasonStartYear + 7}).`,
        });
        continue;
      }
      pickFlows.push({
        pick: right,
        fromTeamId: movement.fromTeamId,
        toTeamId: movement.toTeamId,
        createdRight: true,
      });
      continue;
    }
    const owned = pickOwner.get(movement.pickId);
    if (!owned || owned.team.id !== movement.fromTeamId) {
      violations.push({
        rule: "unknown-pick",
        teamId: movement.fromTeamId,
        detail: owned
          ? `Pick "${movement.pickId}" is held by ${owned.team.id}, not ${movement.fromTeamId}; a team cannot trade a pick it does not hold.`
          : `Pick "${movement.pickId}" is not in the league state.`,
      });
      continue;
    }
    if (!movement.toTeamId || !sideByTeam.has(movement.toTeamId)) {
      violations.push({
        rule: "unknown-team",
        teamId: movement.fromTeamId,
        detail: `No destination team resolved for pick "${movement.pickId}" (multi-team trades need pickMovements or pickDestinations).`,
      });
      continue;
    }
    if (owned.pick.frozen) {
      violations.push({
        rule: "frozen-pick",
        teamId: movement.fromTeamId,
        detail:
          `${movement.fromTeamId}'s ${owned.pick.year} first-round pick is frozen` +
          (owned.pick.frozenThrough ? ` through ${owned.pick.frozenThrough}` : "") +
          ` (second-apron penalty) and cannot be traded.`,
      });
    }
    pickFlows.push({ pick: owned.pick, fromTeamId: movement.fromTeamId, toTeamId: movement.toTeamId });
  }

  // --- Draft-right movements -------------------------------------------------
  // Zero-salary unsigned drafted players. Ownership, duplicates, and
  // destinations checked like picks; no salary, roster, or Stepien effect.
  const draftRightOwner = new Map<string, { team: TeamState; right: DraftRight }>();
  for (const team of state.teams) {
    for (const right of team.draftRights ?? []) {
      if (!draftRightOwner.has(right.id)) draftRightOwner.set(right.id, { team, right });
    }
  }
  interface DraftRightFlow {
    right: DraftRight;
    fromTeamId: string;
    toTeamId: string;
  }
  const draftRightFlows: DraftRightFlow[] = [];
  const seenDraftRightIds = new Set<string>();
  for (const movement of trade.draftRightMovements ?? []) {
    if (seenDraftRightIds.has(movement.draftRightId)) {
      violations.push({
        rule: "duplicate-draft-right",
        teamId: movement.fromTeamId,
        detail: `Draft rights to "${movement.draftRightId}" are listed as moving more than once.`,
      });
      continue;
    }
    seenDraftRightIds.add(movement.draftRightId);
    const owned = draftRightOwner.get(movement.draftRightId);
    if (!owned || owned.team.id !== movement.fromTeamId) {
      violations.push({
        rule: "unknown-draft-right",
        teamId: movement.fromTeamId,
        detail: owned
          ? `Draft rights to ${owned.right.playerName} are held by ${owned.team.id}, not ${movement.fromTeamId}; a team cannot trade rights it does not hold.`
          : `Draft right "${movement.draftRightId}" is not in the league state.`,
      });
      continue;
    }
    if (!movement.toTeamId || !sideByTeam.has(movement.toTeamId)) {
      violations.push({
        rule: "unknown-team",
        teamId: movement.fromTeamId,
        detail: `No destination team resolved for draft rights to ${owned.right.playerName}.`,
      });
      continue;
    }
    draftRightFlows.push({ right: owned.right, fromTeamId: movement.fromTeamId, toTeamId: movement.toTeamId });
  }

  const teams: TeamResult[] = [];
  const resultingPayrolls: Record<string, number> = {};

  for (const side of trade.sides) {
    const team = teamById.get(side.teamId);
    if (!team) continue;

    const outgoing = flows.filter((f) => f.fromTeamId === team.id);
    const incoming = flows.filter((f) => f.toTeamId === team.id);

    const isTwoWay = (f: Flow) => f.player.contractType === "two-way";
    const outgoingStandard = outgoing.filter((f) => !isTwoWay(f));
    const incomingStandard = incoming.filter((f) => !isTwoWay(f));
    // Matching figures: BYC can shrink a sign-and-trade sender's outgoing
    // figure; payroll moves by full standard-contract salary. Two-way
    // contracts count $0 everywhere except the two-way slot count.
    const outgoingSalary = outgoing.reduce(
      (sum, f) => sum + outgoingSalaryOf(f.player, trade.signAndTrades?.[f.player.id]),
      0,
    );
    // Apron payroll moves by apron salary (salary + unlikely bonuses,
    // Art. VII §2(e)(1)(i)), not by matching salary (§3(d)(1) excludes
    // unlikely bonuses from Salary). BYC shrinking likewise does not
    // shrink apron relief.
    const outgoingPayrollSalary = outgoingStandard.reduce(
      (sum, f) => sum + apronSalaryOf(f.player),
      0,
    );
    const incomingSalary = incoming.reduce((sum, f) => sum + incomingSalaryOf(f.player), 0);
    const incomingPayrollSalary = incoming.reduce(
      (sum, f) => sum + incomingApronSalaryOf(f.player),
      0,
    );

    const payrollAfter = team.payroll - outgoingPayrollSalary + incomingPayrollSalary;
    const rosterAfter =
      team.rosterCount -
      outgoingStandard.length +
      incomingStandard.length -
      (side.waivedCount ?? 0);
    const twoWayBefore =
      team.twoWayCount ??
      (team.twoWayPlayers?.length ??
        team.players.filter((pl) => pl.contractType === "two-way").length);
    const twoWayCountAfter =
      twoWayBefore -
      outgoing.filter(isTwoWay).length +
      incoming.filter(isTwoWay).length;
    const aboveSecondApronAfter = payrollAfter > constants.secondApron;
    const aboveFirstApronAfter = payrollAfter > constants.firstApron;

    // Salary exempt from matching: minimum contracts, and salary absorbed
    // into a declared exception (0.25.0 per-player assignment). A traded
    // player exception (Art. VII §6(j) non-simultaneous trade) absorbs a
    // player earning up to amount + $250k; the buffer is unavailable
    // above the first apron, prior-season exceptions are unusable above
    // the first apron, and no exception is usable above the second
    // apron. Exceptions cannot be combined on one player and cannot be
    // combined with salary matching for the same player: each absorbed
    // player's full incoming figure must fit one exception's remaining
    // capacity (an exception may be split across several players).
    // Before 0.25.0 exempt was a pooled sum of declared amounts, which
    // let two small TPEs stack onto one large contract.
    let exempt = incoming
      .filter((f) => f.player.isMinimum && !isTwoWay(f))
      .reduce((sum, f) => sum + incomingSalaryOf(f.player), 0);
    const leagueYearStart = calendar.leagueYearStart ?? undefined;
    // Hard cap an exception use itself triggers (MLE/room/BAE absorption).
    let exceptionHardCap: HardCap = null;
    const usableExceptions: { id: string; capacity: number }[] = [];
    for (const tpeId of new Set(side.useTradeExceptionIds ?? [])) {
      const tpe = team.tradeExceptions?.find((t) => t.id === tpeId);
      if (!tpe) {
        violations.push({
          rule: "trade-exception",
          teamId: team.id,
          detail: `${team.id} declares use of trade exception "${tpeId}", which is not in the league state.`,
        });
        continue;
      }
      const kind = tpe.kind ?? "tpe";
      const kindLabel =
        kind === "tpe"
          ? "traded player exception"
          : kind === "non-taxpayer-mle"
            ? "non-taxpayer mid-level exception"
            : kind === "taxpayer-mle"
              ? "taxpayer mid-level exception"
              : kind === "room"
                ? "room exception"
                : "bi-annual exception";
      if (tpe.expires && tpe.expires < state.date) {
        violations.push({
          rule: "trade-exception",
          teamId: team.id,
          detail: `${team.id}'s ${fmt(tpe.amount)} ${kindLabel} expired ${tpe.expires}.`,
        });
        continue;
      }
      if (kind === "tpe" || kind === "taxpayer-mle") {
        if (aboveSecondApronAfter) {
          violations.push({
            rule: "trade-exception",
            teamId: team.id,
            detail:
              `${team.id} finishes above the second apron and cannot use a ${kindLabel}` +
              `${tpe.fromSignAndTrade ? " created via sign-and-trade" : ""} to acquire salary.`,
          });
          continue;
        }
      } else if (aboveFirstApronAfter) {
        // Non-taxpayer MLE / room / BAE use hard-caps at the first apron.
        violations.push({
          rule: "trade-exception",
          teamId: team.id,
          detail:
            `${team.id} finishes above the first apron and cannot use the ${kindLabel} ` +
            `to acquire salary; using it hard-caps a team at the first apron.`,
          shortfall: payrollAfter - constants.firstApron,
        });
        continue;
      }
      if (
        kind === "tpe" &&
        aboveFirstApronAfter &&
        tpe.createdDate &&
        leagueYearStart &&
        tpe.createdDate < leagueYearStart
      ) {
        violations.push({
          rule: "trade-exception",
          teamId: team.id,
          detail:
            `${team.id} finishes above the first apron and cannot use a trade exception ` +
            `created in a prior league year (${tpe.createdDate}).`,
        });
        continue;
      }
      // Only a TPE absorbs amount + $250k; MLE/room/BAE absorption is exact.
      usableExceptions.push({
        id: tpe.id,
        capacity:
          tpe.amount +
          (kind === "tpe" && !aboveFirstApronAfter ? constants.matchingBuffer : 0),
      });
      if (kind === "non-taxpayer-mle" || kind === "room" || kind === "bae") {
        exceptionHardCap = "first";
      } else if (kind === "taxpayer-mle" && exceptionHardCap === null) {
        exceptionHardCap = "second";
      }
    }
    // Assign incoming non-minimum players, largest first, each whole
    // into one usable exception with enough remaining capacity.
    const absorbable = incoming
      .filter((f) => !f.player.isMinimum && !isTwoWay(f))
      .map((f) => incomingSalaryOf(f.player))
      .sort((a, b) => b - a);
    for (const salary of absorbable) {
      const slot = usableExceptions
        .filter((e) => e.capacity >= salary)
        .sort((a, b) => a.capacity - b.capacity)[0];
      if (!slot) continue;
      slot.capacity -= salary;
      exempt += salary;
    }
    const matchableIncoming = Math.max(0, incomingSalary - exempt);
    const maxIncoming =
      maxIncomingSalary(constants, team.payroll, outgoingSalary, outgoingPayrollSalary) +
      exempt;

    resultingPayrolls[team.id] = payrollAfter;

    const aggregating = outgoingStandard.length >= 2 && incomingStandard.length >= 1;

    // --- Salary matching -------------------------------------------------
    if (matchableIncoming > maxIncoming - exempt) {
      const shortfall = incomingSalary - maxIncoming;
      const band = aboveFirstApronAfter
        ? "the first-apron ceiling (100% matching above the first apron)"
        : "expanded matching bands";
      violations.push({
        rule: "salary-matching",
        teamId: team.id,
        detail:
          `${team.id} takes back ${fmt(incomingSalary)} against ${fmt(outgoingSalary)} outgoing; ` +
          `${band} allows at most ${fmt(maxIncoming)}.`,
        shortfall,
      });
    }

    // --- Hard cap (existing) ---------------------------------------------
    const existingLine = apronLine(constants, team.hardCap);
    if (existingLine !== null && payrollAfter > existingLine) {
      violations.push({
        rule: "hard-cap",
        teamId: team.id,
        detail:
          `${team.id} is hard-capped at the ${team.hardCap} apron (${fmt(existingLine)}); ` +
          `resulting payroll ${fmt(payrollAfter)} exceeds it.`,
        shortfall: payrollAfter - existingLine,
      });
    }

    // --- Aggregation ------------------------------------------------------
    if (aboveSecondApronAfter && aggregating) {
      violations.push({
        rule: "aggregation-ban",
        teamId: team.id,
        detail:
          `${team.id} finishes above the second apron (${fmt(constants.secondApron)}) and cannot ` +
          `aggregate ${outgoingStandard.length} outgoing salaries to acquire a player.`,
      });
    }
    for (const f of outgoing) {
      if (
        aggregating &&
        f.player.aggregationLockedUntil &&
        f.player.aggregationLockedUntil > state.date
      ) {
        violations.push({
          rule: "aggregation-lock",
          teamId: team.id,
          detail:
            `${f.player.name} was recently acquired; his salary cannot be aggregated ` +
            `until ${f.player.aggregationLockedUntil}.`,
        });
      }
    }

    // --- Cash -------------------------------------------------------------
    const cashOut = side.cashOut ?? 0;
    if (cashOut > 0 && aboveSecondApronAfter) {
      violations.push({
        rule: "cash-ban",
        teamId: team.id,
        detail: `${team.id} finishes above the second apron and cannot send cash in a trade.`,
        shortfall: cashOut,
      });
    }
    const cashTotal = (team.cashSentThisSeason ?? 0) + cashOut;
    if (cashTotal > constants.cashLimit) {
      violations.push({
        rule: "cash-limit",
        teamId: team.id,
        detail:
          `${team.id} would send ${fmt(cashTotal)} in trade cash this season; ` +
          `the limit is ${fmt(constants.cashLimit)}.`,
        shortfall: cashTotal - constants.cashLimit,
      });
    }

    // --- Roster size ------------------------------------------------------
    // Offseason/preseason rosters may carry up to 21 standard contracts
    // (cut to maxRoster by the regular season); the minimum likewise only
    // binds in-season. Replay evidence: July sign-and-trades and October
    // preseason deals routinely sit at 16-17.
    const inSeason = calendar.inSeason;
    const maxRosterEffective = inSeason
      ? constants.maxRoster
      : (constants.maxOffseasonRoster ?? 21);
    if (rosterAfter > maxRosterEffective) {
      violations.push({
        rule: "roster-size",
        teamId: team.id,
        detail:
          `${team.id} would carry ${rosterAfter} standard contracts; the maximum is ` +
          `${maxRosterEffective}${inSeason ? "" : " in the offseason/preseason"}. ` +
          `${rosterAfter - maxRosterEffective} player(s) must be waived or rerouted.`,
        shortfall: rosterAfter - maxRosterEffective,
      });
    } else if (inSeason && rosterAfter < constants.minRoster) {
      warnings.push({
        rule: "roster-size",
        teamId: team.id,
        detail: `${team.id} would carry ${rosterAfter} standard contracts, below the ${constants.minRoster}-man minimum; signings would be required.`,
      });
    }

    const maxTwoWay = constants.maxTwoWay ?? 3;
    if (twoWayCountAfter > maxTwoWay) {
      violations.push({
        rule: "two-way-roster",
        teamId: team.id,
        detail:
          `${team.id} would carry ${twoWayCountAfter} two-way contracts; the maximum is ` +
          `${maxTwoWay} two-way slots (separate from the ${constants.maxRoster}-man standard roster).`,
        shortfall: twoWayCountAfter - maxTwoWay,
      });
    }

    // --- Player-level restrictions ---------------------------------------
    for (const f of outgoing) {
      if (f.player.tradeEligibleDate && f.player.tradeEligibleDate > state.date) {
        violations.push({
          rule: "trade-eligibility",
          teamId: team.id,
          detail: `${f.player.name} cannot be traded until ${f.player.tradeEligibleDate} (recently signed).`,
        });
      }
      if ((f.player.restrictedDestinations ?? []).includes(f.toTeamId)) {
        violations.push({
          rule: "restricted-destination",
          teamId: team.id,
          detail:
            `${f.player.name} cannot be traded to ${f.toTeamId} ` +
            `(destination restriction, e.g. matched offer sheet).`,
        });
      }
      if (f.player.noTradeClause && !(side.consentedPlayerIds ?? []).includes(f.player.id)) {
        violations.push({
          rule: "no-trade-clause",
          teamId: team.id,
          detail: `${f.player.name} has a no-trade clause and has not consented to this trade.`,
        });
      }
    }

    // --- Picks: Stepien + dynamic frozen -----------------------------------
    // Held (non-conditional) firsts are the Stepien inventory: swap rights
    // count (the holder drafts someone that year, just maybe a worse slot);
    // conditional firsts do not (they may never convey to the holder).
    // A violation is a consecutive pair of future drafts the trade leaves
    // with no held first in either year, where the trade sent a held first
    // in one of those years — pre-existing encumbrance is not re-blamed.
    const outgoingPicks = pickFlows.filter((f) => f.fromTeamId === team.id);
    const incomingPicks = pickFlows.filter((f) => f.toTeamId === team.id);
    const heldFirstCount = (
      flows: { pick: DraftPick; createdRight?: boolean }[],
      sign: 1 | -1,
      into: Map<number, number>,
    ) => {
      for (const f of flows) {
        if (f.pick.round !== 1) continue;
        if (f.createdRight && f.pick.swap) {
          // Granted swap (0.26.0): the grantor still drafts that year
          // (less favourable of the two), so its held first stands;
          // the beneficiary gains a held first (it drafts someone).
          if (sign === 1) into.set(f.pick.year, (into.get(f.pick.year) ?? 0) + 1);
          continue;
        }
        if (f.createdRight) {
          // Protected conveyance: grantor's held first is committed
          // (decrement); beneficiary's right is conditional and does
          // not satisfy Stepien until it conveys.
          if (sign === -1) into.set(f.pick.year, (into.get(f.pick.year) ?? 0) - 1);
          continue;
        }
        if (!f.pick.conditional) {
          into.set(f.pick.year, (into.get(f.pick.year) ?? 0) + sign);
        }
      }
      return into;
    };
    const heldFirstsAfter = heldFirstCount(
      incomingPicks, 1,
      heldFirstCount(outgoingPicks, -1,
        heldFirstCount((team.picks ?? []).map((pick) => ({ pick })), 1, new Map())),
    );
    const firstRoundYearsAfter = [...heldFirstsAfter.entries()]
      .filter(([, n]) => n > 0).map(([y]) => y).sort((a, b) => a - b);

    const sentHeldFirstYears = new Set(
      outgoingPicks
        .filter(
          (f) =>
            f.pick.round === 1 &&
            // A granted swap sends no held first; a protected
            // conveyance commits one (0.26.0).
            (f.createdRight ? !f.pick.swap : !f.pick.conditional),
        )
        .map((f) => f.pick.year),
    );
    if (sentHeldFirstYears.size > 0) {
      // Stepien governs consecutive *future* drafts. In the offseason
      // June window (calendar.offseasonAfterSeason) the imminent draft
      // is the current draft, not a future one — replay evidence:
      // Orlando's June 15, 2025 Bane deal sent the 2025 (#16), 2026,
      // 2028 and 2030 firsts legally. calendar.nextDraftYear encodes it.
      const nextDraftYear = calendar.nextDraftYear ?? Math.min(...sentHeldFirstYears);
      const lastYear = Math.max(
        nextDraftYear + 6,
        ...(team.picks ?? []).map((p) => p.year),
        ...sentHeldFirstYears,
      );
      for (let year = nextDraftYear; year < lastYear; year += 1) {
        const stranded =
          (heldFirstsAfter.get(year) ?? 0) <= 0 && (heldFirstsAfter.get(year + 1) ?? 0) <= 0;
        const caused = sentHeldFirstYears.has(year) || sentHeldFirstYears.has(year + 1);
        if (stranded && caused) {
          const conditionalNote = (team.picks ?? []).some(
            (p) => p.round === 1 && p.conditional && (p.year === year || p.year === year + 1) &&
              !outgoingPicks.some((f) => f.pick.id === p.id),
          )
            ? " A conditional first in that window does not satisfy the rule, since it may not convey."
            : "";
          violations.push({
            rule: "stepien",
            teamId: team.id,
            detail:
              `Trading ${[...sentHeldFirstYears].sort((a, b) => a - b).join("/")} first-round pick(s) would leave ` +
              `${team.id} without a held first-round pick in consecutive drafts ${year} and ${year + 1}, ` +
              `violating the Stepien rule.${conditionalNote}`,
          });
        }
      }
    }

    // Dynamic frozen pick: a team finishing above the second apron may not
    // trade its first-round pick seven drafts out (the pick the apron
    // penalty freezes). Snapshot data also flags already-frozen picks,
    // enforced above regardless of payroll.
    if (aboveSecondApronAfter) {
      const frozenYear =
        calendar.seasonStartYear !== null ? calendar.seasonStartYear + 7 : Infinity;
      for (const f of outgoingPicks) {
        if (f.pick.round === 1 && !f.pick.frozen && f.pick.year >= frozenYear) {
          violations.push({
            rule: "frozen-pick",
            teamId: team.id,
            detail:
              `${team.id} finishes above the second apron; its ${f.pick.year} first-round pick is ` +
              `the seven-years-out pick the second-apron penalty freezes and cannot be traded.`,
          });
        }
      }
    }

    // --- Sign-and-trade ----------------------------------------------------
    const incomingSignAndTrades = incoming.filter((f) => trade.signAndTrades?.[f.player.id]);
    const outgoingSignAndTrades = outgoing.filter((f) => trade.signAndTrades?.[f.player.id]);
    for (const f of outgoingSignAndTrades) {
      const terms = trade.signAndTrades![f.player.id]!;
      if (terms.years < 3 || terms.years > 4) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `Sign-and-trade contract for ${f.player.name} runs ${terms.years} season(s); ` +
            `sign-and-trade deals must run 3 or 4 seasons (not counting option years).`,
        });
      }
      if (terms.annualRaisePct !== undefined && terms.annualRaisePct > 0.05) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `Sign-and-trade contract for ${f.player.name} carries ` +
            `${Math.round(terms.annualRaisePct * 100)}% annual raises; sign-and-trade ` +
            `deals cap raises at 5% (Art. VII §6(k)), even with Bird rights.`,
        });
      }
      if (!terms.firstYearGuaranteed) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail: `Sign-and-trade contract for ${f.player.name} must fully guarantee the first season.`,
        });
      }
      if (terms.wasOnSenderRosterAtSeasonEnd === false) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `${f.player.name} was not on ${team.id}'s roster at the end of the previous ` +
            `season; a team can only sign-and-trade its own free agent.`,
        });
      }
      if (calendar.signAndTradeClosed) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `Sign-and-trade of ${f.player.name} is dated ${state.date}, after the regular ` +
            `season start (${constants.regularSeasonStart}); sign-and-trades must be ` +
            `completed in the offseason, before the regular season.`,
        });
      }
      if (
        terms.previousSalary !== undefined &&
        f.player.salary > terms.previousSalary * 1.2
      ) {
        warnings.push({
          rule: "base-year-compensation",
          teamId: team.id,
          detail:
            `${f.player.name}'s raise over 20% triggers base-year compensation: ` +
            `${team.id}'s outgoing matching figure is ${fmt(outgoingSalaryOf(f.player, terms))} ` +
            `(greater of previous salary and 50% of new), while ${f.toTeamId} counts ` +
            `${fmt(incomingSalaryOf(f.player))}.`,
        });
      }
      if (aboveSecondApronAfter && incomingSalary > 0) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `${team.id} finishes above the second apron and cannot take back salary in ` +
            `exchange for sign-and-traded ${f.player.name}, simultaneously or via a ` +
            `trade exception.`,
          shortfall: payrollAfter - constants.secondApron,
        });
      }
    }
    for (const f of incomingSignAndTrades) {
      if (payrollAfter > constants.firstApron) {
        violations.push({
          rule: "sign-and-trade",
          teamId: team.id,
          detail:
            `${team.id} acquires ${f.player.name} via sign-and-trade and finishes at ` +
            `${fmt(payrollAfter)}, above the first apron (${fmt(constants.firstApron)}); ` +
            `a sign-and-trade receiver must finish at or below the first apron and is ` +
            `hard-capped there for the season.`,
          shortfall: payrollAfter - constants.firstApron,
        });
      }
      warnings.push({
        rule: "sign-and-trade",
        teamId: team.id,
        detail:
          `Acquiring ${f.player.name} via sign-and-trade hard-caps ${team.id} at the first ` +
          `apron for the season; he cannot be re-traded until the later of January 15 and ` +
          `three months after the trade, and his salary cannot be aggregated before then.`,
      });
    }

    // --- Trade exception creation -------------------------------------------
    // Sending out more matching salary than is taken back (minimum-contract
    // and existing-exception absorption do not consume the difference)
    // creates a traded player exception for the difference, usable for one
    // year to absorb a player earning up to amount + $250k. Aggregate
    // simplification: real exceptions are created per outgoing player under
    // non-simultaneous rules; this engine nets the team's matching figures.
    // A team finishing at/below the cap creates none (cap room supersedes).
    const createdTradeExceptions: CreatedTradeException[] = [];
    const createdAmount = outgoingSalary - matchableIncoming;
    if (createdAmount > 0 && payrollAfter > constants.salaryCap) {
      const fromSignAndTrade = outgoingSignAndTrades.length > 0;
      createdTradeExceptions.push({
        amount: createdAmount,
        expires: addOneYear(state.date),
        ...(fromSignAndTrade ? { fromSignAndTrade: true } : {}),
        detail:
          `${team.id} sends out ${fmt(outgoingSalary)} in matching salary and takes back ` +
          `${fmt(matchableIncoming)}, creating a ${fmt(createdAmount)} traded player ` +
          `exception expiring ${addOneYear(state.date)} (absorbs up to ` +
          `${fmt(createdAmount + constants.matchingBuffer)}; unusable above the second ` +
          `apron, and above the first apron once it is a prior-season exception).`,
      });
    }

    // --- Hard caps the trade itself triggers (warnings) -------------------
    let hardCapAfter: HardCap = team.hardCap;
    if (incomingSignAndTrades.length > 0) {
      hardCapAfter = "first";
    } else if (outgoingSignAndTrades.length > 0 && incomingSalary > 0 && hardCapAfter === null) {
      warnings.push({
        rule: "hard-cap-trigger",
        teamId: team.id,
        detail:
          `Taking back salary for a sign-and-traded player hard-caps ${team.id} at the ` +
          `second apron (${fmt(constants.secondApron)}) for the season.`,
      });
      hardCapAfter = "second";
    }
    const tookBackMoreThan100 =
      matchableIncoming > outgoingSalary + constants.matchingBuffer && outgoingSalary > 0;
    if (tookBackMoreThan100 && !aboveFirstApronAfter && hardCapAfter === null) {
      warnings.push({
        rule: "hard-cap-trigger",
        teamId: team.id,
        detail:
          `Taking back more than 100% + ${fmt(constants.matchingBuffer)} via the expanded ` +
          `exception hard-caps ${team.id} at the first apron (${fmt(constants.firstApron)}) for the season.`,
      });
      hardCapAfter = "first";
    }
    if ((aggregating || cashOut > 0) && !aboveSecondApronAfter && hardCapAfter === null) {
      warnings.push({
        rule: "hard-cap-trigger",
        teamId: team.id,
        detail:
          `${aggregating ? "Aggregating salaries" : "Sending cash"} hard-caps ${team.id} at the ` +
          `second apron (${fmt(constants.secondApron)}) for the season.`,
      });
      hardCapAfter = "second";
    }
    if (exceptionHardCap === "first" && hardCapAfter !== "first") {
      warnings.push({
        rule: "hard-cap-trigger",
        teamId: team.id,
        detail:
          `Absorbing salary via the mid-level/room/bi-annual exception hard-caps ${team.id} ` +
          `at the first apron (${fmt(constants.firstApron)}) for the season.`,
      });
      hardCapAfter = "first";
    } else if (exceptionHardCap === "second" && hardCapAfter === null) {
      warnings.push({
        rule: "hard-cap-trigger",
        teamId: team.id,
        detail:
          `Absorbing salary via the taxpayer mid-level exception hard-caps ${team.id} ` +
          `at the second apron (${fmt(constants.secondApron)}) for the season.`,
      });
      hardCapAfter = "second";
    }

    teams.push({
      teamId: team.id,
      outgoingSalary,
      incomingSalary,
      maxIncomingSalary: maxIncoming,
      payrollBefore: team.payroll,
      payrollAfter,
      rosterAfter,
      hardCapAfter,
      outgoingPickIds: outgoingPicks.map((f) => f.pick.id),
      incomingPickIds: incomingPicks.map((f) => f.pick.id),
      firstRoundYearsAfter,
      createdTradeExceptions,
      outgoingDraftRightIds: draftRightFlows
        .filter((f) => f.fromTeamId === team.id)
        .map((f) => f.right.id),
      incomingDraftRightIds: draftRightFlows
        .filter((f) => f.toTeamId === team.id)
        .map((f) => f.right.id),
      twoWayCountAfter,
    });

    explanation.push(
      `${team.id}: out ${fmt(outgoingSalary)}, in ${fmt(incomingSalary)} ` +
        `(max ${fmt(maxIncoming)}), payroll ${fmt(team.payroll)} -> ${fmt(payrollAfter)}, ` +
        `roster ${team.rosterCount} -> ${rosterAfter}.`,
    );
    if (outgoingPicks.length > 0 || incomingPicks.length > 0) {
      const label = (f: PickFlow) =>
        `${f.pick.year} round ${f.pick.round}${f.pick.conditional ? " (conditional)" : ""}` +
        `${f.pick.originalTeamId && f.pick.originalTeamId !== team.id ? ` via ${f.pick.originalTeamId}` : ""}`;
      explanation.push(
        `${team.id} picks: out [${outgoingPicks.map(label).join(", ") || "none"}], ` +
          `in [${incomingPicks.map(label).join(", ") || "none"}]; held firsts after: ` +
          `${firstRoundYearsAfter.join(", ") || "none"}.`,
      );
    }
    for (const tpe of createdTradeExceptions) {
      explanation.push(`Trade exception created: ${tpe.detail}`);
    }
    const outgoingRights = draftRightFlows.filter((f) => f.fromTeamId === team.id);
    const incomingRights = draftRightFlows.filter((f) => f.toTeamId === team.id);
    if (outgoingRights.length > 0 || incomingRights.length > 0) {
      const label = (f: DraftRightFlow) =>
        `${f.right.playerName} (${f.right.draftYear}${f.right.pickNumber ? ` #${f.right.pickNumber}` : ""})`;
      explanation.push(
        `${team.id} draft rights: out [${outgoingRights.map(label).join(", ") || "none"}], ` +
          `in [${incomingRights.map(label).join(", ") || "none"}] (zero salary).`,
      );
    }
  }

  for (const v of violations) {
    explanation.push(
      `ILLEGAL [${v.rule}] ${v.detail}` +
        (v.shortfall !== undefined && v.rule !== "roster-size"
          ? ` Shortfall: ${fmt(v.shortfall)}.`
          : ""),
    );
  }
  for (const w of warnings) explanation.push(`Note [${w.rule}] ${w.detail}`);
  explanation.push(
    violations.length === 0
      ? "Verdict: LEGAL under the modelled rules."
      : `Verdict: ILLEGAL — ${violations.length} violation(s).`,
  );

  return {
    legal: violations.length === 0,
    violations,
    warnings,
    teams,
    resultingPayrolls,
    explanation,
  };
}
