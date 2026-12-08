import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth";
import { bearerApiToken } from "@/lib/auth/constants";
import { oauthConfig, authChallenge } from "@/lib/mcp/oauth-config";
import { handleRpc, loopbackApi } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// POST /api/mcp — MCP server (Streamable HTTP, stateless, JSON responses).
// Tool execution requires `Authorization: Bearer ldr_…`; when OAuth is
// configured, anonymous protocol/tool discovery is allowed. Tools call this app's own API over
// loopback with the same token, so they act exactly as the token owner.

function internalBaseUrl(req: Request) {
  if (process.env.LEADER_INTERNAL_URL) return process.env.LEADER_INTERNAL_URL;
  if (process.env.PORT) return `http://127.0.0.1:${process.env.PORT}`;
  return oauthConfig()?.origin ?? new URL(req.url).origin;
}

const unauthorized = (challenge: string) =>
  NextResponse.json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "A valid LEADer API token is required (Authorization: Bearer ldr_…)" } },
    { status: 401, headers: { "WWW-Authenticate": challenge } },
  );

export async function POST(req: Request) {
  const authorization = req.headers.get("authorization") ?? "";
  const cfg = oauthConfig();
  const origin = req.headers.get("origin");
  if (origin && cfg && origin !== cfg.origin && origin !== "https://chatgpt.com") return new NextResponse(null, { status: 403 });
  const challenge = authChallenge(cfg);
  const authenticated = Boolean(bearerApiToken(authorization) && await getCurrentUser());
  if (!authenticated && (authorization || !cfg)) return unauthorized(authorization && cfg ? challenge + ', error="invalid_token"' : challenge);

  let payload: unknown;
  try {
    payload = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400 });
  }

  const api = loopbackApi(internalBaseUrl(req), authorization);
  if (Array.isArray(payload)) {
    const responses = (await Promise.all(payload.map((m) => handleRpc(m, api, undefined, Boolean(cfg), authenticated, challenge)))).filter(Boolean);
    return responses.length ? NextResponse.json(responses) : new NextResponse(null, { status: 202 });
  }
  const response = await handleRpc(payload as Parameters<typeof handleRpc>[0], api, undefined, Boolean(cfg), authenticated, challenge);
  return response ? NextResponse.json(response) : new NextResponse(null, { status: 202 });
}

// No server-initiated stream; clients fall back to plain request/response.
export function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}

export function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
