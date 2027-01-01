import assert from "node:assert/strict";
import test from "node:test";
import {
  bestFive,
  evaluateTrade,
  generateTrades,
  leagueSnapshot2026_27,
  lineupFit,
  playerRoles,
} from "../src/index.ts";

const state = leagueSnapshot2026_27();
const toronto = state.teams.find((t) => t.id === "TOR")!;
const player = (id: string) =>
  state.teams.flatMap((t) => t.players).find((p) => p.id === id)!;

const scootTrade = {
  sides: [
    { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
    {
      teamId: "POR",
      outgoingPlayerIds: ["scoot-henderson", "robert-williams-iii"],
    },
  ],
};

test("lineup: Scoot fills Toronto's guard-primary-creator gap", () => {
  const result = lineupFit(state, scootTrade);
  const tor = result.teams.find((t) => t.teamId === "TOR")!;
  assert.ok(tor.complementarity > 0, tor.detail.join("\n"));
  assert.ok(
    tor.detail.some((d) => /guard primary creator/.test(d)),
    tor.detail.join("\n"),
  );
  // Quickley is a secondary creator/spacer, not the primary: he
  // re-slots off the ball next to Scoot.
  const quickley = playerRoles(player("immanuel-quickley"));
  assert.ok(!quickley.credibleRoles.includes("primary-creator"));
  assert.ok(quickley.credibleRoles.includes("spacer"));
  const scoot = playerRoles(player("scoot-henderson"));
  assert.ok(scoot.credibleRoles.includes("primary-creator"));
});

test("lineup: redundancy is measured against the remaining roster", () => {
  // Barrett duplicates Barnes (connector/secondary scorer shape) on
  // Toronto's remaining roster; Scoot's only overlap is a sliver of
  // secondary creation (0.04 after the Dec 31, 2026 fit refresh).
  const result = lineupFit(state, scootTrade);
  const tor = result.teams.find((t) => t.teamId === "TOR")!;
  assert.ok(tor.redundancy <= 0.05, tor.detail.join("\n"));
  const por = result.teams.find((t) => t.teamId === "POR")!;
  assert.ok(por.redundancy > 0, por.detail.join("\n"));
});

test("lineup: CMB already starts; Poeltl move keeps him in the five", () => {
  const result = lineupFit(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl"] },
      {
        teamId: "POR",
        outgoingPlayerIds: ["scoot-henderson", "robert-williams-iii"],
      },
    ],
  });
  const tor = result.teams.find((t) => t.teamId === "TOR")!;
  // Dec 31, 2026 fit refresh: CMB is already in Toronto's best five
  // alongside Poeltl, so moving Poeltl needs no minutes unlock for
  // him — he simply stays in the five.
  assert.ok(tor.before.playerIds.includes("collin-murray-boyles"));
  assert.ok(tor.after.playerIds.includes("collin-murray-boyles"));
});

test("lineup: Barnes versatility raises coverage vs single-role peer", () => {
  const barnes = playerRoles(player("scottie-barnes"));
  // Connector, secondary creator, switchable big, point-of-attack
  // defence (Herman's list) plus primary creator.
  for (const role of [
    "connector",
    "secondary-creator",
    "switchable-big",
    "point-of-attack-defence",
  ] as const) {
    assert.ok(barnes.credibleRoles.includes(role), barnes.detail);
  }
  assert.ok(barnes.versatility >= 4, barnes.detail);
  // Same five with Barnes swapped for a single-role player of similar
  // minutes (Battle: spacer only) covers strictly less.
  const withBarnes = bestFive(toronto.players);
  const withoutBarnes = bestFive(
    toronto.players.filter((p) => p.id !== "scottie-barnes"),
  );
  assert.ok(withBarnes.playerIds.includes("scottie-barnes"));
  assert.ok(
    withBarnes.score > withoutBarnes.score,
    `${withBarnes.score} vs ${withoutBarnes.score}`,
  );
  assert.ok(withBarnes.versatilityCredit > 0);
  assert.ok(
    withBarnes.detail.some((d) => /Versatility credit/.test(d)),
    withBarnes.detail.join("\n"),
  );
});

test("lineup: evaluateTrade embeds lineup fit with best five after", () => {
  const evaluation = evaluateTrade(state, scootTrade);
  assert.equal(evaluation.legal, true);
  const tor = evaluation.lineup.teams.find((t) => t.teamId === "TOR")!;
  assert.equal(tor.after.playerNames.length, 5);
  assert.ok(
    evaluation.explanation.some((l) => l.startsWith("Lineup:")),
  );
  assert.match(evaluation.lineup.disclaimer, /labelled heuristic/);
});

test("generation: Scoot deal surfaces mid-pack, Hunter still leads", () => {
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  assert.equal(feed.trades[0]?.headline.playerId, "deandre-hunter");
  const scootIndex = feed.trades.findIndex(
    (t) =>
      t.trade.sides.some((s) => s.outgoingPlayerIds.includes("rj-barrett")) &&
      t.trade.sides.some((s) =>
        s.outgoingPlayerIds.includes("scoot-henderson"),
      ) &&
      t.trade.sides.some((s) =>
        s.outgoingPlayerIds.includes("toumani-camara"),
      ),
  );
  // Dec 31, 2026 fit refresh repriced the package: Scoot now
  // surfaces with Camara instead of Williams, still mid-pack.
  assert.ok(scootIndex >= 0, "Scoot+Camara for Barrett in Toronto feed");
  // Mid-pack: neither top-5 nor bottom-5 of the feed.
  assert.ok(scootIndex >= 5, `Scoot rank ${scootIndex + 1}`);
  assert.ok(
    scootIndex < feed.trades.length - 5,
    `Scoot rank ${scootIndex + 1} of ${feed.trades.length}`,
  );
  const deal = feed.trades[scootIndex]!;
  assert.ok(deal.plausibility.components.lineup > 0.5);
  assert.ok(
    deal.rationale.some((l) => /guard primary creator/.test(l)),
    deal.rationale.join("\n"),
  );
});
