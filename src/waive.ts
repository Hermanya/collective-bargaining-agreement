/**
 * Waive savings (0.24.0): what does waiving a player on a given date
 * actually save — dead money, cap/hard-cap room created, roster spot?
 *
 * Trigger: Trayce Jackson-Davis ($2,406,205, Toronto) — team option
 * exercised June 29, 2026, but the salary is non-guaranteed until the
 * Jan 10, 2027 league guarantee date. Toronto is hard-capped at the
 * first apron and could not fit DeMar DeRozan's prorated veteran
 * minimum on Dec 30 ($486k short); waiving TJD before Jan 7 changes
 * that math. The engine previously had no guarantee layer at all.
 *
 * Rules modelled (2023 CBA):
 * - Jan 10 guarantee: a standard contract in force on January 10 is
 *   guaranteed for the remainder of the season (Uniform Player
 *   Contract, Exhibit A ¶16(a)(iii)). Before then, a waived player is
 *   owed salary earned to date plus any contractual protection
 *   (partial guarantee); individual contracts can set earlier trigger
 *   dates (Art. II §4(l)).
 * - Waiver period is 48 hours (NBA By-Laws §§5.03-5.04, Exhibit A):
 *   to avoid the Jan 10 guarantee the player must clear waivers
 *   before Jan 10, so Jan 7 is the practical waive-by date. A request
 *   on/after Jan 8 clears on/after Jan 10 and the full salary is owed.
 * - Dead money counts in Team Salary for the season it covers
 *   (Art. VII §4(a)(1)(i)); unguaranteed money never owed comes off.
 * - Stretch (Art. VII §7(d)(6)): a team may elect to spread a waived
 *   player's cap charge over twice the remaining seasons plus one,
 *   but the termination and election must precede the September 1
 *   before the final season — an in-season waiver of an expiring
 *   contract cannot be stretched. In-season, the current season's
 *   charge is unchanged and only future guaranteed seasons spread.
 *   The 15%-of-cap cumulative waived-charge limit (§7(d)(6)(iii)(A))
 *   is noted, not checked (existing dead money is unmodelled).
 *
 * Not modelled: setoff (Art. XXVII §1(a) — earnings elsewhere reduce
 * the obligation), buyout negotiation, waiver claims by another team
 * (a claim moves the full contract), two-way guarantee caps,
 * incomplete-roster charges. Earned-to-date uses an inclusive
 * regular-season day count, consistent with signing proration —
 * accurate to a day. Payroll is Apron Team Salary as supplied.
 */
import type { HardCap, LeagueState } from "./types.ts";
import { fmt } from "./validate.ts";

const DAY = 86_400_000;
const parse = (iso: string) => Date.parse(iso + "T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export interface WaiveResult {
  teamId: string;
  playerId: string;
  playerName: string;
  /** ISO date the waiver is requested. */
  date: string;
  /** ISO date the 48-hour waiver period ends. */
  clearsWaiversDate: string;
  salary: number;
  guaranteeStatus: "fully-guaranteed" | "partially-guaranteed" | "non-guaranteed" | "unknown";
  guaranteedAmount: number | null;
  guaranteeDate: string | null;
  waiveByDate: string | null;
  /** Salary earned through the waiver date (inclusive day count). */
  earnedToDate: number;
  /** Current-season Team Salary charge that stays after the waiver. */
  deadMoneyThisSeason: number;
  /** Room created vs keeping the player: salary - dead money. */
  savings: number;
  payrollBefore: number;
  payrollAfter: number;
  rosterBefore: number;
  rosterAfter: number;
  hardCap: HardCap;
  hardCapLine: number | null;
  hardCapRoomBefore: number | null;
  hardCapRoomAfter: number | null;
  stretch: {
    eligible: boolean | "conditional";
    note: string;
    /** Annual future charge if future guaranteed money is stretched. */
    futureAnnualCharge: number | null;
    futureSeasons: number | null;
  };
  explanation: string[];
  approximate: true;
}

