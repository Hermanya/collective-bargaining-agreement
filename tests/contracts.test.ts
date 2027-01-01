import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import {
  LEAGUE_2026_27_SNAPSHOT_META,
  leagueSnapshot2026_27,
} from "../src/data/2026-27.ts";
import { generateTrades, teamSignals } from "../src/generate.ts";
import { TOOLS, callTool } from "../src/tools.ts";
import type { LeagueState, Player, TeamState } from "../src/types.ts";
import { evaluateTrade, valuePlayer } from "../src/value.ts";

/**
 * 0.9.0 contract-years layer: Player.contract in the snapshot, multi-year
 * surplus, caller-asserted market preference / expected next contract,
 * and generation's expiring / extension-signed / extension-eligible
 * signals. Poeltl is the headline case: extended through 2029-30, so he
 * should fall down Toronto's generated feed.
 */

const state = leagueSnapshot2026_27();
const player = (teamId: string, playerId: string): Player => {
  const found = state.teams
    .find((t) => t.id === teamId)!
    .players.find((p) => p.id === playerId);
  assert.ok(found, `${playerId} on ${teamId}`);
  return found;
};

test("snapshot contract coverage: 432 of 434, gaps named, Poeltl terms", () => {
  const all = state.teams.flatMap((t) => t.players);
  assert.equal(all.length, 434);
  const modelled = all.filter((p) => p.contract);
  assert.equal(modelled.length, 432);
  const gaps = all.filter((p) => !p.contract).map((p) => p.name).sort();
  assert.deepEqual(gaps, ["Dylan Cardwell", "Quenton Jackson"]); // Vukcevic waived Dec 31
  assert.equal(modelled.filter((p) => p.contract!.options?.length).length, 214);
  assert.equal(modelled.filter((p) => p.contract!.extension).length, 51);
  assert.equal(modelled.filter((p) => p.contract!.extensionEligible).length, 14);
  assert.equal(modelled.filter((p) => p.contract!.yearsRemaining <= 1).length, 112);
  for (const p of modelled) {
    assert.equal(p.contract!.salariesByYear!.length, p.contract!.yearsRemaining, p.id);
    assert.equal(p.contract!.freeAgencyYear, 2026 + p.contract!.yearsRemaining, p.id);
  }
  assert.match(
    String(LEAGUE_2026_27_SNAPSHOT_META.coverage.contractYearsAndOptions),
    /432 of 434/,
  );

  // Poeltl: opt-in-and-extend signed July 2025. 2026-27 player option
  // exercised at $19.5M, three extension seasons 2027-28..2029-30 worth
  // $84,084,000 (27.3 + 29.484 + 27.3), free agent summer 2030.
  const poeltl = player("TOR", "jakob-poeltl");
  assert.deepEqual(poeltl.contract, {
    yearsRemaining: 4,
    salariesByYear: [19_500_000, 27_300_000, 29_484_000, 27_300_000],
    extension: {
      signedDate: "2025-07-01",
      startsYear: 2027,
      years: 3,
      totalValue: 84_084_000,
    },
    freeAgencyYear: 2030,
    guarantee: {
      status: "fully-guaranteed",
      guaranteedAmount: 19_500_000,
      asOf: "2026-12-31",
      source:
        "Not on Hoops Rumors Dec 31, 2026 non-guaranteed list — fully guaranteed for 2026/27; future seasons not asserted",
    },
  });
  // Barrett is the expiring counterpoint; Quickley has three years, no
  // extension flag.
  assert.equal(player("TOR", "rj-barrett").contract!.yearsRemaining, 1);
  assert.equal(player("TOR", "rj-barrett").contract!.freeAgencyYear, 2027);
  assert.equal(player("TOR", "immanuel-quickley").contract!.yearsRemaining, 3);
  assert.equal(player("TOR", "immanuel-quickley").contract!.extension, undefined);
});

