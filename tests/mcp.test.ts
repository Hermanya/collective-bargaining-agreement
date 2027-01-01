import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { torontoWashingtonFixture } from "../src/fixture.ts";

/** Minimal JSON-RPC over stdio client for the MCP smoke test. */
function startServer() {
  const proc = spawn(process.execPath, ["src/mcp.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map<number, (msg: any) => void>();
  const rl = createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined && pending.has(msg.id)) {
      pending.get(msg.id)!(msg);
      pending.delete(msg.id);
    }
  });
  let nextId = 1;
  const send = (method: string, params?: unknown) =>
    new Promise<any>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const notify = (method: string) =>
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
  return { proc, send, notify };
}

test("MCP server: initialize, tools/list, validate_trade Davis fixture", async () => {
  const { proc, send, notify } = startServer();
  try {
    const init = await send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "smoke-test", version: "0.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "collective-bargaining-agreement");
    notify("notifications/initialized");

    const list = await send("tools/list");
    const names = list.result.tools.map((t: any) => t.name);
    assert.deepEqual(names, [
      "validate_trade",
      "complete_trade",
      "evaluate_trade",
      "league_snapshot",
      "explain_rules",
      "demo_davis_trade",
      "replay_validation",
      "generate_trades",
      "max_incoming_salary",
      "lineup_fit",
      "check_signing",
      "cap_sheet",
      "waive_savings",
      "absorption_options",
      "sign_and_trade_options",
    ]);
    for (const tool of list.result.tools) {
      assert.ok(tool.description.length > 50, `${tool.name} needs a real description`);
      assert.equal(tool.inputSchema.type, "object");
    }

    const call = await send("tools/call", {
      name: "validate_trade",
      arguments: {
        state: torontoWashingtonFixture(),
        trade: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
            { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
          ],
        },
      },
    });
    const payload = call.result.structuredContent;
    assert.equal(payload.legal, false);
    const hardCap = payload.violations.find((v: any) => v.rule === "hard-cap");
    assert.ok(hardCap, "expected a hard-cap violation");
    assert.equal(hardCap.shortfall, 4_276_897);

    const complete = await send("tools/call", {
      name: "complete_trade",
      arguments: {
        state: torontoWashingtonFixture(),
        partial: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: [] },
            { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
          ],
          playerDestinations: { "anthony-davis": "TOR" },
        },
        options: {
          allowFacilitatorTeams: ["CAP"],
          protectedPlayerIds: ["kawhi-leonard", "scottie-barnes"],
          maxResults: 3,
        },
      },
    });
    const completionPayload = complete.result.structuredContent;
    assert.ok(completionPayload.completions.length >= 1, "expected legal completions");
    const top = completionPayload.completions[0];
    assert.equal(top.validation.legal, true);
    assert.equal(top.trade.playerDestinations["anthony-davis"], "TOR");
    assert.ok(top.addedMovements.length >= 1);
    assert.ok(
      top.addedMovements.every(
        (m: any) => !["kawhi-leonard", "scottie-barnes"].includes(m.playerId),
      ),
      "protected player suggested over MCP",
    );
    assert.equal(typeof top.score, "number");
    assert.ok(top.scoreBreakdown.addedPlayers.points > 0);
    assert.ok(completionPayload.diagnostics.nodesVisited > 0);

    // Default state: no state passed, snapshot serves the Davis verdict.
    const snapCall = await send("tools/call", {
      name: "validate_trade",
      arguments: {
        trade: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
            { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
          ],
        },
      },
    });
    assert.equal(snapCall.result.structuredContent.legal, false);
    assert.equal(
      snapCall.result.structuredContent.violations.find((v: any) => v.rule === "hard-cap")
        .shortfall,
      4_276_897,
    );

    const league = await send("tools/call", {
      name: "league_snapshot",
      arguments: { teamIds: ["TOR"], includeRosters: true },
    });
    const leaguePayload = league.result.structuredContent;
    assert.equal(leaguePayload.meta.asOf, "2026-12-31");
    assert.equal(leaguePayload.teams.length, 1);
    assert.equal(leaguePayload.teams[0].payroll, 208_051_402);
    assert.equal(leaguePayload.teams[0].hardCap, "first");
    assert.ok(
      leaguePayload.teams[0].players.some((p: any) => p.id === "kawhi-leonard"),
      "roster should carry player ids",
    );

    // Picks on the snapshot: Toronto holdings + Stepien via pickMovements.
    const leaguePicks = await send("tools/call", {
      name: "league_snapshot",
      arguments: { teamIds: ["TOR"], includePicks: true },
    });
    const torPicks = leaguePicks.result.structuredContent.teams[0].picks;
    assert.ok(torPicks.some((p: any) => p.id === "tor-2028-r1-1"), "pick ids exposed");
    assert.deepEqual(leaguePicks.result.structuredContent.teams[0].heldFirstRoundYears, [
      2027, 2028, 2029, 2030, 2032,
    ]);

    const stepien = await send("tools/call", {
      name: "validate_trade",
      arguments: {
        trade: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: [] },
            { teamId: "WAS", outgoingPlayerIds: [] },
          ],
          pickMovements: [
            { pickId: "tor-2028-r1-1", fromTeamId: "TOR", toTeamId: "WAS" },
            { pickId: "tor-2029-r1-1", fromTeamId: "TOR", toTeamId: "WAS" },
          ],
        },
      },
    });
    assert.equal(stepien.result.structuredContent.legal, false);
    assert.ok(
      stepien.result.structuredContent.violations.some((v: any) => v.rule === "stepien"),
    );

    // evaluate_trade: caller values grade the illegal package; balanced
    // completion ranking keeps Barnes out of the top spot.
    const evaluated = await send("tools/call", {
      name: "evaluate_trade",
      arguments: {
        state: torontoWashingtonFixture(),
        trade: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: ["jakob-poeltl", "rj-barrett"] },
            { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
          ],
        },
        options: {
          values: {
            "anthony-davis": { valueDollars: 55_000_000 },
            "rj-barrett": { valueDollars: 27_000_000 },
            "jakob-poeltl": { valueDollars: 18_000_000 },
          },
        },
      },
    });
    const evalPayload = evaluated.result.structuredContent;
    assert.equal(evalPayload.legal, false);
    assert.ok(evalPayload.imbalanceDollars > 0);
    assert.equal(evalPayload.valuation.usedDefaultValuation, false);
    assert.ok(evalPayload.teams.find((t: any) => t.teamId === "WAS").netSurplus > 0);

    const valuedComplete = await send("tools/call", {
      name: "complete_trade",
      arguments: {
        state: torontoWashingtonFixture(),
        partial: {
          sides: [
            { teamId: "TOR", outgoingPlayerIds: [] },
            { teamId: "WAS", outgoingPlayerIds: ["anthony-davis"] },
          ],
          playerDestinations: { "anthony-davis": "TOR" },
        },
        options: {
          allowFacilitatorTeams: ["CAP"],
          maxResults: 3,
          values: {
            "anthony-davis": { valueDollars: 55_000_000 },
            "scottie-barnes": { valueDollars: 60_000_000 },
            "immanuel-quickley": { valueDollars: 30_000_000 },
            "rj-barrett": { valueDollars: 27_000_000 },
            "jakob-poeltl": { valueDollars: 18_000_000 },
            "kawhi-leonard": { valueDollars: 45_000_000 },
          },
        },
      },
    });
    const valuedPayload = valuedComplete.result.structuredContent;
    assert.equal(valuedPayload.diagnostics.ranking, "balanced");
    assert.deepEqual(
      valuedPayload.completions[0].addedMovements.map((m: any) => m.playerId).sort(),
      ["immanuel-quickley", "rj-barrett"],
    );
    assert.ok(valuedPayload.completions[0].value.imbalanceDollars > 0);
    assert.ok(valuedPayload.completions[0].scoreBreakdown.value.points > 0);

    const replay = await send("tools/call", { name: "replay_validation", arguments: {} });
    assert.equal(replay.result.structuredContent.summary.trades, 18);
    assert.equal(replay.result.structuredContent.summary.legal, 17);
    assert.equal(replay.result.structuredContent.trades.length, 18);
    assert.ok(
      replay.result.structuredContent.trades.some(
        (t: any) => t.slug === "doncic-davis-2025-02-02" && t.verdict === "legal",
      ),
    );

    const generated = await send("tools/call", {
      name: "generate_trades",
      arguments: {
        options: { focusTeamId: "TOR", focusPlayerId: "anthony-davis", maxResults: 3 },
      },
    });
    const generatedPayload = generated.result.structuredContent;
    assert.ok(generatedPayload.trades.length >= 1, "expected generated trades");
    assert.equal(generatedPayload.trades[0].headline.playerId, "anthony-davis");
    assert.equal(generatedPayload.trades[0].headline.toTeamId, "TOR");
    assert.equal(generatedPayload.trades[0].validation.legal, true);
    assert.ok(generatedPayload.trades[0].rationale.length >= 3);
    assert.match(generatedPayload.diagnostics.disclaimer, /not reporting/);

    const demo = await send("tools/call", { name: "demo_davis_trade", arguments: {} });
    assert.equal(demo.result.structuredContent.illegalTwoTeam.result.legal, false);
    assert.equal(demo.result.structuredContent.legalThreeTeam.result.legal, true);
    assert.equal(
      demo.result.structuredContent.value.legalThreeTeam.fairness.label,
      "lean",
    );
  } finally {
    proc.kill();
  }
});
