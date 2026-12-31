/**
 * Free-agent signing check: can team X sign a player on a given date, and
 * from what date does the prorated cap hit fit under its hard cap?
 *
 * Rules modelled (2023 CBA, Article VII):
 * - Minimum Player Salary Exception (Art. VII §6(d)): a team may sign a
 *   player to a one- or two-year minimum contract even over the cap/aprons.
 *   For a one-year veteran-minimum deal the cap/tax/apron charge is the
 *   two-year-veteran minimum figure, not the player's actual (higher)
 *   minimum — the league reimburses the difference. 2026-27 two-year
 *   minimum cap figure: $2,449,421 (the figure carried by minimum deals
 *   in the bundled snapshot).
 * - Proration: a rest-of-season signing after the regular season starts
 *   counts pro rata by days remaining in the regular season (inclusive
 *   day count used here — an approximation of the league's daily
 *   proration, accurate to a day).
 * - Hard caps (Art. VII §2(e) Apron Team Salary; §6 exception triggers):
 *   using the non-taxpayer MLE, room exception, or bi-annual exception
 *   hard-caps the team at the first apron for the season; the taxpayer
 *   MLE hard-caps at the second apron. A pre-existing hard cap binds any
 *   signing, minimum exception included — the exception lets you sign
 *   over the cap, not over a hard cap.
 * - Buyout-market restriction (Art. VII §6, apron-team signing bar): a
 *   team above the first apron may not sign a player waived during the
 *   season whose pre-waiver salary exceeded the non-taxpayer MLE. The
 *   threshold constant below is an approximation for 2026-27 and is
 *   caller-overridable.
 *
 * Not modelled: Bird/Early Bird rights, sign-and-trade (validate_trade
 * covers it), two-way conversions, 10-day contracts, exception amounts
 * remaining (caller declares the exception and amount), moratorium.
 * Payroll is Apron Team Salary as supplied; snapshot payrolls are
 * Dec 6, 2026-sourced, so dollar outputs are approximate.
 */
import type { HardCap, LeagueState, TradeWarning, Violation } from "./types.ts";
import { fmt } from "./validate.ts";
import { waiveSavings, type WaiveResult } from "./waive.ts";

/** 2026-27 two-year-veteran minimum cap figure (see header). */
export const TWO_YEAR_MINIMUM_CAP_FIGURE_2026_27 = 2_449_421;

/** Approximate 2026-27 non-taxpayer MLE, used only as the buyout-market
 *  apron threshold default. Caller-overridable; labelled approximate. */
export const NON_TAXPAYER_MLE_APPROX_2026_27 = 15_000_000;

export type SigningExceptionKind =
  | "non-taxpayer-mle"
  | "taxpayer-mle"
  | "room"
  | "bae";

export interface SigningOptions {
  teamId: string;
  /** ISO date of the signing. Default: the state's date. */
  date?: string;
  /** Annual salary in whole dollars. Required unless minimum is true. */
  salary?: number;
  /** One-year veteran-minimum signing: cap charge is the two-year
   *  minimum figure (prorated), via the Minimum Player Salary Exception. */
  minimum?: boolean;
  /** Declared exception used to sign (amount remaining, whole dollars).
   *  Triggers the corresponding hard cap. */
  exception?: { kind: SigningExceptionKind; amount: number };
  /** Player's salary with the team that waived him this season, for the
   *  buyout-market apron restriction. Omit for ordinary free agents. */
  waivedPlayerSalary?: number;
  /** Override the buyout threshold (default: approximate NT-MLE). */
  buyoutApronThreshold?: number;
  /** Override the two-year minimum cap figure. */
  minimumCapFigure?: number;
  /** Waive-to-sign path (0.24.0): waive this roster player on the
   *  signing date first — dead money and the freed roster spot are
   *  applied before the signing checks (e.g. waive non-guaranteed
   *  Trayce Jackson-Davis before Jan 7, 2027 to fit a veteran
   *  minimum under Toronto's hard cap). */
  waivePlayerId?: string;
}

export interface SigningResult {
  legal: boolean;
  teamId: string;
  date: string;
  route: "cap-room" | "minimum-exception" | SigningExceptionKind | "none";
  annualSalary: number;
  /** Prorated Apron Team Salary charge for this season. */
  capHit: number;
  daysRemaining: number;
  seasonDays: number;
  payrollBefore: number;
  payrollAfter: number;
  rosterBefore: number;
  rosterAfter: number;
  hardCapBefore: HardCap;
  /** Hard cap in force after the signing, including any it triggers. */
  hardCapAfter: HardCap;
  hardCapLine: number | null;
  /** Room under the binding hard cap before the signing (null: no cap). */
  hardCapRoomBefore: number | null;
  apronStatusBefore: string;
  apronStatusAfter: string;
  /** First date the prorated hit fits under the hard cap, when the hard
   *  cap is what blocks the signing on `date`. Null otherwise. */
  earliestFitDate: string | null;
  violations: Violation[];
  warnings: TradeWarning[];
  explanation: string[];
  /** The waive step applied first, when waivePlayerId was given. */
  waivePath?: WaiveResult;
  approximate: true;
}

