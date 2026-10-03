import express, { type Express } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { AccountDataService } from "./application/account-data-service.js";
import { createBearerAuth, createMcpHttpHandler } from "./mcp/http.js";
import type { FirebaseWebConfig } from "./oauth/authorize-page.js";
import { createOAuthRouter } from "./oauth/routes.js";
import type { OAuthService } from "./oauth/service.js";
import type { RateLimiter } from "./rate-limit.js";

export interface AppDependencies {
  oauth: OAuthService;
  limiter: RateLimiter;
  createServer: (uid: string) => McpServer;
  accountData: AccountDataService;
  firebaseWebConfig: FirebaseWebConfig;
  baseUrl?: string;
  limits: {
    mcpPerHour: number;
    registerGlobalPerHour: number;
    tokenPerClientPerMinute: number;
  };
  trustProxyHops: number;
}

export const DELETE_AUDIO_CONFIRMATION = "delete-my-audio-data";

export function createApp(dependencies: AppDependencies): Express {
  const { oauth, limiter } = dependencies;
  const app = express();
  app.disable("x-powered-by");
  // Express prints stack traces outside production; never let that reach a caller.
  app.set("env", "production");
  app.set("trust proxy", dependencies.trustProxyHops);

  app.use(
    createOAuthRouter({
      oauth,
      limiter,
      firebaseWebConfig: dependencies.firebaseWebConfig,
      baseUrl: dependencies.baseUrl ?? new URL(oauth.resource).origin,
      limits: {
        registerGlobalPerHour: dependencies.limits.registerGlobalPerHour,
        tokenPerClientPerMinute: dependencies.limits.tokenPerClientPerMinute,
      },
    }),
  );

  // Authentication runs before the body is parsed, so an unauthenticated caller can never
  // make the service buffer a large payload.
  const authenticate = createBearerAuth({
    oauth,
    limiter,
    requestsPerHour: dependencies.limits.mcpPerHour,
  });
  app.all(
    "/mcp",
    authenticate,
    express.json({ limit: "30mb" }),
    createMcpHttpHandler({ createServer: dependencies.createServer }),
  );

  app.delete(
    "/account/audio-data",
    authenticate,
    express.json({ limit: "1kb" }),
    async (request, response) => {
      const body = (request.body ?? {}) as { confirm?: unknown };
      if (body.confirm !== DELETE_AUDIO_CONFIRMATION) {
        response.status(400).json({
          error: "confirmation_required",
          expected: { confirm: DELETE_AUDIO_CONFIRMATION },
        });
        return;
      }
      try {
        const deleted = await dependencies.accountData.deleteAudioData(
          response.locals.uid as string,
        );
        response.json({ deleted });
      } catch {
        response.status(500).json({ error: "deletion_failed" });
      }
    },
  );

  app.use(
    (
      error: unknown,
      _request: express.Request,
      response: express.Response,
      next: express.NextFunction,
    ) => {
      if (response.headersSent) {
        next(error);
        return;
      }
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? Number((error).status)
          : 500;
      if (status >= 400 && status < 500) {
        response.status(status).json({ error: "invalid_request" });
        return;
      }
      response.status(500).json({ error: "server_error" });
    },
  );

  return app;
}
