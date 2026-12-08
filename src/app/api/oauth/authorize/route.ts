import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { getSessionUserId } from "@/lib/auth/session";
import { oauthConfig, validateAuthorization, noStore } from "@/lib/mcp/oauth-config";
import { issueCode } from "@/lib/mcp/oauth-grants";

export const dynamic = "force-dynamic";
const escapeHtml = (s: string) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
const error = (status: number, message: string) => NextResponse.json({ error: message }, { status, headers: noStore });

export async function GET(req: Request) {
  const cfg = oauthConfig();
  if (!cfg) return error(404, "OAuth is not configured");
  const params = new URL(req.url).searchParams;
  if (!validateAuthorization(params, cfg)) return error(400, "Invalid authorization request");
  const owner = await getSessionUserId();
  if (!owner) {
    const login = new URL("/login", cfg.origin);
    login.searchParams.set("next", "/api/oauth/authorize?" + params.toString());
    return NextResponse.redirect(login);
  }
  const account = await db.user.findUnique({ where: { id: owner }, select: { email: true } });
  if (!account) return error(401, "Sign in again to authorize");
  // Browsers also apply form-action to the 303 redirect after form submission.
  // Permit the registered callback path, without permitting arbitrary origins.
  const callback = new URL(cfg.redirectUri);
  const callbackSource = callback.origin + callback.pathname.replaceAll(";", "%3B");
  const fields = [...params.entries()].filter(([key]) => ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state", "resource", "scope"].includes(key)).map(([k, v]) => '<input type="hidden" name="' + escapeHtml(k) + '" value="' + escapeHtml(v) + '">').join("");
  return new Response('<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect LEADer</title><main><h1>Connect ChatGPT to LEADer</h1><p>Account: ' + escapeHtml(account.email) + '</p><p>Allow ChatGPT to read and modify your LEADer workspace, including discovery, CRM, tasks, workflows and settings. This can consume configured provider allowances. It cannot mint personal API tokens or change your password.</p><p>You can revoke access in Settings → Security → API access.</p><form method="post" action="/api/oauth/authorize">' + fields + '<button name="decision" value="allow">Allow access</button> <button name="decision" value="deny">Deny</button></form></main></html>', {
    // no-referrer makes browsers send Origin: null on a normal HTML form POST.
    // same-origin preserves the consent origin check and still hides the URL
    // from the cross-origin OAuth callback.
    headers: { ...noStore, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": `default-src 'none'; form-action 'self' ${callbackSource}; frame-ancestors 'none'; base-uri 'none'`, "Referrer-Policy": "same-origin", "X-Content-Type-Options": "nosniff" },
  });
}

export async function POST(req: Request) {
  const cfg = oauthConfig();
  if (!cfg) return error(404, "OAuth is not configured");
  // Only an actual signed-in session, on a same-origin consent form.
  if (req.headers.get("origin") !== cfg.origin) return error(403, "Invalid consent origin");
  const owner = await getSessionUserId();
  if (!owner) return error(401, "Sign in again to authorize");
  if (!req.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) return error(400, "Invalid consent form");
  const params = new URLSearchParams(await req.text());
  const request = validateAuthorization(params, cfg);
  if (!request || params.getAll("decision").length !== 1) return error(400, "Invalid authorization request");
  const callback = new URL(cfg.redirectUri);
  callback.searchParams.set("state", request.state);
  if (params.get("decision") === "deny") callback.searchParams.set("error", "access_denied");
  else if (params.get("decision") === "allow") callback.searchParams.set("code", await issueCode(owner, request.challenge, cfg));
  else return error(400, "A consent decision is required");
  return NextResponse.redirect(callback, { status: 303, headers: noStore });
}
