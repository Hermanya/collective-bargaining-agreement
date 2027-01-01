import type {
  DraftPick,
  DraftRight,
  LeagueState,
  PickMovement,
  Player,
  Trade,
  ValidationResult,
} from "./types.ts";
import { fmt, incomingSalaryOf, validateTrade } from "./validate.ts";
import { lineupFit, type LineupFitResult } from "./lineup.ts";
import { defenceAdjustmentDollars, defenceRead } from "./defence.ts";
import { tradeRationale, type TradeRationale } from "./rationale.ts";
import {
  blockedTradeSignal,
  type BlockedTradeSignal,
} from "./blocked.ts";
import {
  capSheetTradeDelta,
  type CapSheetTradeDelta,
} from "./capsheet.ts";
import {
  describeCreatedRight,
  expectedSlotForTeam,
  valueProtectedPick,
  valueSwapRight,
} from "./pickcurrency.ts";

/**
 * Value model: surplus-value accounting for trades and completion ranking.
 *
 * Transparent and inspectable by design — every number below is a published
 * constant or a caller input, and every evaluation carries its line items.
 * There is no composite performance rating in this package and it does
 * not pretend to know who is good; bundled statistics are facts for fit
 * accounting and the age curve, not a player-value model:
 *
 * - Caller-supplied player values are primary. Supply `values` keyed by
 *   player id, either as gross `valueDollars` (what the player is worth to
 *   the acquiring team for the current season, before subtracting salary)
 *   or as `wins` (wins above replacement, converted at `dollarsPerWin`).
 * - The default fallback is labelled as such wherever it is used. Since
 *   0.12.0 it is a heuristic surplus model over fit facts when they are
 *   modelled (see DEFAULT_SURPLUS_CONSTANTS): production-implied gross
 *   from role load (minutes x usage) and efficiency, shrunk toward
 *   salary — harder on the downside, because the facts are offence/role
 *   only and salary carries defensive/scarcity information they do not —
 *   plus a decaying youth-potential premium for young players already
 *   carrying a starter's role. This exists because pure salary-as-value
 *   called RJ Barrett for Cameron Boozer + Ty Jerome "even" (Dec 24,
 *   2026): rookie-scale and bargain contracts are censored prices, not
 *   values. Without fit facts (or with options.defaultSurplusModel
 *   false) the default is the old salary-as-value: gross = salary,
 *   current-season surplus ~0 before contract structure. Either way it
 *   is a labelled heuristic, not a rating; real ranking still needs
 *   caller values, which are never overridden.
 * - Age curve (0.11.0): when Player.fit.age is modelled, future contract
 *   seasons' gross value is scaled by a published age factor (growth
 *   before the peak, decline after it) instead of assuming a player is
 *   worth his salary forever. Applied to the labelled salary-as-value
 *   default by default — that is where it adds information, since the
 *   default otherwise tracks salary exactly — and to caller values only
 *   on opt-in (options.ageCurve.applyToCallerValues), because a caller
 *   gross value usually already prices age; applying both double-counts.
 *   Current-season gross is never age-adjusted.
 * - Availability discount (0.10.0): when Player.health is modelled, a
 *   caller gross value is discounted by an expected-games-missed
 *   fraction — current reported status (questionable / out scaled by
 *   days to the reported return / season-ending) combined with excess
 *   games missed over the last three completed seasons above a
 *   baseline absence rate. Caller-tunable or disableable via
 *   options.availabilityDiscount; if your gross values already price
 *   health, disable it. The labelled salary-as-value default is not
 *   discounted unless applyToDefaultValuation is set (the market salary
 *   already embeds availability expectations).
 * - Multi-year surplus (0.9.0): when Player.contract is modelled, surplus
 *   sums over the remaining contract years — each future season's gross
 *   value (caller value decayed per year unless age-curve opt-in; default
 *   gross starts from that season's salary and is age-scaled when age is
 *   modelled) minus that season's salary,
 *   discounted per year out. Option years add control/risk adjustments.
 *   A caller may also supply, per player, an expected next contract
 *   (priced into the years after this deal expires) and a market
 *   preference (preferred/avoid destination teams). Both are caller
 *   assertions the library never makes itself: it bundles no reporting
 *   on where a player wants to play or what he will sign for next.
 * - Pick value is an expected-surplus curve by expected slot (see
 *   PICK_VALUE_CURVE), discounted by years out, adjusted for protections,
 *   conditionality and swaps, with the conveying team's payroll as a weak
 *   standing proxy when the caller supplies no expected slot.
 *
 * Surplus of an asset = gross value - salary obligation. A team's net
 * surplus is surplus in - surplus out. Imbalance = half the sum of
 * |net surplus| over teams: the surplus transferred from the losing side
 * to the winning side. A perfectly fair trade has imbalance 0.
 */

export interface PlayerValuationInput {
  /** Gross current-season value in dollars, before subtracting salary. */
  valueDollars?: number;
  /** Wins above replacement for the current season; converted at
   *  dollarsPerWin. Ignored when valueDollars is present. */
  wins?: number;
  /** Caller-asserted market preference: teams this player would prefer to
   *  join or avoid. The library never asserts a preference itself — no
   *  reporting is bundled. When the destination team is preferred, surplus
   *  gains marketPreferencePreferredPct of current gross value (retention /
   *  re-signing odds); when avoided, it loses marketPreferenceAvoidPct.
   *  Generation also raises/lowers headline movability toward preferred /
   *  avoided destinations. A preference is not a veto: only a no-trade
   *  clause blocks a destination. */
  marketPreference?: {
    preferredTeamIds?: string[];
    avoidTeamIds?: string[];
  };
  /** Caller-asserted expectation for the player's next contract after the
   *  current deal expires. When supplied (and contract years are
   *  modelled), multi-year surplus extends past expiry: those seasons are
   *  priced at annualValue against the decayed gross value, discounted.
   *  The library never asserts a next contract itself. */
  expectedNextContract?: {
    annualValue: number;
    years: number;
  };
  /** Caller note, carried into the line item for auditability. */
  note?: string;
}

/** Caller tuning for the availability discount. Fractions are shares of
 *  gross value expected to be lost to absence. */
export interface AvailabilityDiscountOptions {
  /** Expected missed fraction while listed questionable/day-to-day.
   *  Default AVAILABILITY_DISCOUNT_CONSTANTS.questionableFraction. */
  questionableFraction?: number;
  /** Expected missed fraction while out with no dated return (a dated
   *  return scales by days remaining instead). Default
   *  AVAILABILITY_DISCOUNT_CONSTANTS.outFraction. */
  outFraction?: number;
  /** Expected missed fraction when out for the season. Default
   *  AVAILABILITY_DISCOUNT_CONSTANTS.seasonEndingFraction. */
  seasonEndingFraction?: number;
  /** Weight on excess historical absence (games-missed rate over the
   *  last three completed seasons above the baseline rate). Default
   *  AVAILABILITY_DISCOUNT_CONSTANTS.historyWeight. */
  historyWeight?: number;
  /** Cap on the combined discount fraction. Default
   *  AVAILABILITY_DISCOUNT_CONSTANTS.maxFraction. */
  maxFraction?: number;
  /** Also discount the labelled salary-as-value default. Default false:
   *  market salary already embeds availability expectations, so
   *  discounting it would double-count. */
  applyToDefaultValuation?: boolean;
}

export interface ValuationOptions {
  /** Caller player values by player id. Primary input; see module doc. */
  values?: Record<string, PlayerValuationInput>;
  /** Dollars per win above replacement. Default VALUE_MODEL_CONSTANTS.dollarsPerWin. */
  dollarsPerWin?: number;
  /** Expected draft slot (1-60) by conveying/original team id, for pick
   *  valuation. Omit and a payroll-percentile proxy is used (labelled). */
  expectedSlots?: Record<string, number>;
  /** Availability discount from Player.health (0.10.0). Default on for
   *  caller values with AVAILABILITY_DISCOUNT_CONSTANTS; pass false to
   *  disable (e.g. your gross values already price health), or an
   *  object to tune the fractions. */
  availabilityDiscount?: boolean | AvailabilityDiscountOptions;
  /** ISO date the valuation is as of, for scaling an "out" discount by
   *  days to the reported return. evaluateTrade supplies the state
   *  date; standalone valuePlayer falls back to health.asOf. */
  valuationDate?: string;
  /** Age-curve adjustment to future contract seasons (0.11.0), from
   *  Player.fit.age. Default on for the labelled salary-as-value
   *  default only; caller gross values are untouched unless
   *  applyToCallerValues is set (they usually already price age).
   *  Pass false to disable entirely, or an object to tune. No effect
   *  without modelled age and contract years beyond the current one. */
  ageCurve?: boolean | AgeCurveOptions;
  /** Heuristic default surplus model (0.12.0) for players with no caller
   *  value: production-implied gross from fit facts shrunk toward
   *  salary, plus a decaying youth-potential premium (see
   *  DEFAULT_SURPLUS_CONSTANTS). Default true when fit facts are
   *  modelled; pass false for the pre-0.12 salary-as-value default
   *  (gross = salary). Caller values are never affected. */
  defaultSurplusModel?: boolean;
  /** Skip problem-solved rationale computation (0.19.0) — internal
   *  search paths (completion/generation) score thousands of
   *  candidates and attach rationale only to returned results.
   *  When true, rationale.teams is empty and lines carry a note. */
  skipRationale?: boolean;
}

/** Caller tuning for the age curve. See AGE_CURVE_CONSTANTS. */
export interface AgeCurveOptions {
  /** Also age-adjust caller gross values' future seasons. Default
   *  false: caller values usually already price age, and adjusting
   *  both double-counts. When true, the age factor replaces the flat
   *  grossValueDecayPerYear for future seasons. */
  applyToCallerValues?: boolean;
  /** Disable the adjustment on the salary-as-value default too
   *  (default false — the default is where it applies). */
  disableForDefaultValuation?: boolean;
  peakAge?: number;
  growthPerYearBeforePeak?: number;
  declinePerYearAfterPeak?: number;
}

