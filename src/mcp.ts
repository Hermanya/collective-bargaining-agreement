#!/usr/bin/env node
/**
 * Stdio MCP server for collective-bargaining-agreement.
 *
 * This is a lib for agents: the MCP surface is the primary interface.
 * Eight tools, structured outputs, shared with the hosted streamable-HTTP
 * endpoint (src/http.ts) via src/tools.ts. The core library (index.ts)
 * stays zero-dependency; only the server entries import the SDK.
 *
 * Run: npx collective-bargaining-agreement-mcp
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createCbaServer } from "./server.ts";

await createCbaServer().connect(new StdioServerTransport());
