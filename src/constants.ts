import type { SeasonConstants } from "./types.ts";

/**
 * 2026-27 system levels, announced by the NBA June 30, 2026.
 * Sources: Sportsnet / HoopsWire reports of the NBA release (cap $164.961M,
 * tax $200.428M, first apron $209.015M, second apron $221.686M).
 *
 * Matching cushion: $7.5M in 2023-24 growing with the cap; $9.096M for
 * 2026-27 (expanded Traded Player exception, CBA Art. VII §6(j)).
 * Cash limit $8.495M for 2026-27.
 */
export const SEASON_2026_27: SeasonConstants = {
  season: "2026-27",
  salaryCap: 164_961_000,
  luxuryTax: 200_428_000,
  firstApron: 209_015_000,
  secondApron: 221_686_000,
  matchingCushion: 9_096_000,
  matchingBuffer: 250_000,
  cashLimit: 8_495_000,
  maxRoster: 15,
  minRoster: 13,
  maxTwoWay: 3,
  // 2026-27 key dates: trade deadline Thu Feb 11, 2027, 3 p.m. ET (NBA
  // key-dates list); regular season Oct 20, 2026 - Apr 11, 2027.
  tradeDeadline: "2027-02-11",
  regularSeasonStart: "2026-10-20",
  regularSeasonEnd: "2027-04-11",
};
