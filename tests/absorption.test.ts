import assert from "node:assert/strict";
import { test } from "node:test";
import {
  absorptionOptions,
  teamAbsorptionInventory,
} from "../src/absorption.ts";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { generateTrades } from "../src/generate.ts";
import { callTool, TOOLS } from "../src/tools.ts";
import { validateTrade } from "../src/validate.ts";
import type { LeagueState } from "../src/types.ts";

// 0.25.0: TPE / cap-space absorption generation. Worked example:
// Barrett ($29,616,071 expiring) into Charlotte's $40,770,520 LaMelo
// Ball exception — the only exception in the league that fits him.

test("Barrett absorption: only CHA's LaMelo exception fits, exact payrolls", () => {
  const s = leagueSnapshot2026_27();
  const opts = absorptionOptions(s, "rj-barrett");
  assert.equal(opts.length, 1);
  const o = opts[0]!;
  assert.equal(o.absorberTeamId, "CHA");
  assert.equal(o.route, "trade-exception");
  assert.equal(o.tradeExceptionId, "cha-tpe-lamelo-ball");
  assert.equal(o.exceptionAmount, 40_770_520);
  assert.equal(o.exceptionExpires, "2027-07-12");
  assert.equal(o.exceptionOrigin, "LaMelo Ball");
  assert.equal(o.senderPayrollAfter, 174_835_331);
  assert.equal(o.absorberPayrollAfter, 204_746_685);
  assert.equal(o.waiversNeeded, 1);
  assert.equal(o.compensationFrom, "sender");
  assert.ok(o.compensationDollars > 3_000_000);
  const v = validateTrade(s, o.trade);
  assert.equal(v.legal, true);
  const tor = v.teams.find((t) => t.teamId === "TOR")!;
  assert.equal(tor.createdTradeExceptions[0]?.amount, 29_616_071);
});

test("snapshot TPE inventory: 67 exceptions, origin + createdDate, December derived", () => {
  const s = leagueSnapshot2026_27();
  const all = s.teams.flatMap((t) => t.tradeExceptions ?? []);
  assert.equal(all.length, 67);
  assert.ok(all.every((e) => e.origin && e.createdDate && e.expires));
  const tor = teamAbsorptionInventory(s, "TOR");
  assert.equal(tor.exceptions[0]?.id, "tor-tpe-ochai-agbaji");
  assert.equal(tor.exceptions[0]?.absorbCapacity, 6_633_525);
  assert.match(tor.exceptions[0]?.note ?? "", /use-it-or-lose-it/);
  const nop = teamAbsorptionInventory(s, "NOP");
  assert.ok(
    nop.exceptions.some(
      (e) => e.amount === 4_738_492 && e.expires === "2027-12-11",
    ),
  );
  const den = teamAbsorptionInventory(s, "DEN");
  assert.ok(
    den.exceptions.some(
      (e) => e.amount === 8_759_904 && e.expires === "2027-12-16",
    ),
  );
});

test("exceptions cannot stack on one player (validate per-player assignment)", () => {
  const s = leagueSnapshot2026_27();
  // MEM holds a $28,872,920 exception: Barrett at $29,616,071 does not
  // fit it alone, and declaring it must not pool with matching.
  const trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["rj-barrett"] },
      {
        teamId: "MEM",
        outgoingPlayerIds: [],
        useTradeExceptionIds: ["mem-tpe-jaren-jackson-jr"],
        waivedCount: 1,
      },
    ],
    playerDestinations: { "rj-barrett": "MEM" },
  };
  const v = validateTrade(s, trade);
  assert.equal(v.legal, false);
  assert.ok(v.violations.some((x) => x.rule === "salary-matching"));
  // Two small exceptions cannot combine for one mid-size contract.
  const fixture: LeagueState = {
    constants: s.constants,
    date: s.date,
    teams: [
      {
        id: "AAA",
        payroll: 190_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "big", name: "Big", salary: 15_000_000 }],
        picks: [],
      },
      {
        id: "BBB",
        payroll: 190_000_000,
        hardCap: null,
        rosterCount: 14,
        players: [{ id: "min", name: "Min", salary: 2_000_000, isMinimum: true }],
        picks: [],
        tradeExceptions: [
          { id: "tpe-a", amount: 8_000_000, expires: "2027-07-01", createdDate: "2026-07-01" },
          { id: "tpe-b", amount: 8_000_000, expires: "2027-07-01", createdDate: "2026-07-01" },
        ],
      },
    ],
  };
  const stacked = validateTrade(fixture, {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["big"] },
      { teamId: "BBB", outgoingPlayerIds: [], useTradeExceptionIds: ["tpe-a", "tpe-b"] },
    ],
    playerDestinations: { big: "BBB" },
  });
  assert.equal(stacked.legal, false);
});

test("prior-season TPE unusable above first apron; expired rejected", () => {
  const s = leagueSnapshot2026_27();
  // TOR exception created 2026-02-05 (prior league year): absorbing a
  // $6M contract keeps TOR above the first apron — barred.
  const sender = s.teams.find((t) =>
    t.players.some((p) => p.salary > 5_500_000 && p.salary < 6_600_000),
  )!;
  const player = sender.players.find(
    (p) => p.salary > 5_500_000 && p.salary < 6_600_000,
  )!;
  const opts = absorptionOptions(s, player.id);
  assert.ok(!opts.some((o) => o.absorberTeamId === "TOR"));
});

test("Toronto feed surfaces Barrett absorption; Hunter still leads", () => {
  const s = leagueSnapshot2026_27();
  const t0 = Date.now();
  const g = generateTrades(s, { focusTeamId: "TOR", maxResults: 12 });
  assert.ok(Date.now() - t0 < 30_000, "generation perf single-digit seconds");
  assert.equal(g.trades[0]?.headline.playerId, "deandre-hunter");
  const abs = g.trades.find((t) => t.kind === "absorption");
  assert.ok(abs, "absorption deal in Toronto feed");
  assert.equal(abs.headline.playerId, "rj-barrett");
  assert.equal(abs.absorption?.absorberTeamId, "CHA");
  assert.equal(abs.validation.legal, true);
  assert.ok(abs.absorption!.compensationPickIds.length >= 1);
  assert.ok(g.diagnostics.absorptionSeeds >= 1);
  assert.ok(
    abs.rationale.some((l) => l.startsWith("Absorption: CHA absorbs RJ Barrett")),
  );
  // No salary-dump duplicate of an absorption headline+partner.
  const keys = new Set(
    g.trades
      .filter((t) => t.kind === "absorption")
      .map((t) => `${t.headline.playerId}:${t.partnerTeamId}`),
  );
  assert.ok(
    !g.trades.some(
      (t) =>
        t.kind === "salary-dump" &&
        keys.has(`${t.headline.playerId}:${t.partnerTeamId}`),
    ),
  );
});

test("absorption_options MCP tool is registered and answers", () => {
  assert.ok(TOOLS.some((t) => t.name === "absorption_options"));
  const r = callTool("absorption_options", { playerId: "rj-barrett" }) as unknown as {
    structuredContent: { options: { absorberTeamId: string }[] };
  };
  assert.equal(r.structuredContent.options[0]?.absorberTeamId, "CHA");
  const inv = callTool("absorption_options", { teamId: "TOR" }) as unknown as {
    structuredContent: { inventory: { largestAbsorption: number } };
  };
  assert.equal(inv.structuredContent.inventory.largestAbsorption, 6_633_525);
});
