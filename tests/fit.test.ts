import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27, LEAGUE_2026_27_SNAPSHOT_META } from "../src/data/2026-27.ts";
import {
  FIT_COMPONENT_WEIGHTS,
  GENERATION_WEIGHTS,
  fitBreakdownFor,
  fitScore,
  generateTrades,
  teamSignals,
} from "../src/generate.ts";
import type { LeagueState, Player } from "../src/types.ts";
import {
  AGE_CURVE_CONSTANTS,
  ageCurveRelativeFactor,
  evaluateTrade,
  valuePlayer,
} from "../src/value.ts";
import { SEASON_2026_27 } from "../src/constants.ts";

const state = leagueSnapshot2026_27();
const player = (teamId: string, id: string): Player =>
  state.teams.find((t) => t.id === teamId)!.players.find((p) => p.id === id)!;

test("snapshot fit coverage: 415 of 434 with facts, gaps named, standings all 30", () => {
  const all = state.teams.flatMap((t) => t.players);
  assert.equal(all.length, 434);
  const withFit = all.filter((p) => p.fit);
  assert.equal(withFit.length, 415);
  assert.equal(withFit.filter((p) => p.fit!.usageRate !== undefined).length, 415);
  assert.equal(withFit.filter((p) => p.fit!.age !== undefined).length, 415);
  assert.equal(withFit.filter((p) => p.fit!.position).length, 415);
  // Gaps are players with no stat row (not yet played), named in metadata.
  assert.match(String(LEAGUE_2026_27_SNAPSHOT_META.coverage.fit), /415 of 434/);
  assert.match(LEAGUE_2026_27_SNAPSHOT_META.notes.join("\n"), /Jimmy Butler \(GSW\)/);
  assert.match(LEAGUE_2026_27_SNAPSHOT_META.notes.join("\n"), /Karl-Anthony Towns.*extension \(agreed Dec 24, official Dec 25/);
  // Spot checks against published tables (Dec 24, 2026).
  // DeRozan was waived by Denver Dec 28, 2026 and is no longer in the
  // snapshot; Klay Thompson carries the same 21.5% usage spot check.
  const klay = player("MIA", "klay-thompson");
  assert.deepEqual(
    {
      position: klay.fit!.position,
      age: klay.fit!.age,
      games: klay.fit!.games,
      minutesPerGame: klay.fit!.minutesPerGame,
      usageRate: klay.fit!.usageRate,
      pointsPerGame: klay.fit!.pointsPerGame,
    },
    { position: "SF", age: 36, games: 29, minutesPerGame: 24.8, usageRate: 21.5, pointsPerGame: 14.2 },
  );
  const barnes = player("TOR", "scottie-barnes");
  assert.equal(barnes.fit!.age, 25);
  assert.equal(barnes.fit!.usageRate, 33.6);
  for (const team of state.teams) {
    assert.ok(team.standings, `${team.id} standings`);
    assert.ok(team.standings!.wins + team.standings!.losses >= 28);
  }
  const tor = state.teams.find((t) => t.id === "TOR")!;
  assert.deepEqual(
    { wins: tor.standings!.wins, losses: tor.standings!.losses, rank: tor.standings!.conferenceRank },
    { wins: 14, losses: 19, rank: 11 },
  );
});

test("teamSignals: direction, fit signals, standings-refined archetypes", () => {
  const tor = teamSignals(state, "TOR");
  assert.equal(tor.direction, "play-in"); // 14-19
  assert.equal(tor.standings!.winPct, 0.424);
  assert.ok(tor.fitSignals.modelled >= 12);
  // Kawhi's 37.4% usage in 2 games is excluded from concentration
  // (5+ games filter): top two are Barnes + Barrett.
  assert.equal(tor.fitSignals.topUsage[0]!.playerId, "scottie-barnes");
  assert.ok(tor.fitSignals.usageTopTwo < 65, `topTwo ${tor.fitSignals.usageTopTwo}`);
  const bos = teamSignals(state, "BOS");
  assert.equal(bos.direction, "contender"); // 25-8
  const sac = teamSignals(state, "SAC");
  assert.equal(sac.direction, "rebuild"); // 4-27
  assert.ok(sac.sellerScore > bos.sellerScore);
  assert.ok(bos.buyerScore > sac.buyerScore);
});

test("fit scoring: Klay Thompson usage overlap penalizes concentrated destinations", () => {
  const klay = player("MIA", "klay-thompson");
  const fitTo = (teamId: string) =>
    fitBreakdownFor(state, klay, teamId, teamSignals(state, teamId));
  const lal = fitTo("LAL"); // top-two usage 68.6%
  const mem = fitTo("MEM"); // top-two usage 56.7%, thin SF rotation
  const tor = fitTo("TOR"); // Barnes+Barrett concentration, crowded SF
  assert.ok(lal.usageOverlap < mem.usageOverlap, `${lal.usageOverlap} vs ${mem.usageOverlap}`);
  assert.ok(fitScore(mem) > fitScore(lal));
  assert.ok(fitScore(mem) > fitScore(tor));
  assert.match(lal.detail.join("\n"), /usage-overlap penalty/);
  // Age window: 36 fits a contender better than a rebuild.
  assert.ok(fitTo("BOS").ageWindow > fitTo("SAC").ageWindow);
  // Weights published and sum to 1.
  const sum =
    FIT_COMPONENT_WEIGHTS.usageOverlap +
    FIT_COMPONENT_WEIGHTS.minutesRole +
    FIT_COMPONENT_WEIGHTS.ageWindow;
  assert.ok(Math.abs(sum - 1) < 1e-9);
  const plausibilitySum = Object.values(GENERATION_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(plausibilitySum - 1) < 1e-9);
});

test("fit scoring: neutral sub-scores without fit data", () => {
  const bare: LeagueState = {
    constants: SEASON_2026_27,
    date: "2026-12-24",
    teams: [
      {
        id: "AAA",
        payroll: 180_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "p1", name: "P One", salary: 20_000_000 }],
      },
      {
        id: "BBB",
        payroll: 170_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "p2", name: "P Two", salary: 18_000_000 }],
      },
    ],
  };
  const fb = fitBreakdownFor(bare, bare.teams[0]!.players[0]!, "BBB", teamSignals(bare, "BBB"));
  assert.equal(fb.usageOverlap, 0.5);
  assert.equal(fb.minutesRole, 0.5);
  assert.equal(fb.ageWindow, 0.5);
  assert.equal(teamSignals(bare, "AAA").direction, "unknown");
});

