/**
 * Shared MCP tool definitions and handlers for
 * collective-bargaining-agreement — the single implementation behind both
 * transports: stdio (src/mcp.ts, local/npx) and streamable HTTP
 * (src/http.ts, hosted on Cloudflare Workers). No SDK import here, so the
 * handlers stay testable and runtime-agnostic; src/server.ts wires them
 * into an SDK Server.
 */
import { ARCHETYPE_CONSTANTS, classifyArchetype } from "./archetype.ts";
import { completeTrade, type CompleteTradeOptions } from "./complete.ts";
import { SEASON_2026_27 } from "./constants.ts";
import {
  LEAGUE_2026_27_SNAPSHOT_META,
  leagueSnapshot2026_27,
} from "./data/2026-27.ts";
import { torontoWashingtonFixture } from "./fixture.ts";
import {
  FIT_COMPONENT_WEIGHTS,
  FIT_CONSTANTS,
  CONSOLIDATION_CONSTANTS,
  GENERATION_WEIGHTS,
  SALARY_DUMP_CONSTANTS,
  MOVABILITY_COMMON_SENSE_FACTORS,
  MOVABILITY_HEALTH_FACTORS,
  generateTrades,
  type GenerateTradesOptions,
} from "./generate.ts";
import { LINEUP_CONSTANTS, lineupFit } from "./lineup.ts";
import { blockedPlayers, blockedTradeSignal } from "./blocked.ts";
import { capSheet, type CapSheetOptions } from "./capsheet.ts";
import { REPLAY_SUMMARY, REPLAY_VALIDATION } from "./replay.ts";
import type { LeagueState, SeasonConstants, Trade } from "./types.ts";
import { checkSigning, type SigningOptions } from "./signing.ts";
import { guaranteeLevers, waiveSavings } from "./waive.ts";
import { absorptionOptions, teamAbsorptionInventory } from "./absorption.ts";
import {
  estimateNextContract,
  signAndTradeEligible,
  signAndTradeOptions,
} from "./signandtrade.ts";
import { fmt, maxIncomingSalary, validateTrade } from "./validate.ts";
import {
  AGE_CURVE_CONSTANTS,
  AVAILABILITY_DISCOUNT_CONSTANTS,
  DEFAULT_SURPLUS_CONSTANTS,
  PICK_VALUE_CURVE,
  VALUE_MODEL_CONSTANTS,
  evaluateTrade,
  type ValuationOptions,
} from "./value.ts";

export const SERVER_INFO = {
  name: "collective-bargaining-agreement",
  version: "0.26.0",
} as const;

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const money = { type: "number", description: "Whole dollars." } as const;

const seasonConstantsSchema = {
  type: "object",
  description:
    "Season system levels. Omit to use the built-in 2026-27 constants (see explain_rules).",
  properties: {
    season: { type: "string", examples: ["2026-27"] },
    salaryCap: money,
    luxuryTax: money,
    firstApron: money,
    secondApron: money,
    matchingCushion: { ...money, description: "Expanded-matching cushion ($9,096,000 in 2026-27)." },
    matchingBuffer: { ...money, description: "The $250,000 matching allowance." },
    cashLimit: { ...money, description: "Max cash a team may send in trades per season." },
    maxRoster: { type: "integer", examples: [15] },
    minRoster: { type: "integer", examples: [13] },
    maxTwoWay: { type: "integer", description: "Max two-way slots. Default 3." },
    tradeDeadline: { type: "string", description: "ISO in-season trade deadline, e.g. '2027-02-11'." },
    regularSeasonStart: { type: "string", description: "ISO regular-season start; sign-and-trades must precede it." },
    regularSeasonEnd: { type: "string", description: "ISO regular-season end; trading reopens after it under offseason rules." },
  },
  required: [
    "season", "salaryCap", "luxuryTax", "firstApron", "secondApron",
    "matchingCushion", "matchingBuffer", "cashLimit", "maxRoster", "minRoster",
  ],
} as const;

const playerSchema = {
  type: "object",
  properties: {
    id: { type: "string", description: "Stable id referenced by the trade, e.g. 'anthony-davis'." },
    name: { type: "string" },
    salary: { ...money, description: "Current-season Salary (2023 CBA Art. VII §3(d)(1): base + likely bonuses, unlikely excluded); the salary-matching figure for sender and receiver." },
    unlikelyBonuses: { ...money, description: "Current-season unlikely Performance Bonuses (Art. I §1(eeee)): excluded from matching Salary (§3(d)) but included in Apron Team Salary (§2(e)(1)(i)), so they move with the player for apron/hard-cap payroll. Omit when unknown." },
    tradeKickerPct: { type: "number", description: "Trade bonus as a fraction of salary, e.g. 0.05. Receiver counts salary + kicker." },
    noTradeClause: { type: "boolean" },
    poisonPillIncomingSalary: { ...money, description: "Poison-pill contracts: receiver counts this average instead of current salary." },
    tradeEligibleDate: { type: "string", description: "ISO date before which the player cannot be traded (recently signed)." },
    aggregationLockedUntil: { type: "string", description: "ISO date until which this salary cannot be aggregated with others (recently acquired)." },
    isMinimum: { type: "boolean", description: "Minimum-salary contract, exempt from salary matching." },
    contractType: { type: "string", enum: ["standard", "two-way"], description: "Two-way contracts count $0 for matching/payroll, create no trade exception, and occupy a two-way slot (max 3), not a standard roster spot." },
    restrictedDestinations: { type: "array", items: { type: "string" }, description: "Team ids this player cannot be traded to (e.g. matched offer sheet: not to the tendering team for one year)." },
    health: {
      type: "object",
      description: "Reported health facts (0.10.0): drives the availability discount in evaluate_trade and movability suppression in generate_trades. Snapshot populates current status for 97 of 436 players (ESPN/CBS injury lists, Dec 24, 2026) and 3-season games-missed history for the top 100 salaries (Basketball-Reference). Omit when unknown — absence means unknown, never asserted healthy; 'healthy' only where a source affirmatively lists the player available/cleared.",
      properties: {
        status: { type: "string", enum: ["healthy", "questionable", "out", "season-ending"], description: "Current reported status. Optional: history-only players carry no asserted status. Day-to-day listings map to questionable." },
        injury: { type: "string", description: "Listed injury in reported language, e.g. 'right oblique strain'. No prognosis beyond what reporting states." },
        since: { type: "string", description: "ISO date the absence/injury was first reported, when known." },
        expectedReturn: { type: "string", description: "ISO estimated/earliest return date when reporting gives one, else the reported phrase (e.g. 'after the All-Star break (next update)'). An estimate, not a promise." },
        history: {
          type: "array",
          description: "Games not played per completed season. gamesMissed counts absences for any reason (injury, rest, coach's decision, suspension) — the source records appearances, not reasons.",
          items: {
            type: "object",
            properties: {
              season: { type: "string", examples: ["2025-26"] },
              gamesMissed: { type: "integer" },
              gamesPlayed: { type: "integer" },
              note: { type: "string" },
            },
            required: ["season", "gamesMissed"],
          },
        },
        gamesMissedLast3Seasons: { type: "integer", description: "Sum of history gamesMissed over the last three completed seasons, when history is modelled." },
        asOf: { type: "string", description: "ISO date the status was reported." },
        source: { type: "string", description: "Attribution for the status/history." },
      },
    },
    contract: {
      type: "object",
      description: "Contract-length facts: drives multi-year surplus in evaluate_trade and expiring/extension signals in generate_trades. The built-in snapshot populates it for 433 of 436 players (Basketball-Reference salaries by season, Massiveball option markers, Hoops Rumors extension trackers; see league_snapshot metadata). Omit when unknown — absence means unknown, never asserted false.",
      properties: {
        yearsRemaining: { type: "integer", description: "Seasons remaining including the current one. 1 = expiring." },
        salariesByYear: { type: "array", items: money, description: "Published salary per remaining season, current first. May differ from salary in year one where the snapshot figure is an apron figure; see unlikelyBonuses." },
        options: {
          type: "array",
          description: "Future option years only; year is the season start year (2027 = 2027-28).",
          items: {
            type: "object",
            properties: {
              year: { type: "integer", examples: [2027] },
              type: { type: "string", enum: ["player", "team", "eto"] },
            },
            required: ["year", "type"],
          },
        },
        extension: {
          type: "object",
          description: "Signed extension on the books. startsYear is the first extension season's start year; years counts extension seasons only; totalValue is the reported total (projected for maximum-salary deals).",
          properties: {
            signedDate: { type: "string", description: "ISO date signed, when known." },
            startsYear: { type: "integer", examples: [2027] },
            years: { type: "integer" },
            totalValue: money,
          },
          required: ["startsYear", "years"],
        },
        extensionEligible: { type: "boolean", description: "Extension-eligible with the decision outstanding, where sourced. Absent = unknown." },
        freeAgencyYear: { type: "integer", description: "Summer of free agency if the contract runs its course (option years counted as played out).", examples: [2030] },
      },
      required: ["yearsRemaining", "freeAgencyYear"],
    },
    fit: {
      type: "object",
      description: "Basketball-fit facts (0.11.0): primary position, age, season-to-date games/minutes/usage/scoring/efficiency. Published statistics, not a rating — no composite player value is bundled. Drives generate_trades fit scoring (usage overlap, minutes/position role, age vs direction) and the evaluate_trade age curve. Snapshot populates 416 of 436 players (Basketball-Reference per-game/advanced tables through Dec 24, 2026; gaps are players with no stat row, named in league_snapshot metadata). Omit when unknown; absence is neutral, never zero.",
      properties: {
        position: { type: "string", description: "Primary position as listed, e.g. 'PG', 'SF', 'C'.", examples: ["SF"] },
        age: { type: "integer", description: "Age during the season as listed." },
        games: { type: "integer", description: "Games played season to date." },
        minutesPerGame: { type: "number" },
        usageRate: { type: "number", description: "Usage rate as a percentage, e.g. 28.4 = 28.4% of possessions used while on the floor.", examples: [28.4] },
        pointsPerGame: { type: "number" },
        trueShootingPct: { type: "number", description: "True shooting as a fraction, e.g. 0.612.", examples: [0.612] },
        asOf: { type: "string", description: "ISO date the stats table reflects." },
        source: { type: "string" },
      },
    },
  },
  required: ["id", "name", "salary"],
} as const;

