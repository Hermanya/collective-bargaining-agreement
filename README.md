# collective-bargaining-agreement

Headless NBA CBA trade-validation, trade-completion, value-model and
most-likely-trades generation library with basketball-fit scoring and an
MCP server for AI agents.
Pure TypeScript, deterministic, no network. The core library is
zero-dependency; only the MCP entry imports the SDK.

The point is structured violations, not booleans. Every failure is
`{ rule, teamId, detail, shortfall }` — "Toronto is hard-capped at the first
apron; resulting payroll exceeds it by $4,276,897" — because that shortfall
number is what autocomplete and good UI are built on.

```ts
import { validateTrade, SEASON_2026_27 } from "collective-bargaining-agreement";

const result = validateTrade(
  { constants: SEASON_2026_27, date: "2026-12-24", teams: [/* your data */] },
  { sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
  ]},
);
result.legal;        // false
result.violations;   // [{ rule: "hard-cap", teamId: "TOR", shortfall: 4276897, ... }, ...]
result.explanation;  // human-readable lines, generated from the same objects
```

## Completion search (autocomplete)

`completeTrade(state, partial, options)` takes a partial trade — some
movements fixed, e.g. "Davis to Toronto" — and returns ranked legal
completions. This is the autocomplete API the structured violations exist
for: the search is guided by the dollar shortfalls.

```ts
import { completeTrade, torontoWashingtonFixture } from "collective-bargaining-agreement";

const { completions, diagnostics, failure } = completeTrade(
  torontoWashingtonFixture(),
  {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: [] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
    playerDestinations: { "anthony-davis": "TOR" },
  },
  { allowFacilitatorTeams: ["CAP"], protectedPlayerIds: ["scottie-barnes"], maxResults: 5 },
);
completions[0].addedMovements; // [{ playerId, fromTeamId, toTeamId, salary }, ...]
completions[0].trade;          // full trade, feed back into validateTrade
completions[0].score;          // lower is better, breakdown included
```

Options: `maxResults` (default 5), `maxAdditionalPlayers` (default 5),
`allowFacilitatorTeams` (team ids in the state that may join to absorb or
send salary; teams in the partial are always allowed),
`protectedPlayerIds` (never suggested — your untouchables),
`maxSearchNodes` (validation budget, default 20000), `allowPicks`
(default false; see below) with `protectedPickIds` and
`maxAdditionalPicks` (default 1, hard cap 2), and `allowDraftRights`
(default false) with `protectedDraftRightIds` and
`maxAdditionalDraftRights` (default 1, hard cap 2) for zero-salary
draft-right throw-in variants of legal completions (3 points each —
cheaper than a second-round pick, which is exactly why real deals use
them as sweeteners).

How it searches: iterative deepening over the number of added players.
Only a team with a current fixable violation (salary-matching, hard-cap,
roster-size, aggregation-ban, cash-ban) is asked to send an added player —
receiving a player never fixes a modelled violation, since incoming salary
only raises payroll, matching load, and roster count — and candidates are
ordered by closeness to that team's shortfall. Protected, recently-signed,
no-trade-without-consent, restricted-destination, two-way (they fix no
modelled violation), and aggregation-locked-into-a-package players are
never suggested. Ordering is fully deterministic.