const DAY = 86_400_000;
const parse = (iso: string) => Date.parse(iso + "T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function apronStatus(payroll: number, c: LeagueState["constants"]): string {
  if (payroll > c.secondApron) return "above second apron";
  if (payroll > c.firstApron) return "above first apron";
  if (payroll > c.luxuryTax) return "taxpayer, below first apron";
  if (payroll > c.salaryCap) return "over cap, below tax";
  return "under cap";
}

export function checkSigning(
  state: LeagueState,
  options: SigningOptions,
): SigningResult {
  const c = state.constants;
  const team = state.teams.find((t) => t.id === options.teamId);
  if (!team) throw new Error(`Unknown teamId: ${options.teamId}`);
  if (!options.minimum && options.salary == null && !options.exception) {
    throw new Error("checkSigning needs salary, minimum: true, or an exception");
  }
  const date = options.date ?? state.date;
  const seasonStart = c.regularSeasonStart ?? "2026-10-20";
  const seasonEnd = c.regularSeasonEnd ?? "2027-04-11";
  const seasonDays = Math.round((parse(seasonEnd) - parse(seasonStart)) / DAY) + 1;
  const daysRemaining = Math.min(
    seasonDays,
    Math.max(0, Math.round((parse(seasonEnd) - parse(date)) / DAY) + 1),
  );
  const annualSalary = options.minimum
    ? (options.minimumCapFigure ?? TWO_YEAR_MINIMUM_CAP_FIGURE_2026_27)
    : (options.salary ?? options.exception!.amount);
  const capHit =
    date <= seasonStart
      ? annualSalary
      : Math.round((annualSalary * daysRemaining) / seasonDays);

  const violations: Violation[] = [];
  const warnings: TradeWarning[] = [];
  const explanation: string[] = [];
  const waivePath = options.waivePlayerId
    ? waiveSavings(state, team.id, options.waivePlayerId, date)
    : undefined;
  const payrollBefore = waivePath ? waivePath.payrollAfter : team.payroll;
  const payrollAfter = payrollBefore + capHit;
  const rosterBefore = waivePath ? waivePath.rosterAfter : team.rosterCount;
  const rosterAfter = rosterBefore + 1;

  // Route + triggered hard cap.
  let route: SigningResult["route"] = "none";
  let triggered: HardCap = null;
  if (options.exception) {
    route = options.exception.kind;
    triggered = options.exception.kind === "taxpayer-mle" ? "second" : "first";
    if (capHit > options.exception.amount) {
      violations.push({
        rule: "exception-amount",
        teamId: team.id,
        detail: `Prorated cap hit ${fmt(capHit)} exceeds the declared ${options.exception.kind} amount ${fmt(options.exception.amount)}.`,
        shortfall: capHit - options.exception.amount,
      });
    }
  } else if (options.minimum) {
    route = "minimum-exception";
  } else if (payrollAfter <= c.salaryCap) {
    route = "cap-room";
  } else {
    violations.push({
      rule: "no-signing-route",
      teamId: team.id,
      detail: `${team.id} has no cap room for a ${fmt(capHit)} cap hit (payroll ${fmt(payrollBefore)}, cap ${fmt(c.salaryCap)}) and no exception was declared. Declare an exception or use minimum: true.`,
      shortfall: payrollAfter - c.salaryCap,
    });
  }

  // Effective hard cap: the stricter of existing and triggered.
  const lineOf = (h: HardCap) =>
    h === "first" ? c.firstApron : h === "second" ? c.secondApron : null;
  const lines = [lineOf(team.hardCap), lineOf(triggered)].filter(
    (x): x is number => x != null,
  );
  const hardCapLine = lines.length ? Math.min(...lines) : null;
  const hardCapAfter: HardCap =
    hardCapLine == null ? null : hardCapLine === c.firstApron ? "first" : "second";
  const hardCapRoomBefore =
    hardCapLine == null ? null : hardCapLine - payrollBefore;

  if (hardCapLine != null && payrollAfter > hardCapLine) {
    violations.push({
      rule: "hard-cap",
      teamId: team.id,
      detail: `${team.id} is hard-capped at the ${hardCapAfter} apron (${fmt(hardCapLine)}); signing adds a ${fmt(capHit)} prorated hit to ${fmt(payrollBefore)}, reaching ${fmt(payrollAfter)} — ${fmt(payrollAfter - hardCapLine)} over. Room before signing: ${fmt(hardCapRoomBefore!)}.`,
      shortfall: payrollAfter - hardCapLine,
    });
  }

  // Roster spot (in-season standard roster max).
  const inSeason = date >= seasonStart && date <= seasonEnd;
  const maxRoster = inSeason ? c.maxRoster : (c.maxOffseasonRoster ?? 21);
  if (rosterAfter > maxRoster) {
    violations.push({
      rule: "roster-size",
      teamId: team.id,
      detail: `${team.id} already carries ${rosterBefore} standard contracts; the maximum is ${maxRoster}. A player must be waived or traded first.`,
      shortfall: rosterAfter - maxRoster,
    });
  }

  // Buyout-market apron restriction.
  if (options.waivedPlayerSalary != null) {
    const threshold =
      options.buyoutApronThreshold ?? NON_TAXPAYER_MLE_APPROX_2026_27;
    if (payrollBefore > c.firstApron && options.waivedPlayerSalary > threshold) {
      violations.push({
        rule: "buyout-apron-restriction",
        teamId: team.id,
        detail: `${team.id} is above the first apron and may not sign a player waived this season whose prior salary (${fmt(options.waivedPlayerSalary)}) exceeded the non-taxpayer MLE (threshold used: ${fmt(threshold)}, approximate).`,
      });
    } else {
      explanation.push(
        `Buyout check: prior salary ${fmt(options.waivedPlayerSalary)} vs threshold ${fmt(threshold)} (approximate) — restriction does not bar ${team.id}.`,
      );
    }
  }

  if (date > seasonEnd) {
    warnings.push({
      rule: "after-regular-season",
      teamId: team.id,
      detail: `Signing date ${date} is after the regular season ends (${seasonEnd}); playoff eligibility is not modelled.`,
    });
  }
  if (triggered && !team.hardCap) {
    warnings.push({
      rule: "hard-cap-triggered",
      teamId: team.id,
      detail: `Using the ${options.exception!.kind} hard-caps ${team.id} at the ${triggered} apron for the rest of the season.`,
    });
  }

  // Earliest date the prorated hit fits under the hard cap.
  let earliestFitDate: string | null = null;
  if (
    hardCapRoomBefore != null &&
    capHit > hardCapRoomBefore &&
    hardCapRoomBefore > 0 &&
    annualSalary > 0
  ) {
    const maxDays = Math.floor((hardCapRoomBefore * seasonDays) / annualSalary);
    if (maxDays >= 1) {
      earliestFitDate = iso(parse(seasonEnd) - (maxDays - 1) * DAY);
    }
  }

  if (waivePath) {
    explanation.push(
      `Waive-to-sign: waiving ${waivePath.playerName} on ${date} leaves ${fmt(waivePath.deadMoneyThisSeason)} dead money, saves ${fmt(waivePath.savings)}, payroll ${fmt(waivePath.payrollBefore)} → ${fmt(waivePath.payrollAfter)}, roster ${waivePath.rosterBefore} → ${waivePath.rosterAfter} before the signing.`,
    );
  }
  explanation.push(
    `${team.id} payroll ${fmt(payrollBefore)} (${apronStatus(payrollBefore, c)}${team.hardCap ? `, hard-capped at the ${team.hardCap} apron` : ""}), roster ${rosterBefore}/${maxRoster}.`,
    options.minimum
      ? `Veteran minimum: cap charge is the two-year minimum figure ${fmt(annualSalary)}, prorated ${daysRemaining}/${seasonDays} days = ${fmt(capHit)} on ${date}.`
      : `Salary ${fmt(annualSalary)} prorated ${daysRemaining}/${seasonDays} days = ${fmt(capHit)} cap hit on ${date}.`,
    `Route: ${route}. Payroll after: ${fmt(payrollAfter)} (${apronStatus(payrollAfter, c)}).`,
  );
  if (earliestFitDate) {
    explanation.push(
      `The prorated hit does not fit under the hard cap until ${earliestFitDate}, unless ${team.id} sheds salary first.`,
    );
  }
  explanation.push(
    "Approximate: payroll is Apron Team Salary as supplied (bundled snapshot payrolls are Dec 6, 2026-sourced); proration uses an inclusive day count.",
  );

  return {
    legal: violations.length === 0,
    teamId: team.id,
    date,
    route,
    annualSalary,
    capHit,
    daysRemaining,
    seasonDays,
    payrollBefore,
    payrollAfter,
    rosterBefore,
    rosterAfter,
    hardCapBefore: team.hardCap,
    hardCapAfter,
    hardCapLine,
    hardCapRoomBefore,
    apronStatusBefore: apronStatus(payrollBefore, c),
    apronStatusAfter: apronStatus(payrollAfter, c),
    earliestFitDate,
    violations,
    warnings,
    explanation,
    ...(waivePath ? { waivePath } : {}),
    approximate: true,
  };
}
