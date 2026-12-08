import { randomBytes } from "node:crypto";
import { db } from "@/lib/db";
import { generateApiToken } from "@/lib/auth/api-tokens";
import { ACCESS_TTL_SECONDS, CODE_TTL_MS, REFRESH_TTL_MS, digest, pkceChallenge, sameSecret, validVerifier, MCP_SCOPE, type OAuthConfig } from "./oauth-config";

const opaque = () => randomBytes(32).toString("base64url");
export class InvalidGrant extends Error {}

export async function issueCode(userId: string, challenge: string, cfg: OAuthConfig) {
  const code = opaque();
  await db.mcpOAuthGrant.deleteMany({ where: { userId, apiTokenId: null, codeExpiresAt: { lt: new Date() } } });
  await db.mcpOAuthGrant.create({ data: {
    userId, clientId: cfg.clientId, redirectUri: cfg.redirectUri, resource: cfg.resource, challenge,
    codeHash: digest(code), codeExpiresAt: new Date(Date.now() + CODE_TTL_MS),
  } });
  return code;
}
function tokenResponse(token: string, refresh: string) {
  return { access_token: token, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refresh, scope: MCP_SCOPE };
}
const accessExpiry = () => new Date(Date.now() + ACCESS_TTL_SECONDS * 1000);
const refreshExpiry = () => new Date(Date.now() + REFRESH_TTL_MS);

export async function exchangeCode(code: string, verifier: string, redirectUri: string, cfg: OAuthConfig) {
  if (!code || !validVerifier(verifier) || redirectUri !== cfg.redirectUri) throw new InvalidGrant();
  const codeHash = digest(code);
  return db.$transaction(async tx => {
    const grant = await tx.mcpOAuthGrant.findUnique({ where: { codeHash } });
    if (!grant || grant.codeExpiresAt <= new Date() || grant.clientId !== cfg.clientId ||
      grant.resource !== cfg.resource || grant.redirectUri !== redirectUri ||
      !sameSecret(pkceChallenge(verifier), grant.challenge)) throw new InvalidGrant();
    const consumed = await tx.mcpOAuthGrant.updateMany({
      where: { id: grant.id, codeHash, codeExpiresAt: { gt: new Date() } }, data: { codeHash: null },
    });
    if (consumed.count !== 1) throw new InvalidGrant();
    const { token, prefix, tokenHash } = generateApiToken();
    const refresh = opaque();
    const row = await tx.apiToken.create({ data: {
      userId: grant.userId, name: "ChatGPT MCP (OAuth)", tokenHash, prefix, expiresAt: accessExpiry(),
    } });
    await tx.mcpOAuthGrant.update({ where: { id: grant.id }, data: { apiTokenId: row.id, refreshHash: digest(refresh), refreshExpiresAt: refreshExpiry() } });
    return tokenResponse(token, refresh);
  });
}

export async function rotateRefresh(refresh: string, cfg: OAuthConfig) {
  if (!refresh) throw new InvalidGrant();
  const refreshHash = digest(refresh);
  return db.$transaction(async tx => {
    const grant = await tx.mcpOAuthGrant.findUnique({ where: { refreshHash } });
    if (!grant || !grant.apiTokenId || !grant.refreshExpiresAt || grant.refreshExpiresAt <= new Date() ||
        grant.clientId !== cfg.clientId || grant.redirectUri !== cfg.redirectUri || grant.resource !== cfg.resource) throw new InvalidGrant();
    const nextRefresh = opaque();
    const rotated = await tx.mcpOAuthGrant.updateMany({
      where: { id: grant.id, refreshHash, refreshExpiresAt: { gt: new Date() } },
      data: { refreshHash: digest(nextRefresh), refreshExpiresAt: refreshExpiry() },
    });
    if (rotated.count !== 1) throw new InvalidGrant();
    const { token, prefix, tokenHash } = generateApiToken();
    const access = await tx.apiToken.updateMany({
      where: { id: grant.apiTokenId, userId: grant.userId, revokedAt: null },
      data: { tokenHash, prefix, expiresAt: accessExpiry() },
    });
    if (access.count !== 1) throw new InvalidGrant();
    return tokenResponse(token, nextRefresh);
  });
}
