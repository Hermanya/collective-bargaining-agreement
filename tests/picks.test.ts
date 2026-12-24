import assert from "node:assert/strict";
import { test } from "node:test";
import { completeTrade, pickScorePoints } from "../src/complete.ts";
import { SEASON_2026_27 } from "../src/constants.ts";
import {
  LEAGUE_2026_27_SNAPSHOT,
  LEAGUE_2026_27_SNAPSHOT_META,
  leagueSnapshot2026_27,
} from "../src/data/2026-27.ts";
import type { DraftPick, LeagueState, Player, TeamState } from "../src/types.ts";
import { validateTrade } from "../src/validate.ts";

const C = SEASON_2026_27;

function pick(id: string, year: number, extra: Partial<DraftPick> = {}): DraftPick {
  return { id, year, round: 1, ...extra };
}

function team(partial: Partial<TeamState> & { id: string }): TeamState {
  return {
    payroll: 190_000_000,
    hardCap: null,
    rosterCount: 14,
    players: [],
    picks: [2027, 2028, 2029, 2030, 2031, 2032, 2033].map((year) =>
      pick(`${partial.id}-${year}-1st`, year, { originalTeamId: partial.id }),
    ),
    ...partial,
  };
}

function player(id: string, salary: number): Player {
  return { id, name: id, salary };
}

function state(teams: TeamState[]): LeagueState {
  return { constants: C, teams, date: "2026-12-24" };
}

const swapPlayers = {
  sides: [
    { teamId: "A", outgoingPlayerIds: ["a1"] },
    { teamId: "B", outgoingPlayerIds: ["b1"] },
  ],
};

// --- Stepien -----------------------------------------------------------------

test("Stepien: trading consecutive firsts (2027 + 2028) is illegal", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [
      { pickId: "A-2027-1st", fromTeamId: "A", toTeamId: "B" },
      { pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" },
    ],
  });
  assert.equal(result.legal, false);
  const v = result.violations.find((x) => x.rule === "stepien" && x.teamId === "A");
  assert.ok(v);
  assert.match(v.detail, /2027 and 2028/);
});

test("Stepien: alternating years (2028 + 2030) is legal", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [
      { pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" },
      { pickId: "A-2030-1st", fromTeamId: "A", toTeamId: "B" },
    ],
  });
  assert.equal(result.legal, true);
  assert.deepEqual(result.teams.find((t) => t.teamId === "A")?.firstRoundYearsAfter, [
    2027, 2029, 2031, 2032, 2033,
  ]);
});

test("Stepien: receiving a first back in a stranded year cures it", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [
      { pickId: "A-2027-1st", fromTeamId: "A", toTeamId: "B" },
      { pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" },
      { pickId: "B-2028-1st", fromTeamId: "B", toTeamId: "A" },
    ],
  });
  assert.equal(result.legal, true);
});

