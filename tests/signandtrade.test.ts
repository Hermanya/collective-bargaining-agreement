import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { generateTrades } from "../src/generate.ts";
import {
  conveyanceProbability,
  createdProtectedPick,
  createdSwapRight,
  valueProtectedPick,
  valueSwapRight,
} from "../src/pickcurrency.ts";
import {
  estimateNextContract,
  projectOffseasonState,
  signAndTradeEligible,
  signAndTradeOptions,
} from "../src/signandtrade.ts";
import { callTool, TOOLS } from "../src/tools.ts";
import { validateTrade } from "../src/validate.ts";
import { evaluateTrade, pickCurveValueDollars, valuePick } from "../src/value.ts";
import type { LeagueState, Trade } from "../src/types.ts";

// 0.26.0: sign-and-trade generation + pick swaps/protections as
// currency. Worked example: Barrett expiring $29,616,071 re-signs
// ~4yr/$98.7M from ~$23.0M next summer (below his expiring salary,
// no base-year compensation) and Toronto recovers a return instead
// of losing him for nothing or attaching a first to dump him.

test("Barrett next-contract estimate: below expiring salary, no BYC, 5% raises", () => {
  const s = leagueSnapshot2026_27();
  const est = estimateNextContract(s, "rj-barrett");
  assert.equal(est.previousSalary, 29_616_071);
  assert.ok(est.firstYearSalary < est.previousSalary);
  assert.ok(est.firstYearSalary > 18_000_000);
  assert.equal(est.years, 4);
  assert.equal(est.annualRaisePct, 0.05);
  assert.equal(est.baseYearCompensation, false);
  assert.equal(est.outgoingMatchingFigure, est.firstYearSalary);
});

test("sign-and-trade eligibility: expiring yes, multi-year no, minimum no", () => {
  const s = leagueSnapshot2026_27();
  const find = (id: string) =>
    s.teams.flatMap((t) => t.players).find((p) => p.id === id)!;
  assert.equal(signAndTradeEligible(find("rj-barrett")), true);
  assert.equal(signAndTradeEligible(find("scottie-barnes")), false);
  assert.deepEqual(signAndTradeOptions(s, "scottie-barnes"), []);
});

test("Barrett sign-and-trade options: legal on projected state, receiver under apron", () => {
  const s = leagueSnapshot2026_27();
  const est = estimateNextContract(s, "rj-barrett");
  const projected = projectOffseasonState(s, "rj-barrett", est);
  assert.equal(projected.constants.season, "2027-28");
  assert.equal(projected.date, "2027-07-06");
  const opts = signAndTradeOptions(s, "rj-barrett");
  assert.ok(opts.length >= 10, `expected many destinations, got ${opts.length}`);
  for (const o of opts) {
    assert.ok(o.destinationPayrollAfter <= o.projectedFirstApron);
    const v = validateTrade(projected, o.trade);
    assert.equal(v.legal, true, `${o.destinationTeamId}: ${v.explanation.join(" ")}`);
    const dest = v.teams.find((t) => t.teamId === o.destinationTeamId)!;
    assert.equal(dest.hardCapAfter, "first");
  }
  // At least one shape returns a player plus compensation, and the
  // sender creates an exception from the matching gap somewhere.
  assert.ok(opts.some((o) => o.returnPlayerIds.length > 0));
  assert.ok(opts.some((o) => o.createdExceptionAmount > 0));
  assert.ok(opts.some((o) => o.compensation.length > 0));
});

test("sign-and-trade hard cap: receiver over first apron is illegal", () => {
  const s = leagueSnapshot2026_27();
  const est = estimateNextContract(s, "rj-barrett");
  const projected = projectOffseasonState(s, "rj-barrett", est);
  // OKC projected payroll is already over the projected first apron.
  const trade: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "OKC", outgoingPlayerIds: [] },
    ],
    playerDestinations: { "rj-barrett": "OKC" },
    signAndTrades: {
      "rj-barrett": {
        years: 4,
        firstYearGuaranteed: true,
        wasOnSenderRosterAtSeasonEnd: true,
        previousSalary: est.previousSalary,
        annualRaisePct: 0.05,
      },
    },
  };
  const v = validateTrade(projected, trade);
  assert.equal(v.legal, false);
  assert.ok(
    v.violations.some(
      (x) => x.rule === "sign-and-trade" && /first apron/.test(x.detail),
    ),
  );
});

