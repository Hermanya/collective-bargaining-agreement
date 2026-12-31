import assert from "node:assert/strict";
import { test } from "node:test";
import { torontoWashingtonFixture } from "../src/fixture.ts";
import { FACILITATOR_CONSTANTS, generateTrades } from "../src/generate.ts";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { validateTrade } from "../src/validate.ts";

test("Davis roster-overflow shape becomes legal with a facilitator (0.21.0)", () => {
  const state = torontoWashingtonFixture();
  // Two-team Davis constructions break Washington's roster/hard cap
  // (see davis.test.ts); generation must discover the facilitator.
  const result = generateTrades(state, {
    focusTeamId: "TOR",
    focusPlayerId: "anthony-davis",
    maxResults: 10,
  });
  const threeTeam = result.trades.filter((t) => t.kind === "three-team");
  assert.ok(threeTeam.length >= 1, "expected a generated three-team Davis deal");
  for (const deal of threeTeam) {
    assert.equal(deal.trade.sides.length, 3);
    assert.equal(deal.facilitator?.facilitatorTeamId, "CAP");
    assert.ok(deal.facilitator!.absorbedPlayerIds.length >= 1);
    assert.equal(validateTrade(state, deal.trade).legal, true);
    // All three teams carry a Solved/Creates/Net ledger.
    assert.equal(deal.problemSolved.teams.length, 3);
    const cap = deal.problemSolved.teams.find((t) => t.teamId === "CAP");
    assert.match(cap!.problemSolved, /facilitates: absorbs/);
  }
  assert.ok(result.diagnostics.threeTeamAttempts >= 1);
  assert.ok(result.diagnostics.threeTeamWithCompletions >= 1);
  assert.deepEqual(result.diagnostics.facilitatorCandidates, ["CAP"]);
});

test("threeTeam=false disables the route", () => {
  const state = torontoWashingtonFixture();
  const result = generateTrades(state, {
    focusTeamId: "TOR",
    focusPlayerId: "anthony-davis",
    maxResults: 10,
    threeTeam: false,
  });
  assert.equal(result.trades.filter((t) => t.kind === "three-team").length, 0);
  assert.equal(result.diagnostics.threeTeamAttempts, 0);
});

test("snapshot feed: three-team deals are legal, compensated, bounded", () => {
  const state = leagueSnapshot2026_27();
  const result = generateTrades(state, { focusTeamId: "NYK", maxResults: 10 });
  const threeTeam = result.trades.filter((t) => t.kind === "three-team");
  assert.ok(threeTeam.length >= 1, "expected NYK three-team deals in feed");
  for (const deal of threeTeam) {
    assert.equal(validateTrade(state, deal.trade).legal, true);
    assert.ok(deal.facilitator);
    assert.ok(
      deal.facilitator!.facilitatorNetSurplus >=
        FACILITATOR_CONSTANTS.facilitatorNetFloor,
      "facilitator must not net absurdly negative",
    );
    assert.ok(
      deal.facilitator!.compensationPickIds.length <=
        FACILITATOR_CONSTANTS.maxCompensationPicks,
    );
    // Proactive route never surfaces lopsided/theft constructions.
    assert.ok(["even", "lean"].includes(deal.value.fairness.label));
    assert.equal(deal.problemSolved.teams.length, 3);
  }
  assert.ok(
    result.diagnostics.threeTeamAttempts <= FACILITATOR_CONSTANTS.maxAttempts,
  );
});

test("Toronto rankings sanity: Hunter leads, Scoot mid-pack, attempts diagnosed", () => {
  const state = leagueSnapshot2026_27();
  const result = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  assert.equal(result.trades[0]!.headline.playerId, "deandre-hunter");
  const scootRank = result.trades.findIndex(
    (t) => t.headline.playerId === "scoot-henderson",
  );
  // 0.23.0 defence RAPM (Scoot -1.6, #30) lifts him to #8.
  assert.ok(scootRank >= 6 && scootRank <= 16, `Scoot rank ${scootRank + 1}`);
  // Toronto may honestly generate no three-team deal under the
  // fairness gate; diagnostics must say what was attempted.
  assert.ok(result.diagnostics.threeTeamAttemptedHeadlines.length >= 1);
  assert.ok(result.diagnostics.facilitatorCandidates.length >= 3);
  for (const deal of result.trades.filter((t) => t.kind === "three-team")) {
    assert.equal(validateTrade(state, deal.trade).legal, true);
  }
});
