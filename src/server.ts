/**
 * SDK Server factory shared by both transports (stdio in src/mcp.ts,
 * streamable HTTP in src/http.ts). Tool definitions and handlers live in
 * src/tools.ts; this file only wires them into the SDK.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { SERVER_INFO, TOOLS, callTool } from "./tools.ts";

export function createCbaServer(): Server {
  const server = new Server(
    { name: SERVER_INFO.name, version: SERVER_INFO.version },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    callTool(request.params.name, request.params.arguments),
  );
  return server;
}
