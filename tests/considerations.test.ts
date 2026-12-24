import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { completeTrade } from "../src/complete.ts";
import { SEASON_2026_27 } from "../src/constants.ts";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import type { LeagueState, TeamState, Trade } from "../src/types.ts";
import { validateTrade } from "../src/validate.ts";

const C = SEASON_2026_27;

function team(partial: Partial<TeamState> & { id: string }): TeamState {
  return {
    payroll: 190_000_000,
    hardCap: null,
    rosterCount: 14,
    players: [],
    ...partial,
  };
}
function state(teams: TeamState[], date = "2026-12-24"): LeagueState {
  return { constants: C, teams, date };
}
const player = (id: string, salary: number, extra: object = {}) => ({
  id,
  name: id,
  salary,
  ...extra,
});

// --- Draft rights -----------------------------------------------------------

test("draft rights move at zero salary; ownership and duplicates checked", () => {
  const s = state([
    team({
      id: "NYK",
      draftRights: [
        { id: "sergio-llull-draft-rights", playerName: "Sergio Llull", draftYear: 2009, round: 2, pickNumber: 34 },
      ],
    }),
    team({ id: "TOR" }),
  ]);
  const legal = validateTrade(s, {
    sides: [
      { teamId: "NYK", outgoingPlayerIds: [] },
      { teamId: "TOR", outgoingPlayerIds: [] },
    ],
    draftRightMovements: [
      { draftRightId: "sergio-llull-draft-rights", fromTeamId: "NYK", toTeamId: "TOR" },
    ],
  });
  assert.equal(legal.legal, true);
  assert.deepEqual(legal.teams.find((t) => t.teamId === "TOR")!.incomingDraftRightIds, [
    "sergio-llull-draft-rights",
  ]);
  assert.equal(legal.resultingPayrolls.NYK, 190_000_000);

  const notOwned = validateTrade(s, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: [] },
      { teamId: "NYK", outgoingPlayerIds: [] },
    ],
    draftRightMovements: [
      { draftRightId: "sergio-llull-draft-rights", fromTeamId: "TOR", toTeamId: "NYK" },
    ],
  });
  assert.equal(notOwned.legal, false);
  assert.ok(notOwned.violations.some((v) => v.rule === "unknown-draft-right"));

  const dup = validateTrade(s, {
    sides: [
      { teamId: "NYK", outgoingPlayerIds: [] },
      { teamId: "TOR", outgoingPlayerIds: [] },
    ],
    draftRightMovements: [
      { draftRightId: "sergio-llull-draft-rights", fromTeamId: "NYK", toTeamId: "TOR" },
      { draftRightId: "sergio-llull-draft-rights", fromTeamId: "NYK", toTeamId: "TOR" },
    ],
  });
  assert.ok(dup.violations.some((v) => v.rule === "duplicate-draft-right"));
});

// --- TPE creation + use restrictions ----------------------------------------

test("sending out more than taken back creates a one-year trade exception", () => {
  const s = state([
    team({ id: "AAA", players: [player("big", 20_000_000)] }),
    team({ id: "BBB", players: [player("small", 14_000_000)] }),
  ]);
  const r = validateTrade(s, {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["big"] },
      { teamId: "BBB", outgoingPlayerIds: ["small"] },
    ],
  });
  assert.equal(r.legal, true);
  const aaa = r.teams.find((t) => t.teamId === "AAA")!;
  assert.equal(aaa.createdTradeExceptions.length, 1);
  assert.equal(aaa.createdTradeExceptions[0]!.amount, 6_000_000);
  assert.equal(aaa.createdTradeExceptions[0]!.expires, "2027-12-24");
  assert.ok(r.explanation.some((l) => l.includes("Trade exception created")));
  // BBB took back more than it sent: no exception.
  assert.equal(r.teams.find((t) => t.teamId === "BBB")!.createdTradeExceptions.length, 0);
});

