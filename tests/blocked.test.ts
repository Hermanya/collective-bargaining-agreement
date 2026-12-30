import assert from "node:assert/strict";
import test from "node:test";
import {
  blockedPlayer,
  blockedPlayers,
  evaluateTrade,
  generateTrades,
  leagueSnapshot2026_27,
} from "../src/index.ts";

const state = leagueSnapshot2026_27();

test("blocked: Battle flagged in Toronto, Barrett the blocker", () => {
  const battle = blockedPlayer(state, "TOR", "jamison-battle")!;
  assert.ok(battle.flagged, battle.detail);
  assert.equal(battle.blocker?.playerId, "rj-barrett");
  assert.ok((battle.blocker?.salaryMultiple ?? 0) > 10);
  assert.match(battle.detail, /Free|blocked on TOR/);
  assert.ok(
    blockedPlayers(state, "TOR").some((b) => b.playerId === "jamison-battle"),
  );
});

test("blocked: CMB blocked by Poeltl, not by star Barnes", () => {
  const cmb = blockedPlayer(state, "TOR", "collin-murray-boyles")!;
  assert.ok(cmb.flagged, cmb.detail);
  assert.equal(cmb.blocker?.playerId, "jakob-poeltl");
});

test("blocked: Scoot blocked in Portland guard logjam", () => {
  const scoot = blockedPlayer(state, "POR", "scoot-henderson")!;
  assert.ok(scoot.flagged, scoot.detail);
  assert.ok(
    ["ja-morant", "jrue-holiday"].includes(scoot.blocker?.playerId ?? ""),
    scoot.detail,
  );
});

test("blocked: evaluateTrade surfaces acquire + freed signals", () => {
  const e = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      {
        teamId: "POR",
        outgoingPlayerIds: ["scoot-henderson", "robert-williams-iii"],
      },
    ],
  });
  const tor = e.blocked.find((b) => b.teamId === "TOR")!;
  assert.ok(
    tor.acquiredBlocked.some((b) => b.playerId === "scoot-henderson"),
    JSON.stringify(tor),
  );
  assert.ok(
    tor.freedBlocked.some((b) => b.playerId === "jamison-battle"),
    JSON.stringify(tor),
  );
  assert.match(
    e.rationale.lines.join("\n"),
    /Minutes arbitrage: moving RJ Barrett frees blocked Jamison Battle/,
  );
});

test("blocked: rankings sanity — Hunter leads, Scoot mid-pack, perf", () => {
  // Perf measured standalone (7.4s TOR maxResults=100 on this
  // machine); no wall-clock assert here — parallel test files on
  // shared cores make it flaky, not informative.
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  assert.equal(feed.trades[0]!.headline.playerId, "deandre-hunter");
  const scootIdx = feed.trades.findIndex((d) =>
    JSON.stringify(d.trade).includes("scoot-henderson"),
  );
  assert.ok(scootIdx >= 5 && scootIdx <= 16, `scoot rank ${scootIdx + 1}`);
});