Scoring combines legality minimalism with value fairness (see "Value
model" below): `score = minimalism + weight × surplus imbalance in $M`.
The minimalism component (weights exported as `COMPLETION_SCORE_WEIGHTS`,
breakdown on every completion): 100 per added player, 1 per $1M of added
salary moved, 25 per facilitator team, 5 per validation warning, 2 per
roster-pressure spot (roster at/near the maximum after the trade), 3 per
draft-right throw-in, minus a capped credit for trade exceptions the
completion creates (0.2 points per $1M created, max 15). Ranking modes
(`options.ranking`, weights exported as `VALUE_RANKING_WEIGHTS`):
`"balanced"` (default, 2 points per $1M of imbalance — a $50M theft costs
one added player), `"value"` (10 points per $1M, fairness dominates), and
`"legal"` (minimalism only, the pre-0.7 behaviour exactly).
`options.valueWeightPerMillion` overrides the weight. Lower is better.
Every completion carries its full value evaluation (`completion.value`)
and the value component in `scoreBreakdown.value`.

With `allowPicks: true`, a bounded final stage also suggests pick
additions. Picks never fix salary or roster violations, so they are not
part of the player search; instead the stage (a) rescues a partial whose
only remaining violation is Stepien by adding a held first-round pick into
a stranded year — the case players alone cannot close — and (b) adds
single-pick variants of legal completions as ranked alternatives. Pick
cost (`pickScorePoints`, exported): next-draft first 60 points, −5 per
year out (floor 25); second 15, −1.5/year (floor 5); conditional rights
half; a top-10-or-lighter protection 30% less. Nearer and earlier-round
picks cost more, transparently; it is a ranking heuristic, not a pick
value model (it ignores whose pick it is). Frozen and protected picks are
never suggested.

Limits, honestly:

- Only player movements are added by default (picks only with
  `allowPicks`, draft rights only with `allowDraftRights`, as above). No
  cash is generated and existing trade exceptions are never spent by the
  search (created ones earn the score credit above),
  fixed movements are never rerouted, and a partial trade with violations
  additions cannot fix (eligibility dates, no-trade clauses, cash limit,
  aggregation locks) returns empty with the reason in `failure.summary` —
  as does an impossible partial, with the closest attempt's violations
  attached.
- Branching is roughly (eligible players on violating teams × allowed
  destinations) per added player, so full 15-man rosters with several
  facilitators can blow past the node budget at depth 4–5. The search then
  stops and says so (`diagnostics.budgetExhausted: true`,
  `exhaustedSearch: false`) instead of hanging or claiming impossibility.
  It also stops once it holds a few dozen completions to rank rather than
  enumerating a whole depth (`exhaustedSearch: false` again). Protecting
  stars and limiting facilitators prunes the space hard. On the fixture
  the Davis partial completes in ~50 validations; a synthetic full-roster
  stress case with two facilitators finishes in well under the budget.
- Completions are legal under the modelled rules, which is not the same as
  plausible. With caller values supplied, balanced/value ranking demotes
  star-for-filler thefts; without them the labelled heuristic surplus
  default (0.12.0, below) applies, so a cornerstone-for-filler theft
  ranks as the theft it is. `protectedPlayerIds` encodes untouchables
  either way.
- Value ranking ranks among the minimal-addition completions the search
  collects; a fairer construction needing more added players is not
  explored once minimal legal completions exist.

## Value model (surplus fairness)

`evaluateTrade(state, trade, options)` grades any trade — legal or not —
by surplus exchange, and the same accounting ranks completions. It is
transparent and inspectable: every constant is published
(`VALUE_MODEL_CONSTANTS`, `PICK_VALUE_CURVE`) and every evaluation carries
per-team line items. There is no composite performance rating in this
package; it does not pretend to know who is good. Bundled statistics are
facts — fit accounting, age scaling, and (0.12.0) a labelled heuristic
default surplus model over role facts, not a composite rating.

```ts
import { evaluateTrade, torontoWashingtonFixture } from "collective-bargaining-agreement";

const evaluation = evaluateTrade(torontoWashingtonFixture(), trade, {
  values: {
    "scottie-barnes": { valueDollars: 60_000_000 },  // gross, before salary
    "anthony-davis": { wins: 13.75 },               // or wins above replacement
  },
});
evaluation.legal;             // CBA verdict, as validateTrade
evaluation.teams;             // surplusIn / surplusOut / netSurplus + line items
evaluation.imbalanceDollars;  // surplus transferred loser -> winner; 0 is fair
evaluation.fairness.label;    // "even" | "lean" | "lopsided" | "theft"
```

- **Caller values are primary.** `values` maps player id to gross
  current-season value: `{ valueDollars }` before subtracting salary, or
  `{ wins }` (wins above replacement, converted at `dollarsPerWin`,
  default $4,000,000 — a labelled heuristic anchor for the 2026-27 cap
  era, in line with public $/win conversions such as Pelton's
  WARP-to-dollars net-value work). Surplus = gross − salary obligation
  (receiver's figure, kicker/poison-pill included), plus option
  control/risk at 5% of option salary when contract years are modelled.
- **Multi-year surplus (0.9.0).** When `Player.contract` is modelled —
  the snapshot carries it for 433 of 436 players — surplus sums over the
  remaining contract years: each future season's gross (caller value
  decayed 0.95/yr unless age-curve opt-in; the default gross starts from
  that season's salary and is age-scaled when age is modelled) minus
  that season's salary, discounted
  0.92/yr, plus option control/risk. `evaluateTrade` reports years
  control in/out/net per team (`controlYearsIn/Out`,
  `netControlYears`). Two caller assertions extend it, and the library
  never makes either itself — no reporting is bundled:
  `values[id].expectedNextContract { annualValue, years }` prices the
  seasons past expiry at the asserted annual value against decayed gross,
  and `values[id].marketPreference { preferredTeamIds, avoidTeamIds }`
  adjusts surplus toward preferred (+5% of gross) and avoided (−10%)
  destinations. A preference is not a veto; only a no-trade clause
  blocks a destination.
- **Availability discount (0.10.0).** Caller gross values are discounted
  by an expected missed-time fraction from `Player.health`: questionable
  5%; out with a reported return date scales with days-to-return over a
  170-day season (clamped 3–55%), undated out 35%, season-ending 75%;
  plus a history term — games-missed rate over the last three completed
  seasons above a ~12/season baseline, half weight, max 25%. Status and
  history combine multiplicatively, capped at 85%; future contract
  seasons take the history term only. Constants are exported as
  `AVAILABILITY_DISCOUNT_CONSTANTS`, the per-player derivation as
  `availabilityDiscount(player, options)`, and each `PlayerValue` carries
  its `availability` breakdown. Tune or disable via
  `options.availabilityDiscount` (an object of fractions, or `false` when
  your gross values already price health — otherwise you double-count).
  The default production model is discounted by the current-status
  fraction only (its gross is a healthy-role price; season-to-date role
  already reflects past absence). The salary-as-value fallback is
  **not** discounted unless `applyToDefaultValuation: true`: market
  salary already embeds availability.
- **Age curve (0.11.0).** When `Player.fit.age` is modelled, future
  contract seasons' gross is scaled relative to the current season:
  peak age 27, +2%/yr pre-peak growth, −3.5%/yr post-peak decline,
  relative factor capped ×0.55–1.25 (`AGE_CURVE_CONSTANTS`,
  `ageCurveRelativeFactor`). It applies to the default valuation by
  default — otherwise a 37-year-old's fourth season is priced like
  his first — while caller values are untouched unless
  `options.ageCurve.applyToCallerValues` is set, because caller gross
  values usually already price age and applying both double-counts.
  `options.ageCurve: false` disables it; an object tunes peak/rates.
  Current-season gross is never adjusted. Each `PlayerValue` carries an
  `ageCurve` breakdown.
- **Fit summary (0.11.0).** Each evaluated team carries descriptive
  `fit` accounting from `Player.fit`: usage and minutes in/out/net,
  rotation position depth (15+ mpg) before/after, and players whose fit
  is unknown. It is not a grade and is not folded into surplus.
- **Default fallback is labelled — heuristic surplus model (0.12.0).**
  Pure salary-as-value called RJ Barrett for Cameron Boozer + Ty Jerome
  "even" (Dec 24, 2026): rookie-scale, minimum and stale-extension
  prices are censored, not values. So a player with no caller value but
  modelled fit facts (minutes/usage, 5+ games) is priced by a published
  heuristic (`DEFAULT_SURPLUS_CONSTANTS`, `defaultSurplusProfile`):
  production gross = $24M × roleLoad^1.6 × efficiencyFactor, where
  roleLoad = (mpg/36) × (usage/20) and efficiency scales TS% against
  the 57.5% league mean; gross is shrunk toward salary — ×0.65 of the
  gap when production exceeds salary (bargain detection), ×0.35 when it
  falls short (the facts are offence/role only — no defence, spacing
  gravity or scheme value — so salary keeps more of the say on the
  downside). Efficiency is asymmetric (0.12.1): above the 57.5% TS
  mean the factor is linear, below it inefficiency compounds
  (quadratic term) — volume no longer flatters the inefficient
  scorer. And when games-missed history is modelled, gross scales
  by expected play rate vs the ~85% baseline (capped at 1, floored
  at 0.65; no history is neutral, never a healthy bonus). RJ Barrett
  (33.2 mpg, 26.6% usage, 52.1% TS, 73 games missed over three
  seasons, $29.6M expiring) prices at ~$23.2M gross, not his salary.
  Plus a **youth-potential premium** (max $18M × age factor
  decaying 19→25 × role-evidence factor × control-years factor ×
  efficiency): Boozer (19, 29.7 mpg, 25% usage, 4 years control) earns
  ~$14.6M of premium and ~$38.5M total modelled surplus; Gradey Dick
  (23, 15 mpg, expiring rookie deal) earns ~$0.14M and prices below his
  salary (gross ~$6.3M vs $7.13M) — potential decays with age, bench
  role and shrinking control, so he is priced as what he is now.
  Barrett-for-Boozer+Jerome now grades **theft** (imbalance ~$73M).
  Without fit facts — or with `options.defaultSurplusModel: false` —
  the default is the old salary-as-value (gross = salary, surplus ~0
  before contract structure). Every line item says which default priced
  it (`source: "default-production" | "default-salary"`); results name
  the fallback players (`valuation.defaultValuedPlayerIds`,
  `usedDefaultValuation`). Caller values are never overridden, and real
  ranking still needs them: bring your own ratings (EPM, DARKO, your
  model) converted to dollars or wins — that conversion is yours to
  defend, the accounting is ours. The heuristic is a common-sense floor,
  not a rating.
- **Pick value** is an expected-surplus curve by expected slot:
  `38M·exp(−0.16·(slot−1)) + 14M·exp(−0.045·(slot−1))` — #1 ≈ $52M,
  #14 ≈ $12.5M, #30 ≈ $4.2M, #60 ≈ $1M, monotone decreasing. The shape
  follows public draft-value research (Kevin Pelton's ESPN draft value
  chart; wins-above-replacement expectation curves over the rookie
  contract, e.g. Kram/The Ringer 2021); the dollar scale is a labelled
  2026-27 heuristic with rookie-scale salary already netted out, not a
  fitted estimate. Adjustments: ×0.92 per draft beyond the next, top-N
  protection cuts the valuable tail, conditional rights ×0.5, swap rights
  ×0.25–0.45. Expected slot comes from `options.expectedSlots` by
  conveying team, else a labelled payroll-percentile proxy (weak —
  payroll is not standing).
- **Other assets**: cash at face (multi-team cash splits evenly; no
  destination is modelled), draft rights at 0.25 × curve value at the
  original slot decaying 0.85/year since the draft, created trade
  exceptions at 0.2 × face (an option, often expiring unused).
- **Imbalance** is half the sum of |net surplus| over teams. Fairness
  bands: even ≤ $2M, lean ≤ $8M, lopsided ≤ $20M, theft above.

Worked example (illustrative values, labelled as such — Barnes $60M gross
on a $41.75M salary, Davis $55M on $58.46M): the Poeltl+Barnes Davis
completion evaluates to a $26.2M imbalance, label **theft**, Toronto net
−$21.8M; under balanced ranking it drops out of the top three and the
Quickley+Barrett construction (imbalance $6.5M, lean) wins. Under
`"legal"` ranking the value evaluation is attached but does not move the
order. The illegal two-team package grades lean ($2.3M imbalance) — it
was never unfair, it was illegal; the legal three-team construction
grades lean the other way ($7.9M, Washington gains, the facilitator
absorbs negative surplus uncompensated, which the imbalance surfaces
rather than hides).

Limits, honestly: surplus itself has no team-direction or window
weighting — a contender and a rebuilder value the same win differently,
encode that in your values (generation's age-window fit is the
direction-aware layer); facilitator compensation shows up as imbalance
but the search does not generate it.

## Most-likely-trades generation

`generateTrades(state, options)` is the unprompted feed: given a focus
team and/or player, it proposes ranked, engine-legal packages nobody asked
for — the fan's "most likely trades involving my team", as an agent tool.

```ts
import { generateTrades, leagueSnapshot2026_27 } from "collective-bargaining-agreement";

const feed = generateTrades(leagueSnapshot2026_27(), { focusTeamId: "TOR", maxResults: 5 });
// feed.trades[0].headline        // { playerName, fromTeamId, toTeamId, salary, movability }
// feed.trades[0].plausibility    // { score, components, weights }
// feed.trades[0].rationale       // plain-language lines from signal facts
// feed.diagnostics.disclaimer    // heuristic plausibility, not reporting
```

Transparent heuristics, labelled as such — no ML, no fake probabilities.
There is no transaction-history training set in this package. Generation
uses cap-sheet, contract-length, reported-health, basketball-fit and
standings signals, each documented in the output
(`diagnostics.signalsUsed` / `missingSignals`):

- **Apron/tax pressure** — payroll vs cap/tax/aprons, hard-cap room.
- **Salary-band matchability** — mid-size contracts ($15–40M) move most;
  max salaries and minimums less. Headline movability discounts top-two
  star status, trade kickers, poison pills, aggregation locks, and is zero
  when ineligible or no-trade.
- **Contract length (0.9.0)** — expiring deals (1 year remaining) are
  deadline currency, movability ×1.15; a signed extension is a commitment
  signal the other way, ×0.7 while its seasons are still future (×0.85
  once started) — this is what drops Jakob Poeltl, extended through
  2029-30, down Toronto's feed; extension-eligible with the decision
  outstanding is flagged in the rationale as uncertainty (×1.05), never
  as a prediction. Caller-asserted market preference moves movability
  toward preferred (×1.1) and avoided (×0.6) destinations. Factors are
  exported as `MOVABILITY_CONTRACT_FACTORS`; per-team contract signals
  (expiring list, extension-signed, extension-eligible) ride on
  `teamSignals().contractSignals`.
- **Reported health (0.10.0)** — headline movability is suppressed by
  reported status: questionable ×0.85; out returning within 21 days
  ×0.7, within 45 days ×0.35, later or undated ×0.05; season-ending
  ×0.02 (factors exported as `MOVABILITY_HEALTH_FACTORS`). The horizon
  scaling is deliberate: a player reported back in two days is not
  untradeable at a February deadline, while a season-ending injury is
  near-zero unless he is the explicit focus player (focus movability
  floors at 0.3, rationale says so). Long-term-out and season-ending
  players are never suggested as filler salary, and a season-ending top
  salary is not seeded as an acquisition headline. Rationale lines cite
  status, injury, since/expected-return, and games missed over the last
  three seasons with the as-of date; per-team health signals (counts,
  salary currently out) ride on `teamSignals().healthSignals`. Effect on
  Toronto's feed: Jakob Poeltl (reported out, right oblique strain,
  expected back Dec 26) drops from #5 (80.2, movability 0.63) to #8
  (76.5, movability 0.441) for Memphis, and his Boston sell falls out of
  the top 10; the Quickley/Barrett headliners above him are unchanged.
  Scottie Barnes and Kawhi Leonard stay star-protected out of the team
  feed — their health shows in focus-player mode (Barnes movability
  0.68 → 0.476; Kawhi floored at 0.3) and in the availability discount
  under caller values.
- **Restriction expiry** — trade-eligibility dates, including the Jan 15
  wave.
- **Basketball fit (0.11.0)** — the headline player's destination fit,
  weighted 0.4 usage overlap + 0.3 minutes/role + 0.3 age window
  (`FIT_COMPONENT_WEIGHTS`, constants in `FIT_CONSTANTS`, breakdown and
  fact lines on every package; neutral 0.5 sub-scores where facts are
  unmodelled). Usage overlap adds the headline's usage rate to the
  destination's top-two usage (players with 5+ games, so a two-game
  spike is not a possession structure): free up to 72 combined points,
  then −1/40 per point; role-player usage under 18% barely binds.
  Minutes/role compares a starter-minutes headline (28+ mpg) with the
  destination's same-position rotation minutes — entrenched starter plus
  backups crowd him, a thin position is an opening, and a bench-minutes
  player scores best into a thin position. Age window compares headline
  age with the destination direction's ideal centre (contender 29,
  playoff 28, play-in 27, rebuild 24). Position counts and rotation
  position counts ride on `teamSignals().fitSignals`.
