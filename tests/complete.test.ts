import assert from "node:assert/strict";
import { test } from "node:test";
import { completeTrade } from "../src/complete.ts";
import { torontoWashingtonFixture } from "../src/fixture.ts";
import type { Trade } from "../src/types.ts";
import { validateTrade } from "../src/validate.ts";

/** The seed: Davis to Toronto, nothing else fixed. */
const davisPartial: Trade = {
  sides: [
    { teamId: "TOR", outgoingPlayerIds: [] },
    { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
  ],
  playerDestinations: { "anthony-davis": "TOR" },
};

test("Davis partial with a facilitator completes legally, ranked and deterministic", () => {
  const state = torontoWashingtonFixture();
  const options = { allowFacilitatorTeams: ["CAP"], maxResults: 5 };
  const result = completeTrade(state, davisPartial, options);

  assert.ok(result.completions.length >= 1, "expected at least one legal completion");
  assert.equal(result.failure, undefined);
  for (const completion of result.completions) {
    assert.equal(completion.validation.legal, true);
    // The fixed movement is preserved and never rerouted.
    assert.equal(completion.trade.playerDestinations?.["anthony-davis"], "TOR");
    // Independent re-validation of the returned trade agrees.
    assert.equal(validateTrade(state, completion.trade).legal, true);
    // Score breakdown sums to the score.
    const b = completion.scoreBreakdown;
    const sum =
      b.addedPlayers.points +
      b.salaryMoved.points +
      b.facilitatorTeams.points +
      b.warnings.points +
      b.rosterPressure.points +
      b.picks.points +
      b.draftRights.points +
      b.tradeExceptions.points +
      b.value.points;
    assert.ok(Math.abs(sum - completion.score) < 0.01);
  }
  // Ranked ascending by score; minimal completions need only 2 additions
  // (an equivalent of the known three-team construction, found by search).
  const scores = result.completions.map((c) => c.score);
  assert.deepEqual(scores, [...scores].sort((a, b) => a - b));
  assert.equal(result.diagnostics.firstLegalAddedPlayers, 2);
  assert.ok(result.completions[0]!.addedMovements.length <= 3);

  // Deterministic: same inputs, byte-identical ranking.
  const again = completeTrade(state, davisPartial, options);
  assert.deepEqual(
    again.completions.map((c) => [c.score, c.addedMovements.map((m) => m.playerId)]),
    result.completions.map((c) => [c.score, c.addedMovements.map((m) => m.playerId)]),
  );
});

test("impossible partial returns empty with a reason, not a hang", () => {
  const state = torontoWashingtonFixture();
  // Only Poeltl may move and no facilitator is allowed: Toronto cannot shed
  // the $57.5M its hard cap requires.
  const result = completeTrade(state, davisPartial, {
    protectedPlayerIds: ["kawhi-leonard", "scottie-barnes", "immanuel-quickley", "rj-barrett"],
  });
  assert.deepEqual(result.completions, []);
  assert.ok(result.failure, "expected a failure summary");
  assert.match(result.failure.summary, /No legal completion exists/);
  assert.match(result.failure.summary, /facilitator/);
  assert.ok(
    result.failure.bestAttemptViolations.some((v) => v.rule === "hard-cap"),
    "closest attempt should still show the hard-cap violation",
  );
  assert.equal(result.diagnostics.exhaustedSearch, true);
  assert.equal(result.diagnostics.budgetExhausted, false);
});

test("protected players never appear in completions", () => {
  const state = torontoWashingtonFixture();
  const protectedIds = ["kawhi-leonard", "scottie-barnes"];
  const result = completeTrade(state, davisPartial, {
    allowFacilitatorTeams: ["CAP"],
    protectedPlayerIds: protectedIds,
    maxResults: 10,
  });
  assert.ok(result.completions.length >= 1, "Quickley + Barrett split should complete it");
  for (const completion of result.completions) {
    for (const movement of completion.addedMovements) {
      assert.ok(
        !protectedIds.includes(movement.playerId),
        `${movement.playerId} is protected but was suggested`,
      );
    }
  }
  // The top completion is the two guards split across Washington/facilitator.
  assert.deepEqual(
    result.completions[0]!.addedMovements.map((m) => m.playerId).sort(),
    ["immanuel-quickley", "rj-barrett"],
  );
});

test("recently-signed and no-trade players are never suggested", () => {
  const state = torontoWashingtonFixture();
  const tor = state.teams.find((t) => t.id === "TOR")!;
  tor.players.find((p) => p.id === "rj-barrett")!.tradeEligibleDate = "2027-01-15";
  tor.players.find((p) => p.id === "immanuel-quickley")!.noTradeClause = true;
  const result = completeTrade(state, davisPartial, {
    allowFacilitatorTeams: ["CAP"],
    protectedPlayerIds: ["kawhi-leonard"],
    maxResults: 10,
  });
  assert.ok(result.completions.length >= 1, "Barnes + Poeltl should still complete it");
  for (const completion of result.completions) {
    const ids = completion.addedMovements.map((m) => m.playerId);
    assert.ok(!ids.includes("rj-barrett"), "recently-signed player suggested");
    assert.ok(!ids.includes("immanuel-quickley"), "no-trade player suggested");
  }
});

test("already-legal partial completes with zero additions", () => {
  const state = torontoWashingtonFixture();
  const legal: Trade = {
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["jakob-poeltl", "rj-barrett", "immanuel-quickley"],
        outgoingPickIds: ["tor-2028-1st", "tor-2030-1st"],
      },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis", "was-filler"] },
      { teamId: "CAP", outgoingPlayerIds: ["cap-filler"] },
    ],
    playerDestinations: {
      "anthony-davis": "TOR",
      "jakob-poeltl": "WAS",
      "rj-barrett": "WAS",
      "immanuel-quickley": "CAP",
      "was-filler": "CAP",
      "cap-filler": "TOR",
    },
    pickDestinations: { "tor-2028-1st": "WAS", "tor-2030-1st": "WAS" },
  };
  const result = completeTrade(state, legal);
  assert.equal(result.completions.length, 1);
  assert.deepEqual(result.completions[0]!.addedMovements, []);
  assert.equal(result.diagnostics.firstLegalAddedPlayers, 0);
});

test("unfixable partial violation is reported as such", () => {
  const state = torontoWashingtonFixture();
  const tor = state.teams.find((t) => t.id === "TOR")!;
  tor.players.find((p) => p.id === "rj-barrett")!.noTradeClause = true;
  // Barrett is fixed in the partial without consent: adding players cannot fix it.
  const result = completeTrade(
    state,
    {
      sides: [
        { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
        { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
      ],
    },
    { allowFacilitatorTeams: ["CAP"] },
  );
  assert.deepEqual(result.completions, []);
  assert.match(result.failure!.summary, /cannot fix/);
  assert.ok(result.failure!.unfixableRules.includes("no-trade-clause"));
});
