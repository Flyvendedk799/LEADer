import { aiProviderReadiness } from "@/lib/ai/provider";
import { getStoredSearchApiKey, normalizeStoredAiKeys, type SearchProvider } from "@/lib/ai/keys";
import { antigravityAccountStore } from "@/lib/ai/credentials";
import { HttpError } from "@/lib/api";

export function searchProviderFromEnv(
  requested: SearchProvider | "auto" | "none" = "auto",
  aiKeys?: unknown,
): {
  provider: SearchProvider | "google" | "none";
  apiKey: string;
  configured: boolean;
  source: "user" | "env" | "subscription" | "none";
} {
  if (requested === "none") {
    return { provider: "none", apiKey: "", configured: false, source: "none" };
  }

  const stored = normalizeStoredAiKeys(aiKeys);
  const providers =
    requested === "auto"
      ? ([stored?.searchProvider, "tavily", "brave", "serper"].filter(
          Boolean,
        ) as SearchProvider[])
      : [requested as SearchProvider];
  const ordered = [...new Set(providers)];

  for (const provider of ordered) {
    const apiKey = getStoredSearchApiKey(aiKeys, provider);
    if (apiKey) return { provider, apiKey, configured: true, source: "user" };
  }

  const envKeys: Record<SearchProvider, string | undefined> = {
    tavily: process.env.TAVILY_API_KEY,
    brave: process.env.BRAVE_SEARCH_API_KEY,
    serper: process.env.SERPER_API_KEY,
  };
  for (const provider of ordered) {
    const apiKey = envKeys[provider]?.trim();
    if (apiKey) return { provider, apiKey, configured: true, source: "env" };
  }

  // No search key anywhere: an Antigravity plan can still search the open web
  // through Google grounding, so "auto" falls back to it.
  if (requested === "auto" && stored?.provider === "gemini-subscription") {
    return { provider: "google", apiKey: "", configured: true, source: "subscription" };
  }

  return {
    provider: requested === "auto" ? "none" : (requested ?? "none"),
    apiKey: "",
    configured: false,
    source: "none",
  };
}


export async function discoveryProviderReadiness(aiKeys: unknown, ownerId: string, provider: SearchProvider | "auto" | "none" = "auto") {
  const state = searchProviderFromEnv(provider, aiKeys);
  const stored = normalizeStoredAiKeys(aiKeys);
  const hasStoredKey = provider === "auto"
    ? Object.values(stored?.searchKeys ?? {}).some(key => Boolean(key?.encryptedApiKey))
    : provider !== "none" && Boolean(stored?.searchKeys?.[provider]?.encryptedApiKey);
  const configured = state.configured || hasStoredKey;
  const google = state.provider === "google";
  const connected = google ? Boolean((await antigravityAccountStore().status(ownerId).catch(() => null))?.connected) : state.configured;
  return {
    searchConfigured: configured, searchReady: connected, searchProvider: state.provider,
    verification: connected ? (google ? "connected" as const : "unverified-key" as const) : "missing" as const,
    reason: connected ? null : google
      ? "No Antigravity subscription connected. Reconnect Gemini in Settings → AI, or select a configured search API key."
      : provider === "none" ? "Web search disabled" : "No usable search key. Configure or re-enter Tavily, Brave Search or Serper in Settings → AI.",
  };
}

/** Reject the requested unavailable surface before creating a mission or spending
 * on planning. Source-only and official-only tender runs require no web provider. */
export async function assertDiscoveryReadiness(ownerId: string, aiKeys: unknown, input: {
  includeWeb?: boolean; useAiPlanner?: boolean; provider?: SearchProvider | "auto" | "none";
}, officialOnly = false) {
  if (input.includeWeb !== false && input.provider !== "none" && !officialOnly) {
    const search = await discoveryProviderReadiness(aiKeys, ownerId, input.provider);
    if (!search.searchReady) throw new HttpError(409, search.reason + " Alternatively, run sources only with AI planning off.");
  }
  if (input.useAiPlanner === true) {
    const ai = await aiProviderReadiness(aiKeys, ownerId);
    if (!ai.ready) throw new HttpError(409, ai.reason + " Turn off AI planning to run without it.");
  }
}