test("trade exception use: expiry, prior-season above first apron, second apron ban", () => {
  const mk = (payroll: number, tpe: object) =>
    state([
      team({
        id: "AAA",
        payroll,
        players: [],
        tradeExceptions: [{ id: "tpe1", amount: 10_000_000, ...tpe }],
      }),
      team({ id: "BBB", players: [player("mid", 9_000_000)] }),
    ]);
  const trade: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: [], useTradeExceptionIds: ["tpe1"] },
      { teamId: "BBB", outgoingPlayerIds: ["mid"] },
    ],
  };
  // Fresh exception below the aprons absorbs.
  assert.equal(validateTrade(mk(190_000_000, { createdDate: "2026-12-01" }), trade).legal, true);
  // Expired.
  const expired = validateTrade(mk(190_000_000, { expires: "2026-12-01" }), trade);
  assert.ok(expired.violations.some((v) => v.rule === "trade-exception"));
  // Prior-season exception, finishing above the first apron.
  const prior = validateTrade(
    mk(205_000_000, { createdDate: "2026-02-01" }),
    trade,
  );
  assert.ok(prior.violations.some((v) => v.rule === "trade-exception"));
  // Above the second apron: no exception use at all.
  const second = validateTrade(mk(215_000_000, { createdDate: "2026-12-01" }), trade);
  assert.ok(second.violations.some((v) => v.rule === "trade-exception"));
  // Unknown exception id.
  const unknown = validateTrade(mk(190_000_000, {}), {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: [], useTradeExceptionIds: ["nope"] },
      { teamId: "BBB", outgoingPlayerIds: ["mid"] },
    ],
  });
  assert.ok(unknown.violations.some((v) => v.rule === "trade-exception"));
});

// --- Sign-and-trade -----------------------------------------------------------

const sntState = (receiverPayroll: number, senderPayroll = 190_000_000) =>
  state(
    [
      team({ id: "AAA", payroll: senderPayroll, players: [player("fa", 20_000_000)] }),
      team({ id: "BBB", payroll: receiverPayroll, players: [player("filler", 18_000_000)] }),
    ],
    "2026-07-10", // offseason, before regular season
  );
const sntTrade = (terms: object): Trade => ({
  sides: [
    { teamId: "AAA", outgoingPlayerIds: ["fa"] },
    { teamId: "BBB", outgoingPlayerIds: ["filler"] },
  ],
  signAndTrades: { fa: terms as never },
});

test("sign-and-trade: legal construction hard-caps receiver at first apron", () => {
  const r = validateTrade(
    sntState(185_000_000),
    sntTrade({ years: 3, firstYearGuaranteed: true, wasOnSenderRosterAtSeasonEnd: true }),
  );
  assert.equal(r.legal, true, JSON.stringify(r.violations));
  assert.equal(r.teams.find((t) => t.teamId === "BBB")!.hardCapAfter, "first");
  assert.ok(r.warnings.some((w) => w.rule === "sign-and-trade"));
});

test("sign-and-trade violations: term, guarantee, roster, season, apron", () => {
  const bad = validateTrade(
    sntState(185_000_000),
    sntTrade({ years: 2, firstYearGuaranteed: false, wasOnSenderRosterAtSeasonEnd: false }),
  );
  assert.equal(bad.violations.filter((v) => v.rule === "sign-and-trade").length, 3);

  // Receiver finishing above the first apron.
  const apron = validateTrade(
    sntState(210_000_000),
    sntTrade({ years: 4, firstYearGuaranteed: true }),
  );
  const v = apron.violations.find((x) => x.rule === "sign-and-trade");
  assert.ok(v && (v.shortfall ?? 0) > 0);

  // In-season date.
  const inSeason = validateTrade(
    { ...sntState(185_000_000), date: "2026-12-24" },
    sntTrade({ years: 3, firstYearGuaranteed: true }),
  );
  assert.ok(inSeason.violations.some((x) => x.rule === "sign-and-trade"));
});

test("sign-and-trade base-year compensation shrinks sender matching figure", () => {
  const r = validateTrade(
    sntState(185_000_000),
    sntTrade({ years: 3, firstYearGuaranteed: true, previousSalary: 10_000_000 }),
  );
  const aaa = r.teams.find((t) => t.teamId === "AAA")!;
  // Greater of previous ($10M) and 50% of new ($10M).
  assert.equal(aaa.outgoingSalary, 10_000_000);
  assert.ok(r.warnings.some((w) => w.rule === "base-year-compensation"));
  // Receiver counts full $20M.
  assert.equal(r.teams.find((t) => t.teamId === "BBB")!.incomingSalary, 20_000_000);
});

// --- Two-way contracts --------------------------------------------------------

