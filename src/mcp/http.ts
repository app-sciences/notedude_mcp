import { timingSafeEqual } from "node:crypto";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Request, Response } from "express";

export interface McpHttpHandlerOptions {
  authToken: string;
  createServer: () => McpServer;
}

export type McpHttpHandler = (
  request: Request,
  response: Response,
) => Promise<void>;

function isAuthorized(
  header: string | undefined,
  expectedToken: string,
): boolean {
  if (!header?.startsWith("Bearer ")) return false;
  const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
  const expected = Buffer.from(expectedToken, "utf8");
  return (
    supplied.byteLength === expected.byteLength &&
    timingSafeEqual(supplied, expected)
  );
}

export function createMcpHttpHandler(
  options: McpHttpHandlerOptions,
): McpHttpHandler {
  if (options.authToken === "") throw new Error("MCP auth token is required.");

  return async (request, response) => {
    if (!isAuthorized(request.get("authorization"), options.authToken)) {
      response
        .set("WWW-Authenticate", "Bearer")
        .status(401)
        .json({ error: "unauthorized" });
      return;
    }

    const server = options.createServer();
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });

    try {
      // The SDK transport declarations do not use exact optional properties internally.
      await server.connect(transport as Transport);
      await transport.handleRequest(request, response, request.body);
    } catch {
      if (!response.headersSent) {
        response.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    } finally {
      await transport.close();
      await server.close();
    }
  };
}
