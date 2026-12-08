import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { SESSION_COOKIE, bearerApiToken } from "@/lib/auth/constants";

// Lightweight auth gate. The middleware only checks for the presence of a
// session cookie (it runs on the edge and can't touch the DB) — full validation
// happens server-side in getCurrentUser(). Unauthenticated page requests are
// redirected to /login; unauthenticated API requests get a 401.
//
// Dev bypass (AUTH_DEV_BYPASS=true, non-prod) skips the gate entirely.
// API requests may instead carry `Authorization: Bearer ldr_…` (personal API token).

const PUBLIC_PAGES = ["/login", "/register"];
const PUBLIC_API_PREFIXES = ["/api/auth", "/api/health", "/api/cron", "/api/oauth"];

function isPublic(pathname: string): boolean {
  if (PUBLIC_PAGES.includes(pathname)) return true;
  if (pathname === "/api/mcp" || pathname === "/.well-known/oauth-authorization-server" ||
      pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/api/mcp") return true;
  if (PUBLIC_API_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`))) return true;
  return false;
}

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (isPublic(pathname)) return NextResponse.next();

  const devBypass =
    process.env.NODE_ENV !== "production" && process.env.AUTH_DEV_BYPASS === "true";
  const hasSession = Boolean(req.cookies.get(SESSION_COOKIE)?.value);
  // API tokens are validated server-side in getCurrentUser(); the edge only
  // lets a well-formed one through to /api routes.
  if (pathname.startsWith("/api/") && bearerApiToken(req.headers.get("authorization"))) {
    return NextResponse.next();
  }

  if (hasSession || devBypass) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  }

  const loginUrl = new URL("/login", req.url);
  if (pathname !== "/") loginUrl.searchParams.set("next", pathname + req.nextUrl.search);
  return NextResponse.redirect(loginUrl);
}

export const config = {
  // Run on everything except Next internals and common static assets.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|robots.txt|.*\\.(?:png|jpg|jpeg|svg|ico|webp)$).*)"],
};