export const VALUE_MODEL_CONSTANTS = {
  /** Heuristic market price of a win above replacement, 2026-27 cap era.
   *  Labelled heuristic, not a fitted estimate: order-of-magnitude anchor
   *  is total league payroll (~30 x ~$190M) spread over the wins-above-
   *  replacement pool, in line with public $/win conversions (Pelton's
   *  WARP-to-dollars net-value work). Override via options.dollarsPerWin. */
  dollarsPerWin: 4_000_000,
  /** Default valuation (0.12.0): heuristic surplus model over fit facts
   *  when modelled (DEFAULT_SURPLUS_CONSTANTS), salary-as-value
   *  otherwise. Contract-structure adjustments and future-season age
   *  scaling apply on top either way. */
  defaultValuation: "heuristic-surplus (salary-as-value without fit facts)",
  /** Team-option year: control is worth this fraction of the option salary. */
  teamOptionControlPct: 0.05,
  /** Player-option year: the player keeps the upside, the team keeps the
   *  downside; charged at this fraction of the option salary. Early-
   *  termination options are charged the same way. */
  playerOptionRiskPct: 0.05,
  /** Multi-year surplus discount per season beyond the current one. Same
   *  0.92 as the pick curve: a dollar of surplus next season is worth
   *  less than one now (cap growth, uncertainty, window timing). */
  futureSurplusDiscountPerYear: 0.92,
  /** Caller gross value decay per future season in multi-year surplus:
   *  age/performance decline the caller has not modelled year by year.
   *  Labelled heuristic; override by supplying per-season values is not
   *  supported — encode a steeper decline in a lower current value. */
  grossValueDecayPerYear: 0.95,
  /** Caller-asserted preferred destination: surplus adjustment as a
   *  fraction of current gross value (retention/re-signing odds). */
  marketPreferencePreferredPct: 0.05,
  /** Caller-asserted avoided destination: surplus adjustment as a
   *  fraction of current gross value (flight risk / discontent). Larger
   *  than the preferred bonus: avoiding is the stronger signal. */
  marketPreferenceAvoidPct: 0.1,
  /** A created trade exception is an option, often expiring unused; valued
   *  at this fraction of its face amount. */
  tradeExceptionValueFactor: 0.2,
  /** Draft rights: fraction of the pick-curve value at the original slot,
   *  decaying per year since the draft (stash value decays as the player
   *  ages abroad and the rights approach irrelevance). */
  draftRightValueFactor: 0.25,
  draftRightDecayPerYear: 0.85,
  /** Pick curve discount per draft beyond the next one. */
  pickDiscountPerYearOut: 0.92,
  /** Conditional pick rights (may not convey) are worth this fraction. */
  conditionalPickFactor: 0.5,
  /** Swap rights are an option on the slot difference, worth a fraction of
   *  the underlying pick's curve value. */
  swapPickFactors: { more: 0.45, less: 0.25, unknown: 0.35 },
} as const;

/** Availability-discount defaults (0.10.0), exported so agents can
 *  explain or re-tune. The discount is an expected-games-missed
 *  fraction of gross value: statusFraction from the current reported
 *  designation, historyFraction from excess absence, combined as
 *  1 - (1-status)(1-history) and capped at maxFraction. An "out" with a
 *  dated reported return scales as daysToReturn / seasonDaysRemaining-
 *  scale (a return in 2 days is a small current-season loss; a return
 *  after the deadline is a large one), clamped to
 *  [outDatedMinFraction, outDatedMaxFraction]. History counts games
 *  not played for any reason (the source records appearances), so only
 *  absence above baselineMissedRate (about 12 games/season of ordinary
 *  rest/rotation absence) is charged, at historyWeight. */
export const AVAILABILITY_DISCOUNT_CONSTANTS = {
  questionableFraction: 0.05,
  outFraction: 0.35,
  seasonEndingFraction: 0.75,
  outDatedMinFraction: 0.03,
  outDatedMaxFraction: 0.55,
  /** Days from valuation to reported return, divided by this, is the
   *  dated-out missed fraction (roughly the remaining-season scale). */
  outDatedSeasonDays: 170,
  baselineMissedRate: 0.146,
  historyWeight: 0.5,
  historyMaxFraction: 0.25,
  maxFraction: 0.85,
} as const;

/** Age-curve defaults (0.11.0), exported so agents can explain or
 *  re-tune. Labelled heuristic, not a fitted aging curve: gross value
 *  in a future season is scaled relative to the current season by
 *  (1+growth) per year of age below the peak the player still has to
 *  climb, and (1-decline) per year past the peak, compounding and
 *  capped. Peak 27, +2%/yr of pre-peak growth (a 21-year-old's gross
 *  in three seasons ~x1.06 before the peak cap), -3.5%/yr post-peak
 *  decline (a 34-year-old's gross in two seasons ~x0.90). The factor
 *  is relative: ageCurveFactor(age, seasonsOut) / ageCurveFactor(age, 0)
 *  is what multiplies future gross, so the current season is never
 *  adjusted. Applied to the salary-as-value default by default (its
 *  future gross otherwise tracks salary exactly, which prices a
 *  37-year-old's fourth season like his first); caller values only on
 *  opt-in, since they usually already price age. */
export const AGE_CURVE_CONSTANTS = {
  peakAge: 27,
  growthPerYearBeforePeak: 0.02,
  declinePerYearAfterPeak: 0.035,
  /** Cap on the relative factor, either direction. */
  maxFactor: 1.25,
  minFactor: 0.55,
} as const;

/** Absolute age factor at an age: 1 at peak, compounding growth below
 *  and decline above. Exported for inspection. */
export function ageCurveFactor(age: number, options: AgeCurveOptions = {}): number {
  const peak = options.peakAge ?? AGE_CURVE_CONSTANTS.peakAge;
  const growth = options.growthPerYearBeforePeak ?? AGE_CURVE_CONSTANTS.growthPerYearBeforePeak;
  const decline = options.declinePerYearAfterPeak ?? AGE_CURVE_CONSTANTS.declinePerYearAfterPeak;
  if (age <= peak) return (1 + growth) ** (age - peak);
  return (1 - decline) ** (age - peak);
}

/** Relative gross-value factor `seasonsOut` seasons from now for a
 *  player aged `age` this season, capped. 1 when seasonsOut is 0. */
export function ageCurveRelativeFactor(
  age: number,
  seasonsOut: number,
  options: AgeCurveOptions = {},
): number {
  if (seasonsOut <= 0) return 1;
  const relative = ageCurveFactor(age + seasonsOut, options) / ageCurveFactor(age, options);
  return Math.min(
    AGE_CURVE_CONSTANTS.maxFactor,
    Math.max(AGE_CURVE_CONSTANTS.minFactor, relative),
  );
}

/** Default surplus model constants (0.12.0), exported so agents can
 *  explain or re-tune. Labelled heuristic over published facts, not a
 *  fitted rating and not a composite player value: it prices the gap
 *  between a censored price (rookie scale, minimum, stale extension)
 *  and the role a player actually carries, which pure salary-as-value
 *  priced at zero.
 *
 *  Production gross = starterValueDollars x roleLoad^roleLoadExponent
 *  x efficiencyFactor, where roleLoad = (mpg/36) x (usage/20) (20% is
 *  league-average usage by construction; 36 mpg at average usage is a
 *  1.0 load) and efficiencyFactor scales true shooting against the
 *  league mean. Anchors: a 30 mpg / 20% usage / league-average-TS
 *  starter prices ~$18M gross; a 35 mpg / 31% usage / 61% TS young
 *  cornerstone ~$50M. Efficiency is asymmetric (0.12.1): above the
 *  mean the factor is linear (1 + slope x delta); below it a
 *  compounding quadratic term is subtracted
 *  (inefficiencyCompounding x delta^2), because a high-usage scorer
 *  several points under league-average TS is not a slightly worse
 *  starter — the possessions themselves destroy value, and a linear
 *  discount let volume flatter him (RJ Barrett, 33.2 mpg / 26.6%
 *  usage / 52.1% TS, priced at his $29.6M salary). At 55% TS the
 *  factor is ~0.92, at 52.1% ~0.76, floored at efficiencyFactorMin.
 *  Gross is then shrunk toward salary:
 *  bargainWeight when production exceeds salary (censored prices are
 *  the failure mode being fixed), overpayWeight when it falls short
 *  (the facts are offence/role only — no defence, spacing gravity or
 *  scheme value is modelled — so salary keeps more of the say on the
 *  downside; a low-usage defensive anchor is not priced as a negative
 *  asset on usage alone).
 *
 *  Youth-potential premium (option value beyond current production):
 *  maxPremiumDollars x ageFactor x evidenceFactor x controlFactor x
 *  efficiencyFactor. ageFactor decays linearly from 1 at 19 to 0 at
 *  25; evidenceFactor requires an actual role (minutes and usage
 *  above bench level) — potential that has not become minutes is not
 *  priced; controlFactor scales with years of team control remaining.
 *  A 19-year-old starter on a 4-year rookie deal earns ~$15M of
 *  premium; a 23-year-old playing 15 mpg on an expiring rookie deal
 *  earns ~$0.1M — priced as what he is now, not draft-night potential.
 *  The premium is added to total surplus, not current-season surplus.
 *
 *  History availability (0.12.1): mpg/usage price the role when the
 *  player plays; the season value of that role scales with how often
 *  he actually plays. When health.history is modelled, the shrunk
 *  gross (and the youth premium) is multiplied by an availability
 *  factor = historical play rate / baseline play rate, capped at 1
 *  (durability earns no bonus; no history is neutral, never assumed
 *  healthy) and floored at availabilityFactorMin. Barrett missed
 *  73 games over three seasons (70% play rate vs the ~85% baseline),
 *  factor ~0.82. Applied after shrinkage on purpose: the salary
 *  anchor must not insure against chronic absence. Current reported
 *  status is separate — valuePlayer still applies the status
 *  fraction of the availability discount on top.
 *
 *  Requires fit facts with a real sample (minutes, usage, 5+ games);
 *  otherwise the default is salary-as-value, labelled as such. */
