import { SEASON_2026_27 } from "./constants.ts";
import type { LeagueState } from "./types.ts";

/**
 * Toronto / Washington fixture, December 2026 (Anthony Davis scenario).
 *
 * APPROXIMATE — hand-built from public cap-sheet reporting, Dec 24, 2026:
 * - Toronto apron salary $208,051,402, hard-capped at the first apron
 *   ($209,015,000), $963,598 of room (capsheets.com / sportsbugle.com,
 *   figures as of Dec 6, 2026). Salaries: Kawhi Leonard $50,300,000,
 *   Scottie Barnes $41,754,690, Immanuel Quickley $32,500,000,
 *   RJ Barrett $29,616,071, Jakob Poeltl $19,500,000 (5% trade bonus
 *   per sportsbugle.com). Unlikely incentives in the apron figure
 *   (Sportsnet): Barrett $3.6M, Quickley $2.5M, Poeltl $0.5M — modelled
 *   as unlikelyBonuses (CBA Art. VII §2(e)(1)(i) / §3(d)). Roster 14/15.
 * - Washington payroll/apron salary $194,462,525, hard-capped at the first
 *   apron, $14,552,475 of room (capsheets.com / fanspo.com, Dec 2026).
 *   Anthony Davis $58,456,566 in 2026-27, $62,786,682 player option
 *   2027-28 (Basketball-Reference contracts). Roster 15/15.
 * - Only the players relevant to the scenario are modelled individually;
 *   `payroll` carries the full team figure. Pick ownership is simplified
 *   (own firsts 2027-2031 for both teams).
 * - "CAP" is a SYNTHETIC under-cap facilitator team, invented to model the
 *   third team reported constructions require. Its players are synthetic.
 */
export function torontoWashingtonFixture(): LeagueState {
  return {
    constants: SEASON_2026_27,
    date: "2026-12-24",
    teams: [
      {
        id: "TOR",
        name: "Toronto Raptors",
        payroll: 208_051_402,
        hardCap: "first",
        rosterCount: 14,
        players: [
          { id: "kawhi-leonard", name: "Kawhi Leonard", salary: 50_300_000 },
          { id: "scottie-barnes", name: "Scottie Barnes", salary: 41_754_690 },
          { id: "immanuel-quickley", name: "Immanuel Quickley", salary: 32_500_000, unlikelyBonuses: 2_500_000 },
          { id: "rj-barrett", name: "RJ Barrett", salary: 29_616_071, unlikelyBonuses: 3_600_000 },
          {
            id: "jakob-poeltl",
            name: "Jakob Poeltl",
            salary: 19_500_000,
            unlikelyBonuses: 500_000,
            tradeKickerPct: 0.05,
          },
        ],
        picks: [2027, 2028, 2029, 2030, 2031].map((year) => ({
          id: `tor-${year}-1st`,
          year,
          round: 1 as const,
          originalTeamId: "TOR",
          currentTeamId: "TOR",
        })),
      },
      {
        id: "WAS",
        name: "Washington Wizards",
        payroll: 194_462_525,
        hardCap: "first",
        rosterCount: 15,
        players: [
          {
            id: "anthony-davis",
            name: "Anthony Davis",
            salary: 58_456_566,
            years: [
              { season: "2026-27", salary: 58_456_566, guaranteed: true },
              { season: "2027-28", salary: 62_786_682, option: "player" },
            ],
          },
          // Synthetic minimum-ish filler so Washington can balance roster spots
          // in a three-team construction. Not a real contract.
          { id: "was-filler", name: "Washington filler (synthetic)", salary: 3_000_000 },
        ],
        picks: [2027, 2028, 2029, 2030, 2031].map((year) => ({
          id: `was-${year}-1st`,
          year,
          round: 1 as const,
          originalTeamId: "WAS",
          currentTeamId: "WAS",
        })),
      },
      {
        id: "CAP",
        name: "Cap-room facilitator (synthetic)",
        payroll: 120_000_000,
        hardCap: null,
        rosterCount: 13,
        players: [
          { id: "cap-filler", name: "Facilitator filler (synthetic)", salary: 5_000_000 },
        ],
        picks: [2027, 2028, 2029, 2030, 2031].map((year) => ({
          id: `cap-${year}-1st`,
          year,
          round: 1 as const,
          originalTeamId: "CAP",
          currentTeamId: "CAP",
        })),
      },
    ],
  };
}
