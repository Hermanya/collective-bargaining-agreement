import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import {
  canonicalTradeKey,
  generateTrades,
  playerMovementKey,
  teamSignals,
} from "../src/generate.ts";
import { validateTrade } from "../src/validate.ts";

const state = leagueSnapshot2026_27();

test("generateTrades Toronto feed: legal, ranked, rationalised, disclaimer", () => {
  const result = generateTrades(state, { focusTeamId: "TOR", maxResults: 5 });
  assert.ok(result.trades.length > 0, "expected generated trades");
  assert.equal(result.focus.teamId, "TOR");
  assert.match(result.diagnostics.disclaimer, /not reporting/);
  assert.ok(result.diagnostics.signalsUsed.length > 0);
  assert.ok(result.diagnostics.missingSignals.length > 0);
  assert.ok(result.focusSignals);
  assert.equal(result.focusSignals!.hardCap, "first");
  assert.equal(result.focusSignals!.hardCapRoom, 963_598);

  let previous = Number.POSITIVE_INFINITY;
  const perPartner = new Map<string, number>();
  for (const trade of result.trades) {
    // Every generated package re-validates legal independently.
    assert.equal(validateTrade(state, trade.trade).legal, true);
    assert.equal(trade.validation.legal, true);
    assert.ok(trade.rationale.length >= 3, "rationale lines present");
    assert.ok(trade.plausibility.score <= previous, "ranked by plausibility");
    previous = trade.plausibility.score;
    const { components, weights } = trade.plausibility;
    const expected =
      Math.round(
        1000 *
          trade.plausibility.archetypeFactor *
          (trade.plausibility.blockedBonus +
            weights.fairness * components.fairness +
            weights.pressureFit * components.pressureFit +
            weights.movability * components.movability +
            weights.fit * components.fit +
            weights.lineup * components.lineup +
            weights.simplicity * components.simplicity),
      ) / 10;
    assert.equal(trade.plausibility.score, expected);
    perPartner.set(trade.partnerTeamId, (perPartner.get(trade.partnerTeamId) ?? 0) + 1);
    // Star protection: Kawhi/Barnes never move in the Toronto feed.
    const moved = trade.trade.sides.flatMap((s) => s.outgoingPlayerIds);
    assert.ok(!moved.includes("kawhi-leonard"));
    assert.ok(!moved.includes("scottie-barnes"));
  }
  for (const count of perPartner.values()) assert.ok(count <= 2, "partner diversity cap");
});

test("generateTrades is deterministic", () => {
  const options = { focusTeamId: "TOR", maxResults: 5, maxSearchNodes: 8000 };
  const a = generateTrades(state, options);
  const b = generateTrades(state, options);
  assert.deepEqual(
    a.trades.map((t) => [t.plausibility.score, t.headline.playerId, t.partnerTeamId]),
    b.trades.map((t) => [t.plausibility.score, t.headline.playerId, t.partnerTeamId]),
  );
  assert.equal(a.diagnostics.nodesVisited, b.diagnostics.nodesVisited);
});

test("generateTrades focus player: Davis packages, headline always Davis", () => {
  const result = generateTrades(state, {
    focusPlayerId: "anthony-davis",
    maxResults: 5,
  });
  assert.ok(result.trades.length > 0);
  for (const trade of result.trades) {
    assert.equal(trade.headline.playerId, "anthony-davis");
    assert.equal(trade.headline.fromTeamId, "GSW"); // Davis traded Dec 31, 2026
    // 0.26.0: sign-and-trade shapes validate on the projected
    // next-season state, not the current snapshot.
    if (trade.kind !== "sign-and-trade") {
      assert.equal(validateTrade(state, trade.trade).legal, true);
    }
  }
});

test("generateTrades focus team + player: Davis to Toronto construction", () => {
  const result = generateTrades(state, {
    focusTeamId: "TOR",
    focusPlayerId: "anthony-davis",
    maxResults: 3,
  });
  assert.ok(result.trades.length > 0);
  const top = result.trades[0]!;
  assert.equal(top.headline.playerId, "anthony-davis");
  assert.equal(top.headline.toTeamId, "TOR");
  assert.equal(validateTrade(state, top.trade).legal, true);
  assert.ok(top.rationale.some((line) => line.includes("$963,598")));
});

test("generateTrades rejects missing/unknown focus", () => {
  assert.throws(() => generateTrades(state, {}), /focusTeamId and\/or focusPlayerId/);
  assert.throws(
    () => generateTrades(state, { focusTeamId: "XXX" }),
    /Unknown focus team/,
  );
  assert.throws(
    () => generateTrades(state, { focusPlayerId: "nobody" }),
    /Unknown focus player/,
  );
});