export const DEFAULT_SURPLUS_CONSTANTS = {
  /** Gross value of a 1.0 role load (36 mpg, 20% usage, average TS). */
  starterValueDollars: 24_000_000,
  /** Convexity: star loads are worth disproportionately more. */
  roleLoadExponent: 1.6,
  /** League-average usage rate (%) by construction. */
  leagueAverageUsage: 20,
  /** League-mean true shooting (fraction), snapshot Dec 2026 median. */
  leagueAverageTrueShooting: 0.575,
  /** Efficiency factor above league-mean TS:
   *  clamp(1 + (TS - mean) x this, min, max). */
  efficiencySlope: 2.2,
  /** Below league-mean TS (0.12.1), inefficiency compounds: the
   *  linear factor minus this x (TS - mean)^2. 40 puts 55% TS at
   *  ~0.92, 52.1% TS (Barrett) at ~0.76, 50% TS at ~0.61. */
  inefficiencyCompounding: 40,
  efficiencyFactorMin: 0.4,
  efficiencyFactorMax: 1.3,
  /** History availability (0.12.1): baseline missed rate (ordinary
   *  rest/rotation absence, shared with the availability discount);
   *  factor = playRate / (1 - baseline), capped at 1. */
  availabilityBaselineMissedRate:
    AVAILABILITY_DISCOUNT_CONSTANTS.baselineMissedRate,
  /** Floor on the history availability factor: even a chronically
   *  absent player's role retains this share of gross (history is
   *  appearances for any reason, not a medical forecast). */
  availabilityFactorMin: 0.65,
  /** Shrinkage toward salary when production gross exceeds salary. */
  bargainWeight: 0.65,
  /** Shrinkage toward salary when production gross falls short. */
  overpayWeight: 0.35,
  /** Minimum games for fit facts to price a player (a two-game spike
   *  is not a role). Below this: salary-as-value fallback. */
  minGames: 5,
  /** Youth-potential premium ceiling before decay factors. */
  maxPotentialPremiumDollars: 18_000_000,
  /** Age at/below which the premium age factor is 1; decays to 0 at
   *  potentialAgeZero. */
  potentialAgeFull: 19,
  potentialAgeZero: 25,
  /** Evidence: minutes component saturates between these mpg bounds. */
  evidenceMinutesFloor: 14,
  evidenceMinutesCeiling: 30,
  /** Evidence: usage component saturates between these usage bounds. */
  evidenceUsageFloor: 16,
  evidenceUsageCeiling: 28,
  evidenceMinutesWeight: 0.6,
  evidenceUsageWeight: 0.4,
  /** Cornerstone profile (generation protection): at most this age,
   *  at least these minutes/usage, real sample. */
  cornerstoneMaxAge: 23,
  cornerstoneMinMinutes: 26,
  cornerstoneMinUsage: 22,
  /** Second cornerstone branch: very young starter on lottery rookie
   *  scale with control years, regardless of usage — a defensive big
   *  or off-ball guard (Sarr 16.4% usage, Edgecombe 17.8%) is still a
   *  cornerstone the usage threshold alone would miss. */
  cornerstoneYoungStarterMaxAge: 22,
  cornerstoneYoungStarterMinSalary: 10_000_000,
  cornerstoneYoungStarterMinYearsRemaining: 2,
  /** Modelled total surplus at/above which a player is protected as a
   *  cornerstone in generation regardless of profile. */
  cornerstoneSurplusDollars: 25_000_000,
  /** Unpriced youth (generation protection): at most this age, at
   *  least this salary (lottery rookie scale encodes draft capital),
   *  at least this many years of control, and too small a sample to
   *  price (games below minGames or no fit facts). Unknown is not
   *  filler: a 21-year-old top pick with one game played (injured)
   *  must not be suggested as salary ballast at salary-as-value. */
  unpricedYouthMaxAge: 22,
  unpricedYouthMinSalary: 8_000_000,
  unpricedYouthMinYearsRemaining: 3,
} as const;

/** True for a young, high-rookie-scale-salary player with years of
 *  control and too small a sample to price. Exported for generation
 *  protection; valuePlayer still prices him salary-as-value (labelled
 *  unknown), protection is what keeps him out of filler suggestions. */
export function isUnpricedYouth(player: Player): boolean {
  const c = DEFAULT_SURPLUS_CONSTANTS;
  const fit = player.fit;
  return (
    fit?.age !== undefined &&
    fit.age <= c.unpricedYouthMaxAge &&
    player.salary >= c.unpricedYouthMinSalary &&
    (player.contract?.yearsRemaining ?? 0) >= c.unpricedYouthMinYearsRemaining &&
    (fit.minutesPerGame === undefined || (fit.games ?? 0) < c.minGames)
  );
}

const clampRange = (n: number, lo: number, hi: number) =>
  Math.min(hi, Math.max(lo, n));

export interface DefaultSurplusProfile {
  /** (mpg/36) x (usage/20); 1.0 = 36 mpg at league-average usage. */
  roleLoad: number;
  efficiencyFactor: number;
  /** History availability factor (0.12.1): historical play rate over
   *  baseline play rate, capped at 1, floored at
   *  availabilityFactorMin. 1 when no history is modelled (neutral,
   *  never a healthy bonus). Multiplies the shrunk gross and the
   *  youth-potential premium. */
  availabilityFactor: number;
  /** Production-implied gross before shrinkage toward salary. */
  productionGross: number;
  /** Gross after asymmetric shrinkage toward salary, times the
   *  history availability factor. */
  grossValue: number;
  /** Decaying youth-potential premium (0 for most players). Added to
   *  total surplus, not current-season surplus. */
  potentialPremium: number;
  /** Young starter carrying a real role: generation protects him from
   *  filler/headline suggestions (focus player excepted). */
  cornerstoneProfile: boolean;
  detail: string;
}

/** Default surplus profile from fit facts, or null when the facts are
 *  insufficient (no minutes/usage, tiny sample, two-way) — the caller
 *  then falls back to salary-as-value. Exported for inspection/reuse;
 *  generation uses cornerstoneProfile for protection. */
export function defaultSurplusProfile(player: Player): DefaultSurplusProfile | null {
  const fit = player.fit;
  if (
    player.contractType === "two-way" ||
    !fit ||
    fit.minutesPerGame === undefined ||
    fit.usageRate === undefined ||
    (fit.games ?? 0) < DEFAULT_SURPLUS_CONSTANTS.minGames
  ) {
    return null;
  }
  const c = DEFAULT_SURPLUS_CONSTANTS;
  const roleLoad =
    (fit.minutesPerGame / 36) * (fit.usageRate / c.leagueAverageUsage);
  const tsDelta =
    fit.trueShootingPct !== undefined
      ? fit.trueShootingPct - c.leagueAverageTrueShooting
      : undefined;
  const efficiencyFactor =
    tsDelta !== undefined
      ? clampRange(
          1 +
            tsDelta * c.efficiencySlope -
            (tsDelta < 0 ? c.inefficiencyCompounding * tsDelta ** 2 : 0),
          c.efficiencyFactorMin,
          c.efficiencyFactorMax,
        )
      : 1;
  // Defence (0.23.0): RAPM dollar adjustment, capped, unknown = 0.
  const defenceAdj = defenceAdjustmentDollars(player);
  const offenceGross = Math.round(
    c.starterValueDollars * roleLoad ** c.roleLoadExponent * efficiencyFactor,
  );
  const productionGross = Math.max(
    Math.round(offenceGross * 0.2),
    offenceGross + defenceAdj,
  );
  const weight =
    productionGross >= player.salary ? c.bargainWeight : c.overpayWeight;
  // History availability (0.12.1): expected play rate from completed
  // seasons vs the baseline play rate. No history = neutral 1.
  const health = player.health;
  const missedLast3 =
    health?.gamesMissedLast3Seasons ??
    (health?.history?.length
      ? health.history.reduce((sum, h) => sum + h.gamesMissed, 0)
      : undefined);
  const historySeasons = health?.history?.length ?? (missedLast3 !== undefined ? 3 : 0);
  let availabilityFactor = 1;
  let availabilityDetail = "";
  if (missedLast3 !== undefined && historySeasons > 0) {
    const playRate = clampRange(1 - missedLast3 / (82 * historySeasons), 0, 1);
    availabilityFactor = clampRange(
      playRate / (1 - c.availabilityBaselineMissedRate),
      c.availabilityFactorMin,
      1,
    );
    if (availabilityFactor < 1) {
      availabilityDetail =
        `, x history availability ${Math.round(availabilityFactor * 1000) / 1000}` +
        ` (missed ${missedLast3} games over last ${historySeasons} completed season(s),` +
        ` ${Math.round(playRate * 100)}% play rate vs ${Math.round((1 - c.availabilityBaselineMissedRate) * 100)}% baseline)`;
    }
  }
  const grossValue = Math.round(
    (player.salary + weight * (productionGross - player.salary)) *
      availabilityFactor,
  );
  let potentialPremium = 0;
  let premiumDetail = "";
  if (fit.age !== undefined && fit.age < c.potentialAgeZero) {
    const ageFactor = clampRange(
      (c.potentialAgeZero - fit.age) / (c.potentialAgeZero - c.potentialAgeFull),
      0,
      1,
    );
    const evidenceFactor =
      c.evidenceMinutesWeight *
        clampRange(
          (fit.minutesPerGame - c.evidenceMinutesFloor) /
            (c.evidenceMinutesCeiling - c.evidenceMinutesFloor),
          0,
          1,
        ) +
      c.evidenceUsageWeight *
        clampRange(
          (fit.usageRate - c.evidenceUsageFloor) /
            (c.evidenceUsageCeiling - c.evidenceUsageFloor),
          0,
          1,
        );
    const controlFactor = clampRange(
      (player.contract?.yearsRemaining ?? 1) / 4,
      0,
      1,
    );
    potentialPremium = Math.round(
      c.maxPotentialPremiumDollars *
        ageFactor *
        evidenceFactor *
        controlFactor *
        clampRange(efficiencyFactor, 0.7, 1.1) *
        availabilityFactor,
    );
    if (potentialPremium > 0) {
      premiumDetail =
        `; youth-potential premium +${fmt(potentialPremium)} (age ${fit.age} factor ${Math.round(ageFactor * 100) / 100}` +
        ` x role evidence ${Math.round(evidenceFactor * 100) / 100}` +
        ` x control ${Math.round(controlFactor * 100) / 100}, decaying to zero by age ${c.potentialAgeZero} or without a starter's role)`;
    }
  }
  const cornerstoneProfile =
    fit.age !== undefined &&
    fit.minutesPerGame >= c.cornerstoneMinMinutes &&
    ((fit.age <= c.cornerstoneMaxAge && fit.usageRate >= c.cornerstoneMinUsage) ||
      (fit.age <= c.cornerstoneYoungStarterMaxAge &&
        player.salary >= c.cornerstoneYoungStarterMinSalary &&
        (player.contract?.yearsRemaining ?? 0) >=
          c.cornerstoneYoungStarterMinYearsRemaining));
  return {
    roleLoad: Math.round(roleLoad * 1000) / 1000,
    efficiencyFactor: Math.round(efficiencyFactor * 1000) / 1000,
    availabilityFactor: Math.round(availabilityFactor * 1000) / 1000,
    productionGross,
    grossValue,
    potentialPremium,
    cornerstoneProfile,
    detail:
      `default heuristic surplus model (labelled, not a rating): ${fit.minutesPerGame} mpg x ${fit.usageRate}% usage` +
      (fit.trueShootingPct !== undefined ? ` x ${fit.trueShootingPct} TS%` : "") +
      ` -> production gross ${fmt(productionGross)} (incl. defence ${defenceAdj >= 0 ? "+" : ""}${fmt(defenceAdj)}, ${defenceRead(player).label}), shrunk ${weight} toward salary ${fmt(player.salary)}${availabilityDetail} = gross ${fmt(grossValue)}` +
      premiumDetail +
      (cornerstoneProfile
        ? `; cornerstone profile (age ${fit.age}, starter minutes/usage)`
        : ""),
  };
}

