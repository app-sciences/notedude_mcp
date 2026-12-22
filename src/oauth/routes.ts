import { randomBytes } from "node:crypto";

import express, { type Request, type Response, type Router } from "express";

import type { RateLimiter } from "../rate-limit.js";
import {
  contentSecurityPolicy,
  renderAuthorizePage,
  renderErrorPage,
  type FirebaseWebConfig,
} from "./authorize-page.js";
import { redirectTarget } from "./redirect-uri.js";
import { OAuthError, type OAuthService } from "./service.js";

export interface OAuthRouterOptions {
  oauth: OAuthService;
  limiter: RateLimiter;
  firebaseWebConfig: FirebaseWebConfig;
  baseUrl: string;
  limits: { registerGlobalPerHour: number; tokenPerClientPerMinute: number };
}

const MINUTE = 60_000;

function stringParams(source: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (typeof source !== "object" || source === null) return result;
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") result[key] = value;
  }
  return result;
}

function sendOAuthError(response: Response, error: unknown): void {
  if (error instanceof OAuthError) {
    response
      .status(error.status)
      .json({ error: error.code, error_description: error.message });
    return;
  }
  response.status(500).json({ error: "server_error" });
}

export function createOAuthRouter(options: OAuthRouterOptions): Router {
  const { oauth, limiter, firebaseWebConfig } = options;
  const router = express.Router();
  const origin = new URL(options.baseUrl).origin;

  const limit =
    (name: string, max: number, windowMs: number) =>
    async (
      request: Request,
      response: Response,
      next: express.NextFunction,
    ) => {
      const result = await limiter.check(
        `${name}:${request.ip ?? "unknown"}`,
        max,
        windowMs,
      );
      if (result.allowed) {
        next();
        return;
      }
      response
        .set("Retry-After", String(result.retryAfterSeconds))
        .status(429)
        .json({ error: "rate_limited" });
    };

  router.get("/.well-known/oauth-protected-resource", (_request, response) => {
    response.json(oauth.protectedResourceMetadata());
  });
  router.get(
    "/.well-known/oauth-authorization-server",
    (_request, response) => {
      response.json(oauth.authorizationServerMetadata());
    },
  );

  const limitGlobal =
    (name: string, max: number, windowMs: number) =>
    async (
      _request: Request,
      response: Response,
      next: express.NextFunction,
    ) => {
      const result = await limiter.check(`${name}:global`, max, windowMs);
      if (result.allowed) {
        next();
        return;
      }
      response
        .set("Retry-After", String(result.retryAfterSeconds))
        .status(429)
        .json({ error: "rate_limited" });
    };

  router.post(
    "/oauth/register",
    limit("register", 20, 60 * MINUTE),
    limitGlobal("register", options.limits.registerGlobalPerHour, 60 * MINUTE),
    express.json({ limit: "16kb" }),
    async (request, response) => {
      try {
        const client = await oauth.registerClient(
          (request.body ?? {}) as Record<string, unknown>,
        );
        response.status(201).set("Cache-Control", "no-store").json(client);
      } catch (error) {
        sendOAuthError(response, error);
      }
    },
  );

  router.get(
    "/oauth/authorize",
    limit("authorize-page", 60, MINUTE),
    async (request, response) => {
      const params = stringParams(request.query);
      response.set({
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Frame-Options": "DENY",
      });
      try {
        const validated = await oauth.validateAuthorizeRequest(params);
        const nonce = randomBytes(16).toString("base64url");
        response
          .set(
            "Content-Security-Policy",
            contentSecurityPolicy(nonce, firebaseWebConfig),
          )
          .type("html")
          .send(
            renderAuthorizePage({
              clientName: validated.client.clientName,
              redirectHost: redirectTarget(validated.redirectUri),
              trusted: validated.trusted,
              params,
              config: firebaseWebConfig,
              nonce,
            }),
          );
      } catch (error) {
        if (error instanceof OAuthError && error.redirectable) {
          const target = new URL(params.redirect_uri ?? "");
          target.searchParams.set("error", error.code);
          target.searchParams.set("error_description", error.message);
          if (params.state) target.searchParams.set("state", params.state);
          response.redirect(302, target.toString());
          return;
        }
        response
          .status(400)
          .type("html")
          .send(
            renderErrorPage(
              error instanceof OAuthError ? error.message : "Invalid request.",
            ),
          );
      }
    },
  );

  router.post(
    "/oauth/authorize/complete",
    limit("authorize", 30, MINUTE),
    express.json({ limit: "16kb" }),
    async (request, response) => {
      response.set("Cache-Control", "no-store");
      if (request.get("origin") !== origin) {
        response.status(403).json({ error: "access_denied" });
        return;
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      const idToken = typeof body.id_token === "string" ? body.id_token : "";
      try {
        const { redirectTo } = await oauth.completeAuthorization(
          stringParams(body.params),
          idToken,
        );
        response.json({ redirect_to: redirectTo });
      } catch (error) {
        sendOAuthError(response, error);
      }
    },
  );

  router.post(
    "/oauth/token",
    limit("token", 120, MINUTE),
    express.urlencoded({ extended: false, limit: "16kb" }),
    async (request, response) => {
      response.set({ "Cache-Control": "no-store", Pragma: "no-cache" });
      const form = stringParams(request.body);
      if (form.client_id) {
        const perClient = await limiter.check(
          `token-client:${form.client_id}`,
          options.limits.tokenPerClientPerMinute,
          MINUTE,
        );
        if (!perClient.allowed) {
          response
            .set("Retry-After", String(perClient.retryAfterSeconds))
            .status(429)
            .json({ error: "rate_limited" });
          return;
        }
      }
      try {
        response.json(await oauth.exchangeToken(form));
      } catch (error) {
        sendOAuthError(response, error);
      }
    },
  );

  router.post(
    "/oauth/revoke",
    limit("revoke", 60, MINUTE),
    express.urlencoded({ extended: false, limit: "16kb" }),
    async (request, response) => {
      const token = stringParams(request.body).token;
      if (token) await oauth.revoke(token);
      response.status(200).json({});
    },
  );

  return router;
}
