import assert from "node:assert/strict";
import test from "node:test";

import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import {
  apronSalaryOf,
  incomingApronSalaryOf,
  incomingSalaryOf,
  outgoingSalaryOf,
  validateTrade,
} from "../src/validate.ts";
import type { LeagueState, Player } from "../src/types.ts";

/**
 * Unlikely bonuses (0.16.0), per the 2023 CBA:
 * - Art. VII §3(d)(1): a Performance Bonus is included in Salary only
 *   if likely; unlikely bonuses are excluded from Salary, hence from
 *   salary matching (§6(j)).
 * - Art. VII §2(e)(1)(i): Apron Team Salary = Team Salary plus all
 *   Performance Bonuses excluded under §3(d). So unlikely bonuses move
 *   with the player for apron/hard-cap payroll.
 * Regression: before 0.16.0 payrollAfter moved only `salary`, stranding
 * Barrett's $3.6M unlikely bonuses in Toronto's payroll and falsely
 * failing the Pensare Indiana trade as $2.27M over the hard cap.
 */

const barrett: Player = {
  id: "rj-barrett",
  name: "RJ Barrett",
  salary: 29_616_071,
  unlikelyBonuses: 3_600_000,
};

test("matching excludes unlikely bonuses; apron salary includes them", () => {
  assert.equal(outgoingSalaryOf(barrett), 29_616_071);
  assert.equal(incomingSalaryOf(barrett), 29_616_071);
  assert.equal(apronSalaryOf(barrett), 33_216_071);
  assert.equal(incomingApronSalaryOf(barrett), 33_216_071);
  // No field modelled: apron salary is just salary (absence = unmodelled).
  assert.equal(apronSalaryOf({ id: "x", name: "X", salary: 5_000_000 }), 5_000_000);
});

function pensare(trade: Parameters<typeof validateTrade>[1]) {
  return validateTrade(leagueSnapshot2026_27(), trade);
}

test("Pensare Ep.3 Indiana trade: Toronto side legal, Indiana hard cap now binds after Wesley signing", () => {
  const r = pensare({
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["rj-barrett", "kyle-anderson"],
        outgoingPickIds: ["tor-2027-r1-1", "tor-2027-r2-1"],
      },
      {
        teamId: "IND",
        outgoingPlayerIds: ["aaron-nesmith", "obi-toppin", "jarace-walker"],
      },
    ],
  });
  const tor = r.teams.find((t) => t.teamId === "TOR")!;
  // Legal when Rob proposed it; Indiana's Dec 20, 2026 Blake Wesley
  // signing ($1,604,793) ate the apron room, so IND now lands
  // $556,677 over its first-apron hard cap. Toronto's side is unchanged.
  assert.equal(r.legal, false, r.explanation.join("\n"));
  const hardCap = r.violations.find((v) => v.rule === "hard-cap" && v.teamId === "IND")!;
  assert.equal(hardCap.shortfall, 556_677);
  // Apron payroll: 208,051,402 - (33,216,071 + 2,449,421) + 35,303,542
  // (Nesmith incl. 7.5% kicker) = 207,689,452, under the first apron.
  assert.equal(tor.payrollAfter, 207_689_452);
  assert.ok(tor.payrollAfter < 209_015_000);
});

test("Pensare Ep.3 Milwaukee trade stays illegal: hard cap, even after incentive relief", () => {
  const r = pensare({
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["rj-barrett", "jakob-poeltl", "kyle-anderson"],
        outgoingPickIds: ["tor-2027-r1-1", "tor-2027-r2-1"],
      },
      {
        teamId: "MIL",
        outgoingPlayerIds: ["ryan-rollins", "jericho-sims", "kyle-kuzma", "myles-turner"],
      },
    ],
  });
  assert.equal(r.legal, false);
  const hardCap = r.violations.find((v) => v.rule === "hard-cap" && v.teamId === "TOR");
  assert.ok(hardCap, r.explanation.join("\n"));
  // Relief now includes Barrett $3.6M + Poeltl $0.5M unlikely bonuses,
  // so the overage shrinks from $5,334,197 to $1,234,197 — still over.
  assert.equal(hardCap.shortfall, 1_234_197);
});

test("Pensare Ep.3 Lakers trade stays illegal on roster size", () => {
  const r = pensare({
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["rj-barrett", "kyle-anderson"],
        outgoingPickIds: ["tor-2027-r1-1"],
      },
      {
        teamId: "LAL",
        outgoingPlayerIds: ["quentin-grimes", "jarred-vanderbilt", "cameron-carr", "adou-thiero"],
      },
    ],
  });
  assert.equal(r.legal, false);
  assert.ok(
    r.violations.some((v) => v.rule === "roster-size" && v.teamId === "TOR"),
    r.explanation.join("\n"),
  );
});

test("incoming unlikely bonuses raise receiver apron payroll but not matching", () => {
  const state: LeagueState = {
    constants: {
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
      tradeDeadline: "2027-02-11",
      regularSeasonStart: "2026-10-20",
      regularSeasonEnd: "2027-04-11",
    },
    date: "2026-12-28",
    teams: [
      {
        id: "AAA",
        payroll: 208_000_000,
        hardCap: "first",
        rosterCount: 14,
        players: [{ id: "a1", name: "A One", salary: 10_000_000 }],
      },
      {
        id: "BBB",
        payroll: 180_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [
          { id: "b1", name: "B One", salary: 10_000_000, unlikelyBonuses: 2_000_000 },
        ],
      },
    ],
  };
  const r = validateTrade(state, {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["a1"] },
      { teamId: "BBB", outgoingPlayerIds: ["b1"] },
    ],
  });
  // Matching is 10M for 10M, but AAA's apron payroll rises by the $2M
  // unlikely bonuses to $210M — over its first-apron hard cap.
  assert.equal(r.legal, false);
  assert.ok(r.violations.some((v) => v.rule === "hard-cap" && v.teamId === "AAA"));
  assert.equal(r.resultingPayrolls["AAA"], 210_000_000);
  assert.equal(r.resultingPayrolls["BBB"], 178_000_000);
});

test("snapshot carries sourced unlikely bonuses only (Toronto + Moody)", () => {
  const s = leagueSnapshot2026_27();
  const tor = s.teams.find((t) => t.id === "TOR")!;
  const byId = new Map(tor.players.map((p) => [p.id, p.unlikelyBonuses]));
  assert.equal(byId.get("rj-barrett"), 3_600_000);
  assert.equal(byId.get("immanuel-quickley"), 2_500_000);
  assert.equal(byId.get("jakob-poeltl"), 500_000);
  const modelled = s.teams.flatMap((t) => t.players).filter((p) => p.unlikelyBonuses);
  assert.equal(modelled.length, 4);
  assert.equal(modelled.find((p) => p.id === "moses-moody")!.unlikelyBonuses, 500_000);
});