test("Stepien: conditional first does not satisfy the rule; swap right does", () => {
  // A owes its 2027 first top-4 protected: A only retains it conditionally,
  // B holds the conveyance right conditionally. Trading A's 2028 first
  // could leave A with no first in 2027 or 2028 -> Stepien violation.
  const a = team({
    id: "A",
    players: [player("a1", 5_000_000)],
    picks: [
      pick("A-2027-1st-cond", 2027, {
        conditional: true,
        protection: { topN: 4, range: "5-30" },
        description: "1-4 Own; 5-30 to B",
      }),
      pick("A-2028-1st", 2028),
      pick("A-2029-1st", 2029),
    ],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const blocked = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  const v = blocked.violations.find((x) => x.rule === "stepien");
  assert.ok(v, "expected Stepien violation");
  assert.match(v.detail, /conditional first .* does not satisfy/);

  // Same shape but the 2027 right is a swap held outright: A drafts someone
  // in 2027 either way, so trading 2028 is legal.
  const aSwap = team({
    id: "A",
    players: [player("a1", 5_000_000)],
    picks: [
      pick("A-2027-1st-swap", 2027, { swap: { withTeamIds: ["B"], favorable: "less" } }),
      pick("A-2028-1st", 2028),
      pick("A-2029-1st", 2029),
    ],
  });
  const allowed = validateTrade(state([aSwap, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.equal(allowed.legal, true);
});

test("Stepien: pre-existing consecutive gap is not re-blamed on an unrelated trade", () => {
  const a = team({
    id: "A",
    players: [player("a1", 5_000_000)],
    picks: [pick("A-2029-1st", 2029), pick("A-2030-1st", 2030), pick("A-2031-1st", 2031)],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  // A already has no 2027/2028 first; trading 2030 (2029 + 2031 retained) is fine.
  const result = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "A-2030-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.equal(result.legal, true);
});

// --- Ownership / frozen --------------------------------------------------------

test("pick ownership: cannot trade a pick another team holds, or an unknown pick", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const notMine = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "B-2028-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.ok(notMine.violations.some((v) => v.rule === "unknown-pick" && /held by B/.test(v.detail)));

  const unknown = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "nope-2028-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.ok(unknown.violations.some((v) => v.rule === "unknown-pick"));

  const duplicate = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], outgoingPickIds: ["A-2028-1st"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
    pickMovements: [{ pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.ok(duplicate.violations.some((v) => v.rule === "duplicate-pick"));
});

test("frozen pick cannot be traded; second-apron team cannot trade seven-years-out first", () => {
  const a = team({
    id: "A",
    players: [player("a1", 5_000_000)],
    picks: [
      pick("A-2027-1st", 2027),
      pick("A-2028-1st", 2028),
      pick("A-2032-1st", 2032, { frozen: true, frozenThrough: "2027-28" }),
      pick("A-2033-1st", 2033),
    ],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const frozen = validateTrade(state([a, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "A-2032-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.ok(frozen.violations.some((v) => v.rule === "frozen-pick" && /through 2027-28/.test(v.detail)));

  const apron = team({
    id: "A",
    payroll: 225_000_000,
    players: [player("a1", 5_000_000)],
  });
  const dynamic = validateTrade(state([apron, b]), {
    ...swapPlayers,
    pickMovements: [{ pickId: "A-2033-1st", fromTeamId: "A", toTeamId: "B" }],
  });
  assert.ok(dynamic.violations.some((v) => v.rule === "frozen-pick" && /second apron/.test(v.detail)));
});

test("backward compatibility: no picks anywhere, legacy outgoingPickIds form", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)], picks: undefined });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)], picks: undefined });
  assert.equal(validateTrade(state([a, b]), swapPlayers).legal, true);

  const legacy = validateTrade(
    state([team({ id: "A", players: [player("a1", 5_000_000)] }), b]),
    {
      sides: [
        { teamId: "A", outgoingPlayerIds: ["a1"], outgoingPickIds: ["A-2028-1st"] },
        { teamId: "B", outgoingPlayerIds: ["b1"] },
      ],
    },
  );
  assert.equal(legacy.legal, true);
  assert.deepEqual(legacy.teams.find((t) => t.teamId === "B")?.incomingPickIds, ["A-2028-1st"]);
});

// --- Completion with picks ------------------------------------------------------

test("completion: allowPicks rescues a Stepien-only partial players cannot fix", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const partial = {
    ...swapPlayers,
    pickMovements: [
      { pickId: "A-2027-1st", fromTeamId: "A", toTeamId: "B" },
      { pickId: "A-2028-1st", fromTeamId: "A", toTeamId: "B" },
    ],
  };
  const withoutPicks = completeTrade(state([a, b]), partial, {});
  assert.equal(withoutPicks.completions.length, 0);

  const withPicks = completeTrade(state([a, b]), partial, { allowPicks: true, maxResults: 5 });
  assert.ok(withPicks.completions.length >= 1, "expected a pick rescue");
  const top = withPicks.completions[0]!;
  assert.equal(top.validation.legal, true);
  assert.equal(top.addedPickMovements.length, 1);
  assert.equal(top.addedPickMovements[0]!.toTeamId, "A");
  assert.equal(top.addedPickMovements[0]!.round, 1);
  assert.ok([2027, 2028].includes(top.addedPickMovements[0]!.year));
  assert.ok(top.scoreBreakdown.picks.points > 0);
  // Independent re-validation agrees, and the fixed movements survive.
  assert.equal(validateTrade(state([a, b]), top.trade).legal, true);
  assert.ok(top.trade.pickMovements?.some((m) => m.pickId === "A-2027-1st"));
});

test("completion: pick scoring is transparent and ordered (first > second, near > far)", () => {
  const nearFirst = pickScorePoints(pick("x", 2027), 2026);
  const farFirst = pickScorePoints(pick("x", 2033), 2026);
  const nearSecond = pickScorePoints({ id: "x", year: 2027, round: 2 }, 2026);
  const conditionalFirst = pickScorePoints(pick("x", 2027, { conditional: true }), 2026);
  assert.equal(nearFirst, 60);
  assert.ok(farFirst < nearFirst && farFirst >= 25);
  assert.equal(nearSecond, 15);
  assert.equal(conditionalFirst, 30);
});

// --- Snapshot picks ---------------------------------------------------------------

test("snapshot picks: census per year/round is sane, ids unique", () => {
  const teams = LEAGUE_2026_27_SNAPSHOT.teams;
  const ids = new Set<string>();
  let held = 0;
  let conditional = 0;
  for (let year = 2027; year <= 2033; year += 1) {
    for (const round of [1, 2] as const) {
      const picks = teams.flatMap((t) => (t.picks ?? []).filter((p) => p.year === year && p.round === round));
      const heldCount = picks.filter((p) => !p.conditional).length;
      // ~30 slots per round/year; held can exceed 30 slightly (protected own
      // picks counted held while conveyance sits elsewhere as conditional)
      // and can dip when obligations are unsettled across years.
      assert.ok(heldCount >= 24 && heldCount <= 32, `${year} round ${round}: held ${heldCount}`);
      assert.ok(picks.length >= 28, `${year} round ${round}: total ${picks.length}`);
    }
  }
  for (const t of teams) {
    assert.ok((t.picks ?? []).length > 0, `${t.id} has no picks`);
    for (const p of t.picks ?? []) {
      assert.ok(!ids.has(p.id), `duplicate pick id ${p.id}`);
      ids.add(p.id);
      assert.equal(p.currentTeamId, t.id);
      if (p.conditional) conditional += 1;
      else held += 1;
    }
  }
  assert.ok(held > 380 && conditional > 30, `held ${held}, conditional ${conditional}`);
  assert.match(String(LEAGUE_2026_27_SNAPSHOT_META.coverage.draftPicks), /held \+ \d+ conditional/);
});

test("snapshot picks: Toronto holdings match the Dec 2026 cross-check", () => {
  const tor = LEAGUE_2026_27_SNAPSHOT.teams.find((t) => t.id === "TOR")!;
  const heldFirstYears = [
    ...new Set((tor.picks ?? []).filter((p) => p.round === 1 && !p.conditional).map((p) => p.year)),
  ].sort((x, y) => x - y);
  // Own firsts 2027 (swap-encumbered), 2028, 2029, 2030, 2032; 2031 to LAC,
  // 2033 traded away.
  assert.deepEqual(heldFirstYears, [2027, 2028, 2029, 2030, 2032]);
  const heldSecondYears = [
    ...new Set((tor.picks ?? []).filter((p) => p.round === 2 && !p.conditional).map((p) => p.year)),
  ].sort((x, y) => x - y);
  assert.deepEqual(heldSecondYears, [2027, 2028, 2029]);
  const swap2027 = (tor.picks ?? []).find((p) => p.year === 2027 && p.round === 1)!;
  assert.ok(swap2027.swap, "2027 first is swap-encumbered");
  assert.match(swap2027.description ?? "", /LAC/);
});

test("snapshot picks: frozen picks flagged and enforced on snapshot data", () => {
  const frozen = LEAGUE_2026_27_SNAPSHOT.teams.flatMap((t) =>
    (t.picks ?? []).filter((p) => p.frozen).map((p) => `${t.id} ${p.year}`),
  );
  assert.deepEqual(frozen.sort(), ["BOS 2032", "CLE 2033", "MIN 2032", "PHX 2032"]);
  const result = validateTrade(leagueSnapshot2026_27(), {
    sides: [
      { teamId: "BOS", outgoingPlayerIds: [] },
      { teamId: "TOR", outgoingPlayerIds: [] },
    ],
    pickMovements: [{ pickId: "bos-2032-r1-1", fromTeamId: "BOS", toTeamId: "TOR" }],
  });
  assert.ok(result.violations.some((v) => v.rule === "frozen-pick" && v.teamId === "BOS"));
});

test("snapshot picks: Stepien bites on real holdings (Toronto 2028 + 2029)", () => {
  // Toronto holds 2027 (swap), 2028, 2029, 2030, 2032; 2031 is already owed
  // to LAC. Sending 2028 + 2029 strands 2028/2029, and even 2028 + 2030
  // strands 2030/2031 — Toronto can move only one of its near firsts
  // without a first coming back. Sending 2029 alone is Stepien-legal.
  const illegal = validateTrade(leagueSnapshot2026_27(), {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: [] },
      { teamId: "WAS", outgoingPlayerIds: [] },
    ],
    pickMovements: [
      { pickId: "tor-2028-r1-1", fromTeamId: "TOR", toTeamId: "WAS" },
      { pickId: "tor-2029-r1-1", fromTeamId: "TOR", toTeamId: "WAS" },
    ],
  });
  assert.ok(illegal.violations.some((v) => v.rule === "stepien" && v.teamId === "TOR"));

  const legal = validateTrade(leagueSnapshot2026_27(), {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: [] },
      { teamId: "WAS", outgoingPlayerIds: [] },
    ],
    pickMovements: [{ pickId: "tor-2029-r1-1", fromTeamId: "TOR", toTeamId: "WAS" }],
  });
  assert.equal(legal.legal, true);
});