- **Standings and direction (0.11.0)** — record + conference rank refine
  the buyer/seller archetypes (buyer: 0.4 pick inventory + 0.4 absorption
  + 0.2 winning-record factor; seller: 0.35 pressure + 0.25 top-two
  concentration + 0.1 unmodelled gap + 0.1 pick poverty + 0.2
  losing-record factor; neutral 0.5 factors without standings) and set
  direction by win percentage: contender ≥.58, playoff ≥.50, play-in
  ≥.38, otherwise rebuild. `directionScore` blends win percentage (0.7)
  with payroll pressure (0.3).
- **Roster salary-tier shape** and top-two salary concentration, alongside
  the position shape above.
- **Pick inventory** (held firsts; pick-rich teams score as buyers) and
  **trade-exception inventory** (absorption capacity; facilitator score).
- **Unmodelled payroll gap** — dead money and unlikely bonuses.

Team archetype scores (buyer/seller/facilitator) are exported via
`teamSignals(state, teamId)`. Partner fit uses each archetype's percentile
rank across the league, since the raw scores live on different scales.
Seeds — acquire a seller-fit partner's movable high-salary players (its
top-salary star always included as a candidate), sell the focus team's
movable mid-size contracts to buyer-fit partners, move the focus player,
or consolidate (0.13.0, below) — each run through the completion search (two-team first, facilitator
retry on failure, because the Davis construction needed three teams and
generation should discover that itself). Every generated package therefore
validates legal and carries its value-fairness evaluation.

Plausibility (0–100, weights exported as `GENERATION_WEIGHTS`) =
0.30 fairness (`1/(1+imbalance/$12M)` under caller values, else the
labelled heuristic surplus default) + 0.25 pressure fit + 0.15 headline
movability + 0.20 basketball fit + 0.10 simplicity. At most two packages per headline player
and per partner team, so variants cannot crowd out the feed. Deals are
deduplicated canonically (`canonicalTradeKey`: sorted per-team players,
picks, cash, waivers — seed direction and headline are not identity), and
variants with identical player movements differing only by pick/cash
sweeteners collapse to the highest-plausibility instance (0.12.2;
`playerMovementKey`), with the collapse count in diagnostics notes. Each team's
top two salaries are protected from filler suggestions — a focus team's
stars are never seeded outgoing — unless the player is the explicit focus
player or `protectStars: false`.

- **Common-sense protection (0.12.0).** Top-two-salary protection alone
  let the Toronto feed suggest Boozer + Jerome as salary filler.
  Cornerstones — young starter profile (age ≤23, 26+ mpg, 22%+ usage;
  or age ≤22 starter on lottery rookie scale with control years, the
  Sarr/Edgecombe branch), unpriced lottery youth (age ≤22, $8M+ rookie
  salary, 3+ years control, too small a sample to price — Knueppel),
  or modelled default surplus ≥ $25M — and team scoring leaders
  (17+ ppg, 10+ games, unless expiring / age 32+ / rebuilding team)
  are protected from filler suggestions and discounted as headlines
  (×0.25 / ×0.5, `MOVABILITY_COMMON_SENSE_FACTORS`). Diagnostics list
  `protectedCornerstoneIds` / `protectedScoringLeaderIds`;
  `teamSignals().fitSignals` carries `scoringLeader` and
  `cornerstonePlayerIds`. Young-rebuild protection (0.12.2) adds a
  third class: age <25, salary ≤ $10M, 2+ years of control on a
  rebuilding team (win% < 0.38) — a losing team does not waste cheap
  youth as salary ballast attached to a veteran it is moving (the
  Kuzma-plus-young-Buck packages). Protected from filler, ×0.5 as
  headlines, listed in `protectedYoungRebuildIds` /
  `fitSignals.youngRebuildProtectedIds`. The explicit focus player is always excepted.
  If no legal package exists under full protection (a Davis-sized
  construction needs star salary back), generation relaxes
  scoring-leader / surplus-cornerstone protection — hard cornerstones
  (young profile / unpriced youth) never relax — and says so in
  diagnostics notes. Rationale lines state signal facts only
("TOR payroll $208,051,402, hard-capped at the first apron with $963,598
of room; CHA holds 9 first-round picks…"); no rumours, no invented intent.

- **Consolidation (0.13.0).** Generation used to seed one headline
  player, so RJ Barrett only ever moved as himself — but Toronto's
  realistic path is his expiring $29.6M as salary ballast plus picks
  and/or a young player for one better player. Consolidation seeds
  (`kind: "consolidation"`, `options.consolidation` default true;
  constants exported as `CONSOLIDATION_CONSTANTS`) run in the focus-team
  feed and when the focus player is on the focus team (he is the
  ballast): ballast is an expiring/mid-size contract (≥$15M in the team
  feed, expiring first), targets are seller/rebuild/play-in partners'
  best movable star-tier players (≥$25M and ≥1.1× ballast salary;
  cornerstone / scoring-leader / young-rebuild protections apply to
  targets exactly as to acquire headlines). Held firsts are seeded
  spaced ≥2 years apart (Stepien shape), count sized to the modelled
  gross-value gap with at least one first when held (multi-year surplus
  of max deals is deeply negative and would size zero picks — not a
  consolidation), max three; a young rotation player (≤24, 15+ mpg,
  least modelled surplus first) is added when picks alone cannot close
  the gap, and the focus team's best young rotation player (modelled
  surplus ≥$8M) is protected from completion filler — Murray-Boyles is
  not ballast. Packages carry a `consolidation` anatomy block
  (ballast/young/pick ids, target) and rationale lines stating the
  expiring-ballast facts, pick inventory, and the partner's dated
  direction as an assumption, not intent. Diagnostics count
  `consolidationSeeds` / `consolidationSeedsWithCompletions`.
  Barrett focus generation returns consolidation routes below the
  straight-swap destinations (Jordan Poole from New Orleans 66.9,
  lopsided; Zach LaVine from Sacramento 62.8, lean, two firsts).
  Brandon Ingram from the Clippers originally ranked 71.2 — the
  archetype replica trade 0.15.0 now penalizes (below). No theft tops
  any feed; labelled lopsided/theft variants still appear lower where
  the model prices them so.

- **Salary dumps (0.14.0).** The inverse seed: attach pick(s) to escape
  a negative-surplus contract. Candidates are multi-year, $10–40M,
  age 26+ (young negative-surplus is upside — max-extension youth price
  deeply negative on multi-year surplus and are not dumps), modelled
  current-season surplus ≤ −$5M and total ≤ −$10M, with cornerstone /
  scoring-leader / young-rebuild / top-two-salary protection holding.
  Partners must actually absorb: cap room or a trade exception covering
  the salary (no matching-salary swaps labelled as dumps). Pick
  compensation is the least-value Stepien-safe subset (≤3 picks, firsts
  spaced, no two consecutive future years stranded) covering
  max(current-season shortfall, 35% of total shortfall) — escaping four
  years costs more than escaping one; cheapest-first greedy attached
  three seconds to Poeltl and called it compensation. Packages are
  labelled `kind: "salary-dump"` with an anatomy block (dump player,
  picks, absorption route/exception id); rationale states the surplus
  facts and that fairness under total multi-year surplus reads worse
  because escaping the future years is the point. Diagnostics count
  `salaryDumpSeeds` / `salaryDumpSeedsWithCompletions`;
  `options.salaryDump` defaults true, constants exported as
  `SALARY_DUMP_CONSTANTS`. Toronto demo: Poeltl focus generation leads
  with a dump into Memphis's trade exception (60.8 — Poeltl + 2027
  first + 2029 first + 2027 second, Quinten Post back; fairness reads
  theft under total surplus, which is the honest label for escaping
  $51M of modelled negative surplus). Quickley's only dump route is
  Charlotte's $41M exception. League-wide, Bridges-to-Charlotte is the
  Knicks' dump seed; Milwaukee seeds none (its negative contracts are
  expiring or young).

- **Archetypes (0.15.0).** Every player carries a labelled heuristic
  archetype from fit facts (`classifyArchetype`, constants exported as
  `ARCHETYPE_CONSTANTS`): young cornerstone (≤23, 26+ mpg, 22%+ usage)
  / young prospect (≤22), primary creator (28%+ usage, 28+ mpg),
  secondary scorer (20.5%+ usage, 20+ mpg — DeRozan at 37 stays one,
  role shrunk), bench scorer, 3&D wing proxy (wing, ≤20% usage, 24+
  mpg, ≥54% TS — Bridges, Hunter; the D is unmodelled and the label
  says so), low-usage efficient big (≤21% usage, ≥58% TS — Poeltl,
  Sabonis; rim-runner vs hub vs stretch is not distinguished without
  shot data), low-usage rotation, rotation/end-of-bench tiers, and
  unmodelled without fit facts. Orthogonal tags: `expiring-ballast`
  (expiring, $15M+) and `salary-tier-mismatch` ($28M+ at ≤20% usage —
  Bridges paid above his modelled role). Confidence is sample-size
  based; evidence lines cite the facts. Archetype is a role
  description, not a rating. Plausibility is multiplied by an
  archetype similarity factor computed from the *completed* trade
  (an acquire seed can become a replica when completion sends the
  same-archetype player out): headline replicating an outgoing
  player's archetype at real usage (both ≥20%) without a clear upgrade
  — TS gap ≥3 points, or 3+ years younger / 5+ ppg at no efficiency
  loss — costs ×0.82 in the same position group, ×0.93 across groups;
  duplicating the destination's remaining top-usage archetype costs
  ×0.92; salary dumps are exempt (absorption does not care). The
  trigger: Ingram (SF, 26.8% usage, 51.7% TS, age 29) for Barrett
  (SF, 26.6%, 52.1%, age 26) plus Quickley and a first — paying to
  replicate the problem. It drops from 71.2 to 58.4, out of Toronto's
  feed top six and Barrett's top four destinations; LaVine (63.9% TS)
  is a clear upgrade within the archetype and unpenalized, and
  Hunter-for-Barrett (archetype change) still leads Toronto's feed at
  82.9 with factor 1. `headline.archetype`,
  `plausibility.archetypeFactor`/`archetypeDetail`, rationale lines,
  `league_snapshot` rosters and `explain_rules`
  (`generation.archetypeConstants`) all surface it.