test("multi-year surplus: caller value sums over contract years, default age-scaled (0.11.0)", () => {
  const barnes = player("TOR", "scottie-barnes"); // 4 years, $41.75M -> $51.03M
  // availabilityDiscount off: this test isolates contract years. Barnes
  // is reported out (0.10.0 health layer), so the default discount would
  // cut current-season surplus — asserted in tests/health.test.ts.
  const valued = valuePlayer(barnes, {
    values: { "scottie-barnes": { valueDollars: 60_000_000 } },
    availabilityDiscount: false,
  });
  assert.equal(valued.yearsRemaining, 4);
  assert.equal(valued.freeAgencyYear, 2030);
  assert.equal(valued.currentSeasonSurplus, 60_000_000 - 41_754_690);
  // Future seasons add discounted surplus on top of the current season.
  assert.ok(valued.surplus > valued.currentSeasonSurplus, valued.detail);
  assert.match(valued.detail, /4 years control \(FA 2030\)/);

  // Default (0.12.0): heuristic surplus model prices Barnes' role
  // above his salary; future seasons age-scaled (0.11.0). The old
  // salary-as-value default (current surplus 0, age-scaled future,
  // exactly zero with ageCurve off) is still available explicitly.
  const fallback = valuePlayer(barnes);
  assert.equal(fallback.source, "default-production");
  assert.ok(fallback.currentSeasonSurplus > 0, fallback.detail);
  // 0.12.1: compounding inefficiency (56.3% TS) + history availability
  // (41 missed over 3 seasons) trim gross enough that Barnes'
  // escalating max salary outruns age-scaled future gross — future
  // seasons subtract slightly; total surplus stays positive.
  assert.ok(fallback.surplus > 0, fallback.detail);
  assert.ok(fallback.surplus < fallback.currentSeasonSurplus, fallback.detail);
  assert.equal(fallback.ageCurve?.applied, true);
  const salaryFallback = valuePlayer(barnes, { defaultSurplusModel: false });
  assert.equal(salaryFallback.source, "default-salary");
  assert.equal(salaryFallback.currentSeasonSurplus, 0, salaryFallback.detail);
  assert.ok(salaryFallback.surplus > 0, salaryFallback.detail);
  assert.equal(
    valuePlayer(barnes, { defaultSurplusModel: false, ageCurve: false }).surplus,
    0,
  );

  // Expiring player: no future seasons to add.
  const barrett = valuePlayer(player("TOR", "rj-barrett"), {
    values: { "rj-barrett": { valueDollars: 27_000_000 } },
    availabilityDiscount: false,
  });
  assert.equal(barrett.surplus, barrett.currentSeasonSurplus);
  assert.match(barrett.detail, /expiring contract \(FA 2027\)/);
});

test("option control/risk from contract options, discounted", () => {
  // Kawhi: player option 2028-29 ($58,902,439), extension signed.
  const kawhi = valuePlayer(player("TOR", "kawhi-leonard"), {
    values: { "kawhi-leonard": { valueDollars: 45_000_000 } },
  });
  assert.match(kawhi.detail, /player option 2028-29 risk/);
  assert.match(kawhi.detail, /signed extension: 2 yr from 2027-28/);
  // Murray-Boyles: team options 2027-28 and 2028-29 add control value
  // even under the default valuation.
  const cmb = valuePlayer(player("TOR", "collin-murray-boyles"));
  assert.match(cmb.detail, /team option 2027-28 control \+/);
  assert.ok(cmb.surplus > 0, cmb.detail);
});

test("caller-asserted market preference and expected next contract", () => {
  const barrett = player("TOR", "rj-barrett");
  const base = { values: { "rj-barrett": { valueDollars: 27_000_000 } } };
  const preferred = valuePlayer(
    barrett,
    {
      values: {
        "rj-barrett": {
          valueDollars: 27_000_000,
          marketPreference: { preferredTeamIds: ["MEM"] },
        },
      },
    },
    "MEM",
  );
  assert.equal(preferred.surplus - valuePlayer(barrett, base).surplus, 1_350_000);
  assert.match(preferred.detail, /caller-asserted preferred destination MEM/);
  const avoided = valuePlayer(
    barrett,
    {
      values: {
        "rj-barrett": {
          valueDollars: 27_000_000,
          marketPreference: { avoidTeamIds: ["MEM"] },
        },
      },
    },
    "MEM",
  );
  assert.equal(valuePlayer(barrett, base).surplus - avoided.surplus, 2_700_000);
  // No destination, no adjustment: the library asserts nothing itself.
  assert.equal(
    valuePlayer(barrett, {
      values: {
        "rj-barrett": {
          valueDollars: 27_000_000,
          marketPreference: { preferredTeamIds: ["MEM"] },
        },
      },
    }).surplus,
    valuePlayer(barrett, base).surplus,
  );

  // Expected next contract prices seasons past expiry (Barrett FA 2027).
  const withNext = valuePlayer(barrett, {
    values: {
      "rj-barrett": {
        valueDollars: 27_000_000,
        expectedNextContract: { annualValue: 20_000_000, years: 3 },
      },
    },
  });
  assert.ok(withNext.surplus > valuePlayer(barrett, base).surplus, withNext.detail);
  assert.match(withNext.detail, /caller-asserted next contract 3 yr/);
  // Without modelled contract years the assertion cannot be priced.
  const noContract: Player = { id: "x", name: "X", salary: 10_000_000 };
  const ignored = valuePlayer(noContract, {
    values: {
      x: { valueDollars: 12_000_000, expectedNextContract: { annualValue: 9_000_000, years: 2 } },
    },
  });
  assert.equal(ignored.surplus, 2_000_000);
  assert.match(ignored.detail, /ignored: contract years not modelled/);
});