const pickSchema = {
  type: "object",
  description:
    "A draft-pick right held by the team. conditional=true means it may not convey to the holder (protection/swap outcome elsewhere) and does not satisfy Stepien; swap rights held outright do satisfy it. Frozen picks cannot be traded.",
  properties: {
    id: { type: "string", examples: ["tor-2028-r1-1", "tor-2028-1st"] },
    year: { type: "integer", examples: [2028] },
    round: { type: "integer", enum: [1, 2] },
    originalTeamId: { type: "string", description: "Team whose draft position determines the slot, when known." },
    currentTeamId: { type: "string", description: "Holder; defaults to the containing team." },
    protection: {
      type: "object",
      properties: {
        topN: { type: "integer", description: "Conveys only outside the top N, e.g. 4 = top-4 protected." },
        range: { type: "string", description: "Conveyance range as written by the source, e.g. '5-30'." },
        description: { type: "string" },
      },
    },
    swap: {
      type: "object",
      properties: {
        withTeamIds: { type: "array", items: { type: "string" } },
        favorable: { type: "string", enum: ["more", "less"] },
        description: { type: "string" },
      },
    },
    conditional: { type: "boolean" },
    frozen: { type: "boolean", description: "Second-apron frozen pick; cannot be traded." },
    frozenThrough: { type: "string", examples: ["2027-28"] },
    description: { type: "string", description: "Source description of the encumbrance (protections, swaps, via chain)." },
  },
  required: ["id", "year", "round"],
} as const;

const draftRightSchema = {
  type: "object",
  description:
    "Unsigned drafted player whose rights the team holds (draft-and-stash). Zero salary, no roster spot, movable as a throw-in. Snapshot ids look like 'sergio-llull-draft-rights'; call league_snapshot with includeDraftRights to learn them.",
  properties: {
    id: { type: "string", examples: ["sergio-llull-draft-rights"] },
    playerName: { type: "string" },
    draftYear: { type: "integer", examples: [2009] },
    round: { type: "integer", enum: [1, 2] },
    pickNumber: { type: "integer", description: "Overall pick number." },
    teamId: { type: "string", description: "Holder; defaults to the containing team." },
  },
  required: ["id", "playerName", "draftYear"],
} as const;

const teamStateSchema = {
  type: "object",
  properties: {
    id: { type: "string", examples: ["TOR"] },
    name: { type: "string" },
    payroll: {
      ...money,
      description:
        "Apron Team Salary before the trade — the figure aprons and hard caps test against (includes unlikely bonuses), not raw cap payroll.",
    },
    hardCap: { type: ["string", "null"], enum: ["first", "second", null], description: "Apron the team is hard-capped at, or null." },
    rosterCount: { type: "integer", description: "Standard contracts currently on the roster." },
    players: { type: "array", items: playerSchema, description: "Only players who might move need modelling; payroll carries the full team figure." },
    picks: {
      type: "array",
      description: "Draft-pick rights the team holds (Stepien, frozen-pick, and ownership checks). The built-in snapshot carries all 30 teams' 2027-2033 holdings; call league_snapshot with includePicks to learn pick ids.",
      items: pickSchema,
    },
    tradeExceptions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          amount: money,
          kind: {
            type: "string",
            enum: ["tpe", "non-taxpayer-mle", "taxpayer-mle", "room", "bae"],
            description:
              "Default tpe (absorbs amount + $250k, no buffer above first apron, unusable above second). MLE/room/BAE absorb traded players at exact amount since the 2023 CBA; non-taxpayer-mle/room/bae use hard-caps at the first apron, taxpayer-mle at the second.",
          },
          expires: { type: "string" },
          createdDate: { type: "string", description: "Prior-league-year exceptions are unusable above the first apron." },
          fromSignAndTrade: { type: "boolean", description: "Unusable above the second apron." },
        },
        required: ["id", "amount"],
      },
    },
    cashSentThisSeason: money,
    standings: {
      type: "object",
      description: "Standings facts (0.11.0): record + conference rank. Refines generate_trades buyer/seller archetypes and sets team direction (contender/playoff/play-in/rebuild) for age-window fit. Snapshot carries all 30 teams as of Dec 24, 2026. Omit when unknown — direction then comes from payroll alone.",
      properties: {
        wins: { type: "integer" },
        losses: { type: "integer" },
        conference: { type: "string", enum: ["East", "West"] },
        conferenceRank: { type: "integer", description: "1-15 within the conference." },
        asOf: { type: "string" },
        source: { type: "string" },
      },
      required: ["wins", "losses"],
    },
    draftRights: { type: "array", items: draftRightSchema, description: "Unsigned draft rights held. Snapshot carries the Basketball-Reference active stash list (49 rights, 20 teams)." },
    twoWayPlayers: { type: "array", items: playerSchema, description: "Two-way contract players, separate from the standard roster (contractType implied two-way, salary ignored)." },
    twoWayCount: { type: "integer", description: "Two-way slots filled, when twoWayPlayers are not itemised." },
  },
  required: ["id", "payroll", "hardCap", "rosterCount", "players"],
} as const;

const leagueStateSchema = {
  type: "object",
  description:
    "Optional. Omit entirely to use the built-in 2026-27 league snapshot (all 30 teams, payrolls as of 2026-12-06, restrictions as of 2026-12-24; call league_snapshot for provenance and the payroll table, and to learn player ids). Provide your own state to override: model only the teams and players in the trade; payroll carries each team's full Apron Team Salary.",
  properties: {
    constants: seasonConstantsSchema,
    date: { type: "string", description: "ISO date the trade is evaluated on. Defaults to today." },
    teams: { type: "array", items: teamStateSchema, minItems: 2 },
  },
  required: ["teams"],
} as const;

const tradeSchema = {
  type: "object",
  properties: {
    sides: {
      type: "array",
      minItems: 2,
      items: {
        type: "object",
        properties: {
          teamId: { type: "string" },
          outgoingPlayerIds: { type: "array", items: { type: "string" } },
          outgoingPickIds: { type: "array", items: { type: "string" } },
          cashOut: money,
          waivedCount: {
            type: "integer",
            description:
              "Standard-contract players waived as part of the deal to make roster room (roster-count effect only). Deadline 1-for-3 deals routinely waive end-of-bench players.",
          },
          consentedPlayerIds: { type: "array", items: { type: "string" }, description: "No-trade-clause players who consented." },
          useTradeExceptionIds: { type: "array", items: { type: "string" } },
        },
        required: ["teamId", "outgoingPlayerIds"],
      },
    },
    playerDestinations: {
      type: "object",
      description: "playerId -> receiving teamId. Required for 3+ team trades; inferred in two-team trades.",
      additionalProperties: { type: "string" },
    },
    pickDestinations: { type: "object", additionalProperties: { type: "string" }, description: "Legacy: pickId -> receiving teamId for outgoingPickIds." },
    draftRightMovements: {
      type: "array",
      description: "Explicit draft-right movements (zero-salary throw-ins). The sender must hold the rights.",
      items: {
        type: "object",
        properties: {
          draftRightId: { type: "string", examples: ["sergio-llull-draft-rights"] },
          fromTeamId: { type: "string" },
          toTeamId: { type: "string" },
        },
        required: ["draftRightId", "fromTeamId", "toTeamId"],
      },
    },
    signAndTrades: {
      type: "object",
      description: "playerId -> sign-and-trade terms for an outgoing player re-signed and traded immediately (Player.salary = new first-year salary). Rules: 3-4 seasons, first year fully guaranteed, player on sender's roster at previous season end, completed before the regular season; receiver must finish at/below the first apron and is hard-capped there; a sender finishing above the second apron cannot take back salary. previousSalary with a >20% raise triggers base-year compensation (sender counts greater of previous and 50% of new).",
      additionalProperties: {
        type: "object",
        properties: {
          years: { type: "integer", description: "Seasons, not counting option years. Must be 3 or 4." },
          firstYearGuaranteed: { type: "boolean" },
          wasOnSenderRosterAtSeasonEnd: { type: "boolean" },
          previousSalary: money,
        },
        required: ["years", "firstYearGuaranteed"],
      },
    },
    pickMovements: {
      type: "array",
      description: "Explicit pick movements (preferred). The sender must hold the pick; frozen picks cannot move; Stepien is checked on held firsts after the trade.",
      items: {
        type: "object",
        properties: {
          pickId: { type: "string", examples: ["tor-2028-r1-1"] },
          fromTeamId: { type: "string" },
          toTeamId: { type: "string" },
        },
        required: ["pickId", "fromTeamId", "toTeamId"],
      },
    },
  },
  required: ["sides"],
} as const;

const partialTradeSchema = {
  ...tradeSchema,
  description:
    "Partial trade: the movements that are fixed, e.g. one side sending 'anthony-davis' with playerDestinations { 'anthony-davis': 'TOR' } and the receiving team as a side with no outgoing players. Fixed movements are preserved exactly and never rerouted; the search only adds player movements.",
  properties: {
    ...tradeSchema.properties,
    sides: { ...tradeSchema.properties.sides, minItems: 1 },
  },
} as const;