- **Lineup fit (0.18.0).** Role-slot coverage of each team's best
  five, before vs after a trade (`lineupFit`, `bestFive`,
  `playerRoles`, constants exported as `LINEUP_CONSTANTS`): primary
  creator, secondary creator, spacer, connector, rim protector,
  switchable big, 3&D wing, point-of-attack defence — weighted
  strengths from fit facts, needs of 1/1/2/1/1/1/1/1, strength-weighted
  coverage with diminishing returns. Complementarity is measured
  against the *remaining* roster, not the outgoing player, including
  the guard-primary-creator gap (creation only from forwards means a
  drive-first guard fills a real slot and efficient guards re-slot
  off the ball — Scoot Henderson to Toronto, Quickley to shooting
  guard); redundancy is duplication against who's staying. A young
  prospect entering the best five when a blocker moves earns a
  minutes-unlock bonus (Collin Murray-Boyles when Poeltl moves).
  Positional versatility gets explicit credit per extra credible
  role: Scottie Barnes covers five (secondary creator, connector,
  primary creator, switchable big, point-of-attack defence) and
  Toronto's coverage visibly drops without him. Spacer is an
  efficiency proxy and point-of-attack a minutes/role proxy — defence
  and shot location are unmodelled and the labels say so. Wired into
  plausibility at 0.08 weight (rebalanced: fairness 0.28, pressure
  0.23, movability 0.13, fit 0.18, lineup 0.08, simplicity 0.10),
  embedded in `evaluateTrade` output, exposed as the `lineup_fit`
  MCP tool, and lineup-need seeds surface role-filling headlines from
  non-seller partners with expiring ballast seeded outgoing. The
  trigger: Barrett -> Scoot + Robert Williams III seeded at 48.3,
  ~21st of 22 Toronto deals, because fit was per-player; with lineup
  fit it ranks mid-pack (61.0, #13 of 24) with the guard-creator
  reason attached, and Hunter-for-Barrett still leads the feed. Cost (0.18.1): role vectors
  computed once per player, best-five cached per roster state,
  allocation-free combination loop over the top-10 by minutes —
  Toronto feed generation (maxResults 100) ~6.4s vs 4.2s pre-lineup
  (0.17.0) on this machine; the unoptimized first cut was ~96s wall
  under load.

- **Problem-solved rationale (0.19.0).** Deal rationale is
  restructured per team (`tradeRationale`, structured
  `problemSolved` on generated deals, `rationale` on
  `evaluateTrade`): what problem the trade solves for each side,
  whose game the usage redistribution maximizes (the remaining
  highest-usage star is named — Kawhi/Barnes for Toronto, sample
  size stated), and the honest why-not. Numbers are
  minutes-weighted possession share in/out, headline usage/TS,
  spacer coverage delta from the lineup layer, control years and
  picks. Direction-aware: a rebuilding team acquiring a
  high-usage expiring contract is absorbing possessions with a
  flip/clean-books exit (Sacramento taking Barrett); a team with
  a heliocentric star acquiring a low-usage spacer is trading
  usage for fit (Hunter's 17.6% usage / 58.5% TS for Barrett's
  26.6% / 52.1% — possessions back to Kawhi and Barnes, the Danny
  Green slot). Creator-slot fills name the re-slot (Scoot in,
  Quickley off the ball). Each side also carries a **problem
  ledger**: problems created (spacing loss, minutes crowding,
  small backcourt, expiring/RFA re-sign cost, blocked player,
  roster/apron pressure, timeline mismatch), dollarized by
  replacement cost with exception-scale anchors
  (`PROBLEM_VALUE_ANCHORS`: non-tax MLE ~$14M, taxpayer MLE ~$6M,
  BAE ~$5M, minimum ~$2-3M; a primary-creator hole is $22-30M
  because no exception fills it; re-sign risk is a share of the
  expiring salary). Ranges, not false precision; correlated
  problems are deduped (spacing vs coverage, crowding vs
  blocked). Net ledger per team in dollars: Scoot-to-Toronto
  solves ~$22-30M of creator hole against ~$11-21M created
  (small backcourt, spacing dip, RFA bill) — net positive;
  Hunter solves ~$10-16M of usage/spacing against ~$9-17M
  created (SF crowding, expiring re-sign) — comparable-price
  problem swap. Swapping problems for problems is the norm; a
  deal is good when the solved problem costs more to fix than
  the created ones. The trigger (Herman, Dec 29): "I like
  the idea, but meaning is lacking… What problem is this trade
  solving for each team? How is this helping raps maximize
  kawhi" — the old templates talked contract status and depth
  charts. Labelled heuristic over snapshot facts; direction is a
  dated signal, defence/shot location unmodelled.

- **Blocked players / minutes arbitrage (0.20.0).** Salary-sorted
  lineups suppress cheap starter production (`blockedPlayer`,
  `blockedPlayers`, `blockedTradeSignal`, constants
  `BLOCKED_CONSTANTS`): per-minute production (pts/36, usage,
  TS%) vs minutes deficit vs the salary-politics gap to the
  blocker — the expensive *non-star* teammate ahead in minutes
  (a 28%+ usage star ahead of you is simply better, not politics).
  Flagged on the Dec 24 snapshot: Jamison Battle (20.5 mpg, 17.2
  pts/36, 65.0% TS, $2.3M behind Barrett's $29.6M — "Free
  battle"), Collin Murray-Boyles behind Poeltl, Scoot Henderson
  in Portland's four-point-guard logjam behind Morant/Holiday.
  Wired into generation plausibility (capped nudge for acquiring
  a blocked headline or moving a blocker who frees one),
  rationale copy ("starter production at bench price, minutes
  unlock" / "moving Barrett frees blocked Battle"), and
  `evaluateTrade`/`lineup_fit` output. Rebuilding teams renting
  unrestricted minutes to expiring high-usage players is the
  showcase side of the same arbitrage (rationale absorption
  framing). Production-only read — defence unmodelled, a player
  can be benched for reasons the snapshot cannot see.

- **Rationale copy dedupe (0.20.1).** Card rationale reorganized
  per team — Solved ($ range) / Creates (label + $ each) / Net —
  star maximization folded into Solved, why-not only when distinct
  from the problems-created ledger, no fact stated twice. Copy
  only: rankings, scores and structured fields unchanged.

- **Three-team facilitator deals (0.21.0).** Generation previously
  knew only two-team shapes (acquire / sell / consolidation /
  salary-dump / focus-player); the validator always handled
  multi-team, but the generator never proposed it — the exact gap
  the Dec 29 Davis-to-Golden-State expansion exposed (Washington
  at 17 contracts as a straight deal). Now, when a two-team seed
  fails legality (roster spots, matching, apron/hard-cap) or its
  price is blocked (lean fairness, roster pressure), a bounded
  facilitator route constructs three-team variants explicitly:
  reroute a non-headline contract to a facilitator from a
  pre-filtered pool (cap room / trade exception / open spots,
  rebuild-leaning, apron-discounted — `FACILITATOR_CONSTANTS`),
  who sends a smaller/expiring contract back or absorbs outright,
  paid second-round compensation sized until its modelled net
  surplus is sane; a facilitator netting worse than the floor
  after compensation is dropped, however legal. Roster-overflow
  shapes get pair reroutes (two contracts to one facilitator).
  Labelled `kind="three-team"` with a facilitator anatomy block
  (facilitator, absorbed players, compensation picks, trigger,
  net surplus), a capped plausibility nudge when compensation
  lands the facilitator near zero, and a dollarized
  Solved/Creates/Net ledger for all three teams — the
  facilitator's problem solved is renting absorption capacity.
  Proactive facilitator deals never surface lopsided/theft
  constructions when two-team alternatives exist; the
  illegal-trigger route is exempt and labelled. Attempts are
  capped (8/feed, one per headline) and diagnosed
  (`threeTeamAttempts`, `threeTeamWithCompletions`,
  `facilitatorCandidates`, `threeTeamAttemptedHeadlines`);
  `options.threeTeam=false` disables. Toronto honestly generates
  none on the Dec 24 snapshot under the fairness gate — Hunter
  still leads, Scoot stays mid-pack — while e.g. New York's feed
  surfaces Hart-to-Charlotte / Schroder-to-Boston /
  Robinson-to-New-York (lean). Explicit construction, not blind
  search: completion DFS cannot find these shapes within a sane
  node budget.

- **Sign-and-trade generation + pick swaps/protections (0.26.0).**
  Sign-and-trade is an offseason route (Art. VII §6(k): 3-4 seasons,
  first year guaranteed, raises capped at 5% even with Bird rights,
  receiver hard-capped at the first apron, sender above the second
  apron takes no salary back, >20% raise triggers base-year
  compensation), so generation evaluates it on a projected
  next-season state — labelled +5% constants scenario, expiring
  contracts off the books, committed-salary payroll floors.
  `signAndTradeOptions(state, playerId)` / MCP
  `sign_and_trade_options` (15 tools) lists every destination that
  finishes at/below the projected first apron, confirmed legal on
  the projected state, with return shapes (picks/created rights
  and/or one contract back, plus the exception the sender creates);
  `estimateNextContract` is a labelled heuristic from modelled
  gross value. `generate_trades` seeds `kind="sign-and-trade"`
  (route-discounted for July uncertainty;
  `options.signAndTrade=false` disables). Pick currency:
  `PickMovement.createdRight` grants a NEW swap right or protected
  first on the grantor's own future pick, priced from slot
  distributions (standings-based expected slot, sigma-5 spread,
  conveyance probability + rollover residual — labelled heuristics
  in `pickcurrency.ts`); Stepien enforced (a granted swap leaves
  the grantor holding a first, a protected conveyance commits it),
  and absorption/sign-and-trade compensation can attach these
  smaller denominations instead of a clean first. Worked example:
  Barrett re-signs ~4yr/$98.7M from ~$23.0M — below his $29.6M
  expiring salary, no BYC — so Toronto's July door recovers a
  defensive wing/seconds/exception shape instead of losing him for
  nothing (Hunter swap and Charlotte absorption remain the
  deadline doors; Hunter still leads the feed). Limits: projected
  payrolls ignore other July signings and unmodelled dead money;
  next-contract and slot-distribution pricing are heuristics, not
  reporting.
- **TPE / cap-space absorption (0.25.0).** The salary-dump shape as a
  first-class route: a contract absorbed whole into cap room or a
  named traded player exception (Art. VII §6(j)), no matching salary
  back, compensation picks priced at 60% of modelled surplus either
  direction — expiring contracts and positive-surplus assets the
  absorber buys included, both directions in generation
  (`kind="absorption"`, `options.absorption=false` disables; salary-dump
  duplicates of an absorption headline+partner are suppressed).
  `absorptionOptions(state, playerId)` / MCP `absorption_options`
  (14 tools) lists every legal absorber with payrolls after, waivers
  needed, exception amount/expiry/origin; `teamAbsorptionInventory`
  is the per-team view with use-it-or-lose-it expiry flags.
  validateTrade now assigns exceptions per player — exceptions cannot
  stack on one contract or pool with matching (previously a pooled
  exempt sum let two small TPEs absorb one large deal), and
  completeTrade preserves declared waivers. Snapshot carries 68
  exceptions with origin + derived createdDate (expiry − 1yr, making
  the prior-season apron restriction executable), including derived
  December-trade exceptions (NOP $4,738,492, DEN $8,759,904,
  GSW $4,131,950 derived from the official Dec 31 Davis trade). Worked example:
  RJ Barrett ($29,616,071 expiring) fits exactly one exception
  league-wide — Charlotte's $40,770,520 LaMelo Ball TPE expiring
  2027-07-12. Toronto attaches its 2027 first+second (modelled
  ~$4.0M), payroll falls $208.1M → $174.8M, creates a $29.6M
  exception, Battle's minutes unlock; Charlotte waives one for roster
  room and buys Bird rights / a flip chip. Absorption ranks #8 in
  Toronto's feed at 72.1, behind Hunter at 79.2 (0.92 route
  discount; simplicity otherwise inflates it past swaps front
  offices actually make).
- **Guarantee dates + waive savings (0.24.0).** Current-season
  guarantee structure in the snapshot (13 non-guaranteed + 10
  partially guaranteed until the Jan 10, 2027 league guarantee date,
  waive-by Jan 7; rest fully guaranteed for 2026/27 — Hoops Rumors
  Dec 31, 2026 list, future-season guarantee not asserted).
  `waiveSavings(state, teamId, playerId, date)` / MCP `waive_savings`
  (13 tools): dead money (greater of earned-to-date and partial
  protection if the 48-hour waiver period clears before Jan 10, full
  salary after — Exhibit A ¶16(a)(iii), Art. VII §4(a)(1)(i)),
  hard-cap room created, roster spot, stretch eligibility
  (Art. VII §7(d)(6); in-season expiring deals cannot stretch).
  `checkSigning` takes `waivePlayerId` for waive-to-sign paths.
  Worked example: waiving Trayce Jackson-Davis ($2,406,205,
  non-guaranteed per Spotrac-derived contract notes — Hoops Rumors'
  list conflicts, labelled in metadata) on Dec 31, 2026 leaves
  $1,009,500 dead money, saves $1,396,705, and makes DeMar DeRozan's
  prorated veteran minimum fit under Toronto's hard cap immediately
  instead of early February. Jan 8 is too late: the waiver clears
  Jan 10 and the full salary guarantees. Setoff/buyout/claims not
  modelled.
- **Defence modelling (0.23.0).** 2-year defensive RAPM (Hoops
  Junkie, Dec 30, 2026; 230 of 436 snapshot players qualified,
  absence = unknown never zero) wired into lineup defensive roles
  (3&D/point-of-attack/rim/switchable RAPM-scaled), blocked-player
  score (liability defenders discounted — benched for defence is
  not politics), and surplus valuation (capped $4M per RAPM point).
  Battle -0.7 (#85) vs Wiggins +1.7 (#233) vs Hunter +0.7 (#193):
  the data does not rescue reputation reads. EPM/LEBRON/DARKO
  rejected (proprietary, no public bulk feed); matchup/tracking
  rejected (no documented public API); DBPM/stocks rejected as
  primary (reward gambling, miss deterrence). RAPM is scheme/
  teammate-dependent and 1-decimal noisy — labelled everywhere.

- **Future-year cap sheet (0.22.0).** `capSheet(state, teamId)` /
  MCP `cap_sheet`: committed base salaries, player count,
  expirings and option years (counted as committed, listed
  separately), roster spots to fill at the minimum cap figure, and
  cap/tax/apron headroom by season under labelled flat and +5%/yr
  threshold-growth scenarios (only the current season's thresholds
  are announced; neither scenario is a forecast). Committed money
  excludes unlikely bonuses/dead money, so future Apron Team Salary
  runs higher (Art. VII §2(e)(1)(i)); the current-season gap is
  reported as `unmodelledPayroll`. `evaluateTrade` carries
  `capSheetDelta` — the future-year committed/headroom change per
  team — and rationale ledgers "future money added" when
  non-expiring money back for expiring money eats next summer's
  re-signing headroom. Worked example (Rob's Pensare Ep. 53 math):
  Toronto 2027-28 is $190.1M committed for 10 players (big four
  $160.7M; Shead's extension triples him to $7.4M; Walter is a
  $5.87M team option, payday 2028) against a $209.0M flat first
  apron — $18.9M headroom before Battle's extension and minimums.
  Snapshot freshness: daily staleness gate
  (`tools/check-snapshot-staleness.mjs`) + transaction diff check,
  refresh only on material change — see
  `docs/snapshot-refresh.md`.

Toronto feed, before/after 0.12.0: the 0.11.0 feed led with
Barrett→MEM for Boozer + Jerome (88.3, "even") — the common-sense
failure above. With the heuristic surplus default and cornerstone /
scoring-leader protection, Barrett→CHA for Grayson Allen + Ryan
Kalkbrenner leads (84.8, even), Allen + Sion James second (84.8),
De'Andre Hunter→TOR #3/#4 (81.4/80.1), Kuzma packages #5/#6
(78.0/75.7); Boozer, Jerome and Knueppel appear nowhere as filler.
A 30-team scan of feed #1s (Dec 24 snapshot) shows no theft or
lopsided package topping any feed — all even/lean, imbalance ≤ $3.2M.

DeRozan check: Denver's top-two usage is Jokic 27.4% + Murray 27.2%
(54.6 combined) with DeRozan himself at 21.5% usage, 20.7 mpg, age 37.
Destination fit ranking puts Memphis first (0.716; top-two usage 56.7,
thin SF rotation), Minnesota second (0.713), Houston/OKC next (0.703),
Miami mid-pack (0.655),
the Lakers penalized for 68.6% top-two usage concentration (0.531), and
Toronto near the bottom (0.572; Barnes 33.6% + Barrett 26.6% usage and a
crowded SF rotation). Focus generation returns Memphis packages on top
(80.4/80.2). That is the Denver failure mode made visible: a
usage-dependent veteran needs possessions and minutes, not just a legal
salary slot.

Honest limits: plausibility ranks fit to the modelled signals, not
likelihood in any calibrated sense — a team below the tax with eight
firsts (Washington in the snapshot) does not score as a seller no matter
how famous its top salary is, so Davis packages surface through
`focusPlayerId`, not the Toronto feed. Relationships (agent overlap,
former teammates, coach/GM patterns), ownership tax appetite beyond hard
caps, private medicals, rumours, composite ratings (deliberately not
bundled; the default surplus model is an offence/role-facts heuristic —
no defence, spacing gravity or scheme value), and lineup-level fit
(spacing/scheme/secondary positions) remain missing signals, listed in
every result.

## League snapshot (built-in data)

Agents should not have to bring their own league state. The package ships a
dated snapshot of the 2026-27 NBA — all 30 teams with Apron Team Salary,
hard-cap status, standard-contract rosters (436 players, current-season
salaries), contract years for 433 of them (years remaining, salaries by
year, future option years, signed extensions, free-agency year),
reported health (current status for 101 players as of Dec 31, 2026, plus
3-season games-missed history for the top 100 salaries),
basketball-fit facts for 416 of 436 players (primary position, age,
games, minutes, usage rate, points, true shooting) and standings for
all 30 teams, trade kickers, minimum-contract flags, trade exceptions, a
restrictions overlay (eligibility dates, aggregation locks, veto rights,
destination restrictions, poison-pill incoming values), draft-pick
holdings 2027–2033 (403 held + 43 conditional pick rights, both rounds,
with protections/swaps in descriptions and frozen picks flagged),
unsigned draft rights (49 rights across 20 teams), and two-way players
itemised by name. The MCP tools use it by default;
in code:

```ts
import { leagueSnapshot2026_27, LEAGUE_2026_27_SNAPSHOT_META } from "collective-bargaining-agreement";
// or: from "collective-bargaining-agreement/data"
const state = leagueSnapshot2026_27(); // fresh copy, safe to mutate
LEAGUE_2026_27_SNAPSHOT_META.asOf;     // "2026-12-31"
```

Provenance and limits, plainly:

- **Payrolls and rosters as of Dec 31, 2026, derived**: Sports Bugle's
  published cap sheets (sportsbugle.com/nba/salary-cap, one page per team)
  still carry Dec 6, 2026 figures, so verified official transactions since
  then are applied over that base — the Dec 11 BKN/NOP and Dec 16 DEN/LAC
  trades, Blake Wesley to Indiana (Dec 20), Gary Trent Jr. Milwaukee
  termination + Portland minimum (Dec 25), DeMar DeRozan's Denver buyout
  (Dec 28, dead money $1,604,081), two-way swaps in Toronto and Utah, and
  the Anthony Davis WAS→GSW trade made official Dec 31, 2026 (Green,
  Porzingis, Moody and an unprotected 2032 first to Washington; Washington
  waived Anthony Gill and Tristan Vukcevic to finalize — derived payrolls
  WAS $197,672,685/15, GSW $219,116,427/13, dead money Gill $1,027,631 +
  Vukcevic $3,000,000, Green kicker derived $2,409,945; all four players
  aggregation-locked to Mar 2, 2027). Payroll deltas are in the snapshot
  metadata notes. **Pending, not applied:** the Porzingis buyout reported
  finalizing Dec 31 (forgoing nearly all $20M) was not official, so he
  remains on Washington's roster/payroll; Green has permission to remain
  away while Washington explores a trade, no buyout intended.
  **Restrictions as of Dec 31, 2026** from JJNBA's trade restriction tracker,
  cross-checked against Hoops Rumors (poison-pill table, veto rights).
  **Draft picks as of Dec 28, 2026** from RealGM's future-drafts-by-team
  table: held + conditional counts per team/year/round with the
  encumbrance prose (protections, swaps, via chains) kept in each pick's
  `description`. **Draft rights as of Dec 24, 2026** from
  Basketball-Reference's draft-rights table — the active stash list; that
  source omits retired/longtime-inactive players, so historical rights
  beyond the list (RealGM retains more) are not modelled, and teams absent
  from the list hold no active rights per that source. **Contract years
  as of Dec 24, 2026**: salaries by season from Basketball-Reference's
  contracts table (390 of 433 modelled players match the snapshot salary
  exactly; the rest differ by apron-vs-base bonuses and are listed in the
  metadata notes), future option markers from Massiveball, signed
  extensions (2025/26 + 2026/27 league years, 51 players) and the
  unsigned rookie-scale extension-eligible list (14 players) from Hoops
  Rumors' extension trackers. Three players have no matched contract row
  (Quenton Jackson, Dylan Cardwell, Tristan Vukcevic) and carry no
  `contract` — gaps are listed, never invented. Karl-Anthony Towns'
  extension (agreed Dec 24, official Dec 25, 2026; 4 years/$220M from
  2027-28 through 2030-31, player option final year) is included as
  reported via RealGM/The Athletic, not team-disclosed. **Health as of
  Dec 31, 2026**: current reported status for 101 of 436 players
  (24 questionable, 72 out, 5 season-ending) from the ESPN/CBS injury
  lists via FantasyEdge — day-to-day listings
  map to `questionable`, out-for-season to `season-ending`, and return
  dates are the sources' estimated/earliest dates, not promises.
  Notable cases use team/reporter language: Kawhi Leonard (arthroscopic
  left-knee surgery announced Dec 17, next update after the All-Star
  break, expected back before season's end — modelled `out`, not
  season-ending), Scottie Barnes (right knee hyperextension/strain, no
  structural damage reported, ESPN return estimate Jan 5), Stephen Curry
  (questionable, right knee bone bruise). Damian Lillard returned Dec 29
  and Jakob Poeltl Dec 26; neither is listed. Goga Bitadze is
  season-ending (ruptured left pectoral tendon); Orlando's $3,804,348
  disabled player exception (granted Dec 29) is noted, not modelled. Games-missed history covers the top 100
  snapshot salaries only: games played per completed season
  (2023-24/2024-25/2025-26) from Basketball-Reference season tables,
  `gamesMissed = 82 − gamesPlayed` counting absences for **any** reason
  (injury, rest, coach's decision, suspension) — appearances, not an
  injury count. A player with no health entry is unknown, never asserted
  healthy; 8 injury listings matched no standard-contract player
  (two-way/not rostered) and are named in the metadata. **Fit and
  standings as of Dec 24, 2026**: position/age/games/minutes/points from
  Basketball-Reference's 2026-27 per-game table and usage rate / true
  shooting from its advanced table (518 rows each, through Dec 24;
  combined multi-team rows omitted, per-team rows kept), covering 416 of
  436 standard-contract players — the 20 gaps (named in the metadata,
  including Jimmy Butler, Kristaps Porzingis, Dereck Lively II and
  Jonathan Isaac) have no stat row, i.e. had not played; they are gaps,
  never zeroes. Standings (wins/losses/conference rank, all 30 teams)
  from Basketball-Reference's standings through Dec 30, 2026. Statistics
  are facts, not ratings: no composite player value is bundled.
  Standings run through Dec 30, 2026 games (Toronto 14–19, 11th East).
  Two restriction entries (Chucky Hepburn, Cam Thomas — two-way/not on a
  standard roster) are listed in the metadata notes as unapplied rather
  than silently dropped.
- **Accuracy tier B** (picks B−): single-source transcription, internally
  cross-checked (salary sums vs payroll per team; Toronto/Washington match
  the hand-built fixture exactly; the 436-player count matches ESPN's
  Dec 15 census; pick census is 28–29 held firsts and 25–31 held seconds
  per year against ~30 slots; Toronto's holdings match a second source —
  held firsts 2027 swap-encumbered, 2028, 2029, 2030, 2032, with 2031 owed
  to the Clippers). Pick structure is deliberately shallow: held vs
  conditional is executable, structured `protection`/`originalTeamId` are
  parsed only for simple cells, and complex conditional-conveyance chains
  (rollovers, least/most-favourable webs) are described in prose, not
  executed. Held counts can exceed 30 in a round/year because protected
  own picks count as held while the conveyance right sits elsewhere as
  conditional, and unsettled obligations can appear in two years.
  `payroll` is Apron Team Salary, so it exceeds the sum of modelled
  apron salaries (salary + modelled unlikely bonuses) by each team's
  dead money plus unmodelled unlikely bonuses — that gap is reported
  per team as `teamNotes[team].unmodelledPayroll`, not itemised.
  Sourced unlikely bonuses are modelled for Toronto only (Barrett
  $3.6M, Quickley $2.5M, Poeltl $0.5M, Sportsnet) as
  `Player.unlikelyBonuses`.
  Verify any single figure against a second source before relying on it.
- **Not modelled**: future-season guarantee structure, mutual options (no mutual
  type in the option union), extensions signed before the 2025/26 league
  year as extension flags (their years and salaries are still in
  `salariesByYear`), cash already sent this season (assumed 0), buyout/setoff changes
  to dead money (dead money sits in `unmodelledPayroll`, see below).
- Implicit one-year veto rights are modelled as `noTradeClause` (consent
  required), same as Damian Lillard's formal clause, the league's only one.
  "Cannot be traded this season" is `tradeEligibleDate: "2027-07-01"`.

Refreshing: the snapshot is generated, never hand-edited.
`data-raw/<TEAM>.json` holds the per-team transcription,
`data-raw/restrictions.json` the overlay, `data-raw/picks-*.json` the
pick holdings, `data-raw/draft-rights.json` the draft-rights list, and
`data-raw/contracts.json` the contract-years overlay,
`data-raw/health.json` the reported-health overlay, and
`data-raw/fit-pergame.json` / `data-raw/fit-advanced.json` /
`data-raw/fit-standings.json` the fit and standings overlays;
`node tools/build-snapshot.mjs` regenerates
`src/data/2026-27.ts` and fails loudly on inconsistency (duplicate ids,
salary sums over payroll, roster-count mismatches, missing pick cells).
Cadence (0.22.0): daily staleness gate + transaction diff check,
refresh only on material change (trade/signing/extension/major
injury) — see `docs/snapshot-refresh.md`. Facts compiled from public sources; not
affiliated with the NBA.

## Data model notes

The engine itself stays data-agnostic — there is no official public NBA
contract API — so consumers can still bring their own dataset and override
the snapshot. The package ships types, season constants, the snapshot above,
and one sample fixture (`torontoWashingtonFixture()`).

- `TeamState.payroll` is **Apron Team Salary** (2023 CBA Art. VII
  §2(e)(1)) — the figure aprons and hard caps test against — not raw
  cap payroll.
- `Player.salary` is current-season **Salary** in the CBA sense
  (Art. VII §3(d)(1): base plus likely Performance Bonuses; unlikely
  bonuses excluded) and is the salary-matching figure for both sides
  (§6(j)). The receiver's incoming matching figure adds any trade
  kicker, or uses `poisonPillIncomingSalary` for poison-pill contracts.
- `Player.unlikelyBonuses` (optional, 0.16.0) carries current-season
  unlikely Performance Bonuses (Art. I §1(eeee)). They do not count in
  matching, but Apron Team Salary adds them back (§2(e)(1)(i)), so
  apron payroll moves by `salary + unlikelyBonuses` when a player is
  traded — the sender gets the full relief, the receiver takes the
  full charge. Before 0.16.0 only `salary` moved, stranding a traded
  player's unlikely bonuses in the sender's payroll and falsely
  failing hard-cap-legal trades (Barrett's $3.6M). Absence means
  unmodelled, never zero; team-related bonus reclassification when a
  player changes teams is not modelled.
- `Player.contract` (optional) carries contract-length facts:
  `yearsRemaining` including the current season, `salariesByYear` (base
  salary per remaining season, current first — may differ from
  `Player.salary` where the snapshot figure is an apron figure),
  future `options`
  (`{ year, type: "player" | "team" | "eto" }`, year = season start year),
  a signed `extension` (`{ signedDate?, startsYear, years, totalValue? }`),
  `extensionEligible` where sourced, and `freeAgencyYear` (option years
  counted as played out). Absence means unknown, never asserted false.
- `Player.health` (optional) carries reported health facts: `status`
  (`"healthy" | "questionable" | "out" | "season-ending"`; optional so
  history-only players assert no status), `injury` in reported language,
  `since`, `expectedReturn` (ISO estimated/earliest date, or the reported
  phrase when no date is given), `history`
  (`{ season, gamesMissed, gamesPlayed?, note? }` per completed season),
  `gamesMissedLast3Seasons`, `asOf`, and `source`. Absence means unknown,
  never asserted healthy — `healthy` only where a source affirmatively
  lists the player available/cleared.
- `Player.fit` (optional) carries basketball-fit facts: `position`
  (primary, as listed — PG/SG/SF/PF/C), `age`, `games`,
  `minutesPerGame`, `usageRate` (percentage, e.g. 28.4), `pointsPerGame`,
  `trueShootingPct` (fraction), `asOf`, and `source`. Absence means
  unknown and scores neutral in generation, never zero. Statistics, not
  a rating.
- `TeamState.standings` (optional) carries `wins`, `losses`,
  `conference`, `conferenceRank`, `asOf`, and `source`. Absence means
  direction is inferred from payroll alone.
- Multi-team trades need `playerDestinations` (playerId → teamId). Two-team
  trades infer destinations.
- All money is whole dollars.

## Rules implemented (2023 CBA)

- **Salary matching by resulting payroll tier**: cap-room absorption + $250k;
  expanded bands below the first apron — greater of (lesser of 200% + $250k
  and outgoing + cushion) and 125% + $250k, cushion $9.096M in 2026-27;
  strict 100% above the first apron. Expanded matching cannot itself push a
  team over the first apron.
- **Hard caps**: existing first/second-apron hard caps enforced with exact
  shortfalls on Apron Team Salary after the trade (Art. VII §2(e)),
  including unlikely bonuses moving with traded players
  (§2(e)(1)(i) vs §3(d)(1)); warnings when a trade triggers a new hard
  cap (expanded exception → first apron; aggregation or sending cash →
  second apron).
- **Aggregation**: banned for teams finishing above the second apron;
  recently-acquired aggregation locks (`aggregationLockedUntil`).
- **Cash**: season limit ($8.495M in 2026-27) and the second-apron cash ban.
- **Roster size**: 15-man maximum in-season (violation), sub-13 minimum
  (warning, in-season only); offseason/preseason rosters may carry 21.
  `side.waivedCount` models players waived to make room, as real deadline
  deals routinely do.
- **Trade kickers** (receiver's figure inflated) and **poison pill**
  (receiver counts the remaining-years average).
- **Draft picks**: ownership checked (a team cannot trade a pick it does
  not hold; duplicates rejected); moves via `Trade.pickMovements` (legacy
  `outgoingPickIds` + `pickDestinations` still accepted). **Stepien rule**:
  a trade may not leave a team without a held first-round pick in
  consecutive future drafts — swap rights held outright count (the holder
  drafts someone that year), conditional firsts do not (they may not
  convey, e.g. a top-4-protected pick owed elsewhere), and pre-existing
  encumbrance is not re-blamed on an unrelated trade. In the June window
  after the regular season, the imminent draft is current rather than
  future, so its first can move alongside the next alternating firsts (the
  2025 Bane deal; replay caught this). **Frozen picks**
  (second-apron penalty) cannot be traded, whether flagged in the data or
  created by finishing above the second apron with the seven-years-out
  first in the deal.
- **Player restrictions**: recently-signed ineligibility dates, no-trade
  clauses with a consent flag, and destination restrictions
  (`restrictedDestinations`, e.g. a matched offer sheet bars the tendering
  team for one year).
- **Draft rights**: unsigned drafted players move at zero salary via
  `Trade.draftRightMovements`; ownership and duplicates checked, no roster
  or matching effect. Completion search suggests them as throw-ins only
  with `allowDraftRights`.
- **Exceptions**: minimum contracts exempt from matching; declared
  exceptions absorb incoming salary — traded player exceptions at
  amount + $250k (no buffer above the first apron; prior-season TPEs
  unusable above the first apron; no TPE usable above the second apron),
  and since the 2023 CBA the mid-level/room/bi-annual exceptions at exact
  amount via `TradeException.kind` (`non-taxpayer-mle`/`room`/`bae` use
  hard-caps at the first apron, `taxpayer-mle` at the second). Expired
  exceptions are violations. **Creation**: sending out more matching salary
  than taken back creates an exception for the difference, expiring one
  year after the trade, reported per team in
  `TeamResult.createdTradeExceptions` (aggregate simplification: real
  exceptions are created per outgoing player under non-simultaneous rules;
  minimum-contract and existing-exception absorption do not consume the
  difference; a team finishing at/below the cap creates none).
- **Sign-and-trade** (`Trade.signAndTrades`, keyed by player id): 3–4
  seasons, first year fully guaranteed, player on the sender's roster at
  the previous season's end, completed before the regular season. The
  receiver must finish at or below the first apron and is hard-capped
  there; a sender finishing above the second apron cannot take back
  salary, and taking back salary otherwise hard-caps the sender at the
  second apron. A raise over 20% triggers base-year compensation (sender
  counts the greater of previous salary and 50% of new; receiver counts
  full). Re-trade/aggregation lock on the acquired player (later of
  January 15 and three months) is a warning. Payroll convention:
  `Player.salary` is the new first-year salary and sender payroll is
  treated as including it.
- **Two-way contracts** (`contractType: "two-way"` or
  `TeamState.twoWayPlayers`): $0 for matching and payroll, create no trade
  exception, occupy two-way slots (max 3) separate from the 15-man
  standard roster, and are never suggested as completion filler.
- **Trade window**: a date after the in-season deadline (Feb 11, 2027)
  through the regular-season end is a violation; after the season,
  trading reopens under offseason next-season-salary rules, which the
  engine warns about rather than models.

## Deferred / simplified

- Partial guarantees in trade matching (guarantee dates/waive savings
  modelled since 0.24.0), kicker cap at maximum salary, moratorium
  mechanics, offseason next-season-salary matching, sign-and-trade
  exception-type eligibility (which exceptions can fund a 3-year deal),
  and buyout/setoff dead-money changes (dead money is inside
  `unmodelledPayroll` in the snapshot and is not itemised or adjusted).
  Trade-exception creation is netted per team rather than decomposed per
  outgoing player (see Rules).
- Pick conveyance is a held/conditional model, not executable encumbrance
  chains: protection rollovers, least/most-favourable webs, and
  "if not already settled" obligations are carried as descriptions and
  held/conditional counts, so a verdict can be wrong where the prose terms
  would resolve differently. Stepien is evaluated on that model.
- Matching is evaluated on aggregate team salary, not per-player exception
  decomposition (a team below the first apron can sometimes match in parts
  to fit a deal this engine would reject, and vice versa in edge cases).

## 2026-27 constants and sources

Cap $164,961,000 · tax $200,428,000 · first apron $209,015,000 · second apron
$221,686,000 — NBA announcement June 30, 2026 (reported by Sportsnet and
HoopsWire). Matching cushion $9,096,000 and cash limit $8,495,000 per
2023 CBA Art. VII §6(j) figures as summarised in CBA 101-derived guides.
Trade deadline Feb 11, 2027 (3 p.m. ET) per the NBA key-dates list;
regular season Oct 20, 2026–Apr 11, 2027. Rule summaries cross-checked
against Hoops Rumors' sign-and-trade glossary (3–4 years, first year
guaranteed, first-apron hard cap, second-apron sender rule), ESPN's
transaction glossary (trade-exception creation and use, sign-and-trade),
Sportsnet's trade-deadline primer (two-way contracts count $0, create no
exception), and Fanspo's trade-machine rulebook (prior-season exception
ban above the first apron, no exception use above the second, Jan 15
sign-and-trade re-trade restriction, base-year compensation).

Fixture (December 2026, approximate): Toronto apron salary $208,051,402,
hard-capped at the first apron with $963,598 of room (capsheets.com /
sportsbugle.com, Dec 6, 2026); Washington $194,462,525, also hard-capped
(capsheets.com / fanspo.com). Anthony Davis $58,456,566 in 2026-27 with a
$62,786,682 player option for 2027-28 (Basketball-Reference contracts).
Only scenario-relevant players are modelled individually; the third
"facilitator" team and two filler contracts are synthetic and labelled so.

## Replay validation (real trades)

The validator is checked against reality: 18 real completed trades
reconstructed from public sources (Hoops Rumors, SalarySwish,
Basketball-Reference, Sports Business Classroom apron trackers, RealGM;
per-figure sources in `data-raw/replay/*.json` in the repo) and asserted
in `tests/replay.test.ts`. The same table is available to agents via the
`replay_validation` MCP tool and the `REPLAY_VALIDATION` export.

Accuracy is **partial** for every entry: trade terms and moved salaries
are sourced exact, but pre-trade Apron Team Salary is generally derived
(reported distance-to-tax/apron, or end-of-season tracker minus the trade
delta) and roster counts are estimated where noted. A legal verdict
proves the modelled rules accept the real construction on sourced
figures — not that every input was exact.

**17 of 18 replay legal.** The one disagreement is a documented data gap,
asserted exactly in tests so a new disagreement cannot hide inside it.

| Date | Trade | Verdict | Notes |
|---|---|---|---|
| 2024-07-06 | Mikal Bridges (BKN-NYK) | legal | Five firsts + swap pass Stepien; Milton S&T BYC warning; prior-season TPE absorption |
| 2024-07-08 | DeRozan sign-and-trade (CHI-SAC-SAS) | legal | S&T receiver hard-capped first apron; cap-room absorption; $2M cash |
| 2024-07-19 | Ziaire Williams (MEM-BKN) | legal | Absorbed into $9.5M TPE; created-exception amount netted |
| 2024-10-02 | Towns (MIN-NYK-CHA) | legal | 100% match above first apron; $7.2M cash near limit; room-exception S&T absorptions; preseason rosters |
| 2025-02-01 | Mo Bamba minimum (LAC-UTA) | legal | Minimum exception both ways; expanded-matching trigger |
| 2025-02-02 | Doncic / Davis (DAL-LAL-UTA) | legal | 100% match excl. minimum; kicker waived; room exception; waiver encoded |
| 2025-02-03 | Fox / LaVine (SAC-SAS-CHI) | legal | Partial bonus counted; expanded matching; two waivers encoded; per-player TPE structuring not reconstructed |
| 2025-02-06 | Butler five-team (MIA-GSW-UTA-DET-TOR) | legal | Nine movements; GSW under first-apron hard cap; MIA cash amounts unsourced, omitted |
| 2025-02-06 | Hunter (ATL-CLE) | legal | Hard-cap consequence differs: aggregate matching reports second-apron trigger, per-player structuring hard-capped CLE at first apron |
| 2025-02-06 | Middleton / Kuzma (MIL-WAS-NYK-SAS) | **illegal — data gap** | WAS matching short $71,727: unmodelled likely incentives in Kuzma's outgoing salary. MIL aggregation + cash from above second apron legal because MIL finished below it |
| 2025-06-15 | Bane (MEM-ORL) | legal | June-window Stepien (2025+2026+2028+2030 firsts); next-season hard-cap test not modelled |
| 2025-06-30 | Lakers/Bulls cash for pick rights | legal | $2.5M cash within sourced season limit; draft rights zero salary |
| 2025-07-06 | Durant (PHX-HOU core) | legal | Core of seven-team deal only; exact 100% match; HOU trigger differs (Capela S&T excluded) |
| 2025-07-06 | McCollum / Poole (WAS-NOP-HOU) | legal | 125% expanded matching within $57k of ceiling |
| 2025-07-07 | Holiday / Simons (BOS-POR) | legal | Above second apron taking back less; created exception $4,721,429 |
| 2025-07-07 | Porzingis (BOS-ATL-BKN) | legal | Ducking below second apron; created exception $22,531,707; BKN payroll estimated |
| 2026-02-05 | Davis to Washington (DAL-WAS-CHA) | legal | TPE + non-taxpayer MLE + minimum absorption stack; created-exception amount netted |
| 2026-09-14 | Kawhi returns to Toronto (TOR-LAC) | legal | Kicker waived in full; expanded matching hard-caps TOR at first apron; LAC created exception within $1 of reported |

Bugs replay caught and fixed (0.7.1): offseason/preseason roster maximum
is 21 (not 15) and the 13-man minimum only binds in-season; Stepien's
future-draft window starts after the imminent draft in the June
post-season window; MLE/room/BAE exceptions absorb traded players at
exact amount with hard-cap triggers (`TradeException.kind`); waivers to
make roster room are part of real deals (`side.waivedCount`).

Known disagreements beyond the Middleton data gap: created
trade-exception amounts are netted per team, so they differ from reported
per-player exceptions in multi-player deals (Fox, Davis 2026, Ziaire
Williams, Bridges); and aggregate matching cannot reproduce per-player
structuring consequences (Hunter hard cap, above).

## MCP server (for agents)

This is a lib for agents — nobody types by hand anymore. The MCP surface is
the primary interface; the importable core above stays zero-dependency, and
only the server entry pulls in `@modelcontextprotocol/sdk`.

```json
{
  "mcpServers": {
    "collective-bargaining-agreement": {
      "command": "npx",
      "args": ["-y", "collective-bargaining-agreement-mcp"]
    }
  }
}
```

From a local checkout instead: `"command": "node", "args": ["/path/to/cba-lib/dist/mcp.js"]`
(after `npm run build`).

### Hosted endpoint (streamable HTTP)

The same ten tools over stateless streamable HTTP — no install, agents
connect by URL. Live at the URL below, currently serving 0.8.0; this
0.11.0 build is not deployed there yet (redeploy is a separate step).
See `docs/hosted-endpoint.md` for the standalone-worker setup.

```json
{
  "mcpServers": {
    "collective-bargaining-agreement": {
      "url": "https://starikov.dev/cba-mcp"
    }
  }
}
```

or `claude mcp add --transport http collective-bargaining-agreement https://starikov.dev/cba-mcp`.
GET on the endpoint returns a description JSON. The endpoint is
stateless and read-only over the bundled snapshot (535 KB worker bundle,
142 KB gzipped); `complete_trade` is node-budgeted, and a route-level
rate limit is the suggested abuse guardrail. Self-hosting: the fetch
handler is exported as `handleCbaMcpRequest` from
`collective-bargaining-agreement/http` (Web Standards only — Workers,
Deno, Bun, Node 18+), with a ready `wrangler.toml` in the repo.

Tools:

- **`validate_trade`** — `{ trade }` in (optional `state` overrides the
  built-in snapshot); structured result out: `legal`, `violations` (rule,
  teamId, detail, exact dollar `shortfall`), `warnings`, per-team payrolls,
  and human-readable `explanation` lines.
- **`complete_trade`** — `{ partial, options }` in (optional `state` as
  above; facilitator ids refer to snapshot teams by default); ranked legal
  completions out, each with the full trade, validation result, added
  movements, transparent score breakdown, and value evaluation (see
  "Completion search" and "Value model" above). `options.values`,
  `options.ranking` (`legal`/`balanced`/`value`), `options.dollarsPerWin`
  and `options.expectedSlots` drive fairness ranking. Empty completions
  come with `failure.summary` explaining why.
- **`evaluate_trade`** — `{ trade, options }` in; legality plus per-team
  surplus accounting, imbalance, and fairness label out. Supply
  `options.values` (gross `valueDollars` or `wins` per player id) for a
  real grade; without them the labelled heuristic surplus default
  applies and the result flags it.
- **`league_snapshot`** — snapshot metadata (as-of dates, sources, coverage,
  accuracy tier, known gaps) plus the 30-team payroll table with hard caps,
  apron room, held first-round pick years, and standings. `includeRosters: true` adds
  player lists (ids are slugified names, e.g. `anthony-davis`);
  `includePicks: true` adds draft-pick holdings with ids like
  `tor-2028-r1-1`; `includeDraftRights: true` adds unsigned draft rights
  (ids like `sergio-llull-draft-rights`) and two-way players; `teamIds`
  narrows the response.
- **`explain_rules`** — the 2026-27 constants, matching-band summary, and
  the value-model constants/curve/limits, so an agent can reason about a
  construction before validating or grading it.
- **`demo_davis_trade`** — no input; returns the Toronto/Washington fixture
  with the illegal two-team Davis package and the legal three-team
  construction, inputs and results, plus a value section (labelled
  illustrative caller values, evaluations, legal-vs-balanced completion
  ranking), so an agent can learn the shapes instantly.
- **`replay_validation`** — no input; the 18-real-trade replay table
  (verdicts, accuracy, notes), bugs replay caught, and known
  disagreements. The credibility check for `validate_trade` (see "Replay
  validation" below).
- **`generate_trades`** — `{ options: { focusTeamId, focusPlayerId, ... } }`
  in; ranked unprompted packages out, each legal with fairness evaluation,
  plausibility breakdown (including basketball-fit sub-scores), and
  rationale lines (see "Most-likely-trades generation" above). Heuristic
  plausibility from cap-sheet, contract, health, fit and standings
  signals, with the disclaimer and missing signals in the output
  metadata.
- **`max_incoming_salary`** — `{ payrollBefore, outgoingSalary }` quick
  ceiling check with tier reasoning. A ceiling only; `validate_trade` is
  the authority.
- **`lineup_fit`** (0.18.0) — best-five role coverage before/after a
  trade per team, complementarity vs the remaining roster, minutes
  unlocks, versatility credit (see "Lineup fit" above). Also embedded
  in `evaluate_trade` output.
- **`cap_sheet`** (0.22.0) — future-year cap sheet per team:
  committed money, expirings, options, headroom by season under
  flat/+5% threshold scenarios (see above). `evaluate_trade` also
  returns `capSheetDelta`.
- **`check_signing`** (0.17.0) — free-agent signing check, not a trade:
  `{ options: { teamId, date, minimum | salary, exception?, waivedPlayerSalary? } }`
  in; legality, route (cap room / minimum exception / declared
  exception), prorated cap hit, payroll after, hard-cap room and exact
  shortfall out. A one-year veteran minimum charges the two-year minimum
  figure ($2,449,421 in 2026-27) prorated by days remaining; declared
  MLE/room/BAE use triggers its hard cap; `waivedPlayerSalary` applies
  the buyout-market apron restriction (threshold approximate). When a
  hard cap blocks the signing, `earliestFitDate` is the first date the
  prorated hit fits under it — e.g. Toronto signing DeMar DeRozan at the
  vet minimum on 2026-12-30 is illegal ($963,598 of room vs a ~$1.45M
  hit), earliest fit early Feb 2027. Also exported as `checkSigning`
  from the package root. Snapshot payrolls are Dec 6, 2026-sourced;
  outputs are labelled approximate.

By default the tools run on the built-in snapshot (see "League snapshot"
above); pass your own `state` to override, modelling only the teams and
players in the trade, with `payroll` as Apron Team Salary. The Davis
fixture is the worked example.

## Demo

`npm run demo` — the Anthony Davis scenario:

```
TOR: out $49,116,071, in $58,456,566 (max $54,179,669), payroll $208,051,402 -> $213,291,897, roster 14 -> 13.
WAS: out $58,456,566, in $50,091,071 (max $73,009,041), payroll $194,462,525 -> $190,197,030, roster 15 -> 16.
ILLEGAL [salary-matching] TOR takes back $58,456,566 against $49,116,071 outgoing; the first-apron ceiling (100% matching above the first apron) allows at most $54,179,669. Shortfall: $4,276,897.
ILLEGAL [hard-cap] TOR is hard-capped at the first apron ($209,015,000); resulting payroll $213,291,897 exceeds it. Shortfall: $4,276,897.
ILLEGAL [roster-size] WAS would carry 16 standard contracts; the maximum is 15. 1 player(s) must be waived or rerouted.
Verdict: ILLEGAL — 3 violation(s).
```

A legal three-team construction (both guards + Poeltl out of Toronto, a
cap-room facilitator absorbing Quickley) validates clean in the same demo —
which is why reported Davis constructions needed three teams: even sending
both guards and Poeltl straight to Washington breaks Washington's hard cap
and roster limit.

## Develop

```
npm install   # devDeps only: typescript, @types/node
npm test      # node:test, runs the TypeScript sources directly (Node >= 22.6)
npm run build # tsc -> dist/
npm run demo
```

MIT. Not affiliated with the NBA. Prototype — not legal or cap advice.