export interface AvailabilityDiscount {
  /** Combined expected missed fraction of gross value, 0..maxFraction. */
  fraction: number;
  statusFraction: number;
  historyFraction: number;
  detail: string;
}

/** Expected-games-missed discount for one player from Player.health.
 *  Zero when health is unmodelled or the discount is disabled. Exported
 *  for inspection/reuse; valuePlayer applies it to caller gross values. */
export function availabilityDiscount(
  player: Player,
  options: ValuationOptions = {},
): AvailabilityDiscount {
  const zero: AvailabilityDiscount = {
    fraction: 0,
    statusFraction: 0,
    historyFraction: 0,
    detail: "no health modelled; availability unknown, no discount",
  };
  const health = player.health;
  if (!health || options.availabilityDiscount === false) {
    return options.availabilityDiscount === false
      ? { ...zero, detail: "availability discount disabled by caller" }
      : zero;
  }
  const tune: AvailabilityDiscountOptions =
    typeof options.availabilityDiscount === "object" ? options.availabilityDiscount : {};
  const c = AVAILABILITY_DISCOUNT_CONSTANTS;
  const parts: string[] = [];
  let statusFraction = 0;
  if (health.status === "questionable") {
    statusFraction = tune.questionableFraction ?? c.questionableFraction;
    parts.push(`questionable${health.injury ? ` (${health.injury})` : ""} x${statusFraction}`);
  } else if (health.status === "season-ending") {
    statusFraction = tune.seasonEndingFraction ?? c.seasonEndingFraction;
    parts.push(`out for season${health.injury ? ` (${health.injury})` : ""} x${statusFraction}`);
  } else if (health.status === "out") {
    const returnDate =
      health.expectedReturn && /^\d{4}-\d{2}-\d{2}$/.test(health.expectedReturn)
        ? health.expectedReturn
        : undefined;
    const asOf = options.valuationDate ?? health.asOf;
    if (returnDate && asOf) {
      const days = Math.max(
        0,
        Math.round((Date.parse(returnDate) - Date.parse(asOf)) / 86_400_000),
      );
      statusFraction = Math.min(
        c.outDatedMaxFraction,
        Math.max(c.outDatedMinFraction, days / c.outDatedSeasonDays),
      );
      parts.push(
        `out${health.injury ? ` (${health.injury})` : ""}, reported return ${returnDate} (${days}d from ${asOf}) x${statusFraction.toFixed(3)}`,
      );
    } else {
      statusFraction = tune.outFraction ?? c.outFraction;
      parts.push(
        `out${health.injury ? ` (${health.injury})` : ""}` +
          (health.expectedReturn ? `, expected return: ${health.expectedReturn}` : ", no dated return reported") +
          ` x${statusFraction}`,
      );
    }
  } else if (health.status === "healthy") {
    parts.push("reported healthy/available, no status discount");
  }
  let historyFraction = 0;
  const missed =
    health.gamesMissedLast3Seasons ??
    (health.history?.length
      ? health.history.reduce((sum, h) => sum + h.gamesMissed, 0)
      : undefined);
  if (missed !== undefined && health.history?.length) {
    const seasons = health.history.length;
    const rate = missed / (82 * seasons);
    historyFraction = Math.min(
      c.historyMaxFraction,
      Math.max(0, rate - c.baselineMissedRate) * (tune.historyWeight ?? c.historyWeight),
    );
    if (historyFraction > 0) {
      parts.push(
        `missed ${missed} games over last ${seasons} completed season(s) (${Math.round(rate * 100)}% vs ${Math.round(c.baselineMissedRate * 100)}% baseline) x${historyFraction.toFixed(3)}`,
      );
    }
  }
  const fraction = Math.min(
    tune.maxFraction ?? c.maxFraction,
    1 - (1 - statusFraction) * (1 - historyFraction),
  );
  return {
    fraction: Math.round(fraction * 1000) / 1000,
    statusFraction: Math.round(statusFraction * 1000) / 1000,
    historyFraction: Math.round(historyFraction * 1000) / 1000,
    detail:
      parts.length > 0
        ? `availability discount ${Math.round(fraction * 1000) / 10}% of gross: ${parts.join("; ")}`
        : "health modelled, no availability discount applies",
  };
}

/**
 * Expected surplus value (dollars) of a draft pick by slot, before
 * year/protection/conditional adjustments: a two-exponential decay,
 *   value(slot) = 38M * exp(-0.16*(slot-1)) + 14M * exp(-0.045*(slot-1))
 * Shape follows public draft-value research — Kevin Pelton's ESPN draft
 * value chart (steep at the top: #1 >> #3 >> #14 >> #25, roughly
 * 4000/2670/1320/700 points) and wins-above-replacement expectation
 * curves over the rookie contract (Pelton; Kram/The Ringer 2021, #1 pick
 * ~20 WARP over four seasons). The dollar scale is a labelled heuristic
 * for the 2026-27 cap era (rookie-scale salary already netted out), not a
 * fitted estimate: #1 ~$52M surplus, #14 ~$12.5M, #30 ~$4.2M, #60 ~$1M.
 * Monotone decreasing in slot by construction.
 */
export const PICK_VALUE_CURVE = {
  starComponentDollars: 38_000_000,
  starDecay: 0.16,
  rotationComponentDollars: 14_000_000,
  rotationDecay: 0.045,
} as const;

/** Curve value at an exact slot (1-60), no adjustments. */
export function pickCurveValueDollars(slot: number): number {
  const s = Math.min(60, Math.max(1, slot));
  const c = PICK_VALUE_CURVE;
  return Math.round(
    c.starComponentDollars * Math.exp(-c.starDecay * (s - 1)) +
      c.rotationComponentDollars * Math.exp(-c.rotationDecay * (s - 1)),
  );
}

export type ValuationSource =
  | "caller"
  | "caller-wins"
  | "default-production"
  | "default-salary";

export interface PlayerValue {
  playerId: string;
  playerName: string;
  /** Gross current-season value before salary. */
  grossValue: number;
  /** Salary obligation the receiver counts (kicker/poison-pill included). */
  salary: number;
  /** Multi-year surplus when contract years are modelled (discounted sum
   *  over remaining seasons, plus option and caller-assertion
   *  adjustments); otherwise current-season grossValue - salary plus
   *  documented contract-structure adjustments. */
  surplus: number;
  /** Current-season surplus only (gross - receiver salary + option /
   *  preference adjustments attributed to this season), for callers who
   *  want the single-season view. Equals surplus when no contract years
   *  are modelled. */
  currentSeasonSurplus: number;
  /** Seasons of team control acquired, when contract years are modelled. */
  yearsRemaining?: number;
  /** Summer of free agency if the contract runs its course. */
  freeAgencyYear?: number;
  source: ValuationSource;
  /** Availability discount applied to gross value (0.10.0), when health
   *  is modelled and the discount is enabled. discountDollars is the
   *  current-season amount subtracted from surplus. */
  availability?: AvailabilityDiscount & { discountDollars: number };
  /** Age-curve adjustment (0.11.0), when Player.fit.age is modelled.
   *  `applied` says whether future-season gross was age-scaled (default
   *  valuation by default; caller values only on opt-in);
   *  `futureGrossFactors` are the relative factors per future season. */
  ageCurve?: {
    age: number;
    applied: boolean;
    futureGrossFactors: number[];
    detail: string;
  };
  /** Default heuristic surplus profile (0.12.0), when the default
   *  production model priced this player. Absent for caller values and
   *  the salary-as-value fallback. */
  defaultSurplus?: DefaultSurplusProfile;
  /** Human-readable derivation, e.g. "caller value $60,000,000 - salary ...". */
  detail: string;
}

/** Value one player under the model. Exported for inspection/reuse.
 *  `destinationTeamId` enables the caller-asserted market-preference
 *  adjustment; without it no preference is applied. */
