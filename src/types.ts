/**
 * cba-lib core types.
 *
 * The engine is data-agnostic: consumers bring their own contract/team dataset
 * (there is no official public NBA contract API). All money is in whole dollars.
 * `payroll` is Apron Team Salary (the figure aprons and hard caps test against),
 * not raw cap payroll — see README "Data model notes".
 */

export type HardCap = "first" | "second" | null;

export interface ContractYear {
  season: string; // e.g. "2026-27"
  salary: number;
  option?: "player" | "team" | null;
  guaranteed?: boolean;
}

/** A future option year on a contract. `year` is the season's start year
 *  (2027 = the 2027-28 season). "eto" is an early-termination option,
 *  modelled like a player option for control purposes. Current-season
 *  options already exercised or declined are not listed. */
export interface ContractOption {
  year: number;
  type: "player" | "team" | "eto";
}

/** A signed contract extension: additional seasons already agreed, whether
 *  or not they have started. `startsYear` is the first extension season's
 *  start year (2027 = 2027-28); `years` counts extension seasons only, not
 *  seasons remaining on the prior deal; `totalValue` is the extension's
 *  reported total (projected for maximum-salary deals, whose exact value
 *  depends on the future cap). */
export interface ContractExtension {
  signedDate?: string; // ISO date
  startsYear: number;
  years: number;
  totalValue?: number;
}

/**
 * Contract-length facts for a player, as of the state's date. Optional and
 * backward compatible: omit and the value/generation models treat contract
 * length as unknown (single-season surplus, no expiring/extension signals).
 *
 * The built-in snapshot populates this from public contract tables (see
 * snapshot metadata for sources and coverage); caller states may supply
 * their own. Absence of a field means unknown, never asserted false — in
 * particular `extensionEligible` is set only where a source names the
 * player as extension-eligible with the decision outstanding.
 */
/**
 * Current-season guarantee structure (0.24.0). The league-wide salary
 * guarantee date is January 10: a standard contract still in force then
 * is guaranteed for the remainder of the season (Uniform Player
 * Contract, CBA Exhibit A ¶16(a)(iii)); to avoid the guarantee a player
 * must clear the 48-hour waiver period before Jan 10, so the practical
 * waive-by date is Jan 7. Individual contracts can set earlier trigger
 * dates (Art. II §4(l)). Absence of this field means guarantee status
 * is unknown — never asserted fully guaranteed.
 */
export interface ContractGuarantee {
  /** Guarantee status for the current season as of `asOf`. */
  status: "fully-guaranteed" | "partially-guaranteed" | "non-guaranteed";
  /** Protected amount for the current season if waived before the
   *  guarantee date (the floor the team still owes, on top of salary
   *  already earned). 0 for a pure non-guaranteed deal; equals the
   *  full salary when fully guaranteed. */
  guaranteedAmount?: number;
  /** ISO date the current-season salary becomes fully guaranteed
   *  (2027-01-10 league-wide default). */
  guaranteeDate?: string;
  /** Last ISO date a waiver request can clear the 48-hour claim
   *  period before `guaranteeDate` (2027-01-07 for Jan 10). */
  waiveByDate?: string;
  /** Guaranteed money in future seasons, where sourced. Absent =
   *  unknown; future-season dead money is then not asserted. */
  futureGuaranteedAmount?: number;
  asOf?: string;
  source?: string;
  note?: string;
}

export interface PlayerContract {
  /** Seasons remaining including the current one. 1 = expiring. */
  yearsRemaining: number;
  /** Salary per remaining season, current season first, as published.
   *  May differ from Player.salary in the current season where the
   *  snapshot salary is an apron figure (see Player.unlikelyBonuses).
   *  Length should equal yearsRemaining when present. */
  salariesByYear?: number[];
  /** Future option years only (see ContractOption). */
  options?: ContractOption[];
  /** Signed extension, when one is on the books. */
  extension?: ContractExtension;
  /** Extension-eligible with the decision outstanding, where sourced.
   *  Absent = unknown, not ineligible. */
  extensionEligible?: boolean;
  /** Summer the player reaches free agency if the contract runs its
   *  course, e.g. 2027 for a deal expiring after 2026-27. Option years are
   *  counted as played out; an earlier player-option/ETO year can bring
   *  free agency forward. */
  freeAgencyYear: number;
  /** Current-season guarantee structure (0.24.0); absent = unknown. */
  guarantee?: ContractGuarantee;
}

