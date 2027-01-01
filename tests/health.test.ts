import assert from "node:assert/strict";
import { test } from "node:test";
import { SEASON_2026_27 } from "../src/constants.ts";
import {
  LEAGUE_2026_27_SNAPSHOT_META,
  leagueSnapshot2026_27,
} from "../src/data/2026-27.ts";
import { MOVABILITY_HEALTH_FACTORS, generateTrades, teamSignals } from "../src/generate.ts";
import type { LeagueState, Player, TeamState } from "../src/types.ts";
import { availabilityDiscount, valuePlayer } from "../src/value.ts";

/**
 * 0.10.0 health layer: Player.health in the snapshot (reported status as
 * of Dec 31, 2026 + 3-season games-missed history for the top 100
 * salaries), the value model's availability discount, and generation
 * movability suppression / filler protection. Absence of health means
 * unknown — never asserted healthy.
 */

const state = leagueSnapshot2026_27();
const player = (teamId: string, playerId: string): Player => {
  const found = state.teams
    .find((t) => t.id === teamId)!
    .players.find((p) => p.id === playerId);
  assert.ok(found, `${playerId} on ${teamId}`);
  return found;
};

test("snapshot health coverage: 100 status, 100 history, none asserted healthy", () => {
  const all = state.teams.flatMap((t) => t.players);
  assert.equal(all.length, 434);
  const withStatus = all.filter((p) => p.health?.status);
  assert.equal(withStatus.length, 100); // Vukcevic waived Dec 31
  // Jan 1, 2027: Podziemski questionable -> out (oblique strain).
  assert.equal(withStatus.filter((p) => p.health!.status === "questionable").length, 23);
  assert.equal(withStatus.filter((p) => p.health!.status === "out").length, 72);
  assert.equal(withStatus.filter((p) => p.health!.status === "season-ending").length, 5);
  // Absence of a listing is unknown, never healthy.
  assert.equal(all.filter((p) => p.health?.status === "healthy").length, 0);
  // Deliberately unlisted: Caruso and Wiggins are absent from the
  // Dec 31 injury lists (unknown, not asserted healthy).
  assert.equal(player("OKC", "alex-caruso").health?.status, undefined);
  assert.equal(player("MIA", "andrew-wiggins").health?.status, undefined);

  const withHistory = all.filter((p) => p.health?.history?.length);
  assert.equal(withHistory.length, 100);
  // History bound is exactly the top 100 by snapshot salary.
  const minHistorySalary = Math.min(...withHistory.map((p) => p.salary));
  const maxNoHistorySalary = Math.max(
    ...all.filter((p) => !p.health?.history?.length).map((p) => p.salary),
  );
  assert.ok(minHistorySalary > maxNoHistorySalary);
  for (const p of withHistory) {
    assert.equal(p.health!.history!.length, 3, p.id);
    assert.equal(
      p.health!.gamesMissedLast3Seasons,
      p.health!.history!.reduce((s, h) => s + h.gamesMissed, 0),
      p.id,
    );
    for (const h of p.health!.history!) {
      assert.equal(h.gamesMissed, 82 - h.gamesPlayed!, `${p.id} ${h.season}`);
    }
  }
  assert.equal(LEAGUE_2026_27_SNAPSHOT_META.healthAsOf, "2026-12-31");
  assert.match(String(LEAGUE_2026_27_SNAPSHOT_META.coverage.health), /100 of 434/);
});

test("Kawhi / Barnes / Poeltl as modelled from Dec 31 reporting", () => {
  const kawhi = player("TOR", "kawhi-leonard").health!;
  assert.equal(kawhi.status, "out"); // not season-ending: return expected
  assert.match(kawhi.injury!, /arthroscopic surgery to address swelling in left knee/);
  assert.equal(kawhi.since, "2026-10-23");
  assert.match(kawhi.expectedReturn!, /2027-02-26.*after the All-Star break/);
  assert.equal(kawhi.gamesMissedLast3Seasons, 76);

  const barnes = player("TOR", "scottie-barnes").health!;
  assert.equal(barnes.status, "out");
  assert.match(barnes.injury!, /right knee hyperextension\/strain; no structural damage/);
  assert.equal(barnes.since, "2026-12-16");
  assert.equal(barnes.expectedReturn, "2027-01-05"); // ESPN estimate, slipped from Dec 28
  assert.equal(barnes.gamesMissedLast3Seasons, 41);

  // Poeltl returned Dec 26, 2026: no current status (unknown, not
  // asserted healthy), history retained.
  const poeltl = player("TOR", "jakob-poeltl").health!;
  assert.equal(poeltl.status, undefined);
  assert.equal(poeltl.gamesMissedLast3Seasons, 93);
});

const synthetic = (health?: Player["health"]): Player => ({
  id: "synthetic",
  name: "Synthetic",
  salary: 20_000_000,
  ...(health ? { health } : {}),
});

