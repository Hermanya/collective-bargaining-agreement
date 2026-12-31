import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import { REPLAY_SUMMARY, REPLAY_VALIDATION } from "../src/replay.ts";
import type { LeagueState, Player, TeamState, Trade } from "../src/types.ts";
import { validateTrade } from "../src/validate.ts";

/**
 * Historical replay: real completed trades reconstructed from public
 * sources in data-raw/replay/*.json (per-figure sources inside each file).
 * Every trade was legal in reality; the engine must agree, except the one
 * documented data-gap disagreement. Accuracy is partial throughout —
 * terms/salaries sourced exact, pre-trade apron payroll derived.
 */

interface ReplayFixture {
  slug: string;
  title: string;
  date: string;
  season: string;
  constants: LeagueState["constants"];
  teams: Array<Record<string, any>>;
  trade: Trade;
  accuracy: string;
  accuracyNotes: string;
  sources: unknown[];
}

const dir = new URL("../data-raw/replay/", import.meta.url).pathname;
const fixtures: ReplayFixture[] = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8")));

function toState(f: ReplayFixture): LeagueState {
  return {
    constants: f.constants,
    date: f.date,
    teams: f.teams.map((t) => ({
      id: t.id,
      payroll: t.payrollBefore,
      hardCap: t.hardCap ?? null,
      rosterCount: t.rosterCountBefore,
      players: t.players ?? [],
      ...(t.picks ? { picks: t.picks } : {}),
      ...(t.tradeExceptions?.length ? { tradeExceptions: t.tradeExceptions } : {}),
      ...(t.draftRights?.length ? { draftRights: t.draftRights } : {}),
      ...(t.twoWayPlayers?.length ? { twoWayPlayers: t.twoWayPlayers } : {}),
      ...(t.cashSentThisSeason != null
        ? { cashSentThisSeason: t.cashSentThisSeason }
        : {}),
    })),
  };
}

test("replay: fixture set matches the published validation table", () => {
  assert.equal(fixtures.length, 18);
  assert.deepEqual(
    fixtures.map((f) => f.slug).sort(),
    REPLAY_VALIDATION.map((r) => r.slug).sort(),
  );
  assert.equal(REPLAY_SUMMARY.trades, 18);
  assert.equal(REPLAY_SUMMARY.legal, 17);
  assert.equal(REPLAY_SUMMARY.illegalKnownDataGap, 1);
  for (const f of fixtures) {
    assert.equal(f.accuracy, "partial", f.slug);
    assert.ok(f.sources.length > 0, `${f.slug} carries sources`);
  }
});

for (const fixture of fixtures) {
  const entry = REPLAY_VALIDATION.find((r) => r.slug === fixture.slug)!;
  test(`replay: ${fixture.title} (${fixture.date})`, () => {
    const result = validateTrade(toState(fixture), fixture.trade);
    if (entry.verdict === "legal") {
      assert.deepEqual(
        result.violations,
        [],
        `${fixture.slug} should replay legal:\n${result.explanation.join("\n")}`,
      );
    } else {
      // The one known disagreement: Middleton/Kuzma, WAS matching short
      // $71,727 from unmodelled likely incentives in Kuzma's outgoing
      // salary. Assert exactly that violation and nothing else, so a new
      // disagreement cannot hide inside the known one.
      assert.equal(result.violations.length, 1, result.explanation.join("\n"));
      const v = result.violations[0]!;
      assert.equal(v.rule, "salary-matching");
      assert.equal(v.teamId, "WAS");
      assert.equal(v.shortfall, 71_727);
    }
  });
}

// --- Regression tests for bugs replay exposed ------------------------------

const C = SEASON_2026_27;
function team(partial: Partial<TeamState> & { id: string }): TeamState {
  return {
    payroll: 190_000_000,
    hardCap: null,
    rosterCount: 14,
    players: [],
    picks: [2027, 2028, 2029, 2030].map((year) => ({
      id: `${partial.id}-${year}-1st`,
      year,
      round: 1 as const,
    })),
    ...partial,
  };
}
function player(id: string, salary: number, extra: Partial<Player> = {}): Player {
  return { id, name: id, salary, ...extra };
}

test("replay regression: offseason roster max is 21, minimum binds in-season only", () => {
  const a = team({
    id: "A",
    rosterCount: 16,
    players: [player("a1", 5_000_000)],
  });
  const b = team({
    id: "B",
    payroll: 150_000_000,
    rosterCount: 11,
    players: [player("b1", 5_000_000)],
  });
  const trade: Trade = {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  };
  // July: 16-man roster and 11-man roster both fine.
  const july = validateTrade({ constants: C, teams: [a, b], date: "2026-07-10" }, trade);
  assert.ok(!july.violations.some((v) => v.rule === "roster-size"));
  assert.ok(!july.warnings.some((w) => w.rule === "roster-size"));
  // December: 16 is a violation, 11 draws the minimum warning.
  const dec = validateTrade({ constants: C, teams: [a, b], date: "2026-12-24" }, trade);
  assert.ok(dec.violations.some((v) => v.rule === "roster-size" && v.teamId === "A"));
  assert.ok(dec.warnings.some((w) => w.rule === "roster-size" && w.teamId === "B"));
});