const valuationSchema = {
  values: {
    type: "object",
    description:
      "Caller player values by player id — the primary value input; this package bundles statistics, not a composite rating, and does not know who is good. Each entry: { valueDollars } gross current-season value before subtracting salary, or { wins } wins above replacement converted at dollarsPerWin. Players without an entry fall back to the labelled default: a heuristic surplus model over fit facts when modelled (0.12.0: production-implied gross from minutes/usage/efficiency shrunk toward salary, plus a decaying youth-potential premium — rookie-scale/bargain contracts price as surplus, not salary), salary-as-value where fit facts are unmodelled. The result says which; options.defaultSurplusModel=false restores pure salary-as-value.",
    additionalProperties: {
      type: "object",
      properties: {
        valueDollars: { ...money, description: "Gross value before salary, e.g. Barnes 60000000 on a $41.75M salary = +$18.25M current-season surplus. With contract years modelled, surplus sums over remaining seasons (gross decays 0.95/yr, discounted 0.92/yr)." },
        wins: { type: "number", description: "Wins above replacement this season." },
        marketPreference: {
          type: "object",
          description: "Caller-asserted market preference — the library bundles no reporting and never asserts one. Preferred destination: +5% of gross value to surplus and x1.1 generation movability; avoided: -10% and x0.6 (discounted, never blocked; only a no-trade clause vetoes).",
          properties: {
            preferredTeamIds: { type: "array", items: { type: "string" } },
            avoidTeamIds: { type: "array", items: { type: "string" } },
          },
        },
        expectedNextContract: {
          type: "object",
          description: "Caller-asserted next contract after the current deal expires; multi-year surplus then prices those seasons at annualValue against decayed gross. Never asserted by the library.",
          properties: { annualValue: money, years: { type: "integer" } },
          required: ["annualValue", "years"],
        },
        note: { type: "string" },
      },
    },
    examples: [{ "scottie-barnes": { valueDollars: 60000000 }, "anthony-davis": { valueDollars: 55000000 } }],
  },
  availabilityDiscount: {
    description:
      "Availability discount on caller gross values from Player.health (0.10.0). Default on: questionable 5%, out scaled by reported return horizon (undated 35%, season-ending 75%), plus a history term for games-missed rate above a ~12/season baseline; combined cap 85%. Pass false when your gross values already price health (avoid double-counting), or an object to tune fractions. The salary-as-value fallback is NOT discounted unless applyToDefaultValuation is true (market salary already embeds availability); the default production model IS discounted (its gross is a healthy-role price).",
    anyOf: [
      { type: "boolean" },
      {
        type: "object",
        properties: {
          questionableFraction: { type: "number" },
          outFraction: { type: "number", description: "Undated out; dated returns scale by horizon instead." },
          seasonEndingFraction: { type: "number" },
          historyWeight: { type: "number" },
          maxFraction: { type: "number" },
          applyToDefaultValuation: { type: "boolean" },
        },
      },
    ],
  },
  ageCurve: {
    description:
      "Age-curve adjustment to future contract seasons from Player.fit.age (0.11.0): peak 27, +2%/yr pre-peak growth, -3.5%/yr post-peak decline, relative to current season (current gross never adjusted). Default ON for the default valuation only — salary-as-value future gross otherwise tracks salary exactly; production-model future gross is current gross age-scaled. Caller values are untouched unless applyToCallerValues is true (they usually already price age; both would double-count). Pass false to disable. No effect without modelled age + contract years beyond the current one.",
    anyOf: [
      { type: "boolean" },
      {
        type: "object",
        properties: {
          applyToCallerValues: { type: "boolean", description: "Also age-scale caller gross values' future seasons (replaces flat 0.95 decay). Default false." },
          disableForDefaultValuation: { type: "boolean" },
          peakAge: { type: "number" },
          growthPerYearBeforePeak: { type: "number" },
          declinePerYearAfterPeak: { type: "number" },
        },
      },
    ],
  },
  defaultSurplusModel: {
    type: "boolean",
    description:
      "Heuristic default surplus model (0.12.0) for players with no caller value: production-implied gross from fit facts (minutes x usage role load, efficiency-scaled) shrunk toward salary (0.65 bargain side, 0.35 overpay side — facts are offence/role only), plus a youth-potential premium decaying by age/role evidence/control years. Default true when fit facts are modelled; false restores salary-as-value (gross = salary). Caller values are never affected. See explain_rules valueModel.defaultSurplusConstants.",
  },
  dollarsPerWin: { ...money, description: "Dollars per win above replacement. Default $4,000,000 (labelled heuristic)." },
  expectedSlots: {
    type: "object",
    description: "Expected draft slot (1-60) by conveying team id for pick valuation. Omit for the labelled payroll-percentile proxy.",
    additionalProperties: { type: "integer" },
  },
} as const;

const completeOptionsSchema = {
  type: "object",
  properties: {
    maxResults: { type: "integer", description: "Max completions returned. Default 5.", examples: [5] },
    maxAdditionalPlayers: {
      type: "integer",
      description: "Max added player movements per completion. Default 5.",
      examples: [5],
    },
    allowFacilitatorTeams: {
      type: "array",
      items: { type: "string" },
      description:
        "Team ids present in the state that may join as facilitators, absorbing or sending salary. Teams already in the partial trade are always allowed. Omit for a strictly two-team completion.",
      examples: [["CAP"]],
    },
    protectedPlayerIds: {
      type: "array",
      items: { type: "string" },
      description: "Player ids the search must never suggest moving (your untouchables).",
    },
    allowPicks: {
      type: "boolean",
      description: "Also suggest pick additions: rescues Stepien-only partials with a held first into a stranded year, and adds single-pick variants of legal completions. Pick score: near first ~60 pts decaying by year, second ~15, conditional half. Default false.",
    },
    protectedPickIds: {
      type: "array",
      items: { type: "string" },
      description: "Pick ids the search must never suggest moving.",
    },
    maxAdditionalPicks: {
      type: "integer",
      description: "Max added pick movements per completion. Default 1, hard cap 2.",
    },
    allowDraftRights: {
      type: "boolean",
      description: "Also suggest draft-right throw-ins (zero-salary unsigned drafted players, 3 pts each) as variants of legal completions. Default false.",
    },
    protectedDraftRightIds: {
      type: "array",
      items: { type: "string" },
      description: "Draft-right ids the search must never suggest moving.",
    },
    maxAdditionalDraftRights: {
      type: "integer",
      description: "Max added draft-right movements per completion. Default 1, hard cap 2.",
    },
    maxSearchNodes: {
      type: "integer",
      description: "Validation budget; search stops and reports budgetExhausted rather than hang. Default 20000.",
    },
    ranking: {
      type: "string",
      enum: ["legal", "balanced", "value"],
      description:
        "Ranking mode. Default 'balanced': legality minimalism + 2 pts per $1M of surplus imbalance under the supplied values. 'value': 10 pts per $1M, fairness dominates. 'legal': minimalism only (pre-0.7 behaviour); value evaluations still attached.",
    },
    valueWeightPerMillion: {
      type: "number",
      description: "Override the ranking mode's imbalance weight (points per $1M).",
    },
    ...valuationSchema,
  },
} as const;