test("availabilityDiscount fractions by status and history", () => {
  // No health modelled: unknown, no discount. Disabled: no discount.
  assert.equal(availabilityDiscount(synthetic()).fraction, 0);
  assert.equal(
    availabilityDiscount(synthetic({ status: "out" }), { availabilityDiscount: false }).fraction,
    0,
  );
  assert.equal(availabilityDiscount(synthetic({ status: "healthy" })).fraction, 0);
  assert.equal(availabilityDiscount(synthetic({ status: "questionable" })).fraction, 0.05);
  assert.equal(availabilityDiscount(synthetic({ status: "out" })).fraction, 0.35);
  assert.equal(availabilityDiscount(synthetic({ status: "season-ending" })).fraction, 0.75);
  // Dated return scales by horizon: 17 days of a 170-day season = 10%.
  const dated = availabilityDiscount(
    synthetic({ status: "out", expectedReturn: "2027-01-10", asOf: "2026-12-24" }),
    { valuationDate: "2026-12-24" },
  );
  assert.ok(Math.abs(dated.fraction - 0.1) < 1e-3, dated.detail); // fractions round to 3dp
  // History: 123 missed of 246 (50%) vs ~14.6% baseline, half weight.
  const historyOnly = availabilityDiscount(
    synthetic({
      history: [
        { season: "2023-24", gamesMissed: 41 },
        { season: "2024-25", gamesMissed: 41 },
        { season: "2025-26", gamesMissed: 41 },
      ],
      gamesMissedLast3Seasons: 123,
    }),
  );
  assert.equal(historyOnly.statusFraction, 0);
  assert.ok(Math.abs(historyOnly.historyFraction - (0.5 - 12 / 82) * 0.5) < 1e-3);
  // Combined multiplicatively and capped.
  const combined = availabilityDiscount(
    synthetic({ status: "season-ending", gamesMissedLast3Seasons: 246 }),
  );
  assert.ok(combined.fraction <= 0.85, combined.detail);
  // Caller tuning.
  assert.equal(
    availabilityDiscount(synthetic({ status: "questionable" }), {
      availabilityDiscount: { questionableFraction: 0.2 },
    }).fraction,
    0.2,
  );
});

test("valuePlayer: caller + production defaults discounted, salary-as-value is not", () => {
  const barnes = player("TOR", "scottie-barnes");
  const discounted = valuePlayer(barnes, {
    values: { "scottie-barnes": { valueDollars: 60_000_000 } },
  });
  const undiscounted = valuePlayer(barnes, {
    values: { "scottie-barnes": { valueDollars: 60_000_000 } },
    availabilityDiscount: false,
  });
  assert.equal(undiscounted.currentSeasonSurplus, 60_000_000 - 41_754_690);
  assert.ok(discounted.currentSeasonSurplus < undiscounted.currentSeasonSurplus);
  assert.ok(discounted.availability!.fraction > 0);
  assert.ok(discounted.availability!.discountDollars > 0);
  assert.match(discounted.detail, /availability discount/);

  // Default production model (0.12.0): gross is a healthy-role price,
  // so the current-status fraction discounts it (history term excluded
  // — season-to-date role already reflects past absence).
  const fallback = valuePlayer(barnes, { ageCurve: false });
  assert.equal(fallback.source, "default-production");
  assert.ok(fallback.availability!.discountDollars > 0, fallback.detail);
  assert.match(fallback.detail, /status fraction only/);
  const fallbackUndiscounted = valuePlayer(barnes, {
    ageCurve: false,
    availabilityDiscount: false,
  });
  assert.ok(fallback.surplus < fallbackUndiscounted.surplus);
  // Salary-as-value fallback: market salary already embeds
  // availability, so no discount unless explicitly forced.
  const salaryFallback = valuePlayer(barnes, {
    ageCurve: false,
    defaultSurplusModel: false,
  });
  assert.equal(salaryFallback.source, "default-salary");
  assert.equal(salaryFallback.surplus, 0, salaryFallback.detail);
  const salaryFallbackDiscounted = valuePlayer(barnes, {
    availabilityDiscount: { applyToDefaultValuation: true },
    ageCurve: false,
    defaultSurplusModel: false,
  });
  assert.ok(salaryFallbackDiscounted.surplus < 0, salaryFallbackDiscounted.detail);
});

