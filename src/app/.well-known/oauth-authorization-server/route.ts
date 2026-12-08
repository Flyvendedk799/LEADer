import { NextResponse } from "next/server";
import { oauthConfig, authorizationMetadata, noStore } from "@/lib/mcp/oauth-config";
export const dynamic = "force-dynamic";
export function GET() {
  const cfg = oauthConfig();
  return cfg ? NextResponse.json(authorizationMetadata(cfg), { headers: noStore }) : new NextResponse(null, { status: 404 });
}
