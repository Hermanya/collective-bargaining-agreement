import assert from "node:assert/strict";
import { test } from "node:test";
import { torontoWashingtonFixture } from "../src/fixture.ts";
import { validateTrade } from "../src/validate.ts";

test("Davis to Toronto for Poeltl + Barrett is illegal: hard cap and matching", () => {
  const state = torontoWashingtonFixture();
  const result = validateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  });

  assert.equal(result.legal, false);
  const tor = result.violations.filter((v) => v.teamId === "TOR");
  const hardCap = tor.find((v) => v.rule === "hard-cap");
  const matching = tor.find((v) => v.rule === "salary-matching");
  assert.ok(hardCap, "expected a hard-cap violation for TOR");
  assert.ok(matching, "expected a salary-matching violation for TOR");
  // Apron payroll: 208,051,402 - (49,116,071 salary + 4,100,000 unlikely
  // bonuses, Art. VII §2(e)(1)(i)) + 58,456,566 = 213,291,897; over the
  // 209,015,000 first-apron hard cap by 4,276,897.
  assert.equal(hardCap.shortfall, 4_276_897);
  assert.equal(matching.shortfall, 4_276_897);
  assert.equal(result.resultingPayrolls["TOR"], 213_291_897);
});

test("Davis to Toronto for Poeltl + Quickley is also illegal", () => {
  const state = torontoWashingtonFixture();
  const result = validateTrade(state, {
    sides: [
      { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "immanuel-quickley"] },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  });
  assert.equal(result.legal, false);
  const hardCap = result.violations.find((v) => v.teamId === "TOR" && v.rule === "hard-cap");
  assert.ok(hardCap);
  // Apron payroll: 208,051,402 - (52,000,000 + 3,000,000 unlikely) +
  // 58,456,566 = 211,507,968; over by 2,492,968.
  assert.equal(hardCap.shortfall, 2_492_968);
});

test("both guards + Poeltl straight to Washington breaks Washington's hard cap and roster", () => {
  const state = torontoWashingtonFixture();
  const result = validateTrade(state, {
    sides: [
      {
        teamId: "TOR",
        outgoingPlayerIds: ["jakob-poeltl", "rj-barrett", "immanuel-quickley"],
      },
      { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
    ],
  });
  assert.equal(result.legal, false);
  // Toronto's side is fine now; Washington's is not. This is why reported
  // constructions needed a third team.
  assert.equal(result.violations.filter((v) => v.teamId === "TOR").length, 0);
  const wasRules = result.violations.filter((v) => v.teamId === "WAS").map((v) => v.rule);
  assert.ok(wasRules.includes("hard-cap"), `expected WAS hard-cap, got ${wasRules}`);
  assert.ok(wasRules.includes("roster-size"), `expected WAS roster-size, got ${wasRules}`);
});

test("three-team construction with a cap-room facilitator is legal", () => {
  const state = torontoWashingtonFixture();
  const result = validateTrade(state, {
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

  assert.deepEqual(result.violations, []);
  assert.equal(result.legal, true);
  // TOR apron: 208,051,402 - (81,616,071 + 6,600,000 unlikely) +
  // (58,456,566 + 5,000,000) = 183,291,897
  assert.equal(result.resultingPayrolls["TOR"], 183_291_897);
});
