import { classifyArchetype, positionGroupOf } from "./archetype.ts";
import { blockedTradeSignal, type BlockedTradeSignal } from "./blocked.ts";
import {
  lineupFit,
  playerRoles,
  type LineupFitResult,
} from "./lineup.ts";
import type { LeagueState, Player, Trade } from "./types.ts";
import { waiveSavings } from "./waive.ts";

/**
 * Problem-solved-per-team rationale (0.19.0). Herman's trigger
 * (Dec 29, 2026), reading the top Toronto deal card (Barrett ->
 * De'Andre Hunter + Dylan Cardwell): "I like the idea, but meaning
 * is lacking. Lower usage 3 and d for raps. High usage for kings?
 * What problem is this trade solving for each team? How is this
 * helping raps maximize kawhi". The old templates talked contract
 * status and depth charts ("deadline currency", "starter minutes
 * are crowded") instead of problems solved.
 *
 * This module answers, per team: (1) what problem does this solve,
 * (2) whose game does it maximize / how do possessions redistribute
 * (usage in/out, efficiency in/out, spacer coverage delta from the
 * lineup layer), and (3) the honest why-not (fit cost, price,
 * timeline mismatch). Direction-aware: a rebuilding team acquiring
 * a high-usage expiring contract is absorbing possessions with a
 * flip/clean-books exit; a team with a heliocentric star acquiring
 * a low-usage spacer is giving possessions back to that star.
 *
 * Labelled heuristic over snapshot facts only — every number comes
 * from fit/contract/standings data in the state; no invented stats,
 * no reported intent. Defence and shot location remain unmodelled
 * (3&D/spacer are proxies and say so where they bind).
 */

export type TeamDirection =
  | "contender"
  | "playoff"
  | "play-in"
  | "rebuild"
  | "unknown";

export interface ProblemCreated {
  /** Short label, e.g. "spacing loss", "expiring re-sign decision". */
  problem: string;
  /** 1 = manageable, 2 = real cost, 3 = deal-shaping. From existing
   *  signals only (coverage/usage/TS deltas, contract, direction). */
  severity: 1 | 2 | 3;
  detail: string;
  /** Replacement-cost estimate range, $M: what fixing this problem
   *  on the open market costs (MLE/BAE/minimum anchors). Range, not
   *  false precision. Labelled heuristic. */
  estimatedCostMillions: [number, number];
}

/** Dollar anchors for the problem ledger (0.19.0): replacement cost
 *  of fixing each problem shape on the open market. Anchors are the
 *  exception scale (non-tax MLE ~$14M, taxpayer MLE ~$6M, BAE ~$5M,
 *  minimum ~$2-3M in the 2026-27 cap era) and the surplus model's
 *  dollars-per-win; a primary-creator hole cannot be filled with an
 *  exception at all, hence $22-30M (trade/near-max territory). */
export const PROBLEM_VALUE_ANCHORS = {
  primaryCreatorHoleMillions: [22, 30],
  usageGiveBackSpacingWingMillions: [10, 16],
  defensiveSlotMillions: [8, 13],
  rebuildAbsorptionMillions: [5, 10],
  youngDevelopmentMillions: [5, 12],
  genericMillions: [2, 6],
  spacingLossMillions: [6, 10],
  smallBackcourtMillions: [3, 6],
  spacingDipMillions: [2, 4],
  minutesCrowdingMillions: [2, 4],
  blockedPlayerMillions: [4, 8],
  usageEfficiencyMillions: [3, 6],
  controlYearMillions: [3, 5],
  rosterSpotMillions: [1, 2],
  rosterOverflowMillions: [3, 6],
  timelineMismatchMillions: [3, 6],
  /** Re-sign risk as a share of current salary: the premium/
   *  uncertainty over the expiring number, not the whole contract. */
  expiringResignShareOfSalary: [0.25, 0.45],
  rfaResignShareOfSalary: [0.35, 0.65],
} as const;

export interface TeamProblemSolved {
  teamId: string;
  direction: TeamDirection;
  /** The problem this trade solves for this team, one sentence. */
  problemSolved: string;
  /** Whose game it maximizes, when the shape supports the claim. */
  maximizes?: string;
  incomingNames: string[];
  outgoingNames: string[];
  /** Minutes-weighted possession share in/out (usage * mpg / 48). */
  usageIn: number;
  usageOut: number;
  /** usageIn - usageOut; negative = possessions given back. */
  usageDelta: number;
  /** Usage-weighted TS% of modelled incoming/outgoing, when known. */
  trueShootingIn?: number;
  trueShootingOut?: number;
  /** Best-five spacer coverage after minus before (lineup layer). */
  spacerDelta: number;
  /** Best-five role-coverage score delta (lineup layer). */
  roleCoverageDelta: number;
  /** Contract years of control in minus out, where modelled. */
  controlYearsDelta: number;
  picksIn: number;
  picksOut: number;
  /** Problem ledger (0.19.0 addendum): problems this trade CREATES
   *  for this team — swapping problems for problems is the norm;
   *  a deal is good when the solved problem is scarcer/more
   *  expensive than the created ones. */
  problemsCreated: ProblemCreated[];
  /** Scarcity weight of the problem solved (1-3, heuristic). */
  solvedSeverity: 1 | 2 | 3;
  /** Net ledger framing: solved vs created severity. */
  netAssessment: string;
  /** Replacement-cost value range of the problem solved, $M. */
  solvedValueMillions: [number, number];
  /** Sum of created-problem cost ranges, $M. */
  createdCostMillions: [number, number];
  /** Net ledger range, $M: solved minus created (low uses created
   *  high, high uses created low). Midpoint sign is the read. */
  netValueMillions: [number, number];
  /** Guarantee-date levers (0.24.0): incoming non/partially guaranteed
   *  contracts that can still be waived before their guarantee date,
   *  with savings vs keeping — flexibility the headline salary hides. */
  guaranteeLevers?: {
    playerName: string;
    guaranteeDate: string | null;
    waiveByDate: string | null;
    savingsIfWaived: number;
  }[];
  /** Blocked-player / minutes-arbitrage signal (0.20.0). */
  blocked: BlockedTradeSignal;
}

