/**
 * Hosted MCP endpoint: stateless streamable HTTP, Cloudflare Workers
 * fetch-handler shaped. Same eight tools as the stdio server, via the
 * shared definitions/handlers in src/tools.ts and the SDK's
 * WebStandardStreamableHTTPServerTransport (Web Standards only — no
 * Node APIs — so it runs on Workers, Deno, Bun, or Node 18+).
 *
 * Stateless by design: one Server + transport per request, no sessions,
 * no storage. Every tool is read-only and deterministic over the bundled
 * league snapshot, so responses are cacheable in principle and abuse
 * surface is just CPU (complete_trade is node-budgeted; see tools.ts).
 *
 * Deploy options (docs/hosted-endpoint.md): standalone worker from
 * wrangler.toml in this package, or mounted at /cba-mcp on the existing
 * starikov.dev worker.
 */
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createCbaServer } from "./server.ts";
import { SERVER_INFO, TOOLS } from "./tools.ts";

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, mcp-session-id, mcp-protocol-version, last-event-id",
  "access-control-expose-headers": "mcp-session-id, mcp-protocol-version",
} as const;

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
}

/**
 * Handle one MCP HTTP request. Mount at any path; routing is the host's
 * job. GET returns a human/agent-readable description (same convention as
 * starikov.dev/mcp); POST speaks streamable HTTP; OPTIONS answers CORS
 * preflight for browser-based clients.
 */
export async function handleCbaMcpRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (request.method === "GET") {
    return withCors(
      Response.json({
        name: SERVER_INFO.name,
        version: SERVER_INFO.version,
        transport: "streamable-http",
        stateless: true,
        description:
          "NBA CBA trade validation, completion, and surplus-value " +
          "evaluation for AI agents: structured violations with exact " +
          "dollar shortfalls, ranked legal completions, fairness grades, " +
          "on a built-in dated 2026-27 league snapshot.",
        tools: TOOLS.map((t) => t.name),
        connect:
          "claude mcp add --transport http collective-bargaining-agreement <this-url>",
      }),
    );
  }
  if (request.method !== "POST") {
    return withCors(new Response("Method not allowed", { status: 405 }));
  }
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true, // plain JSON replies; no SSE stream to hold open
  });
  await createCbaServer().connect(transport);
  return withCors(await transport.handleRequest(request));
}

/** Standalone-worker entry: `export default { fetch }` for wrangler. */
export default {
  fetch: (request: Request): Promise<Response> => handleCbaMcpRequest(request),
};