test("teamSignals: Washington concentration, Charlotte buyer inventory", () => {
  const was = teamSignals(state, "WAS");
  assert.ok(was.topTwoSalaryShare > 0.35 && was.topTwoSalaryShare < 0.45, "Young + Green concentration post-Davis trade");
  assert.equal(was.heldFirstRoundPicks, 9); // + unprotected GSW 2032 first
  const cha = teamSignals(state, "CHA");
  // 0.11.0 standings refinement: Charlotte's pick/absorption inventory
  // is buyer-grade; at 14-18 (10th East, Dec 30, 2026) the record now
  // reads play-in rather than rebuild.
  assert.ok(cha.buyerScore > 0.7, `CHA buyerScore ${cha.buyerScore}`);
  assert.equal(cha.direction, "play-in");
  assert.ok(cha.largestTradeException > 40_000_000);
  assert.throws(() => teamSignals(state, "XXX"), /Unknown team/);
});

test("canonicalTradeKey is seed-direction and order independent (0.12.2)", () => {
  const a = {
    sides: [
      { teamId: "SAC", outgoingPlayerIds: ["deandre-hunter"] },
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
    ],
    playerDestinations: { "deandre-hunter": "TOR", "rj-barrett": "SAC" },
  };
  const b = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "SAC", outgoingPlayerIds: ["deandre-hunter"] },
    ],
    playerDestinations: { "rj-barrett": "SAC", "deandre-hunter": "TOR" },
  };
  assert.equal(canonicalTradeKey(a), canonicalTradeKey(b));
  // A throw-in pick makes a distinct canonical deal but the same
  // player-movement deal — the Hunter/Barrett duplicate Herman spotted.
  const withPick = {
    ...a,
    pickMovements: [{ pickId: "sac-2030-r2-1", fromTeamId: "SAC", toTeamId: "TOR" }],
  };
  assert.notEqual(canonicalTradeKey(a), canonicalTradeKey(withPick));
  assert.equal(playerMovementKey(a), playerMovementKey(withPick));
  const withCash = {
    sides: [
      { teamId: "SAC", outgoingPlayerIds: ["deandre-hunter"], cashOut: 1_000_000 },
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"], waivedCount: 1 },
    ],
    playerDestinations: a.playerDestinations,
  };
  assert.notEqual(canonicalTradeKey(a), canonicalTradeKey(withCash));
  assert.equal(playerMovementKey(a), playerMovementKey(withCash));
});

test("Toronto feed has no duplicate deals; Hunter/Barrett appears once (0.12.2)", () => {
  const result = generateTrades(state, { focusTeamId: "TOR", maxResults: 10 });
  const canonical = result.trades.map((t) => canonicalTradeKey(t.trade));
  const movements = result.trades.map((t) => playerMovementKey(t.trade));
  assert.equal(new Set(canonical).size, canonical.length, "canonical duplicates");
  assert.equal(new Set(movements).size, movements.length, "player-movement duplicates");
  // 0.16.0: Barrett's unlikely-bonus apron relief makes Hunter +
  // minimum-filler variants legal, so Hunter can appear with distinct
  // fillers (Cardwell / Plowden) — distinct player movements, asserted
  // duplicate-free above, not duplicate deals.
  const hunter = result.trades.filter((t) =>
    t.trade.sides.some((s) => s.outgoingPlayerIds.includes("deandre-hunter")),
  );
  assert.ok(hunter.length >= 1, "Hunter deal missing from Toronto feed");
});

test("all 30 team feeds are duplicate-free (0.12.2)", () => {
  for (const team of state.teams) {
    const result = generateTrades(state, {
      focusTeamId: team.id,
      maxResults: 6,
      maxSearchNodes: 8000,
    });
    const movements = result.trades.map((t) => playerMovementKey(t.trade));
    assert.equal(
      new Set(movements).size,
      movements.length,
      `${team.id} feed has duplicate player-movement deals`,
    );
  }
});

