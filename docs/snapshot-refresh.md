# Snapshot refresh — pipeline audit and daily cadence (0.22.0)

Herman, Dec 30, 2026: "find a way to stay on top of roster data and
contracts. They seem to change daily." The Dec 29 Davis WAS→GSW trade (official Dec 31, applied in 0.26.1)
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
| Guarantees (0.24.0) | Hoops Rumors non-guaranteed list + contract notes for exceptions | guarantee status/amount/date per contract | Low: one list page; 3d budget — Jan 7 waive-by / Jan 10 guarantee decisions must be picked up daily that week |
| Trade exceptions (0.25.0) | Sports Bugle cap sheets + derived December-trade netting | amount, expiry, origin; createdDate derived (expiry − 1yr) | Low: rides payroll refresh; 3d budget — expiries cluster at the Feb 11 deadline, use-it-or-lose-it |
| Defence (0.23.0) | Hoops Junkie 2-yr defensive RAPM leaderboard (5 pages, qualified only) | defensiveRapm2yr + rank | Low-medium: direct fetch bot-blocked (403), read public pages paced; 7d staleness budget |

Every layer is **agent-transcribed from public pages**, not an API
feed — there is no official public NBA contract API, and bulk
scraping these sources daily would breach rate-limit/ToS norms and
still need human/agent reconciliation (apron vs base salary, bonus
classification, dead money). Full daily automation is therefore not
safe; the safe subset below is what ships.

## Daily cadence (from 0.22.0)

A daily morning cron (goal-owned, cba goal workspace) runs:

1. **Shams trigger check** (Herman, Dec 30, 2026: "I like the
   bluesky shams idea"): `node tools/poll-shams-bluesky.mjs` polls
   the Bluesky mirror @shamsbot.bsky.social (did:plc:sa73fbx3vxzh2fw5pu5wmief,
   bot-labelled, ~96k followers; verified Dec 30 — Davis trade post
   created 2026-12-29T18:23Z, indexed ~3 min later) via the public
   AT Protocol API, no auth. It classifies posts since the persisted
   cursor (`~/workspace/goals/cba-lib-publish-hosted-mcp-deploy/hidden_files/shams-bluesky-cursor.json`)
   as material (trade/signing/extension/release/major injury) vs
   noise (promo/repost/rumour/one-game absence) and emits JSON.
   **A material post is a trigger, never data**: verify against
   official/public sources and reconcile before any snapshot change;
   a Shams post alone never auto-applies. Poller fails soft (ok:false,
   cursor not advanced) and caches checks <5 min apart.
2. **Staleness gate**: `node tools/check-snapshot-staleness.mjs` —
   layer ages vs budgets (payrolls/rosters 3d, health 3d, standings
   3d, guarantees 3d, restrictions 7d, defence 7d, fit 7d, picks 14d).
   Around Jan 7-10 the guarantee layer is the decision: waive-by
   Jan 7, salaries guarantee Jan 10 — refresh it daily that week
   and apply waivers/guarantees as they are reported. Non-zero exit = refresh.
3. **Transaction diff check**: material Shams posts plus reported
   transactions since the payroll layer date. Any verified material
   move not in the snapshot triggers a refresh even inside budget.
4. **Refresh (only when triggered)**: re-transcribe the affected
   layers into `data-raw/`, rebuild, full tests + typecheck.
   Validation gates: build-snapshot consistency checks, payroll
   reconciliation (salary sums vs payroll per team, unmodelled gap
   reported), roster counts, Toronto/Washington fixture cross-check,
   generation sanity scan (top deals read, no theft on top).
5. **Ship only on material change**: patch version bump, npm publish
   (approval waived), MCP redeploy, tradehim regen, verify live.
   No material change = no commit, no publish, no ping.
6. **Ping only on material change**: trade, signing, extension, or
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
  daily, not live. The Shams mirror is unofficial (third-party bot
  reposting X; observed lag ~1-5 min, but X-only posts, deletions,
  or bot downtime can miss/delay items) — hence trigger-only.
- Deadline week (Feb 2027, deadline Feb 11): hourly Shams polls are
  cheap (one public API call, cached, zero credits) but each hourly
  cron run is an agent run; proposed, not scheduled — Herman's call.
  A sane shape: hourly Feb 9-11, ping only on verified material
  change, snapshot refresh still gated by reconciliation.
- After the Feb 11, 2027 deadline, cadence can drop back to weekly.
