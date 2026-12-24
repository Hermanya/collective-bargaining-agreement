import assert from "node:assert/strict";
import { test } from "node:test";
import { completeTrade } from "../src/complete.ts";
import { SEASON_2026_27 } from "../src/constants.ts";
import { torontoWashingtonFixture } from "../src/fixture.ts";
import type { LeagueState, Player, TeamState, Trade } from "../src/types.ts";
import {
  evaluateTrade,
  pickCurveValueDollars,
  valuePick,
  valuePlayer,
} from "../src/value.ts";

/** Illustrative caller values (gross $), labelled as such: Barnes well
 *  above his salary, Davis below his. Not a rating system. */
const illustrativeValues = {
  "anthony-davis": { valueDollars: 55_000_000 },
  "scottie-barnes": { valueDollars: 60_000_000 },
  "kawhi-leonard": { valueDollars: 45_000_000 },
  "immanuel-quickley": { valueDollars: 30_000_000 },
  "rj-barrett": { valueDollars: 27_000_000 },
  "jakob-poeltl": { valueDollars: 18_000_000 },
};

const davisPartial: Trade = {
  sides: [
    { teamId: "TOR", outgoingPlayerIds: [] },
    { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
  ],
  playerDestinations: { "anthony-davis": "TOR" },
};

test("Davis partial: Barnes completion is a theft and does not win balanced ranking", () => {
  const state = torontoWashingtonFixture();
  const balanced = completeTrade(state, davisPartial, {
    allowFacilitatorTeams: ["CAP"],
    maxResults: 5,
    values: illustrativeValues,
  });
  assert.equal(balanced.diagnostics.ranking, "balanced");
  assert.ok(balanced.completions.length >= 3);
  // Quickley + Barrett construction wins.
  assert.deepEqual(
    balanced.completions[0]!.addedMovements.map((m) => m.playerId).sort(),
    ["immanuel-quickley", "rj-barrett"],
  );
  // No Barnes in the top three under balanced ranking.
  for (const completion of balanced.completions.slice(0, 3)) {
    assert.ok(
      !completion.addedMovements.some((m) => m.playerId === "scottie-barnes"),
      "Barnes completion ranked in balanced top 3",
    );
    // Breakdown sums, value component included.
    const b = completion.scoreBreakdown;
    const sum =
      b.addedPlayers.points + b.salaryMoved.points + b.facilitatorTeams.points +
      b.warnings.points + b.rosterPressure.points + b.picks.points +
      b.draftRights.points + b.tradeExceptions.points + b.value.points;
    assert.ok(Math.abs(sum - completion.score) < 0.01);
    assert.equal(b.value.weightPerMillion, 2);
  }
  // The Barnes completion itself, evaluated directly, is a theft:
  // Toronto's net surplus is deeply negative.
  const barnesTrade: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "scottie-barnes"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
      { teamId: "CAP", outgoingPlayerIds: [] },
    ],
    playerDestinations: {
      "anthony-davis": "TOR",
      "jakob-poeltl": "CAP",
      "scottie-barnes": "WAS",
    },
  };
  const evaluation = evaluateTrade(state, barnesTrade, { values: illustrativeValues });
  assert.equal(evaluation.legal, true);
  assert.equal(evaluation.fairness.label, "theft");
  assert.ok(evaluation.imbalanceDollars > 20_000_000);
  assert.ok(
    evaluation.teams.find((t) => t.teamId === "TOR")!.netSurplus < -15_000_000,
  );
});

test("value ranking flips a minimalism-preferred star completion", () => {
  // Synthetic: AAA must shed $40M to take TARGET legally. Sending STAR
  // (one added player) is the minimal completion; sending two fairly
  // priced players costs an extra added-player penalty. Minimalism picks
  // STAR; with STAR valued far above salary, balanced ranking flips.
  const player = (id: string, salary: number): Player => ({ id, name: id, salary });
  const team = (partial: Partial<TeamState> & { id: string }): TeamState => ({
    payroll: 200_000_000,
    hardCap: "first",
    rosterCount: 14,
    players: [],
    ...partial,
  });
  const state: LeagueState = {
    constants: SEASON_2026_27,
    date: "2026-12-24",
    teams: [
      team({
        id: "AAA",
        players: [player("star", 40_000_000), player("fair-a", 20_000_000), player("fair-b", 20_000_000)],
      }),
      team({ id: "BBB", payroll: 150_000_000, hardCap: null, players: [player("target", 40_000_000)] }),
    ],
  };
  const partial: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: [] },
      { teamId: "BBB", outgoingPlayerIds: ["target"] },
    ],
    playerDestinations: { target: "AAA" },
  };
  const values = {
    star: { valueDollars: 100_000_000 },
    target: { valueDollars: 40_000_000 },
    "fair-a": { valueDollars: 20_000_000 },
    "fair-b": { valueDollars: 20_000_000 },
  };
  const legal = completeTrade(state, partial, { ranking: "legal", values, maxResults: 5 });
  assert.deepEqual(
    legal.completions[0]!.addedMovements.map((m) => m.playerId),
    ["star"],
    "minimalism should prefer the one-player star completion",
  );
  const balanced = completeTrade(state, partial, { values, maxResults: 5 });
  assert.deepEqual(
    balanced.completions[0]!.addedMovements.map((m) => m.playerId).sort(),
    ["fair-a", "fair-b"],
    "balanced ranking should flip to the fair two-player completion",
  );
  assert.equal(balanced.completions[0]!.value.imbalanceDollars, 0);
});