export const TOOLS = [
  {
    name: "validate_trade",
    description:
      "Validate an NBA trade against 2023 CBA rules, on the built-in 2026-27 league snapshot unless you pass your own state (call league_snapshot first for team payrolls, hard caps, and player ids — ids are slugified names like 'anthony-davis'): salary matching by apron tier, hard caps, aggregation ban/locks, cash limits, roster size, trade kickers, poison pill, Stepien rule, eligibility dates, no-trade clauses and destination restrictions, draft rights, sign-and-trade (incl. base-year compensation), two-way contracts, trade-deadline window, minimum exception, TPE absorption and TPE creation (per-team createdTradeExceptions with amount + one-year expiry). Returns structured violations with exact dollar shortfalls (how much more salary must move) plus human-readable explanation lines. Call explain_rules first if you need the season constants or matching bands; call demo_davis_trade to see the input/output shape on a real scenario.",
    inputSchema: {
      type: "object",
      properties: { state: leagueStateSchema, trade: tradeSchema },
      required: ["trade"],
    },
  },
  {
    name: "complete_trade",
    description:
      "Autocomplete a partial NBA trade into legal completions, on the built-in 2026-27 league snapshot unless you pass your own state (facilitator team ids in options refer to snapshot teams when state is omitted): fix some movements (e.g. 'Davis to Toronto') and the search adds player movements from the involved teams' rosters — plus optional facilitator teams — until validate_trade passes, guided by the structured violation shortfalls. Returns ranked completions, each with the full trade, its validation result, the added movements, and a transparent score breakdown (lower is better: 100 per added player, 1 per $1M of added salary moved, 25 per facilitator team, 5 per warning, 2 per roster-pressure spot). Ranking is legality minimalism plus value fairness: score = minimalism + weight x surplus imbalance in $M (options.ranking 'balanced' default at 2 pts/$1M, 'value' 10 pts/$1M, 'legal' minimalism only). Supply options.values (gross valueDollars or wins per player id) for real fairness — without them the labelled heuristic surplus default applies (production-implied gross shrunk toward salary + decaying youth premium; salary-as-value without fit facts), so a cornerstone-for-filler theft ranks as the theft it is; options.protectedPlayerIds encodes untouchables either way. Each completion carries its full value evaluation (per-team net surplus, line items). Recently-signed, no-trade-without-consent, protected, two-way, restricted-destination, and aggregation-locked-into-a-package players are never suggested, and frozen or protected picks are never suggested when allowPicks is on. Only player movements are added by default; set options.allowPicks to also suggest pick additions (Stepien rescue + single-pick variants, scored transparently). No cash is generated; created trade exceptions earn a capped score credit (0.2 pts per $1M, max 15). Set options.allowDraftRights to also suggest zero-salary draft-right throw-ins (3 pts each). If no completion exists within the bounds, completions is empty and failure.summary explains why (including whether the node budget cut the search short).",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        partial: partialTradeSchema,
        options: completeOptionsSchema,
      },
      required: ["partial"],
    },
  },
  {
    name: "evaluate_trade",
    description:
      "Grade a rumoured NBA trade: validate_trade legality plus surplus-value accounting per team. Supply options.values (playerId -> { valueDollars } gross value before salary, or { wins } wins above replacement) — caller values are primary because this package bundles statistics, not ratings; players without a value fall back to the labelled default heuristic surplus model (0.12.0: production-implied gross from minutes/usage/efficiency shrunk toward salary + decaying youth-potential premium; salary-as-value where fit facts are unmodelled) and the result flags it. Picks are valued on a published expected-surplus curve by expected slot (options.expectedSlots by conveying team, else a labelled payroll proxy), cash at face, draft rights decayed, created trade exceptions at 0.2 x face. Caller gross values and the default production model get an availability discount from Player.health by default (options.availabilityDiscount: false disables, object tunes; the salary-as-value fallback is not discounted). Future contract seasons are age-scaled from Player.fit.age for the default valuation (options.ageCurve; caller values only on opt-in, since they usually already price age). Each team also carries a descriptive fit summary (usage/minutes in-out, rotation position depth before/after) — facts, not a grade, not folded into surplus. Returns per-team surplus in/out/net with line items, imbalanceDollars (surplus transferred loser to winner; 0 is fair), and a fairness label (even/lean/lopsided/theft). Works on illegal trades too — 'illegal and lopsided' is a grade. Default state is the built-in 2026-27 snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        trade: tradeSchema,
        options: { type: "object", properties: { ...valuationSchema } },
      },
      required: ["trade"],
    },
  },
  {
    name: "league_snapshot",
    description:
      "Return the built-in 2026-27 league snapshot metadata (as-of dates, sources, coverage, accuracy tier, known gaps) plus the 30-team payroll table: Apron Team Salary, hard cap, roster count, room under each apron, held first-round pick years, and standings (record + conference rank as of Dec 24, 2026). validate_trade and complete_trade use this snapshot by default when state is omitted. Pass includeRosters: true for player lists (how you learn player ids) and includePicks: true for draft-pick holdings 2027-2033 with protections/swaps/frozen flags (how you learn pick ids), includeDraftRights: true for unsigned draft rights and two-way players. Both are large; prefer teamIds to fetch only the teams in your trade.",
    inputSchema: {
      type: "object",
      properties: {
        includeRosters: { type: "boolean", description: "Include player lists. Default false." },
        includePicks: { type: "boolean", description: "Include draft-pick holdings per team. Default false." },
        includeDraftRights: { type: "boolean", description: "Include unsigned draft rights and two-way players per team. Default false." },
        teamIds: {
          type: "array",
          items: { type: "string" },
          description: "Only return these teams (e.g. ['TOR','WAS']). Default: all 30.",
        },
      },
    },
  },
  {
    name: "explain_rules",
    description:
      "Return the built-in 2026-27 season constants (cap, tax, aprons, matching cushion, cash limit) and a summary of the salary-matching bands and other rules validate_trade enforces, so you can reason about a construction before validating it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "demo_davis_trade",
    description:
      "No-input demo: validates the December 2026 Anthony Davis scenario on the built-in Toronto/Washington fixture — an illegal two-team package (Poeltl + Barrett for Davis) and a legal three-team construction. Use it to learn the exact input and output shapes before building your own state.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "replay_validation",
    description:
      "Credibility check: 18 real completed NBA trades (Luka/AD, Butler five-team, Bane, Durant core, Kawhi's Sept 2026 Toronto return, Davis to Washington, sign-and-trades, TPE/MLE/room-exception absorptions, cash and minimum deals) reconstructed from public sources and run through validate_trade. Returns the table — date, teams, engine verdict, accuracy tier, notes — plus summary, engine bugs replay caught and fixed, and known disagreements. 17 of 18 replay legal; the one disagreement is a documented data gap (unmodelled incentives), asserted exactly in tests so new disagreements cannot hide inside it. Accuracy is partial throughout: terms/salaries sourced exact, pre-trade apron payroll derived. Call this when deciding how much to trust a validate_trade verdict.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "generate_trades",
    description:
      "Most-likely-trades generation: unprompted, ranked, engine-legal trade packages for a focus team and/or player, on the built-in 2026-27 snapshot unless you pass your own state. Pass options.focusTeamId ('TOR') for the team feed — acquire a seller-fit partner's movable high-salary player, or sell a movable mid-size contract to a buyer-fit partner — and/or options.focusPlayerId ('anthony-davis') for packages moving that player (with a different focusTeamId, acquiring him there). Transparent heuristics from cap-sheet, contract, health, fit and standings signals (apron pressure, salary-band and contract-length movability, restriction-expiry wave, roster salary shape, pick and trade-exception inventory, unmodelled payroll gap; basketball fit: headline usage vs destination top-two usage concentration, minutes/position role realism, age vs team direction from standings) — not ML, not reporting, not a probability; output metadata carries the disclaimer, signals used, and missing signals (relationships, ownership appetite, private medicals, composite ratings deliberately not bundled; fit facts for 416 of 436 players and standings for all 30 teams as of Dec 24, 2026; contract years for 433 of 436 — expiring deals move more, signed extensions discount movability, extension-eligible uncertainty is flagged; reported health status for 97 players suppresses movability — questionable x0.85, out scaled by return horizon down to x0.05, season-ending x0.02, focus player exempt — and long-term-out players are never suggested as filler). Every package is completed through the same search as complete_trade, validates legal, and carries its value-fairness evaluation; plausibility score 0-100 = 0.28 fairness + 0.23 pressure fit + 0.13 headline movability + 0.18 basketball fit (0.4 usage overlap + 0.3 minutes/role + 0.3 age window, neutral 0.5 sub-scores without data) + 0.08 lineup fit (0.18.0: best-five role coverage delta, complementarity vs remaining roster, minutes unlocks, versatility credit; lineup-need seeds surface role-filling headlines like Scoot Henderson to Toronto) + 0.10 simplicity, breakdown shown, with plain-language rationale lines generated from signal facts. Rationale (0.19.0) is problem-solved-per-team: structured problemSolved per deal naming the problem each side solves, whose game the usage redistribution maximizes (remaining highest-usage star named, e.g. Kawhi/Barnes), direction-aware framing (rebuild possession absorption vs star maximization), a dollarized problem ledger per team (problems created with replacement-cost ranges from exception-scale anchors, net ledger in dollars), and an honest why-not; labelled heuristic over snapshot facts. Blocked-player minutes arbitrage (0.20.0): acquiring a blocked headline (starter production behind an expensive non-star blocker) or moving a blocker who frees a blocked teammate earns a capped plausibility nudge; rationale names it. Each team's top two salaries are protected from filler suggestions (focus player excepted) unless options.protectStars is false — and since 0.12.0 so are cornerstones (age <=23 starter-minutes/usage profile, or modelled default surplus >= $25M) and team scoring leaders (17+ ppg unless expiring / age 32+ / rebuilding), who are also discounted as headlines (cornerstone x0.25, leader x0.5): a rookie-scale cornerstone or a leading scorer is never suggested as salary filler. Supply options.values for real fairness ranking; otherwise the labelled heuristic surplus default applies. At most two packages per headline player and per partner team. Consolidation seeds (0.13.0, options.consolidation default true): in the focus-team feed and when the focus player is on the focus team, expiring/mid-size salary is seeded as ballast plus held first(s) spaced for Stepien and/or a young rotation player, aimed at seller/rebuild teams' best movable star-tier players (cornerstone/scoring-leader/young-rebuild protections apply to targets); pick count is sized to the modelled gross-value gap with at least one first when held, packages are labelled kind=consolidation with a consolidation anatomy block, and diagnostics count consolidation seeds/completions. The realistic path for an expiring contract with no straight-swap market (Barrett). Salary-dump seeds (0.14.0, options.salaryDump default true): negative-surplus multi-year contracts (current-season surplus <= -$5M and total <= -$10M, $10-40M, age 26+, protected classes excluded) seeded with pick compensation sized to max(current-season shortfall, 35% of total shortfall), Stepien-safe subsets, into partners with cap room or a trade exception covering the salary; labelled kind=salary-dump with anatomy and diagnostics counts. Three-team facilitator deals (0.21.0, options.threeTeam default true): when a two-team seed fails legality (roster spots, matching, apron/hard-cap) or its price is blocked (lean fairness, roster pressure), a bounded pool of facilitator teams (cap room/trade exception/open spots, rebuild-leaning) absorbs a rerouted contract for second-round compensation sized to a sane facilitator net surplus; labelled kind=three-team with facilitator anatomy (facilitator, absorbed players, compensation picks, trigger, net surplus), dollarized Solved/Creates/Net ledger for all three teams, diagnostics count attempts/completions and name the candidate pool. Proactive facilitator deals never surface lopsided/theft when two-team alternatives exist. Archetypes (0.15.0): headline carries a labelled heuristic archetype from fit facts (primary creator / secondary scorer / 3&D wing proxy / efficient big / young cornerstone etc., defence unmodelled) and plausibility is multiplied by an archetype similarity factor — replicating an outgoing player's archetype without a clear efficiency/age upgrade (Ingram for Barrett) is penalized x0.82 same position group; archetype change is not; salary dumps exempt. Node-budgeted (options.maxSearchNodes, default 25000); diagnostics report seeds tried and whether the budget cut exploration.",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        options: {
          type: "object",
          properties: {
            focusTeamId: { type: "string", description: "Focus team id, e.g. 'TOR'.", examples: ["TOR"] },
            focusPlayerId: { type: "string", description: "Focus player id, e.g. 'anthony-davis'. Alone: packages moving him to best-fit partners. With a different focusTeamId: acquiring him there.", examples: ["anthony-davis"] },
            maxResults: { type: "integer", description: "Max generated trades returned. Default 5.", examples: [5] },
            protectedPlayerIds: {
              type: "array",
              items: { type: "string" },
              description: "Player ids never suggested moving (in addition to star protection).",
            },
            protectStars: {
              type: "boolean",
              description: "Protect each team's top two salaries from filler/seed suggestions, focus player excepted. Default true.",
            },
            maxSearchNodes: {
              type: "integer",
              description: "Total completion-search validation budget across seeds, tried best-first. Default 25000.",
            },
            absorption: {
              type: "boolean",
              description: "Absorption route (0.25.0): contract absorbed whole into cap room / a named traded player exception, compensation picks priced from modelled surplus either direction, labelled kind=absorption. Default true.",
            },
            signAndTrade: {
              type: "boolean",
              description: "Sign-and-trade route (0.26.0): expiring/pending-FA candidate re-signed next summer and traded immediately on a projected next-season state, labelled kind=sign-and-trade. Default true.",
            },
            salaryDump: {
              type: "boolean",
              description: "Salary-dump seeds (0.14.0): attach pick(s) to escape a negative-surplus multi-year contract into cap-room/trade-exception absorption, labelled kind=salary-dump. Default true.",
            },
            threeTeam: {
              type: "boolean",
              description: "Three-team facilitator route (0.21.0): when a two-team seed fails legality or its price is blocked, a facilitator team absorbs a contract for second-round compensation, labelled kind=three-team. Default true.",
            },
            consolidation: {
              type: "boolean",
              description: "Consolidation seeds (0.13.0): expiring/mid-size salary as ballast plus held first(s) and/or a young player aimed at seller/rebuild teams' best movable players, labelled kind=consolidation. Applies to the focus-team feed and when the focus player is on the focus team (he is the ballast). Default true.",
            },
            ...valuationSchema,
          },
        },
      },
      required: ["options"],
    },
  },
  {
    name: "max_incoming_salary",
    description:
      "Quick check without a full trade: given a team's Apron Team Salary (payrollBefore) and the salary it sends out (outgoingSalary), return the maximum incoming salary the matching rules allow, with the tier reasoning. Note hard caps and aggregation rules can still block a deal under this ceiling — validate_trade is the authority.",
    inputSchema: {
      type: "object",
      properties: {
        payrollBefore: { ...money, description: "Team Apron Team Salary before the trade." },
        outgoingSalary: { ...money, description: "Total salary the team sends out." },
        constants: seasonConstantsSchema,
      },
      required: ["payrollBefore", "outgoingSalary"],
    },
  },
  {
    name: "lineup_fit",
    description:
      "Lineup-fit layer (0.18.0): role-slot coverage of each involved team's best five before vs after a trade — primary/secondary creator, spacer, connector, rim protector, switchable big, 3&D wing, point-of-attack defence (spacer/POA are labelled proxies; defence and shot location unmodelled) — plus complementarity measured against the REMAINING roster (not the outgoing player), redundancy against who's staying, minutes-unlock bonuses when a young prospect enters the best five, and explicit versatility credit for multi-role players (Barnes shape: connector + secondary creator + switchable big + point-of-attack). Returns best five before/after with per-player credible roles, coverage delta, and explainable detail lines. Labelled heuristic over fit facts (Dec 24, 2026 snapshot), valuation signal not a CBA rule. Also embedded in evaluate_trade output and generate_trades plausibility (0.08 weight). Blocked-player signal (0.20.0) rides along: per involved team, flagged blocked players (starter per-minute production suppressed by an expensive non-star blocker — salary politics; Battle behind Barrett, CMB behind Poeltl, Scoot in Portland's guard logjam) and the trade's minutes-arbitrage read (acquired blocked = starter production at bench price; moving a blocker frees the blocked teammate). Production-only, defence unmodelled. Default state is the built-in 2026-27 snapshot.",
    inputSchema: {
      type: "object",
      properties: { state: leagueStateSchema, trade: tradeSchema },
      required: ["trade"],
    },
  },
  {
    name: "check_signing",
    description:
      "Free-agent signing check (not a trade): can a team sign a player on a given date, and from what date does it fit? On the built-in 2026-27 snapshot unless you pass your own state. Pass options.teamId ('TOR') plus minimum: true for a one-year veteran-minimum signing (cap charge is the two-year minimum figure $2,449,421, prorated by days remaining in the regular season, via the Minimum Player Salary Exception), or salary (annual dollars), and/or a declared exception {kind: non-taxpayer-mle|taxpayer-mle|room|bae, amount} which triggers its hard cap (first apron; taxpayer-mle second). Checks roster spot (15 max), hard-cap room with exact shortfall, apron status before/after, route (cap-room / minimum-exception / declared exception), prorated cap hit and payroll after. When a hard cap blocks the signing, earliestFitDate gives the first date the prorated hit fits under it. Optional waivedPlayerSalary applies the buyout-market restriction (above-first-apron teams cannot sign a player waived this season whose prior salary exceeded the non-taxpayer MLE; threshold approximate, overridable). Worked example: Toronto signing DeMar DeRozan at the veteran minimum on 2026-12-30 is illegal — $963,598 of hard-cap room vs a ~$1.45M prorated hit, earliest fit early Feb 2027. Waive-to-sign path (0.24.0): options.waivePlayerId waives a roster player first — waiving non-guaranteed Trayce Jackson-Davis before Jan 7, 2027 makes the DeRozan minimum fit immediately. Snapshot payrolls are Dec 6, 2026-sourced with verified transactions applied Dec 31; outputs are labelled approximate.",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        options: {
          type: "object",
          properties: {
            teamId: { type: "string", description: "Team id, e.g. 'TOR'.", examples: ["TOR"] },
            date: { type: "string", description: "ISO signing date. Default: state/snapshot date.", examples: ["2026-12-30"] },
            salary: { ...money, description: "Annual salary. Required unless minimum is true." },
            minimum: { type: "boolean", description: "One-year veteran-minimum signing via the minimum exception." },
            exception: {
              type: "object",
              properties: {
                kind: { type: "string", enum: ["non-taxpayer-mle", "taxpayer-mle", "room", "bae"] },
                amount: { ...money, description: "Exception amount remaining." },
              },
              required: ["kind", "amount"],
            },
            waivedPlayerSalary: { ...money, description: "Prior salary if waived this season (buyout-market apron check)." },
            waivePlayerId: { type: "string", description: "Waive-to-sign (0.24.0): waive this roster player on the signing date first; dead money + freed spot applied before checks. E.g. 'trayce-jackson-davis' before 2027-01-07." },
          },
          required: ["teamId"],
        },
      },
      required: ["options"],
    },
  },
  {
    name: "cap_sheet",
    description:
      "Future-year cap-sheet view (0.22.0): committed base salaries, player count, expirings (who + $), option years (team/player/ETO, counted as committed and listed separately), roster spots to fill with minimum-fill floor cost, and cap/tax/first-apron/second-apron headroom by season under two labelled threshold-growth scenarios (flat and +5%/yr — only the current season's thresholds are announced; neither scenario is a forecast). Committed money excludes unlikely bonuses and dead money, so future Apron Team Salary runs higher (Art. VII \u00a72(e)(1)(i)); current-season unmodelledPayroll gap is reported. The tool for next-summer arguments: Toronto 2027-28 is $190.1M committed for 10 players against a $209.0M flat first apron before Battle's extension. evaluate_trade also carries capSheetDelta: the future-year committed/headroom change a trade creates per team. Default state is the built-in 2026-27 snapshot.",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        teamId: { type: "string", description: "Team id, e.g. 'TOR'.", examples: ["TOR"] },
        options: {
          type: "object",
          properties: {
            seasons: { type: "integer", description: "Seasons including current. Default 4." },
          },
        },
      },
      required: ["teamId"],
    },
  },
  {
    name: "waive_savings",
    description:
      "Waive savings + guarantee dates (0.24.0): what waiving a player on a date actually saves — dead money (greater of salary earned to date and partial-guarantee protection, if the 48-hour waiver period clears before the Jan 10, 2027 league guarantee date; full salary on/after it), cap/hard-cap room created, roster spot, stretch eligibility (Art. VII \u00a77(d)(6): in-season expiring deals cannot stretch). Guarantee structure is in the snapshot: 13 non-guaranteed + 10 partially guaranteed until Jan 10, 2027 (waive-by Jan 7), everyone else fully guaranteed for 2026/27 (Hoops Rumors Dec 31, 2026 list; Trayce Jackson-Davis modelled non-guaranteed from Spotrac-derived contract notes against that list — conflict labelled in league_snapshot metadata). Omit playerId to list a team's upcoming guarantee-date levers with savings. Worked example: Toronto waiving Jackson-Davis ($2,406,205, non-guaranteed) on 2026-12-31 leaves ~$1.01M dead money, saves ~$1.40M, hard-cap room $963,598 \u2192 ~$2.36M — enough for DeRozan's prorated minimum via check_signing waivePlayerId. Not modelled: setoff, buyout negotiation, waiver claims.",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        teamId: { type: "string", description: "Team id, e.g. 'TOR'.", examples: ["TOR"] },
        playerId: { type: "string", description: "Player id, e.g. 'trayce-jackson-davis'. Omit for the team's guarantee levers.", examples: ["trayce-jackson-davis"] },
        date: { type: "string", description: "ISO waiver-request date. Default: state/snapshot date.", examples: ["2026-12-31"] },
      },
      required: ["teamId"],
    },
  },
  {
    name: "absorption_options",
    description:
      "TPE / cap-space absorption (0.25.0): who can absorb a contract whole, no matching salary back. Pass playerId for every team that can take that contract into cap room or a single traded player exception right now (Art. VII \u00a76(j); amount + $250k buffer below the first apron, prior-season exceptions unusable above it, none above the second apron, exceptions cannot stack on one player), each confirmed legal by validate_trade with sender/absorber payrolls after, waivers needed for roster room, exception amount/expiry/origin, and pick compensation priced at 60% of modelled surplus (negative surplus: sender attaches picks; positive: absorber buys the asset). Worked example: RJ Barrett ($29.6M expiring) fits exactly one exception league-wide \u2014 Charlotte's $40,770,520 LaMelo Ball TPE expiring 2027-07-12; Toronto payroll falls to $174.8M and creates a $29.6M exception, Charlotte waives one for roster room. Pass teamId instead for that team's absorption inventory: cap room plus every exception with amount, expiry, origin, days to expiry, usable capacity and use-it-or-lose-it flag (most snapshot exceptions expire around the Feb 11, 2027 deadline). Snapshot: 67 exceptions, Dec 6 cap-sheet inventory plus derived December-trade exceptions (NOP, DEN), Davis-trade exceptions pending with the trade. generate_trades also seeds kind=absorption deals both directions (options.absorption).",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        playerId: { type: "string", description: "Player id, e.g. 'rj-barrett'. Returns absorbing teams.", examples: ["rj-barrett"] },
        teamId: { type: "string", description: "Team id, e.g. 'TOR'. Returns absorption inventory when playerId omitted.", examples: ["TOR"] },
      },
    },
  },
  {
    name: "sign_and_trade_options",
    description:
      "Sign-and-trade generation (0.26.0): July shapes for an expiring/pending-FA player re-signed by his own team and traded immediately (Art. VII \u00a76(k): 3-4 seasons, first year guaranteed, raises capped at 5% even with Bird rights, receiver hard-capped at the first apron, sender above the second apron cannot take salary back, >20% raise triggers base-year compensation). Evaluated on a PROJECTED next-season state (labelled +5% constants scenario, expiring contracts off the books, committed-salary payroll floors) — a shape-finder for the offseason, not a deadline deal. Next-contract estimate is a labelled heuristic from modelled gross value. Returns every destination that finishes at/below the projected first apron, confirmed legal on the projected state, with return shapes: picks/created swap-or-protected rights (0.26.0 pick currency, slot-distribution priced) and/or one contract back, plus the trade exception the sender creates. Worked example: RJ Barrett re-signs ~4yr/$98.7M from ~$23.0M (below his $29.6M expiring salary, no BYC) — Toronto recovers a defensive wing/seconds/exception shape instead of losing him for nothing or attaching a first to dump him. generate_trades also seeds kind=sign-and-trade (options.signAndTrade).",
    inputSchema: {
      type: "object",
      properties: {
        state: leagueStateSchema,
        playerId: { type: "string", description: "Player id, e.g. 'rj-barrett'.", examples: ["rj-barrett"] },
      },
      required: ["playerId"],
    },
  },
];

