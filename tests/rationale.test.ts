import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateTrade,
  generateTrades,
  leagueSnapshot2026_27,
  tradeRationale,
} from "../src/index.ts";

const state = leagueSnapshot2026_27();

const hunterTrade = {
  sides: [
    {
      teamId: "SAC",
      outgoingPlayerIds: ["deandre-hunter", "dylan-cardwell"],
    },
    { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
  ],
};

const scootTrade = {
  sides: [
    { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
    {
      teamId: "POR",
      outgoingPlayerIds: ["scoot-henderson", "robert-williams-iii"],
    },
  ],
};

test("rationale: Hunter deal is usage-for-fit maximizing Kawhi/Barnes; Sacramento absorbs", () => {
  const r = tradeRationale(state, hunterTrade);
  const tor = r.teams.find((t) => t.teamId === "TOR")!;
  const sac = r.teams.find((t) => t.teamId === "SAC")!;
  // Toronto: lower-usage 3&D in, possessions given back to the stars.
  assert.match(tor.problemSolved, /trades usage for fit/);
  assert.match(tor.problemSolved, /27\.5% usage, 53\.5% TS/);
  assert.match(tor.problemSolved, /17\.3% usage, 57\.4% TS/);
  assert.match(tor.problemSolved, /possessions given back/);
  assert.match(tor.problemSolved, /Kawhi Leonard/);
  assert.match(tor.problemSolved, /Scottie Barnes/);
  assert.match(tor.maximizes ?? "", /Kawhi Leonard/);
  assert.ok(tor.usageDelta < 0, `usageDelta ${tor.usageDelta}`);
  // Dec 31, 2026 fit refresh: best-five spacer coverage is flat
  // (Hunter 57.4% TS); the usage give-back is the binding gain.
  assert.ok(tor.spacerDelta >= 0, `spacerDelta ${tor.spacerDelta}`);
  // Sacramento: rebuild possession absorption with an expiring exit.
  assert.equal(sac.direction, "rebuild");
  assert.match(sac.problemSolved, /absorbs possessions/);
  assert.match(sac.problemSolved, /flip candidate or clean books/);
  // Why-not deduped (0.20.1): expiring re-sign already in the
  // problems-created ledger, so why-not must add distinct info.
  assert.doesNotMatch(r.whyNot, /rental it must re-sign/);
  assert.ok(r.whyNot.length > 20);
  // No fact twice: stars named once in lines, no Maximizes repeat.
  const joined = r.lines.join("\n");
  assert.doesNotMatch(joined, /Maximizes:/);
  assert.equal(joined.match(/Kawhi Leonard/g)?.length, 1, joined);
  // No template filler from the old rationale.
  assert.doesNotMatch(r.lines.join("\n"), /deadline currency/);
  assert.doesNotMatch(r.lines.join("\n"), /starter minutes are crowded/);
});

test("rationale: Scoot deal fills creator slot and re-slots Quickley", () => {
  const r = tradeRationale(state, scootTrade);
  const tor = r.teams.find((t) => t.teamId === "TOR")!;
  assert.match(tor.problemSolved, /primary-creator slot/);
  assert.match(tor.problemSolved, /Immanuel Quickley/);
  assert.match(tor.problemSolved, /re-slots off the ball/);
  assert.match(tor.maximizes ?? "", /Quickley off the ball/);
});

test("rationale: evaluateTrade embeds problem-solved lines", () => {
  const e = evaluateTrade(state, hunterTrade);
  assert.equal(e.rationale.teams.length, 2);
  assert.ok(
    e.explanation.some((l) => l.startsWith("Problem solved for TOR")),
    e.explanation.join("\n"),
  );
  assert.ok(e.explanation.some((l) => l.startsWith("Why it might not:")));
});

test("rationale: generated Toronto feed carries per-team problems, rankings hold", () => {
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  assert.ok(feed.trades.length >= 10);
  for (const deal of feed.trades) {
    assert.ok(deal.problemSolved.teams.length >= 2, deal.headline.playerName);
    for (const t of deal.problemSolved.teams) {
      assert.ok(t.problemSolved.length > 40, t.problemSolved);
    }
    assert.ok(deal.problemSolved.whyNot.length > 20);
    assert.ok(
      deal.rationale[0]!.startsWith("Problem solved for "),
      deal.rationale[0],
    );
  }
  // No ranking regression: Hunter leads, Scoot mid-pack.
  assert.equal(feed.trades[0]!.headline.playerId, "deandre-hunter");
  const scootIdx = feed.trades.findIndex((d) =>
    JSON.stringify(d.trade).includes("scoot-henderson"),
  );
  assert.ok(scootIdx >= 5 && scootIdx <= 16, `scoot rank ${scootIdx + 1}`);
  const hunter = feed.trades[0]!;
  assert.match(hunter.problemSolved.lines.join("\n"), /Kawhi Leonard/);
  assert.match(hunter.problemSolved.lines.join("\n"), /absorbs possessions/);
});

test("ledger: Hunter creates crowding + re-sign cost, dollarized", () => {
  const r = tradeRationale(state, hunterTrade);
  const tor = r.teams.find((t) => t.teamId === "TOR")!;
  const problems = tor.problemsCreated.map((p) => p.problem);
  assert.ok(problems.includes("minutes crowding"), problems.join(","));
  assert.ok(problems.includes("expiring re-sign decision"), problems.join(","));
  for (const p of tor.problemsCreated) {
    assert.ok(p.estimatedCostMillions[0] > 0);
    assert.ok(p.estimatedCostMillions[1] >= p.estimatedCostMillions[0]);
  }
  // Usage/spacing solved is MLE-scale; ledger nets are ranges.
  assert.ok(tor.solvedValueMillions[0] >= 10);
  assert.ok(tor.netValueMillions[1] > tor.netValueMillions[0]);
  assert.match(tor.netAssessment, /Net ledger for TOR/);
  assert.match(r.lines.join("\n"), /Problems created for TOR:/);
  assert.match(r.lines.join("\n"), /\$[0-9.]+-[0-9.]+M to fix/);
});

test("ledger: Scoot creates small backcourt + RFA cost, nets positive for Toronto", () => {
  const r = tradeRationale(state, scootTrade);
  const tor = r.teams.find((t) => t.teamId === "TOR")!;
  const problems = tor.problemsCreated.map((p) => p.problem);
  assert.ok(problems.includes("small backcourt"), problems.join(","));
  assert.ok(problems.includes("RFA re-sign cost"), problems.join(","));
  // Creator hole is the scarcest problem: solved > created midpoint.
  const netMid = (tor.netValueMillions[0] + tor.netValueMillions[1]) / 2;
  assert.ok(netMid > 0, `net ${tor.netValueMillions}`);
  assert.ok(tor.solvedValueMillions[0] >= 20);
  assert.match(tor.netAssessment, /scarcer/);
});
