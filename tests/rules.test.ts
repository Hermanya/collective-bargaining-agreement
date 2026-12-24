import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import type { LeagueState, Player, TeamState } from "../src/types.ts";
import { incomingSalaryOf, maxIncomingSalary, validateTrade } from "../src/validate.ts";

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

function state(teams: TeamState[]): LeagueState {
  return { constants: C, teams, date: "2026-12-24" };
}

// --- Matching bands ---------------------------------------------------------

test("small outgoing salary: 200% + $250k band", () => {
  // Payroll 190M (over cap, below first apron), send out $5M.
  assert.equal(maxIncomingSalary(C, 190_000_000, 5_000_000), 10_250_000);
});

test("mid outgoing salary: outgoing + $9.096M cushion band", () => {
  assert.equal(maxIncomingSalary(C, 190_000_000, 20_000_000), 29_096_000);
});

test("large outgoing salary: 125% + $250k band", () => {
  assert.equal(maxIncomingSalary(C, 190_000_000, 40_000_000), 50_250_000);
});

test("band breakpoints meet: 200%+$250k equals outgoing+cushion at $8.846M out", () => {
  const out = 8_846_000;
  assert.equal(2 * out + 250_000, out + C.matchingCushion);
  assert.equal(maxIncomingSalary(C, 190_000_000, out), 17_942_000);
});

test("resulting payroll above first apron: strict 100% matching", () => {
  // Payroll 215M, send out $10M: can take back at most $10M.
  assert.equal(maxIncomingSalary(C, 215_000_000, 10_000_000), 10_000_000);
});

test("under-cap team absorbs into cap room + $250k", () => {
  // Payroll 120M, send out $5M: room to cap+250k after removing outgoing.
  assert.equal(
    maxIncomingSalary(C, 120_000_000, 5_000_000),
    C.salaryCap + 250_000 - 115_000_000,
  );
});

test("expanded matching cannot push a team over the first apron", () => {
  // Payroll 205M, send out $20M: expanded formula would allow $29.096M,
  // but that lands at $214.096M, above the first apron. Ceiling binds.
  assert.equal(maxIncomingSalary(C, 205_000_000, 20_000_000), 24_015_000);
});

// --- Aggregation ------------------------------------------------------------