test("evaluateTrade reports years control per team", () => {
  const evaluation = evaluateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl"] },
      { teamId: "BOS", outgoingPlayerIds: ["mitchell-robinson"] },
    ],
  });
  const tor = evaluation.teams.find((t) => t.teamId === "TOR")!;
  const bos = evaluation.teams.find((t) => t.teamId === "BOS")!;
  // Poeltl 4 years out, Robinson 3 years in.
  assert.equal(tor.controlYearsOut, 4);
  assert.equal(tor.controlYearsIn, 3);
  assert.equal(tor.netControlYears, -1);
  assert.equal(bos.netControlYears, 1);
  assert.deepEqual(tor.controlUnknownPlayerIds, []);
  assert.match(evaluation.explanation.join("\n"), /years control 3 in \/ 4 out, net -1/);
});

test("generation: Poeltl extension discount drops him down Toronto's feed", () => {
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  const poeltlBos = feed.trades.findIndex(
    (t) => t.headline.playerId === "jakob-poeltl" && t.partnerTeamId === "BOS",
  );
  // Before contract years (0.8.0) Poeltl -> BOS for Mitchell Robinson was
  // #5 at 85.2. Extension discount (0.9.0) dropped it to #6 at 79.8;
  // reported-out health suppression (0.10.0, movability 0.63 -> 0.441)
  // pushed it out of the top 10; fit scoring + standings (0.11.0) left
  // Poeltl -> BOS at #11 and Poeltl -> MEM at #14. The heuristic surplus
  // default + common-sense protection (0.12.0) reprice the feed's
  // fairness: Poeltl -> BOS leaves the top 15, Poeltl -> MEM is #15.
  // 0.12.1 inefficiency/availability tuning reprices Barrett packages
  // above him: Poeltl -> MEM moves to #14. 0.12.2 duplicate-variant
  // collapse + young-rebuild filler protection remove packages above
  // him (Hunter/Kuzma pick variants, Charlotte/Milwaukee youth ballast):
  // Poeltl -> MEM moves to #10. 0.13.0 consolidation seeds insert
  // Ingram/Markkanen/LaVine routes above him: Poeltl -> MEM is #14.
  // 0.15.0 archetype similarity penalizes replica deals above him
  // (Ingram-for-Barrett, Kuzma, Markkanen-via-Quickley): Poeltl -> MEM
  // moves to #11. 0.16.0 unlikely-bonus apron relief makes more
  // Barrett packages legal above him (Hunter filler variants):
  // Poeltl -> MEM is #13. 0.18.0 lineup fit inserts the Scoot
  // lineup-need deal above him: Poeltl -> MEM is #14.
  // 0.25.0 absorption routes insert above him and the wider feed
  // surfaces Poeltl->BOS at #22 — still out of the top 15.
  assert.ok(
    poeltlBos === -1 || poeltlBos >= 15,
    `Poeltl->BOS at #${poeltlBos + 1}, expected out of top 15`,
  );
  const poeltlMem = feed.trades.findIndex(
    (t) => t.headline.playerId === "jakob-poeltl" && t.partnerTeamId === "MEM",
  );
  // 0.23.0 defence repricing + fairness demotion: Poeltl->MEM reads
  // theft and sorts below even/lean, out of the top 15. Dec 31, 2026
  // snapshot refresh (Poeltl returned Dec 26, December trades applied,
  // standings through Dec 30): Poeltl->MEM is #17. 0.25.0 absorption
  // inserts Barrett->CHA and Poeltl->MEM (absorption, #21) routes:
  // the sell-shaped Poeltl->MEM is #20. 0.26.0 sign-and-trade
  // seeds + standings-slot pick repricing insert one more route
  // above him: #21. 0.26.1 Davis trade applied (GSW/WAS rosters and
  // payrolls move): one more route above him, #22. 0.26.2 Jan 1,
  // 2027 fit/standings refresh (games through Dec 31): two more
  // routes above him, #24.
  assert.equal(poeltlMem, 23, `Poeltl->MEM at #${poeltlMem + 1}, expected #24`);
  const poeltl = feed.trades.find((t) => t.headline.playerId === "jakob-poeltl")!;
  assert.deepEqual(poeltl.headline.contract, {
    yearsRemaining: 4,
    freeAgencyYear: 2030,
    expiring: false,
    extensionSigned: true,
    extensionEligible: false,
  });
  assert.match(poeltl.rationale.join("\n"), /signed extension on the books/);
  // Barrett is expiring: rationale says so, headline flags it.
  const barrett = feed.trades.find((t) => t.headline.playerId === "rj-barrett")!;
  assert.equal(barrett.headline.contract!.expiring, true);
  assert.match(barrett.rationale.join("\n"), /expiring contract \(free agent summer 2027\)/);
  assert.match(feed.diagnostics.signalsUsed.join("\n"), /contract length/);
  assert.doesNotMatch(feed.diagnostics.missingSignals.join("\n"), /contract years/);
});