export function waiveSavings(
  state: LeagueState,
  teamId: string,
  playerId: string,
  date?: string,
): WaiveResult {
  const c = state.constants;
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) throw new Error(`Unknown teamId: ${teamId}`);
  const player = team.players.find((p) => p.id === playerId);
  if (!player) throw new Error(`Player ${playerId} is not on ${teamId}`);
  const waiveDate = date ?? state.date;
  const seasonStart = c.regularSeasonStart ?? "2026-10-20";
  const seasonEnd = c.regularSeasonEnd ?? "2027-04-11";
  const seasonDays = Math.round((parse(seasonEnd) - parse(seasonStart)) / DAY) + 1;
  const elapsedDays = Math.min(
    seasonDays,
    Math.max(0, Math.round((parse(waiveDate) - parse(seasonStart)) / DAY) + 1),
  );
  const earnedToDate =
    waiveDate < seasonStart
      ? 0
      : Math.round((player.salary * elapsedDays) / seasonDays);
  const clearsWaiversDate = iso(parse(waiveDate) + 2 * DAY);

  const g = player.contract?.guarantee;
  const status = g?.status ?? "unknown";
  const guaranteeDate = g?.guaranteeDate ?? null;
  const waiveByDate = g?.waiveByDate ?? null;
  const explanation: string[] = [];

  let deadMoney: number;
  if (status === "fully-guaranteed") {
    deadMoney = player.salary;
    explanation.push(
      `${player.name} is fully guaranteed for ${c.season} — waiving saves nothing this season; the full ${fmt(player.salary)} stays as dead money (Art. VII §4(a)(1)(i)).`,
    );
  } else if (status === "unknown") {
    // Conservative: assume fully guaranteed, say so. Never invent savings.
    deadMoney = player.salary;
    explanation.push(
      `Guarantee status for ${player.name} is not modelled — assuming fully guaranteed, so no savings are asserted. Supply contract.guarantee to model a non/partial guarantee.`,
    );
  } else if (guaranteeDate && clearsWaiversDate >= guaranteeDate) {
    deadMoney = player.salary;
    explanation.push(
      `Too late: a waiver requested ${waiveDate} clears ${clearsWaiversDate}, on/after the ${guaranteeDate} guarantee date — the full ${fmt(player.salary)} is guaranteed for the remainder of the season (Exhibit A ¶16(a)(iii)). The waive-by date was ${waiveByDate ?? "three days before the guarantee date"}.`,
    );
  } else {
    const protection = g?.guaranteedAmount ?? 0;
    deadMoney = Math.min(player.salary, Math.max(earnedToDate, protection));
    explanation.push(
      `${player.name} is ${status} (${fmt(protection)} protected, fully guaranteed ${guaranteeDate ?? "Jan 10"}). Waiving ${waiveDate} (clears ${clearsWaiversDate}, before the guarantee date) leaves dead money of ${fmt(deadMoney)} — the greater of salary earned to date (${fmt(earnedToDate)}, ${elapsedDays}/${seasonDays} days) and the protection.`,
    );
  }

  const savings = player.salary - deadMoney;
  const payrollBefore = team.payroll;
  const payrollAfter = payrollBefore - savings;
  const lineOf = (h: HardCap) =>
    h === "first" ? c.firstApron : h === "second" ? c.secondApron : null;
  const hardCapLine = lineOf(team.hardCap);
  const hardCapRoomBefore = hardCapLine == null ? null : hardCapLine - payrollBefore;
  const hardCapRoomAfter = hardCapLine == null ? null : hardCapLine - payrollAfter;

  // Stretch: Art. VII §7(d)(6). In-season expiring deal cannot stretch.
  const yearsRemaining = player.contract?.yearsRemaining ?? 1;
  const futureGuaranteed = g?.futureGuaranteedAmount ?? null;
  let stretch: WaiveResult["stretch"];
  if (yearsRemaining <= 1) {
    stretch = {
      eligible: false,
      note: "Expiring contract waived in-season: stretch election must precede the September 1 before the final season (Art. VII §7(d)(6)(i)) — not available. Dead money stays this season.",
      futureAnnualCharge: null,
      futureSeasons: null,
    };
  } else if (futureGuaranteed != null && futureGuaranteed > 0) {
    const futureSeasons = 2 * (yearsRemaining - 1) + 1;
    stretch = {
      eligible: true,
      note: `Current-season charge unchanged in-season; future guaranteed ${fmt(futureGuaranteed)} may be spread over ${futureSeasons} seasons (2×${yearsRemaining - 1}+1, Art. VII §7(d)(6)), subject to the 15%-of-cap cumulative waived-charge limit (not checked — existing dead money unmodelled).`,
      futureAnnualCharge: Math.round(futureGuaranteed / futureSeasons),
      futureSeasons,
    };
  } else {
    stretch = {
      eligible: "conditional",
      note: `${yearsRemaining} seasons remain, but future-season guarantee is not modelled — stretch of future money (2×${yearsRemaining - 1}+1 seasons, Art. VII §7(d)(6)) depends on how much of it is guaranteed. Current-season charge is unchanged either way in-season.`,
      futureAnnualCharge: null,
      futureSeasons: 2 * (yearsRemaining - 1) + 1,
    };
  }

  explanation.push(
    `${teamId} payroll ${fmt(payrollBefore)} → ${fmt(payrollAfter)} (saves ${fmt(savings)}), roster ${team.rosterCount} → ${team.rosterCount - 1}.` +
      (hardCapLine != null
        ? ` Hard-cap room at the ${team.hardCap} apron: ${fmt(hardCapRoomBefore!)} → ${fmt(hardCapRoomAfter!)}.`
        : ""),
    `Stretch: ${stretch.note}`,
    "Not modelled: setoff if he signs elsewhere (Art. XXVII §1(a)), buyout negotiation, a waiver claim moving the full contract, incomplete-roster charges. Earned-to-date is an inclusive day count, accurate to a day.",
  );

  return {
    teamId,
    playerId,
    playerName: player.name,
    date: waiveDate,
    clearsWaiversDate,
    salary: player.salary,
    guaranteeStatus: status,
    guaranteedAmount: g?.guaranteedAmount ?? null,
    guaranteeDate,
    waiveByDate,
    earnedToDate,
    deadMoneyThisSeason: deadMoney,
    savings,
    payrollBefore,
    payrollAfter,
    rosterBefore: team.rosterCount,
    rosterAfter: team.rosterCount - 1,
    hardCap: team.hardCap,
    hardCapLine,
    hardCapRoomBefore,
    hardCapRoomAfter,
    stretch,
    explanation,
    approximate: true,
  };
}

/** Upcoming guarantee-date levers for a team: non/partially guaranteed
 *  players whose waive-by date has not passed, with savings if waived
 *  on `date`. The Jan 7 decision list. */
export function guaranteeLevers(
  state: LeagueState,
  teamId: string,
  date?: string,
): WaiveResult[] {
  const team = state.teams.find((t) => t.id === teamId);
  if (!team) throw new Error(`Unknown teamId: ${teamId}`);
  const on = date ?? state.date;
  return team.players
    .filter((p) => {
      const g = p.contract?.guarantee;
      return (
        g &&
        g.status !== "fully-guaranteed" &&
        (!g.waiveByDate || on <= g.waiveByDate)
      );
    })
    .map((p) => waiveSavings(state, teamId, p.id, on))
    .filter((r) => r.savings > 0)
    .sort((a, b) => b.savings - a.savings);
}