function result(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function explainRules() {
  const c = SEASON_2026_27;
  return {
    constants: c,
    matchingBands: [
      `Resulting payroll at/below the cap (${fmt(c.salaryCap)}): absorb into cap room + ${fmt(c.matchingBuffer)}.`,
      `Over the cap, resulting payroll below the first apron (${fmt(c.firstApron)}): expanded matching — max incoming is the greater of (lesser of 200% of outgoing + ${fmt(c.matchingBuffer)} and outgoing + ${fmt(c.matchingCushion)} cushion) and 125% of outgoing + ${fmt(c.matchingBuffer)}. Expanded matching cannot itself push a team over the first apron.`,
      `Resulting payroll above the first apron: strict 100% of outgoing, no buffer.`,
      `Above the second apron (${fmt(c.secondApron)}): 100% matching, no aggregation of multiple outgoing salaries, no sending cash.`,
    ],
    otherRules: [
      "Existing first/second-apron hard caps are enforced with exact shortfalls; warnings flag hard caps a trade itself triggers (expanded exception -> first apron; aggregation or sending cash -> second apron).",
      `Cash sent per season is capped at ${fmt(c.cashLimit)} (2026-27).`,
      `Roster: ${c.maxRoster} standard contracts max in-season (violation), below ${c.minRoster} is a warning; offseason/preseason rosters may carry 21 and the minimum does not bind. side.waivedCount models players waived to make room.`,
      "Trade kickers inflate the receiver's incoming figure; poison-pill contracts count at the remaining-years average for the receiver.",
      "Stepien rule: a trade may not leave a team without a held first-round pick in consecutive future drafts. Swap rights held outright count (the holder drafts someone that year); conditional firsts do not (they may not convey). In the June window after the regular season, the imminent draft is current, not future, so its first can move alongside the next alternating firsts (Bane deal, replay-validated). Pick ownership is checked (cannot trade a pick you do not hold), and frozen second-apron picks cannot be traded; a team finishing above the second apron also cannot trade its seven-years-out first.",
      "Recently-signed players are ineligible until their tradeEligibleDate; recently-acquired salaries cannot be aggregated until aggregationLockedUntil; no-trade clauses need consent.",
      "Minimum contracts are exempt from matching; declared exceptions absorb incoming salary — TPEs at amount + $250k (no buffer above the first apron; prior-season TPEs unusable above the first apron; no TPE usable above the second apron), and since the 2023 CBA the MLE/room/BAE at exact amount (kind field: non-taxpayer-mle/room/bae use hard-caps at the first apron, taxpayer-mle at the second). Expired exceptions rejected. Call replay_validation for the 18-real-trade credibility table.",
      "Trade exception creation: sending out more matching salary than taken back creates a traded player exception for the difference, expiring one year after the trade, reported per team as createdTradeExceptions. It absorbs up to amount + $250k later, subject to the apron restrictions above. Teams finishing at/below the cap create none.",
      "Draft rights (unsigned drafted players) are zero-salary throw-ins: ownership checked, no roster or matching effect. Destination restrictions (restrictedDestinations) bar a player from specific teams, e.g. a matched offer sheet bars the tendering team for one year.",
      "Pick swaps/protections as currency (0.26.0): PickMovement.createdRight grants a new swap right or protected first on the grantor's own future pick. Stepien: a granted swap leaves the grantor holding a first that year (less favourable of the two); a protected conveyance commits the grantor's held first and is conditional for the receiver. Priced from slot distributions (standings expected slot, conveyance probability, rollover residual — labelled heuristics), attached as compensation denominations in absorption/sign-and-trade generation.",
      "Sign-and-trade (Trade.signAndTrades): 3-4 seasons, first year fully guaranteed, player on the sender's roster at the previous season's end, completed before the regular season. The receiver must finish at or below the first apron and is hard-capped there; a sender finishing above the second apron cannot take back salary (taking back salary otherwise hard-caps the sender at the second apron). A >20% raise triggers base-year compensation: sender counts the greater of previous salary and 50% of new, receiver counts full. The acquired player cannot be re-traded until the later of Jan 15 and three months, nor aggregated before then (warning).",
      "Two-way contracts count $0 for matching and payroll, create no trade exception, and occupy two-way slots (max 3) separate from the 15-man standard roster.",
      `Trade window: in-season trades close at the deadline (${c.tradeDeadline}); a date after it through the regular-season end (${c.regularSeasonEnd}) is a violation. After the season, trading reopens under offseason next-season-salary rules (warning, not modelled).`,
    ],
    dataNotes: [
      "Default data is the built-in 2026-27 snapshot (league_snapshot tool: provenance, payroll table, rosters). Pass your own state to override; TeamState.payroll is Apron Team Salary and carries the full team figure.",
      "All money is whole dollars. Multi-team trades need playerDestinations; two-team trades infer destinations.",
      "Pick holdings in the snapshot are RealGM future-drafts data (held + conditional counts per team/year/round, 2027-2033) with source descriptions; complex conditional-conveyance chains (rollovers, least/most-favourable webs) are described, not executed — see league_snapshot metadata for the accuracy tier.",
      "Snapshot draft rights are the Basketball-Reference active stash list (49 rights, 20 teams); historical/retired rights are omitted by that source. Two-way players are itemised by name from the Dec 6 cap sheets.",
      "Snapshot health (0.10.0): current reported status for 97 of 436 players as of Dec 24, 2026 (ESPN/CBS injury lists via FantasyEdge, cross-checked; day-to-day = questionable, out-for-season = season-ending; return dates are reported estimates/earliest dates) plus 3-season games-missed history for the top 100 salaries (Basketball-Reference games played; missed = 82 - played, any reason). No health entry = unknown, never asserted healthy. See league_snapshot metadata coverage.health.",
      "Snapshot fit + standings (0.11.0): position/age/games/minutes/usage/points/true-shooting for 416 of 436 players (Basketball-Reference per-game/advanced tables through Dec 24, 2026; gaps are players with no stat row, named in metadata — e.g. Jimmy Butler, Kristaps Porzingis) and record + conference rank for all 30 teams (Basketball-Reference standings, Dec 24, 2026). Statistics, not ratings: no composite player value is bundled. Karl-Anthony Towns' Dec 24 extension is not in the snapshot (contract tables predate it); the weekly refresh picks it up.",
      "Guarantees/waivers (0.24.0): Jan 10, 2027 league guarantee date (Exhibit A \u00b616(a)(iii)), waive-by Jan 7 (48-hour waiver period, By-Laws \u00a7\u00a75.03-5.04); dead money = greater of earned-to-date and partial protection before the date, full salary after (Art. VII \u00a74(a)(1)(i)); stretch Art. VII \u00a77(d)(6) — in-season expiring deals cannot stretch. waive_savings tool + check_signing waivePlayerId path. Snapshot: 13 non-guaranteed + 10 partially guaranteed (Hoops Rumors Dec 31, 2026; TJD conflict labelled), rest fully guaranteed 2026/27, future-season guarantee unknown.",
      "Prototype, not legal or cap advice. Deferred: executable pick-conveyance chains, buyout/setoff dead-money changes, moratorium mechanics.",
    ],
    valueModel: {
      constants: VALUE_MODEL_CONSTANTS,
      availabilityDiscountConstants: AVAILABILITY_DISCOUNT_CONSTANTS,
      ageCurveConstants: AGE_CURVE_CONSTANTS,
      defaultSurplusConstants: DEFAULT_SURPLUS_CONSTANTS,
      pickValueCurve: PICK_VALUE_CURVE,
      summary: [
        "Surplus = gross value - salary obligation. Caller values are primary: options.values { playerId: { valueDollars } } gross before salary, or { wins } converted at dollarsPerWin (default $4,000,000, labelled heuristic).",
        "Default fallback (0.12.0) is a labelled heuristic surplus model over fit facts when modelled: production gross = $24M x roleLoad^1.6 x efficiencyFactor, roleLoad = (mpg/36) x (usage/20), efficiency from TS% vs 57.5% league mean; efficiency asymmetric since 0.12.1 (linear above 57.5% TS, compounding quadratic below it, so volume does not flatter an inefficient scorer) and gross scaled by history availability (expected play rate vs ~85% baseline, capped at 1, floored 0.65, neutral without history); gross shrunk toward salary (0.65 when production exceeds salary — rookie-scale/minimum/stale-extension prices are censored, not values — 0.35 when it falls short, because the facts are offence/role only and salary carries defensive/scarcity information). Plus a youth-potential premium (max $18M x age factor decaying 19->25 x role-evidence factor x control-years factor x efficiency): a 19-year-old starter on a 4-year rookie deal earns ~$15M, a 23-year-old at 15 mpg on an expiring rookie deal ~$0.1M — priced as what he is now. Without fit facts (or options.defaultSurplusModel=false) the default is salary-as-value: gross = salary, surplus ~0 except contract structure. Results flag defaultValuedPlayerIds and each line item says which default priced it. Real fairness ranking still needs caller values; this is a heuristic over facts, not a composite rating.",
        "Multi-year surplus (0.9.0): when Player.contract is modelled (snapshot: 433 of 436 players), surplus sums over remaining contract years — future gross (caller value decayed 0.95/yr; salary-as-value default tracks each season's salary, production-model default holds current gross age-scaled) minus future salaries, discounted 0.92/yr, plus option control/risk. evaluate_trade reports years control in/out/net per team. Caller-asserted options.values[].expectedNextContract prices seasons past expiry at the asserted annual value, and marketPreference adjusts surplus toward preferred (+5% of gross) / avoided (-10%) destinations. The library never asserts a preference or next contract itself.",
        "Pick value: two-exponential expected-surplus curve by expected slot (38M*exp(-0.16*(slot-1)) + 14M*exp(-0.045*(slot-1)); #1 ~$52M, #14 ~$12.5M, #30 ~$4.2M), shape after Pelton's ESPN draft value chart and WARP expectation curves, dollar scale a labelled 2026-27 heuristic. Discounted 0.92 per draft beyond the next; top-N protection, conditional (x0.5) and swap (x0.25-0.45) adjustments applied. Slot from options.expectedSlots or a payroll-percentile proxy (weak, labelled).",
        "Cash at face; draft rights 0.25 x curve at original slot decaying 0.85/year; created trade exceptions 0.2 x face.",
        "Imbalance = half the sum of |net surplus| per team. Fairness bands: even <=$2M, lean <=$8M, lopsided <=$20M, theft above. evaluate_trade grades any trade; complete_trade ranking modes: legal (minimalism only), balanced (default, +2 pts per $1M imbalance), value (+10 pts per $1M).",
        "Availability discount (0.10.0): caller gross values are discounted by expected missed-time fraction from Player.health — questionable 5%; out with a reported return date scales with days-to-return over a 170-day season (clamped 3%-55%), undated out 35%, season-ending 75%; plus a history term (games-missed rate over the last 3 seasons above a ~12/season baseline, half weight, max 25%); status and history combine multiplicatively, cap 85%. Future contract seasons take the history term only. Tune or disable via options.availabilityDiscount (false when your values already price health). The salary-as-value fallback is not discounted unless applyToDefaultValuation: true — market salary already embeds availability. The default production model is discounted: its gross is a healthy-role price.",
        "Age curve (0.11.0): future contract seasons' gross is scaled relative to the current season by age — peak 27, +2%/yr pre-peak growth, -3.5%/yr post-peak decline, capped x0.55-1.25 (AGE_CURVE_CONSTANTS). Applied to the default valuation by default (salary-as-value future gross otherwise tracks salary exactly, pricing a 37-year-old's fourth season like his first; production-model future gross is current gross age-scaled); caller values only with options.ageCurve.applyToCallerValues, since they usually already price age and both would double-count. Current-season gross is never adjusted. Each PlayerValue carries its ageCurve breakdown.",
        "Fit summary (0.11.0): evaluate_trade teams carry descriptive fit accounting — usage/minutes in-out-net and rotation position depth (15+ mpg) before/after from Player.fit facts. Not a grade, not folded into surplus; unknown fit is listed, never zeroed.",
        "Limits: no team-direction/window weighting in surplus itself (a contender and a rebuilder value the same win differently — encode that in your values; generation's age-window fit is the direction-aware layer), facilitator compensation is captured as imbalance but the search does not generate it.",
      ],
    },
    completionSearch:
      "complete_trade autocompletes a partial trade by adding player movements from involved teams (plus options.allowFacilitatorTeams), guided by violation shortfalls, ranked by minimalism (100/added player, 1 per $1M salary moved, 25/facilitator team, 5/warning, 2/roster-pressure spot) plus weighted surplus imbalance (ranking balanced default 2 pts per $1M, value 10, legal 0; lower is better). It never suggests protected, recently-signed, no-trade-without-consent, or aggregation-locked-into-a-package players, and generates no cash/TPEs. With options.allowPicks, a bounded final stage also suggests pick additions: a held first into a Stepien-stranded year rescues an otherwise-legal partial, and single-pick variants of legal completions rank as alternatives. Draft-right throw-ins (allowDraftRights) cost 3 pts each; created trade exceptions earn a capped credit (0.2 pts per $1M created, max 15). Pick points: next-draft first 60, -5 per year out (floor 25); second 15, -1.5/year (floor 5); conditional rights half; top-10-or-lighter protection 30% less. Bounded by maxAdditionalPlayers (default 5), maxAdditionalPicks (default 1) and maxSearchNodes (default 20000 validations); diagnostics say whether the bounded space was exhausted.",
    generation: {
      weights: GENERATION_WEIGHTS,
      fitComponentWeights: FIT_COMPONENT_WEIGHTS,
      fitConstants: FIT_CONSTANTS,
      consolidationConstants: CONSOLIDATION_CONSTANTS,
      salaryDumpConstants: SALARY_DUMP_CONSTANTS,
      archetypeConstants: ARCHETYPE_CONSTANTS,
      lineupConstants: LINEUP_CONSTANTS,
      movabilityHealthFactors: MOVABILITY_HEALTH_FACTORS,
      movabilityCommonSenseFactors: MOVABILITY_COMMON_SENSE_FACTORS,
      summary: [
        "generate_trades proposes unprompted packages for a focus team and/or player. Transparent heuristics over cap-sheet, contract, health, fit and standings signals, not ML, not reporting, not a probability.",
        "Team signals: apron pressure ((payroll-cap)/(secondApron-cap) clamped, tight-hard-cap bump), buyer score (held firsts + absorption capacity + winning-record factor), seller score (pressure + top-two salary concentration + unmodelled payroll gap + pick poverty + losing-record factor), facilitator score (cap room / largest trade exception + open roster spots, discounted above the first apron), restriction-expiry wave (eligibility dates within 45 days), roster salary-tier shape, standings/direction (contender >=.58 win%, playoff >=.50, play-in >=.38, else rebuild; directionScore blends win% 0.7 + payroll pressure 0.3), fit signals (position/rotation counts, top usage concentration over 5+ game players, rotation average age).",
        "Headline movability: salary band (peak $15-40M; max salaries and minimums move less), discounted for top-two-salary star status, trade kickers, poison pills, aggregation locks; zero when ineligible or no-trade. Contract length: expiring x1.15, signed extension x0.7 (future seasons) / x0.85 (started), extension-eligible x1.05; caller-asserted market preference toward the destination: preferred x1.1, avoided x0.6.",
        "Seeds: acquire a seller-fit partner's top movable high-salary players, sell the focus team's movable mid-size contracts to buyer-fit partners, move the focus player, or consolidate (0.13.0): expiring/mid-size ballast + held first(s) spaced >=2 years for Stepien + optional young rotation player (least modelled surplus first; the focus team's best young rotation player is protected from completion filler) aimed at seller/rebuild/play-in partners' best movable star-tier targets (salary >= $25M and >=1.1x ballast; cornerstone/scoring-leader/young-rebuild protections apply). Pick count sized to the modelled gross-value gap, at least one first when held, max 3. Labelled kind=consolidation with ballast/young/pick anatomy; rationale states expiring-ballast facts, pick inventory and dated direction as an assumption. options.consolidation=false disables. Salary-dump seeds (0.14.0): negative-surplus multi-year contract (current-season <= -$5M, total <= -$10M, $10-40M, age 26+ unless expiring, cornerstone/scoring-leader/young-rebuild/top-two protected) + pick compensation (least-value Stepien-safe subset covering max(current shortfall, 35% of total shortfall), max 3 picks) into cap-room or trade-exception absorption only; labelled kind=salary-dump, rationale states surplus facts and that total-surplus fairness reads worse because escaping future years is the point. options.salaryDump=false disables. Each seed runs through complete_trade so every generated package is engine-legal with a fairness evaluation. Three-team facilitator route (0.21.0, options.threeTeam default true): when a two-team seed fails legality (roster spots, matching, apron/hard-cap) or its price is blocked (lean fairness, roster pressure), explicit construction reroutes a non-headline contract to a facilitator from a bounded pre-filtered pool (cap room/trade exception/open spots, rebuild-leaning, apron-discounted; FACILITATOR_CONSTANTS), who sends a smaller/expiring contract back or absorbs outright, paid second-round compensation until its modelled net surplus is sane (floor enforced); roster-overflow shapes get pair reroutes. Labelled kind=three-team with facilitator anatomy and a dollarized ledger for all three teams; proactive deals never surface lopsided/theft when two-team alternatives exist; attempts capped at 8 per feed, one per headline, diagnosed.",
        "Plausibility 0-100 = 0.28 fairness (1/(1+imbalance/$12M)) + 0.23 pressure fit + 0.13 movability + 0.18 basketball fit + 0.08 lineup fit (0.18.0) + 0.10 simplicity. Fit = 0.4 usage overlap (headline usage + destination top-two usage; free up to 72 combined points, then -1/40 per point; role-player usage under 18% barely binds) + 0.3 minutes/role (starter-minutes headline into entrenched same-position rotation minutes is crowded, into a thin position is an opening) + 0.3 age window (headline age vs direction ideal centre: contender 29, playoff 28, play-in 27, rebuild 24). Neutral 0.5 sub-scores where fit facts are unmodelled. Breakdown + fact lines on every package. At most two packages per headline player and per partner team. Star protection: top two salaries per team are never filler (focus player excepted) unless protectStars=false. Common-sense protection (0.12.0): cornerstones (age <=23, 26+ mpg, 22%+ usage, or modelled default surplus >= $25M) and scoring leaders (17+ ppg, 10+ games, unless expiring / age 32+ / rebuilding) are likewise never filler and are discounted as headlines (x0.25 / x0.5) — the Barrett-for-Boozer+Jerome feed failure this fixes. Young-rebuild protection (0.12.2): age <25, salary <= $10M, 2+ years control on a rebuilding team (win% < 0.38) are likewise never filler and x0.5 as headlines — a losing team does not waste cheap youth as ballast. Diagnostics list protectedCornerstoneIds, protectedScoringLeaderIds and protectedYoungRebuildIds; teamSignals fitSignals carries scoringLeader, cornerstonePlayerIds and youngRebuildProtectedIds. Duplicate constructions collapse canonically (canonicalTradeKey); player-identical pick/cash variants collapse to the highest plausibility.",
        "Archetypes (0.15.0): every player is classified from fit facts into a labelled heuristic archetype (young cornerstone/prospect, primary creator, secondary scorer, bench scorer, 3&D wing proxy, low-usage efficient big, low-usage rotation, rotation/end-of-bench tiers, unmodelled without fit facts) plus expiring-ballast and salary-tier-mismatch tags; headline.archetype and league_snapshot rosters carry it with evidence and confidence. Defence/shot-location/playmaking are unmodelled — 3&D is a usage/minutes/efficiency proxy and stretch-big is not distinguished from rim-runner. Plausibility is multiplied by an archetype similarity factor computed from the completed trade: headline replicating an outgoing player's archetype at real usage without a clear upgrade (TS gap >= 3pts, or 3+ years younger / 5+ ppg at no efficiency loss) costs x0.82 same position group, x0.93 across groups (Ingram-for-Barrett: same secondary-scorer wing, older, no more efficient — the replica trade); duplicating the destination's remaining top-usage archetype costs x0.92; an archetype change (Hunter for Barrett) costs nothing; salary dumps are exempt. archetypeFactor + archetypeDetail on every package; constants in generation.archetypeConstants.",
        "Health (0.10.0): headline movability is suppressed by reported status — questionable x0.85; out returning within 21 days x0.7, within 45 days x0.35, later/undated x0.05; season-ending x0.02. The focus player is exempt (explicit ask overrides suppression, rationale says so). Long-term-out and season-ending players are never suggested as filler and a season-ending top salary is not seeded as an acquisition headline. Team signals report health counts and salary currently out; rationale lines cite status, injury, since/expected-return and games missed last 3 seasons with the as-of date.",
        "Lineup fit (0.18.0): role-slot coverage of the best five before/after (needs: 1 primary creator, 1 secondary, 2 spacers, 1 connector, 1 rim protector, 1 switchable big, 1 3&D wing, 1 point-of-attack defender; strength-weighted with diminishing returns), complementarity vs the remaining roster (guard-primary-creator gap counts: creation only from forwards means a drive-first guard fills a real slot and efficient guards re-slot off the ball), redundancy vs who's staying, minutes-unlock bonus when a young prospect enters the best five after a blocker moves, and explicit versatility credit per extra credible role (Barnes: 5 roles). Lineup-need seeds in the focus feed surface role-filling headlines from non-seller partners with expiring ballast seeded outgoing. Spacer = efficiency proxy, point-of-attack = minutes/role proxy; defence/shot location unmodelled. Constants in generation.lineupConstants; standalone lineup_fit tool; embedded in evaluate_trade.",
        "Problem-solved rationale (0.19.0): every generated deal and evaluate_trade result carries structured per-team rationale — problem solved, maximizes (remaining highest-usage star named, sample stated), minutes-weighted possession share in/out, headline usage/TS, spacer coverage delta, control years, picks — a problem ledger of created problems dollarized by replacement cost (PROBLEM_VALUE_ANCHORS: MLE ~$14M, taxpayer MLE ~$6M, BAE ~$5M, minimum ~$2-3M, creator hole $22-30M, re-sign risk as share of expiring salary; ranges, correlated problems deduped) with net ledger dollars per team, plus an honest why-not (rental, timeline mismatch, coverage drop, fairness). Direction-aware: rebuild + high-usage expiring = possession absorption/flip; star team + low-usage spacer = usage-for-fit star maximization; creator-slot fill names the guard re-slot. Labelled heuristic, no invented stats.",
        "Missing signals, by data absence or design: relationships (agent overlap, former teammates, coach/GM patterns), ownership tax appetite beyond hard caps, private medicals beyond the reported return estimate, composite ratings (deliberately not bundled — supply caller values; the default surplus model is an offence/role-facts heuristic, no defence/spacing/scheme), lineup-level fit beyond role coverage (scheme/secondary positions/real spacing gravity), current status for players absent from the Dec 24 injury lists (unknown, not healthy), and market preference / next-contract expectations unless the caller asserts them. Rationale lines state signal facts only (including contract length, extension, eligibility, health and fit flags); no rumours or invented intent.",
      ],
    },
  };
}

function demoDavisTrade() {
  const state = torontoWashingtonFixture();
  const illegalTrade: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  };
  const legalTrade: Trade = {
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["jakob-poeltl", "rj-barrett", "immanuel-quickley"],
        outgoingPickIds: ["tor-2028-1st", "tor-2030-1st"],
      },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis", "was-filler"] },
      { teamId: "CAP", outgoingPlayerIds: ["cap-filler"] },
    ],
    playerDestinations: {
      "anthony-davis": "TOR",
      "jakob-poeltl": "WAS",
      "rj-barrett": "WAS",
      "immanuel-quickley": "CAP",
      "was-filler": "CAP",
      "cap-filler": "TOR",
    },
    pickDestinations: { "tor-2028-1st": "WAS", "tor-2030-1st": "WAS" },
  };
  // Illustrative caller values (gross $): Barnes well above salary, Davis
  // below his. Labelled illustrative — not a rating system.
  const illustrativeValues = {
    "anthony-davis": { valueDollars: 55_000_000 },
    "scottie-barnes": { valueDollars: 60_000_000 },
    "kawhi-leonard": { valueDollars: 45_000_000 },
    "immanuel-quickley": { valueDollars: 30_000_000 },
    "rj-barrett": { valueDollars: 27_000_000 },
    "jakob-poeltl": { valueDollars: 18_000_000 },
  };
  const partial: Trade = {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: [] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
    playerDestinations: { "anthony-davis": "TOR" },
  };
  const topCompletion = (ranking: "legal" | "balanced") =>
    completeTrade(state, partial, {
      allowFacilitatorTeams: ["CAP"],
      maxResults: 3,
      values: illustrativeValues,
      ranking,
    }).completions.map((c) => ({
      score: c.score,
      addedMovements: c.addedMovements,
      imbalanceDollars: c.value.imbalanceDollars,
      fairness: c.value.fairness,
    }));
  return {
    note: "December 2026 fixture, approximate public cap-sheet figures; CAP facilitator and filler contracts are synthetic. Toronto is hard-capped at the first apron with $963,598 of room, which is why the two-team package fails and reported constructions needed three teams. Value section uses labelled illustrative caller values (Barnes $60M gross on $41.75M salary, Davis $55M on $58.46M): the Poeltl+Barnes completion is a $26M-imbalance theft and drops out of the balanced top three, while Quickley+Barrett wins.",
    state,
    illegalTwoTeam: { trade: illegalTrade, result: validateTrade(state, illegalTrade) },
    legalThreeTeam: { trade: legalTrade, result: validateTrade(state, legalTrade) },
    value: {
      illustrativeValues,
      illegalTwoTeam: evaluateTrade(state, illegalTrade, { values: illustrativeValues }),
      legalThreeTeam: evaluateTrade(state, legalTrade, { values: illustrativeValues }),
      completionRankingLegal: topCompletion("legal"),
      completionRankingBalanced: topCompletion("balanced"),
    },
  };
}