export function valuePlayer(
  player: Player,
  options: ValuationOptions = {},
  destinationTeamId?: string,
): PlayerValue {
  const salary = incomingSalaryOf(player);
  const input = options.values?.[player.id];
  const dollarsPerWin = options.dollarsPerWin ?? VALUE_MODEL_CONSTANTS.dollarsPerWin;
  let grossValue: number;
  let source: ValuationSource;
  let detail: string;
  let surplusProfile: DefaultSurplusProfile | null = null;
  const isDefault = () => source === "default-salary" || source === "default-production";
  if (input?.valueDollars !== undefined) {
    grossValue = input.valueDollars;
    source = "caller";
    detail = `caller gross value ${fmt(grossValue)}`;
  } else if (input?.wins !== undefined) {
    grossValue = Math.round(input.wins * dollarsPerWin);
    source = "caller-wins";
    detail = `caller ${input.wins} wins x ${fmt(dollarsPerWin)}/win = ${fmt(grossValue)} gross`;
  } else if (player.contractType === "two-way") {
    grossValue = 0;
    source = "default-salary";
    detail = "default: two-way contract valued at $0";
  } else if (
    options.defaultSurplusModel !== false &&
    (surplusProfile = defaultSurplusProfile(player)) !== null
  ) {
    grossValue = surplusProfile.grossValue;
    source = "default-production";
    detail = surplusProfile.detail;
  } else {
    grossValue = player.salary;
    source = "default-salary";
    detail = `default (labelled fallback): market thinks salary = value, gross = salary ${fmt(player.salary)}`;
  }
  if (input?.note) detail += ` (${input.note})`;

  const availability = availabilityDiscount(player, options);
  // Caller values and the default production model are discounted
  // (production gross is a healthy-role price; season-to-date mpg does
  // not price future absence). The salary-as-value fallback is not,
  // unless forced: market salary already embeds availability.
  const applyAvailability =
    availability.fraction > 0 &&
    (source !== "default-salary" ||
      (typeof options.availabilityDiscount === "object" &&
        options.availabilityDiscount.applyToDefaultValuation === true));
  // Default production gross already carries the history availability
  // factor (0.12.1, inside defaultSurplusProfile); charging the
  // history term again would double-count past absence, so only the
  // current-status fraction applies here. Caller values take the
  // full combined fraction (their gross is a healthy-season price
  // with no role evidence baked in).
  const availabilityFractionApplied =
    source === "default-production"
      ? availability.statusFraction
      : availability.fraction;
  const availabilityDollars = applyAvailability
    ? Math.round(grossValue * availabilityFractionApplied)
    : 0;

  let surplus = grossValue - availabilityDollars - salary;
  const adjustments: string[] = [];
  if (applyAvailability) {
    adjustments.push(
      `${availability.detail}${source === "default-production" ? "; status fraction only for the production model (history availability already in its gross)" : ""} = -${fmt(availabilityDollars)}`,
    );
  } else if (availability.fraction > 0 && isDefault()) {
    adjustments.push(
      `${availability.detail}; not applied to the salary-as-value default (market salary already embeds availability; set availabilityDiscount.applyToDefaultValuation to force)`,
    );
  }
  if (source === "default-salary" && salary !== player.salary) {
    // Kicker/poison-pill: receiver's cap figure exceeds the salary the
    // market priced, so default surplus goes negative by the difference.
    adjustments.push(
      `receiver counts ${fmt(salary)} (kicker/poison-pill) against ${fmt(player.salary)} salary`,
    );
  }
  const contract = player.contract;
  const discount = VALUE_MODEL_CONSTANTS.futureSurplusDiscountPerYear;
  // Option control/risk. Contract options (future seasons) are the 0.9.0
  // source; legacy per-season years[] is honoured when no contract is
  // modelled. Option season index is derived from the free-agency year:
  // the last contract season starts freeAgencyYear - 1.
  const optionAdjustments: { index: number; amount: number; label: string }[] = [];
  if (contract?.options?.length) {
    const lastSeasonStart = contract.freeAgencyYear - 1;
    for (const option of contract.options) {
      const index = option.year - (lastSeasonStart - contract.yearsRemaining + 1);
      if (index < 0 || index >= contract.yearsRemaining) continue;
      const optionSalary =
        contract.salariesByYear?.[index] ?? player.salary;
      if (option.type === "team") {
        const adj = Math.round(
          optionSalary * VALUE_MODEL_CONSTANTS.teamOptionControlPct * discount ** index,
        );
        optionAdjustments.push({
          index,
          amount: adj,
          label: `team option ${option.year}-${String(option.year + 1).slice(2)} control +${fmt(adj)}`,
        });
      } else {
        const adj = Math.round(
          optionSalary * VALUE_MODEL_CONSTANTS.playerOptionRiskPct * discount ** index,
        );
        optionAdjustments.push({
          index,
          amount: -adj,
          label: `${option.type === "eto" ? "early-termination" : "player"} option ${option.year}-${String(option.year + 1).slice(2)} risk -${fmt(adj)}`,
        });
      }
    }
  } else {
    for (const year of player.years ?? []) {
      if (year.option === "team") {
        const adj = Math.round(year.salary * VALUE_MODEL_CONSTANTS.teamOptionControlPct);
        optionAdjustments.push({ index: 0, amount: adj, label: `team option ${year.season} control +${fmt(adj)}` });
      } else if (year.option === "player") {
        const adj = Math.round(year.salary * VALUE_MODEL_CONSTANTS.playerOptionRiskPct);
        optionAdjustments.push({ index: 0, amount: -adj, label: `player option ${year.season} risk -${fmt(adj)}` });
      }
    }
  }
  for (const adj of optionAdjustments) {
    surplus += adj.amount;
    adjustments.push(adj.label);
  }
  const currentSeasonSurplus = surplus;

  // Multi-year surplus: future seasons of the modelled contract. Caller
  // gross value decays per season; the default gross tracks each season's
  // salary (surplus ~0 by construction). Salaries come from
  // salariesByYear when present, else the current salary is held flat and
  // labelled as such.
  // Age curve (0.11.0): future-season gross scaled by relative age
  // factor. Default valuation by default; caller values on opt-in.
  const age = player.fit?.age;
  const ageCurveTune: AgeCurveOptions =
    typeof options.ageCurve === "object" ? options.ageCurve : {};
  const ageCurveApplied =
    age !== undefined &&
    options.ageCurve !== false &&
    contract !== undefined &&
    contract.yearsRemaining > 1 &&
    (isDefault()
      ? ageCurveTune.disableForDefaultValuation !== true
      : ageCurveTune.applyToCallerValues === true);
  const ageFactors: number[] =
    age !== undefined && contract && contract.yearsRemaining > 1
      ? Array.from({ length: contract.yearsRemaining - 1 }, (_, k) =>
          Math.round(ageCurveRelativeFactor(age, k + 1, ageCurveTune) * 1000) / 1000,
        )
      : [];
  if (contract && contract.yearsRemaining > 1) {
    const decay = VALUE_MODEL_CONSTANTS.grossValueDecayPerYear;
    let future = 0;
    for (let i = 1; i < contract.yearsRemaining; i += 1) {
      const seasonSalary = contract.salariesByYear?.[i] ?? player.salary;
      let seasonGross =
        source === "default-salary"
          ? seasonSalary
          : source === "default-production"
            ? grossValue
            : grossValue * decay ** i * (1 - (applyAvailability ? availability.historyFraction : 0));
      if (ageCurveApplied && age !== undefined) {
        // Salary default: gross tracks salary, age-scaled. Production
        // default: current gross age-scaled (a 19-year-old's future
        // seasons are worth more than his rookie salary, a 34-year-
        // old's less than his). Caller opt-in: the age factor replaces
        // the flat decay (not stacked on it).
        seasonGross =
          source === "default-salary"
            ? seasonSalary * ageCurveRelativeFactor(age, i, ageCurveTune)
            : grossValue *
              ageCurveRelativeFactor(age, i, ageCurveTune) *
              (1 - (applyAvailability && source !== "default-production" ? availability.historyFraction : 0));
      }
      future += (seasonGross - seasonSalary) * discount ** i;
    }
    future = Math.round(future);
    surplus += future;
    adjustments.push(
      `${contract.yearsRemaining} years control (FA ${contract.freeAgencyYear}): future seasons ${future >= 0 ? "+" : ""}${fmt(future)} ` +
        `(gross ${
          ageCurveApplied
            ? `age-scaled from age ${age} (factors ${ageFactors.join("/")}; AGE_CURVE_CONSTANTS, peak ${ageCurveTune.peakAge ?? AGE_CURVE_CONSTANTS.peakAge})`
            : source === "default-salary"
              ? "tracks salary (default)"
              : source === "default-production"
                ? "holds current production gross (default; age curve off/unmodelled)"
                : `decays ${decay}/yr`
        }, discounted ${discount}/yr` +
        `${contract.salariesByYear ? "" : "; future salaries held flat at current — salariesByYear not modelled"})`,
    );
    if (age !== undefined && !ageCurveApplied && options.ageCurve !== false) {
      adjustments.push(
        isDefault()
          ? `age ${age} modelled; age curve disabled for the default by caller`
          : `age ${age} modelled; age curve not applied to caller value (already prices age; set ageCurve.applyToCallerValues to force)`,
      );
    }
  } else if (contract) {
    adjustments.push(`expiring contract (FA ${contract.freeAgencyYear})`);
  }
  if (contract?.extension) {
    const ext = contract.extension;
    adjustments.push(
      `signed extension: ${ext.years} yr from ${ext.startsYear}-${String(ext.startsYear + 1).slice(2)}` +
        (ext.totalValue ? `, ${fmt(ext.totalValue)} total` : "") +
        (ext.signedDate ? `, signed ${ext.signedDate}` : ""),
    );
  }
  if (contract?.extensionEligible) {
    adjustments.push("extension-eligible, decision outstanding (sourced)");
  }

  // Youth-potential premium (0.12.0): option value beyond current
  // production, total surplus only (not currentSeasonSurplus).
  if (surplusProfile && surplusProfile.potentialPremium > 0) {
    surplus += surplusProfile.potentialPremium;
    adjustments.push(
      `youth-potential premium +${fmt(surplusProfile.potentialPremium)} (decaying; see DEFAULT_SURPLUS_CONSTANTS)`,
    );
  }

  // Caller-asserted expected next contract: seasons past expiry priced at
  // the asserted annual value against decayed gross. Only meaningful with
  // modelled contract years (the expiry point) and a caller gross value;
  // under the default the gross would just track the asserted salary.
  const next = input?.expectedNextContract;
  if (next && contract && !isDefault() && next.years > 0) {
    const decay = VALUE_MODEL_CONSTANTS.grossValueDecayPerYear;
    let amount = 0;
    for (let j = 0; j < next.years; j += 1) {
      const i = contract.yearsRemaining + j;
      amount += (grossValue * decay ** i - next.annualValue) * discount ** i;
    }
    amount = Math.round(amount);
    surplus += amount;
    adjustments.push(
      `caller-asserted next contract ${next.years} yr x ${fmt(next.annualValue)} from FA ${contract.freeAgencyYear}: ${amount >= 0 ? "+" : ""}${fmt(amount)}`,
    );
  } else if (next && !contract) {
    adjustments.push(
      "caller-asserted next contract ignored: contract years not modelled, expiry unknown",
    );
  }

  // Caller-asserted market preference toward the destination.
  const preference = input?.marketPreference;
  if (preference && destinationTeamId) {
    if (preference.preferredTeamIds?.includes(destinationTeamId)) {
      const adj = Math.round(grossValue * VALUE_MODEL_CONSTANTS.marketPreferencePreferredPct);
      surplus += adj;
      adjustments.push(
        `caller-asserted preferred destination ${destinationTeamId} +${fmt(adj)}`,
      );
    } else if (preference.avoidTeamIds?.includes(destinationTeamId)) {
      const adj = Math.round(grossValue * VALUE_MODEL_CONSTANTS.marketPreferenceAvoidPct);
      surplus -= adj;
      adjustments.push(
        `caller-asserted avoided destination ${destinationTeamId} -${fmt(adj)}`,
      );
    }
  }

  detail += `; salary ${fmt(salary)}; surplus ${fmt(surplus)}`;
  if (adjustments.length > 0) detail += ` [${adjustments.join("; ")}]`;
  return {
    playerId: player.id,
    playerName: player.name,
    grossValue,
    salary,
    surplus,
    currentSeasonSurplus,
    ...(contract
      ? { yearsRemaining: contract.yearsRemaining, freeAgencyYear: contract.freeAgencyYear }
      : {}),
    source,
    ...(surplusProfile ? { defaultSurplus: surplusProfile } : {}),
    ...(player.health && options.availabilityDiscount !== false
      ? { availability: { ...availability, discountDollars: availabilityDollars } }
      : {}),
    ...(age !== undefined
      ? {
          ageCurve: {
            age,
            applied: ageCurveApplied,
            futureGrossFactors: ageFactors,
            detail:
              ageFactors.length === 0
                ? `age ${age}; no future contract seasons modelled, age curve has nothing to scale`
                : ageCurveApplied
                  ? `age ${age}; future gross age-scaled by ${ageFactors.join("/")} (peak ${ageCurveTune.peakAge ?? AGE_CURVE_CONSTANTS.peakAge}, +${(ageCurveTune.growthPerYearBeforePeak ?? AGE_CURVE_CONSTANTS.growthPerYearBeforePeak) * 100}%/yr pre-peak, -${(ageCurveTune.declinePerYearAfterPeak ?? AGE_CURVE_CONSTANTS.declinePerYearAfterPeak) * 100}%/yr post-peak)`
                  : `age ${age}; age curve not applied (${options.ageCurve === false ? "disabled by caller" : isDefault() ? "disabled for default by caller" : "caller value assumed to price age; opt in via ageCurve.applyToCallerValues"})`,
          },
        }
      : {}),
    detail,
  };
}

