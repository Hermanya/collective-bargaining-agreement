import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import type { SeasonConstants } from "../src/types.ts";
import { deriveSeasonCalendar } from "../src/validate.ts";

// The league-calendar phase machine, declared in deriveSeasonCalendar
// (0.11.1). Before that, each rule re-derived its slice of the calendar
// with different guards for missing constants. These tests pin the
// phases, the boundaries, and the preserved per-rule defaults.

const C = SEASON_2026_27;

test("calendar phases across the 2026-27 league year", () => {
  const cases: [string, string][] = [
    ["2026-06-30", "prior-league-year"],
    ["2026-07-01", "preseason"],
    ["2026-10-19", "preseason"],
    ["2026-10-20", "in-season-open"],
    ["2027-02-11", "in-season-open"], // deadline day: still open
    ["2027-02-12", "in-season-closed"],
    ["2027-04-11", "in-season-closed"], // season's last day
    ["2027-04-12", "offseason"],
    ["2027-06-30", "offseason"], // league-year end
    ["2027-07-01", "unknown"], // stale constants: next league year
  ];
  for (const [date, phase] of cases) {
    assert.equal(deriveSeasonCalendar(C, date).phase, phase, date);
  }
});

test("calendar derived fields agree with the phase", () => {
  const june = deriveSeasonCalendar(C, "2027-06-15");
  assert.equal(june.offseasonAfterSeason, true);
  assert.equal(june.nextDraftYear, 2028); // imminent 2027 draft is current
  assert.equal(june.inSeason, false);

  const december = deriveSeasonCalendar(C, "2026-12-24");
  assert.equal(december.nextDraftYear, 2027);
  assert.equal(december.inSeason, true);
  assert.equal(december.tradingClosed, false);
  assert.equal(december.signAndTradeClosed, true);

  const july = deriveSeasonCalendar(C, "2026-07-10");
  assert.equal(july.signAndTradeClosed, false);
  assert.equal(july.inSeason, false);
  assert.equal(july.leagueYearStart, "2026-07-01");
  assert.equal(july.leagueYearEnd, "2027-06-30");
});

test("calendar defaults with unmodelled dates preserve historical guards", () => {
  const bare: SeasonConstants = { ...C };
  delete bare.tradeDeadline;
  delete bare.regularSeasonStart;
  delete bare.regularSeasonEnd;
  const cal = deriveSeasonCalendar(bare, "2026-12-24");
  assert.equal(cal.phase, "unknown");
  assert.equal(cal.inSeason, true); // roster limits default in-season
  assert.equal(cal.tradingClosed, false); // trade window stays silent
  assert.equal(cal.signAndTradeClosed, false);
  assert.equal(cal.offseasonAfterSeason, false);
  assert.equal(cal.nextDraftYear, 2027); // season string still parses
});

test("calendar with unparseable season is unknown, not a guessed year", () => {
  const cal = deriveSeasonCalendar({ ...C, season: "unknown" }, "2026-12-24");
  assert.equal(cal.seasonStartYear, null);
  assert.equal(cal.leagueYearStart, null);
  assert.equal(cal.nextDraftYear, null);
  assert.equal(cal.priorLeagueYear, false);
});
