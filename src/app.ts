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
  limits: { mcpPerHour: number };
  trustProxyHops: number;
}

export const DELETE_AUDIO_CONFIRMATION = "delete-my-audio-data";

export function createApp(dependencies: AppDependencies): Express {
  const { oauth, limiter } = dependencies;
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", dependencies.trustProxyHops);

  app.use(
    createOAuthRouter({
      oauth,
      limiter,
      firebaseWebConfig: dependencies.firebaseWebConfig,
      baseUrl: dependencies.baseUrl ?? new URL(oauth.resource).origin,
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

  return app;
}