test("sign-and-trade raise cap: 8% raises rejected, 5% accepted", () => {
  const s = leagueSnapshot2026_27();
  const est = estimateNextContract(s, "rj-barrett");
  const projected = projectOffseasonState(s, "rj-barrett", est);
  const base: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "CHA", outgoingPlayerIds: [] },
    ],
    playerDestinations: { "rj-barrett": "CHA" },
    signAndTrades: {
      "rj-barrett": {
        years: 4,
        firstYearGuaranteed: true,
        wasOnSenderRosterAtSeasonEnd: true,
        previousSalary: est.previousSalary,
        annualRaisePct: 0.08,
      },
    },
  };
  const bad = validateTrade(projected, base);
  assert.ok(
    bad.violations.some(
      (x) => x.rule === "sign-and-trade" && /raises at 5%/.test(x.detail),
    ),
  );
  base.signAndTrades!["rj-barrett"]!.annualRaisePct = 0.05;
  const good = validateTrade(projected, base);
  assert.ok(
    !good.violations.some((x) => /raises at 5%/.test(x.detail)),
  );
});

test("swap pricing: direction matters, identical teams are not a clean first", () => {
  const s = leagueSnapshot2026_27();
  // SAC projects early (slot ~3), MEM late (~23): a swap on SAC's
  // pick granted to MEM is worth far more than the reverse.
  const sacToMem = valueSwapRight(s, "SAC", "MEM", 2028, pickCurveValueDollars);
  const memToSac = valueSwapRight(s, "MEM", "SAC", 2028, pickCurveValueDollars);
  assert.ok(sacToMem.value > memToSac.value * 3);
  assert.ok(sacToMem.exerciseProbability > 0.7);
  const torToCha = valueSwapRight(s, "TOR", "CHA", 2028, pickCurveValueDollars);
  const cleanFirst = valuePick(
    s,
    { id: "x", year: 2028, round: 1, originalTeamId: "TOR" },
    {},
    "TOR",
  ).value;
  assert.ok(torToCha.value < cleanFirst * 0.6);
  assert.ok(torToCha.value > 0);
});

test("protected pricing: conveyance probability drives value", () => {
  const s = leagueSnapshot2026_27();
  assert.ok(conveyanceProbability(4, 10) > 0.75);
  assert.ok(conveyanceProbability(10, 10) < 0.65);
  assert.ok(conveyanceProbability(4, 3) < conveyanceProbability(4, 20));
  const top4 = valueProtectedPick(s, "TOR", 2028, 4, pickCurveValueDollars);
  const top10 = valueProtectedPick(s, "TOR", 2028, 10, pickCurveValueDollars);
  const clean = valuePick(
    s,
    { id: "x", year: 2028, round: 1, originalTeamId: "TOR" },
    {},
    "TOR",
  ).value;
  assert.ok(top4.value > top10.value);
  assert.ok(top4.value < clean);
  assert.ok(top10.value > 0);
});

function twoTeamState(): LeagueState {
  const constants = {
    season: "2026-27",
    salaryCap: 165_000_000,
    luxuryTax: 200_000_000,
    firstApron: 209_000_000,
    secondApron: 222_000_000,
    matchingCushion: 9_000_000,
    matchingBuffer: 250_000,
    cashLimit: 8_500_000,
    maxRoster: 15,
    minRoster: 13,
    tradeDeadline: "2027-02-11",
    regularSeasonStart: "2026-10-20",
    regularSeasonEnd: "2027-04-11",
  };
  const picks = (team: string, years: number[]) =>
    years.map((year) => ({
      id: `${team.toLowerCase()}-${year}-r1`,
      year,
      round: 1 as const,
      originalTeamId: team,
      currentTeamId: team,
    }));
  return {
    constants,
    date: "2026-12-31",
    teams: [
      {
        id: "AAA",
        payroll: 150_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "a1", name: "A One", salary: 20_000_000 }],
        // No 2029 first: granting a 2028 swap keeps 2028 held, so
        // 2028/2029 is fine; conveying 2028 protected strands it.
        picks: picks("AAA", [2027, 2028, 2030, 2032]),
      },
      {
        id: "BBB",
        payroll: 150_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "b1", name: "B One", salary: 20_000_000 }],
        picks: picks("BBB", [2027, 2028, 2029, 2030]),
      },
    ],
  };
}

