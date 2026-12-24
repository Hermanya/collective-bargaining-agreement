# Hosted MCP endpoint — deployment notes

Status: **built and locally verified, not deployed.** Herman approves the
actual deploy separately. Nothing in this package deploys on publish.

## What it is

`src/http.ts` is a stateless streamable-HTTP MCP endpoint (fetch-handler
shaped, Web Standards only — no Node APIs) serving the same eight tools as
the stdio server. Tool definitions/handlers are shared in `src/tools.ts`;
`src/server.ts` wires them into the SDK `Server`; `src/mcp.ts` (stdio) and
`src/http.ts` (HTTP) are thin transports. It uses the SDK's
`WebStandardStreamableHTTPServerTransport` with `sessionIdGenerator:
undefined` (stateless, one server per request) and `enableJsonResponse:
true` (plain JSON replies, no SSE stream held open) — the same transport
the starikov.dev worker already uses for `/mcp`, minus sessions.

GET returns a description JSON (same convention as starikov.dev/mcp);
POST speaks MCP; OPTIONS answers CORS preflight (`*`, read-only tools).

## Bundle size (measured Dec 24, 2026)

esbuild bundle of `src/http.ts` (browser platform, minified):
**535,034 bytes, 141,512 bytes gzipped.** Composition: league snapshot
data ~149 KB, tool schemas/handlers ~34 KB, engine
(validate/complete/value/replay) ~56 KB, SDK + zod + ajv the rest.
Comfortably inside Workers limits either way it deploys.

## Option A (recommended): standalone worker + route

Keeps the site worker small ("keep it this small" — website AGENTS.md),
deploys independently of site pushes, and snapshot refreshes redeploy
only this worker.

1. In `wrangler.toml` (this package), uncomment the `routes` block so the
   worker claims `starikov.dev/cba-mcp` (+ `/*`). The route wins over the
   site worker for that path only.
2. `npx wrangler deploy` from this directory (wrangler is not a package
   dependency; npx fetches it, or install globally).
3. Verify: `curl https://starikov.dev/cba-mcp` (description JSON), then
   an MCP `initialize` POST (see smoke sequence below).
4. Optional: Cloudflare rate-limiting rule on the route (~60 req/min/IP).
   The endpoint is stateless and read-only; `complete_trade` is the only
   CPU-heavy tool and is bounded by `maxSearchNodes` (default 20,000
   validations, ~seconds worst case — Workers CPU limits are the real
   ceiling; consider capping `maxSearchNodes` server-side if abuse shows).

Rollback: delete the route (or the worker) in the Cloudflare dashboard;
the site worker is untouched throughout.

## Option B: mount on the existing starikov.dev worker

One worker, one deploy — but it adds ~535 KB (minified) to the site
worker bundle and couples snapshot refreshes to site deploys. Requires
the package published to npm first (or a workspace/file dependency).

In `~/workspace/repos/personal-website`:

```sh
npm install collective-bargaining-agreement
```

Patch to `worker.js` (not applied):

```diff
 import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
 import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
 import { z } from "zod";
+import { handleCbaMcpRequest } from "collective-bargaining-agreement/http";
 ...
     if (url.pathname === "/mcp") {
       return handleMcp(request, env);
     }
+
+    if (url.pathname === "/cba-mcp") {
+      return handleCbaMcpRequest(request);
+    }
```

Then the usual site deploy (push to `main`). Note the website pins
`@modelcontextprotocol/sdk ^1.30.1` while this package uses `^1.32.3`;
npm will nest a second copy unless the site bumps — another small push
toward Option A.

## Local verification (done Dec 24, 2026)

No wrangler/miniflare in this environment, so verification was a
fetch-handler harness (`tests/http.test.ts`, part of `npm test`) plus the
actual minified esbuild bundle driven as a worker `fetch` in Node:

- `initialize` → 200, `serverInfo {name:
  "collective-bargaining-agreement", version: "0.7.1"}`
- `tools/list` → 200, all 8 tools: validate_trade, complete_trade,
  evaluate_trade, league_snapshot, explain_rules, demo_davis_trade,
  replay_validation, max_incoming_salary
- `tools/call validate_trade` (Poeltl+Barrett for Davis, snapshot) →
  `legal: false`, violations `salary-matching:8376897
  hard-cap:8376897 roster-size:1` — identical to stdio/fixture
- `tools/call league_snapshot` (TOR, WAS) → payrolls 208051402 /
  194462525
- `GET /cba-mcp` → 200 description JSON; `OPTIONS` → 204 + CORS

`npx wrangler dev` should be run once before first deploy to confirm
under workerd itself (the bundle uses only Web Standards APIs, so no
surprises expected; the SDK transport is the same one starikov.dev/mcp
runs in production).

## Client config once live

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
