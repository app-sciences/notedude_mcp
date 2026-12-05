import { isAllowedRedirectUri } from "./redirect-uri.js";
import { isValidChallenge, verifyPkce } from "./pkce.js";
import type {
  IdentityVerifier,
  OAuthClient,
  OAuthStore,
  TokenRecord,
} from "./ports.js";
import { generateToken, hashToken } from "./tokens.js";

const CODE_TTL_MS = 60_000;
const ACCESS_TTL_MS = 4 * 3_600_000;
const REFRESH_TTL_MS = 30 * 86_400_000;
/**
 * A refresh token that was rotated this recently may be presented again and still succeeds. A
 * client with parallel sessions, or one whose save of the new token lagged the rotation, repeats
 * the previous token; treating that as theft locked real users out. Anything older is reuse.
 */
const REFRESH_GRACE_MS = 60_000;
const MAX_AUTH_AGE_SECONDS = 300;
const MAX_REDIRECT_URIS = 10;
const MAX_CLIENT_NAME = 200;
const SCOPE = "notes";
/** RFC 8693 token exchange, used by the mobile app to trade a Firebase ID token for MCP tokens. */
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:id_token";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unsupported_grant_type"
  | "invalid_redirect_uri"
  | "invalid_client_metadata"
  | "access_denied"
  | "unsupported_response_type";

export class OAuthError extends Error {
  constructor(
    readonly code: OAuthErrorCode,
    description: string,
    readonly status = 400,
    /** True when the error may be returned by redirecting to the client. */
    readonly redirectable = false,
  ) {
    super(description);
    this.name = "OAuthError";
  }
}

export type SecurityEvent =
  | { type: "authorization_code_reuse"; grantId: string }
  | { type: "refresh_token_reuse"; grantId: string }
  | { type: "user_grants_revoked"; uid: string };

/** Redirect URIs of clients the deployment trusts. Everything else is shown as unverified. */
export const DEFAULT_TRUSTED_REDIRECT_URIS = [
  "https://claude.ai/api/mcp/auth_callback",
];

const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Control, format (zero-width and bidi overrides) and line/paragraph separator characters.
const FORBIDDEN_NAME_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/u;

export interface OAuthServiceOptions {
  baseUrl: string;
  store: OAuthStore;
  identity: IdentityVerifier;
  now?: () => number;
  trustedRedirectUris?: readonly string[];
  /** Receives security-relevant events. Never includes secrets. */
  onSecurityEvent?: (event: SecurityEvent) => void;
}

export interface RegisteredClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: "none";
  grant_types: ["authorization_code", "refresh_token"];
  response_types: ["code"];
}

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  /** Present only on a token-exchange response (RFC 8693). */
  issued_token_type?: typeof ACCESS_TOKEN_TYPE;
}

export interface ValidatedAuthorizeRequest {
  client: OAuthClient;
  trusted: boolean;
  redirectUri: string;
  codeChallenge: string;
  resource?: string;
  state?: string;
}

type Params = Record<string, string | undefined>;

export class OAuthService {
  readonly #base: string;
  readonly #store: OAuthStore;
  readonly #identity: IdentityVerifier;
  readonly #now: () => number;
  readonly #trusted: ReadonlySet<string>;
  readonly #onSecurityEvent: (event: SecurityEvent) => void;

