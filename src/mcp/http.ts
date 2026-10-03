import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { NextFunction, Request, Response } from "express";

import type { OAuthService } from "../oauth/service.js";
import type { RateLimiter } from "../rate-limit.js";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** Verifies the bearer token and exposes the user it belongs to as `response.locals.uid`. */
export function createBearerAuth(options: {
  oauth: OAuthService;
  limiter: RateLimiter;
  requestsPerHour: number;
}) {
  return async (request: Request, response: Response, next: NextFunction) => {
    // Per-address limit before any token lookup, so junk tokens cannot drive Firestore reads.
    const ipLimit = await options.limiter.check(
      `mcp-ip:${request.ip ?? "unknown"}`,
      300,
      MINUTE,
    );
    if (!ipLimit.allowed) {
      response
        .set("Retry-After", String(ipLimit.retryAfterSeconds))
        .status(429)
        .json({ error: "rate_limited" });
      return;
    }
    const header = request.get("authorization");
    const token = header?.startsWith("Bearer ")
      ? header.slice("Bearer ".length)
      : undefined;
    const identity = await options.oauth.verifyAccessToken(token);
    if (!identity) {
      response
        .set(
          "WWW-Authenticate",
          `Bearer resource_metadata="${options.oauth.resourceMetadataUrl()}"`,
        )
        .status(401)
        .json({ error: "unauthorized" });
      return;
    }
    const limit = await options.limiter.check(
      `mcp:${identity.uid}`,
      options.requestsPerHour,
      HOUR,
    );
    if (!limit.allowed) {
      response
        .set("Retry-After", String(limit.retryAfterSeconds))
        .status(429)
        .json({ error: "rate_limited" });
      return;
    }
    response.locals.uid = identity.uid;
    next();
  };
}

export type McpHttpHandler = (
  request: Request,
  response: Response,
) => Promise<void>;

export function createMcpHttpHandler(options: {
  createServer: (uid: string) => McpServer;
}): McpHttpHandler {
  return async (request, response) => {
    const uid = response.locals.uid as string;
    const server = options.createServer(uid);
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
