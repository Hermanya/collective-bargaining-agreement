import assert from "node:assert/strict";
import test from "node:test";
import {
  capSheet,
  capSheetTradeDelta,
  evaluateTrade,
  leagueSnapshot2026_27,
} from "../src/index.ts";
import { TOOLS, callTool } from "../src/tools.ts";

const state = leagueSnapshot2026_27();
const M = 1_000_000;

test("cap sheet: Toronto 2027-28 reproduces Rob's Ep.53 math", () => {
  const cs = capSheet(state, "TOR");
  const y = cs.seasons[1];
  assert.equal(y.season, "2027-28");
  assert.ok(Math.abs(y.committed - 190.1 * M) < 0.1 * M, `${y.committed}`);
  assert.equal(y.playerCount, 10);
  const byId = new Map(y.players.map((p) => [p.playerId, p.salary]));
  const bigFour =
    byId.get("kawhi-leonard")! +
    byId.get("scottie-barnes")! +
    byId.get("immanuel-quickley")! +
    byId.get("jakob-poeltl")!;
  assert.ok(Math.abs(bigFour - 160.7 * M) < 0.1 * M, `${bigFour}`);
  // Shead extension jump, Walter team option (payday 2028).
  assert.equal(byId.get("jamal-shead"), 7_407_407);
  const walter = y.options.find((o) => o.playerId === "jakobe-walter");
  assert.equal(walter?.option, "team");
  assert.equal(walter?.salary, 5_870_172);
  // Flat first apron $209.0M => $18.9M headroom before fill/Battle.
  const flat = y.scenarios.find((s) => s.growthRate === 0)!;
  assert.ok(Math.abs(flat.firstApronHeadroom - 18.9 * M) < 0.1 * M);
  assert.ok(flat.firstApronHeadroomAfterFill < 12 * M);
  const growth = y.scenarios.find((s) => s.growthRate === 0.05)!;
  assert.ok(growth.firstApronHeadroomAfterFill > flat.firstApronHeadroomAfterFill);
  // Barrett/Battle expire after current season.
  const exp = cs.seasons[0].expirings.map((e) => e.playerId);
  assert.ok(exp.includes("rj-barrett") && exp.includes("jamison-battle"));
  assert.ok(cs.unmodelledPayroll > 0);
});

test("cap sheet: Brooklyn 2027-28 after Poole expires (Porter Jr. traded to NOP Dec 11, 2026)", () => {
  const cs = capSheet(state, "BKN");
  assert.ok(
    cs.seasons[0].expirings.some((e) => e.playerId === "jordan-poole"),
  );
  const y = cs.seasons[1];
  assert.ok(Math.abs(y.committed - 132.3 * M) < 0.1 * M, `${y.committed}`);
  assert.equal(y.playerCount, 13);
});

test("cap sheet delta: Garland for Quickley adds $12.4M next season", () => {
  const trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["immanuel-quickley"] },
      { teamId: "LAC", outgoingPlayerIds: ["darius-garland"] },
    ],
  };
  const [tor] = capSheetTradeDelta(state, trade);
  const y = tor.seasons[1];
  assert.ok(Math.abs(y.committedDelta - 12.4 * M) < 0.1 * M, `${y.committedDelta}`);
  assert.match(tor.summary, /2027-28 committed \$190\.1M -> \$202\.5M/);
  const ev = evaluateTrade(state, trade);
  assert.equal(ev.capSheetDelta.length, 2);
  assert.ok(ev.explanation.some((l) => l.startsWith("Cap sheet: TOR")));
});

test("cap sheet delta: non-expiring money for Barrett is a created problem", () => {
  const ev = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "BKN", outgoingPlayerIds: ["terance-mann", "dayron-sharpe"] },
    ],
  });
  const tor = ev.rationale.teams.find((t) => t.teamId === "TOR")!;
  const future = tor.problemsCreated.find(
    (p) => p.problem === "future money added",
  );
  assert.ok(future, JSON.stringify(tor.problemsCreated));
  assert.equal(future.estimatedCostMillions[0], 9.1);
});

test("cap_sheet MCP tool registered (12 tools)", () => {
  assert.equal(TOOLS.length, 12);
  const res = callTool("cap_sheet", { teamId: "TOR" });
  assert.ok(!res.isError);
  assert.match(res.content[0].text, /2027-28/);
});
