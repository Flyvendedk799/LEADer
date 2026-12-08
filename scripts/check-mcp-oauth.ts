// Integration check for OAuth persistence, token rotation and revocation.
// Run ONLY against a disposable local database with migrations applied.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { issueCode, exchangeCode, rotateRefresh, InvalidGrant } from "../src/lib/mcp/oauth-grants";
import { pkceChallenge } from "../src/lib/mcp/oauth-config";
import { revokeApiToken, userIdForApiToken } from "../src/lib/auth/api-tokens";

async function main() {
  const url = new URL(process.env.DATABASE_URL ?? "");
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || process.env.LEADER_OAUTH_TEST_DB !== "true") {
    throw new Error("Set LEADER_OAUTH_TEST_DB=true and use a disposable localhost database.");
  }
  const cfg = {
    clientId: "local-test-client", clientSecret: "test-only-secret-not-for-deployments",
    redirectUri: "https://chatgpt.example/callback", origin: "https://leader.example",
    resource: "https://leader.example/api/mcp",
  };
  const user = await db.user.create({ data: { email: `oauth-test-${randomUUID()}@example.invalid` } });
  try {
    const verifier = "a".repeat(43);
    const code = await issueCode(user.id, pkceChallenge(verifier), cfg);
    const first = await exchangeCode(code, verifier, cfg.redirectUri, cfg);
    assert.equal(await userIdForApiToken(first.access_token), user.id);
    await assert.rejects(() => exchangeCode(code, verifier, cfg.redirectUri, cfg), InvalidGrant);
    const second = await rotateRefresh(first.refresh_token, cfg);
    assert.equal(await userIdForApiToken(first.access_token), null);
    assert.equal(await userIdForApiToken(second.access_token), user.id);
    await assert.rejects(() => rotateRefresh(first.refresh_token, cfg), InvalidGrant);
    const row = await db.apiToken.findFirstOrThrow({ where: { userId: user.id, name: "ChatGPT MCP (OAuth)" } });
    assert.equal(await revokeApiToken(user.id, row.id), true);
    assert.equal(await userIdForApiToken(second.access_token), null);
    await assert.rejects(() => rotateRefresh(second.refresh_token, cfg), InvalidGrant);
    console.log("MCP OAuth database integration: code exchange, owner binding, rotation and revocation passed.");
  } finally {
    await db.user.delete({ where: { id: user.id } });
  }
}
main().catch(err => { console.error(err instanceof Error ? err.message : err); process.exitCode = 1; }).finally(() => db.$disconnect());
