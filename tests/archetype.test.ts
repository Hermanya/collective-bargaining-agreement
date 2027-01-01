import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ARCHETYPE_CONSTANTS,
  archetypeSimilarityPenalty,
  classifyArchetype,
  isClearArchetypeUpgrade,
} from "../src/archetype.ts";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { generateTrades } from "../src/generate.ts";

/**
 * Archetype regression suite (0.15.0). Origin: Dec 24, 2026,
 * consolidation proposed RJ Barrett + Quickley + a first for Brandon
 * Ingram — same archetype (SF, ~26.7% usage, ~52% TS), Ingram older
 * and no more efficient. Herman: "archetypes are important." The
 * replica trade must be penalized out of the Toronto feed top and
 * Barrett's destinations; an archetype change (Hunter for Barrett)
 * must not be.
 */

const state = leagueSnapshot2026_27();
const player = (teamId: string, playerId: string) =>
  state.teams.find((t) => t.id === teamId)!.players.find((p) => p.id === playerId)!;

test("archetype classification: known profiles", () => {
  assert.equal(classifyArchetype(player("MEM", "cameron-boozer")).archetype, "young-cornerstone");
  assert.equal(classifyArchetype(player("MIA", "klay-thompson")).archetype, "secondary-scorer");
  const bridges = classifyArchetype(player("NYK", "mikal-bridges"));
  // Dec 31, 2026 fit refresh: Bridges at 17.7% usage / 53.8% TS
  // no longer clears the 3&D efficiency bar — rotation player.
  assert.equal(bridges.archetype, "rotation-player");
  assert.ok(bridges.tags.includes("salary-tier-mismatch"), "Bridges paid above role tier");
  assert.equal(classifyArchetype(player("TOR", "rj-barrett")).archetype, "secondary-scorer");
  assert.ok(classifyArchetype(player("TOR", "rj-barrett")).tags.includes("expiring-ballast"));
  assert.equal(classifyArchetype(player("LAC", "brandon-ingram")).archetype, "secondary-scorer");
  assert.equal(classifyArchetype(player("SAC", "deandre-hunter")).archetype, "three-and-d-wing");
  assert.equal(classifyArchetype(player("TOR", "scottie-barnes")).archetype, "primary-creator");
  assert.equal(classifyArchetype(player("TOR", "jakob-poeltl")).archetype, "efficient-big");
  // Every snapshot player classifies; unmodelled only without fit facts.
  for (const team of state.teams) {
    for (const p of team.players) {
      const profile = classifyArchetype(p);
      assert.ok(profile.evidence.length > 0);
      if (!p.fit?.usageRate) assert.equal(profile.archetype, "unmodelled");
    }
  }
});

test("archetype similarity: Ingram replicates Barrett, LaVine upgrades him", () => {
  const barrett = player("TOR", "rj-barrett");
  const ingram = player("LAC", "brandon-ingram");
  const lavine = player("SAC", "zach-lavine");
  const hunter = player("SAC", "deandre-hunter");
  assert.equal(isClearArchetypeUpgrade(ingram, barrett), false);
  assert.equal(isClearArchetypeUpgrade(lavine, barrett), true);
  const replica = archetypeSimilarityPenalty(ingram, [barrett]);
  assert.equal(replica.factor, ARCHETYPE_CONSTANTS.sameArchetypeSameGroupFactor);
  assert.ok(replica.detail[0]?.includes("duplicates outgoing RJ Barrett"));
  assert.equal(archetypeSimilarityPenalty(lavine, [barrett]).factor, 1);
  // Archetype change is not penalized.
  assert.equal(archetypeSimilarityPenalty(hunter, [barrett]).factor, 1);
});

test("regression: Ingram consolidation drops out of Toronto feed top and Barrett destinations", () => {
  const toronto = generateTrades(state, { focusTeamId: "TOR", maxResults: 6 });
  assert.ok(
    !toronto.trades.some((t) => t.headline.playerId === "brandon-ingram"),
    `Ingram in Toronto top 6: ${toronto.trades.map((t) => `${t.plausibility.score} ${t.headline.playerName}`).join(", ")}`,
  );
  // Hunter-for-Barrett (archetype change) unaffected at #1, factor 1.
  assert.equal(toronto.trades[0]?.headline.playerId, "deandre-hunter");
  assert.equal(toronto.trades[0]?.plausibility.archetypeFactor, 1);

  const barrett = generateTrades(state, { focusPlayerId: "rj-barrett", maxResults: 4 });
  assert.ok(
    !barrett.trades.some((t) => t.headline.playerId === "brandon-ingram"),
    `Ingram in Barrett top 4: ${barrett.trades.map((t) => `${t.plausibility.score} ${t.headline.playerName}`).join(", ")}`,
  );
  // Wider list: Ingram still exists but carries the replica penalty.
  // 0.26.0: sign-and-trade/absorption routes widen Barrett's feed;
  // Ingram's penalized route sits below the old top-10 window.
  const wide = generateTrades(state, { focusPlayerId: "rj-barrett", maxResults: 20 });
  const ingramDeals = wide.trades.filter((t) => t.headline.playerId === "brandon-ingram");
  assert.ok(ingramDeals.length > 0, "Ingram route should exist, just penalized");
  for (const deal of ingramDeals) {
    assert.equal(deal.plausibility.archetypeFactor, ARCHETYPE_CONSTANTS.sameArchetypeSameGroupFactor);
    assert.ok(deal.rationale.some((l) => l.includes("same archetype")));
  }
});

test("archetype surfaced on generated headlines", () => {
  const toronto = generateTrades(state, { focusTeamId: "TOR", maxResults: 3 });
  for (const trade of toronto.trades) {
    assert.ok(trade.headline.archetype.archetype);
    assert.ok(trade.rationale.some((l) => l.startsWith("Archetype:")));
  }
});
