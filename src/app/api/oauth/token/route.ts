import { NextResponse } from "next/server";
import { oauthConfig, authenticateClient, noStore, MCP_SCOPE } from "@/lib/mcp/oauth-config";
import { exchangeCode, InvalidGrant, rotateRefresh } from "@/lib/mcp/oauth-grants";

export const dynamic = "force-dynamic";
const error = (status: number, code: string) => NextResponse.json({ error: code }, { status, headers: noStore });

export async function POST(req: Request) {
  const cfg = oauthConfig();
  if (!cfg) return error(404, "invalid_request");
  if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return error(400, "invalid_request");
  const params = new URLSearchParams(await req.text());
  const keys = ["grant_type", "code", "code_verifier", "redirect_uri", "refresh_token", "resource", "scope"];
  if (keys.some(k => params.getAll(k).length > 1)) return error(400, "invalid_request");
  if (!authenticateClient(params, req.headers.get("authorization"), cfg)) return error(401, "invalid_client");
  if (params.has("resource") && params.get("resource") !== cfg.resource) return error(400, "invalid_target");
  if (params.has("scope") && params.get("scope") !== MCP_SCOPE) return error(400, "invalid_scope");
  try {
    const grant = params.get("grant_type");
    const result = grant === "authorization_code"
      ? await exchangeCode(params.get("code") ?? "", params.get("code_verifier") ?? "", params.get("redirect_uri") ?? "", cfg)
      : grant === "refresh_token" ? await rotateRefresh(params.get("refresh_token") ?? "", cfg) : null;
    if (!result) return error(400, "unsupported_grant_type");
    return NextResponse.json(result, { headers: noStore });
  } catch (e) {
    // Never log or return raw credentials, verifier, codes, or refresh tokens.
    return e instanceof InvalidGrant ? error(400, "invalid_grant") : error(500, "server_error");
  }
}
