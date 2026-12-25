import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import {
  cornerstonePlayerIds,
  generateTrades,
  scoringLeader,
  teamSignals,
} from "../src/generate.ts";
import {
  DEFAULT_SURPLUS_CONSTANTS,
  defaultSurplusProfile,
  evaluateTrade,
  isUnpricedYouth,
  valuePlayer,
} from "../src/value.ts";

/**
 * Common-sense regression suite (0.12.0). Origin: Dec 24, 2026, the
 * Toronto feed's #1 trade was RJ Barrett for Cameron Boozer + Ty
 * Jerome — a 19-year-old rookie-scale cornerstone plus Memphis's
 * leading scorer for an expiring midrange wing — labelled "even"
 * under salary-as-value and suggested as salary filler because
 * neither is a top-two salary. Herman: "UI is very useful for
 * debugging, but use common sense too." Also: Gradey Dick (23, 15 mpg,
 * expiring rookie deal) was still shopped as full of potential.
 */

const state = leagueSnapshot2026_27();
const player = (teamId: string, playerId: string) =>
  state.teams.find((t) => t.id === teamId)!.players.find((p) => p.id === playerId)!;

test("regression: Barrett for Boozer + Jerome is theft, not even", () => {
  const evaluation = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "MEM", outgoingPlayerIds: ["cameron-boozer", "ty-jerome"] },
    ],
  });
  assert.equal(evaluation.legal, true);
  assert.equal(evaluation.fairness.label, "theft", evaluation.fairness.summary);
  assert.ok(evaluation.imbalanceDollars > 20_000_000);
  assert.equal(evaluation.fairness.winnerTeamId, "TOR");
  // The old default called it even; opting out reproduces that, which
  // is exactly why the default changed.
  const oldDefault = evaluateTrade(
    state,
    {
      sides: [
        { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
        { teamId: "MEM", outgoingPlayerIds: ["cameron-boozer", "ty-jerome"] },
      ],
    },
    { defaultSurplusModel: false },
  );
  assert.equal(oldDefault.fairness.label, "even");
});

test("default surplus model: cornerstone and leading scorer price as surplus", () => {
  const boozer = valuePlayer(player("MEM", "cameron-boozer"));
  assert.equal(boozer.source, "default-production");
  assert.equal(boozer.defaultSurplus?.cornerstoneProfile, true);
  // 19yo, 29.7 mpg, 25% usage on $11.8M rookie scale: gross well above
  // salary, large youth premium, multi-year surplus in the tens of $M.
  assert.ok(boozer.grossValue > boozer.salary * 1.4, boozer.detail);
  assert.ok((boozer.defaultSurplus?.potentialPremium ?? 0) > 10_000_000);
  assert.ok(boozer.surplus > 25_000_000, boozer.detail);

  const jerome = valuePlayer(player("MEM", "ty-jerome"));
  assert.equal(jerome.source, "default-production");
  // Memphis's leading scorer (21.9 ppg) on $9.2M: bargain surplus.
  assert.ok(jerome.surplus > 15_000_000, jerome.detail);
  assert.equal(scoringLeader(state.teams.find((t) => t.id === "MEM")!)?.id, "ty-jerome");

  const barrett = valuePlayer(player("TOR", "rj-barrett"));
  // Expiring 19.3 ppg at 52.1% TS on $29.6M prices near his salary:
  // the model does not invent a bargain or a dump either way.
  assert.ok(Math.abs(barrett.surplus) < 5_000_000, barrett.detail);
});

test("potential decay: Dick priced as what he is now, not draft-night potential", () => {
  const dick = player("LAC", "gradey-dick");
  // Snapshot line: 23, 15 mpg, 17.8% usage, 6.2 ppg, expiring rookie
  // deal, extension-eligible.
  const valued = valuePlayer(dick);
  assert.equal(valued.source, "default-production");
  assert.ok(valued.grossValue < dick.salary, valued.detail);
  assert.ok(valued.surplus < 0, valued.detail);
  // Premium has decayed to a rounding error: age 23, bench role,
  // one year of control.
  assert.ok((valued.defaultSurplus?.potentialPremium ?? 0) < 500_000);
  assert.equal(valued.defaultSurplus?.cornerstoneProfile, false);
  // Same age with a starter's role keeps a real premium: decay is
  // evidence-based, not an age cliff alone.
  const starterDick = {
    ...dick,
    fit: { ...dick.fit, minutesPerGame: 30, usageRate: 24, pointsPerGame: 16 },
    contract: { yearsRemaining: 3, freeAgencyYear: 2029 },
  };
  const starterProfile = defaultSurplusProfile(starterDick)!;
  assert.ok(starterProfile.potentialPremium > 2_000_000);
  assert.ok(starterProfile.grossValue > valued.grossValue);
});

