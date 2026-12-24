/**
 * Historical replay validation: real completed trades reconstructed from
 * public sources (Hoops Rumors, SalarySwish, Basketball-Reference, Sports
 * Business Classroom apron trackers, RealGM) and run through validateTrade.
 * Fixtures with per-figure sources live in the repo under
 * data-raw/replay/*.json; tests/replay.test.ts asserts these verdicts.
 *
 * Accuracy is "partial" for every entry: trade terms and moved salaries
 * are exact/sourced, but pre-trade Apron Team Salary is generally derived
 * (reported distance-to-tax/apron, or end-of-season tracker minus the
 * trade delta) and roster counts are estimated where noted. A legal
 * verdict therefore proves the modelled rules accept the real
 * construction on sourced figures — not that every input was exact.
 *
 * 17 of 18 replay legal. The one disagreement (Middleton/Kuzma) is a
 * documented data gap, not an engine verdict on the real deal.
 */

export interface ReplayEntry {
  slug: string;
  title: string;
  /** ISO completion date. */
  date: string;
  season: string;
  teams: string[];
  /** Engine verdict on the reconstruction. */
  verdict: "legal" | "illegal-known-data-gap";
  accuracy: "partial";
  /** What the replay proved, and what it could not check. */
  notes: string;
}

export const REPLAY_VALIDATION: ReplayEntry[] = [
  {
    slug: "bridges-2024-07-06",
    title: "Mikal Bridges trade (BKN-NYK)",
    date: "2024-07-06",
    season: "2024-25",
    teams: ["BKN", "NYK"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Five firsts + 2028 swap pass Stepien on NYK inventory (2025/2027/2029/2031 out, 2026/2028/2030 retained). Milton sign-and-trade BYC warning fires; BKN absorbing Bogdanovic into a prior-season TPE and NYK second-apron hard cap after match reporting. Created-TPE amount differs by ~$95k from the reported $23.3M Bridges exception (aggregate netting).",
  },
  {
    slug: "2024-07-08-demar-derozan-sign-and-trade-chi-sac-sas",
    title: "DeMar DeRozan sign-and-trade (CHI-SAC-SAS)",
    date: "2024-07-08",
    season: "2024-25",
    teams: ["CHI", "SAC", "SAS"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "3-year S&T, first year guaranteed, SAC hard-capped at first apron after; SAS cap-room absorption of Barnes; $2M cash to CHI within limit. SAS 16-man July roster legal under offseason 21-man limit. CHI payrollAfter understated (DeRozan was a free agent, not on CHI books pre-trade — payroll convention).",
  },
  {
    slug: "2024-07-19-ziaire-williams-tpe-mem-bkn",
    title: "Ziaire Williams absorbed into Royce O'Neale TPE (MEM-BKN)",
    date: "2024-07-19",
    season: "2024-25",
    teams: ["BKN", "MEM"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Williams $6,133,005 absorbed into $9.5M TPE. Created-exception amounts differ from reporting (engine nets Diakite's incoming salary; reported MEM exception was the full Williams salary) — aggregate-netting simplification.",
  },
  {
    slug: "towns-2024-10-02",
    title: "Karl-Anthony Towns three-team trade (MIN-NYK-CHA)",
    date: "2024-10-02",
    season: "2024-25",
    teams: ["MIN", "NYK", "CHA"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "100% matching above first apron for NYK (Randle full trade bonus counted for MIN); $7.2M cash just under $7.24M limit; three minimum-plus sign-and-trades absorbed by CHA room exception (kind: room); preseason 16-17 man rosters legal under offseason limit. DET protected first to MIN does not strand MIN Stepien years.",
  },
  {
    slug: "2025-02-01-mo-bamba-minimum-lac-uta",
    title: "Mo Bamba minimum absorbed via minimum exception (LAC-UTA)",
    date: "2025-02-01",
    season: "2024-25",
    teams: ["LAC", "UTA"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Bamba and Mills veteran minimums exempt from matching both ways; UTA expanded-matching hard-cap trigger (first apron) fires. Cash amount LAC->UTA unsourced and omitted.",
  },
  {
    slug: "doncic-davis-2025-02-02",
    title: "Luka Doncic / Anthony Davis three-team trade (DAL-LAL-UTA)",
    date: "2025-02-02",
    season: "2024-25",
    teams: ["DAL", "LAL", "UTA"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "LAL 100% match above first apron excluding Morris minimum ($54,031,940 in vs $54,242,137 out); Davis kicker waived; Hood-Schifino into UTA room exception; UTA waived Bamba for roster room (waivedCount); LAL 2029 first passes Stepien against 2027 conditional inventory. Value fairness is a separate question — see evaluate_trade theft band.",
  },
  {
    slug: "fox-lavine-2025-02-03",
    title: "De'Aaron Fox / Zach LaVine three-team trade (SAC-SAS-CHI)",
    date: "2025-02-03",
    season: "2024-25",
    teams: ["SAC", "SAS", "CHI"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "LaVine partial trade bonus counted for SAC; SAS expanded matching within cushion, first-apron hard-cap trigger; CHI waived Craig and Duarte (waivedCount 2). Real per-player TPE structuring (Huerter into TPE, ~$17.1M LaVine exception created) not reconstructed — aggregate totals still match, created-TPE amounts differ.",
  },
  {
    slug: "2025-02-06-butler-warriors",
    title: "Jimmy Butler five-team trade (MIA-GSW-UTA-DET-TOR)",
    date: "2025-02-06",
    season: "2024-25",
    teams: ["GSW", "MIA", "DET", "UTA", "TOR"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "All nine movements; GSW finishes under pre-existing first-apron hard cap; DET/UTA waivers encoded (Moore, Hood-Schifino). MIA cash amounts unsourced and omitted; Butler $407k bonus reportedly waived, not modelled; Stepien unchecked (incomplete first-round inventories).",
  },
  {
    slug: "2025-02-06-hunter-cavaliers",
    title: "De'Andre Hunter to Cleveland (ATL-CLE)",
    date: "2025-02-06",
    season: "2024-25",
    teams: ["CLE", "ATL"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Legal, but hard-cap consequence differs: reality hard-capped CLE at the FIRST apron (structured as expanded exception against LeVert alone, generating an $8.5M Niang TPE); aggregate matching sees out > in and reports second-apron aggregation trigger + $3.42M created exception. Per-player decomposition simplification, documented in README.",
  },
  {
    slug: "2025-02-06-middleton-kuzma",
    title: "Khris Middleton / Kyle Kuzma four-team trade (MIL-WAS-NYK-SAS)",
    date: "2025-02-06",
    season: "2024-25",
    teams: ["MIL", "WAS", "NYK", "SAS"],
    verdict: "illegal-known-data-gap",
    accuracy: "partial",
    notes:
      "The one disagreement: WAS salary matching short by $71,727 on modelled figures. Attributed to unmodelled likely incentives in Kuzma's outgoing salary (his apron hit exceeded base salary; Middleton's $666,667 likely bonus also became unlikely). MIL half validates the key rule: ~$6.5M above second apron before, aggregating Middleton+Johnson+Wright and sending $7.13M cash legal because MIL finished below the second apron. Kuzma partial kicker modelled at effective rate.",
  },
  {
    slug: "bane-2025-06-15",
    title: "Desmond Bane trade (MEM-ORL)",
    date: "2025-06-15",
    season: "2024-25",
    teams: ["MEM", "ORL"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "100% match; ORL sending 2025/2026/2028/2030 firsts + 2029 swap passes Stepien only under the June-window rule (imminent draft is current, not future) — replay caught and fixed an engine bug here. Next-season hard-cap test for post-season trades (2025-26 aprons) not modelled; 2025-26 salaries also match 100%.",
  },
  {
    slug: "2025-06-30-lakers-bulls-cash-draft-picks",
    title: "Lakers buy up in draft: No.55 + $2.5M cash for No.45 (LAL-CHI)",
    date: "2025-06-30",
    season: "2024-25",
    teams: ["LAL", "CHI"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Cash-for-pick-rights: $2.5M within LAL season cash limit ($4.74M left after, sourced); draft rights move at zero salary. Payrolls are end-of-season figures, not June 30 snapshots.",
  },
  {
    slug: "durant-2025-07-06",
    title: "Kevin Durant trade, PHX-HOU core of seven-team deal",
    date: "2025-07-06",
    season: "2025-26",
    teams: ["PHX", "HOU"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Core only: final deal was seven teams (Capela sign-and-trade etc. excluded and itemised in fixture). Exact 100% match both ways above second apron for PHX. HOU hard-cap trigger reported as second apron (aggregation); reality was first apron via Capela S&T — consequence of modelling the core only.",
  },
  {
    slug: "2025-07-06-mccollum-poole",
    title: "CJ McCollum / Jordan Poole three-team trade (WAS-NOP-HOU)",
    date: "2025-07-06",
    season: "2025-26",
    teams: ["WAS", "NOP", "HOU"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "WAS 125% expanded matching within $57k of ceiling, first-apron trigger; NOP above first apron before, takes back 86% and finishes below it. Poole unlikely incentives (apron-only) not modelled.",
  },
  {
    slug: "2025-07-07-holiday-simons",
    title: "Jrue Holiday / Anfernee Simons (BOS-POR)",
    date: "2025-07-07",
    season: "2025-26",
    teams: ["BOS", "POR"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Straight 1-for-1 as finally completed (reported seconds removed after medical review); BOS above second apron taking back less, created exception $4,721,429; POR expanded matching first-apron trigger.",
  },
  {
    slug: "2025-07-07-porzingis-hawks",
    title: "Kristaps Porzingis three-team trade (BOS-ATL-BKN)",
    date: "2025-07-07",
    season: "2025-26",
    teams: ["BOS", "ATL", "BKN"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Completed in 2025-26 league year; BOS ducking below second apron, created exception $22,531,707; ATL expanded matching first-apron trigger; BKN cap-space absorption + $1.1M cash. BKN payrollBefore is an unsourced estimate (only under-cap status sourced).",
  },
  {
    slug: "2026-02-05-anthony-davis-dal-was-cha",
    title: "Anthony Davis to Washington (DAL-WAS-CHA three-team)",
    date: "2026-02-05",
    season: "2025-26",
    teams: ["WAS", "DAL", "CHA"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "WAS absorption stack modelled: Valanciunas TPE (Hardy) + non-taxpayer MLE (Russell, absorbed portion only) + minimum exception (Exum) — replay motivated exception kinds in the engine. DAL created-exception amount differs from reported $20,830,154 Davis TPE (aggregate netting). Davis kicker status unverified.",
  },
  {
    slug: "2026-09-14-kawhi-leonard-tor-lac",
    title: "Kawhi Leonard returns to Toronto (TOR-LAC)",
    date: "2026-09-14",
    season: "2026-27",
    teams: ["TOR", "LAC"],
    verdict: "legal",
    accuracy: "partial",
    notes:
      "Leonard $50.3M (15% kicker waived in full) for Ingram + Dick + 2031/2033 unprotected firsts + 2027 swap + seconds; TOR expanded matching hard-caps at first apron, finishing at Dec 6 apron payroll $208,051,402; LAC created exception $3,168,489 vs reported $3,168,490. Payrolls derived from Dec figures; LAC pick inventory omitted (forfeiture web), Stepien checked for TOR only via snapshot-era holdings in fixture.",
  },
];

export const REPLAY_SUMMARY = {
  trades: REPLAY_VALIDATION.length,
  legal: REPLAY_VALIDATION.filter((r) => r.verdict === "legal").length,
  illegalKnownDataGap: REPLAY_VALIDATION.filter(
    (r) => r.verdict === "illegal-known-data-gap",
  ).length,
  accuracy:
    "partial for all: terms/salaries sourced exact; pre-trade apron payroll derived; roster counts estimated where noted",
  bugsFixedByReplay: [
    "Offseason/preseason roster maximum is 21, not 15, and the 13-man minimum warning only binds in-season (DeRozan July roster, Towns preseason rosters).",
    "Stepien future-draft window starts after the imminent draft in the June post-season window (Bane deal sent 2025+2026 firsts legally).",
    "MLE/room/BAE exceptions can absorb traded players (2023 CBA) with exact-amount absorption and first/second-apron hard-cap triggers (Davis-to-Washington MLE absorption; room-exception absorptions in Doncic/Towns/Middleton deals).",
    "Waivers to make roster room are part of real deadline deals (TeamTradeSide.waivedCount; Butler/Fox/Doncic deals).",
  ],
  knownDisagreements: [
    "Middleton/Kuzma: WAS matching short $71,727 on modelled figures — unmodelled likely incentives in Kuzma's outgoing salary (data gap).",
    "Hunter: legal, but aggregate matching reports second-apron aggregation trigger where per-player structuring hard-capped Cleveland at the first apron and created a larger TPE (decomposition simplification).",
    "Created trade-exception amounts are netted per team, so they differ from reported per-player exceptions in multi-player deals (Fox, Davis 2026, Ziaire Williams, Bridges).",
  ],
};
