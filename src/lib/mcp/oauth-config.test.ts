import { afterEach, describe, expect, it, vi } from "vitest";
import { authenticateClient, authorizationMetadata, authChallenge, MCP_SCOPE, oauthConfig, pkceChallenge, resourceMetadata, validateAuthorization, validVerifier } from "./oauth-config";

const cfg = {
  clientId: "private-client",
  clientSecret: "fake-secret-for-unit-test-only-0123456789",
  redirectUri: "https://chatgpt.com/connector/oauth/test",
  origin: "https://leader.example.com",
  resource: "https://leader.example.com/api/mcp",
};
const verifier = "a".repeat(43);
const request = () => new URLSearchParams({
  client_id: cfg.clientId, redirect_uri: cfg.redirectUri, response_type: "code",
  code_challenge: pkceChallenge(verifier), code_challenge_method: "S256",
  scope: MCP_SCOPE, resource: cfg.resource, state: "client-state",
});
afterEach(() => vi.unstubAllEnvs());

describe("private MCP OAuth configuration", () => {
  it("is opt-in and requires a HTTPS deployment and strong static secret", () => {
    vi.stubEnv("LEADER_MCP_CLIENT_ID", cfg.clientId);
    vi.stubEnv("LEADER_MCP_CLIENT_SECRET", cfg.clientSecret);
    vi.stubEnv("LEADER_MCP_REDIRECT_URI", cfg.redirectUri);
    vi.stubEnv("APP_URL", cfg.origin);
    expect(oauthConfig()).toEqual(cfg);
    vi.stubEnv("APP_URL", "http://leader.example.com");
    expect(oauthConfig()).toBeNull();
    vi.stubEnv("APP_URL", cfg.origin);
    vi.stubEnv("LEADER_MCP_CLIENT_SECRET", "");
    expect(oauthConfig()).toBeNull();
  });

  it("publishes consistent OAuth metadata and requires S256", () => {
    expect(resourceMetadata(cfg)).toMatchObject({ resource: cfg.resource, authorization_servers: [cfg.origin], scopes_supported: [MCP_SCOPE] });
    expect(authorizationMetadata(cfg)).toMatchObject({ issuer: cfg.origin, code_challenge_methods_supported: ["S256"], token_endpoint: cfg.origin + "/api/oauth/token" });
    expect(authChallenge(cfg)).toContain(cfg.origin + "/.well-known/oauth-protected-resource/api/mcp");
    expect(validVerifier(verifier)).toBe(true);
    expect(validVerifier("short")).toBe(false);
  });

  it("accepts only the exact registered client, callback, scope, resource and S256", () => {
    expect(validateAuthorization(request(), cfg)).toEqual({ challenge: pkceChallenge(verifier), state: "client-state" });
    for (const [key, value] of [
      ["client_id", "unknown"], ["redirect_uri", "https://other.example.com/callback"],
      ["code_challenge_method", "plain"], ["scope", "unsupported"], ["resource", "https://other.example.com/mcp"],
    ]) {
      const params = request(); params.set(key, value);
      expect(validateAuthorization(params, cfg)).toBeNull();
    }
  });

  it("authenticates statically registered client using basic or post credentials", () => {
    expect(authenticateClient(new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret }), null, cfg)).toBe(true);
    expect(authenticateClient(new URLSearchParams(), "Basic " + Buffer.from(cfg.clientId + ":" + cfg.clientSecret).toString("base64"), cfg)).toBe(true);
    expect(authenticateClient(new URLSearchParams({ client_id: cfg.clientId, client_secret: "incorrect" }), null, cfg)).toBe(false);
  });
});