export interface TradeRationale {
  teams: TeamProblemSolved[];
  /** Honest why-not: fit cost, price, timeline mismatch. */
  whyNot: string;
  /** Ready-to-render lines: per-team problem, maximization, why-not. */
  lines: string[];
  disclaimer: string;
}

export interface TradeRationaleOptions {
  /** Precomputed lineup fit (evaluateTrade/generateTrades have it). */
  lineup?: LineupFitResult;
  fairnessLabel?: "even" | "lean" | "lopsided" | "theft";
  /** Generation seed kind, when known (salary-dump framing). */
  kind?: string;
  /** Facilitator team id (0.21.0): that team's ledger is framed as
   *  renting absorption capacity for pick compensation, not as a
   *  basketball acquisition. */
  facilitatorTeamId?: string;
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (n: number) => `${round1(n)}%`;
const tsPct = (n: number) => `${round1(n * 100)}% TS`;

function directionOf(state: LeagueState, teamId: string): TeamDirection {
  const team = state.teams.find((t) => t.id === teamId);
  const st = team?.standings;
  if (!st || st.wins + st.losses === 0) return "unknown";
  const winPct = st.wins / (st.wins + st.losses);
  // Same bands as teamSignals in generate.ts.
  return winPct >= 0.58
    ? "contender"
    : winPct >= 0.5
      ? "playoff"
      : winPct >= 0.38
        ? "play-in"
        : "rebuild";
}

/** Minutes-weighted possession share: usage% is a share while on
 *  the floor, so a 13% usage backup at 12 mpg does not offset a
 *  26.6% starter. Contribution = usage * mpg / 48. */
function usageSum(players: Player[]): number {
  return round1(
    players.reduce(
      (sum, p) =>
        sum +
        ((p.fit?.usageRate ?? 0) * Math.min(p.fit?.minutesPerGame ?? 0, 48)) /
          48,
      0,
    ),
  );
}

function weightedTs(players: Player[]): number | undefined {
  let num = 0;
  let den = 0;
  for (const p of players) {
    const u = p.fit?.usageRate;
    const ts = p.fit?.trueShootingPct;
    if (u !== undefined && ts !== undefined && (p.fit?.minutesPerGame ?? 0) >= 12) {
      num += u * ts;
      den += u;
    }
  }
  return den > 0 ? Math.round((num / den) * 1000) / 1000 : undefined;
}

function controlYears(players: Player[]): number {
  return players.reduce((sum, p) => sum + (p.contract?.yearsRemaining ?? 0), 0);
}

function headlineOf(players: Player[]): Player | undefined {
  return [...players].sort(
    (a, b) =>
      (b.fit?.usageRate ?? 0) * (b.fit?.minutesPerGame ?? 0) -
      (a.fit?.usageRate ?? 0) * (a.fit?.minutesPerGame ?? 0) ||
      b.salary - a.salary,
  )[0];
}

function starLine(p: Player): string {
  const games = p.fit?.games;
  return `${p.name} (${pct(p.fit?.usageRate ?? 0)} usage${games !== undefined && games < 5 ? `, ${games}-game sample` : ""})`;
}

/**
 * Build the problem-solved-per-team rationale for any trade.
 * Pure over the state; reuses the lineup layer for role coverage.
 */
export function tradeRationale(
  state: LeagueState,
  trade: Trade,
  options: TradeRationaleOptions = {},
): TradeRationale {
  const lineup = options.lineup ?? lineupFit(state, trade);
  const home = new Map<string, Player>();
  for (const t of state.teams) for (const p of t.players) home.set(p.id, p);
  const teamIds = trade.sides.map((s) => s.teamId);

  const incomingFor = (teamId: string): Player[] => {
    const out: Player[] = [];
    for (const side of trade.sides) {
      if (side.teamId === teamId) continue;
      for (const id of side.outgoingPlayerIds) {
        const dest =
          trade.playerDestinations?.[id] ??
          (teamIds.length === 2 ? teamIds.find((t) => t !== side.teamId) : undefined);
        if (dest === teamId) {
          const p = home.get(id);
          if (p) out.push(p);
        }
      }
    }
    return out;
  };
  const picksFor = (teamId: string): { picksIn: number; picksOut: number } => {
    let picksIn = 0;
    let picksOut = 0;
    for (const side of trade.sides) {
      const n = side.outgoingPickIds?.length ?? 0;
      if (side.teamId === teamId) picksOut += n;
      else if (
        trade.pickDestinations
          ? (side.outgoingPickIds ?? []).some(
              (id) => trade.pickDestinations?.[id] === teamId,
            )
          : teamIds.length === 2
      ) {
        picksIn += trade.pickDestinations
          ? (side.outgoingPickIds ?? []).filter(
              (id) => trade.pickDestinations?.[id] === teamId,
            ).length
          : n;
      }
    }
    for (const m of trade.pickMovements ?? []) {
      if (m.fromTeamId === teamId) picksOut += 1;
      if (m.toTeamId === teamId) picksIn += 1;
    }
    return { picksIn, picksOut };
  };

  const teams: TeamProblemSolved[] = [];
  const whyNotCandidates: { weight: number; text: string }[] = [];

  for (const side of trade.sides) {
    const teamId = side.teamId;
    const team = state.teams.find((t) => t.id === teamId);
    if (!team) continue;
    const direction = directionOf(state, teamId);
    const outgoing = side.outgoingPlayerIds
      .map((id) => home.get(id))
      .filter(Boolean) as Player[];
    const incoming = incomingFor(teamId);
    const outgoingIds = new Set(outgoing.map((p) => p.id));
    const remaining = team.players.filter((p) => !outgoingIds.has(p.id));
    const usageIn = usageSum(incoming);
    const usageOut = usageSum(outgoing);
    const usageDelta = round1(usageIn - usageOut);
    const trueShootingIn = weightedTs(incoming);
    const trueShootingOut = weightedTs(outgoing);
    const teamLineup = lineup.teams.find((t) => t.teamId === teamId);
    const spacerDelta =
      (teamLineup?.after.coverage.spacer ?? 0) -
      (teamLineup?.before.coverage.spacer ?? 0);
    const roleCoverageDelta = teamLineup?.coverageDelta ?? 0;
    const controlYearsDelta = controlYears(incoming) - controlYears(outgoing);
    const { picksIn, picksOut } = picksFor(teamId);
    const inHead = headlineOf(incoming);
    const outHead = headlineOf(outgoing);
    // The star(s) whose game a usage give-back maximizes: highest
    // remaining usage at starter minutes. A tiny sample (Kawhi, 2
    // games) still names the star — the sample is stated, not hidden.
    const stars = remaining
      .filter(
        (p) =>
          (p.fit?.usageRate ?? 0) >= 26 && (p.fit?.minutesPerGame ?? 0) >= 20,
      )
      .sort((a, b) => (b.fit?.usageRate ?? 0) - (a.fit?.usageRate ?? 0))
      .slice(0, 2);
    const starNames = stars.map(starLine).join(" and ");

    // Creator-slot fill: incoming guard primary creator where the
    // remaining roster's creation came from forwards (Scoot shape).
    const creatorIn = incoming.find(
      (p) =>
        positionGroupOf(p.fit?.position) === "guard" &&
        playerRoles(p).credibleRoles.includes("primary-creator"),
    );
    const remainingGuardCreator = remaining.some(
      (p) =>
        positionGroupOf(p.fit?.position) === "guard" &&
        playerRoles(p).credibleRoles.includes("primary-creator"),
    );
    const reslotGuard = remaining
      .filter(
        (p) =>
          positionGroupOf(p.fit?.position) === "guard" &&
          (p.fit?.usageRate ?? 0) >= 18 &&
          (p.fit?.trueShootingPct ?? 0) >= 0.53,
      )
      .sort((a, b) => (b.fit?.usageRate ?? 0) - (a.fit?.usageRate ?? 0))[0];

    const inArch = inHead ? classifyArchetype(inHead).archetype : "unmodelled";
    const youngIn = incoming.find((p) =>
      ["young-prospect", "young-cornerstone"].includes(
        classifyArchetype(p).archetype,
      ),
    );
    const expiringIn = inHead?.contract?.yearsRemaining !== undefined &&
      inHead.contract.yearsRemaining <= 1;
    const salaryIn = incoming.reduce((s, p) => s + p.salary, 0);
    const salaryOut = outgoing.reduce((s, p) => s + p.salary, 0);

    let problemSolved: string;
    let maximizes: string | undefined;
    let solvedSeverity: 1 | 2 | 3 = 1;
    let solvedValue: [number, number] = [
      ...PROBLEM_VALUE_ANCHORS.genericMillions,
    ];

    // Pure absorption (0.25.0): one side sends a contract whole into
    // cap room / a traded player exception, no salary back. Sender
    // solved = room created; absorber solved = asset bought. The
    // salary itself is priced by surplus/compensation, so the ledger
    // must not charge it again as tax pressure below.
    const pureAbsorptionSender =
      options.kind === "absorption" && outgoing.length >= 1 && incoming.length === 0;
    const pureAbsorptionAbsorber =
      options.kind === "absorption" && incoming.length >= 1 && outgoing.length === 0;
    if (pureAbsorptionSender) {
      solvedSeverity = 2;
      const shedM = Math.round((salaryOut / 1_000_000) * 10) / 10;
      solvedValue = [Math.round(shedM * 0.3 * 10) / 10, Math.round(shedM * 0.5 * 10) / 10];
      problemSolved =
        `${teamId} sheds ${outHead?.name ?? "the contract"} whole into absorption: ` +
        `$${shedM}M of salary out, no money back` +
        (picksOut > 0 ? `, attaching ${picksOut} pick(s) as the price` : "") +
        (picksIn > 0 ? `, paid ${picksIn} pick(s) for the asset` : "") +
        ` — room against the aprons plus a fresh traded player exception for the outgoing figure. ` +
        `The roster spot and the possessions are the basketball return.`;
      maximizes = stars.length ? starNames : undefined;
    } else if (pureAbsorptionAbsorber) {
      solvedSeverity = 2;
      solvedValue = picksIn >= 2 ? [5, 10] : picksIn === 1 ? [3, 7] : [2, 6];
      problemSolved =
        `${teamId} buys ${inHead?.name ?? "the contract"} with absorption room` +
        (picksIn > 0 ? ` and ${picksIn} pick(s) attached` : "") +
        (picksOut > 0 ? ` for ${picksOut} pick(s)` : "") +
        `: an expiring/rotation asset without sending matching salary` +
        (expiringIn
          ? `; expiring deal means Bird rights, a flip chip, or clean books in July`
          : `; control years ${controlYearsDelta >= 0 ? "+" : ""}${controlYearsDelta}`) +
        `. Direction ${direction} is the assumption that makes spending the exception coherent.`;
    } else if (options.facilitatorTeamId === teamId) {
      // Facilitator ledger (0.21.0): the problem solved is the other
      // teams' — this team rents cap/roster room and is paid in picks
      // (plus whatever flip value the absorbed contract carries).
      solvedSeverity = 2;
      solvedValue = picksIn >= 2 ? [5, 10] : picksIn === 1 ? [3, 7] : [1, 4];
      const absorbed = incoming
        .map((pl) => `${pl.name} ($${Math.round(pl.salary / 1_000_000)}M${pl.contract && pl.contract.yearsRemaining <= 1 ? ", expiring" : ""})`)
        .join(", ");
      problemSolved =
        `${teamId} facilitates: absorbs ${absorbed || "salary"} so the other two teams can match money/roster spots` +
        (picksIn > 0
          ? `, paid ${picksIn} pick(s) for the room`
          : `, with no pick compensation attached — the absorbed contract itself has to be the payment`) +
        (expiringIn
          ? `; expiring money is a flip candidate or clean books in July`
          : ``) +
        `. Direction ${direction} is what makes renting the room coherent.`;
    } else if (creatorIn && !remainingGuardCreator) {
      solvedSeverity = 3; // creator slot is the scarcest problem
      solvedValue = [...PROBLEM_VALUE_ANCHORS.primaryCreatorHoleMillions];
      problemSolved =
        `${teamId} fills the primary-creator slot: ${creatorIn.name} ` +
        `(${pct(creatorIn.fit?.usageRate ?? 0)} usage at ${creatorIn.fit?.position ?? "guard"}) ` +
        `drive-first creator where remaining creation came from forwards` +
        (reslotGuard
          ? `; ${reslotGuard.name} re-slots off the ball to shooting guard/spacer`
          : "") +
        `.`;
      maximizes = reslotGuard
        ? `${reslotGuard.name} off the ball${stars.length ? `, and ${starNames} with a real point guard bending the defence` : ""}`
        : stars.length
          ? starNames
          : undefined;
    } else if (
      usageDelta < 0 &&
      inHead &&
      outHead &&
      ((outHead.fit?.usageRate ?? 0) - (inHead.fit?.usageRate ?? 0) >= 5 ||
        ((outHead.fit?.usageRate ?? 0) - (inHead.fit?.usageRate ?? 0) >= 3 &&
          (trueShootingIn ?? 0) - (trueShootingOut ?? 0) >= 0.02)) &&
      trueShootingIn !== undefined &&
      trueShootingOut !== undefined &&
      trueShootingIn > trueShootingOut
    ) {
      solvedSeverity = 2;
      solvedValue = [...PROBLEM_VALUE_ANCHORS.usageGiveBackSpacingWingMillions];
      // Usage give-back: lower-usage, more efficient incoming.
      const archLabel =
        inArch === "three-and-d-wing"
          ? "low-usage 3&D wing"
          : classifyArchetype(inHead).label;
      problemSolved =
        `${teamId} trades usage for fit: ${outHead.name} (${pct(outHead.fit?.usageRate ?? 0)} usage${outHead.fit?.trueShootingPct !== undefined ? `, ${tsPct(outHead.fit.trueShootingPct)}` : ""}) ` +
        `out, ${inHead.name} (${pct(inHead.fit?.usageRate ?? 0)} usage${inHead.fit?.trueShootingPct !== undefined ? `, ${tsPct(inHead.fit.trueShootingPct)}` : ""}, ${archLabel}) in: possessions given back` +
        (spacerDelta > 0 ? `, spacer coverage +${spacerDelta}` : "") +
        (stars.length
          ? positionGroupOf(inHead.fit?.position) === "big"
            ? ` to ${starNames} — efficient finisher, no plays called`
            : ` to ${starNames} — the Danny Green slot: room + lighter defensive load`
          : ` to the remaining core`) +
        `.`;
      maximizes = stars.length ? starNames : undefined;
    } else if (
      direction === "rebuild" &&
      inHead &&
      (inHead.fit?.usageRate ?? 0) >= 23
    ) {
      solvedSeverity = 2;
      solvedValue = [...PROBLEM_VALUE_ANCHORS.rebuildAbsorptionMillions];
      // Rebuild absorption: high-usage incoming on a losing team.
      const record = team.standings
        ? `${team.standings.wins}-${team.standings.losses}`
        : "rebuilding";
      problemSolved =
        `${teamId} (${record}, rebuild) absorbs possessions: ${inHead.name} ` +
        `(${pct(inHead.fit?.usageRate ?? 0)} usage${inHead.fit?.pointsPerGame !== undefined ? `, ${inHead.fit.pointsPerGame} ppg` : ""}) ` +
        `fills high-usage minutes a rebuild must fill anyway` +
        (expiringIn
          ? `; expiring deal is a flip candidate or clean books in July`
          : controlYearsDelta > 0
            ? `; +${controlYearsDelta} control year(s)`
            : "") +
        (outHead ? `. ${outHead.name}: finishing piece, nothing to finish yet` : "") +
        `.`;
    } else if (
      inHead &&
      usageDelta < 0 &&
      (playerRoles(inHead).credibleRoles.includes("point-of-attack-defence") ||
        playerRoles(inHead).credibleRoles.includes("three-and-d-wing")) &&
      (inHead.fit?.usageRate ?? 99) < (outHead?.fit?.usageRate ?? 0)
    ) {
      solvedSeverity = 2;
      solvedValue = [...PROBLEM_VALUE_ANCHORS.defensiveSlotMillions];
      // Defensive-slot fill at lower usage (White-for-Quickley shape):
      // the return is the role + possessions back, not efficiency.
      problemSolved =
        `${teamId} trades usage for a defensive slot: ${outHead?.name} (${pct(outHead?.fit?.usageRate ?? 0)} usage) out, ` +
        `${inHead.name} (${pct(inHead.fit?.usageRate ?? 0)} usage, point-of-attack/3&D) in` +
        (picksIn > 0 ? `, plus ${picksIn} pick(s)` : "") +
        `: possessions given back` +
        (stars.length ? ` to ${starNames}, hardest guard assignment off the star` : "") +
        `.`;
      maximizes = stars.length ? starNames : undefined;
    } else if (youngIn && (direction === "rebuild" || direction === "play-in")) {
      solvedSeverity = 2;
      solvedValue = [...PROBLEM_VALUE_ANCHORS.youngDevelopmentMillions];
      problemSolved =
        `${teamId} buys development: ${youngIn.name} (${classifyArchetype(youngIn).label}` +
        `${youngIn.fit?.age !== undefined ? `, age ${youngIn.fit.age}` : ""}) ` +
        `gets the minutes and control years (${controlYearsDelta >= 0 ? "+" : ""}${controlYearsDelta} net) a ${direction} timeline can spend` +
        (outHead ? `, moving ${outHead.name}'s present-tense salary` : "") +
        `.`;
      maximizes = `${youngIn.name}'s development runway`;
    } else if (
      picksIn >= 1 &&
      picksOut === 0 &&
      usageDelta < 0 &&
      (direction === "rebuild" ||
        (outHead?.contract?.yearsRemaining ?? 9) <= 1)
    ) {
      problemSolved =
        `${teamId} converts present salary into future assets: ${picksIn} pick(s) in, ` +
        `possession share ${usageOut} out / ${usageIn} in` +
        (outHead?.contract && outHead.contract.yearsRemaining <= 1
          ? `, and ${outHead.name}'s expiring deal becomes draft capital instead of walking for nothing`
          : "") +
        `. Direction ${direction} makes the timeline trade coherent.`;
    } else if (
      inHead &&
      usageDelta >= 2 &&
      (direction === "contender" || direction === "playoff")
    ) {
      problemSolved =
        `${teamId} adds creation for a ${direction} push: ${inHead.name} ` +
        `(${pct(inHead.fit?.usageRate ?? 0)} usage${trueShootingIn !== undefined ? `, ${tsPct(trueShootingIn)}` : ""}) ` +
        `raises the offence's ceiling` +
        (picksOut > 0 ? ` at the cost of ${picksOut} pick(s)` : "") +
        (stars.length
          ? `; the fit question is sharing possessions with ${starNames}`
          : "") +
        `.`;
    } else if (salaryOut - salaryIn >= 8_000_000) {
      problemSolved =
        `${teamId} buys payroll relief: $${Math.round((salaryOut - salaryIn) / 1_000_000)}M of salary out` +
        (options.kind === "salary-dump"
          ? ` — escaping the future years is the point, and the attached pick(s) are the price`
          : `, room that matters against the aprons`) +
        (controlYearsDelta < 0
          ? `, shedding ${Math.abs(controlYearsDelta)} year(s) of control`
          : "") +
        `.`;
    } else if (
      teamLineup &&
      teamLineup.minutesUnlocks.length > 0 &&
      (inHead?.fit?.usageRate ?? 0) < (outHead?.fit?.usageRate ?? 0)
    ) {
      const unlock = teamLineup.minutesUnlocks[0]!;
      problemSolved =
        `${teamId} opens a starter spot: ${unlock.playerName} enters the best five ` +
        `with ${outHead?.name ?? "the blocker"} outgoing — minutes unlock for a young prospect ` +
        `is the return, not the incoming salary.`;
      maximizes = `${unlock.playerName}'s starter runway`;
    } else if (inHead && outHead) {
      const archIn = classifyArchetype(inHead).label;
      const archOut = classifyArchetype(outHead).label;
      problemSolved =
        `${teamId} swaps archetypes: ${outHead.name} (${archOut}, ${pct(outHead.fit?.usageRate ?? 0)} usage) ` +
        `for ${inHead.name} (${archIn}, ${pct(inHead.fit?.usageRate ?? 0)} usage)` +
        (roleCoverageDelta !== 0
          ? `; best-five role coverage moves ${roleCoverageDelta >= 0 ? "+" : ""}${roleCoverageDelta}`
          : "") +
        (controlYearsDelta !== 0
          ? `, control years ${controlYearsDelta >= 0 ? "+" : ""}${controlYearsDelta}`
          : "") +
        (stars.length &&
        (inHead.fit?.usageRate ?? 0) < (outHead.fit?.usageRate ?? 0)
          ? `; the headline's lighter load returns possessions toward ${starNames}`
          : "") +
        `. Direction ${direction} is the assumption that makes it coherent.`;
      if (
        stars.length &&
        (inHead.fit?.usageRate ?? 0) < (outHead.fit?.usageRate ?? 0)
      )
        maximizes = starNames;
    } else {
      problemSolved =
        `${teamId} adjusts the margins (${direction} direction): ` +
        `${incoming.map((p) => p.name).join(", ") || "no players"} in, ` +
        `${outgoing.map((p) => p.name).join(", ") || "no players"} out` +
        (picksIn || picksOut ? `, picks ${picksIn} in / ${picksOut} out` : "") +
        `.`;
    }


    // --- Problem ledger: what this trade creates for this team ---
    const problemsCreated: ProblemCreated[] = [];
    const addProblem = (
      problem: string,
      severity: 1 | 2 | 3,
      detail: string,
      cost: readonly [number, number],
    ) =>
      problemsCreated.push({
        problem,
        severity,
        detail,
        estimatedCostMillions: [cost[0], cost[1]],
      });
    const absorptionBranch =
      direction === "rebuild" &&
      inHead !== undefined &&
      (inHead.fit?.usageRate ?? 0) >= 23;
    if (spacerDelta < 0) {
      addProblem(
        "spacing loss",
        spacerDelta <= -2 ? 3 : 2,
        `best-five spacer coverage down ${Math.abs(spacerDelta)} — driving lanes narrow for ${stars[0]?.name ?? "the remaining core"}`,
        PROBLEM_VALUE_ANCHORS.spacingLossMillions,
      );
    } else if (roleCoverageDelta <= -0.02) {
      // Dedupe: coverage drop and spacing loss are the same wound
      // counted twice; charge only the larger, named one.
      addProblem(
        "role coverage drop",
        roleCoverageDelta <= -0.08 ? 3 : 2,
        `best-five role coverage ${roleCoverageDelta} after vs before`,
        PROBLEM_VALUE_ANCHORS.spacingLossMillions,
      );
    }
    if (usageDelta > 2 && stars.length >= 1 && !creatorIn && !absorptionBranch) {
      const effDip =
        trueShootingIn !== undefined &&
        trueShootingOut !== undefined &&
        trueShootingOut - trueShootingIn >= 0.03;
      addProblem(
        effDip ? "usage added at lower efficiency" : "usage added",
        2,
        `possession share ${usageOut} out / ${usageIn} in against ${starNames} — someone's role shrinks` +
          (effDip
            ? `, and incoming ${tsPct(trueShootingIn!)} vs outgoing ${tsPct(trueShootingOut!)}`
            : ""),
        PROBLEM_VALUE_ANCHORS.usageEfficiencyMillions,
      );
    }
    if (creatorIn && reslotGuard) {
      addProblem(
        "small backcourt",
        2,
        `${creatorIn.name} + ${reslotGuard.name} is a guard-guard starting pair — defensive matchup cost against big wings (height unmodelled; role proxy)`,
        PROBLEM_VALUE_ANCHORS.smallBackcourtMillions,
      );
      if (spacerDelta <= 0) {
        addProblem(
          "spacing dip",
          1,
          `creator is drive-first (${creatorIn.fit?.trueShootingPct !== undefined ? tsPct(creatorIn.fit.trueShootingPct) : "efficiency unmodelled"}) — defences go under screens until the jumper proves otherwise`,
          PROBLEM_VALUE_ANCHORS.spacingDipMillions,
        );
      }
    }
    if (inHead && (inHead.fit?.minutesPerGame ?? 0) >= 28 && !creatorIn) {
      const group = positionGroupOf(inHead.fit?.position);
      const entrenched = remaining.filter(
        (p) =>
          positionGroupOf(p.fit?.position) === group &&
          (p.fit?.minutesPerGame ?? 0) >= 20,
      );
      if (entrenched.length >= 2) {
        addProblem(
          "minutes crowding",
          entrenched.length >= 3 ? 2 : 1,
          `${inHead.name} (${inHead.fit!.minutesPerGame} mpg) joins ${entrenched.map((p) => `${p.name} (${p.fit!.minutesPerGame} mpg)`).join(", ")} in the ${group} rotation — starter minutes must be taken from someone`,
          PROBLEM_VALUE_ANCHORS.minutesCrowdingMillions,
        );
      }
      const blockedYoung = remaining.find(
        (p) =>
          ["young-prospect", "young-cornerstone"].includes(
            classifyArchetype(p).archetype,
          ) &&
          positionGroupOf(p.fit?.position) === group &&
          (p.fit?.minutesPerGame ?? 0) < 26,
      );
      if (blockedYoung) {
        const crowdingIdx = problemsCreated.findIndex(
          (p) => p.problem === "minutes crowding",
        );
        if (crowdingIdx >= 0) problemsCreated.splice(crowdingIdx, 1);
        addProblem(
          "blocked player created",
          2,
          `${inHead.name}'s starter minutes sit in front of ${blockedYoung.name} (${blockedYoung.fit?.minutesPerGame ?? "?"} mpg, ${classifyArchetype(blockedYoung).label}) — development minutes get scarcer`,
          PROBLEM_VALUE_ANCHORS.blockedPlayerMillions,
        );
      }
    }
    if (
      expiringIn &&
      inHead &&
      !absorptionBranch &&
      options.facilitatorTeamId !== teamId
    ) {
      const youngExpiring = (inHead.fit?.age ?? 99) <= 24;
      const share = youngExpiring
        ? PROBLEM_VALUE_ANCHORS.rfaResignShareOfSalary
        : PROBLEM_VALUE_ANCHORS.expiringResignShareOfSalary;
      const salaryM = inHead.salary / 1_000_000;
      addProblem(
        youngExpiring ? "RFA re-sign cost" : "expiring re-sign decision",
        2,
        youngExpiring
          ? `${inHead.name} is expiring at age ${inHead.fit!.age} (free agent summer ${inHead.contract!.freeAgencyYear}) — the audition ends in a restricted-free-agency bill; starter play prices him up`
          : `${inHead.name} is expiring (free agent summer ${inHead.contract!.freeAgencyYear}) — re-sign in July or lose him for nothing`,
        [
          Math.round(salaryM * share[0] * 10) / 10,
          Math.round(salaryM * share[1] * 10) / 10,
        ],
      );
    }
    if (controlYearsDelta <= -2) {
      addProblem(
        "control years lost",
        controlYearsDelta <= -4 ? 3 : 2,
        `${Math.abs(controlYearsDelta)} year(s) of contract control given up`,
        [
          Math.abs(controlYearsDelta) * PROBLEM_VALUE_ANCHORS.controlYearMillions[0],
          Math.abs(controlYearsDelta) * PROBLEM_VALUE_ANCHORS.controlYearMillions[1],
        ],
      );
    }
    const rosterAfter = remaining.length + incoming.length;
    if (rosterAfter > 15) {
      addProblem(
        "roster spots",
        3,
        `${rosterAfter} standard contracts after — someone must be waived or moved`,
        PROBLEM_VALUE_ANCHORS.rosterOverflowMillions,
      );
    } else if (rosterAfter === 15 && incoming.length > outgoing.length) {
      addProblem(
        "roster spots",
        1,
        "roster full at 15 after — no room for the buyout market",
        PROBLEM_VALUE_ANCHORS.rosterSpotMillions,
      );
    }
    if (salaryIn - salaryOut >= 5_000_000) {
      const deltaM = (salaryIn - salaryOut) / 1_000_000;
      addProblem(
        "tax/apron pressure",
        team.hardCap ? 3 : 2,
        `$${Math.round(deltaM)}M more salary${team.hardCap ? ` against a hard cap at the ${team.hardCap} apron` : ""}` +
          (pureAbsorptionAbsorber
            ? " — absorption room spent; charge is the flexibility share, the salary is priced by surplus/compensation"
            : ""),
        pureAbsorptionAbsorber
          ? [Math.round(deltaM * 0.2 * 10) / 10, Math.round(deltaM * 0.35 * 10) / 10]
          : [Math.round(deltaM * 10) / 10, Math.round(deltaM * 2 * 10) / 10],
      );
    }
    if (
      direction === "rebuild" &&
      inHead &&
      (inHead.fit?.age ?? 0) >= 29 &&
      (inHead.fit?.usageRate ?? 0) < 23
    ) {
      addProblem(
        "timeline mismatch",
        2,
        `${inHead.name} is ${inHead.fit!.age} joining a rebuild — flip him again or he ages on a losing team`,
        PROBLEM_VALUE_ANCHORS.timelineMismatchMillions,
      );
    }
    // Future-year cap-sheet delta (0.22.0): non-expiring money back
    // for expiring money is next season's headroom loss — the
    // "costs Battle" problem, in numbers.
    const nextSeasonDelta =
      incoming.reduce((sum, p) => sum + (p.contract?.salariesByYear?.[1] ?? 0), 0) -
      outgoing.reduce((sum, p) => sum + (p.contract?.salariesByYear?.[1] ?? 0), 0);
    if (nextSeasonDelta >= 8_000_000) {
      const deltaM = Math.round((nextSeasonDelta / 1_000_000) * 10) / 10;
      addProblem(
        "future money added",
        nextSeasonDelta >= 16_000_000 ? 3 : 2,
        `+$${deltaM}M committed next season vs the outgoing shape — that headroom is next summer's re-signing money`,
        // Headroom loss, not full salary: the incoming players carry
        // value; charge the flexibility share only.
        [Math.round(deltaM * 0.35 * 10) / 10, Math.round(deltaM * 0.5 * 10) / 10],
      );
    }
    const createdCost: [number, number] = [
      Math.round(problemsCreated.reduce((sum, p) => sum + p.estimatedCostMillions[0], 0) * 10) / 10,
      Math.round(problemsCreated.reduce((sum, p) => sum + p.estimatedCostMillions[1], 0) * 10) / 10,
    ];
    const netValue: [number, number] = [
      Math.round((solvedValue[0] - createdCost[1]) * 10) / 10,
      Math.round((solvedValue[1] - createdCost[0]) * 10) / 10,
    ];
    const netMid = (netValue[0] + netValue[1]) / 2;
    const fmtRange = (r: [number, number]) => `$${r[0]}-${r[1]}M`;
    const netAssessment =
      problemsCreated.length === 0
        ? `Net ledger for ${teamId}: solved ~${fmtRange(solvedValue)}, created none seen — net ~${fmtRange(netValue)}.`
        : netMid > 2
          ? `Net ledger for ${teamId}: solved ~${fmtRange(solvedValue)} vs created ~${fmtRange(createdCost)} — net ~${fmtRange(netValue)}; solved problem is scarcer.`
          : netMid < -2
            ? `Net ledger for ${teamId}: solved ~${fmtRange(solvedValue)} vs created ~${fmtRange(createdCost)} — net ~${fmtRange(netValue)}; buying a bigger problem than it sells.`
            : `Net ledger for ${teamId}: solved ~${fmtRange(solvedValue)} vs created ~${fmtRange(createdCost)} — net ~${fmtRange(netValue)}; comparable problems, pick your poison.`;

    const guaranteeLevers = incoming
      .filter((p) => {
        const g = p.contract?.guarantee;
        return g && g.status !== "fully-guaranteed" && (!g.waiveByDate || state.date <= g.waiveByDate);
      })
      .map((p) => {
        // Savings computed on the sending team's books (same salary/
        // guarantee); the lever travels with the contract.
        const sender = state.teams.find((t) => t.players.some((x) => x.id === p.id));
        const r = sender ? waiveSavings(state, sender.id, p.id, state.date) : null;
        return {
          playerName: p.name,
          guaranteeDate: p.contract!.guarantee!.guaranteeDate ?? null,
          waiveByDate: p.contract!.guarantee!.waiveByDate ?? null,
          savingsIfWaived: r?.savings ?? 0,
        };
      })
      .filter((l) => l.savingsIfWaived > 250_000);
    const blocked = blockedTradeSignal(
      state,
      teamId,
      incoming.map((p) => p.id),
      outgoing.map((p) => p.id),
    );
    teams.push({
      teamId,
      direction,
      problemSolved,
      ...(maximizes ? { maximizes } : {}),
      incomingNames: incoming.map((p) => p.name),
      outgoingNames: outgoing.map((p) => p.name),
      usageIn,
      usageOut,
      usageDelta,
      ...(trueShootingIn !== undefined ? { trueShootingIn } : {}),
      ...(trueShootingOut !== undefined ? { trueShootingOut } : {}),
      spacerDelta,
      roleCoverageDelta,
      controlYearsDelta,
      picksIn,
      picksOut,
      problemsCreated,
      solvedSeverity,
      netAssessment,
      solvedValueMillions: solvedValue,
      createdCostMillions: createdCost,
      netValueMillions: netValue,
      ...(guaranteeLevers.length ? { guaranteeLevers } : {}),
      blocked,
    });

    // --- Why-not candidates (honest cost side) ---
    if (teamLineup && teamLineup.redundancy > 0) {
      const line = teamLineup.detail.find((d) => d.startsWith("Redundancy:"));
      if (line) whyNotCandidates.push({ weight: 1.5, text: line });
    }
    if (roleCoverageDelta <= -0.02) {
      whyNotCandidates.push({
        weight: 3,
        text: `${teamId}'s best-five role coverage drops ${roleCoverageDelta} — the incoming shape fits worse than what leaves.`,
      });
    }
    if (
      expiringIn &&
      inHead &&
      direction !== "contender" &&
      direction !== "playoff" &&
      !(direction === "rebuild" && (inHead.fit?.usageRate ?? 0) >= 23)
    ) {
      whyNotCandidates.push({
        weight: 2,
        text: `${inHead.name} is expiring (free agent summer ${inHead.contract!.freeAgencyYear}) and ${teamId} is ${direction} — a rental without a contender's payoff, or a re-signing bill in July.`,
      });
    }
    if (
      direction === "rebuild" &&
      inHead &&
      (inHead.fit?.age ?? 0) >= 29 &&
      (inHead.fit?.usageRate ?? 0) < 23
    ) {
      whyNotCandidates.push({
        weight: 2,
        text: `${inHead.name} is ${inHead.fit!.age} joining a rebuild — timeline mismatch unless he is flipped again.`,
      });
    }
    if (
      inHead &&
      (inHead.fit?.usageRate ?? 0) >= 24 &&
      stars.length >= 2 &&
      usageDelta > 0
    ) {
      whyNotCandidates.push({
        weight: 2,
        text: `Possessions are finite: ${inHead.name} (${pct(inHead.fit?.usageRate ?? 0)} usage) joins ${starNames} — someone's role shrinks.`,
      });
    }
    if (
      expiringIn &&
      inHead &&
      outHead?.contract?.yearsRemaining !== undefined &&
      outHead.contract.yearsRemaining <= 1 &&
      direction !== "rebuild"
    ) {
      whyNotCandidates.push({
        weight: 3.5,
        text: `Both headline deals are expiring: ${teamId} pays ${outHead.name} for ${inHead.name}, a rental it must re-sign in July or lose for nothing — the fit has one spring to pay off.`,
      });
    }
    const healthIn = incoming.find(
      (p) => p.health?.status === "out" || p.health?.status === "season-ending",
    );
    if (healthIn) {
      whyNotCandidates.push({
        weight: 3,
        text: `${healthIn.name} is reported ${healthIn.health!.status}${healthIn.health!.injury ? ` (${healthIn.health!.injury})` : ""} — ${teamId} is buying availability risk.`,
      });
    }
    if (controlYearsDelta <= -3 && picksIn === 0) {
      whyNotCandidates.push({
        weight: 1,
        text: `${teamId} gives up ${Math.abs(controlYearsDelta)} year(s) of contract control with no pick coming back.`,
      });
    }
  }

  if (
    options.fairnessLabel === "theft" ||
    options.fairnessLabel === "lopsided"
  ) {
    whyNotCandidates.push({
      weight: 4,
      text: `Fairness reads ${options.fairnessLabel} under the default values — a front office only does this with information the engine does not have.`,
    });
  }

  whyNotCandidates.sort((a, b) => b.weight - a.weight);
  // Dedupe (0.20.1): why-not must add information beyond the
  // problems-created ledger — skip candidates restating a created
  // problem (expiring re-sign, coverage drop, timeline, control).
  const createdLabels = teams.flatMap((t) =>
    t.problemsCreated.map((p) => p.problem),
  );
  const restatesLedger = (text: string) =>
    (createdLabels.some((l) => l.includes("re-sign")) &&
      /expiring|rental|re-sign/.test(text)) ||
    (createdLabels.includes("role coverage drop") &&
      /role coverage drops/.test(text)) ||
    (createdLabels.includes("timeline mismatch") &&
      /timeline mismatch/.test(text)) ||
    (createdLabels.includes("control years lost") &&
      /contract control/.test(text));
  const whyNot =
    whyNotCandidates.find((c) => !restatesLedger(c.text))?.text ??
    "Price/legality risk aside, direction is a dated signal from the record, not reported intent — either side can simply say no.";

  const fmtR = (r: [number, number]) => `$${r[0]}-${r[1]}M`;
  const lines = [
    ...teams.flatMap((t) => [
      `Problem solved for ${t.teamId} (~${fmtR(t.solvedValueMillions)}): ${t.problemSolved}`,
      ...(t.problemsCreated.length > 0
        ? [
            `Problems created for ${t.teamId}: ${t.problemsCreated
              .map((p) => `${p.problem} (~$${p.estimatedCostMillions[0]}-${p.estimatedCostMillions[1]}M to fix)`)
              .join(", ")}.`,
          ]
        : []),
      t.netAssessment,
      ...t.blocked.detail,
    ]),
    `Why it might not: ${whyNot}`,
  ];

  return {
    teams,
    whyNot,
    lines,
    disclaimer:
      "Problem-solved rationale (0.19.0; facilitator ledger 0.21.0) is a labelled heuristic over snapshot facts (usage/efficiency/contract/standings/lineup role coverage): it names the basketball problem each side solves, whose game the redistribution maximizes, and a problem ledger of what each side creates (spacing, crowding, re-sign cost, roster/apron pressure) dollarized by replacement cost (exception-scale anchors in PROBLEM_VALUE_ANCHORS: MLE ~$14M, taxpayer MLE ~$6M, BAE ~$5M, minimum ~$2-3M; creator hole $22-30M because no exception fills it) — ranges, not false precision; a deal is good when the solved problem costs more to fix than the created ones. Direction is a dated signal from the record, not reported intent; defence is 2-year RAPM where qualified (0.23.0, Hoops Junkie; unknown otherwise), shot location unmodelled so spacer claims are proxies.",
  };
}