test("age curve: default valuation age-scaled, caller values only on opt-in", () => {
  assert.equal(AGE_CURVE_CONSTANTS.peakAge, 27);
  // Relative factors: growth toward peak, decline after.
  assert.ok(ageCurveRelativeFactor(23, 2) > 1);
  assert.ok(ageCurveRelativeFactor(34, 2) < 1);
  assert.equal(ageCurveRelativeFactor(30, 0), 1);

  const barnes = player("TOR", "scottie-barnes"); // 25, 4 years
  const fallback = valuePlayer(barnes);
  assert.equal(fallback.ageCurve?.applied, true);
  assert.ok(fallback.surplus > 0, fallback.detail);
  // Age curve off: production-model surplus remains (0.12.0) but is
  // smaller; the salary-as-value default with age curve off is zero.
  assert.ok(
    valuePlayer(barnes, { ageCurve: false }).surplus < fallback.surplus,
  );
  assert.equal(
    valuePlayer(barnes, { defaultSurplusModel: false, ageCurve: false }).surplus,
    0,
  );

  // Caller value: no age adjustment by default (already prices age).
  const caller = valuePlayer(barnes, {
    values: { "scottie-barnes": { valueDollars: 60_000_000 } },
    availabilityDiscount: false,
  });
  assert.equal(caller.ageCurve?.applied, false);
  const callerOptIn = valuePlayer(barnes, {
    values: { "scottie-barnes": { valueDollars: 60_000_000 } },
    availabilityDiscount: false,
    ageCurve: { applyToCallerValues: true },
  });
  assert.equal(callerOptIn.ageCurve?.applied, true);
  // Age growth (25 -> peak) beats the flat 0.95 decay for Barnes.
  assert.ok(callerOptIn.surplus > caller.surplus, callerOptIn.detail);

  // Old player on a multi-year deal: default surplus goes negative.
  const kawhi = player("TOR", "kawhi-leonard"); // 35, 3 years
  const kawhiFallback = valuePlayer(kawhi, { availabilityDiscount: false });
  assert.ok(kawhiFallback.surplus < 0, kawhiFallback.detail);
});

test("evaluate fit summary: usage/minutes/position depth, descriptive", () => {
  const evaluation = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "MIA", outgoingPlayerIds: ["klay-thompson"] },
    ],
  });
  const tor = evaluation.teams.find((t) => t.teamId === "TOR")!;
  assert.equal(tor.fit.usageIn, 21.5);
  assert.equal(tor.fit.usageOut, 26.6);
  assert.equal(tor.fit.netUsage, -5.1);
  assert.ok(tor.fit.notes.some((n) => n.includes("usage 21.5")));
  assert.ok(evaluation.explanation.some((line) => line.startsWith("Fit: TOR")));
});

test("generation: fit component in plausibility, rationale cites fit facts", () => {
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 5 });
  assert.ok(feed.trades.length > 0);
  for (const trade of feed.trades) {
    assert.ok(trade.plausibility.components.fit >= 0);
    assert.ok(trade.plausibility.fitBreakdown.detail.length >= 3);
    assert.ok(trade.headline.fit, "headline fit facts present");
  }
  assert.match(feed.trades[0]!.rationale.join("\n"), /Fit facts/);
  assert.match(feed.diagnostics.signalsUsed.join("\n"), /basketball fit/);
  assert.match(feed.diagnostics.signalsUsed.join("\n"), /standings/);
  assert.doesNotMatch(feed.diagnostics.missingSignals.join("\n"), /positions \/ roster need/);
  assert.match(feed.diagnostics.missingSignals.join("\n"), /relationships/);
  assert.match(feed.diagnostics.missingSignals.join("\n"), /ownership/);
});

test("generation: Klay Thompson focus feed ranks by fit-aware plausibility", () => {
  const feed = generateTrades(state, { focusPlayerId: "klay-thompson", maxResults: 5 });
  assert.ok(feed.trades.length > 0);
  for (const trade of feed.trades) {
    assert.equal(trade.headline.playerId, "klay-thompson");
    assert.equal(trade.headline.fit?.age, 36);
  }
  // Memphis (thin SF rotation, moderate usage concentration) tops the
  // fit ranking; Toronto/Lakers-style concentration is penalized in
  // the breakdown even where packages are legal.
  assert.equal(feed.trades[0]!.partnerTeamId, "MEM");
});