  constructor(options: OAuthServiceOptions) {
    const base = new URL(options.baseUrl);
    const loopback = ["localhost", "127.0.0.1"].includes(base.hostname);
    if (base.protocol !== "https:" && !loopback) {
      throw new Error("PUBLIC_BASE_URL must use https.");
    }
    this.#base = options.baseUrl.replace(/\/+$/, "");
    this.#store = options.store;
    this.#identity = options.identity;
    this.#now = options.now ?? Date.now;
    this.#trusted = new Set(
      options.trustedRedirectUris ?? DEFAULT_TRUSTED_REDIRECT_URIS,
    );
    this.#onSecurityEvent = options.onSecurityEvent ?? (() => {});
  }

  get resource(): string {
    return `${this.#base}/mcp`;
  }

  resourceMetadataUrl(): string {
    return `${this.#base}/.well-known/oauth-protected-resource`;
  }

  protectedResourceMetadata() {
    return {
      resource: this.resource,
      authorization_servers: [this.#base],
      bearer_methods_supported: ["header"],
      scopes_supported: [SCOPE],
    };
  }

  authorizationServerMetadata() {
    return {
      issuer: this.#base,
      authorization_endpoint: `${this.#base}/oauth/authorize`,
      token_endpoint: `${this.#base}/oauth/token`,
      registration_endpoint: `${this.#base}/oauth/register`,
      revocation_endpoint: `${this.#base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: [
        "authorization_code",
        "refresh_token",
        TOKEN_EXCHANGE_GRANT,
      ],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
    };
  }

  async registerClient(body: {
    client_name?: unknown;
    redirect_uris?: unknown;
  }): Promise<RegisteredClient> {
    const name = typeof body.client_name === "string" ? body.client_name : "";
    if (name.length > MAX_CLIENT_NAME) {
      throw new OAuthError(
        "invalid_client_metadata",
        "client_name is too long.",
      );
    }
    const uris = body.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > MAX_REDIRECT_URIS ||
      !uris.every((uri) => typeof uri === "string")
    ) {
      throw new OAuthError(
        "invalid_redirect_uri",
        `redirect_uris must list 1 to ${MAX_REDIRECT_URIS} URIs.`,
      );
    }
    for (const uri of uris) {
      if (!isAllowedRedirectUri(uri)) {
        throw new OAuthError(
          "invalid_redirect_uri",
          "Redirect URIs must be https, or http on a loopback host.",
        );
      }
    }
    if (FORBIDDEN_NAME_CHARACTERS.test(name)) {
      throw new OAuthError(
        "invalid_client_metadata",
        "client_name contains unsupported characters.",
      );
    }
    const clientName = name.trim() || "MCP client";
    const client: OAuthClient = {
      clientId: generateToken(),
      clientName,
      redirectUris: [...uris],
      createdAt: this.#now(),
    };
    await this.#store.saveClient(client);
    return {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
  }

  /**
   * Validates an authorization request. Failures about the client or redirect URI are not
   * redirectable: the caller must show an error page and never redirect.
   */
  async validateAuthorizeRequest(
    params: Params,
  ): Promise<ValidatedAuthorizeRequest & { client: OAuthClient }> {
    const client = await this.#findClient(params.client_id);
    if (!client) {
      throw new OAuthError("invalid_request", "Unknown client_id.");
    }
    const redirectUri = params.redirect_uri;
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
      throw new OAuthError(
        "invalid_request",
        "redirect_uri is not registered for this client.",
      );
    }
    // Errors are returned to the client by redirect only when the redirect URI is trusted;
    // otherwise an open registration would turn this endpoint into an open redirector.
    const trusted = this.#trusted.has(redirectUri);
    const fail = (code: OAuthErrorCode, description: string) =>
      new OAuthError(code, description, 400, trusted);

    if (params.response_type !== "code") {
      throw fail("unsupported_response_type", "response_type must be code.");
    }
    if (params.code_challenge_method !== "S256") {
      throw fail("invalid_request", "code_challenge_method must be S256.");
    }
    if (!params.code_challenge || !isValidChallenge(params.code_challenge)) {
      throw fail("invalid_request", "code_challenge is missing or malformed.");
    }
    if (params.resource !== undefined && params.resource !== this.resource) {
      throw fail("invalid_request", "resource does not identify this server.");
    }
    return {
      client,
      trusted,
      redirectUri,
      codeChallenge: params.code_challenge,
      ...(params.resource !== undefined ? { resource: params.resource } : {}),
      ...(params.state !== undefined ? { state: params.state } : {}),
    };
  }

  async completeAuthorization(
    params: Params,
    idToken: string,
  ): Promise<{ redirectTo: string }> {
    const request = await this.validateAuthorizeRequest(params);

    let uid: string;
    try {
      const identity = await this.#identity.verifyIdToken(idToken);
      if (this.#now() / 1000 - identity.authTime > MAX_AUTH_AGE_SECONDS) {
        throw new Error("sign-in is too old");
      }
      uid = identity.uid;
    } catch {
      throw new OAuthError(
        "access_denied",
        "Sign-in could not be verified.",
        401,
      );
    }

    const grantId = generateToken();
    const code = generateToken();
    await this.#store.saveGrant({
      grantId,
      uid,
      clientId: request.client.clientId,
      createdAt: this.#now(),
    });
    await this.#store.saveCode(hashToken(code), {
      uid,
      clientId: request.client.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      ...(request.resource !== undefined ? { resource: request.resource } : {}),
      grantId,
      expiresAt: this.#now() + CODE_TTL_MS,
    });

    const target = new URL(request.redirectUri);
    target.searchParams.set("code", code);
    if (request.state !== undefined)
      target.searchParams.set("state", request.state);
    return { redirectTo: target.toString() };
  }

  async exchangeToken(params: Params): Promise<TokenResponse> {
    if (params.grant_type === "authorization_code") {
      return this.#exchangeCode(params);
    }
    if (params.grant_type === "refresh_token") {
      return this.#exchangeRefresh(params);
    }
    if (params.grant_type === TOKEN_EXCHANGE_GRANT) {
      return this.#exchangeIdToken(params);
    }
    throw new OAuthError(
      "unsupported_grant_type",
      "grant_type must be authorization_code, refresh_token or token-exchange.",
    );
  }

  async verifyAccessToken(
    token: string | undefined,
  ): Promise<{ uid: string; clientId: string } | undefined> {
    if (!token) return undefined;
    const record = await this.#store.getToken(hashToken(token));
    if (record?.kind !== "access" || record.expiresAt <= this.#now()) {
      return undefined;
    }
    if (!(await this.#store.isGrantActive(record.grantId))) return undefined;
    return { uid: record.uid, clientId: record.clientId };
  }

  /** RFC 7009: unknown tokens are ignored. */
  async revoke(token: string): Promise<void> {
    const record = await this.#store.getToken(hashToken(token));
    if (record) await this.#store.revokeGrant(record.grantId, this.#now());
  }

  async revokeAllForUser(uid: string): Promise<void> {
    await this.#store.revokeGrantsForUser(uid, this.#now());
    this.#onSecurityEvent({ type: "user_grants_revoked", uid });
  }

  async #findClient(clientId: string | undefined) {
    if (!clientId || !CLIENT_ID_PATTERN.test(clientId)) return undefined;
    return this.#store.getClient(clientId);
  }

  async #exchangeCode(params: Params): Promise<TokenResponse> {
    const { client_id, code, redirect_uri, code_verifier } = params;
    if (!client_id || !code || !redirect_uri || !code_verifier) {
      throw new OAuthError(
        "invalid_request",
        "client_id, code, redirect_uri and code_verifier are required.",
      );
    }
    const client = await this.#findClient(client_id);
    if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);

    const consumed = await this.#store.consumeCode(
      hashToken(code),
      this.#now(),
    );
    if (consumed.status === "reused") {
      await this.#store.revokeGrant(consumed.grantId, this.#now());
      this.#onSecurityEvent({
        type: "authorization_code_reuse",
        grantId: consumed.grantId,
      });
    }
    if (consumed.status !== "ok") {
      throw new OAuthError(
        "invalid_grant",
        "The authorization code is invalid.",
      );
    }
    const record = consumed.code;
    if (
      record.expiresAt <= this.#now() ||
      record.clientId !== client_id ||
      record.redirectUri !== redirect_uri ||
      !verifyPkce(code_verifier, record.codeChallenge)
    ) {
      await this.#store.revokeGrant(record.grantId, this.#now());
      throw new OAuthError(
        "invalid_grant",
        "The authorization code is invalid.",
      );
    }
    return this.#issueTokens(record);
  }

  /**
   * Trades a Firebase ID token for MCP tokens, so an app that already signs the user in with
   * Firebase needs no second sign-in. The user comes only from the verified token. Unlike the
   * consent page this does not require a recent sign-in: a persisted mobile session
   * legitimately authenticated long ago, and Firebase has already enforced the token's own
   * one-hour lifetime and revocation.
   */
  async #exchangeIdToken(params: Params): Promise<TokenResponse> {
    const { client_id, subject_token, subject_token_type } = params;
    if (!client_id || !subject_token) {
      throw new OAuthError(
        "invalid_request",
        "client_id and subject_token are required.",
      );
    }
    if (subject_token_type !== ID_TOKEN_TYPE) {
      throw new OAuthError(
        "invalid_request",
        "subject_token_type must be a Firebase ID token.",
      );
    }
    const client = await this.#findClient(client_id);
    if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);

    let uid: string;
    try {
      uid = (await this.#identity.verifyIdToken(subject_token)).uid;
    } catch {
      throw new OAuthError(
        "invalid_grant",
        "The subject token could not be verified.",
      );
    }

    const grantId = generateToken();
    await this.#store.saveGrant({
      grantId,
      uid,
      clientId: client.clientId,
      createdAt: this.#now(),
    });
    return {
      ...(await this.#issueTokens({
        grantId,
        uid,
        clientId: client.clientId,
      })),
      issued_token_type: ACCESS_TOKEN_TYPE,
    };
  }

  async #exchangeRefresh(params: Params): Promise<TokenResponse> {
    const { client_id, refresh_token } = params;
    if (!client_id || !refresh_token) {
      throw new OAuthError(
        "invalid_request",
        "client_id and refresh_token are required.",
      );
    }
    const client = await this.#findClient(client_id);
    if (!client) throw new OAuthError("invalid_client", "Unknown client.", 401);

    const rotated = await this.#store.rotateRefreshToken(
      hashToken(refresh_token),
      this.#now(),
      REFRESH_GRACE_MS,
    );
    if (rotated.status === "reused") {
      await this.#store.revokeGrant(rotated.grantId, this.#now());
      this.#onSecurityEvent({
        type: "refresh_token_reuse",
        grantId: rotated.grantId,
      });
    }
    if (rotated.status !== "ok") {
      throw new OAuthError("invalid_grant", "The refresh token is invalid.");
    }
    const record = rotated.token;
    if (
      record.expiresAt <= this.#now() ||
      record.clientId !== client_id ||
      !(await this.#store.isGrantActive(record.grantId))
    ) {
      throw new OAuthError("invalid_grant", "The refresh token is invalid.");
    }
    return this.#issueTokens(record);
  }

  async #issueTokens(
    base: Pick<TokenRecord, "grantId" | "uid" | "clientId">,
  ): Promise<TokenResponse> {
    const accessToken = generateToken();
    const refreshToken = generateToken();
    const common = {
      grantId: base.grantId,
      uid: base.uid,
      clientId: base.clientId,
    };
    await this.#store.saveToken(hashToken(accessToken), {
      kind: "access",
      ...common,
      expiresAt: this.#now() + ACCESS_TTL_MS,
    });
    await this.#store.saveToken(hashToken(refreshToken), {
      kind: "refresh",
      ...common,
      expiresAt: this.#now() + REFRESH_TTL_MS,
    });
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_MS / 1000,
      scope: SCOPE,
    };
  }
}
