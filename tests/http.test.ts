/**
 * Hosted-endpoint harness: drives src/http.ts's fetch handler directly
 * (no network, no wrangler) through initialize -> tools/list ->
 * validate_trade -> league_snapshot, the same sequence a remote MCP
 * client performs against the deployed worker.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { handleCbaMcpRequest } from "../src/http.ts";

const URL_ = "https://starikov.dev/cba-mcp";
let nextId = 1;

async function rpc(method: string, params?: unknown) {
  const response = await handleCbaMcpRequest(
    new Request(URL_, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
    }),
  );
  assert.equal(response.status, 200, `${method} HTTP status`);
  const body = (await response.json()) as {
    result?: Record<string, unknown>;
    error?: unknown;
  };
  assert.equal(body.error, undefined, `${method} JSON-RPC error`);
  return body.result!;
}

test("GET describes the endpoint; OPTIONS answers CORS preflight", async () => {
  const get = await handleCbaMcpRequest(new Request(URL_));
  assert.equal(get.status, 200);
  const info = (await get.json()) as { name: string; tools: string[] };
  assert.equal(info.name, "collective-bargaining-agreement");
  assert.equal(info.tools.length, 15);

  const options = await handleCbaMcpRequest(
    new Request(URL_, { method: "OPTIONS" }),
  );
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-origin"), "*");
});

test("initialize -> tools/list -> validate_trade -> league_snapshot", async () => {
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "http-harness", version: "0.0.0" },
  });
  const serverInfo = init.serverInfo as { name: string; version: string };
  assert.equal(serverInfo.name, "collective-bargaining-agreement");

  const list = await rpc("tools/list");
  const tools = list.tools as { name: string }[];
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    [
      "absorption_options",
      "cap_sheet",
      "check_signing",
      "complete_trade",
      "demo_davis_trade",
      "evaluate_trade",
      "explain_rules",
      "generate_trades",
      "league_snapshot",
      "lineup_fit",
      "max_incoming_salary",
      "replay_validation",
      "sign_and_trade_options",
      "validate_trade",
      "waive_savings",
    ],
  );

  // Davis two-team package on the built-in snapshot: illegal, exact
  // hard-cap shortfall — same verdict as the stdio server and fixture.
  const validate = await rpc("tools/call", {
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
  const verdict = validate.structuredContent as {
    legal: boolean;
    violations: { rule: string; shortfall?: number }[];
  };
  assert.equal(verdict.legal, false);
  assert.ok(
    verdict.violations.some(
      (v) => v.rule === "hard-cap" && v.shortfall === 4_276_897,
    ),
    "hard-cap violation with $4,276,897 shortfall",
  );

  const snapshot = await rpc("tools/call", {
    name: "league_snapshot",
    arguments: { teamIds: ["TOR"] },
  });
  const snap = snapshot.structuredContent as {
    teams: { teamId: string; payroll: number }[];
  };
  assert.equal(snap.teams.length, 1);
  assert.equal(snap.teams[0]!.payroll, 208_051_402);
});