function fullState(state?: Partial<LeagueState>): LeagueState {
  if (!state || !state.teams) {
    const snapshot = leagueSnapshot2026_27();
    if (state?.date) snapshot.date = state.date;
    if (state?.constants) snapshot.constants = state.constants as SeasonConstants;
    return snapshot;
  }
  return {
    constants: (state.constants as SeasonConstants | undefined) ?? SEASON_2026_27,
    date: state.date ?? new Date().toISOString().slice(0, 10),
    teams: state.teams,
  };
}

function leagueSnapshot(args?: { includeRosters?: boolean; includePicks?: boolean; includeDraftRights?: boolean; teamIds?: string[] }) {
  const c = SEASON_2026_27;
  const state = leagueSnapshot2026_27();
  const wanted = args?.teamIds?.length ? new Set(args.teamIds) : null;
  const teams = state.teams
    .filter((t) => !wanted || wanted.has(t.id))
    .map((t) => ({
      teamId: t.id,
      name: t.name,
      payroll: t.payroll,
      hardCap: t.hardCap,
      rosterCount: t.rosterCount,
      roomUnderFirstApron: c.firstApron - t.payroll,
      roomUnderSecondApron: c.secondApron - t.payroll,
      apronTier:
        t.payroll > c.secondApron
          ? "above second apron"
          : t.payroll > c.firstApron
            ? "above first apron"
            : t.payroll > c.luxuryTax
              ? "taxpayer"
              : t.payroll > c.salaryCap
                ? "over cap"
                : "under cap",
      heldFirstRoundYears: [
        ...new Set(
          (t.picks ?? []).filter((p) => p.round === 1 && !p.conditional).map((p) => p.year),
        ),
      ].sort((a, b) => a - b),
      ...(args?.includeRosters
        ? {
            players: t.players.map((p) => ({ ...p, archetype: classifyArchetype(p) })),
            tradeExceptions: t.tradeExceptions ?? [],
          }
        : {}),
      ...(args?.includePicks ? { picks: t.picks ?? [] } : {}),
      ...(t.standings ? { standings: t.standings } : {}),
      draftRightsCount: (t.draftRights ?? []).length,
      twoWayCount: t.twoWayCount ?? (t.twoWayPlayers ?? []).length,
      ...(args?.includeDraftRights
        ? { draftRights: t.draftRights ?? [], twoWayPlayers: t.twoWayPlayers ?? [] }
        : {}),
    }));
  return { meta: LEAGUE_2026_27_SNAPSHOT_META, constants: c, teams };
}


