import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blockedPlayers,
  defenceAdjustmentDollars,
  defenceRead,
  generateTrades,
  leagueSnapshot2026_27,
  playerRoles,
} from "../src/index.ts";

const state = leagueSnapshot2026_27();
const find = (id: string) => {
  for (const t of state.teams) for (const p of t.players) if (p.id === id) return p;
  throw new Error(id);
};

test("Battle vs Wiggins: defence data both ways (0.23.0)", () => {
  const battle = defenceRead(find("jamison-battle"));
  const wiggins = defenceRead(find("andrew-wiggins"));
  assert.equal(battle.rapm, -0.7);
  assert.equal(wiggins.rapm, 1.7);
  assert.ok(battle.strength! > wiggins.strength!);
  assert.ok(defenceAdjustmentDollars(find("jamison-battle")) > 0);
  assert.ok(defenceAdjustmentDollars(find("andrew-wiggins")) < 0);
});

test("Scoot strong, Barrett below average, Hunter D is not elite", () => {
  assert.equal(defenceRead(find("scoot-henderson")).rapm, -1.6);
  assert.ok(defenceRead(find("scoot-henderson")).strength! > defenceRead(find("rj-barrett")).strength!);
  assert.equal(defenceRead(find("deandre-hunter")).rapm, 0.7);
});

test("unknown defence is explicit, not zero (Barnes/Martin unqualified)", () => {
  for (const id of ["scottie-barnes", "alijah-martin"]) {
    const r = defenceRead(find(id));
    assert.equal(r.rapm, undefined);
    assert.match(r.label, /unknown/);
    assert.equal(defenceAdjustmentDollars(find(id)), 0);
  }
});

test("defensive roles RAPM-scaled; Battle blocked score boosted", () => {
  const scoot = playerRoles(find("scoot-henderson"));
  assert.ok(scoot.credibleRoles.includes("point-of-attack-defence"));
  const tor = blockedPlayers(state, "TOR");
  const battle = tor.find((b) => b.playerId === "jamison-battle");
  assert.ok(battle && battle.score > 0.639, `battle ${battle?.score}`);
  assert.match(battle!.detail, /def RAPM -0.7/);
});

test("Toronto generation sanity with defence (Hunter leads, Scoot mid-pack)", () => {
  const g = generateTrades(state, { focusTeamId: "TOR", maxResults: 100 });
  assert.equal(g.trades[0].headline.playerId, "deandre-hunter");
  const scoot = g.trades.findIndex((t) => JSON.stringify(t).includes("scoot-henderson"));
  assert.ok(scoot >= 0 && scoot < 15, `scoot rank ${scoot + 1}`);
});
