#!/usr/bin/env node
// Daily snapshot staleness check (0.22.0). Herman, Dec 30, 2026:
// "find a way to stay on top of roster data and contracts. They seem
// to change daily" — the Dec 29 Davis WAS->GSW trade was not in a
// snapshot whose payroll layer dated to Dec 6.
//
// What this does, safely and offline: reads the generated snapshot
// metadata, reports the age of every data layer, and exits non-zero
// when a layer exceeds its freshness budget. It does NOT scrape:
// sources are transcribed by an agent/human following
// docs/snapshot-refresh.md (pace requests, respect ToS/rate limits,
// stop on blocks). The daily cron runs this first; a stale layer or
// a reported material transaction (trade/signing/extension/major
// injury since the layer date) triggers the refresh pipeline.
//
// Usage: node tools/check-snapshot-staleness.mjs [--json] [--today=YYYY-MM-DD]
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, "..", "src", "data", "2026-27.ts"), "utf8");
const metaBlock = src.slice(src.indexOf("LEAGUE_2026_27_SNAPSHOT_META"));
const grab = (key) => {
  const m = new RegExp(`"${key}":\\s*"([^"]+)"`).exec(metaBlock);
  return m ? m[1] : null;
};
const args = process.argv.slice(2);
const todayArg = args.find((a) => a.startsWith("--today="))?.slice(8);
const today = todayArg ? new Date(todayArg + "T12:00:00Z") : new Date();
const ageDays = (iso) =>
  iso ? Math.floor((today - new Date(iso + "T12:00:00Z")) / 86_400_000) : null;

// Freshness budgets (days). Rosters/contracts/injuries move daily in
// trade season; picks move only on trades; fit stats drift slowly.
const LAYERS = [
  ["payrollsAsOf", "payrolls/rosters/salaries", 3],
  ["restrictionsAsOf", "trade restrictions", 7],
  ["healthAsOf", "injury status", 3],
  ["fitAsOf", "fit stats", 7],
  ["defenceAsOf", "defensive RAPM", 7],
  ["guaranteesAsOf", "guarantee structure (Jan 10 decisions)", 3],
  ["tradeExceptionsAsOf", "trade exceptions (amount/expiry/origin)", 3],
  ["standingsAsOf", "standings", 3],
  ["picksAsOf", "draft picks", 14],
];
const layers = LAYERS.map(([key, label, budget]) => {
  const asOf = grab(key);
  const age = ageDays(asOf);
  return { key, label, asOf, ageDays: age, budgetDays: budget, stale: age === null || age > budget };
});
const stale = layers.filter((l) => l.stale);
if (args.includes("--json")) {
  console.log(JSON.stringify({ today: today.toISOString().slice(0, 10), layers, stale: stale.map((l) => l.key) }, null, 2));
} else {
  for (const l of layers)
    console.log(`${l.stale ? "STALE" : "ok   "} ${l.label}: as of ${l.asOf ?? "unknown"} (${l.ageDays ?? "?"}d old, budget ${l.budgetDays}d)`);
  console.log(
    stale.length
      ? `\n${stale.length} layer(s) stale — run the refresh pipeline (docs/snapshot-refresh.md).`
      : "\nAll layers within budget. Still check transactions since the payroll date before trusting rosters.",
  );
}
process.exit(stale.length ? 1 : 0);