test("second-apron team cannot aggregate salaries", () => {
  const a = team({
    id: "A",
    payroll: 225_000_000,
    players: [player("a1", 10_000_000), player("a2", 10_000_000)],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 19_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1", "a2"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(result.legal, false);
  assert.ok(result.violations.some((v) => v.rule === "aggregation-ban" && v.teamId === "A"));
});

test("aggregating below the second apron warns about the second-apron hard cap", () => {
  const a = team({
    id: "A",
    payroll: 190_000_000,
    players: [player("a1", 10_000_000), player("a2", 10_000_000)],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 19_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1", "a2"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(result.legal, true);
  assert.ok(result.warnings.some((w) => w.rule === "hard-cap-trigger" && w.teamId === "A"));
  assert.equal(result.teams.find((t) => t.teamId === "A")?.hardCapAfter, "second");
});

test("recently acquired player cannot be aggregated until the lock expires", () => {
  const a = team({
    id: "A",
    players: [
      player("a1", 10_000_000, { aggregationLockedUntil: "2027-01-15" }),
      player("a2", 10_000_000),
    ],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 19_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1", "a2"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.ok(result.violations.some((v) => v.rule === "aggregation-lock"));
});

// --- Trade kicker / poison pill ----------------------------------------------

test("trade kicker inflates the receiving team's incoming figure", () => {
  const p = player("p", 19_500_000, { tradeKickerPct: 0.05 });
  assert.equal(incomingSalaryOf(p), 20_475_000);
});

test("poison pill: receiver counts the average, sender counts current salary", () => {
  const p = player("p", 10_000_000, { poisonPillIncomingSalary: 25_000_000 });
  assert.equal(incomingSalaryOf(p), 25_000_000);
});

// --- Cash --------------------------------------------------------------------

test("cash over the season limit is illegal with a shortfall", () => {
  const a = team({ id: "A", cashSentThisSeason: 8_000_000, players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], cashOut: 1_000_000 },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  const v = result.violations.find((x) => x.rule === "cash-limit");
  assert.ok(v);
  assert.equal(v.shortfall, 9_000_000 - C.cashLimit);
});

test("second-apron team cannot send cash", () => {
  const a = team({ id: "A", payroll: 225_000_000, players: [player("a1", 10_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 9_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], cashOut: 100_000 },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.ok(result.violations.some((v) => v.rule === "cash-ban"));
});

// --- Stepien -----------------------------------------------------------------

test("Stepien: trading a first that strands consecutive years is illegal", () => {
  const a = team({
    id: "A",
    players: [player("a1", 5_000_000)],
    picks: [
      { id: "A-2027-1st", year: 2027, round: 1 },
      { id: "A-2029-1st", year: 2029, round: 1 },
    ],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], outgoingPickIds: ["A-2027-1st"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.ok(result.violations.some((v) => v.rule === "stepien" && v.teamId === "A"));
});

test("Stepien: trading a first with adjacent firsts retained is legal", () => {
  const a = team({ id: "A", players: [player("a1", 5_000_000)] });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], outgoingPickIds: ["A-2028-1st"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(result.legal, true);
});

// --- Player restrictions -------------------------------------------------------

test("no-trade clause blocks without consent, passes with it", () => {
  const mk = () => [
    team({ id: "A", players: [player("a1", 5_000_000, { noTradeClause: true })] }),
    team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] }),
  ];
  const blocked = validateTrade(state(mk()), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.ok(blocked.violations.some((v) => v.rule === "no-trade-clause"));

  const consented = validateTrade(state(mk()), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], consentedPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(consented.legal, true);
});

test("recently signed player is ineligible before his eligibility date", () => {
  const a = team({
    id: "A",
    players: [player("a1", 5_000_000, { tradeEligibleDate: "2027-01-15" })],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 5_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.ok(result.violations.some((v) => v.rule === "trade-eligibility"));
});

// --- Hard cap / roster / exceptions --------------------------------------------

test("hard-capped team cannot finish above its line, shortfall is exact", () => {
  const a = team({
    id: "A",
    payroll: 208_000_000,
    hardCap: "first",
    players: [player("a1", 10_000_000)],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 12_000_000)] });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  const v = result.violations.find((x) => x.rule === "hard-cap");
  assert.ok(v);
  assert.equal(v.shortfall, 210_000_000 - C.firstApron);
});

test("roster over 15 is a violation", () => {
  const a = team({ id: "A", rosterCount: 15, players: [player("a1", 5_000_000)] });
  const b = team({
    id: "B",
    payroll: 150_000_000,
    players: [player("b1", 3_000_000), player("b2", 3_000_000)],
  });
  const result = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1", "b2"] },
    ],
  });
  assert.ok(result.violations.some((v) => v.rule === "roster-size" && v.teamId === "A"));
});

test("trade exception absorbs incoming salary outside matching", () => {
  const a = team({
    id: "A",
    payroll: 200_000_000,
    players: [player("a1", 2_000_000)],
    tradeExceptions: [{ id: "tpe-1", amount: 10_000_000 }],
  });
  const b = team({ id: "B", payroll: 150_000_000, players: [player("b1", 9_000_000)] });
  const without = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(without.legal, false);

  const withTpe = validateTrade(state([a, b]), {
    sides: [
      { teamId: "A", outgoingPlayerIds: ["a1"], useTradeExceptionIds: ["tpe-1"] },
      { teamId: "B", outgoingPlayerIds: ["b1"] },
    ],
  });
  assert.equal(withTpe.legal, true);
});