test("generation: health suppression, focus floor, rationale, team signals", () => {
  assert.equal(MOVABILITY_HEALTH_FACTORS.questionable, 0.85);
  assert.equal(MOVABILITY_HEALTH_FACTORS.seasonEnding, 0.02);

  // Poeltl headline in Toronto's feed: returned Dec 26, 2026, so no
  // health suppression — movability back to the 0.63 base (0.9.0);
  // rationale cites games-missed history only.
  const feed = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  const poeltl = feed.trades.find((t) => t.headline.playerId === "jakob-poeltl")!;
  assert.ok(Math.abs(poeltl.headline.movability - 0.63) < 1e-9);
  assert.equal(poeltl.headline.health?.status, undefined);
  assert.match(poeltl.rationale.join("\n"), /missed 93 games over the last three/);
  // Barnes/Kawhi stay star-protected out of the team feed.
  assert.ok(!feed.trades.some((t) => t.headline.playerId === "scottie-barnes"));
  assert.ok(!feed.trades.some((t) => t.headline.playerId === "kawhi-leonard"));

  // Focus mode: suppression applies but movability floors at 0.3.
  const kawhiFeed = generateTrades(state, { focusPlayerId: "kawhi-leonard", maxResults: 2 });
  assert.ok(kawhiFeed.trades.length > 0);
  assert.equal(kawhiFeed.trades[0]!.headline.movability, 0.3);
  assert.match(kawhiFeed.trades[0]!.rationale.join("\n"), /floored at 0\.3/);
  const barnesFeed = generateTrades(state, { focusPlayerId: "scottie-barnes", maxResults: 2 });
  // 0.476 health-suppressed (0.10.0), then x0.5 scoring-leader
  // discount (0.12.0: Barnes is Toronto's leading scorer) = 0.238,
  // floored at 0.3 for the explicit focus ask.
  // 0.26.0 pick repricing surfaces a consolidation package above
  // the Barnes-headline deal in his focus feed; the floor assertion
  // is about the Barnes deal itself.
  const barnesDeal = barnesFeed.trades.find(
    (t) => t.headline.playerId === "scottie-barnes",
  )!;
  assert.equal(barnesDeal.headline.movability, 0.3);

  const tor = teamSignals(state, "TOR");
  assert.ok(tor.healthSignals.out.some((p) => p.playerId === "kawhi-leonard"));
  assert.ok(tor.healthSignals.out.some((p) => p.playerId === "scottie-barnes"));
  assert.ok(!tor.healthSignals.out.some((p) => p.playerId === "jakob-poeltl"));
  assert.ok(tor.healthSignals.questionable.some((p) => p.playerId === "immanuel-quickley"));
  assert.ok(tor.healthSignals.salaryOut >= 50_300_000 + 41_754_690);
  assert.ok(tor.healthSignals.historyModelled >= 5);
});

test("generation: long-term-out players are never suggested as filler", () => {
  const P = (id: string, salary: number, health?: Player["health"]): Player => ({
    id,
    name: id,
    salary,
    ...(health ? { health } : {}),
  });
  const team = (id: string, payroll: number, players: Player[]): TeamState => ({
    id,
    name: id,
    payroll,
    hardCap: null,
    rosterCount: 14,
    players,
    picks: [2027, 2028, 2029, 2030].map((year) => ({
      id: `${id.toLowerCase()}-${year}-r1`,
      year,
      round: 1 as const,
      originalTeamId: id,
    })),
  });
  const filler = (prefix: string, n: number, sal: number) =>
    Array.from({ length: n }, (_, i) => P(`${prefix}-f${i}`, sal));
  const syntheticState: LeagueState = {
    constants: SEASON_2026_27,
    date: "2026-12-24",
    teams: [
      team("AAA", 215_000_000, [
        P("aaa-star1", 45_000_000),
        P("aaa-star2", 42_000_000),
        P("aaa-healthy", 20_000_000),
        P("aaa-questionable", 20_000_000, { status: "questionable", injury: "ankle", asOf: "2026-12-24" }),
        P("aaa-seasonending", 20_000_000, { status: "season-ending", injury: "torn ACL", asOf: "2026-12-24" }),
        P("aaa-longout", 18_000_000, { status: "out", injury: "knee surgery", expectedReturn: "2027-03-01", asOf: "2026-12-24" }),
        ...filler("aaa", 8, 3_000_000),
      ]),
      ...["BBB", "CCC", "DDD", "EEE"].map((id) =>
        team(id, 165_000_000, [
          P(`${id.toLowerCase()}-star`, 40_000_000),
          P(`${id.toLowerCase()}-mid`, 19_000_000),
          ...filler(id.toLowerCase(), 10, 5_000_000),
        ]),
      ),
    ],
  };
  const feed = generateTrades(syntheticState, { focusTeamId: "AAA", maxResults: 10 });
  assert.ok(feed.trades.length > 0);
  for (const t of feed.trades) {
    assert.notEqual(t.headline.playerId, "aaa-seasonending");
    assert.notEqual(t.headline.playerId, "aaa-longout");
    for (const m of t.addedMovements) {
      assert.notEqual(m.playerId, "aaa-seasonending", "season-ending suggested as filler");
      assert.notEqual(m.playerId, "aaa-longout", "long-term-out suggested as filler");
    }
  }
  const signals = teamSignals(syntheticState, "AAA");
  assert.equal(signals.healthSignals.modelled, 3);
  assert.equal(signals.healthSignals.unmodelled, 11);
  assert.equal(signals.healthSignals.salaryOut, 38_000_000);
});