test("two-way contracts: $0 matching, separate slots, cap of three", () => {
  const s = state([
    team({
      id: "AAA",
      rosterCount: 15,
      twoWayCount: 3,
      players: [player("star", 30_000_000)],
    }),
    team({
      id: "BBB",
      rosterCount: 14,
      twoWayPlayers: [player("tw", 500_000, { contractType: "two-way" })],
      players: [player("match", 30_000_000)],
    }),
  ]);
  const r = validateTrade(s, {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["star"] },
      { teamId: "BBB", outgoingPlayerIds: ["match", "tw"] },
    ],
  });
  // AAA would carry 4 two-ways: violation. Standard roster stays 15.
  assert.ok(r.violations.some((v) => v.rule === "two-way-roster"));
  const aaa = r.teams.find((t) => t.teamId === "AAA")!;
  assert.equal(aaa.rosterAfter, 15);
  assert.equal(aaa.twoWayCountAfter, 4);
  assert.equal(aaa.incomingSalary, 30_000_000); // two-way adds $0

  // Legal when a slot is open.
  const s2 = state([
    team({ id: "AAA", rosterCount: 15, twoWayCount: 2, players: [player("star", 30_000_000)] }),
    team({
      id: "BBB",
      twoWayPlayers: [player("tw", 500_000, { contractType: "two-way" })],
      players: [player("match", 30_000_000)],
    }),
  ]);
  assert.equal(
    validateTrade(s2, {
      sides: [
        { teamId: "AAA", outgoingPlayerIds: ["star"] },
        { teamId: "BBB", outgoingPlayerIds: ["match", "tw"] },
      ],
    }).legal,
    true,
  );
});

// --- Destination restrictions -------------------------------------------------

test("restricted destination blocks the trade; snapshot Spencer Jones case", () => {
  const s = state([
    team({ id: "DEN", players: [player("jones", 6_000_000, { restrictedDestinations: ["OKC"] })] }),
    team({ id: "OKC", players: [player("filler", 6_000_000)] }),
    team({ id: "TOR", players: [player("filler2", 6_000_000)] }),
  ]);
  const blocked = validateTrade(s, {
    sides: [
      { teamId: "DEN", outgoingPlayerIds: ["jones"] },
      { teamId: "OKC", outgoingPlayerIds: ["filler"] },
    ],
  });
  assert.ok(blocked.violations.some((v) => v.rule === "restricted-destination"));
  const allowed = validateTrade(s, {
    sides: [
      { teamId: "DEN", outgoingPlayerIds: ["jones"] },
      { teamId: "TOR", outgoingPlayerIds: ["filler2"] },
    ],
  });
  assert.equal(allowed.legal, true);

  const snap = leagueSnapshot2026_27();
  const jones = snap.teams
    .find((t) => t.id === "DEN")!
    .players.find((p) => p.id === "spencer-jones")!;
  assert.deepEqual(jones.restrictedDestinations, ["OKC"]);
});

test("snapshot draft rights and two-ways are populated and labelled", () => {
  const snap = leagueSnapshot2026_27();
  const totalRights = snap.teams.reduce((n, t) => n + (t.draftRights?.length ?? 0), 0);
  assert.equal(totalRights, 49);
  const nyk = snap.teams.find((t) => t.id === "NYK")!;
  assert.ok(nyk.draftRights!.some((r) => r.playerName === "Sergio Llull" && r.draftYear === 2009));
  const tor = snap.teams.find((t) => t.id === "TOR")!;
  assert.equal(tor.twoWayCount, 3);
  assert.equal(tor.twoWayPlayers!.length, 3);
});

// --- Trade window ---------------------------------------------------------------

test("trade window: after deadline violation, offseason warning", () => {
  const mk = (date: string) =>
    state(
      [
        team({ id: "AAA", players: [player("a", 10_000_000)] }),
        team({ id: "BBB", players: [player("b", 10_000_000)] }),
      ],
      date,
    );
  const trade: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["a"] },
      { teamId: "BBB", outgoingPlayerIds: ["b"] },
    ],
  };
  assert.equal(validateTrade(mk("2027-02-11"), trade).legal, true); // deadline day
  const after = validateTrade(mk("2027-02-20"), trade);
  assert.ok(after.violations.some((v) => v.rule === "trade-window"));
  const offseason = validateTrade(mk("2027-05-01"), trade);
  assert.equal(offseason.legal, true);
  assert.ok(offseason.warnings.some((w) => w.rule === "trade-window"));
});

// --- Completion: draft-right throw-ins, TPE credit, restricted destinations ---

test("completion suggests draft-right throw-ins only when allowed, with TPE credit", () => {
  const s = state([
    team({
      id: "AAA",
      players: [player("big", 20_000_000), player("mid", 12_000_000)],
      draftRights: [
        { id: "stash-draft-rights", playerName: "Stash", draftYear: 2024, round: 2, pickNumber: 40 },
      ],
    }),
    team({ id: "BBB", players: [player("small", 6_000_000)] }),
  ]);
  const partial: Trade = {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: [] },
      { teamId: "BBB", outgoingPlayerIds: ["small"] },
    ],
    playerDestinations: { small: "AAA" },
  };
  const withRights = completeTrade(s, partial, { allowDraftRights: true, maxResults: 10 });
  assert.ok(withRights.completions.length >= 1);
  const throwIn = withRights.completions.find((c) => c.addedDraftRightMovements.length > 0);
  assert.ok(throwIn, "expected a draft-right throw-in variant");
  assert.equal(throwIn!.scoreBreakdown.draftRights.points, 3);
  assert.equal(validateTrade(s, throwIn!.trade).legal, true);
  // TPE credit present where an exception is created, breakdown sums.
  for (const c of withRights.completions) {
    const b = c.scoreBreakdown;
    const sum =
      b.addedPlayers.points + b.salaryMoved.points + b.facilitatorTeams.points +
      b.warnings.points + b.rosterPressure.points + b.picks.points +
      b.draftRights.points + b.tradeExceptions.points + b.value.points;
    assert.ok(Math.abs(sum - c.score) < 0.01);
  }
  assert.ok(
    withRights.completions.some((c) => c.scoreBreakdown.tradeExceptions.points < 0),
    "expected a TPE credit",
  );

  const without = completeTrade(s, partial, { maxResults: 10 });
  assert.ok(without.completions.every((c) => c.addedDraftRightMovements.length === 0));
});

