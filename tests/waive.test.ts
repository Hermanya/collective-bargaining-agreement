import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { checkSigning } from "../src/signing.ts";
import { callTool, TOOLS } from "../src/tools.ts";
import { guaranteeLevers, waiveSavings } from "../src/waive.ts";

// TJD: $2,406,205, non-guaranteed until Jan 10, 2027 (contract notes;
// Hoops Rumors list conflicts — labelled in snapshot metadata).
// Season Oct 20-Apr 11 = 174 days; Dec 31 is day 73.

test("waiving TJD on Dec 31: exact dead money, savings, hard-cap room", () => {
  const r = waiveSavings(leagueSnapshot2026_27(), "TOR", "trayce-jackson-davis", "2026-12-31");
  assert.equal(r.guaranteeStatus, "non-guaranteed");
  assert.equal(r.guaranteeDate, "2027-01-10");
  assert.equal(r.waiveByDate, "2027-01-07");
  assert.equal(r.clearsWaiversDate, "2027-01-02");
  assert.equal(r.earnedToDate, 1_009_500);
  assert.equal(r.deadMoneyThisSeason, 1_009_500);
  assert.equal(r.savings, 1_396_705);
  assert.equal(r.payrollBefore, 208_051_402);
  assert.equal(r.payrollAfter, 206_654_697);
  assert.equal(r.hardCapRoomBefore, 963_598);
  assert.equal(r.hardCapRoomAfter, 2_360_303);
  assert.equal(r.rosterBefore, 14);
  assert.equal(r.rosterAfter, 13);
  assert.equal(r.stretch.eligible, false);
});

test("Jan 7 still saves; Jan 8 is too late (clears on guarantee date)", () => {
  const s = leagueSnapshot2026_27();
  const jan7 = waiveSavings(s, "TOR", "trayce-jackson-davis", "2027-01-07");
  assert.equal(jan7.clearsWaiversDate, "2027-01-09");
  assert.equal(jan7.deadMoneyThisSeason, 1_106_301);
  assert.equal(jan7.savings, 1_299_904);
  const jan8 = waiveSavings(s, "TOR", "trayce-jackson-davis", "2027-01-08");
  assert.equal(jan8.clearsWaiversDate, "2027-01-10");
  assert.equal(jan8.deadMoneyThisSeason, 2_406_205);
  assert.equal(jan8.savings, 0);
  const jan10 = waiveSavings(s, "TOR", "trayce-jackson-davis", "2027-01-10");
  assert.equal(jan10.savings, 0);
});

test("waive-to-sign: DeRozan minimum fits Dec 31 after waiving TJD", () => {
  const s = leagueSnapshot2026_27();
  const blocked = checkSigning(s, { teamId: "TOR", date: "2026-12-31", minimum: true, waivedPlayerSalary: 3_870_000 });
  assert.equal(blocked.legal, false);
  const r = checkSigning(s, {
    teamId: "TOR",
    date: "2026-12-31",
    minimum: true,
    waivedPlayerSalary: 3_870_000,
    waivePlayerId: "trayce-jackson-davis",
  });
  assert.equal(r.legal, true);
  assert.equal(r.capHit, 1_435_867);
  assert.equal(r.payrollBefore, 206_654_697);
  assert.equal(r.payrollAfter, 208_090_564);
  assert.equal(r.hardCapRoomBefore, 2_360_303);
  assert.equal(r.rosterAfter, 14);
  assert.equal(r.waivePath?.savings, 1_396_705);
  assert.ok(r.explanation.some((e) => e.startsWith("Waive-to-sign:")));
});

test("partial guarantee floor binds when protection exceeds earned", () => {
  // Niang: $2,449,421 salary, $1,838,009 protected; earned by Dec 31
  // is ~$1.03M, so dead money is the protection.
  const r = waiveSavings(leagueSnapshot2026_27(), "GSW", "georges-niang", "2026-12-31");
  assert.equal(r.guaranteeStatus, "partially-guaranteed");
  assert.equal(r.deadMoneyThisSeason, 1_838_009);
  assert.equal(r.savings, 2_449_421 - 1_838_009);
});

test("big partial: Robinson savings are earned-bound, not protection-bound", () => {
  const r = waiveSavings(leagueSnapshot2026_27(), "DET", "duncan-robinson", "2026-12-31");
  assert.equal(r.guaranteedAmount, 2_000_000);
  assert.equal(r.earnedToDate, 6_709_689);
  assert.equal(r.deadMoneyThisSeason, 6_709_689);
  assert.equal(r.savings, 15_992_957 - 6_709_689);
  assert.equal(r.stretch.eligible, "conditional"); // 2 years, future guarantee unknown
});

test("fully guaranteed waive saves nothing; unknown asserts nothing", () => {
  const s = leagueSnapshot2026_27();
  const r = waiveSavings(s, "TOR", "rj-barrett", "2026-12-31");
  assert.equal(r.guaranteeStatus, "fully-guaranteed");
  assert.equal(r.savings, 0);
  assert.equal(r.deadMoneyThisSeason, r.salary);
  // Contract-gap player has no guarantee modelled.
  const gap = waiveSavings(s, "SAC", "dylan-cardwell", "2026-12-31");
  assert.equal(gap.guaranteeStatus, "unknown");
  assert.equal(gap.savings, 0);
});

test("guarantee levers list Jan 7 decisions per team", () => {
  const s = leagueSnapshot2026_27();
  const tor = guaranteeLevers(s, "TOR", "2026-12-31");
  assert.equal(tor.length, 1);
  assert.equal(tor[0]!.playerId, "trayce-jackson-davis");
  const gsw = guaranteeLevers(s, "GSW", "2026-12-31");
  assert.equal(gsw.length, 3);
  assert.ok(gsw.every((l) => l.savings > 0));
  // After waive-by, no levers.
  assert.equal(guaranteeLevers(s, "TOR", "2027-01-08").length, 0);
  assert.equal(guaranteeLevers(s, "BOS", "2026-12-31").length, 0);
});

test("snapshot guarantee coverage: 12 non + 10 partial, TJD conflict labelled", () => {
  const s = leagueSnapshot2026_27();
  let non = 0, partial = 0, full = 0, unknown = 0;
  for (const t of s.teams) for (const p of t.players) {
    const g = p.contract?.guarantee;
    if (!g) unknown += 1;
    else if (g.status === "non-guaranteed") non += 1;
    else if (g.status === "partially-guaranteed") partial += 1;
    else full += 1;
  }
  assert.equal(non, 12); // Anthony Gill waived Dec 31 in the Davis trade
  assert.equal(partial, 10);
  assert.equal(full, 410);
  assert.equal(unknown, 2);
  const tjd = s.teams.find((t) => t.id === "TOR")!.players.find((p) => p.id === "trayce-jackson-davis")!;
  assert.match(tjd.contract!.guarantee!.note!, /SOURCE CONFLICT/);
});

test("waive_savings MCP tool: player and levers modes", async () => {
  assert.ok(TOOLS.some((t) => t.name === "waive_savings"));
  const one = await callTool("waive_savings", { teamId: "TOR", playerId: "trayce-jackson-davis", date: "2026-12-31" });
  const payload = JSON.parse((one as any).content[0].text);
  assert.equal(payload.savings, 1_396_705);
  const levers = await callTool("waive_savings", { teamId: "DET", date: "2026-12-31" });
  const lp = JSON.parse((levers as any).content[0].text);
  assert.equal(lp.levers[0].playerId, "duncan-robinson");
});