export type HealthStatus = "healthy" | "questionable" | "out" | "season-ending";

/** One completed season of availability history. gamesMissed is
 *  82 - gamesPlayed for that regular season; it counts every game not
 *  played (injury, rest, coach's decision, suspension, not yet in the
 *  rotation), not injury absences alone — the source table records
 *  appearances, not reasons. */
export interface PlayerHealthHistoryEntry {
  season: string; // e.g. "2025-26"
  gamesMissed: number;
  gamesPlayed?: number;
  note?: string;
}

/**
 * Reported health / availability facts for a player, as of `asOf`.
 * Optional and backward compatible: omit and health is unknown — absence
 * is never asserted healthy. `status` is the reported designation
 * (day-to-day listings map to "questionable"; "out for season" maps to
 * "season-ending"; "healthy" is set only where a source affirmatively
 * lists the player available/cleared, which the built-in snapshot does
 * not do — it carries reported injury listings plus games-missed
 * history, so a player with history but no status has unknown current
 * status, and a player with neither is simply unmodelled).
 *
 * `injury` and `expectedReturn` use reported language only, attributed
 * via `source`; the library makes no medical claim of its own.
 * `expectedReturn` is an ISO date when reporting gives one (an earliest
 * / estimated return, not a promise), otherwise the reported phrase
 * (e.g. "after the All-Star break (next update); expected before the
 * end of the regular season"). `since` is the ISO date the injury /
 * absence was first reported or the player last played, where sourced.
 */
export interface PlayerHealth {
  status?: HealthStatus;
  injury?: string;
  since?: string;
  expectedReturn?: string;
  history?: PlayerHealthHistoryEntry[];
  /** Sum of history gamesMissed over the last three completed seasons,
   *  when history is modelled. */
  gamesMissedLast3Seasons?: number;
  /** ISO date these facts were compiled / last reported. */
  asOf?: string;
  /** Attribution for status/injury/return, e.g. "ESPN injury list via
   *  FantasyEdge, Dec 24, 2026; team announcement Dec 17, 2026". */
  source?: string;
}

/**
 * Basketball-fit facts for a player (0.11.0): primary position, age, and
 * season-to-date production facts (games, minutes, usage, scoring,
 * efficiency). These are published statistics, not a rating — the
 * library bundles no composite player value, and fit scoring uses them
 * only for role/overlap realism (a high-usage scorer landing on a team
 * whose usage is already concentrated; starter minutes into an
 * entrenched same-position starter; age vs team direction).
 *
 * Optional and backward compatible: omit and fit is unknown (generation
 * fit components sit at their neutral midpoint). Absence of a field
 * means unknown, never zero — a player with no `fit` may simply not
 * have played yet. `usageRate` is a percentage (28.4 = 28.4% of team
 * possessions used while on the floor); `trueShootingPct` is a
 * fraction (0.612). `age` is age during the season as the source lists
 * it. The built-in snapshot populates this from Basketball-Reference
 * per-game/advanced tables (see snapshot metadata for coverage).
 */
export interface PlayerFit {
  /** Primary position as the source lists it, e.g. "PG", "SF", "C"
   *  (some sources give only "G"/"F"/"C"). */
  position?: string;
  /** Age during the season, as listed by the source. */
  age?: number;
  /** Games played season to date. */
  games?: number;
  minutesPerGame?: number;
  /** Usage rate as a percentage, e.g. 28.4. */
  usageRate?: number;
  pointsPerGame?: number;
  /** True shooting percentage as a fraction, e.g. 0.612. */
  trueShootingPct?: number;
  /** 2-year defensive RAPM (0.23.0, Hoops Junkie; negative =
   *  fewer points allowed = better). Absent = unknown/unqualified,
   *  never zero. */
  defensiveRapm2yr?: number;
  defensiveRapmRank?: number;
  /** ISO date these facts were compiled / the table's as-of date. */
  asOf?: string;
  /** Attribution, e.g. "Basketball-Reference 2026-27 per-game/advanced tables, Dec 24, 2026". */
  source?: string;
}

/** Team standings facts (0.11.0): record and conference rank as of
 *  `asOf`. Drives generation's buyer/seller refinement and age-window
 *  fit (contender vs rebuild direction). Omit and direction is inferred
 *  from payroll alone, labelled as such. */