test("completion never suggests a restricted destination", () => {
  const s = state([
    team({
      id: "AAA",
      payroll: 215_000_000,
      hardCap: "first",
      players: [player("blocked", 20_000_000, { restrictedDestinations: ["BBB"] }), player("ok", 20_000_000)],
    }),
    team({ id: "BBB", payroll: 170_000_000, players: [player("target", 25_000_000)] }),
    team({ id: "CCC", payroll: 170_000_000, players: [] }),
  ]);
  const result = completeTrade(
    s,
    {
      sides: [
        { teamId: "AAA", outgoingPlayerIds: [] },
        { teamId: "BBB", outgoingPlayerIds: ["target"] },
      ],
      playerDestinations: { target: "AAA" },
    },
    { allowFacilitatorTeams: ["CCC"], maxResults: 10 },
  );
  for (const c of result.completions) {
    assert.ok(
      !c.addedMovements.some((m) => m.playerId === "blocked" && m.toTeamId === "BBB"),
      "restricted destination suggested",
    );
    assert.equal(c.validation.legal, true);
  }
});

// --- MCP smoke for the new surface --------------------------------------------

test("MCP: explain_rules and league_snapshot expose new considerations", async () => {
  const proc = spawn(process.execPath, ["src/mcp.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (msg: any) => void>();
  const rl = createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  });
  let nextId = 1;
  const send = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  try {
    const init = await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "0.0.0" },
    });
    assert.equal(init.result.serverInfo.version, "0.10.0");
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const rules = await send("tools/call", { name: "explain_rules", arguments: {} });
    const text = JSON.stringify(rules.result.structuredContent);
    for (const needle of ["Sign-and-trade", "Draft rights", "Two-way", "2027-02-11", "createdTradeExceptions"]) {
      assert.ok(text.includes(needle), `explain_rules missing ${needle}`);
    }

    const league = await send("tools/call", {
      name: "league_snapshot",
      arguments: { teamIds: ["NYK", "DEN"], includeDraftRights: true, includeRosters: true },
    });
    const teams = league.result.structuredContent.teams;
    const nyk = teams.find((t: any) => t.teamId === "NYK");
    assert.ok(nyk.draftRights.some((r: any) => r.playerName === "Sergio Llull"));
    const den = teams.find((t: any) => t.teamId === "DEN");
    assert.deepEqual(
      den.players.find((p: any) => p.id === "spencer-jones").restrictedDestinations,
      ["OKC"],
    );

    // Sign-and-trade + draft right through validate_trade on custom state.
    const call = await send("tools/call", {
      name: "validate_trade",
      arguments: {
        state: {
          date: "2026-07-10",
          teams: [
            {
              id: "AAA", payroll: 190_000_000, hardCap: null, rosterCount: 14,
              players: [{ id: "fa", name: "FA", salary: 20_000_000 }],
              draftRights: [{ id: "stash-draft-rights", playerName: "Stash", draftYear: 2024, pickNumber: 40 }],
            },
            {
              id: "BBB", payroll: 185_000_000, hardCap: null, rosterCount: 14,
              players: [{ id: "filler", name: "Filler", salary: 18_000_000 }],
            },
          ],
        },
        trade: {
          sides: [
            { teamId: "AAA", outgoingPlayerIds: ["fa"] },
            { teamId: "BBB", outgoingPlayerIds: ["filler"] },
          ],
          signAndTrades: { fa: { years: 3, firstYearGuaranteed: true } },
          draftRightMovements: [
            { draftRightId: "stash-draft-rights", fromTeamId: "AAA", toTeamId: "BBB" },
          ],
        },
      },
    });
    assert.equal(call.result.structuredContent.legal, true, JSON.stringify(call.result.structuredContent.violations));
  } finally {
    proc.kill();
  }
});
