# Snapshot refresh — pipeline audit and daily cadence (0.22.0)

Herman, Dec 30, 2026: "find a way to stay on top of roster data and
contracts. They seem to change daily." The Dec 29 Davis WAS→GSW trade
landed in a snapshot whose payroll layer dated to Dec 6. This doc is
the audit and the operating procedure.

## Pipeline as built

`data-raw/*.json` (transcribed sources) → `node tools/build-snapshot.mjs`
→ `src/data/2026-27.ts` (generated, never hand-edited; build fails
loudly on duplicate ids, salary sums over payroll, roster-count
mismatches, missing pick cells).

| Layer | Source | Fields | Refresh cost |
|---|---|---|---|
| Payrolls/rosters | Sports Bugle cap sheets (30 pages) | Apron Team Salary, hard caps, rosters, current salaries, kickers, minimum flags, TPEs | High: 30 pages re-transcribed |
| Contracts | Basketball-Reference contracts + Massiveball options + Hoops Rumors extensions | salariesByYear, options, extensions, freeAgencyYear | High |
| Restrictions | JJNBA tracker + Hoops Rumors | eligibility dates, aggregation locks, veto, poison pill | Medium |
| Picks | RealGM future drafts | held/conditional, protections/swaps prose | Medium |
| Draft rights | Basketball-Reference | stash list | Low |
| Health | ESPN/CBS injury lists via FantasyEdge | status, return estimates | Medium |
| Fit/standings | Basketball-Reference tables | mpg/usage/TS, records | Medium |

Every layer is **agent-transcribed from public pages**, not an API
feed — there is no official public NBA contract API, and bulk
scraping these sources daily would breach rate-limit/ToS norms and
still need human/agent reconciliation (apron vs base salary, bonus
classification, dead money). Full daily automation is therefore not
safe; the safe subset below is what ships.

## Daily cadence (from 0.22.0)

A daily morning cron (goal-owned, cba goal workspace) runs:

1. **Staleness gate**: `node tools/check-snapshot-staleness.mjs` —
   layer ages vs budgets (payrolls/rosters 3d, health 3d, standings
   3d, restrictions 7d, fit 7d, picks 14d). Non-zero exit = refresh.
2. **Transaction diff check**: check reported transactions since the
   payroll layer date (trades, signings, waivers, extensions, major
   injuries) from reputable reporting. Any material move not in the
   snapshot triggers a refresh even inside budget.
3. **Refresh (only when triggered)**: re-transcribe the affected
   layers into `data-raw/`, rebuild, full tests + typecheck.
   Validation gates: build-snapshot consistency checks, payroll
   reconciliation (salary sums vs payroll per team, unmodelled gap
   reported), roster counts, Toronto/Washington fixture cross-check,
   generation sanity scan (top deals read, no theft on top).
4. **Ship only on material change**: patch version bump, npm publish
   (approval waived), MCP redeploy, tradehim regen, verify live.
   No material change = no commit, no publish, no ping.
5. **Ping only on material change**: trade, signing, extension, or
   major injury applied — one short message naming what moved.
   Silence otherwise. Source unreachable/structure changed = report
   plainly, never force numbers.

Pace all source requests; stop on blocks/429s and report.

## Limits, plainly

- Between refreshes the snapshot is a dated photograph; metadata
  carries per-layer as-of dates and every surface labels them.
- Transcription is single-source per layer (accuracy tier B);
  cross-checks catch arithmetic, not a source's own error.
- A trade reported after the morning check waits for the next run —
  daily, not live. Trade-deadline week may justify a second run;
  Herman's call.
- After the Feb 11, 2027 deadline, cadence can drop back to weekly.