export interface TeamStandings {
  wins: number;
  losses: number;
  conference?: "East" | "West";
  /** 1-15 within the conference. */
  conferenceRank?: number;
  asOf?: string;
  source?: string;
}

export interface Player {
  id: string;
  name: string;
  /** Current-season Salary in the CBA sense (2023 CBA Art. VII §3(d)(1)):
   *  base compensation plus likely Performance Bonuses; unlikely bonuses
   *  are excluded. This is the salary-matching figure for both sender
   *  (outgoing) and receiver (incoming, before kicker/poison-pill
   *  adjustments) under Art. VII §6(j). */
  salary: number;
  /** Current-season unlikely Performance Bonuses (Art. I §1(eeee)):
   *  Incentive Compensation excluded from Salary under Art. VII §3(d),
   *  but added back in Apron Team Salary under Art. VII §2(e)(1)(i).
   *  So unlikely bonuses do NOT count in salary matching, but they DO
   *  move with the player for apron/hard-cap payroll: the sender's
   *  Apron Team Salary drops by salary + unlikelyBonuses, the
   *  receiver's rises by the same. Omit when unknown/none — absence
   *  means unmodelled, and any such amount then stays in the team's
   *  unmodelled payroll gap (snapshot metadata reports it per team).
   *  Team-related bonuses can flip likely/unlikely when a player
   *  changes teams (the §3(d) test is re-run against the receiving
   *  team's prior season); that reclassification is not modelled. */
  unlikelyBonuses?: number;
  years?: ContractYear[];
  /** Contract-length facts (years remaining, salaries by year, options,
   *  signed extension, extension eligibility, free-agency year). Drives
   *  multi-year surplus in the value model and expiring/extension signals
   *  in generation. Omit when unknown. */
  contract?: PlayerContract;
  /** Reported health/availability (status, injury, expected return,
   *  games-missed history). Drives generation movability suppression
   *  and the value model's availability discount. Omit when unknown;
   *  absence is never asserted healthy. */
  health?: PlayerHealth;
  /** Basketball-fit facts (position, age, season-to-date minutes/usage/
   *  scoring/efficiency). Drives generation fit scoring and the value
   *  model's age-curve adjustment. Statistics, not a rating. Omit when
   *  unknown. */
  fit?: PlayerFit;
  /** Trade bonus as a fraction of salary, e.g. 0.15. Paid by the sending team;
   *  the receiving team's incoming figure (and payroll) includes it. */
  tradeKickerPct?: number;
  noTradeClause?: boolean;
  /** Poison-pill: incoming figure for the receiver is the average of the
   *  remaining contract years, while the sender counts current salary. */
  poisonPillIncomingSalary?: number;
  /** ISO date before which the player cannot be traded (recently signed). */
  tradeEligibleDate?: string;
  /** ISO date until which this player's salary cannot be aggregated with others
   *  (recently acquired). */
  aggregationLockedUntil?: string;
  /** Minimum-salary contract: can be absorbed via the minimum exception,
   *  exempt from salary matching. */
  isMinimum?: boolean;
  /** "two-way" contracts count $0 for salary matching, do not count against
   *  the cap/tax/aprons, cannot create a trade exception, and occupy a
   *  two-way slot (max 3) rather than a standard roster spot. Default
   *  "standard". Two-way players may also be listed in
   *  TeamState.twoWayPlayers instead of players. */
  contractType?: "standard" | "two-way";
  /** Team ids this player cannot be traded to (e.g. a restricted free agent
   *  whose offer sheet was matched cannot be traded to the team that
   *  tendered the offer for one year). */
  restrictedDestinations?: string[];
}

/** Terms of a sign-and-trade movement, keyed by player id in
 *  Trade.signAndTrades. The player re-signs with the sending team and is
 *  traded immediately; Player.salary is the new contract's first-year
 *  salary. */
