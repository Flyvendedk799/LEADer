import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ status: vi.fn(), reserveUsage: vi.fn() }));
vi.mock("@/lib/ai/credentials", () => ({
  antigravityAccountStore: () => ({ status: mocks.status }),
  claudeAccountStore: () => ({ status: vi.fn().mockResolvedValue({ connected: false }) }),
  localClaudeCredential: { status: vi.fn().mockResolvedValue({ connected: false }) },
  localCodexCredential: { status: vi.fn().mockResolvedValue({ connected: false }) },
}));
vi.mock("@/lib/jobs/usage", () => ({ reserveUsage: mocks.reserveUsage, finishUsage: vi.fn() }));

import { assertDiscoveryReadiness, discoveryProviderReadiness } from "./provider-readiness";
import { aiConfig, aiProviderReadiness, chat } from "@/lib/ai/provider";

const gemini = { provider: "gemini-subscription" };

describe("owner-scoped provider readiness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.status.mockResolvedValue({ connected: false });
    for (const key of ["TAVILY_API_KEY", "BRAVE_SEARCH_API_KEY", "SERPER_API_KEY"]) vi.stubEnv(key, "");
  });

  afterEach(() => vi.unstubAllEnvs());

  it("distinguishes selected Gemini from a locally connected account", async () => {
    expect(await discoveryProviderReadiness(gemini, "owner-1")).toMatchObject({
      searchConfigured: true, searchProvider: "google", searchReady: false, reason: expect.stringContaining("No Antigravity subscription connected"),
    });
    expect(await aiProviderReadiness(gemini, "owner-1")).toMatchObject({ configured: true, ready: false });
    expect(mocks.status).toHaveBeenCalledWith("owner-1");
    mocks.status.mockResolvedValue({ connected: true });
    expect(await discoveryProviderReadiness(gemini, "owner-1")).toMatchObject({ searchReady: true, verification: "connected" });
  });

  it.each([true, false])("rejects disconnected Google before any budget use (planner=%s)", async useAiPlanner => {
    await expect(assertDiscoveryReadiness("owner-1", gemini, { provider: "auto", includeWeb: true, useAiPlanner }))
      .rejects.toMatchObject({ status: 409, message: expect.stringContaining("No Antigravity subscription connected") });
    expect(mocks.reserveUsage).not.toHaveBeenCalled();
  });

  it("allows source-only and official-only searches without credentials, but not explicitly requested AI planning", async () => {
    await expect(assertDiscoveryReadiness("owner-1", gemini, { provider: "none", includeWeb: false, useAiPlanner: false })).resolves.toBeUndefined();
    await expect(assertDiscoveryReadiness("owner-1", gemini, { provider: "auto", includeWeb: true, useAiPlanner: false }, true)).resolves.toBeUndefined();
    await expect(assertDiscoveryReadiness("owner-1", gemini, { provider: "none", includeWeb: false, useAiPlanner: true })).rejects.toMatchObject({ status: 409 });
  });

  it("does not reserve AI budget for a missing connection", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      await expect(chat([{ role: "user", content: "test" }], {}, aiConfig(gemini, "owner-1"))).rejects.toThrow("No Antigravity subscription connected");
      expect(mocks.reserveUsage).not.toHaveBeenCalled();
    } finally { vi.stubEnv("NODE_ENV", "test"); }
  });
});
