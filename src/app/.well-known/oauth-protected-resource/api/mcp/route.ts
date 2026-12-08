import { NextResponse } from "next/server";
import { oauthConfig, resourceMetadata, noStore } from "@/lib/mcp/oauth-config";
export const dynamic = "force-dynamic";
export function GET() {
  const cfg = oauthConfig();
  return cfg ? NextResponse.json(resourceMetadata(cfg), { headers: noStore }) : new NextResponse(null, { status: 404 });
}
