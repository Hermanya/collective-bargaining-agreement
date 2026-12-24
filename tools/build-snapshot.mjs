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
const overlay = new Map();
for (const r of restrictions.players) overlay.set(`${r.teamId}:${norm(r.name)}`, r);


const MONTHS = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Sept: "09", Oct: "10", Nov: "11", Dec: "12" };
function parseNoteRestrictions(p) {
  if (!p.notes) return;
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
  }
  const salarySum = team.players.reduce((s, p) => s + p.salary, 0);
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
  return `${r.name} (${r.teamId} per Dec 24 tracker; not on that team's Dec 6 roster — moved or signed after the payroll snapshot, restriction not applied)`;
});
if (unmatched.length) console.warn("Unapplied restrictions:\n  " + unappliedRestrictions.join("\n  "));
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
  if (p.tradeKickerPct) parts.push(`tradeKickerPct: ${p.tradeKickerPct}`);
  if (p.noTradeClause) parts.push(`noTradeClause: true`);
  if (p.poisonPillIncomingSalary) parts.push(`poisonPillIncomingSalary: ${p.poisonPillIncomingSalary}`);
  if (p.tradeEligibleDate) parts.push(`tradeEligibleDate: ${JSON.stringify(p.tradeEligibleDate)}`);
  if (p.aggregationLockedUntil)
    parts.push(`aggregationLockedUntil: ${JSON.stringify(p.aggregationLockedUntil)}`);
  if (p.isMinimum) parts.push(`isMinimum: true`);
  if (p.restrictedDestinations)
    parts.push(`restrictedDestinations: ${JSON.stringify(p.restrictedDestinations)}`);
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
      lines.push(`        { id: ${JSON.stringify(id)}, amount: ${tpe.amount}${exp} },`);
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
  asOf: "2026-12-24",
  payrollsAsOf: "2026-12-06",
  restrictionsAsOf: restrictions.asOf,
  picksAsOf,
  season: "2026-27",
  sources: [
    {
      name: "Sports Bugle NBA salary cap pages",
      url: "https://sportsbugle.com/nba/salary-cap",
      provides: "All 30 teams: Apron Team Salary (payroll), hard-cap status, standard-contract roster with current-season salaries, trade-bonus and minimum-contract flags, trade exceptions.",
      figuresAsOf: "2026-12-06",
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
  ],
  coverage: {
    teams: 30,
    standardContractPlayers: totalPlayers,
    playersWithTradeKickers: kickers,
    minimumContractsFlagged: minimums,
    playersWithRestrictions: restricted,
    tradeExceptions: tpes,
    contractYearsAndOptions: "not modelled (current-season salary only)",
    draftPicks: `${totalHeldPicks} held + ${totalConditionalPicks} conditional pick rights, 2027-2033, both rounds (RealGM held/conditional counts; descriptions carry protections/swaps; structured protection/original-team fields parsed only for simple cells)`,
    frozenPicks: frozenPicks.join("; ") || "none",
    draftRights: `${totalDraftRights} unsigned draft rights across ${draftRightTeams} teams (Basketball-Reference active list; retired/longtime-inactive rights omitted by source, so historical rights beyond this list are not modelled)`,
    twoWayContracts: `${twoWayTotal} two-way players itemised by name (salary $0 for matching; from Dec 6 cap sheets)`,
    cashSentThisSeason: "not modelled (assumed 0)",
  },
  accuracyTier:
    "B — single-source transcription of published cap sheets and pick tables, cross-checked for internal consistency (salary sums vs payroll, Toronto vs hand-built fixture, pick census per year/round). Payroll is Apron Team Salary and exceeds the sum of modelled salaries by each team's dead money plus unlikely bonuses; that gap is reported per team in teamNotes.unmodelledPayroll and is not itemised. Picks are tier B-: held/conditional counts and prose encumbrances from RealGM; complex conditional-conveyance chains (rollovers, least/most-favourable webs) are described, not executed, and structured protection/original-team fields are parsed only where the cell is simple.",
  notes: [
    "Payrolls/rosters are as of Dec 6, 2026; restrictions overlay and draft-pick holdings are as of Dec 24, 2026. In-season moves between those dates may not be reflected in rosters.",
    "Pick model: held rights (including swap rights and protected picks the holder controls) are tradable and satisfy Stepien; conditional rights may not convey and do not. Held counts can exceed 30 in a round/year because protected own picks count held while the conveyance right sits elsewhere as conditional, and unsettled obligations can appear in two years (e.g. Miami 2027/2028).",
    "Implicit one-year veto rights are modelled as noTradeClause (consent required), same as a formal no-trade clause. Spencer Jones (DEN) also carries restrictedDestinations [OKC]: a matched offer sheet bars a trade to the tendering team for one year.",
    "Draft rights are the Basketball-Reference active stash list as of Dec 24, 2026; the source omits retired/longtime-inactive players, so teams may hold additional historical rights not modelled here.",
    "\"Cannot be traded this season\" is modelled as tradeEligibleDate 2027-07-01 (next league year).",
    ...unappliedRestrictions,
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
 *
 * 2026-27 league snapshot: all 30 teams, Apron Team Salary, hard caps,
 * standard-contract rosters with current-season salaries, trade kickers,
 * minimum flags, trade exceptions, a restrictions overlay
 * (eligibility dates, aggregation locks, veto rights, poison pill), and
 * draft-pick holdings 2027-2033 (held + conditional, protections/swaps in
 * descriptions, frozen picks flagged), unsigned draft rights
 * (Basketball-Reference active list), and two-way players by name.
 * Payrolls/rosters as of 2026-12-06 (Sports Bugle); restrictions as of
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
console.log(`Wrote src/data/2026-27.ts: 30 teams, ${totalPlayers} players, ${kickers} kickers, ${minimums} minimums, ${restricted} restricted, ${tpes} TPEs, ${totalHeldPicks} held + ${totalConditionalPicks} conditional picks, ${totalDraftRights} draft rights, ${twoWayTotal} two-ways`);
for (const r of report) {
  console.log(`${r.teamId} payroll ${r.payroll} salaries ${r.salarySum} unmodelled ${r.unmodelled} players ${r.players}/${r.rosterCount}`);
}
