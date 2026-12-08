import { createHash, timingSafeEqual } from "node:crypto";

export const MCP_SCOPE = "leader:operate";
export const ACCESS_TTL_SECONDS = 3600;
export const REFRESH_TTL_MS = 90 * 86_400_000;
export const CODE_TTL_MS = 5 * 60_000;

export function oauthConfig() {
  const clientId = process.env.LEADER_MCP_CLIENT_ID;
  const redirectUri = process.env.LEADER_MCP_REDIRECT_URI;
  const clientSecret = process.env.LEADER_MCP_CLIENT_SECRET;
  const appUrl = process.env.APP_URL;
  if (!clientId || !redirectUri || !clientSecret || clientSecret.length < 32 || !appUrl) return null;
  try {
    const origin = new URL(appUrl);
    const redirect = new URL(redirectUri);
    if (origin.protocol !== "https:" || redirect.protocol !== "https:" ||
        origin.username || origin.password || redirect.username || redirect.password ||
        origin.pathname !== "/" || origin.search || origin.hash || redirect.hash) return null;
    return { clientId, redirectUri, clientSecret, origin: origin.origin, resource: origin.origin + "/api/mcp" };
  } catch { return null; }
}
export type OAuthConfig = NonNullable<ReturnType<typeof oauthConfig>>;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");
export function sameSecret(a: string, b: string) {
  return timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));
}
export function validVerifier(verifier: string) {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(verifier);
}
export function validateAuthorization(params: URLSearchParams, cfg: OAuthConfig) {
  const keys = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"];
  if (keys.some(k => params.getAll(k).length > 1)) return null;
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("client_id") !== cfg.clientId || params.get("redirect_uri") !== cfg.redirectUri ||
      params.get("response_type") !== "code" || params.get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge) ||
      (params.has("resource") && params.get("resource") !== cfg.resource) ||
      (params.has("scope") && params.get("scope") !== MCP_SCOPE)) return null;
  const state = params.get("state") ?? "";
  if (!state || state.length > 1024) return null;
  return { challenge, state };
}
export function authenticateClient(params: URLSearchParams, authorization: string | null, cfg: OAuthConfig) {
  if (params.getAll("client_id").length > 1 || params.getAll("client_secret").length > 1) return false;
  let id = params.get("client_id") ?? "";
  let secret = params.get("client_secret") ?? "";
  if (authorization) {
    if (!authorization.startsWith("Basic ") || params.has("client_secret")) return false;
    try {
      const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i < 0) return false;
      const basicId = decodeURIComponent(decoded.slice(0, i).replace(/\+/g, " "));
      if (id && id !== basicId) return false;
      id = basicId;
      secret = decodeURIComponent(decoded.slice(i + 1).replace(/\+/g, " "));
    } catch { return false; }
  }
  return id === cfg.clientId && sameSecret(secret, cfg.clientSecret);
}
export const noStore = { "Cache-Control": "no-store", "Pragma": "no-cache" };
export function resourceMetadata(cfg: OAuthConfig) {
  return { resource: cfg.resource, authorization_servers: [cfg.origin], scopes_supported: [MCP_SCOPE], bearer_methods_supported: ["header"] };
}
export function authorizationMetadata(cfg: OAuthConfig) {
  return {
    issuer: cfg.origin,
    authorization_endpoint: cfg.origin + "/api/oauth/authorize",
    token_endpoint: cfg.origin + "/api/oauth/token",
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: [MCP_SCOPE],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  };
}
export function authChallenge(cfg: OAuthConfig | null) {
  return cfg ? 'Bearer resource_metadata="' + cfg.origin + '/.well-known/oauth-protected-resource/api/mcp", scope="' + MCP_SCOPE + '"' : 'Bearer realm="leader"';
}