export interface SignAndTradeTerms {
  /** Contract length in seasons, not counting option years. Must be 3 or 4. */
  years: number;
  /** First season must be fully guaranteed. */
  firstYearGuaranteed: boolean;
  /** Player was on the sender's roster at the end of the previous season
   *  (required). Set false to model a violation; omit if unknown/true. */
  wasOnSenderRosterAtSeasonEnd?: boolean;
  /** Salary in the final season of the previous contract. With a raise over
   *  20% (Bird/Early Bird re-signing by an over-cap team) base-year
   *  compensation applies: the sender's outgoing matching figure is the
   *  greater of previousSalary and 50% of the new salary, while the
   *  receiver counts the full new salary. */
  previousSalary?: number;
  /** Annual raise as a fraction of first-year salary (0.05 = 5%).
   *  Sign-and-trade contracts cap raises at 5% (the non-Bird rate;
   *  Art. VII §6(k) sign-and-trade terms) even when the sender holds
   *  Bird rights — one reason stars rarely sign-and-trade. Omit if
   *  unknown; validated when present. */
  annualRaisePct?: number;
}

/** Unsigned drafted player whose rights a team holds ("draft-and-stash").
 *  Zero salary, no roster spot, movable as a throw-in. */
export interface DraftRight {
  id: string;
  playerName: string;
  draftYear: number;
  /** Overall pick number, when known. */
  pickNumber?: number;
  round?: 1 | 2;
  /** Holder. Defaults to the containing team when omitted. */
  teamId?: string;
}

export interface DraftRightMovement {
  draftRightId: string;
  fromTeamId: string;
  toTeamId: string;
}

export interface PickProtection {
  /** Pick conveys only if it lands outside the top N selections
   *  (e.g. topN 4 = "top-4 protected", conveys at 5-30 in round 1). */
  topN?: number;
  /** Conveyance range as written by the source, e.g. "5-30", "31-55". */
  range?: string;
  description?: string;
}

export interface PickSwap {
  /** Team ids whose picks this right can swap with / against. */
  withTeamIds?: string[];
  /** "more" = holder takes the more favourable pick; "less" = the reverse. */
  favorable?: "more" | "less";
  description?: string;
}

/**
 * A draft-pick right held by a team. The containing TeamState is the holder;
 * `currentTeamId` repeats that for standalone use.
 *
 * Conveyance model (documented simplification): a pick is either held
 * outright (`conditional` absent/false — includes swap rights, which
 * guarantee the holder drafts *someone* in that round/year, and protected
 * picks the holder controls) or `conditional: true` (may or may not convey
 * to the holder depending on protections/swap outcomes elsewhere).
 * Stepien counts held firsts only; a conditional first does not satisfy
 * the rule because it may never arrive. Full conditional-conveyance chains
 * (rollovers, least/most-favourable webs) live in `description`, not in
 * executable form.
 */
export interface DraftPick {
  id: string;
  year: number;
  round: 1 | 2;
  /** Team whose draft position determines the slot, when known. For swap /
   *  most-or-least-favourable rights this is approximate — see description. */
  originalTeamId?: string;
  /** Holder. Defaults to the containing team when omitted. */
  currentTeamId?: string;
  /** Legacy alias of originalTeamId (pre-0.5). */
  fromTeamId?: string;
  protection?: PickProtection | string;
  swap?: PickSwap;
  /** May not convey to the holder (protection/swap outcome elsewhere). */
  conditional?: boolean;
  /** Second-apron frozen pick: cannot be traded while frozen. */
  frozen?: boolean;
  /** Season through which the pick is frozen, e.g. "2027-28". */
  frozenThrough?: string;
  /** Source description of the encumbrance, e.g. "Less favorable of MIL and
   *  NOP if either or both 5-30 (via NOP)". */
  description?: string;
}

/** Pre-0.5 name, kept as an alias. */
export type Pick = DraftPick;

export interface PickMovement {
  pickId: string;
  fromTeamId: string;
  toTeamId: string;
  /** A NEW right this trade grants on the grantor's (fromTeamId) own
   *  future pick — a swap right or a protected conveyance (0.26.0,
   *  see pickcurrency.ts) — rather than an existing inventory pick.
   *  `pickId` must equal createdRight.id. Validation checks the
   *  grantor actually holds a pick that year/round to encumber;
   *  Stepien: a granted swap leaves the grantor holding a first
   *  (the less favourable), a protected conveyance commits the
   *  grantor's held first that year. */
  createdRight?: DraftPick;
}

