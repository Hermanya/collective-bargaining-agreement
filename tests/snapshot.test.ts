import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import {
  LEAGUE_2026_27_SNAPSHOT,
  LEAGUE_2026_27_SNAPSHOT_META,
  leagueSnapshot2026_27,
} from "../src/data/2026-27.ts";
import { torontoWashingtonFixture } from "../src/fixture.ts";
import { validateTrade } from "../src/validate.ts";

const c = SEASON_2026_27;
const teams = LEAGUE_2026_27_SNAPSHOT.teams;
const byId = new Map(teams.map((t) => [t.id, t]));

test("snapshot: 30 teams, plausible payrolls, roster counts match players", () => {
  assert.equal(teams.length, 30);
  assert.equal(new Set(teams.map((t) => t.id)).size, 30);
  let players = 0;
  const ids = new Set<string>();
  for (const team of teams) {
    assert.ok(team.payroll > 120_000_000 && team.payroll < 240_000_000, team.id);
    assert.equal(team.players.length, team.rosterCount, team.id);
    assert.ok(team.rosterCount >= 13 && team.rosterCount <= 15, team.id);
    const salarySum = team.players.reduce((s, p) => s + p.salary, 0);
    assert.ok(salarySum <= team.payroll, `${team.id} salaries exceed payroll`);
    if (team.hardCap === "first") assert.ok(team.payroll <= c.firstApron, team.id);
    if (team.hardCap === "second") assert.ok(team.payroll <= c.secondApron, team.id);
    for (const p of team.players) {
      assert.ok(!ids.has(p.id), `duplicate id ${p.id}`);
      ids.add(p.id);
      assert.ok(p.salary > 0, p.id);
      players++;
    }
  }
  assert.equal(players, 436);
  // Apron census as reported Dec 6, 2026: 7 over first apron, 1 over second,
  // 2 under the cap, 25 hard-capped.
  assert.equal(teams.filter((t) => t.payroll > c.firstApron).length, 7);
  assert.equal(teams.filter((t) => t.payroll > c.secondApron).length, 1);
  assert.equal(teams.filter((t) => t.payroll < c.salaryCap).length, 2);
  assert.equal(teams.filter((t) => t.hardCap !== null).length, 25);
});

test("snapshot: Toronto and Washington match the hand-built fixture", () => {
  const fixture = torontoWashingtonFixture();
  for (const id of ["TOR", "WAS"]) {
    const snap = byId.get(id)!;
    const fix = fixture.teams.find((t) => t.id === id)!;
    assert.equal(snap.payroll, fix.payroll, id);
    assert.equal(snap.hardCap, fix.hardCap, id);
    assert.equal(snap.rosterCount, fix.rosterCount, id);
  }
  const tor = byId.get("TOR")!;
  const salary = (id: string) => tor.players.find((p) => p.id === id)!.salary;
  assert.equal(salary("kawhi-leonard"), 50_300_000);
  assert.equal(salary("scottie-barnes"), 41_754_690);
  assert.equal(salary("immanuel-quickley"), 32_500_000);
  assert.equal(salary("rj-barrett"), 29_616_071);
  const poeltl = tor.players.find((p) => p.id === "jakob-poeltl")!;
  assert.equal(poeltl.salary, 19_500_000);
  assert.equal(poeltl.tradeKickerPct, 0.05);
  const davis = byId.get("WAS")!.players.find((p) => p.id === "anthony-davis")!;
  assert.equal(davis.salary, 58_456_566);
});

test("snapshot: Davis two-team package is illegal on snapshot data too", () => {
  const result = validateTrade(leagueSnapshot2026_27(), {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  });
  assert.equal(result.legal, false);
  const hardCap = result.violations.find((v) => v.rule === "hard-cap" && v.teamId === "TOR");
  assert.ok(hardCap, "expected Toronto hard-cap violation");
  assert.equal(hardCap.shortfall, 8_376_897);
});

test("snapshot: restrictions overlay landed", () => {
  const find = (teamId: string, id: string) => byId.get(teamId)!.players.find((p) => p.id === id)!;
  assert.equal(find("POR", "damian-lillard").noTradeClause, true);
  assert.equal(find("LAL", "austin-reaves").tradeEligibleDate, "2027-01-15");
  assert.equal(find("GSW", "stephen-curry").tradeEligibleDate, "2027-03-25");
  assert.equal(find("SAS", "victor-wembanyama").poisonPillIncomingSalary, 44_470_841);
  assert.equal(find("NOP", "jalen-green").aggregationLockedUntil, "2027-02-03");
  // Dec 27, 2026 JJNBA refresh: aggregation locks end before the deadline,
  // extension restrictions landed, precise dates beat coarse cap-sheet notes.
  // The Feb 10 aggregation locks sit on players who moved after the Dec 6
  // payrolls, so they are unapplied and named in metadata, not forced.
  assert.ok(
    LEAGUE_2026_27_SNAPSHOT_META.notes.some((n) => n.includes("Jordan Poole") && n.includes("restriction not applied")),
  );
  assert.ok(
    LEAGUE_2026_27_SNAPSHOT_META.notes.some((n) => n.includes("Gary Trent Jr.") && n.includes("restriction not applied")),
  );
  assert.equal(find("CLE", "donovan-mitchell").tradeEligibleDate, "2027-01-08");
  assert.equal(find("NYK", "karl-anthony-towns").tradeEligibleDate, "2027-06-24");
  assert.equal(find("BOS", "payton-pritchard").tradeEligibleDate, "2027-04-16");
  assert.equal(find("MIN", "jaden-mcdaniels").tradeEligibleDate, "2027-04-19");
  const restricted = teams.flatMap((t) =>
    t.players.filter(
      (p) => p.tradeEligibleDate || p.aggregationLockedUntil || p.noTradeClause || p.poisonPillIncomingSalary,
    ),
  );
  assert.ok(restricted.length >= 45, `only ${restricted.length} restricted players`);
});

test("snapshot: metadata carries provenance and coverage", () => {
  const meta = LEAGUE_2026_27_SNAPSHOT_META;
  assert.equal(meta.asOf, "2026-12-28");
  assert.equal(meta.restrictionsAsOf, "2026-12-27");
  assert.equal(meta.payrollsAsOf, "2026-12-06");
  assert.ok(meta.sources.length >= 4);
  assert.equal(meta.picksAsOf, "2026-12-28");
  assert.equal(meta.coverage.teams, 30);
  assert.equal(meta.coverage.standardContractPlayers, 436);
  assert.ok(meta.accuracyTier.length > 20);
  assert.equal(Object.keys(meta.teamNotes).length, 30);
});

test("snapshot: leagueSnapshot2026_27 returns a fresh copy", () => {
  const a = leagueSnapshot2026_27();
  a.teams[0]!.payroll = 1;
  assert.notEqual(leagueSnapshot2026_27().teams[0]!.payroll, 1);
  assert.equal(a.date, "2026-12-28");
});
