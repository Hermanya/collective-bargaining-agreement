import { torontoWashingtonFixture } from "../src/fixture.ts";
import { validateTrade } from "../src/validate.ts";

const state = torontoWashingtonFixture();

console.log("=== Poeltl + Barrett for Anthony Davis (two-team) ===\n");
const illegal = validateTrade(state, {
  sides: [
    { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
    { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
  ],
});
console.log(illegal.explanation.join("\n"));

console.log("\n=== Three-team construction (both guards + Poeltl, facilitator absorbs Quickley) ===\n");
const legal = validateTrade(state, {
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
});
console.log(legal.explanation.join("\n"));

import { completeTrade } from "../src/complete.ts";
import { evaluateTrade } from "../src/value.ts";

// Illustrative caller values (gross $), labelled as such: Barnes well
// above salary, Davis below his. Not a rating system.
const illustrativeValues = {
  "anthony-davis": { valueDollars: 55_000_000 },
  "scottie-barnes": { valueDollars: 60_000_000 },
  "kawhi-leonard": { valueDollars: 45_000_000 },
  "immanuel-quickley": { valueDollars: 30_000_000 },
  "rj-barrett": { valueDollars: 27_000_000 },
  "jakob-poeltl": { valueDollars: 18_000_000 },
};
console.log("\n=== Value: Davis partial, legal vs balanced ranking (illustrative values) ===\n");
for (const ranking of ["legal", "balanced"] as const) {
  const { completions } = completeTrade(
    state,
    {
      sides: [
        { teamId: "TOR", outgoingPlayerIds: [] },
        { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
      ],
      playerDestinations: { "anthony-davis": "TOR" },
    },
    { allowFacilitatorTeams: ["CAP"], maxResults: 3, values: illustrativeValues, ranking },
  );
  console.log(`ranking=${ranking}`);
  for (const c of completions) {
    console.log(
      `  score ${c.score}: ${c.addedMovements.map((m) => `${m.playerId} -> ${m.toTeamId}`).join(", ")}` +
        ` | imbalance $${c.value.imbalanceDollars.toLocaleString("en-US")} (${c.value.fairness.label})`,
    );
  }
}
const barnesEvaluation = evaluateTrade(
  state,
  {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "scottie-barnes"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
      { teamId: "CAP", outgoingPlayerIds: [] },
    ],
    playerDestinations: {
      "anthony-davis": "TOR",
      "jakob-poeltl": "CAP",
      "scottie-barnes": "WAS",
    },
  },
  { values: illustrativeValues },
);
console.log("\nPoeltl + Barnes completion, evaluated:");
console.log(barnesEvaluation.explanation.join("\n"));