test("fairness math: surplus, imbalance, wins conversion, cash and picks", () => {
  const state = torontoWashingtonFixture();
  // Two-team illegal Davis package still grades.
  const illegal: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  };
  const evaluation = evaluateTrade(state, illegal, { values: illustrativeValues });
  assert.equal(evaluation.legal, false);
  const tor = evaluation.teams.find((t) => t.teamId === "TOR")!;
  const was = evaluation.teams.find((t) => t.teamId === "WAS")!;
  // Davis surplus: 55M gross - 58.456566M salary - 5% of 62.786682M player
  // option risk = -$6,595,900.
  const davisItem = tor.assetsIn.find((i) => i.id === "anthony-davis")!;
  assert.equal(davisItem.surplus, -6_595_900);
  assert.equal(davisItem.source, "caller");
  // Imbalance is half the sum of |net|.
  assert.equal(
    evaluation.imbalanceDollars,
    Math.round((Math.abs(tor.netSurplus) + Math.abs(was.netSurplus)) / 2),
  );
  assert.ok(was.netSurplus > 0 && tor.netSurplus < 0);

  // Wins conversion at default $4M/win.
  const barnes = state.teams[0]!.players.find((p) => p.id === "scottie-barnes")!;
  const byWins = valuePlayer(barnes, { values: { "scottie-barnes": { wins: 15 } } });
  assert.equal(byWins.grossValue, 60_000_000);
  assert.equal(byWins.source, "caller-wins");
  assert.equal(byWins.surplus, 60_000_000 - 41_754_690);
});

test("default valuation is labelled and surplus is contract structure only", () => {
  const state = torontoWashingtonFixture();
  const evaluation = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  });
  assert.equal(evaluation.valuation.usedDefaultValuation, true);
  assert.deepEqual(evaluation.valuation.callerValuedPlayerIds, []);
  assert.ok(evaluation.valuation.defaultValuedPlayerIds.includes("anthony-davis"));
  assert.match(evaluation.valuation.notes.join(" "), /salary-as-value/);
  // Poeltl default surplus = -(5% kicker the receiver pays).
  const poeltl = state.teams[0]!.players.find((p) => p.id === "jakob-poeltl")!;
  const v = valuePlayer(poeltl);
  assert.equal(v.source, "default-salary");
  assert.equal(v.surplus, -975_000);
  assert.match(v.detail, /labelled fallback/);
  // Barrett: salary = value, no structure, surplus exactly 0.
  const barrett = state.teams[0]!.players.find((p) => p.id === "rj-barrett")!;
  assert.equal(valuePlayer(barrett).surplus, 0);
});

test("pick curve is monotone and adjustments order correctly", () => {
  let previous = Number.POSITIVE_INFINITY;
  for (let slot = 1; slot <= 60; slot += 1) {
    const value = pickCurveValueDollars(slot);
    assert.ok(value < previous, `curve not decreasing at slot ${slot}`);
    assert.ok(value > 0);
    previous = value;
  }
  assert.ok(pickCurveValueDollars(1) > 45_000_000);
  assert.ok(pickCurveValueDollars(30) < pickCurveValueDollars(14) / 2);

  const state = torontoWashingtonFixture();
  const base = { id: "x", year: 2027, round: 1 as const, originalTeamId: "TOR" };
  const caller = valuePick(state, base, { expectedSlots: { TOR: 5 } });
  assert.equal(caller.slotSource, "caller");
  assert.equal(caller.expectedSlot, 5);
  const later = valuePick(state, { ...base, year: 2030 }, { expectedSlots: { TOR: 5 } });
  assert.ok(later.value < caller.value, "farther pick worth less");
  const protectedPick = valuePick(
    state,
    { ...base, protection: { topN: 4 } },
    { expectedSlots: { TOR: 5 } },
  );
  assert.ok(protectedPick.value < caller.value, "protected pick worth less");
  const conditional = valuePick(
    state,
    { ...base, conditional: true },
    { expectedSlots: { TOR: 5 } },
  );
  assert.equal(conditional.value, Math.round(caller.value * 0.5));
  const second = valuePick(
    state,
    { id: "y", year: 2027, round: 2, originalTeamId: "TOR" },
    { expectedSlots: { TOR: 5 } },
  );
  assert.ok(second.value < caller.value, "second worth less than first");
  // Payroll proxy is labelled when no caller slot is supplied.
  const proxy = valuePick(state, base);
  assert.equal(proxy.slotSource, "payroll-proxy");
});
