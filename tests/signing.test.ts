import assert from "node:assert/strict";
import { test } from "node:test";
import { leagueSnapshot2026_27 } from "../src/data/2026-27.ts";
import { checkSigning } from "../src/signing.ts";
import { callTool, TOOLS } from "../src/tools.ts";

test("DeRozan to Toronto at the vet minimum on Dec 30 is illegal (hard cap)", () => {
  const r = checkSigning(leagueSnapshot2026_27(), {
    teamId: "TOR",
    date: "2026-12-30",
    minimum: true,
    waivedPlayerSalary: 3_870_000,
  });
  assert.equal(r.legal, false);
  assert.equal(r.route, "minimum-exception");
  assert.equal(r.hardCapRoomBefore, 963_598);
  assert.ok(r.capHit > 1_400_000 && r.capHit < 1_500_000, `capHit ${r.capHit}`);
  const hc = r.violations.find((v) => v.rule === "hard-cap");
  assert.ok(hc);
  assert.ok(hc.shortfall! > 400_000 && hc.shortfall! < 550_000);
  assert.equal(r.rosterBefore, 14);
  assert.ok(r.earliestFitDate);
  assert.ok(r.earliestFitDate! >= "2027-02-01" && r.earliestFitDate! <= "2027-02-10",
    `earliestFitDate ${r.earliestFitDate}`);
});

test("earliest fit date actually fits, and the day before does not", () => {
  const s = leagueSnapshot2026_27();
  const r = checkSigning(s, { teamId: "TOR", date: "2026-12-30", minimum: true });
  const fit = checkSigning(s, { teamId: "TOR", date: r.earliestFitDate!, minimum: true });
  assert.equal(fit.legal, true);
  const dayBefore = new Date(Date.parse(r.earliestFitDate!) - 86_400_000)
    .toISOString().slice(0, 10);
  const before = checkSigning(s, { teamId: "TOR", date: dayBefore, minimum: true });
  assert.equal(before.legal, false);
});

test("legal minimum signing for a team with room and a roster spot", () => {
  // Chicago: payroll well under its first-apron hard cap, 14 on roster.
  const r = checkSigning(leagueSnapshot2026_27(), {
    teamId: "CHI",
    date: "2026-12-30",
    minimum: true,
  });
  assert.equal(r.legal, true);
  assert.equal(r.route, "minimum-exception");
  assert.equal(r.payrollAfter, r.payrollBefore + r.capHit);
  assert.equal(r.earliestFitDate, null);
});

test("full roster blocks a signing", () => {
  const r = checkSigning(leagueSnapshot2026_27(), {
    teamId: "BKN", // 15 standard contracts in the snapshot
    date: "2026-12-30",
    minimum: true,
  });
  assert.equal(r.legal, false);
  assert.ok(r.violations.some((v) => v.rule === "roster-size"));
});

test("declared exception triggers its hard cap", () => {
  const s = leagueSnapshot2026_27();
  const bkn = s.teams.find((t) => t.id === "BKN")!;
  bkn.rosterCount = 14; // open a spot; Brooklyn has no hard cap
  const r = checkSigning(s, {
    teamId: "BKN",
    date: "2026-12-30",
    salary: 10_000_000,
    exception: { kind: "non-taxpayer-mle", amount: 12_000_000 },
  });
  assert.equal(r.route, "non-taxpayer-mle");
  assert.equal(r.hardCapBefore, null);
  assert.equal(r.hardCapAfter, "first");
  assert.ok(r.warnings.some((w) => w.rule === "hard-cap-triggered"));
  assert.equal(r.legal, true);
});

test("exception amount below the prorated hit is a violation", () => {
  const s = leagueSnapshot2026_27();
  s.teams.find((t) => t.id === "BKN")!.rosterCount = 14;
  const r = checkSigning(s, {
    teamId: "BKN",
    date: "2026-12-30",
    salary: 10_000_000,
    exception: { kind: "bae", amount: 1_000_000 },
  });
  assert.equal(r.legal, false);
  assert.ok(r.violations.some((v) => v.rule === "exception-amount"));
});

test("buyout-market restriction bars an above-apron team", () => {
  const s = leagueSnapshot2026_27();
  const tor = s.teams.find((t) => t.id === "TOR")!;
  tor.payroll = s.constants.firstApron + 1_000_000; // above first apron
  tor.hardCap = null;
  const r = checkSigning(s, {
    teamId: "TOR",
    date: "2027-03-01",
    minimum: true,
    waivedPlayerSalary: 25_000_000,
  });
  assert.equal(r.legal, false);
  assert.ok(r.violations.some((v) => v.rule === "buyout-apron-restriction"));
});

test("MCP tool check_signing is listed and callable", () => {
  assert.ok(TOOLS.some((t) => t.name === "check_signing"));
  assert.equal(TOOLS.length, 13);
  const res = callTool("check_signing", {
    options: { teamId: "TOR", date: "2026-12-30", minimum: true },
  });
  assert.ok(!res.isError);
  const payload = JSON.parse(res.content[0]!.text);
  assert.equal(payload.legal, false);
  assert.equal(payload.hardCapRoomBefore, 963_598);
});
