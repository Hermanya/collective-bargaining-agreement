#!/usr/bin/env node
/**
 * Regenerates src/data/2026-27.ts from data-raw/*.json (one file per team,
 * transcribed from the source pages listed in each file), the restrictions
 * overlay in data-raw/restrictions.json, draft rights in
 * data-raw/draft-rights.json (Basketball-Reference active stash list), and
 * draft-pick holdings in
 * data-raw/picks-*.json (RealGM future drafts by team: held + conditional
 * counts and encumbrance descriptions per team/year/round, 2027-2033).
 *
 * Refresh workflow: re-transcribe the source pages into data-raw/, update
 * the restrictions overlay and picks files, run
 * `node tools/build-snapshot.mjs`, run tests.
 * Numbers are never edited in the generated file by hand.
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rawDir = join(root, "data-raw");

const slug = (name) =>
  name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/['.]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

const norm = (name) => slug(name).replace(/-/g, " ");

const teams = readdirSync(rawDir)
  .filter((f) => /^[A-Z]{3}\.json$/.test(f))
  .sort()
  .map((f) => JSON.parse(readFileSync(join(rawDir, f), "utf8")));

if (teams.length !== 30) {
  console.error(`Expected 30 team files, found ${teams.length}`);
  process.exit(1);
}

const restrictions = JSON.parse(readFileSync(join(rawDir, "restrictions.json"), "utf8"));
// Unlikely-bonus overlay (0.16.0): sourced current-season unlikely
// Performance Bonuses (CBA Art. VII §3(d) / §2(e)(1)(i)). Only listed
// players are modelled; absence is unmodelled, never zero.
const incentivesData = JSON.parse(readFileSync(join(rawDir, "incentives.json"), "utf8"));
const incentivesOverlay = new Map(
  incentivesData.players.map((r) => [`${r.teamId}:${norm(r.name)}`, r]),
);
const overlay = new Map();
for (const r of restrictions.players) overlay.set(`${r.teamId}:${norm(r.name)}`, r);

// --- Contract years overlay (0.9.0) ----------------------------------------
// data-raw/contracts.json: salaries by season (Basketball-Reference
// contracts table, Dec 24, 2026), future option markers (Massiveball,
// Dec 24, 2026), signed extensions + unsigned rookie-scale extension
// eligibility (Hoops Rumors trackers). Matching: exact current-salary row
// wins; otherwise the same-team row (snapshot salary is the apron figure
// and can differ from base salary by bonuses); otherwise any row for the
// player (traded between the Dec 6 payroll snapshot and Dec 24). Players
// with no row are gaps, listed in the metadata — never invented.
const contractsData = JSON.parse(readFileSync(join(rawDir, "contracts.json"), "utf8"));
const CONTRACT_NAME_ALIASES = {
  "christian anderson": "Christian Anderson Jr.",
  "nicolas claxton": "Nic Claxton",
  "craig porter": "Craig Porter Jr.",
  "morez johnson": "Morez Johnson Jr.",
  "daron holmes ii": "DaRon Holmes",
  "ronald holland ii": "Ron Holland",
  "gg jackson": "GG Jackson II",
  "nahshon hyland": "Bones Hyland",
  "labaron philon": "Labaron Philon Jr.",
  "robert williams iii": "Robert Williams",
  "hansen yang": "Yang Hansen",
  "airious bailey": "Ace Bailey",
  "alexandre sarr": "Alex Sarr",
  "carlton carrington": "Bub Carrington",
};
const BREF_TEAM_ALIASES = { BRK: "BKN", PHO: "PHX", CHO: "CHA" };
const salaryRowsByPlayer = new Map();
for (const [source, table] of [
  ["basketball-reference", contractsData.salaries],
  ["massiveball-override", contractsData.overrides],
]) {
  for (const [key, salaries] of Object.entries(table)) {
    const [name, team] = key.split("|");
    const list = salaryRowsByPlayer.get(norm(name)) ?? [];
    list.push({ team: BREF_TEAM_ALIASES[team] ?? team, salaries, source });
    salaryRowsByPlayer.set(norm(name), list);
  }
}
const optionsByPlayer = new Map(
  Object.entries(contractsData.options).map(([name, opts]) => [norm(name), opts]),
);
const extensionsByPlayer = new Map(
  Object.entries(contractsData.extensions).map(([name, ext]) => [norm(name), ext]),
);
const extensionEligibleSet = new Set(
  contractsData.extensionEligibleUnsignedRookieScale.map((name) => norm(name)),
);
const contractCoverage = {
  modelled: 0,
  exactSalaryMatch: 0,
  salaryMismatch: [],
  teamMismatch: [],
  gaps: [],
  withOptions: 0,
  withExtension: 0,
  extensionEligible: 0,
  expiring: 0,
};
function contractFor(teamId, player) {
  const key = norm(CONTRACT_NAME_ALIASES[norm(player.name)] ?? player.name);
  const rows = salaryRowsByPlayer.get(key) ?? [];
  const row =
    rows.find((r) => r.salaries[0] === player.salary) ??
    rows.find((r) => r.team === teamId) ??
    rows[0];
  if (!row) {
    contractCoverage.gaps.push(`${player.name} (${teamId})`);
    return undefined;
  }
  contractCoverage.modelled += 1;
  if (row.salaries[0] === player.salary) contractCoverage.exactSalaryMatch += 1;
  else {
    contractCoverage.salaryMismatch.push(
      `${player.name} (${teamId}): snapshot apron salary ${player.salary} vs published base ${row.salaries[0]}`,
    );
  }
  if (row.team !== teamId) {
    contractCoverage.teamMismatch.push(
      `${player.name}: ${teamId} on Dec 31 payrolls, ${row.team} in Dec 24 contract tables`,
    );
  }
  const yearsRemaining = row.salaries.length;
  if (yearsRemaining <= 1) contractCoverage.expiring += 1;
  const options = (optionsByPlayer.get(key) ?? [])
    .filter(([year]) => year >= 2027 && year <= 2026 + yearsRemaining - 1)
    .map(([year, type]) => ({ year, type }));
  if (options.length) contractCoverage.withOptions += 1;
  const extension = extensionsByPlayer.get(key);
  if (extension) contractCoverage.withExtension += 1;
  const extensionEligible = extensionEligibleSet.has(key);
  if (extensionEligible) contractCoverage.extensionEligible += 1;
  return {
    yearsRemaining,
    salariesByYear: row.salaries,
    ...(options.length ? { options } : {}),
    ...(extension ? { extension } : {}),
    ...(extensionEligible ? { extensionEligible: true } : {}),
    freeAgencyYear: 2026 + yearsRemaining,
  };
}


// --- Health overlay (0.10.0) -----------------------------------------------
// data-raw/health.json: current reported status (ESPN/CBS injury lists via
// FantasyEdge, Dec 24, 2026, cross-checked against the WiseguyTeam ESPN
// list; notable overrides in team/reporter language) + games-played history
// for the top 100 snapshot salaries (Basketball-Reference season tables,
// 2023-24/2024-25/2025-26; gamesMissed = 82 - gamesPlayed, any reason).
// Status matching: team + normalised name, falling back to a unique
// name match (moved between the Dec 6 payroll snapshot and Dec 24).
// Unmatched listings (two-way / not on a standard roster) are reported in
// the metadata, never forced. Absence of health = unknown, never healthy.
const healthData = JSON.parse(readFileSync(join(rawDir, "health.json"), "utf8"));
const healthStatusByTeamName = new Map();
const healthStatusByName = new Map();
for (const h of healthData.status) {
  healthStatusByTeamName.set(`${h.teamId}:${norm(h.name)}`, h);
  const list = healthStatusByName.get(norm(h.name)) ?? [];
  list.push(h);
  healthStatusByName.set(norm(h.name), list);
}
const healthCoverage = {
  statusModelled: 0,
  questionable: 0,
  out: 0,
  seasonEnding: 0,
  historyModelled: 0,
  unmatched: [],
  teamMismatch: [],
};
const usedHealthStatus = new Set();
function healthFor(teamId, player) {
  let entry = healthStatusByTeamName.get(`${teamId}:${norm(player.name)}`);
  if (!entry) {
    const byName = healthStatusByName.get(norm(player.name)) ?? [];
    if (byName.length === 1) {
      entry = byName[0];
      healthCoverage.teamMismatch.push(
        `${player.name}: ${teamId} on Dec 31 payrolls, ${entry.teamId} on Dec 24 injury list`,
      );
    }
  }
  const history = healthData.history[player.id];
  if (!entry && !history) return undefined;
  const health = {};
  if (entry) {
    usedHealthStatus.add(entry);
    healthCoverage.statusModelled += 1;
    if (entry.status === "questionable") healthCoverage.questionable += 1;
    else if (entry.status === "out") healthCoverage.out += 1;
    else if (entry.status === "season-ending") healthCoverage.seasonEnding += 1;
    health.status = entry.status;
    if (entry.injury) health.injury = entry.injury;
    if (entry.since) health.since = entry.since;
    if (entry.expectedReturn) health.expectedReturn = entry.expectedReturn;
  }
  if (history) {
    healthCoverage.historyModelled += 1;
    health.history = history;
    health.gamesMissedLast3Seasons = history.reduce((sum, h) => sum + h.gamesMissed, 0);
  }
  health.asOf = healthData.asOf;
  health.source = entry?.source ?? healthData.statusSource;
  if (!entry) {
    health.source =
      "Basketball-Reference season tables (games played; gamesMissed = 82 - gamesPlayed, any reason)";
  }
  return health;
}

// --- Fit overlay (0.11.0) --------------------------------------------------
// data-raw/fit-pergame.json (position, age, games, minutes, points) +
// data-raw/fit-advanced.json (usage rate, true shooting) transcribed from
// Basketball-Reference 2026-27 per-game/advanced tables (through Dec 31,
// 2026), and data-raw/fit-standings.json (record + conference rank).
// Matching: name (with the contract aliases) + team, falling back to a
// unique name match (moved between Dec 31 payrolls and Dec 31 tables).
// Players with no row (not yet played / not in the tables) are gaps,
// listed in metadata — never invented. Statistics are facts, not ratings.
const fitPergame = JSON.parse(readFileSync(join(rawDir, "fit-pergame.json"), "utf8"));
const fitAdvanced = JSON.parse(readFileSync(join(rawDir, "fit-advanced.json"), "utf8"));
const fitStandings = JSON.parse(readFileSync(join(rawDir, "fit-standings.json"), "utf8"));
// Defence overlay (0.23.0): Hoops Junkie 2-year defensive RAPM,
// qualified players only; absence = unknown.
const defenceData = JSON.parse(readFileSync(join(rawDir, "defence.json"), "utf8"));
const defenceByName = new Map(defenceData.players.map((r) => [norm(r.name), r]));
let defenceModelled = 0;
function fitIndex(table) {
  const byTeamName = new Map();
  const byName = new Map();
  for (const [key, row] of Object.entries(table.players)) {
    const [name, team] = key.split("|");
    const teamId = BREF_TEAM_ALIASES[team] ?? team;
    byTeamName.set(`${teamId}:${norm(name)}`, row);
    const list = byName.get(norm(name)) ?? [];
    list.push({ teamId, row });
    byName.set(norm(name), list);
  }
  return { byTeamName, byName };
}
const pergameIndex = fitIndex(fitPergame);
const advancedIndex = fitIndex(fitAdvanced);
const fitCoverage = {
  modelled: 0,
  withUsage: 0,
  gaps: [],
  teamMismatch: [],
};
function fitRow(index, teamId, player) {
  const key = norm(CONTRACT_NAME_ALIASES[norm(player.name)] ?? player.name);
  const direct = index.byTeamName.get(`${teamId}:${key}`);
  if (direct) return { row: direct, teamId };
  const byName = index.byName.get(key) ?? [];
  if (byName.length === 1) return byName[0];
  // Multiple team rows (traded): prefer the row with most games.
  if (byName.length > 1) {
    return [...byName].sort((a, b) => (b.row.games ?? 0) - (a.row.games ?? 0))[0];
  }
  return undefined;
}
function fitFor(teamId, player) {
  const pg = fitRow(pergameIndex, teamId, player);
  const adv = fitRow(advancedIndex, teamId, player);
  if (!pg && !adv) {
    fitCoverage.gaps.push(`${player.name} (${teamId})`);
    return undefined;
  }
  fitCoverage.modelled += 1;
  if (adv?.row.usageRate !== undefined) fitCoverage.withUsage += 1;
  const sourceTeam = pg?.teamId ?? adv?.teamId;
  if (sourceTeam && sourceTeam !== teamId) {
    fitCoverage.teamMismatch.push(
      `${player.name}: ${teamId} on Dec 31 payrolls, ${sourceTeam} in Dec 31 stat tables`,
    );
  }
  return {
    ...(pg?.row.position ? { position: pg.row.position } : {}),
    ...(pg?.row.age !== undefined ? { age: pg.row.age } : {}),
    ...(pg?.row.games !== undefined ? { games: pg.row.games } : {}),
    ...(pg?.row.minutesPerGame !== undefined ? { minutesPerGame: pg.row.minutesPerGame } : {}),
    ...(adv?.row.usageRate !== undefined ? { usageRate: adv.row.usageRate } : {}),
    ...(pg?.row.pointsPerGame !== undefined ? { pointsPerGame: pg.row.pointsPerGame } : {}),
    ...(adv?.row.trueShootingPct !== undefined ? { trueShootingPct: adv.row.trueShootingPct } : {}),
    asOf: fitPergame.asOf,
    source: "Basketball-Reference 2026-27 per-game/advanced tables, Dec 31, 2026",
  };
}

const MONTHS = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Sept: "09", Oct: "10", Nov: "11", Dec: "12" };
function parseNoteRestrictions(p) {
  if (!p.notes) return;
  // A precise JJNBA overlay date wins over a coarse cap-sheet note
  // ("Cannot be traded this season" would otherwise flatten e.g.
  // Pritchard 2027-04-16 to 2027-07-01).
  if (p.tradeEligibleDate) return;
  if (/cannot be traded this season/i.test(p.notes)) {
    // Ineligible through the Feb 11, 2027 deadline; modelled as eligible
    // only in the next league year.
    p.tradeEligibleDate = "2027-07-01";
    return;
  }
  const m = p.notes.match(/cannot be traded before ([A-Z][a-z]+)\.? (\d{1,2}), (\d{4})/i)
    || p.notes.match(/can be traded from ([A-Z][a-z]+)\.? (\d{1,2}), (\d{4})/i);
  if (m && MONTHS[m[1]]) {
    p.tradeEligibleDate = `${m[3]}-${MONTHS[m[1]]}-${m[2].padStart(2, "0")}`;
  }
}

// Guarantee overlay (0.24.0): Hoops Rumors non-guaranteed list
// (updated Dec 31, 2026) + the Trayce Jackson-Davis contract-notes
// exception. Listed players are non/partially guaranteed until the
// Jan 10, 2027 league guarantee date (waive-by Jan 7); everyone else
// with a modelled contract is fully guaranteed for 2026/27 only —
// future-season guarantee is not asserted.
const guaranteesData = JSON.parse(readFileSync(join(rawDir, "guarantees.json"), "utf8"));
const guaranteeOverlay = new Map(
  guaranteesData.players.map((r) => [`${r.teamId}:${norm(r.name)}`, r]),
);
const guaranteeCoverage = { nonGuaranteed: 0, partiallyGuaranteed: 0, fullyGuaranteed: 0, unmatched: [] };
const usedGuarantees = new Set();
function guaranteeFor(teamId, player) {
  const key = `${teamId}:${norm(player.name)}`;
  const r = guaranteeOverlay.get(key);
  if (r) {
    usedGuarantees.add(key);
    if (r.status === "partially-guaranteed") guaranteeCoverage.partiallyGuaranteed += 1;
    else guaranteeCoverage.nonGuaranteed += 1;
    return {
      status: r.status,
      guaranteedAmount: r.guaranteedAmount,
      guaranteeDate: guaranteesData.guaranteeDate,
      waiveByDate: guaranteesData.waiveByDate,
      asOf: guaranteesData.asOf,
      source: r.teamId === "TOR"
        ? "Fanspo/LD Sport/Reedoball contract notes (Spotrac-derived), Dec 31, 2026 — conflicts with Hoops Rumors list (Toronto: None); see metadata notes"
        : "Hoops Rumors 2026/27 non-guaranteed contracts list, updated Dec 31, 2026",
      ...(r.note ? { note: r.note } : {}),
    };
  }
  guaranteeCoverage.fullyGuaranteed += 1;
  return {
    status: "fully-guaranteed",
    guaranteedAmount: player.salary,
    asOf: guaranteesData.asOf,
    source: "Not on Hoops Rumors Dec 31, 2026 non-guaranteed list — fully guaranteed for 2026/27; future seasons not asserted",
  };
}

const usedOverlay = new Set();
const seenIds = new Map();
const report = [];

for (const team of teams) {
  for (const p of team.players) {
    p.id = slug(p.name);
    if (seenIds.has(p.id)) {
      console.error(`Duplicate player id ${p.id} on ${seenIds.get(p.id)} and ${team.teamId}`);
      process.exit(1);
    }
    seenIds.set(p.id, team.teamId);
    const key = `${team.teamId}:${norm(p.name)}`;
    const r = overlay.get(key);
    if (r) {
      usedOverlay.add(key);
      for (const field of ["tradeEligibleDate", "aggregationLockedUntil", "poisonPillIncomingSalary", "restrictedDestinations"]) {
        if (r[field] !== undefined && p[field] === undefined) p[field] = r[field];
      }
      if (r.noTradeClause) p.noTradeClause = true;
      if (r.notes) p.restrictionNote = r.notes;
    }
    parseNoteRestrictions(p);
    // Team-page notes sometimes encode restrictions in prose; surface them.
    if (p.notes && /no-trade|can block/i.test(p.notes)) p.noTradeClause = true;
    const incentive = incentivesOverlay.get(`${team.teamId}:${norm(p.name)}`);
    if (incentive) p.unlikelyBonuses = incentive.unlikelyBonuses;
    const contract = contractFor(team.teamId, p);
    if (contract) {
      contract.guarantee = guaranteeFor(team.teamId, p);
      p.contract = contract;
    }
    const health = healthFor(team.teamId, p);
    if (health) p.health = health;
    const fit = fitFor(team.teamId, p);
    if (fit) p.fit = fit;
    const def = defenceByName.get(norm(CONTRACT_NAME_ALIASES[norm(p.name)] ?? p.name));
    if (def) {
      p.fit = { ...(p.fit ?? {}), defensiveRapm2yr: def.defensiveRapm2yr, defensiveRapmRank: def.rank };
      defenceModelled += 1;
    }
  }
  const standingsRow = fitStandings.teams[team.teamId];
  if (standingsRow) {
    team.standings = {
      wins: standingsRow.wins,
      losses: standingsRow.losses,
      ...(standingsRow.conference ? { conference: standingsRow.conference } : {}),
      ...(standingsRow.conferenceRank ? { conferenceRank: standingsRow.conferenceRank } : {}),
      asOf: fitStandings.asOf,
      source: "Basketball-Reference 2026-27 standings, Dec 31, 2026",
    };
  }
  // Apron-basis sum: salary + modelled unlikely bonuses (§2(e)(1)(i)).
  const salarySum = team.players.reduce((s, p) => s + p.salary + (p.unlikelyBonuses ?? 0), 0);
  report.push({
    teamId: team.teamId,
    players: team.players.length,
    rosterCount: team.rosterCount,
    payroll: team.payroll,
    salarySum,
    unmodelled: team.payroll - salarySum,
  });
}

const unmatched = [...overlay.keys()].filter((k) => !usedOverlay.has(k));
const unappliedRestrictions = unmatched.map((k) => {
  const r = overlay.get(k);
  return `${r.name} (${r.teamId} per ${restrictions.asOf} tracker; not on that team's standard-contract roster — two-way or moved after the payroll snapshot, restriction not applied)`;
});
if (unmatched.length) console.warn("Unapplied restrictions:\n  " + unappliedRestrictions.join("\n  "));
guaranteeCoverage.unmatched = guaranteesData.players
  .filter((r) => !usedGuarantees.has(`${r.teamId}:${norm(r.name)}`))
  .map((r) => `${r.name} (${r.teamId})`);
if (guaranteeCoverage.unmatched.length)
  console.warn("Unmatched guarantee listings (not on a standard-contract roster):\n  " + guaranteeCoverage.unmatched.join("\n  "));
healthCoverage.unmatched = healthData.status
  .filter((h) => !usedHealthStatus.has(h))
  .map((h) => `${h.name} (${h.teamId}, ${h.status})`);
if (healthCoverage.unmatched.length)
  console.warn("Unmatched injury listings (not on a standard-contract roster):\n  " + healthCoverage.unmatched.join("\n  "));
for (const r of report) {
  if (r.unmodelled < 0) {
    console.error(`${r.teamId}: salary sum exceeds payroll by ${-r.unmodelled}`);
    process.exit(1);
  }
  if (r.players !== r.rosterCount) {
    console.error(`${r.teamId}: ${r.players} players modelled, rosterCount ${r.rosterCount}`);
    process.exit(1);
  }
}


// --- Draft picks -----------------------------------------------------------
// RealGM cells give held + conditional counts and a prose encumbrance.
// Held entries become tradable DraftPick objects; conditional entries are
// flagged conditional (may not convey; do not satisfy Stepien). Protection
// and original-team parsing is deliberately conservative: only simple,
// unambiguous cells get structured fields, everything else keeps the prose
// in `description`. Complex conveyance chains are described, not executed.
const ABBREV_TO_TEAM = {
  ATL: "ATL", BOS: "BOS", BRK: "BKN", BKN: "BKN", CHA: "CHA", CHI: "CHI",
  CLE: "CLE", DAL: "DAL", DEN: "DEN", DET: "DET", GOS: "GSW", GSW: "GSW",
  HOU: "HOU", IND: "IND", LAC: "LAC", LAL: "LAL", MEM: "MEM", MIA: "MIA",
  MIL: "MIL", MIN: "MIN", NOP: "NOP", NYK: "NYK", OKC: "OKC", ORL: "ORL",
  PHL: "PHI", PHI: "PHI", PHX: "PHX", POR: "POR", SAC: "SAC", SAN: "SAS",
  SAS: "SAS", TOR: "TOR", UTH: "UTA", UTA: "UTA", WAS: "WAS",
};
const pickFiles = readdirSync(rawDir).filter((f) => /^picks-.*\.json$/.test(f)).sort();
const picksByTeam = new Map();
let picksAsOf = null;
for (const file of pickFiles) {
  const data = JSON.parse(readFileSync(join(rawDir, file), "utf8"));
  picksAsOf = data.asOf ?? picksAsOf;
  for (const team of data.teams) {
    if (picksByTeam.has(team.teamId)) {
      console.error(`Duplicate pick holdings for ${team.teamId}`);
      process.exit(1);
    }
    if (team.cells.length !== 14) {
      console.error(`${team.teamId}: expected 14 pick cells, found ${team.cells.length}`);
      process.exit(1);
    }
    picksByTeam.set(team.teamId, team.cells);
  }
}
if (picksByTeam.size !== 30) {
  console.error(`Expected pick holdings for 30 teams, found ${picksByTeam.size} (${pickFiles.join(", ")})`);
  process.exit(1);
}

function parsePickCell(teamId, cell) {
  const desc = (cell.description ?? "").trim();
  const total = cell.held + cell.conditional;
  const parsed = {};
  if (/\bswap\b/i.test(desc)) parsed.swap = { description: desc };
  // Original team: only when the cell is a single simple holding.
  if (total === 1) {
    if (/^own\b/i.test(desc) || /^frozen\b/i.test(desc)) parsed.originalTeamId = teamId;
    else {
      const m = desc.match(/^([A-Z]{3})\b/);
      if (m && ABBREV_TO_TEAM[m[1]] && !/^(to|more|less|least|most)$/i.test(m[1])) {
        parsed.originalTeamId = ABBREV_TO_TEAM[m[1]];
      }
    }
    // Protection: "1-4 Own" / "1-14 Own; 15-30 to CHA" (top-N protected own
    // pick) or "DAL 3-30" / "MIA 15-30" (conveys in that range).
    let m = desc.match(/^(\d+)-(\d+)\s+Own\b/i);
    if (m && Number(m[1]) === (cell.round === 1 ? 1 : 31)) {
      parsed.protection = { topN: Number(m[2]) - (cell.round === 1 ? 0 : 30), range: desc.match(/;\s*(\d+-\d+)\s+to\b/i)?.[1] };
      if (!parsed.protection.range) delete parsed.protection.range;
    } else if ((m = desc.match(/^[A-Z]{3}\s+(\d+)-(\d+)\b/))) {
      const lo = Number(m[1]);
      parsed.protection = {
        topN: cell.round === 1 ? lo - 1 : lo - 31,
        range: `${m[1]}-${m[2]}`,
      };
      if (parsed.protection.topN <= 0) delete parsed.protection.topN;
    } else if ((m = desc.match(/protected for selections (\d+)-(\d+)/i))) {
      parsed.protection = { topN: Number(m[2]) - (cell.round === 1 ? 0 : 30) };
    }
  }
  return parsed;
}

const pickCensus = new Map(); // "year-rRound" -> {held, conditional}
const frozenPicks = [];
function pickObjectsFor(teamId) {
  const objects = [];
  for (const cell of picksByTeam.get(teamId)) {
    const key = `${cell.year}-r${cell.round}`;
    const census = pickCensus.get(key) ?? { held: 0, conditional: 0 };
    census.held += cell.held;
    census.conditional += cell.conditional;
    pickCensus.set(key, census);
    const parsed = parsePickCell(teamId, cell);
    const base = {
      year: cell.year,
      round: cell.round,
      currentTeamId: teamId,
      ...(parsed.originalTeamId ? { originalTeamId: parsed.originalTeamId } : {}),
      ...(parsed.protection ? { protection: parsed.protection } : {}),
      ...(parsed.swap ? { swap: parsed.swap } : {}),
      ...(cell.description ? { description: cell.description } : {}),
    };
    for (let i = 1; i <= cell.held; i += 1) {
      const pick = { id: `${teamId.toLowerCase()}-${cell.year}-r${cell.round}-${i}`, ...base };
      if (cell.frozenThrough) {
        pick.frozen = true;
        pick.frozenThrough = cell.frozenThrough;
        frozenPicks.push(`${teamId} ${cell.year} round ${cell.round} (through ${cell.frozenThrough})`);
      }
      objects.push(pick);
    }
    for (let i = 1; i <= cell.conditional; i += 1) {
      objects.push({
        id: `${teamId.toLowerCase()}-${cell.year}-r${cell.round}-c${i}`,
        ...base,
        conditional: true,
      });
    }
  }
  return objects;
}
const picksForTeam = new Map(teams.map((t) => [t.teamId, pickObjectsFor(t.teamId)]));
// --- Draft rights ----------------------------------------------------------
// Basketball-Reference active stash list: unsigned drafted players whose
// rights a team holds. Source omits retired/longtime-inactive players.
const draftRightsData = JSON.parse(readFileSync(join(rawDir, "draft-rights.json"), "utf8"));
const draftRightsByTeam = new Map();
for (const r of draftRightsData.rights) {
  const list = draftRightsByTeam.get(r.teamId) ?? [];
  list.push({
    id: `${slug(r.playerName)}-draft-rights`,
    playerName: r.playerName,
    draftYear: r.draftYear,
    round: r.round,
    pickNumber: r.pickNumber,
    teamId: r.teamId,
  });
  draftRightsByTeam.set(r.teamId, list);
}
const totalDraftRights = draftRightsData.rights.length;
const draftRightTeams = draftRightsByTeam.size;

const totalHeldPicks = [...picksForTeam.values()].flat().filter((p) => !p.conditional).length;
const totalConditionalPicks = [...picksForTeam.values()].flat().filter((p) => p.conditional).length;
for (const [key, census] of [...pickCensus.entries()].sort()) {
  // Held can exceed 30 in a round/year: protected own picks are counted
  // held by their team while the conveyance right sits elsewhere as
  // conditional, and unsettled obligations can appear in two years.
  console.log(`picks ${key}: held ${census.held}, conditional ${census.conditional}`);
}
if (frozenPicks.length) console.log(`frozen picks: ${frozenPicks.join("; ")}`);

const pickLiteral = (p) => `        ${JSON.stringify(p)},`;

const playerLiteral = (p) => {
  const parts = [`id: ${JSON.stringify(p.id)}`, `name: ${JSON.stringify(p.name)}`, `salary: ${p.salary}`];
  if (p.unlikelyBonuses) parts.push(`unlikelyBonuses: ${p.unlikelyBonuses}`);
  if (p.tradeKickerPct) parts.push(`tradeKickerPct: ${p.tradeKickerPct}`);
  if (p.noTradeClause) parts.push(`noTradeClause: true`);
  if (p.poisonPillIncomingSalary) parts.push(`poisonPillIncomingSalary: ${p.poisonPillIncomingSalary}`);
  if (p.tradeEligibleDate) parts.push(`tradeEligibleDate: ${JSON.stringify(p.tradeEligibleDate)}`);
  if (p.aggregationLockedUntil)
    parts.push(`aggregationLockedUntil: ${JSON.stringify(p.aggregationLockedUntil)}`);
  if (p.isMinimum) parts.push(`isMinimum: true`);
  if (p.restrictedDestinations)
    parts.push(`restrictedDestinations: ${JSON.stringify(p.restrictedDestinations)}`);
  if (p.contract) parts.push(`contract: ${JSON.stringify(p.contract)}`);
  if (p.health) parts.push(`health: ${JSON.stringify(p.health)}`);
  if (p.fit) parts.push(`fit: ${JSON.stringify(p.fit)}`);
  return `        { ${parts.join(", ")} },`;
};

const teamLiteral = (team) => {
  const lines = [
    `    {`,
    `      id: ${JSON.stringify(team.teamId)},`,
    `      name: ${JSON.stringify(team.name)},`,
    `      payroll: ${team.payroll},`,
    `      hardCap: ${team.hardCap === "first" || team.hardCap === "second" ? JSON.stringify(team.hardCap) : "null"},`,
    `      rosterCount: ${team.rosterCount},`,
    ...(team.standings ? [`      standings: ${JSON.stringify(team.standings)},`] : []),
    `      players: [`,
    ...team.players.map(playerLiteral),
    `      ],`,
    `      picks: [`,
    ...picksForTeam.get(team.teamId).map(pickLiteral),
    `      ],`,
  ];
  const rights = draftRightsByTeam.get(team.teamId) ?? [];
  if (rights.length) {
    lines.push(`      draftRights: [`);
    for (const r of rights) lines.push(`        ${JSON.stringify(r)},`);
    lines.push(`      ],`);
  }
  const twoWays = team.twoWays ?? [];
  if (twoWays.length) {
    lines.push(`      twoWayPlayers: [`);
    for (const name of twoWays) {
      lines.push(
        `        { id: ${JSON.stringify(slug(name))}, name: ${JSON.stringify(name)}, salary: 0, contractType: "two-way" },`,
      );
    }
    lines.push(`      ],`);
    lines.push(`      twoWayCount: ${twoWays.length},`);
  }
  if (team.tradeExceptions?.length) {
    lines.push(`      tradeExceptions: [`);
    for (const tpe of team.tradeExceptions) {
      const id = `${team.teamId.toLowerCase()}-tpe-${tpe.from ? slug(tpe.from) : tpe.amount}`;
      const exp = tpe.expires ? `, expires: ${JSON.stringify(tpe.expires)}` : "";
      // TPEs live one year (Art. VII §6(j)): createdDate derives from
      // expiry, which is what makes the prior-season apron restriction
      // executable. Origin is the sourced player/trade label (0.25.0).
      const created = tpe.expires
        ? `, createdDate: ${JSON.stringify(`${Number(tpe.expires.slice(0, 4)) - 1}${tpe.expires.slice(4)}`)}`
        : "";
      const origin = tpe.from ? `, origin: ${JSON.stringify(tpe.from)}` : "";
      lines.push(`        { id: ${JSON.stringify(id)}, amount: ${tpe.amount}${exp}${created}${origin} },`);
    }
    lines.push(`      ],`);
  }
  lines.push(`    },`);
  return lines.join("\n");
};

const totalPlayers = report.reduce((s, r) => s + r.players, 0);
const kickers = teams.flatMap((t) => t.players.filter((p) => p.tradeKickerPct)).length;
const minimums = teams.flatMap((t) => t.players.filter((p) => p.isMinimum)).length;
const restricted = teams.flatMap((t) =>
  t.players.filter((p) => p.tradeEligibleDate || p.aggregationLockedUntil || p.noTradeClause || p.poisonPillIncomingSalary || p.restrictedDestinations),
).length;
const tpes = teams.reduce((s, t) => s + (t.tradeExceptions?.length ?? 0), 0);
const twoWayTotal = teams.reduce((s, t) => s + (t.twoWays?.length ?? 0), 0);

const meta = {
  asOf: "2026-12-31",
  payrollsAsOf: "2026-12-31",
  restrictionsAsOf: restrictions.asOf,
  picksAsOf,
  healthAsOf: healthData.asOf,
  fitAsOf: fitPergame.asOf,
  defenceAsOf: defenceData.asOf,
  guaranteesAsOf: guaranteesData.asOf,
  tradeExceptionsAsOf: "2026-12-31",
  standingsAsOf: fitStandings.asOf,
  season: "2026-27",
  sources: [
    {
      name: "Sports Bugle NBA salary cap pages",
      url: "https://sportsbugle.com/nba/salary-cap",
      provides: "All 30 teams: Apron Team Salary (payroll), hard-cap status, standard-contract roster with current-season salaries, trade-bonus and minimum-contract flags, trade exceptions. Base figures Dec 6, 2026 (source still publishes Dec 6 figures, re-verified Dec 31); verified official transactions since then applied on top Dec 31 (see notes) — payrolls for moved teams are derived, tier B-.",
      figuresAsOf: "2026-12-31",
    },
    {
      name: "Hoops Rumors / ESPN transaction reporting",
      url: "https://www.hoopsrumors.com/",
      provides: "Official transactions applied over the Dec 6 cap-sheet base on Dec 31, 2026: Dec 11 BKN/NOP and Dec 16 DEN/LAC trades, Gary Trent Jr. Milwaukee termination + Portland minimum, Blake Wesley Indiana signing, DeMar DeRozan Denver buyout (dead money $1,604,081), Karl-Anthony Towns extension, two-way swaps (TOR, UTA), and the Dec 31 official Anthony Davis WAS->GSW trade (Green/Porzingis/Moody + unprotected 2032 GSW first to Washington; Washington waived Anthony Gill and Tristan Vukcevic to finalize).",
      figuresAsOf: "2026-12-31",
    },
    {
      name: "JJNBA Trade Restriction Tracker",
      url: "https://jjnba.com/cba/trade-restrictions/",
      provides: "Trade-eligibility dates, aggregation locks, no-trade/veto rights.",
      figuresAsOf: restrictions.asOf,
    },
    {
      name: "RealGM NBA Future Drafts By Team",
      url: "https://basketball.realgm.com/nba/draft/future_drafts/team",
      provides: "Draft-pick holdings 2027-2033, all 30 teams: held + conditional counts per year/round with encumbrance descriptions (protections, swaps, frozen picks).",
      figuresAsOf: picksAsOf,
    },
    {
      name: "Basketball-Reference Draft Rights",
      url: "https://www.basketball-reference.com/draft/draft_rights.html",
      provides: "Unsigned drafted players whose rights each team holds (active stash list; retired/longtime-inactive omitted by source).",
      figuresAsOf: draftRightsData.asOf,
    },
    {
      name: "Hoops Rumors",
      url: "https://www.hoopsrumors.com/2026/11/seven-players-affected-by-poison-pill-provision-in-2026-27.html",
      provides: "Poison-pill incoming values for the seven rookie-scale extensions; veto-rights cross-check.",
      figuresAsOf: "2026-11-05",
    },
    {
      name: "Basketball-Reference player contracts",
      url: "https://www.basketball-reference.com/contracts/players.html",
      provides: "Salary by season 2026-27 through 2031-32 for every contract on the books; years remaining and free-agency year derive from it.",
      figuresAsOf: contractsData.asOf,
    },
    {
      name: "Massiveball contracts",
      url: "https://massiveball.net/en/contracts/",
      provides: "Player/team option markers by season (future seasons modelled; current-season options already exercised/declined omitted) and live-contract salaries where Basketball-Reference lists only dead-money rows.",
      figuresAsOf: contractsData.asOf,
    },
    {
      name: "ESPN/CBS Sports injury lists via FantasyEdge",
      url: "https://fantasyedge.co/injuries",
      provides: "Current reported injury status league-wide (day-to-day mapped to questionable, out-for-season to season-ending), listed injury, and estimated/earliest return dates; Notable cases (Kawhi Leonard, Scottie Barnes, Anthony Edwards) use team/reporter language instead.",
      figuresAsOf: healthData.asOf,
    },
    {
      name: "Basketball-Reference season tables",
      url: "https://www.basketball-reference.com/leagues/NBA_2026_per_game.html",
      provides: "Games played per completed season (2023-24, 2024-25, 2025-26) for the top 100 snapshot salaries; gamesMissed = 82 - gamesPlayed, counting games not played for any reason.",
      figuresAsOf: healthData.asOf,
    },
    {
      name: "Basketball-Reference per-game and advanced tables",
      url: "https://www.basketball-reference.com/leagues/NBA_2027_per_game.html",
      provides: "Season-to-date fit facts per player: primary position, age, games, minutes per game, points per game (per-game table) and usage rate + true shooting percentage (advanced table, https://www.basketball-reference.com/leagues/NBA_2027_advanced.html). Statistics, not ratings; no composite value is bundled.",
      figuresAsOf: fitPergame.asOf,
    },
    {
      name: "Basketball-Reference standings",
      url: "https://www.basketball-reference.com/",
      provides: "Team record and conference rank for all 30 teams (homepage standings table).",
      figuresAsOf: fitStandings.asOf,
    },
    {
      name: "Sportsnet Raptors roster breakdown",
      url: "https://www.sportsnet.ca/nba/article/raptors-roster-breakdown-only-14-players-tax-vs-apron-deadline-importance-and-more/",
      provides: "Toronto unlikely incentives included in Apron Team Salary (Barrett $3.6M, Quickley $2.5M, Poeltl $0.5M) plus Moses Moody $500k (Hoops Rumors Dec 31, 2026 Davis-trade reporting); modelled as Player.unlikelyBonuses (CBA Art. VII §2(e)(1)(i) / §3(d)). Other teams' unlikely bonuses are unmodelled and remain in teamNotes.unmodelledPayroll.",
      figuresAsOf: incentivesData.asOf,
    },
    {
      name: "Hoops Rumors non-guaranteed contracts list",
      url: "https://www.hoopsrumors.com/hoops-rumors-originals/",
      provides: "2026/27 guarantee structure: every standard-contract player without a fully guaranteed salary (updated Dec 31, 2026), partial-guarantee amounts where stated. League guarantee date Jan 10, 2027, waive-by Jan 7. Trayce Jackson-Davis modelled non-guaranteed from Spotrac-derived contract notes (Fanspo/LD Sport/Reedoball) against the Hoops Rumors list — conflict labelled in notes.",
      figuresAsOf: guaranteesData.asOf,
    },
    {
      name: "Hoops Rumors extension trackers",
      url: "https://www.hoopsrumors.com/2026/07/2026-27-nba-contract-extension-tracker.html",
      provides: "Signed extensions from the 2025/26 and 2026/27 league years (years, start season, reported total; maximum-salary totals are projections) and the unsigned rookie-scale extension-eligible list.",
      figuresAsOf: contractsData.asOf,
    },
  ],
  coverage: {
    teams: 30,
    standardContractPlayers: totalPlayers,
    playersWithTradeKickers: kickers,
    minimumContractsFlagged: minimums,
    playersWithRestrictions: restricted,
    tradeExceptions: `${tpes} traded player exceptions with amount, expiry, derived createdDate (expiry minus one year) and sourced origin; Dec 6, 2026 cap-sheet inventory plus derived December-trade exceptions (NOP $4,738,492 exp 2027-12-11, DEN $8,759,904 exp 2027-12-16 net of kicker, GSW $4,131,950 exp 2027-12-31 derived incl. Green kicker matching figure)`,
    contractYearsAndOptions: `${contractCoverage.modelled} of ${totalPlayers} players with years remaining + salaries by year + free-agency year; ${contractCoverage.withOptions} with future option years; ${contractCoverage.withExtension} with a signed extension (2025/26 + 2026/27 league years); ${contractCoverage.extensionEligible} extension-eligible unsigned rookie-scale; ${contractCoverage.expiring} expiring after 2026-27; gaps: ${contractCoverage.gaps.join(", ") || "none"}`,
    draftPicks: `${totalHeldPicks} held + ${totalConditionalPicks} conditional pick rights, 2027-2033, both rounds (RealGM held/conditional counts; descriptions carry protections/swaps; structured protection/original-team fields parsed only for simple cells)`,
    frozenPicks: frozenPicks.join("; ") || "none",
    draftRights: `${totalDraftRights} unsigned draft rights across ${draftRightTeams} teams (Basketball-Reference active list; retired/longtime-inactive rights omitted by source, so historical rights beyond this list are not modelled)`,
    twoWayContracts: `${twoWayTotal} two-way players itemised by name (salary $0 for matching; Dec 6 cap sheets plus verified Dec 19-26 two-way swaps)`,
    health: `${healthCoverage.statusModelled} of ${totalPlayers} players with a current reported status as of ${healthData.asOf} (${healthCoverage.questionable} questionable, ${healthCoverage.out} out, ${healthCoverage.seasonEnding} season-ending); ${healthCoverage.historyModelled} with 3-season games-missed history (top 100 by snapshot salary); ${healthCoverage.unmatched.length} injury listings matched no standard-contract player (two-way/not rostered): ${healthCoverage.unmatched.join(", ") || "none"}. Players with no health entry are unknown, not asserted healthy`,
    fit: `${fitCoverage.modelled} of ${totalPlayers} players with position/age/season-to-date minutes, usage, scoring and efficiency facts (${fitCoverage.withUsage} with usage rate) as of ${fitPergame.asOf}; gaps: ${fitCoverage.gaps.join(", ") || "none"}. Statistics, not ratings`,
    standings: `all 30 teams with record + conference rank as of ${fitStandings.asOf}`,
    unlikelyBonuses: `${incentivesData.players.length} players with sourced current-season unlikely bonuses modelled (Toronto: Barrett, Quickley, Poeltl; Washington: Moody $500k); all other teams' unlikely bonuses unmodelled, inside teamNotes.unmodelledPayroll`,
    guarantees: `${guaranteeCoverage.nonGuaranteed} non-guaranteed + ${guaranteeCoverage.partiallyGuaranteed} partially guaranteed until Jan 10, 2027 (waive-by Jan 7); ${guaranteeCoverage.fullyGuaranteed} fully guaranteed for 2026/27 by absence from the Hoops Rumors Dec 31, 2026 list (future-season guarantee not asserted); unmatched listings: ${guaranteeCoverage.unmatched.join(", ") || "none"}`,
    cashSentThisSeason: "not modelled (assumed 0)",
  },
  accuracyTier:
    "B — contract years are tier B (Basketball-Reference salaries by season cross-checked against Massiveball option markers and the snapshot's current salaries: " +
    `${contractCoverage.exactSalaryMatch} exact current-salary matches, ${contractCoverage.salaryMismatch.length} apron-vs-base differences listed in notes, ${contractCoverage.gaps.length} gaps). ` +
    "Health is tier B-: current status is a Dec 31, 2026 snapshot of reported ESPN/CBS listings (return dates are the sources' estimates/earliest dates, not promises; day-to-day listings move fast), and history is games not played for any reason (injury, rest, coach's decision, suspension), not an injury count. " +
    "Fit is tier B: Basketball-Reference published tables through Dec 31, 2026, transcribed as-is (position is primary position only; usage/TS% are season-to-date and move nightly). Standings are tier B through Dec 31, 2026 games. Payrolls/rosters are tier B-: Dec 6, 2026 cap sheets with verified official transactions applied Dec 31; trade-kicker revaluation on the December trades is unmodelled; December-trade exceptions are derived net figures (labelled). " +
    "Overall B — single-source transcription of published cap sheets and pick tables, cross-checked for internal consistency (salary sums vs payroll, Toronto vs hand-built fixture, pick census per year/round). Payroll is Apron Team Salary (Art. VII §2(e)(1)) and exceeds the sum of modelled apron salaries (salary + modelled unlikely bonuses) by each team's dead money plus unmodelled unlikely bonuses; that gap is reported per team in teamNotes.unmodelledPayroll and is not itemised. Picks are tier B-: held/conditional counts and prose encumbrances from RealGM; complex conditional-conveyance chains (rollovers, least/most-favourable webs) are described, not executed, and structured protection/original-team fields are parsed only where the cell is simple.",
  notes: [
    "Payrolls/rosters as of Dec 31, 2026, derived: Sports Bugle still publishes Dec 6, 2026 figures (re-verified Dec 31), so verified official transactions since Dec 6 were applied over that base — Dec 11: Trey Murphy III + Jordan Poole to Brooklyn, Michael Porter Jr. + Terance Mann to New Orleans (BKN payroll +$4,738,492 to $164,794,850; NOP -$4,738,492 to $199,580,284); Dec 16: Aaron Gordon + Zeke Nnaji to the Clippers, Rui Hachimura + Derrick Jones Jr. + Kris Dunn to Denver (DEN -$9,283,714 before the DeRozan buyout; LAC +$9,283,714 to $192,491,038, 14 players); Dec 20: Blake Wesley signed Indiana rest-of-season minimum $1,604,793 (IND $208,384,727, 15 players, $630,273 under its first-apron hard cap); Dec 25: Gary Trent Jr. terminated by Milwaukee ($15.2M dead cap stays on MIL payroll, 14 players) and signed a Portland rest-of-season minimum, cap hit $1,520,330 (POR $193,613,803, 15 players); Dec 28: DeMar DeRozan waived by Denver via buyout, dead money $1,604,081 vs $2,449,421 cap hit (DEN $214,707,283, 14 players). Two-way swaps: Tyreke Key for Kevin McCullar Jr. (TOR, Dec 19), Chucky Hepburn for Kobe Bufkin (UTA, Dec 26). Drew Peterson (CHI Dec 13-24) and John Ukomadu (WAS 10-day Dec 8) net to no roster change. Trade-kicker revaluation for Gordon (3%) and Derrick Jones Jr. (5%) is unmodelled — salaries carried at snapshot values. Trade exceptions created by the December trades are derived and labelled (0.25.0): NOP $4,738,492 expiring 2027-12-11, DEN $8,759,904 expiring 2027-12-16 (net of the Jones kicker matching figure); aggregate-netting simplification applies. Dec 31: Anthony Davis trade official (see Davis note below for derived payrolls/dead money). Restrictions overlay Dec 31, 2026 (JJNBA + Davis-trade aggregation locks); picks Dec 28, 2026 (RealGM, Dec 11/16 moves reflected; GSW 2032 first to WAS applied Dec 31); health Dec 31, 2026 with a Jan 1, 2027 Podziemski override; standings through Dec 31, 2026; fit stats Dec 31, 2026; contracts Dec 24, 2026 plus the Towns extension and Trent Portland row.",
    "Anthony Davis trade applied Dec 31, 2026 (official that day, team press releases via Hoops Rumors; agreed Dec 29): Davis to Golden State; Draymond Green, Kristaps Porzingis, Moses Moody and the unprotected 2032 Golden State first to Washington. Washington waived Anthony Gill (non-guaranteed minimum; derived dead money $1,027,631 earned to date, 73/174 days) and Tristan Vukcevic ($3,000,000 owed, dead money stays on WAS payroll) to finalize. Derived payrolls: WAS $194,462,525 -> $197,672,685 (15 players; Green 15% trade kicker triggered, derived bonus $2,409,945 = 15% of remaining base 101/174 of $27,678,571, included in WAS payroll; Moody $500k unlikely incentives modelled), GSW $221,338,432 -> $219,116,427 (13 players, $2,569,573 below the second apron, matching reported ~$2.6M). GSW created a derived $4,131,950 trade exception expiring 2027-12-31 (aggregate netting incl. Green kicker matching figure); Washington created none (incoming matching exceeded Davis outgoing). All four players carry two-month aggregation locks to Mar 2, 2027 (past the Feb 11 deadline; solo trades unaffected). PENDING, not applied: Porzingis buyout reported finalizing Dec 31 (forgoing nearly all of his $20M, $3M next-season partial guarantee being resolved — Shams via TSN/Hoops Rumors) was not official, so Porzingis remains on Washington roster/payroll at $20,000,000; Green has permission to remain away from Washington while a trade is explored, no buyout intended.",
    "Pick model: held rights (including swap rights and protected picks the holder controls) are tradable and satisfy Stepien; conditional rights may not convey and do not. Held counts can exceed 30 in a round/year because protected own picks count held while the conveyance right sits elsewhere as conditional, and unsettled obligations can appear in two years (e.g. Miami 2027/2028).",
    "Implicit one-year veto rights are modelled as noTradeClause (consent required), same as a formal no-trade clause. Spencer Jones (DEN) also carries restrictedDestinations [OKC]: a matched offer sheet bars a trade to the tendering team for one year.",
    "Draft rights are the Basketball-Reference active stash list, transcribed Dec 24, 2026 and re-verified unchanged Dec 28, 2026; the source omits retired/longtime-inactive players, so teams may hold additional historical rights not modelled here.",
    "\"Cannot be traded this season\" is modelled as tradeEligibleDate 2027-07-01 (next league year) only where no precise JJNBA date exists; a precise tracker date wins over the coarse cap-sheet note.",
    "Restrictions refresh Dec 27, 2026 (JJNBA), re-checked Dec 31, 2026 (63 players; Daeqwon Plowden 1-year veto added; Davis/Green/Porzingis/Moody two-month aggregation locks to Mar 2, 2027 added when the trade became official Dec 31): aggregation locks for the December trades (Poole, Murphy, Gordon, Derrick Jones Jr., Dunn, Hachimura, Nnaji, Porter Jr., Mann) now end Feb 10, 2027 — before the Feb 11 deadline — and Gordon/Jones/Dunn/Hachimura/Nnaji carry no solo trade-eligibility date. Added: Donovan Mitchell (Jan 8, 2027), Pelle Larsson (Mar 22, 2027), Jaden McDaniels (Apr 19, 2027), Karl-Anthony Towns (Jun 24, 2027). Naji Marshall dropped off the JJNBA list; his Feb 2, 2027 date remains modelled from the Sports Bugle cap-sheet note (extension signed Aug 2, 2026) — sources disagree and the more restrictive reading is kept.",
    ...unappliedRestrictions,
    `Contract years (0.9.0): yearsRemaining counts the current season; freeAgencyYear assumes option years are played out (a player option/ETO can bring free agency forward). salariesByYear is published base salary and can differ from Player.salary (snapshot salary, an apron figure for some players) — ${contractCoverage.salaryMismatch.length} such differences: ${contractCoverage.salaryMismatch.join("; ") || "none"}.`,
    `Contract gaps (no published contract row matched; contract omitted, never invented): ${contractCoverage.gaps.join(", ") || "none"}.`,
    `Players whose team differs between the Dec 31 payroll snapshot and Dec 24 contract tables (contract still applied by salary/name match): ${contractCoverage.teamMismatch.join("; ") || "none"}.`,
    "Signed extensions are modelled only for the 2025/26 and 2026/27 league years (Hoops Rumors trackers); older extensions already running are not flagged as extensions, though their years/salaries are in salariesByYear. Mutual options (e.g. Podziemski, Pritchard final years) are not modelled — the option type union has no mutual. Extension-eligible is set only for the 14 unsigned rookie-scale players Hoops Rumors names; absence means unknown, not ineligible.",
    `Health (0.10.0): status as reported Dec 31, 2026 only — a player absent from the injury lists has no status entry and is unknown, never asserted healthy. Damian Lillard returned Dec 29 and Jakob Poeltl Dec 26, so neither is listed. New since Dec 24 include Stephen Curry (questionable, right knee bone bruise), Cooper Flagg (questionable, right biceps contusion) and Jonathan Kuminga (out, right shoulder AC joint sprain). Goga Bitadze is season-ending (ruptured left pectoral tendon); Orlando was granted a $3,804,348 disabled player exception Dec 29, not modelled as a trade exception. Davis/Green/Porzingis/Moody health entries follow the Dec 31 official trade to their new teams; waived Tristan Vukcevic removed. Jan 1, 2027 override: Brandin Podziemski out at least two weeks, left oblique strain (ESPN Dec 31), earliest return Jan 15; Porzingis buyout still not official Jan 1, not applied. History covers the top 100 snapshot salaries only; gamesMissed = 82 - gamesPlayed per Basketball-Reference season tables and counts absences for any reason. Haliburton, Kyrie Irving and VanVleet have no 2025-26 appearances in the season table (0 played, 82 missed). Injury listings matching no standard-contract player: ${healthCoverage.unmatched.join(", ") || "none"}. Status team mismatches vs Dec 31 payrolls: ${healthCoverage.teamMismatch.join("; ") || "none"}.`,
    `Fit (0.11.0): position/age/games/minutes/points from Basketball-Reference per-game table and usage/true-shooting from the advanced table, games through Dec 31, 2026. Traded players' combined rows are omitted by the source transcription; the row for the player's snapshot team is used, else the unique/most-games row. Fit gaps (no stat row matched; fit omitted, never invented): ${fitCoverage.gaps.join(", ") || "none"}. Team mismatches vs Dec 31 payrolls: ${fitCoverage.teamMismatch.join("; ") || "none"}. Karl-Anthony Towns' four-year $220M Knicks extension (agreed Dec 24, official Dec 25, 2026; from 2027-28 through 2030-31, player option final year) is now in contract years/salaries as reported via RealGM/The Athletic (not team-disclosed); his trade restriction (not before Jun 24, 2027) is modelled from the JJNBA tracker. Trendon Watford's $2,845,883 salary became fully guaranteed Dec 30, 2026 (guarantee status only, no salary change).`,
    "Unlikely bonuses (0.16.0): Player.unlikelyBonuses carries sourced current-season unlikely Performance Bonuses (Toronto: Barrett $3.6M, Quickley $2.5M, Poeltl $0.5M, Sportsnet; Moses Moody $500k, Hoops Rumors Dec 31, 2026). Per the 2023 CBA they are excluded from Salary/matching (Art. VII §3(d)(1)) but included in Apron Team Salary (§2(e)(1)(i)), so apron payroll moves by salary + unlikelyBonuses when a player is traded. Other teams' unlikely bonuses are unmodelled and remain in teamNotes.unmodelledPayroll; a trade bringing in a player with unmodelled unlikely bonuses understates the receiver's payrollAfter. Team-related bonus reclassification on a change of teams is not modelled.",
    "Standings (0.11.0): Basketball-Reference homepage standings through Dec 31, 2026 games (site updated Jan 1 morning); conference rank 1-15 each conference. Toronto 14-19, 11th East; Boston leads the East 25-8, San Antonio the West 30-6.",
    "Guarantees (0.24.0): current-season guarantee structure from the Hoops Rumors non-guaranteed list updated Dec 31, 2026 — 22 listed players matched to standard rosters (Cam Thomas, UTA, unmatched: not on Utah's standard roster in this snapshot), partial amounts as listed (Duncan Robinson $2M and Jabari Walker $250k from July 2026 Hoops Rumors reporting; Mo Bamba $500k after the Oct 19 step-up). Everyone else is modelled fully guaranteed for 2026/27 by absence from that list; future-season guarantee is unknown, not asserted. SOURCE CONFLICT — Trayce Jackson-Davis (TOR, $2,406,205): Spotrac-derived contract notes (Fanspo, LD Sport, Reedoball, KuzLAB) carry 'non-guaranteed, $0 guaranteed, fully guaranteed 1/10/27, team option exercised 6/29/26' and December reporting treats Jan 10 as a decision date, so he is modelled non-guaranteed; Hoops Rumors' list says Toronto has no non-guaranteed contracts and JJNBA/Basketball-Reference list him fully guaranteed. If that reading is right, waiving him saves $0. Trendon Watford became fully guaranteed Dec 30, 2026 and is modelled fully guaranteed.",
    "Facts compiled from public sources. Not affiliated with the NBA. Verify against a second source before relying on any single figure.",
  ],
};

const teamNotes = {};
for (const team of teams) {
  const r = report.find((x) => x.teamId === team.teamId);
  teamNotes[team.teamId] = {
    sourceUrl: team.sourceUrl,
    unmodelledPayroll: r.unmodelled,
    twoWayCount: team.twoWays?.length ?? team.twoWayCount ?? 0,
  };
}

const out = `/**
 * GENERATED FILE — do not edit by hand.
 * Regenerate with: node tools/build-snapshot.mjs
 * Inputs: data-raw/<TEAM>.json + data-raw/restrictions.json + data-raw/picks-*.json
 * + data-raw/contracts.json (contract years/options/extensions overlay)
 * + data-raw/health.json (reported injury status + games-missed history)
 * + data-raw/fit-pergame.json + fit-advanced.json + fit-standings.json
 *   (position/age/minutes/usage facts + team standings)
 *
 * 2026-27 league snapshot: all 30 teams, Apron Team Salary, hard caps,
 * standard-contract rosters with current-season salaries, contract years
 * (years remaining, salaries by year, future options, signed extensions,
 * free-agency year), reported health (current status as of Dec 31, 2026 +
 * 3-season games-missed history for the top 100 salaries), basketball-fit
 * facts (position, age, season-to-date minutes/usage/scoring/efficiency)
 * and team standings, trade kickers,
 * minimum flags, trade exceptions, a restrictions overlay
 * (eligibility dates, aggregation locks, veto rights, poison pill), and
 * draft-pick holdings 2027-2033 (held + conditional, protections/swaps in
 * descriptions, frozen picks flagged), unsigned draft rights
 * (Basketball-Reference active list), and two-way players by name.
 * Payrolls/rosters as of 2026-12-31 (Dec 6 Sports Bugle base + verified transactions incl. the official Dec 31 Davis trade; Porzingis buyout pending, not applied); restrictions as of
 * ${restrictions.asOf} (JJNBA / Hoops Rumors); picks as of ${picksAsOf}
 * (RealGM). See LEAGUE_2026_27_SNAPSHOT_META
 * for provenance, coverage, and accuracy tier.
 */