/** Kind of salary-absorption exception declared in use. Since the 2023 CBA
 *  the mid-level, room, and bi-annual exceptions can also absorb players
 *  acquired by trade, not only free-agent signings. Restrictions differ:
 *  - "tpe": absorbs amount + $250k (no buffer above the first apron);
 *    prior-season TPEs unusable above the first apron; no TPE usable
 *    above the second apron.
 *  - "non-taxpayer-mle" / "room" / "bae": absorb up to amount exactly;
 *    use hard-caps the team at the first apron.
 *  - "taxpayer-mle": absorbs up to amount exactly; use hard-caps the
 *    team at the second apron and is unavailable above it. */
export type ExceptionKind =
  | "tpe"
  | "non-taxpayer-mle"
  | "taxpayer-mle"
  | "room"
  | "bae";

export interface TradeException {
  id: string;
  amount: number;
  /** Default "tpe". */
  kind?: ExceptionKind;
  expires?: string; // ISO date
  /** ISO date the exception was created. One created in a prior league year
   *  cannot be used by a team finishing above the first apron. */
  createdDate?: string;
  /** Exception created by sending a player out via sign-and-trade: unusable
   *  by a team finishing above the second apron. */
  fromSignAndTrade?: boolean;
  /** Originating player/trade as sourced, e.g. "Ochai Agbaji" or
   *  "Dec 16, 2026 DEN-LAC trade (derived)". Absent = unknown. */
  origin?: string;
  /** Attribution for amount/expiry where it differs from the team's
   *  cap-sheet source. Absent = snapshot default source. */
  source?: string;
}

/** A traded player exception a trade creates for a team: the team sent out
 *  more matching salary than it took back and keeps the difference for one
 *  year (usable to absorb a player earning up to amount + $250k, subject to
 *  apron restrictions). */
export interface CreatedTradeException {
  amount: number;
  /** ISO date, one year after the trade date. */
  expires: string;
  fromSignAndTrade?: boolean;
  detail: string;
}

export interface TeamState {
  id: string;
  name?: string;
  /** Apron Team Salary before the trade. */
  payroll: number;
  hardCap: HardCap;
  rosterCount: number;
  players: Player[];
  /** Draft-pick rights the team holds (all years/rounds). Optional for
   *  backward compatibility: omit and pick rules simply have nothing to
   *  check (a trade moving picks then fails ownership). */
  picks?: DraftPick[];
  tradeExceptions?: TradeException[];
  /** Unsigned draft rights the team holds. Optional; omit and draft-right
   *  movements fail ownership. */
  draftRights?: DraftRight[];
  /** Two-way contract players (separate from the standard roster).
   *  contractType is implied "two-way"; salary is ignored ($0 matching). */
  twoWayPlayers?: Player[];
  /** Two-way slots filled, when twoWayPlayers are not itemised. */
  twoWayCount?: number;
  /** Cash already sent in trades this season (counts against the cash limit). */
  cashSentThisSeason?: number;
  /** Standings facts (record, conference rank). Drives generation
   *  direction signals. Omit when unknown. */
  standings?: TeamStandings;
}

export interface SeasonConstants {
  season: string;
  salaryCap: number;
  luxuryTax: number;
  firstApron: number;
  secondApron: number;
  /** Expanded-matching cushion: max incoming = outgoing + cushion in the
   *  middle band. $7.5M in 2023-24, grows with the cap. */
  matchingCushion: number;
  /** The $250k allowance in matching formulas. */
  matchingBuffer: number;
  /** Max cash a team may send in trades per season. */
  cashLimit: number;
  maxRoster: number;
  minRoster: number;
  /** Max standard contracts carried in the offseason/preseason (before
   *  regularSeasonStart, or after regularSeasonEnd). Default 21; teams
   *  must cut to maxRoster by the regular season. The minRoster warning
   *  likewise only applies in-season. */
  maxOffseasonRoster?: number;
  /** Max two-way contract slots. Default 3. */
  maxTwoWay?: number;
  /** ISO date of the in-season trade deadline, e.g. "2027-02-11". Trades
   *  after it and through regularSeasonEnd are violations. */
  tradeDeadline?: string;
  /** ISO date the regular season starts. Sign-and-trades cannot be
   *  completed once the regular season is underway. */
  regularSeasonStart?: string;
  /** ISO date the regular season ends. Trading reopens after it under
   *  offseason (next-season salary) rules this engine only warns about. */
  regularSeasonEnd?: string;
}