test("Stepien: granted swap keeps grantor's first; protected conveyance commits it", () => {
  const s = twoTeamState();
  const swap = createdSwapRight("AAA", "BBB", 2028, 1);
  const swapTrade: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["a1"] },
      { teamId: "BBB", outgoingPlayerIds: ["b1"] },
    ],
    playerDestinations: { a1: "BBB", b1: "AAA" },
    pickMovements: [
      { pickId: swap.id, fromTeamId: "AAA", toTeamId: "BBB", createdRight: swap },
    ],
  };
  const vSwap = validateTrade(s, swapTrade);
  assert.equal(vSwap.legal, true, vSwap.explanation.join(" "));
  assert.ok(
    vSwap.teams.find((t) => t.teamId === "AAA")!.firstRoundYearsAfter.includes(2028),
  );

  const prot = createdProtectedPick("AAA", "BBB", 2028, 4);
  const protTrade: Trade = {
    ...swapTrade,
    pickMovements: [
      { pickId: prot.id, fromTeamId: "AAA", toTeamId: "BBB", createdRight: prot },
    ],
  };
  const vProt = validateTrade(s, protTrade);
  assert.equal(vProt.legal, false);
  assert.ok(vProt.violations.some((x) => x.rule === "stepien"));
});

test("created right on a pick the grantor does not hold is rejected", () => {
  const s = twoTeamState();
  const swap = createdSwapRight("AAA", "BBB", 2029, 1); // AAA has no 2029
  const trade: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["a1"] },
      { teamId: "BBB", outgoingPlayerIds: ["b1"] },
    ],
    playerDestinations: { a1: "BBB", b1: "AAA" },
    pickMovements: [
      { pickId: swap.id, fromTeamId: "AAA", toTeamId: "BBB", createdRight: swap },
    ],
  };
  const v = validateTrade(s, trade);
  assert.equal(v.legal, false);
  assert.ok(v.violations.some((x) => x.rule === "unknown-pick"));
});

test("evaluateTrade prices created rights below a clean first", () => {
  const s = leagueSnapshot2026_27();
  const swap = createdSwapRight("TOR", "CHA", 2028, 1);
  const trade: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      { teamId: "CHA", outgoingPlayerIds: [] },
    ],
    playerDestinations: { "rj-barrett": "CHA" },
    pickMovements: [
      { pickId: swap.id, fromTeamId: "TOR", toTeamId: "CHA", createdRight: swap },
    ],
  };
  const ev = evaluateTrade(s, trade, { skipRationale: true });
  const item = ev.teams
    .flatMap((t) => t.assetsOut)
    .find((i) => i.id === swap.id)!;
  assert.ok(item);
  assert.match(item.label, /swap right/);
  assert.ok(item.surplus > 0 && item.surplus < 10_000_000);
});

test("Toronto feed: sign-and-trade route present, Hunter still leads", () => {
  const s = leagueSnapshot2026_27();
  const r = generateTrades(s, { focusTeamId: "TOR", maxResults: 25 });
  assert.ok(r.diagnostics.signAndTradeSeeds > 0);
  const st = r.trades.filter((t) => t.kind === "sign-and-trade");
  assert.ok(st.length > 0, "expected a Barrett sign-and-trade shape in feed");
  for (const t of st) {
    assert.equal(t.headline.playerId, "rj-barrett");
    assert.ok(t.signAndTrade);
    assert.equal(t.signAndTrade!.projectedSeason, "2027-28");
    assert.ok(
      t.signAndTrade!.destinationPayrollAfter <=
        t.signAndTrade!.projectedFirstApron,
    );
    assert.match(t.rationale.join("\n"), /Sign-and-trade \(projected 2027-28/);
  }
  assert.equal(r.trades[0]!.headline.playerName, "De'Andre Hunter");
  // Absorption compensation can carry created rights as denominations.
  const withRights = r.trades.filter(
    (t) => t.absorption?.compensationRights?.length,
  );
  for (const t of withRights) {
    for (const right of t.absorption!.compensationRights!) {
      assert.ok(right.value > 0);
      assert.match(right.label, /swap right|protected/);
    }
  }
});

test("MCP sign_and_trade_options tool (15 tools)", async () => {
  assert.equal(TOOLS.length, 15);
  assert.ok(TOOLS.some((t) => t.name === "sign_and_trade_options"));
  const res = await callTool("sign_and_trade_options", {
    playerId: "rj-barrett",
  });
  assert.ok(!res.isError);
  const payload = res.structuredContent as {
    eligible: boolean;
    options: unknown[];
  };
  assert.equal(payload.eligible, true);
  assert.ok(payload.options.length > 0);
});
