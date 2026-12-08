import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const db = {
    discoveryMission: {
      create: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      findFirst: vi.fn(),
      findFirstOrThrow: vi.fn(),
    },
    discoveryLane: {
      findFirst: vi.fn(),
      upsert: vi.fn(),
    },
    discoveryCandidate: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    evidence: {
      create: vi.fn(),
    },
    user: {
      findUnique: vi.fn(),
    },
  };
  return {
    db,
    runDiscoverySearch: vi.fn(),
    runAi: vi.fn(),
  };
});

vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/discovery", () => ({
  runDiscoverySearch: mocks.runDiscoverySearch,
}));
vi.mock("@/lib/ai", () => ({ runAi: mocks.runAi }));
vi.mock("@/lib/discovery/provider-readiness", () => ({ assertDiscoveryReadiness: vi.fn() }));

import { assertDiscoveryReadiness } from "@/lib/discovery/provider-readiness";
import {
  createDiscoveryMission,
  executeDiscoveryMission,
  sanitizeDiscoveryMissionQueries,
} from ".";

const lane = {
  id: "lane-1",
  slug: "funded-work",
  name: "Funded work",
  description: "Funded work",
  workspace: "DK" as const,
  sourceTypes: ["PUBLIC_WEB"],
  queryTemplates: ["software udbud"],
  positiveKeywords: ["software"],
  negativeKeywords: [],
  evidenceRequirements: [],
  scoringConfig: {},
  conversionGuidance: null,
  active: true,
  ownerId: "owner-1",
  createdAt: new Date("2026-06-22T10:00:00.000Z"),
  updatedAt: new Date("2026-06-22T10:00:00.000Z"),
};

const candidate = {
  id: "candidate-1",
  candidateKind: "opportunity" as const,
  title: "Concrete software opportunity",
  description: "A real software assignment, financed by a grant. The buyer søger en ekstern udvikler.",
  rawContent: "A real software assignment, financed by a grant. The buyer søger en ekstern udvikler.",
  url: "https://example.com/projekter/software-opportunity-2026",
  organization: "Example buyer",
  category: "Software",
  sourceName: "Example",
  sourceKind: "web-search" as const,
  provider: "test",
  query: "software udbud",
  matchScore: 80,
  scoreBreakdown: { total: 80 },
  reasons: [],
  signals: [],
  freshness: "active" as const,
  applicationRoute: "UNKNOWN" as const,
  contacts: [],
  attachments: [],
};

const tenderLane = {
  ...lane,
  id: "tender-lane-1",
  slug: "tenders-procurement",
  name: "Tenders / procurement",
  queryTemplates: ["site:udbud.dk/detaljevisning software tilbudsfrist"],
  positiveKeywords: ["udbud", "software"],
  negativeKeywords: ["job", "archive"],
  evidenceRequirements: ["scope", "submission route", "deadline", "buyer"],
};

function activeTenderCandidate() {
  const deadline = new Date(Date.now() + 30 * 86400000);
  return {
    ...candidate,
    id: "tender-candidate",
    title: "Intranet",
    description:
      "Delivery and implementation of a new intranet software solution.",
    rawContent: [
      "Intranet",
      "Ordregiver: METROSELSKABET I/S",
      `Tilbudsfrister: ${deadline.toISOString()}`,
      "CPV: 72200000 Programmeludvikling",
      "Udbuddet omfatter levering og implementering af en digital platform.",
      "noticeId=2de56b9a-b277-4787-9266-531686ad9731",
    ].join("\n"),
    url: "https://udbud.dk/detaljevisning?noticeId=2de56b9a-b277-4787-9266-531686ad9731&noticeVersion=01",
    organization: "METROSELSKABET I/S",
    category: "Tender",
    sourceName: "udbud.dk",
    provider: "udbud.dk",
    query: "software",
    deadline: deadline.toISOString(),
    applicationRoute: "APPLICATION" as const,
    signals: ["deadline", "udbud"],
  };
}