export interface PickValue {
  pickId: string;
  year: number;
  round: 1 | 2;
  /** Expected slot used (1-60). */
  expectedSlot: number;
  slotSource: "caller" | "payroll-proxy" | "round-midpoint";
  /** Expected surplus value in dollars. */
  value: number;
  detail: string;
}

/**
 * Expected slot proxy from payroll percentile: higher payroll ~ better
 * team ~ later pick. Weak proxy (payroll is not standing — a capped-out
 * bad team breaks it), labelled wherever used; caller expectedSlots win.
 */
function payrollProxySlot(state: LeagueState, teamId: string | undefined): number | null {
  if (!teamId) return null;
  const team = state.teams.find((t) => t.id === teamId);
  if (!team || state.teams.length < 2) return null;
  const below = state.teams.filter((t) => t.payroll < team.payroll).length;
  const percentile = below / (state.teams.length - 1);
  return Math.round(1 + 29 * percentile);
}

/** Value one pick right under the model. `senderTeamId` is the fallback
 *  conveying team when originalTeamId is unknown. */
export function valuePick(
  state: LeagueState,
  pick: DraftPick,
  options: ValuationOptions = {},
  senderTeamId?: string,
): PickValue {
  const conveyingTeamId = pick.originalTeamId ?? pick.fromTeamId ?? senderTeamId;
  let expectedSlot: number;
  let slotSource: PickValue["slotSource"];
  const callerSlot =
    conveyingTeamId !== undefined ? options.expectedSlots?.[conveyingTeamId] : undefined;
  if (callerSlot !== undefined) {
    expectedSlot = Math.min(60, Math.max(1, Math.round(callerSlot)));
    slotSource = "caller";
  } else {
    // 0.26.0: standings-based slot first (a 14-19 team does not
    // draft 21st because its payroll is high); payroll proxy only
    // when standings are unmodelled.
    const standingsSlot = expectedSlotForTeam(state, conveyingTeamId);
    const proxy = standingsSlot?.slot ?? payrollProxySlot(state, conveyingTeamId);
    if (proxy !== null) {
      expectedSlot = pick.round === 2 ? proxy + 30 : proxy;
      slotSource = "payroll-proxy";
    } else {
      expectedSlot = pick.round === 2 ? 45 : 15;
      slotSource = "round-midpoint";
    }
  }
  if (pick.round === 2 && expectedSlot <= 30) expectedSlot += 30;
  if (pick.round === 1 && expectedSlot > 30) expectedSlot -= 30;

  const seasonStartYear = Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  const yearsOut = Math.max(0, pick.year - (seasonStartYear + 1));
  let value = pickCurveValueDollars(expectedSlot);
  const factors: string[] = [`curve at slot ${expectedSlot} (${slotSource}) = ${fmt(value)}`];
  if (yearsOut > 0) {
    const f = VALUE_MODEL_CONSTANTS.pickDiscountPerYearOut ** yearsOut;
    value = Math.round(value * f);
    factors.push(`${yearsOut} draft(s) out x${f.toFixed(2)}`);
  }
  const protection = typeof pick.protection === "object" ? pick.protection : undefined;
  if (protection?.topN !== undefined && protection.topN > 0 && pick.round === 1) {
    // 0.26.0: conveyance-probability pricing (pickcurrency.ts) —
    // E[curve | conveys] + rollover residual, slot distribution
    // centred on the expected slot. Replaces the flat protection
    // factor, which priced top-4 protection on a projected-late
    // pick the same as on a projected-lottery pick.
    const priced = valueProtectedPick(
      state,
      conveyingTeamId ?? "",
      pick.year,
      protection.topN,
      pickCurveValueDollars,
      expectedSlot,
    );
    value = priced.value;
    factors.push(
      `top-${protection.topN} protected, conveys ~${Math.round(priced.conveyanceProbability * 100)}% (conveyance pricing)`,
    );
    return {
      pickId: pick.id,
      year: pick.year,
      round: pick.round,
      expectedSlot,
      slotSource,
      value,
      detail: `${pick.year} round ${pick.round} pick: ${factors.join(", ")} = ${fmt(value)}`,
    };
  }
  if (pick.conditional) {
    value = Math.round(value * VALUE_MODEL_CONSTANTS.conditionalPickFactor);
    factors.push(`conditional x${VALUE_MODEL_CONSTANTS.conditionalPickFactor}`);
  }
  if (pick.swap) {
    const f =
      pick.swap.favorable === "more"
        ? VALUE_MODEL_CONSTANTS.swapPickFactors.more
        : pick.swap.favorable === "less"
          ? VALUE_MODEL_CONSTANTS.swapPickFactors.less
          : VALUE_MODEL_CONSTANTS.swapPickFactors.unknown;
    value = Math.round(value * f);
    factors.push(`swap right x${f}`);
  }
  return {
    pickId: pick.id,
    year: pick.year,
    round: pick.round,
    expectedSlot,
    slotSource,
    value,
    detail: `${pick.year} round ${pick.round} pick: ${factors.join(", ")} = ${fmt(value)}`,
  };
}

/** Value an unsigned draft right: decayed fraction of its original slot. */
export function valueDraftRight(
  state: LeagueState,
  right: DraftRight,
): { value: number; detail: string } {
  const seasonStartYear = Number.parseInt(state.constants.season.slice(0, 4), 10) || 2026;
  const slot = right.pickNumber ?? (right.round === 2 ? 45 : 15);
  const yearsSince = Math.max(0, seasonStartYear - right.draftYear);
  const value = Math.round(
    pickCurveValueDollars(slot) *
      VALUE_MODEL_CONSTANTS.draftRightValueFactor *
      VALUE_MODEL_CONSTANTS.draftRightDecayPerYear ** yearsSince,
  );
  return {
    value,
    detail:
      `${right.playerName} draft rights (${right.draftYear}${right.pickNumber ? ` #${right.pickNumber}` : ""}): ` +
      `${VALUE_MODEL_CONSTANTS.draftRightValueFactor} x curve at slot ${slot}, decayed ${yearsSince} year(s) = ${fmt(value)}`,
  };
}

export interface ValueLineItem {
  kind: "player" | "pick" | "cash" | "draft-right" | "trade-exception";
  id: string;
  label: string;
  fromTeamId: string;
  toTeamId: string;
  grossValue: number;
  salary: number;
  surplus: number;
  source: ValuationSource | "curve" | "face" | "heuristic";
  detail: string;
}

export interface TeamValueResult {
  teamId: string;
  surplusIn: number;
  surplusOut: number;
  /** surplusIn - surplusOut. Positive: the team gains surplus value. */
  netSurplus: number;
  grossIn: number;
  grossOut: number;
  salaryIn: number;
  salaryOut: number;
  /** Years of team control exchanged, summed over moved players whose
   *  contract years are modelled (players without contract data count 0
   *  and are listed in controlUnknownPlayerIds). */
  controlYearsIn: number;
  controlYearsOut: number;
  /** controlYearsIn - controlYearsOut. */
  netControlYears: number;
  /** Moved players with no modelled contract years, in or out. */
  controlUnknownPlayerIds: string[];
  assetsIn: ValueLineItem[];
  assetsOut: ValueLineItem[];
  /** Basketball-fit summary (0.11.0), descriptive only — not a grade
   *  and not folded into surplus. Usage/minutes absorbed vs sent out
   *  (season-to-date facts where Player.fit is modelled; players
   *  without fit data count in the unknown lists, never as zero), and
   *  rotation position depth before/after (players at 15+ mpg). */
  fit: TeamFitSummary;
}