test("cornerstone + scoring-leader protection in generation", () => {
  const mem = state.teams.find((t) => t.id === "MEM")!;
  assert.ok(cornerstonePlayerIds(mem).includes("cameron-boozer"));
  const signals = teamSignals(state, "MEM");
  assert.equal(signals.fitSignals.scoringLeader?.playerId, "ty-jerome");
  assert.ok(signals.fitSignals.cornerstonePlayerIds.includes("cameron-boozer"));

  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 6 });
  assert.ok(feed.diagnostics.protectedCornerstoneIds.includes("cameron-boozer"));
  assert.ok(feed.diagnostics.protectedScoringLeaderIds.includes("ty-jerome"));
  // Neither Boozer nor Jerome is suggested moving anywhere in the feed,
  // and the Barrett-for-Boozer+Jerome package does not top it.
  for (const trade of feed.trades) {
    const outgoing = trade.trade.sides.flatMap((s) => s.outgoingPlayerIds);
    assert.ok(!outgoing.includes("cameron-boozer"), JSON.stringify(outgoing));
    assert.ok(!outgoing.includes("ty-jerome"), JSON.stringify(outgoing));
  }
  assert.notEqual(feed.trades[0]!.partnerTeamId, "MEM");

  // Barrett destinations likewise never return Boozer/Jerome.
  const destinations = generateTrades(state, {
    focusPlayerId: "rj-barrett",
    maxResults: 5,
  });
  assert.ok(destinations.trades.length > 0);
  for (const trade of destinations.trades) {
    const outgoing = trade.trade.sides.flatMap((s) => s.outgoingPlayerIds);
    assert.ok(!outgoing.includes("cameron-boozer"));
    assert.ok(!outgoing.includes("ty-jerome"));
    assert.notEqual(trade.value.fairness.label, "theft");
  }

  // Explicit focus overrides protection: asking about Boozer directly
  // still constructs packages (labelled by fairness, not blocked).
  const boozerFeed = generateTrades(state, {
    focusPlayerId: "cameron-boozer",
    maxResults: 3,
  });
  assert.ok(boozerFeed.trades.length > 0);
  for (const trade of boozerFeed.trades) {
    assert.equal(trade.headline.playerId, "cameron-boozer");
  }
});

test("unpriced youth: lottery rookie with tiny sample is not filler", () => {
  // Kon Knueppel: 21, $10.5M rookie scale, 3 years control, 1 game.
  const knueppel = player("CHA", "kon-knueppel");
  assert.equal(isUnpricedYouth(knueppel), true);
  assert.equal(defaultSurplusProfile(knueppel), null); // too small to price
  const cha = state.teams.find((t) => t.id === "CHA")!;
  assert.ok(cornerstonePlayerIds(cha).includes("kon-knueppel"));
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 6 });
  for (const trade of feed.trades) {
    const outgoing = trade.trade.sides.flatMap((s) => s.outgoingPlayerIds);
    assert.ok(!outgoing.includes("kon-knueppel"), JSON.stringify(outgoing));
  }
});

test("default surplus constants are published and caller values win", () => {
  assert.equal(DEFAULT_SURPLUS_CONSTANTS.bargainWeight, 0.65);
  assert.equal(DEFAULT_SURPLUS_CONSTANTS.overpayWeight, 0.35);
  const boozer = player("MEM", "cameron-boozer");
  const caller = valuePlayer(boozer, {
    values: { "cameron-boozer": { valueDollars: 12_000_000 } },
    availabilityDiscount: false,
  });
  assert.equal(caller.source, "caller");
  assert.equal(caller.grossValue, 12_000_000);
  assert.equal(caller.defaultSurplus, undefined);
  // No fit facts -> labelled salary-as-value fallback.
  const bare = { id: "x", name: "X", salary: 10_000_000 };
  const bareValued = valuePlayer(bare);
  assert.equal(bareValued.source, "default-salary");
  assert.equal(bareValued.surplus, 0);
});