test("consolidation: Barrett as ballast surfaces star-tier routes (0.13.0)", () => {
  const result = generateTrades(state, { focusPlayerId: "rj-barrett", maxResults: 8 });
  assert.ok(result.diagnostics.consolidationSeeds > 0, "consolidation seeds constructed");
  assert.ok(
    result.diagnostics.consolidationSeedsWithCompletions > 0,
    "consolidation seeds completed",
  );
  const consolidation = result.trades.filter((t) => t.kind === "consolidation");
  assert.ok(consolidation.length > 0, "Barrett feed includes consolidation routes");
  for (const trade of consolidation) {
    assert.ok(trade.consolidation, "anatomy block present");
    assert.deepEqual(trade.consolidation!.ballastPlayerIds, ["rj-barrett"]);
    assert.ok(
      trade.consolidation!.pickIds.length >= 1,
      "at least one held first seeded (ballast alone is a swap)",
    );
    assert.equal(trade.headline.playerId, trade.consolidation!.targetPlayerId);
    assert.ok(trade.headline.salary >= 25_000_000, "star-tier target");
    assert.equal(validateTrade(state, trade.trade).legal, true);
    // Best young rotation player is not completion filler.
    const torSide = trade.trade.sides.find((s) => s.teamId === "TOR")!;
    assert.ok(
      !torSide.outgoingPlayerIds.includes("collin-murray-boyles"),
      "Murray-Boyles not attached as filler",
    );
    assert.ok(
      trade.rationale.some((line) => line.startsWith("Consolidation:")),
      "rationale labels the consolidation",
    );
  }
  // No theft at the top of the feed.
  assert.notEqual(result.trades[0]!.value.fairness.label, "theft");
});

test("consolidation can be disabled and Toronto feed gains routes (0.13.0)", () => {
  const off = generateTrades(state, {
    focusPlayerId: "rj-barrett",
    maxResults: 8,
    consolidation: false,
  });
  assert.equal(off.diagnostics.consolidationSeeds, 0);
  assert.ok(off.trades.every((t) => t.kind !== "consolidation"));

  // Dec 31, 2026 snapshot: the first consolidation package (Garland)
  // sits at #16 in Toronto's feed, outside the old top-10 window.
  const toronto = generateTrades(state, { focusTeamId: "TOR", maxResults: 20 });
  assert.ok(toronto.diagnostics.consolidationSeeds > 0);
  assert.ok(
    toronto.trades.some((t) => t.kind === "consolidation"),
    "Toronto team feed includes a consolidation package",
  );
  const movements = toronto.trades.map((t) => playerMovementKey(t.trade));
  assert.equal(new Set(movements).size, movements.length, "dedup holds with consolidation");
});

test("salary dump: Poeltl escape into exception absorption (0.14.0)", () => {
  const result = generateTrades(state, { focusPlayerId: "jakob-poeltl", maxResults: 12 });
  assert.ok(result.diagnostics.salaryDumpSeeds > 0);
  assert.ok(result.diagnostics.salaryDumpSeedsWithCompletions > 0);
  // 0.25.0: the pure absorption route supersedes the salary-dump
  // duplicate for the same headline+partner (Poeltl into MEM's
  // $28,872,920 Jaren Jackson Jr. exception, expiring 2027-02-03).
  const absorptions = result.trades.filter((t) => t.kind === "absorption");
  assert.ok(absorptions.length > 0, "Poeltl feed includes absorption routes");
  for (const trade of absorptions) {
    assert.ok(trade.absorption);
    assert.equal(trade.absorption!.senderTeamId, "TOR");
    assert.ok(
      trade.absorption!.compensationPickIds.some((id) => id.includes("-r1-")) ||
        (trade.trade.pickMovements ?? []).some(
          (m) => m.createdRight && m.createdRight.round === 1,
        ),
      "four-year escape costs a first or first-round right, not only seconds",
    );
    assert.equal(validateTrade(state, trade.trade).legal, true);
  }
  const dumps = result.trades.filter((t) => t.kind === "salary-dump");
  for (const trade of dumps) {
    assert.ok(trade.salaryDump);
    assert.equal(trade.salaryDump!.dumpPlayerId, "jakob-poeltl");
    assert.ok(trade.salaryDump!.pickIds.length >= 1, "pick compensation attached");
    assert.ok(
      trade.salaryDump!.pickIds.some((id) => id.includes("-r1-")),
      "four-year escape costs a first, not only seconds",
    );
    assert.equal(validateTrade(state, trade.trade).legal, true);
    assert.ok(trade.rationale.some((line) => line.startsWith("Salary dump:")));
  }
  const off = generateTrades(state, {
    focusPlayerId: "jakob-poeltl",
    maxResults: 6,
    salaryDump: false,
  });
  assert.equal(off.diagnostics.salaryDumpSeeds, 0);
  assert.ok(off.trades.every((t) => t.kind !== "salary-dump"));
});