export interface TeamFitSummary {
  /** Sum of usageRate (percentage points) of players arriving. */
  usageIn: number;
  usageOut: number;
  netUsage: number;
  minutesIn: number;
  minutesOut: number;
  /** Moved players with no usage/minutes facts modelled. */
  fitUnknownPlayerIds: string[];
  /** Rotation depth (15+ mpg) by primary position, before -> after. */
  positionDepth: { position: string; before: number; after: number }[];
  notes: string[];
}

export interface TradeValueEvaluation {
  legal: boolean;
  validation: ValidationResult;
  teams: TeamValueResult[];
  /** Half the sum of |netSurplus|: surplus transferred loser -> winner.
   *  0 is perfectly fair under the supplied values. */
  imbalanceDollars: number;
  fairness: {
    /** "even" | "lean" | "lopsided" | "theft" by imbalance bands. */
    label: "even" | "lean" | "lopsided" | "theft";
    summary: string;
    /** Team gaining the most surplus, when imbalance is meaningful. */
    winnerTeamId?: string;
    loserTeamId?: string;
  };
  /** Lineup-fit layer (0.18.0): best-five role coverage before/after
   *  per team, complementarity vs remaining roster, minutes unlocks,
   *  versatility credit. Labelled heuristic, not folded into surplus. */
  lineup: LineupFitResult;
  /** Problem-solved-per-team rationale (0.19.0): what problem the
   *  trade solves for each team, whose game the usage redistribution
   *  maximizes, and the honest why-not. Labelled heuristic. */
  rationale: TradeRationale;
  /** Blocked-player / minutes-arbitrage signals per team (0.20.0):
   *  blocked players acquired, blocked teammates freed by moving
   *  their expensive blocker. Labelled heuristic. */
  blocked: BlockedTradeSignal[];
  /** Future-year cap-sheet delta per team (0.22.0): committed money
   *  and flat first-apron headroom change by season. Empty on the
   *  skipRationale search path. */
  capSheetDelta: CapSheetTradeDelta[];
  valuation: {
    dollarsPerWin: number;
    callerValuedPlayerIds: string[];
    defaultValuedPlayerIds: string[];
    /** True when any moved player fell back to salary-as-value. */
    usedDefaultValuation: boolean;
    notes: string[];
  };
  explanation: string[];
}

const FAIRNESS_BANDS: { maxImbalance: number; label: TradeValueEvaluation["fairness"]["label"] }[] = [
  { maxImbalance: 2_000_000, label: "even" },
  { maxImbalance: 8_000_000, label: "lean" },
  { maxImbalance: 20_000_000, label: "lopsided" },
  { maxImbalance: Number.POSITIVE_INFINITY, label: "theft" },
];

/**
 * Evaluate a trade's surplus exchange: validateTrade plus per-team value
 * accounting. Works on illegal trades too (grading a rumour includes
 * "illegal AND lopsided"); unknown ids are skipped with a note, since
 * validation already flags them.
 */