describe("discovery mission execution", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.db.discoveryMission.create.mockResolvedValue({
      id: "created-mission",
      status: "QUEUED",
      warnings: [],
      log: [],
      lane,
      candidates: [],
    });
    mocks.db.discoveryMission.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.discoveryMission.update.mockResolvedValue({});
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "CANCELED",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-1",
      status: "CANCELED",
      warnings: [],
      log: [],
      lane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(lane);
    mocks.db.discoveryLane.upsert.mockResolvedValue({});
    mocks.db.discoveryCandidate.findFirst.mockResolvedValue(null);
    mocks.db.discoveryCandidate.create.mockResolvedValue({
      id: "created-candidate",
      evidence: [],
      lane,
    });
    mocks.db.discoveryCandidate.update.mockResolvedValue({
      id: "updated-candidate",
      evidence: [],
      lane,
    });
    mocks.db.evidence.create.mockResolvedValue({});
    mocks.db.user.findUnique.mockResolvedValue({
      headline: "Fullstack developer",
      bio: null,
      preferredProjectTypes: ["MVP"],
      aiKeys: null,
    });
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [candidate],
      queries: ["software udbud"],
      searchPlan: {
        queries: ["software udbud"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "test",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });
  });

  it("keeps a canceled mission canceled when cancellation lands after search", async () => {
    const result = await executeDiscoveryMission("owner-1", "mission-1", {
      laneId: "lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "focused",
      maxResults: 8,
      includeWeb: true,
      includeSources: false,
      provider: "auto",
    });

    expect(result.mission.status).toBe("CANCELED");
    expect(result.candidates).toEqual([]);
    expect(mocks.db.discoveryCandidate.create).not.toHaveBeenCalled();
    expect(mocks.db.discoveryCandidate.update).not.toHaveBeenCalled();
    expect(mocks.db.discoveryMission.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SUCCESS" }),
      }),
    );
    expect(mocks.db.discoveryMission.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          log: expect.objectContaining({
            push: expect.stringContaining("search results were discarded"),
          }),
        }),
      }),
    );
  });

  it("persists the requested workspace even when the source has no country", async () => {
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "global-run",
      status: "SUCCESS",
      candidates: [],
    });
    mocks.db.discoveryCandidate.findFirst.mockResolvedValue(null);
    mocks.db.discoveryCandidate.create.mockResolvedValue({
      id: "new-candidate",
      evidence: [],
      lane,
    });
    await executeDiscoveryMission("owner-1", "global-run", {
      laneId: lane.id,
      workspace: "GLOBAL",
      query: "software project",
      useAiPlanner: false,
      maxResults: 8,
      includeWeb: true,
      includeSources: false,
      provider: "auto",
    });
    expect(mocks.db.discoveryCandidate.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ workspace: "GLOBAL" }),
      }),
    );
    expect(mocks.db.evidence.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          metadata: expect.objectContaining({
            provenance: expect.objectContaining({ status: "snippet" }),
          }),
        }),
      }),
    );
  });

  it("preserves an older reviewed candidate instead of creating duplicate review records", async () => {
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-2",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane,
      candidates: [],
    });
    mocks.db.discoveryCandidate.findFirst.mockResolvedValue({
      id: "existing-candidate",
      missionId: "older-mission",
      evidence: [{ id: "evidence-1" }],
      lane,
    });
    mocks.db.discoveryCandidate.create.mockResolvedValue({
      id: "duplicate-candidate",
      evidence: [],
      lane,
    });
    mocks.db.evidence.create.mockResolvedValue({});

    await executeDiscoveryMission("owner-1", "mission-2", {
      laneId: "lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "focused",
      maxResults: 8,
      includeWeb: true,
      includeSources: false,
      provider: "auto",
    });

    expect(mocks.db.discoveryCandidate.create).not.toHaveBeenCalled();
    expect(mocks.db.discoveryCandidate.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "existing-candidate" }, data: {} }));
  });

  it("records a phase timing breakdown when a mission completes", async () => {
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-timing",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane,
      candidates: [],
    });
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [],
      queries: ["software udbud"],
      searchPlan: {
        queries: ["software udbud"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "test",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });

    await executeDiscoveryMission("owner-1", "mission-timing", {
      laneId: "lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "focused",
      maxResults: 8,
      includeWeb: true,
      includeSources: false,
      provider: "auto",
    });

    expect(mocks.db.discoveryMission.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "SUCCESS",
          log: expect.objectContaining({
            push: expect.stringContaining("Timing breakdown: prepare"),
          }),
        }),
      }),
    );
  });

  it("dedupes official tenders against legacy URL-key rows by buyer, title, and deadline", async () => {
    const tender = activeTenderCandidate();
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-legacy-dedupe",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane: tenderLane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(tenderLane);
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [tender],
      queries: ["software"],
      searchPlan: {
        queries: ["software"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "udbud.dk",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });
    mocks.db.discoveryCandidate.findFirst.mockResolvedValue({
      id: "legacy-url-key-candidate",
      missionId: "older-mission",
      dedupeKey: tender.url,
      evidence: [{ id: "evidence-1" }],
      lane: tenderLane,
    });
    mocks.db.discoveryCandidate.create.mockResolvedValue({
      id: "duplicate-candidate",
      evidence: [],
      lane: tenderLane,
    });

    await executeDiscoveryMission("owner-1", "mission-legacy-dedupe", {
      laneId: "tender-lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "focused",
      maxResults: 8,
      includeWeb: true,
      includeSources: false,
      provider: "auto",
    });

    expect(mocks.db.discoveryCandidate.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ownerId: "owner-1",
          OR: expect.arrayContaining([
            expect.objectContaining({
              dedupeKey: expect.stringContaining(
                "tender:metroselskabet i/s:intranet:",
              ),
            }),
            expect.objectContaining({
              // Owner-wide: no laneId, so another lane's copy also matches.
              title: { equals: "Intranet", mode: "insensitive" },
              organization: {
                equals: "METROSELSKABET I/S",
                mode: "insensitive",
              },
              deadline: expect.objectContaining({
                gte: expect.any(Date),
                lt: expect.any(Date),
              }),
            }),
          ]),
        }),
      }),
    );
    expect(mocks.db.discoveryCandidate.create).not.toHaveBeenCalled();
    expect(mocks.db.discoveryCandidate.update).toHaveBeenCalled();
  });

  it("uses the official Danish tender index for focused auto tender missions", async () => {
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-3",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane: tenderLane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(tenderLane);
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [],
      queries: ["site:udbud.dk/detaljevisning software tilbudsfrist"],
      searchPlan: {
        queries: ["site:udbud.dk/detaljevisning software tilbudsfrist"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "none",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });

    await executeDiscoveryMission("owner-1", "mission-3", {
      laneId: "tender-lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "focused",
      maxResults: 8,
      includeWeb: true,
      includeSources: true,
      provider: "auto",
    });

    expect(mocks.runDiscoverySearch).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        includeSources: false,
        provider: "none",
        resultKind: "opportunities",
      }),
    );
    expect(mocks.db.discoveryMission.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          log: expect.objectContaining({
            push: expect.stringContaining(
              "official udbud.dk active notices only",
            ),
          }),
        }),
      }),
    );
  });

  it("keeps wide auto Danish tender missions on the official index", async () => {
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-wide-tender",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane: tenderLane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(tenderLane);
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [],
      queries: ["site:udbud.dk/detaljevisning software tilbudsfrist"],
      searchPlan: {
        queries: ["site:udbud.dk/detaljevisning software tilbudsfrist"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "udbud.dk",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });

    await executeDiscoveryMission("owner-1", "mission-wide-tender", {
      laneId: "tender-lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "wide",
      maxResults: 8,
      includeWeb: true,
      includeSources: true,
      provider: "auto",
    });

    expect(mocks.runDiscoverySearch).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        includeSources: false,
        provider: "none",
        resultKind: "opportunities",
      }),
    );
    expect(mocks.db.discoveryMission.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          log: expect.objectContaining({
            push: expect.stringContaining(
              "choose an explicit provider for broad web and source expansion",
            ),
          }),
        }),
      }),
    );
  });

  it("describes queued automatic Danish tender missions as official udbud.dk searches", async () => {
    mocks.db.discoveryLane.findFirst.mockResolvedValue(tenderLane);

    await createDiscoveryMission("owner-1", {
      laneId: "tender-lane-1",
      query: "software udbud",
      useAiPlanner: false,
      searchMode: "balanced",
      maxResults: 8,
      includeWeb: true,
      includeSources: true,
      provider: "auto",
    });

    expect(mocks.db.discoveryMission.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          log: expect.arrayContaining([
            expect.stringContaining(
              "Queued balanced mission for official udbud.dk active notices using auto.",
            ),
          ]),
        }),
      }),
    );
  });

  it("does not create a mission or run a planner if the selected provider is disconnected", async () => {
    vi.mocked(assertDiscoveryReadiness).mockRejectedValueOnce(new Error("No Antigravity subscription connected"));
    await expect(createDiscoveryMission("owner-1", {
      laneId: lane.id, maxResults: 8, includeWeb: true, includeSources: true, provider: "auto", useAiPlanner: true,
    })).rejects.toThrow("No Antigravity subscription connected");
    expect(mocks.db.discoveryMission.create).not.toHaveBeenCalled();
    expect(mocks.runAi).not.toHaveBeenCalled();
    expect(mocks.runDiscoverySearch).not.toHaveBeenCalled();
  });

  it("passes lane negative keywords into discovery search exclusions", async () => {
    const startupLane = {
      ...lane,
      slug: "direct-startup-mvp",
      name: "Direct startup / MVP clients",
      negativeKeywords: ["job", "linkedin", "the hub"],
      evidenceRequirements: ["explicit product or technical need"],
    };
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-4",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane: startupLane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(startupLane);
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [],
      queries: ["startup mvp"],
      searchPlan: {
        queries: ["startup mvp"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "test",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });

    await executeDiscoveryMission("owner-1", "mission-4", {
      laneId: "lane-1",
      query: "startup mvp",
      useAiPlanner: false,
      searchMode: "balanced",
      maxResults: 8,
      includeWeb: true,
      includeSources: true,
      provider: "auto",
    });

    expect(mocks.runDiscoverySearch).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        excludedTerms: expect.arrayContaining(["job", "linkedin", "the hub"]),
      }),
    );
  });

  it("drops AI-planned job and social probes before provider search", async () => {
    const startupLane = {
      ...lane,
      slug: "direct-startup-mvp",
      name: "Direct startup / MVP clients",
      queryTemplates: ["startup MVP paid pilot Denmark"],
      positiveKeywords: ["startup", "MVP", "prototype"],
      negativeKeywords: ["job", "linkedin", "the hub"],
      evidenceRequirements: ["explicit product or technical need"],
    };
    mocks.db.discoveryMission.findFirst.mockResolvedValue({
      status: "RUNNING",
    });
    mocks.db.discoveryMission.findFirstOrThrow.mockResolvedValue({
      id: "mission-ai-probes",
      status: "SUCCESS",
      warnings: [],
      log: [],
      lane: startupLane,
      candidates: [],
    });
    mocks.db.discoveryLane.findFirst.mockResolvedValue(startupLane);
    mocks.runAi.mockResolvedValue({
      mocked: false,
      model: "test-model",
      data: {
        summary: "Find startup MVP work.",
        queries: [
          "site:linkedin.com/posts founder startup MVP udvikler Danmark",
          "site:thehub.io startup MVP developer Denmark",
          "startup MVP paid pilot Denmark",
        ],
        requiredTerms: [],
        excludedTerms: [],
        positiveKeywords: ["startup", "MVP"],
        evidenceRequirements: ["explicit product or technical need"],
        suggestedLaneSlug: "direct-startup-mvp",
        confidence: 70,
        notes: [],
      },
    });
    mocks.runDiscoverySearch.mockResolvedValue({
      candidates: [],
      queries: ["startup MVP paid pilot Denmark"],
      searchPlan: {
        queries: ["startup MVP paid pilot Denmark"],
        focusTerms: [],
        avoidTerms: [],
        rationale: "",
        usedAi: false,
      },
      provider: "test",
      providerConfigured: true,
      sourceScanCount: 0,
      warnings: [],
    });

    await executeDiscoveryMission("owner-1", "mission-ai-probes", {
      laneId: "lane-1",
      query: "Programmering af mvp",
      useAiPlanner: true,
      searchMode: "balanced",
      maxResults: 8,
      includeWeb: true,
      includeSources: true,
      provider: "auto",
    });

    expect(mocks.runDiscoverySearch).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        queryVariants: expect.not.arrayContaining([
          expect.stringContaining("linkedin.com"),
          expect.stringContaining("thehub.io"),
        ]),
      }),
    );
    expect(mocks.runDiscoverySearch).toHaveBeenCalledWith(
      "owner-1",
      expect.objectContaining({
        queryVariants: expect.arrayContaining([
          "startup MVP paid pilot Denmark",
        ]),
      }),
    );
    expect(mocks.db.discoveryMission.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          log: expect.objectContaining({
            push: expect.stringContaining("Discarded 2 probes before search"),
          }),
        }),
      }),
    );
    expect(mocks.db.discoveryMission.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          warnings: expect.arrayContaining([
            expect.stringContaining("Discarded 2 probes before search"),
          ]),
        }),
      }),
    );
  });

  it("keeps negative query modifiers while blocking positive bad domains", () => {
    const result = sanitizeDiscoveryMissionQueries(
      { negativeKeywords: ["job", "linkedin", "the hub"] },
      [
        "startup MVP paid pilot Denmark -job -internship",
        "site:linkedin.com/posts founder startup MVP udvikler Danmark",
        "site:thehub.io startup MVP developer Denmark -internship",
      ],
    );

    expect(result.queries).toEqual([
      "startup MVP paid pilot Denmark -job -internship",
    ]);
    expect(result.reasons).toEqual([
      "1 blocked term: linkedin",
      "1 blocked term: the hub",
    ]);
  });
});
