CREATE TABLE "McpOAuthGrant" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "resource" TEXT NOT NULL,
    "challenge" TEXT NOT NULL,
    "codeHash" TEXT,
    "codeExpiresAt" TIMESTAMP(3) NOT NULL,
    "refreshHash" TEXT,
    "refreshExpiresAt" TIMESTAMP(3),
    "apiTokenId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "McpOAuthGrant_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "McpOAuthGrant_codeHash_key" ON "McpOAuthGrant"("codeHash");
CREATE UNIQUE INDEX "McpOAuthGrant_refreshHash_key" ON "McpOAuthGrant"("refreshHash");
CREATE UNIQUE INDEX "McpOAuthGrant_apiTokenId_key" ON "McpOAuthGrant"("apiTokenId");
CREATE INDEX "McpOAuthGrant_userId_idx" ON "McpOAuthGrant"("userId");
CREATE INDEX "McpOAuthGrant_codeExpiresAt_idx" ON "McpOAuthGrant"("codeExpiresAt");
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "McpOAuthGrant" ADD CONSTRAINT "McpOAuthGrant_apiTokenId_fkey" FOREIGN KEY ("apiTokenId") REFERENCES "ApiToken"("id") ON DELETE CASCADE ON UPDATE CASCADE;