import { SEASON_2026_27 } from "../constants.ts";
import type { LeagueState } from "../types.ts";

export interface SnapshotSource {
  name: string;
  url: string;
  provides: string;
  figuresAsOf: string;
}

export interface SnapshotMeta {
  asOf: string;
  payrollsAsOf: string;
  restrictionsAsOf: string;
  picksAsOf: string;
  healthAsOf: string;
  fitAsOf: string;
  defenceAsOf: string;
  guaranteesAsOf: string;
  tradeExceptionsAsOf: string;
  standingsAsOf: string;
  season: string;
  sources: SnapshotSource[];
  coverage: Record<string, number | string>;
  accuracyTier: string;
  notes: string[];
  teamNotes: Record<string, { sourceUrl: string; unmodelledPayroll: number; twoWayCount: number }>;
}

export const LEAGUE_2026_27_SNAPSHOT_META: SnapshotMeta = ${JSON.stringify({ ...meta, teamNotes }, null, 2)};

/** Fresh copy each call, so callers can mutate without corrupting the snapshot. */
export function leagueSnapshot2026_27(): LeagueState {
  return structuredClone(LEAGUE_2026_27_SNAPSHOT);
}

export const LEAGUE_2026_27_SNAPSHOT: LeagueState = {
  constants: SEASON_2026_27,
  date: ${JSON.stringify(meta.asOf)},
  teams: [
${teams.map(teamLiteral).join("\n")}
  ],
};
`;

mkdirSync(join(root, "src/data"), { recursive: true });
writeFileSync(join(root, "src/data/2026-27.ts"), out);
console.log(`contracts: ${contractCoverage.modelled}/${totalPlayers} modelled, ${contractCoverage.exactSalaryMatch} exact salary matches, ${contractCoverage.withOptions} with options, ${contractCoverage.withExtension} extensions, ${contractCoverage.extensionEligible} extension-eligible, ${contractCoverage.expiring} expiring, gaps: ${contractCoverage.gaps.join(", ") || "none"}`);
console.log(`guarantees: ${guaranteeCoverage.nonGuaranteed} non-guaranteed, ${guaranteeCoverage.partiallyGuaranteed} partially, ${guaranteeCoverage.fullyGuaranteed} fully (2026/27), unmatched: ${guaranteeCoverage.unmatched.join(", ") || "none"}`);
console.log(`health: ${healthCoverage.statusModelled} with reported status (${healthCoverage.questionable} questionable, ${healthCoverage.out} out, ${healthCoverage.seasonEnding} season-ending), ${healthCoverage.historyModelled} with history, unmatched listings: ${healthCoverage.unmatched.join(", ") || "none"}`);
console.log(`fit: ${fitCoverage.modelled}/${totalPlayers} modelled, ${fitCoverage.withUsage} with usage, gaps: ${fitCoverage.gaps.join(", ") || "none"}`);
console.log(`Wrote src/data/2026-27.ts: 30 teams, ${totalPlayers} players, ${kickers} kickers, ${minimums} minimums, ${restricted} restricted, ${tpes} TPEs, ${totalHeldPicks} held + ${totalConditionalPicks} conditional picks, ${totalDraftRights} draft rights, ${twoWayTotal} two-ways`);
for (const r of report) {
  console.log(`${r.teamId} payroll ${r.payroll} salaries ${r.salarySum} unmodelled ${r.unmodelled} players ${r.players}/${r.rosterCount}`);
}