test("generation: extension-eligible flag and market preference in rationale", () => {
  // Gradey Dick (LAC) is unsigned rookie-scale extension-eligible.
  const feed = generateTrades(state, { focusPlayerId: "gradey-dick", maxResults: 3 });
  assert.ok(feed.trades.length > 0);
  assert.equal(feed.trades[0]!.headline.contract!.extensionEligible, true);
  assert.match(feed.trades[0]!.rationale.join("\n"), /extension-eligible/);

  const preferred = generateTrades(state, {
    focusTeamId: "TOR",
    focusPlayerId: "rj-barrett",
    maxResults: 5,
    values: {
      "rj-barrett": {
        valueDollars: 27_000_000,
        marketPreference: { preferredTeamIds: ["MEM"], avoidTeamIds: ["BOS"] },
      },
    },
  });
  const mem = preferred.trades.find((t) => t.partnerTeamId === "MEM");
  if (mem) {
    assert.match(mem.rationale.join("\n"), /caller-asserted market preference/i);
  }
});

test("teamSignals contract signals for Toronto", () => {
  const signals = teamSignals(state, "TOR");
  assert.equal(signals.contractSignals.modelled, 14);
  assert.equal(signals.contractSignals.unmodelled, 0);
  assert.deepEqual(
    signals.contractSignals.expiring.map((p) => p.playerId),
    ["rj-barrett", "kyle-anderson", "trayce-jackson-davis", "jamison-battle"],
  );
  assert.deepEqual(
    signals.contractSignals.extensionSigned.map((p) => p.playerId).sort(),
    ["jakob-poeltl", "jamal-shead", "kawhi-leonard"],
  );
  assert.deepEqual(signals.contractSignals.extensionEligible, []);
});

test("backward compatibility: state without contract data still works", () => {
  const team = (id: string, players: Player[]): TeamState => ({
    id,
    payroll: 190_000_000,
    hardCap: null,
    rosterCount: 14,
    players,
  });
  const bare: LeagueState = {
    constants: SEASON_2026_27,
    date: "2026-12-24",
    teams: [
      team("AAA", [{ id: "a", name: "A", salary: 20_000_000 }]),
      team("BBB", [{ id: "b", name: "B", salary: 20_000_000 }]),
    ],
  };
  const evaluation = evaluateTrade(bare, {
    sides: [
      { teamId: "AAA", outgoingPlayerIds: ["a"] },
      { teamId: "BBB", outgoingPlayerIds: ["b"] },
    ],
  });
  assert.equal(evaluation.teams[0]!.controlYearsIn, 0);
  assert.deepEqual(evaluation.teams[0]!.controlUnknownPlayerIds.sort(), ["a", "b"]);
  const feed = generateTrades(bare, { focusTeamId: "AAA", maxResults: 2 });
  assert.ok(Array.isArray(feed.trades));
});

test("MCP schemas carry contract + caller assertions; explain_rules documents them", () => {
  const generate = TOOLS.find((t) => t.name === "generate_trades")!;
  const schema = JSON.stringify(generate.inputSchema);
  assert.match(schema, /marketPreference/);
  assert.match(schema, /expectedNextContract/);
  const validate = TOOLS.find((t) => t.name === "validate_trade")!;
  assert.match(JSON.stringify(validate.inputSchema), /yearsRemaining/);
  const rules = callTool("explain_rules", {});
  assert.match(rules.content[0]!.text, /Multi-year surplus/);
  assert.match(rules.content[0]!.text, /extension x0\.7|signed extension x0\.7/);
});