test("replay regression: waivedCount makes room in a 1-for-3 deadline deal", () => {
  const a = team({ id: "A", rosterCount: 15, players: [player("a1", 15_000_000)] });
  const b = team({
    id: "B",
    payroll: 170_000_000,
    players: [player("b1", 5_000_000), player("b2", 5_000_000), player("b3", 5_000_000)],
  });
  const sides = [
    { teamId: "A", outgoingPlayerIds: ["a1"] },
    { teamId: "B", outgoingPlayerIds: ["b1", "b2", "b3"] },
  ];
  const noWaive = validateTrade(
    { constants: C, teams: [a, b], date: "2027-02-01" },
    { sides },
  );
  assert.ok(noWaive.violations.some((v) => v.rule === "roster-size" && v.teamId === "A"));
  const waived = validateTrade(
    { constants: C, teams: [a, b], date: "2027-02-01" },
    { sides: [{ ...sides[0]!, waivedCount: 2 }, sides[1]!] },
  );
  assert.ok(!waived.violations.some((v) => v.rule === "roster-size"));
  assert.equal(waived.teams.find((t) => t.teamId === "A")!.rosterAfter, 15);
});

test("replay regression: Stepien June window — imminent draft is current, not future", () => {
  // Bane shape: send the imminent draft's first plus the next two
  // alternating firsts. Legal in June after the season, illegal in-season.
  const constants2024 = {
    ...C,
    season: "2024-25",
    salaryCap: 140_588_000,
    luxuryTax: 170_814_000,
    firstApron: 178_132_000,
    secondApron: 188_931_000,
    matchingCushion: 7_752_000,
    cashLimit: 7_240_000,
    tradeDeadline: "2025-02-06",
    regularSeasonStart: "2024-10-22",
    regularSeasonEnd: "2025-04-13",
  };
  const picks = [2025, 2026, 2027, 2028, 2029, 2030, 2031].map((year) => ({
    id: `A-${year}-1st`,
    year,
    round: 1 as const,
  }));
  const a = team({ id: "A", payroll: 150_000_000, players: [player("a1", 10_000_000)], picks });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 10_000_000)] });
  const trade: Trade = {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
    pickMovements: [2025, 2026, 2028, 2030].map((year) => ({
      pickId: `A-${year}-1st`,
      fromTeamId: "A",
      toTeamId: "B",
    })),
  };
  const june = validateTrade(
    { constants: constants2024, teams: [a, b], date: "2025-06-15" },
    trade,
  );
  assert.ok(
    !june.violations.some((v) => v.rule === "stepien"),
    june.explanation.join("\n"),
  );
  const february = validateTrade(
    { constants: constants2024, teams: [a, b], date: "2025-02-01" },
    trade,
  );
  assert.ok(february.violations.some((v) => v.rule === "stepien" && v.teamId === "A"));
});

test("replay regression: MLE/room absorption is exact-amount with hard-cap triggers", () => {
  const a = team({
    id: "A",
    payroll: 195_000_000,
    players: [player("a1", 2_000_000)],
    tradeExceptions: [
      { id: "mle", amount: 10_000_000, kind: "non-taxpayer-mle" as const },
    ],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 9_900_000)] });
  const sides = [
    { teamId: "A", outgoingPlayerIds: ["a1"], useTradeExceptionIds: ["mle"] },
    { teamId: "B", outgoingPlayerIds: ["b1"] },
  ];
  // 0.25.0 correction: an exception absorbs a player whole or not at
  // all — it cannot pool with salary matching on the same player.
  // Incoming 9.9M fits the 10M MLE exactly (no $250k buffer), legal,
  // hard cap first. The pre-0.25.0 fixture took back 12.1M by pooling
  // matching (4.25M) + MLE (10M); that shape is illegal.
  const ok = validateTrade({ constants: C, teams: [a, b], date: "2026-12-24" }, { sides });
  assert.ok(ok.legal, ok.explanation.join("\n"));
  assert.equal(ok.teams.find((t) => t.teamId === "A")!.hardCapAfter, "first");
  assert.ok(ok.warnings.some((w) => w.rule === "hard-cap-trigger" && w.teamId === "A"));
  const pooled = team({ id: "B", payroll: 150_000_000, players: [player("b1", 12_100_000)] });
  const pooledResult = validateTrade(
    { constants: C, teams: [a, pooled], date: "2026-12-24" },
    { sides },
  );
  assert.equal(pooledResult.legal, false);
  assert.ok(pooledResult.violations.some((v) => v.rule === "salary-matching"));

  // Finishing above the first apron with MLE absorption is a violation.
  const rich = team({
    id: "A",
    payroll: 208_000_000,
    players: [player("a1", 2_000_000)],
    tradeExceptions: [
      { id: "mle", amount: 10_000_000, kind: "non-taxpayer-mle" as const },
    ],
  });
  const over = validateTrade(
    { constants: C, teams: [rich, b], date: "2026-12-24" },
    { sides },
  );
  assert.ok(
    over.violations.some((v) => v.rule === "trade-exception" && v.teamId === "A"),
    over.explanation.join("\n"),
  );

  // Taxpayer MLE: usable below second apron, hard-caps there.
  const tax = team({
    id: "A",
    payroll: 215_000_000,
    players: [player("a1", 2_000_000)],
    tradeExceptions: [
      { id: "tmle", amount: 5_000_000, kind: "taxpayer-mle" as const },
    ],
  });
  const small = team({ id: "B", payroll: 150_000_000, players: [player("b1", 4_900_000)] });
  const taxResult = validateTrade(
    { constants: C, teams: [tax, small], date: "2026-12-24" },
    {
      sides: [
        { teamId: "A", outgoingPlayerIds: ["a1"], useTradeExceptionIds: ["tmle"] },
        { teamId: "B", outgoingPlayerIds: ["b1"] },
      ],
    },
  );
  assert.ok(taxResult.legal, taxResult.explanation.join("\n"));
  assert.equal(taxResult.teams.find((t) => t.teamId === "A")!.hardCapAfter, "second");
});