/** Dispatch one tools/call. Shared by stdio and HTTP transports. */
export function callTool(name: string, args: Record<string, unknown> | undefined): ToolResult {
  try {
    switch (name) {
      case "validate_trade": {
        const { state, trade } = args as { state?: Partial<LeagueState>; trade: Trade };
        return result(validateTrade(fullState(state), trade));
      }
      case "complete_trade": {
        const { state, partial, options } = args as {
          state?: Partial<LeagueState>;
          partial: Trade;
          options?: CompleteTradeOptions;
        };
        return result(completeTrade(fullState(state), partial, options ?? {}));
      }
      case "evaluate_trade": {
        const { state, trade, options } = args as {
          state?: Partial<LeagueState>;
          trade: Trade;
          options?: ValuationOptions;
        };
        return result(evaluateTrade(fullState(state), trade, options ?? {}));
      }
      case "generate_trades": {
        const { state, options } = args as {
          state?: Partial<LeagueState>;
          options: GenerateTradesOptions;
        };
        return result(generateTrades(fullState(state), options ?? {}));
      }
      case "league_snapshot":
        return result(leagueSnapshot(args as { includeRosters?: boolean; includePicks?: boolean; includeDraftRights?: boolean; teamIds?: string[] }));
      case "explain_rules":
        return result(explainRules());
      case "demo_davis_trade":
        return result(demoDavisTrade());
      case "replay_validation":
        return result({ summary: REPLAY_SUMMARY, trades: REPLAY_VALIDATION });
      case "max_incoming_salary": {
        const { payrollBefore, outgoingSalary, constants } = args as {
          payrollBefore: number;
          outgoingSalary: number;
          constants?: SeasonConstants;
        };
        const c = constants ?? SEASON_2026_27;
        const max = maxIncomingSalary(c, payrollBefore, outgoingSalary);
        const tier =
          payrollBefore - outgoingSalary + max <= c.salaryCap + c.matchingBuffer
            ? "cap-room absorption"
            : max > outgoingSalary
              ? "expanded matching below the first apron"
              : "strict 100% matching above the first apron";
        return result({
          maxIncomingSalary: max,
          payrollBefore,
          outgoingSalary,
          resultingPayrollAtMax: payrollBefore - outgoingSalary + max,
          tier,
          note: "Ceiling only: hard caps, aggregation rules, roster size and cash limits can still block a deal. Use validate_trade for the verdict.",
        });
      }
      case "lineup_fit": {
        const { state, trade } = args as { state?: Partial<LeagueState>; trade: Trade };
        const full = fullState(state);
        const teamIds = trade.sides.map((x) => x.teamId);
        return result({
          ...lineupFit(full, trade),
          blocked: trade.sides.map((side) => ({
            teamId: side.teamId,
            flaggedBlocked: blockedPlayers(full, side.teamId),
            tradeSignal: blockedTradeSignal(
              full,
              side.teamId,
              trade.sides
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
                ),
              side.outgoingPlayerIds,
            ),
          })),
        });
      }
      case "cap_sheet": {
        const { state, teamId, options } = args as {
          state?: Partial<LeagueState>;
          teamId: string;
          options?: CapSheetOptions;
        };
        return result(capSheet(fullState(state), teamId, options ?? {}));
      }
      case "waive_savings": {
        const { state, teamId, playerId, date } = args as {
          state?: Partial<LeagueState>;
          teamId: string;
          playerId?: string;
          date?: string;
        };
        const full = fullState(state);
        return result(
          playerId
            ? waiveSavings(full, teamId, playerId, date)
            : { teamId, date: date ?? full.date, levers: guaranteeLevers(full, teamId, date) },
        );
      }
      case "absorption_options": {
        const { state, playerId, teamId } = args as {
          state?: Partial<LeagueState>;
          playerId?: string;
          teamId?: string;
        };
        const full = fullState(state);
        if (playerId) {
          return result({ playerId, date: full.date, options: absorptionOptions(full, playerId) });
        }
        if (teamId) {
          return result({ teamId, date: full.date, inventory: teamAbsorptionInventory(full, teamId) });
        }
        throw new Error("absorption_options needs playerId or teamId.");
      }
      case "sign_and_trade_options": {
        const { state, playerId } = args as {
          state?: Partial<LeagueState>;
          playerId: string;
        };
        const full = fullState(state);
        const player = full.teams
          .flatMap((t) => t.players)
          .find((p) => p.id === playerId);
        if (!player) throw new Error(`Unknown player "${playerId}" in league state.`);
        return result({
          playerId,
          date: full.date,
          eligible: signAndTradeEligible(player),
          estimate: estimateNextContract(full, playerId),
          options: signAndTradeOptions(full, playerId),
        });
      }
      case "check_signing": {
        const { state, options } = args as {
          state?: Partial<LeagueState>;
          options: SigningOptions;
        };
        return result(checkSigning(fullState(state), options));
      }
      default:
        return {
          content: [{ type: "text" as const, text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  } catch (error) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error in ${name}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
}