export interface LeagueState {
  constants: SeasonConstants;
  teams: TeamState[];
  /** ISO date the trade is evaluated on (eligibility windows). */
  date: string;
}

export interface TeamTradeSide {
  teamId: string;
  /** Player ids this team sends out. Destinations are in `playerDestinations`
   *  on the Trade, or inferred in a two-team trade. */
  outgoingPlayerIds: string[];
  /** Legacy pick form; destinations via Trade.pickDestinations (or inferred
   *  in a two-team trade). Prefer Trade.pickMovements. Both may be mixed. */
  outgoingPickIds?: string[];
  cashOut?: number;
  /** Standard-contract players this team waives as part of the deal to
   *  make roster room (not in the league state; roster-count effect only,
   *  no salary/dead-money modelling). Replay of real trades needs this:
   *  1-for-3 deadline deals routinely waive end-of-bench players. */
  waivedCount?: number;
  /** Player ids with no-trade clauses who have consented. */
  consentedPlayerIds?: string[];
  /** Trade exception ids this team uses to absorb incoming salary. */
  useTradeExceptionIds?: string[];
}

export interface Trade {
  sides: TeamTradeSide[];
  /** playerId -> receiving teamId. Required for 3+ team trades; in a two-team
   *  trade every outgoing player goes to the other team. Picks likewise via
   *  `pickDestinations`. */
  playerDestinations?: Record<string, string>;
  pickDestinations?: Record<string, string>;
  /** Explicit pick movements (preferred over outgoingPickIds +
   *  pickDestinations). A pick may appear once; the sender must hold it. */
  pickMovements?: PickMovement[];
  /** Explicit draft-right movements. Zero salary; ownership checked. */
  draftRightMovements?: DraftRightMovement[];
  /** playerId -> sign-and-trade terms for outgoing players re-signed and
   *  traded immediately. Receiver is hard-capped at the first apron. */
  signAndTrades?: Record<string, SignAndTradeTerms>;
}

export type RuleId =
  | "salary-matching"
  | "hard-cap"
  | "aggregation-ban"
  | "aggregation-lock"
  | "roster-size"
  | "cash-limit"
  | "cash-ban"
  | "stepien"
  | "frozen-pick"
  | "unknown-pick"
  | "duplicate-pick"
  | "trade-eligibility"
  | "no-trade-clause"
  | "unknown-player"
  | "unknown-team"
  | "duplicate-player"
  | "restricted-destination"
  | "unknown-draft-right"
  | "duplicate-draft-right"
  | "sign-and-trade"
  | "trade-window"
  | "two-way-roster"
  | "trade-exception"
  // Signing-check rules (checkSigning, 0.17.0).
  | "exception-amount"
  | "no-signing-route"
  | "buyout-apron-restriction";

export interface Violation {
  rule: RuleId;
  teamId: string;
  detail: string;
  /** Dollars by which the team is short / over, where that is meaningful.
   *  This is the autocomplete number: how much more salary must move. */
  shortfall?: number;
}

export interface TradeWarning {
  rule: string;
  teamId: string;
  detail: string;
}

export interface TeamResult {
  teamId: string;
  outgoingSalary: number;
  incomingSalary: number;
  maxIncomingSalary: number;
  payrollBefore: number;
  payrollAfter: number;
  rosterAfter: number;
  /** Hard cap in force after the trade, including any the trade itself triggers. */
  hardCapAfter: HardCap;
  outgoingPickIds: string[];
  incomingPickIds: string[];
  /** Years in which the team holds a (non-conditional) first-round pick
   *  after the trade, ascending. The Stepien-relevant inventory. */
  firstRoundYearsAfter: number[];
  /** Traded player exceptions this trade creates for the team (usually 0 or
   *  1). Empty when the team took back at least as much matching salary as
   *  it sent out, or finished at/below the cap. */
  createdTradeExceptions: CreatedTradeException[];
  outgoingDraftRightIds: string[];
  incomingDraftRightIds: string[];
  /** Two-way slots filled after the trade. */
  twoWayCountAfter: number;
}

export interface ValidationResult {
  legal: boolean;
  violations: Violation[];
  warnings: TradeWarning[];
  teams: TeamResult[];
  resultingPayrolls: Record<string, number>;
  explanation: string[];
}