export function evaluateTrade(
  state: LeagueState,
  trade: Trade,
  options: ValuationOptions = {},
): TradeValueEvaluation {
  const validation = validateTrade(state, trade);
  const teamById = new Map(state.teams.map((t) => [t.id, t]));
  const playerById = new Map<string, { player: Player; teamId: string }>();
  for (const team of state.teams) {
    for (const player of [...team.players, ...(team.twoWayPlayers ?? [])]) {
      playerById.set(player.id, { player, teamId: team.id });
    }
  }
  const pickById = new Map<string, { pick: DraftPick; teamId: string }>();
  const rightById = new Map<string, { right: DraftRight; teamId: string }>();
  for (const team of state.teams) {
    for (const pick of team.picks ?? []) pickById.set(pick.id, { pick, teamId: team.id });
    for (const right of team.draftRights ?? []) rightById.set(right.id, { right, teamId: team.id });
  }

  const sideTeamIds = [...new Set(trade.sides.map((s) => s.teamId))];
  const destinationOf = (
    id: string,
    fromTeamId: string,
    explicit: Record<string, string> | undefined,
  ): string | null => {
    if (explicit?.[id]) return explicit[id];
    if (sideTeamIds.length === 2) return sideTeamIds.find((t) => t !== fromTeamId) ?? null;
    return null;
  };

  const items: ValueLineItem[] = [];
  const notes: string[] = [];
  const callerValued = new Set<string>();
  const defaultValued = new Set<string>();
  const productionValued = new Set<string>();

  for (const side of trade.sides) {
    for (const playerId of side.outgoingPlayerIds) {
      const found = playerById.get(playerId);
      const toTeamId = destinationOf(playerId, side.teamId, trade.playerDestinations);
      if (!found || !toTeamId) {
        notes.push(`Player "${playerId}" not valued (unknown id or destination; see validation).`);
        continue;
      }
      const v = valuePlayer(
        found.player,
        { ...options, valuationDate: options.valuationDate ?? state.date },
        toTeamId,
      );
      (v.source === "default-salary" || v.source === "default-production"
        ? defaultValued
        : callerValued
      ).add(playerId);
      if (v.source === "default-production") productionValued.add(playerId);
      items.push({
        kind: "player",
        id: playerId,
        label: found.player.name,
        fromTeamId: side.teamId,
        toTeamId,
        grossValue: v.grossValue,
        salary: v.salary,
        surplus: v.surplus,
        source: v.source,
        detail: v.detail,
      });
    }
  }

  const pickMovements: PickMovement[] = [
    ...(trade.pickMovements ?? []),
    ...trade.sides.flatMap((side) =>
      (side.outgoingPickIds ?? []).map((pickId) => ({
        pickId,
        fromTeamId: side.teamId,
        toTeamId: destinationOf(pickId, side.teamId, trade.pickDestinations) ?? "",
      })),
    ),
  ];
  for (const movement of pickMovements) {
    if (movement.createdRight) {
      // Created swap/protected right (0.26.0): priced from slot
      // distributions, not the full pick curve — a swap right is
      // worth the expected slot gain, not a whole pick.
      const right = movement.createdRight;
      const priced = right.swap
        ? valueSwapRight(
            state,
            movement.fromTeamId,
            movement.toTeamId,
            right.year,
            pickCurveValueDollars,
            right.round,
          )
        : valueProtectedPick(
            state,
            movement.fromTeamId,
            right.year,
            typeof right.protection === "object"
              ? (right.protection.topN ?? 0)
              : 0,
            pickCurveValueDollars,
          );
      items.push({
        kind: "pick",
        id: movement.pickId,
        label: describeCreatedRight(right),
        fromTeamId: movement.fromTeamId,
        toTeamId: movement.toTeamId,
        grossValue: priced.value,
        salary: 0,
        surplus: priced.value,
        source: "heuristic",
        detail: priced.detail,
      });
      continue;
    }
    const found = pickById.get(movement.pickId);
    if (!found || !movement.toTeamId) {
      notes.push(`Pick "${movement.pickId}" not valued (unknown id or destination; see validation).`);
      continue;
    }
    const v = valuePick(state, found.pick, options, movement.fromTeamId);
    items.push({
      kind: "pick",
      id: movement.pickId,
      label: `${v.year} round ${v.round} pick`,
      fromTeamId: movement.fromTeamId,
      toTeamId: movement.toTeamId,
      grossValue: v.value,
      salary: 0,
      surplus: v.value,
      source: "curve",
      detail: v.detail,
    });
  }

  for (const movement of trade.draftRightMovements ?? []) {
    const found = rightById.get(movement.draftRightId);
    if (!found) {
      notes.push(`Draft right "${movement.draftRightId}" not valued (unknown id; see validation).`);
      continue;
    }
    const v = valueDraftRight(state, found.right);
    items.push({
      kind: "draft-right",
      id: movement.draftRightId,
      label: `${found.right.playerName} draft rights`,
      fromTeamId: movement.fromTeamId,
      toTeamId: movement.toTeamId,
      grossValue: v.value,
      salary: 0,
      surplus: v.value,
      source: "heuristic",
      detail: v.detail,
    });
  }

  for (const side of trade.sides) {
    const cash = side.cashOut ?? 0;
    if (cash <= 0) continue;
    const others = sideTeamIds.filter((t) => t !== side.teamId);
    if (others.length === 0) continue;
    // Cash has no destination field in the Trade shape; two-team deals are
    // unambiguous, multi-team cash is split evenly and labelled.
    const share = Math.round(cash / others.length);
    for (const toTeamId of others) {
      items.push({
        kind: "cash",
        id: `cash-${side.teamId}-to-${toTeamId}`,
        label: "Cash considerations",
        fromTeamId: side.teamId,
        toTeamId,
        grossValue: share,
        salary: 0,
        surplus: share,
        source: "face",
        detail:
          others.length === 1
            ? `cash ${fmt(cash)} at face value`
            : `cash ${fmt(cash)} split evenly across ${others.length} teams (no destination modelled)`,
      });
    }
  }

  // Created trade exceptions are assets the trade mints for the shedding
  // team, valued at an option-value fraction of face.
  for (const teamResult of validation.teams) {
    for (const exception of teamResult.createdTradeExceptions) {
      const value = Math.round(exception.amount * VALUE_MODEL_CONSTANTS.tradeExceptionValueFactor);
      items.push({
        kind: "trade-exception",
        id: `tpe-${teamResult.teamId}-${exception.amount}`,
        label: "Created trade exception",
        fromTeamId: teamResult.teamId,
        toTeamId: teamResult.teamId,
        grossValue: value,
        salary: 0,
        surplus: value,
        source: "heuristic",
        detail: `${fmt(exception.amount)} exception expiring ${exception.expires} valued at ${VALUE_MODEL_CONSTANTS.tradeExceptionValueFactor} x face = ${fmt(value)}`,
      });
    }
  }

  const involvedTeamIds = [
    ...new Set([
      ...sideTeamIds,
      ...items.flatMap((i) => [i.fromTeamId, i.toTeamId]),
    ]),
  ].filter((id) => teamById.has(id));
  const teams: TeamValueResult[] = involvedTeamIds.sort().map((teamId) => {
    const assetsIn = items.filter((i) => i.toTeamId === teamId);
    const assetsOut = items.filter((i) => i.fromTeamId === teamId && i.toTeamId !== teamId);
    const sum = (list: ValueLineItem[], key: "surplus" | "grossValue" | "salary") =>
      list.reduce((acc, i) => acc + i[key], 0);
    const surplusIn = sum(assetsIn, "surplus");
    const surplusOut = sum(assetsOut, "surplus");
    const controlOf = (list: ValueLineItem[]) =>
      list
        .filter((i) => i.kind === "player")
        .reduce(
          (acc, i) => acc + (playerById.get(i.id)?.player.contract?.yearsRemaining ?? 0),
          0,
        );
    const controlUnknownPlayerIds = [...assetsIn, ...assetsOut]
      .filter(
        (i) => i.kind === "player" && !playerById.get(i.id)?.player.contract,
      )
      .map((i) => i.id)
      .sort();
    const controlYearsIn = controlOf(assetsIn);
    const controlYearsOut = controlOf(assetsOut);
    // Fit summary (0.11.0): descriptive usage/minutes/position-depth
    // accounting from Player.fit facts. Unknown fit is listed, not zeroed.
    const fitOf = (list: ValueLineItem[]) => {
      let usage = 0;
      let minutes = 0;
      const unknown: string[] = [];
      for (const i of list.filter((x) => x.kind === "player")) {
        const fit = playerById.get(i.id)?.player.fit;
        if (fit?.usageRate === undefined && fit?.minutesPerGame === undefined) {
          unknown.push(i.id);
        }
        usage += fit?.usageRate ?? 0;
        minutes += fit?.minutesPerGame ?? 0;
      }
      return { usage: Math.round(usage * 10) / 10, minutes: Math.round(minutes * 10) / 10, unknown };
    };
    const fitIn = fitOf(assetsIn);
    const fitOut = fitOf(assetsOut);
    const team = teamById.get(teamId)!;
    const outgoingIds = new Set(
      assetsOut.filter((i) => i.kind === "player").map((i) => i.id),
    );
    const depthOf = (players: { fit?: Player["fit"] }[]) => {
      const depth = new Map<string, number>();
      for (const p of players) {
        if (p.fit?.position && (p.fit.minutesPerGame ?? 0) >= 15) {
          depth.set(p.fit.position, (depth.get(p.fit.position) ?? 0) + 1);
        }
      }
      return depth;
    };
    const depthBefore = depthOf(team.players);
    const depthAfter = depthOf([
      ...team.players.filter((p) => !outgoingIds.has(p.id)),
      ...assetsIn
        .filter((i) => i.kind === "player")
        .map((i) => playerById.get(i.id)!.player),
    ]);
    const positionDepth = [...new Set([...depthBefore.keys(), ...depthAfter.keys()])]
      .sort()
      .map((position) => ({
        position,
        before: depthBefore.get(position) ?? 0,
        after: depthAfter.get(position) ?? 0,
      }))
      .filter((d) => d.before !== d.after);
    const fitNotes: string[] = [];
    const netUsage = Math.round((fitIn.usage - fitOut.usage) * 10) / 10;
    if (fitIn.usage > 0 || fitOut.usage > 0) {
      fitNotes.push(
        `${teamId} usage ${fitIn.usage} pts in / ${fitOut.usage} out (net ${netUsage >= 0 ? "+" : ""}${netUsage}); minutes ${fitIn.minutes} in / ${fitOut.minutes} out (season-to-date facts, descriptive only).`,
      );
    }
    for (const d of positionDepth) {
      fitNotes.push(
        `${teamId} ${d.position} rotation depth (15+ mpg) ${d.before} -> ${d.after}.`,
      );
    }
    return {
      teamId,
      surplusIn,
      surplusOut,
      netSurplus: surplusIn - surplusOut,
      grossIn: sum(assetsIn, "grossValue"),
      grossOut: sum(assetsOut, "grossValue"),
      salaryIn: sum(assetsIn, "salary"),
      salaryOut: sum(assetsOut, "salary"),
      controlYearsIn,
      controlYearsOut,
      netControlYears: controlYearsIn - controlYearsOut,
      controlUnknownPlayerIds,
      assetsIn,
      assetsOut,
      fit: {
        usageIn: fitIn.usage,
        usageOut: fitOut.usage,
        netUsage,
        minutesIn: fitIn.minutes,
        minutesOut: fitOut.minutes,
        fitUnknownPlayerIds: [...fitIn.unknown, ...fitOut.unknown].sort(),
        positionDepth,
        notes: fitNotes,
      },
    };
  });

  const imbalanceDollars = Math.round(
    teams.reduce((acc, t) => acc + Math.abs(t.netSurplus), 0) / 2,
  );
  const label = FAIRNESS_BANDS.find((b) => imbalanceDollars <= b.maxImbalance)!.label;
  const sorted = [...teams].sort((a, b) => b.netSurplus - a.netSurplus);
  const winner = sorted[0];
  const loser = sorted[sorted.length - 1];
  const usedDefaultValuation = defaultValued.size > 0;
  const summary =
    label === "even"
      ? `Even under the supplied values: imbalance ${fmt(imbalanceDollars)}.`
      : `${winner!.teamId} gains ${fmt(winner!.netSurplus)} surplus, ${loser!.teamId} loses ${fmt(-loser!.netSurplus)}; ` +
        `imbalance ${fmt(imbalanceDollars)} (${label}) under the supplied values.`;

  if (usedDefaultValuation) {
    notes.push(
      "Default valuation used for: " +
        [...defaultValued].sort().join(", ") +
        (productionValued.size > 0
          ? ". Default is the heuristic surplus model (0.12.0: production-implied gross from minutes/usage/efficiency shrunk toward salary, plus a decaying youth-potential premium; salary-as-value where fit facts are unmodelled) — a labelled heuristic over facts, not a composite rating; supply options.values for real ranking."
          : ". Default is salary-as-value (current-season surplus ~0 before contract structure; future seasons age-scaled when age is modelled); supply options.values for real ranking — this package bundles statistics, not a composite rating."),
    );
  }
  if (items.some((i) => i.kind === "player" && /availability discount/.test(i.detail))) {
    notes.push(
      "Availability discount applied to caller gross values from reported health (status + excess games missed; see AVAILABILITY_DISCOUNT_CONSTANTS). " +
        "If your values already price health, pass availabilityDiscount: false. The salary-as-value fallback is not discounted unless applyToDefaultValuation is set; the default production model is (its gross is a healthy-role price).",
    );
  }
  notes.push(
    "Pick values are an expected-surplus curve heuristic (see PICK_VALUE_CURVE), " +
      "slot from caller expectedSlots or a labelled payroll-percentile proxy.",
  );

  const lineup = lineupFit(state, trade);
  const rationale = options.skipRationale
    ? {
        teams: [],
        whyNot: "",
        lines: [],
        disclaimer:
          "Rationale skipped on this internal search path (skipRationale); call evaluateTrade/tradeRationale on the finished trade.",
      }
    : tradeRationale(state, trade, { lineup, fairnessLabel: label });
  const blocked = trade.sides.map((side) => {
    const teamIds = trade.sides.map((x) => x.teamId);
    const incomingIds = trade.sides
      .filter((x) => x.teamId !== side.teamId)
      .flatMap((x) =>
        x.outgoingPlayerIds.filter((id) => {
          const dest =
            trade.playerDestinations?.[id] ??
            (teamIds.length === 2
              ? teamIds.find((t) => t !== x.teamId)
              : undefined);
          return dest === side.teamId;
        }),
      );
    return blockedTradeSignal(
      state,
      side.teamId,
      incomingIds,
      side.outgoingPlayerIds,
    );
  });
  const capSheetDelta = options.skipRationale
    ? []
    : capSheetTradeDelta(state, trade);
  const explanation = [
    validation.legal
      ? "Verdict: LEGAL under the modelled CBA rules."
      : `Verdict: ILLEGAL — ${validation.violations.length} violation(s); value accounting below is still shown.`,
    ...teams.map(
      (t) =>
        `${t.teamId}: surplus in ${fmt(t.surplusIn)}, out ${fmt(t.surplusOut)}, net ${fmt(t.netSurplus)}` +
        ` (gross ${fmt(t.grossIn)} in / ${fmt(t.grossOut)} out; salary ${fmt(t.salaryIn)} in / ${fmt(t.salaryOut)} out; ` +
        `years control ${t.controlYearsIn} in / ${t.controlYearsOut} out, net ${t.netControlYears >= 0 ? "+" : ""}${t.netControlYears}` +
        (t.controlUnknownPlayerIds.length > 0
          ? `; contract years unknown for ${t.controlUnknownPlayerIds.join(", ")}`
          : "") +
        `).`,
    ),
    ...teams.flatMap((t) => t.fit.notes.map((n) => `Fit: ${n}`)),
    ...rationale.lines,
    ...capSheetDelta
      .filter((d) => d.seasons.slice(1).some((x) => Math.abs(x.committedDelta) >= 1_000_000))
      .map((d) => `Cap sheet: ${d.summary}`),
    ...lineup.detail.map((n) => `Lineup: ${n}`),
    `Fairness: ${summary}`,
    ...(usedDefaultValuation
      ? ["Caution: some players used the default valuation (heuristic surplus model / salary-as-value fallback); fairness is only as good as the caller values supplied."]
      : []),
  ];

  return {
    legal: validation.legal,
    validation,
    teams,
    lineup,
    rationale,
    blocked,
    capSheetDelta,
    imbalanceDollars,
    fairness: {
      label,
      summary,
      ...(label !== "even" && winner && loser
        ? { winnerTeamId: winner.teamId, loserTeamId: loser.teamId }
        : {}),
    },
    valuation: {
      dollarsPerWin: options.dollarsPerWin ?? VALUE_MODEL_CONSTANTS.dollarsPerWin,
      callerValuedPlayerIds: [...callerValued].sort(),
      defaultValuedPlayerIds: [...defaultValued].sort(),
      usedDefaultValuation,
      notes,
    },
    explanation,
  };
}
