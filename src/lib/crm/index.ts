import { citeCandidateFields } from "@/lib/discovery/field-evidence";
import { qualifyCandidate } from "@/lib/discovery/qualification";
import { linkOpportunityForDeal } from "@/lib/crm/promote";
import { taskWorkspaceWhere } from "@/lib/tasks/scope";
import { dealQuery } from "@/lib/crm/deal-query";
import type { Prisma } from "@prisma/client";

import { HttpError } from "@/lib/api";
import { assertDiscoveryReadiness } from "@/lib/discovery/provider-readiness";
import { db } from "@/lib/db";
import { runAi } from "@/lib/ai";
import {
  runDiscoverySearch,
  type DiscoveryCandidateDto,
} from "@/lib/discovery";
import { discoveryCandidateDedupeKey, discoveryCandidateDedupeKeys } from "@/lib/crm/candidate-dedupe";
import {
  extractPastedLeads,
  pastedLeadToCandidate,
} from "@/lib/discovery/paste-import";
import {
  discoveryCountLabel,
  discoveryLogEntry,
  discoveryPhaseTimingSummary,
  formatDiscoveryElapsed,
} from "@/lib/crm/discovery-logging";
import { maintainDiscoveryCandidates } from "@/lib/crm/lane-hygiene";
import { applySupplierFit, DEFAULT_CAPACITY_DKK, supplierFit } from "@/lib/crm/supplier-fit";
import { companyProfile } from "@/lib/company-profile";
import {
  ensureDefaultDiscoveryLanes,
  filterVisibleLaneCandidates,
  laneCandidateGate,
  laneFit,
  laneMissionQueries,
  missionQuery,
  type LaneFitResult,
} from "@/lib/crm/lanes";
import { confidenceScore, pursuitScore } from "@/lib/crm/scoring";
import type {
  AccountType,
  DealStatus,
  DiscoveryAiSearchPlan,
  DiscoverySearchMode,
  Workspace,
} from "@/lib/types";

const OPEN_DEAL_STATUSES: DealStatus[] = [
  "DISCOVERED",
  "QUALIFYING",
  "INTERESTING",
  "CONTACTED",
  "PROPOSAL",
  "NEGOTIATION",
];

const clampScore = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

type MissionLane = {
  id: string;
  slug: string;
  name: string;
  description: string;
  workspace: Workspace;
  sourceTypes: string[];
  queryTemplates: string[];
  positiveKeywords: string[];
  negativeKeywords: string[];
  evidenceRequirements: string[];
  conversionGuidance?: string | null;
};

export type DiscoveryMissionInput = {
  laneId: string;
  query?: string;
  freeformBrief?: string;
  useAiPlanner?: boolean;
  searchMode?: DiscoverySearchMode;
  queryCount?: number;
  requiredTerms?: string[];
  excludedTerms?: string[];
  workspace?: Workspace;
  maxResults: number;
  includeWeb: boolean;
  includeSources: boolean;
  provider: "auto" | "tavily" | "brave" | "serper" | "none";
};

export const DEAL_INCLUDE = {
  account: true,
  lane: true,
  evidence: { orderBy: { createdAt: "desc" as const }, take: 5 },
  tasks: {
    orderBy: [{ status: "asc" as const }, { dueAt: "asc" as const }],
    take: 8,
  },
  conversionAssets: { orderBy: { createdAt: "desc" as const }, take: 5 },
  touchpoints: { orderBy: { occurredAt: "desc" as const }, take: 8 },
  people: { include: { person: true } },
} satisfies Prisma.DealInclude;

export type DealWithRelations = Prisma.DealGetPayload<{
  include: typeof DEAL_INCLUDE;
}>;

const DISCOVERY_MISSION_INCLUDE = {
  lane: true,
  candidates: {
    include: { evidence: true, deal: true, account: true },
    orderBy: [
      { pursuitScore: "desc" as const },
      { createdAt: "desc" as const },
    ],
  },
} satisfies Prisma.DiscoveryMissionInclude;

type PreparedDiscoveryMission = {
  lane: MissionLane;
  workspace: Workspace;
  plan?: DiscoveryAiSearchPlan;
  queries: string[];
  query: string;
  requiredTerms: string[];
  excludedTerms: string[];
  scoringLane: MissionLane;
  discardedProbeCount: number;
  discardedProbeReasons: string[];
};

type LaneFilteredDiscoveryCandidates = {
  candidates: DiscoveryCandidateDto[];
  removed: number;
  reasons: string[];
};

function clean(value?: string | null, fallback = "Unknown account") {
  return value?.replace(/\s+/g, " ").trim() || fallback;
}

function missionSurfaces(
  input: Pick<DiscoveryMissionInput, "includeWeb" | "includeSources">,
) {
  return (
    [input.includeWeb ? "web" : "", input.includeSources ? "sources" : ""]
      .filter(Boolean)
      .join(" + ") || "none"
  );
}

function isOfficialOnlyTenderInput(
  lane: Pick<MissionLane, "slug">,
  workspace: Workspace,
  input: Pick<DiscoveryMissionInput, "provider">,
) {
  return (
    lane.slug === "tenders-procurement" &&
    workspace === "DK" &&
    input.provider === "auto"
  );
}

function missionStartMessage(
  status: string,
  lane: Pick<MissionLane, "slug">,
  workspace: Workspace,
  input: Pick<
    DiscoveryMissionInput,
    "includeWeb" | "includeSources" | "provider" | "searchMode"
  >,
) {
  const verb = status === "RUNNING" ? "Started" : "Queued";
  const mode = input.searchMode ?? "balanced";
  if (isOfficialOnlyTenderInput(lane, workspace, input)) {
    return `${verb} ${mode} mission for official udbud.dk active notices using auto.`;
  }
  return `${verb} ${mode} mission for ${missionSurfaces(input)} using ${input.provider}.`;
}

function host(url?: string | null) {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return undefined;
  }
}

function accountTypeFrom(input: {
  organization?: string | null;
  category?: string | null;
  sourceKind?: string | null;
  laneSlug?: string | null;
}): AccountType {
  const text =
    `${input.organization ?? ""} ${input.category ?? ""} ${input.laneSlug ?? ""}`.toLowerCase();
  if (
    input.sourceKind === "community" ||
    text.includes("community") ||
    text.includes("facebook")
  )
    return "COMMUNITY";
  if (
    text.includes("tender") ||
    text.includes("procurement") ||
    text.includes("udbud")
  )
    return "PUBLIC_BUYER";
  if (
    text.includes("startup") ||
    text.includes("mvp") ||
    text.includes("accelerator")
  )
    return "STARTUP";
  return "COMPANY";
}

function dateOrUndefined(value?: string | Date | null) {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

function cleanTerm(value?: string | null, max = 80) {
  return value?.replace(/\s+/g, " ").trim().slice(0, max) || "";
}

function cleanTerms(values: string[] = [], limit = 12, maxLength = 80) {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const cleaned = cleanTerm(value, maxLength);
    const key = cleaned.toLowerCase();
    if (!cleaned || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= limit) break;
  }
  return out;
}

function dayRange(date: Date) {
  const start = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  return { gte: start, lt: new Date(start.getTime() + 86400000) };
}

function discoveryCandidateDedupeWhere(
  ownerId: string,
  lane: { id: string; slug: string },
  candidate: DiscoveryCandidateDto,
  deadline: Date | undefined,
  dedupeKey: string,
): Prisma.DiscoveryCandidateWhereInput {
  // Matching is owner-wide, not per lane: the same tender or page found by two
  // lanes is one lead.
  const alternatives: Prisma.DiscoveryCandidateWhereInput[] = [
    ...new Set([dedupeKey, ...discoveryCandidateDedupeKeys(candidate, deadline ?? null)]),
  ].map((key) => ({ dedupeKey: key }));
  const title = cleanTerm(candidate.title, 220);
  const organization = cleanTerm(candidate.organization, 180);
  void lane;

  if (title && organization && deadline) {
    alternatives.push({
      title: { equals: title, mode: "insensitive" },
      organization: { equals: organization, mode: "insensitive" },
      deadline: dayRange(deadline),
    });
  }

  return {
    ownerId,
    OR: alternatives,
  };
}

function queryLimitForMode(
  mode: DiscoverySearchMode = "balanced",
  explicit?: number,
) {
  if (explicit) return explicit;
  if (mode === "focused") return 3;
  if (mode === "wide") return 7;
  return 5;
}

function stripNegativeQueryModifiers(query: string) {
  return query
    .replace(/-\s*"[^"]*"/g, " ")
    .replace(/-\s*'[^']*'/g, " ")
    .replace(/-\S+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function escapedRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function positiveQueryIncludesTerm(query: string, term: string) {
  const cleanTermValue = term.toLowerCase().replace(/\s+/g, " ").trim();
  if (!cleanTermValue) return false;
  const positiveQuery = stripNegativeQueryModifiers(query);

  if (cleanTermValue === "linkedin")
    return /(?:^|[^\w])linkedin(?:[^\w]|$)|linkedin\.com/.test(positiveQuery);
  if (cleanTermValue === "the hub")
    return /the\s*hub|thehub\.io/.test(positiveQuery);
  if (cleanTermValue === "udbud.co") return /udbud\.co/.test(positiveQuery);
  if (cleanTermValue === "archive")
    return /(?:^|[^\w])archive(?:[^\w]|$)|\/archive\b/.test(positiveQuery);
  if (cleanTermValue === "arkiv")
    return /(?:^|[^\w])arkiv(?:[^\w]|$)|\/arkiv\b/.test(positiveQuery);
  if (cleanTermValue === "job" || cleanTermValue === "jobs") {
    return /(?:^|[^\w])jobs?(?:[^\w]|$)|\/jobs?\b|careers?\b|stillinger?\b|jobopslag\b|thehub\.io/.test(
      positiveQuery,
    );
  }

  if (cleanTermValue.length <= 3) {
    return new RegExp(
      `(^|[^a-z0-9æøå])${escapedRegExp(cleanTermValue)}([^a-z0-9æøå]|$)`,
      "i",
    ).test(positiveQuery);
  }
  return positiveQuery.includes(cleanTermValue);
}

function blockedProbeReason(
  lane: Pick<MissionLane, "negativeKeywords">,
  query: string,
) {
  const priority = [
    "linkedin",
    "the hub",
    "udbud.co",
    "archive",
    "arkiv",
    "job",
    "jobs",
  ];
  const blocker = cleanTerms(lane.negativeKeywords ?? [], 24)
    .sort((a, b) => {
      const aIndex = priority.indexOf(a.toLowerCase());
      const bIndex = priority.indexOf(b.toLowerCase());
      return (
        (aIndex === -1 ? priority.length : aIndex) -
        (bIndex === -1 ? priority.length : bIndex)
      );
    })
    .find((term) => positiveQueryIncludesTerm(query, term));
  return blocker ? `blocked term: ${blocker}` : null;
}

function countReasons(reasons: string[]) {
  const counts = new Map<string, number>();
  for (const reason of reasons)
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${count} ${reason}`);
}

export function sanitizeDiscoveryMissionQueries(
  lane: Pick<MissionLane, "negativeKeywords">,
  queries: string[],
) {
  const accepted: string[] = [];
  const rejectedReasons: string[] = [];

  for (const query of queries) {
    const reason = blockedProbeReason(lane, query);
    if (reason) {
      rejectedReasons.push(reason);
      continue;
    }
    accepted.push(query);
  }

  return {
    queries: accepted,
    removed: rejectedReasons.length,
    reasons: countReasons(rejectedReasons),
  };
}

function profileString(user: {
  headline?: string | null;
  bio?: string | null;
  preferredProjectTypes?: string[];
}) {
  return (
    [
      user.headline,
      user.bio,
      user.preferredProjectTypes?.length
        ? `Preferred project types: ${user.preferredProjectTypes.join(", ")}.`
        : "",
    ]
      .filter(Boolean)
      .join("\n") || undefined
  );
}

function filterCandidatesForLane(
  lane: Pick<
    MissionLane,
    | "slug"
    | "name"
    | "queryTemplates"
    | "positiveKeywords"
    | "negativeKeywords"
    | "evidenceRequirements"
  >,
  candidates: DiscoveryCandidateDto[],
): LaneFilteredDiscoveryCandidates {
  const reasonCounts = new Map<string, number>();
  const filtered: DiscoveryCandidateDto[] = [];

  for (const candidate of candidates) {
    const gate = laneCandidateGate(lane, candidate);
    if (gate.allowed) {
      filtered.push(candidate);
      continue;
    }
    const reason = gate.reason ?? "lane guard";
    reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
  }

  const reasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${count} ${reason}`);

  return {
    candidates: filtered,
    removed: candidates.length - filtered.length,
    reasons,
  };
}

function parsePlanData(data: unknown): DiscoveryAiSearchPlan | undefined {
  if (!data || typeof data !== "object") return undefined;
  const record = data as Record<string, unknown>;
  const arrayOfStrings = (value: unknown, limit: number) =>
    Array.isArray(value)
      ? cleanTerms(
          value.filter((item): item is string => typeof item === "string"),
          limit,
        )
      : [];

  const queries = arrayOfStrings(record.queries, 8);
  if (!queries.length) return undefined;
  const confidence =
    typeof record.confidence === "number" ? clampScore(record.confidence) : 50;
  return {
    summary:
      typeof record.summary === "string"
        ? cleanTerm(record.summary, 320)
        : "AI generated discovery plan",
    queries,
    requiredTerms: arrayOfStrings(record.requiredTerms, 8),
    excludedTerms: arrayOfStrings(record.excludedTerms, 8),
    positiveKeywords: arrayOfStrings(record.positiveKeywords, 10),
    evidenceRequirements: arrayOfStrings(record.evidenceRequirements, 6),
    suggestedLaneSlug:
      typeof record.suggestedLaneSlug === "string"
        ? cleanTerm(record.suggestedLaneSlug, 80)
        : undefined,
    confidence,
    notes: arrayOfStrings(record.notes, 5),
  };
}

async function planDiscoverySearch(
  ownerId: string,
  lane: MissionLane,
  input: {
    query?: string;
    freeformBrief?: string;
    searchMode?: DiscoverySearchMode;
    requiredTerms?: string[];
    excludedTerms?: string[];
  },
  workspace: Workspace,
) {
  const freeform = cleanTerm(input.freeformBrief || input.query, 1200);
  if (!freeform) return undefined;

  const user = await db.user.findUnique({
    where: { id: ownerId },
    select: {
      headline: true,
      bio: true,
      preferredProjectTypes: true,
      aiKeys: true,
    },
  });

  const context = [
    `Freeform brief:\n${freeform}`,
    `Selected lane: ${lane.name} (${lane.slug})`,
    `Lane description: ${lane.description}`,
    `Workspace: ${workspace}`,
    `Search mode: ${input.searchMode ?? "balanced"}`,
    `Lane query templates: ${lane.queryTemplates.join(" | ")}`,
    `Lane positive keywords: ${lane.positiveKeywords.join(", ")}`,
    `Lane negative keywords: ${lane.negativeKeywords.join(", ")}`,
    `Lane evidence requirements: ${lane.evidenceRequirements.join(", ")}`,
    input.requiredTerms?.length
      ? `User must include terms: ${input.requiredTerms.join(", ")}`
      : "",
    input.excludedTerms?.length
      ? `User excluded terms: ${input.excludedTerms.join(", ")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const result = await runAi({
    action: "planDiscoverySearch",
    context,
    profile: user ? profileString(user) : undefined,
    aiKeys: user?.aiKeys,
    accountId: ownerId,
  });
  if (result.mocked) return undefined;
  const plan = parsePlanData(result.data);
  if (!plan) return undefined;
  return {
    ...plan,
    notes: [
      ...plan.notes,
      result.mocked
        ? "AI planner used deterministic mock output."
        : `AI planner used ${result.model}.`,
    ].slice(0, 6),
  };
}

export async function ensureAccount(
  ownerId: string,
  input: {
    name?: string | null;
    website?: string | null;
    country?: string | null;
    region?: string | null;
    workspace?: Workspace;
    type?: AccountType;
    source?: string | null;
    fitScore?: number | null;
  },
  client: Prisma.TransactionClient = db,
) {
  const name = clean(input.name || host(input.website), "Unknown account");
  return client.account.upsert({
    where: { ownerId_name: { ownerId, name } },
    update: {},
    create: {
      ownerId,
      name,
      website: input.website || undefined,
      domain: host(input.website),
      country: input.country || undefined,
      region: input.region || undefined,
      workspace: input.workspace ?? "DK",
      type: input.type ?? "UNKNOWN",
      source: input.source || undefined,
      fitScore: input.fitScore ?? undefined,
    },
  });
}

export async function listDeals(ownerId: string, params: URLSearchParams) {
  const { where, orderBy, page, pageSize } = dealQuery(ownerId, params);

  const [items, total] = await Promise.all([
    db.deal.findMany({
      where,
      include: DEAL_INCLUDE,
      orderBy,
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    db.deal.count({ where }),
  ]);
  return { items, total, page, pageSize };
}

export async function getCockpit(ownerId: string, workspace: Workspace = "DK") {
  const now = new Date();
  const staleCutoff = new Date(now.getTime() - 14 * 86400000);
  await maintainDiscoveryCandidates(ownerId).catch(() => null);

  const [
    openDeals,
    wonDeals,
    lostDeals,
    hotCandidatesRaw,
    overdueTasks,
    dueTasks,
    upcomingDeadlines,
    staleDeals,
    pipelineValue,
    statusGroups,
  ] = await Promise.all([
    db.deal.count({
      where: { ownerId, workspace, status: { in: OPEN_DEAL_STATUSES } },
    }),
    db.deal.count({ where: { ownerId, workspace, status: "WON" } }),
    db.deal.count({ where: { ownerId, workspace, status: "LOST" } }),
    db.discoveryCandidate.findMany({
      where: { ownerId, workspace, status: "NEW", OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: new Date() } }], pursuitScore: { gte: 70 } },
      include: {
        lane: true,
        evidence: { take: 1, orderBy: { createdAt: "desc" } },
      },
      orderBy: { pursuitScore: "desc" },
      take: 24,
    }),
    db.task.findMany({
      where: {
        ownerId,
        status: "OPEN",
        dueAt: { lt: now },
        ...taskWorkspaceWhere(workspace),
      },
      include: { deal: { include: { account: true } } },
      orderBy: { dueAt: "asc" },
      take: 8,
    }),
    db.task.findMany({
      where: {
        ownerId,
        status: "OPEN",
        dueAt: { gte: now, lte: new Date(now.getTime() + 7 * 86400000) },
        ...taskWorkspaceWhere(workspace),
      },
      include: { deal: { include: { account: true } } },
      orderBy: { dueAt: "asc" },
      take: 8,
    }),
    db.deal.findMany({
      where: {
        ownerId,
        workspace,
        status: { in: OPEN_DEAL_STATUSES },
        deadline: { gte: now },
      },
      include: { account: true },
      orderBy: { deadline: "asc" },
      take: 8,
    }),
    db.deal.findMany({
      where: {
        ownerId,
        workspace,
        status: { in: OPEN_DEAL_STATUSES },
        updatedAt: { lt: staleCutoff },
      },
      include: { account: true },
      orderBy: { updatedAt: "asc" },
      take: 8,
    }),
    db.deal.aggregate({
      where: { ownerId, workspace, status: { in: OPEN_DEAL_STATUSES } },
      _sum: { valueMax: true, valueMin: true },
    }),
    db.deal.groupBy({
      by: ["status"],
      where: { ownerId, workspace },
      _count: { _all: true },
    }),
  ]);

  return {
    openDeals,
    wonDeals,
    lostDeals,
    hotCandidates: filterVisibleLaneCandidates(hotCandidatesRaw).slice(0, 8),
    overdueTasks,
    dueTasks,
    upcomingDeadlines,
    staleDeals,
    pipelineValue:
      pipelineValue._sum.valueMax ?? pipelineValue._sum.valueMin ?? 0,
    byStatus: statusGroups.map((group) => ({
      status: group.status as DealStatus,
      count: group._count._all,
    })),
  };
}

async function prepareDiscoveryMission(
  ownerId: string,
  input: DiscoveryMissionInput,
): Promise<PreparedDiscoveryMission> {
  await ensureDefaultDiscoveryLanes(ownerId);
  const lane = await db.discoveryLane.findFirst({
    where: { id: input.laneId, ownerId },
  });
  if (!lane) throw new Error("Discovery lane not found");

  await preflightMission(ownerId, input, lane as MissionLane);
  const workspace = input.workspace ?? (lane.workspace as Workspace);
  const queryCount = queryLimitForMode(input.searchMode, input.queryCount);
  const plan = input.useAiPlanner
    ? await planDiscoverySearch(ownerId, lane as MissionLane, input, workspace)
    : undefined;
  const focus = cleanTerm(input.query || input.freeformBrief, 500);
  const laneQueries = laneMissionQueries(lane, focus, queryCount);
  const planQueries = plan?.queries ?? [];
  const querySeeds =
    lane.slug === "tenders-procurement"
      ? [...laneQueries, ...planQueries]
      : [...planQueries, ...laneQueries];
  const sanitizedQuerySeeds = sanitizeDiscoveryMissionQueries(
    lane as MissionLane,
    [
      ...querySeeds,
      ...(focus
        ? [`${focus} ${lane.positiveKeywords.slice(0, 5).join(" ")}`]
        : []),
    ],
  );
  const queries = cleanTerms(sanitizedQuerySeeds.queries, queryCount, 360);
  const query = queries[0] || missionQuery(lane, input.query);
  const requiredTerms = cleanTerms(input.requiredTerms, 12);
  const excludedTerms = cleanTerms(
    [
      ...(input.excludedTerms ?? []),
      ...(plan?.excludedTerms ?? []),
      ...(lane.negativeKeywords ?? []),
    ],
    18,
  );
  const scoringLane: MissionLane = {
    ...(lane as MissionLane),
    positiveKeywords: cleanTerms(
      [...(lane.positiveKeywords ?? []), ...(plan?.positiveKeywords ?? [])],
      24,
    ),
    negativeKeywords: cleanTerms(
      [...(lane.negativeKeywords ?? []), ...excludedTerms],
      24,
    ),
    evidenceRequirements: cleanTerms(
      [
        ...(lane.evidenceRequirements ?? []),
        ...(plan?.evidenceRequirements ?? []),
      ],
      12,
      140,
    ),
  };

  return {
    lane: lane as MissionLane,
    workspace,
    plan,
    queries,
    query,
    requiredTerms,
    excludedTerms,
    scoringLane,
    discardedProbeCount: sanitizedQuerySeeds.removed,
    discardedProbeReasons: sanitizedQuerySeeds.reasons,
  };
}

async function preflightMission(ownerId: string, input: DiscoveryMissionInput, lane: Pick<MissionLane, "slug" | "workspace">) {
  const user = await db.user.findUnique({ where: { id: ownerId }, select: { aiKeys: true } });
  if (!user) throw new HttpError(404, "User not found");
  await assertDiscoveryReadiness(ownerId, user.aiKeys, input, isOfficialOnlyTenderInput(lane, input.workspace ?? lane.workspace, input));
}

export async function createDiscoveryMission(
  ownerId: string,
  input: DiscoveryMissionInput,
  status = "QUEUED",
) {
  await ensureDefaultDiscoveryLanes(ownerId);
  const lane = await db.discoveryLane.findFirst({
    where: { id: input.laneId, ownerId },
  });
  if (!lane) throw new Error("Discovery lane not found");

  await preflightMission(ownerId, input, lane as MissionLane);
  const workspace = input.workspace ?? (lane.workspace as Workspace);
  const queryCount = queryLimitForMode(input.searchMode, input.queryCount);
  const focus = cleanTerm(input.query || input.freeformBrief, 500);
  const queries = cleanTerms(
    [
      ...laneMissionQueries(lane, focus, queryCount),
      ...(focus
        ? [`${focus} ${lane.positiveKeywords.slice(0, 5).join(" ")}`]
        : []),
    ],
    queryCount,
    360,
  );

  return db.discoveryMission.create({
    data: {
      ownerId,
      laneId: lane.id,
      query: queries.join("\n") || missionQuery(lane, input.query),
      input: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue,
      workspace,
      provider: input.provider,
      status,
      log: [
        discoveryLogEntry(
          missionStartMessage(status, lane as MissionLane, workspace, input),
        ),
        ...(input.useAiPlanner
          ? [discoveryLogEntry("AI query planner requested.")]
          : []),
      ],
    },
    include: DISCOVERY_MISSION_INCLUDE,
  });
}

export async function executeDiscoveryMission(
  ownerId: string,
  missionId: string,
  input: DiscoveryMissionInput,
  leaseToken?: string,
) {
  const workerStartedAt = Date.now();
  const missionWhere = { id: missionId, ownerId, ...(leaseToken ? { leaseToken } : {}) };
  type Checkpoint = { version: 1; prepared: Awaited<ReturnType<typeof prepareDiscoveryMission>>; result?: Awaited<ReturnType<typeof runDiscoverySearch>> };
  const stored = leaseToken ? await db.discoveryMission.findFirst({ where: missionWhere, select: { checkpoint: true } }) : null;
  const checkpoint = stored?.checkpoint as Checkpoint | null;
  const saveCheckpoint = async (value: Checkpoint) => {
    if (!leaseToken) return;
    const updated = await db.discoveryMission.updateMany({ where: { ...missionWhere, status: "RUNNING" }, data: { checkpoint: JSON.parse(JSON.stringify(value)) } });
    if (!updated.count) throw new Error("Worker lease lost or mission canceled");
  };
  const isCanceled = async () => {
    const mission = await db.discoveryMission.findFirst({
      where: missionWhere,
      select: { status: true },
    });
    return !mission || mission.status === "CANCELED";
  };
  const canceledMission = () =>
    db.discoveryMission.findFirstOrThrow({
      where: missionWhere,
      include: DISCOVERY_MISSION_INCLUDE,
    });
  const appendLog = async (
    message: string,
    options: { allowCanceled?: boolean } = {},
  ) => {
    const data = { log: { push: discoveryLogEntry(message) } };
    if (options.allowCanceled) {
      await db.discoveryMission
        .update({ where: { id: missionId }, data })
        .catch(() => {});
      return;
    }
    await db.discoveryMission
      .updateMany({
        where: { ...missionWhere, status: { not: "CANCELED" } },
        data,
      })
      .catch(() => {});
  };

  try {
    const started = await db.discoveryMission.updateMany({
      where: { ...missionWhere, status: { not: "CANCELED" } },
      data: {
        status: "RUNNING",
        finishedAt: null,
        warnings: [],
        sourceScanCount: 0,
        provider: input.provider,
        log: {
          push: discoveryLogEntry(
            "Worker started mission and is preparing probes.",
          ),
        },
      },
    });
    if (started.count === 0) {
      await appendLog(
        "Worker skipped mission because it was canceled before start.",
        { allowCanceled: true },
      );
      const canceled = await canceledMission();
      return { mission: canceled, candidates: [] };
    }
    const prepareStartedAt = Date.now();
    await appendLog(
      input.useAiPlanner
        ? "Planning search probes with AI; wide missions can take a few minutes."
        : "Compiling lane search probes without AI planning.",
    );
    if (checkpoint?.version === 1 && !checkpoint.result) await preflightMission(ownerId, input, checkpoint.prepared.lane);
    const prepared = checkpoint?.version === 1 ? checkpoint.prepared : await prepareDiscoveryMission(ownerId, input);
    if (!checkpoint) await saveCheckpoint({ version: 1, prepared });
    const prepareMs = Date.now() - prepareStartedAt;
    const preparedUpdate = await db.discoveryMission.updateMany({
      where: { ...missionWhere, status: { not: "CANCELED" } },
      data: {
        status: "RUNNING",
        finishedAt: null,
        warnings: [],
        sourceScanCount: 0,
        query: prepared.queries.join("\n"),
        workspace: prepared.workspace,
        provider: input.provider,
        log: {
          push: discoveryLogEntry(
            `Prepared ${discoveryCountLabel(prepared.queries.length, "probe")}${prepared.plan ? " with AI planner" : ""} in ${formatDiscoveryElapsed(prepareMs)}.`,
          ),
        },
      },
    });
    if (preparedUpdate.count === 0) {
      await appendLog(
        "Mission stopped after cancellation during probe preparation.",
        { allowCanceled: true },
      );
      const canceled = await canceledMission();
      return { mission: canceled, candidates: [] };
    }
    if (prepared.discardedProbeCount > 0) {
      await appendLog(
        `Discarded ${discoveryCountLabel(prepared.discardedProbeCount, "probe")} before search: ${prepared.discardedProbeReasons.slice(0, 3).join("; ")}.`,
      );
    }

    const phaseStartedAt = Date.now();
    const officialOnlyTenderMode = isOfficialOnlyTenderInput(
      prepared.lane,
      prepared.workspace,
      input,
    );
    const broadWebProvider = officialOnlyTenderMode ? "none" : input.provider;
    const includeSources = officialOnlyTenderMode
      ? false
      : input.includeSources;
    if (officialOnlyTenderMode) {
      await appendLog(
        "Tender lane using official udbud.dk active notices only; choose an explicit provider for broad web and source expansion.",
      );
    }

    const result = checkpoint?.result ?? await runDiscoverySearch(ownerId, {
      query:
        cleanTerm(input.query || input.freeformBrief, 500) || prepared.query,
      queryVariants: prepared.queries,
      requiredTerms: prepared.requiredTerms,
      excludedTerms: prepared.excludedTerms,
      workspace: prepared.workspace,
      maxResults: input.maxResults,
      includeWeb: input.includeWeb,
      includeSources,
      provider: broadWebProvider,
      resultKind: "opportunities",
      tenderLane: prepared.lane.slug === "tenders-procurement",
      fundedWork: prepared.lane.slug === "funded-work",
      // Funded work no longer reads the public tender index: ordinary public
      // tenders belong to the Tenders lane (see fundedWorkGate).
      includeOfficialTenders: prepared.lane.slug === "tenders-procurement",
      useAiPlanner: input.useAiPlanner !== false && !prepared.plan,
      onProgress: appendLog,
    });
    if (!checkpoint?.result) await saveCheckpoint({ version: 1, prepared, result });
    else await appendLog("Resuming from saved search results; provider requests were not repeated.");
    const laneFiltered = filterCandidatesForLane(
      prepared.scoringLane,
      result.candidates,
    );
    const searchMs = Date.now() - phaseStartedAt;
    if (laneFiltered.removed > 0) {
      await appendLog(
        `${prepared.lane.name} lane guard rejected ${discoveryCountLabel(laneFiltered.removed, "candidate")} from review: ${laneFiltered.reasons.slice(0, 3).join("; ")}.`,
      );
    }
    await db.discoveryMission.updateMany({
      where: { ...missionWhere, status: { not: "CANCELED" } },
      data: {
        log: {
          push: discoveryLogEntry(
            `Search produced ${discoveryCountLabel(laneFiltered.candidates.length, "reviewable candidate")} from ${result.provider}; scanned ${discoveryCountLabel(result.sourceScanCount, "source")} in ${formatDiscoveryElapsed(searchMs)}.`,
          ),
        },
      },
    });
    const warnings = [
      ...(prepared.discardedProbeCount > 0
        ? [
            `Discarded ${discoveryCountLabel(prepared.discardedProbeCount, "probe")} before search: ${prepared.discardedProbeReasons.slice(0, 3).join("; ")}.`,
          ]
        : []),
      ...result.warnings,
      ...(laneFiltered.removed > 0
        ? [
            `${prepared.lane.name} lane guard rejected ${discoveryCountLabel(laneFiltered.removed, "candidate")} from review: ${laneFiltered.reasons.slice(0, 3).join("; ")}.`,
          ]
        : []),
    ];
    if (searchMs > 90_000) {
      warnings.push(
        `Discovery network phase took ${Math.round(searchMs / 1000)}s.`,
      );
    }

    if (await isCanceled()) {
      await appendLog(
        "Mission finished after cancellation; search results were discarded.",
        { allowCanceled: true },
      );
      const canceled = await canceledMission();
      return {
        mission: canceled,
        providerConfigured: result.providerConfigured,
        queries: result.queries,
        plan: prepared.plan,
        candidates: [],
      };
    }

    const candidates = [];
    const persistStartedAt = Date.now();
    await appendLog(
      `Saving ${discoveryCountLabel(laneFiltered.candidates.length, "reviewable candidate")} to the review queue.`,
    );
    for (const candidate of laneFiltered.candidates) {
      if (await isCanceled()) {
        await appendLog(
          "Mission stopped after cancellation during save; remaining search results were not saved.",
          { allowCanceled: true },
        );
        const canceled = await canceledMission();
        return {
          mission: canceled,
          providerConfigured: result.providerConfigured,
          queries: result.queries,
          plan: prepared.plan,
          candidates,
        };
      }
      candidates.push(
        await persistCandidate(
          ownerId,
          missionId,
          prepared.scoringLane,
          candidate,
          prepared.workspace,
          leaseToken,
        ),
      );
    }
    const persistMs = Date.now() - persistStartedAt;
    const totalMs = Date.now() - workerStartedAt;

    const finished = await db.discoveryMission.updateMany({
      where: { ...missionWhere, status: { not: "CANCELED" } },
      data: {
        status: warnings.some(w => /failed|skipped|not configured|allowance|paused|HTTP [45]/i.test(w)) ? "PARTIAL" : "SUCCESS",
        finishedAt: new Date(),
        warnings,
        sourceScanCount: result.sourceScanCount,
        provider: result.provider,
        log: {
          push: discoveryLogEntry(
            `Saved ${discoveryCountLabel(candidates.length, "reviewable candidate")} in ${formatDiscoveryElapsed(persistMs)}; mission complete after ${formatDiscoveryElapsed(totalMs)}. Timing breakdown: ${discoveryPhaseTimingSummary({ prepareMs, searchMs, persistMs, totalMs })}.`,
          ),
        },
      },
    });
    if (finished.count === 0) {
      await appendLog(
        "Mission stopped after cancellation before completion was recorded.",
        { allowCanceled: true },
      );
      const canceled = await canceledMission();
      return {
        mission: canceled,
        providerConfigured: result.providerConfigured,
        queries: result.queries,
        plan: prepared.plan,
        candidates,
      };
    }

    const updated = await db.discoveryMission.findFirstOrThrow({
      where: missionWhere,
      include: DISCOVERY_MISSION_INCLUDE,
    });

    return {
      mission: updated,
      providerConfigured: result.providerConfigured,
      queries: result.queries,
      plan: prepared.plan,
      candidates,
    };
  } catch (error) {
    if (await isCanceled()) {
      await appendLog("Mission stopped after cancellation.", {
        allowCanceled: true,
      });
      const canceled = await canceledMission();
      return { mission: canceled, candidates: [] };
    }
    await db.discoveryMission
      .updateMany({
        where: { ...missionWhere, status: { not: "CANCELED" } },
        data: {
          status: "ERROR",
          finishedAt: new Date(),
          warnings: [
            error instanceof Error ? error.message : "Discovery failed",
          ],
          log: {
            push: discoveryLogEntry(
              `Mission failed after ${formatDiscoveryElapsed(Date.now() - workerStartedAt)}: ${error instanceof Error ? error.message : "Discovery failed"}`,
            ),
          },
        },
      })
      .catch(() => {});
    throw error;
  }
}

export async function runDiscoveryMission(
  ownerId: string,
  input: DiscoveryMissionInput,
) {
  const mission = await createDiscoveryMission(ownerId, input, "RUNNING");
  return executeDiscoveryMission(ownerId, mission.id, input);
}

function laneFitMetadata(fit: LaneFitResult) {
  return {
    delta: fit.delta,
    confidenceBonus: fit.confidenceBonus,
    priority: fit.priority,
    matchedKeywords: fit.matchedKeywords,
    blockedKeywords: fit.blockedKeywords,
    evidenceMatches: fit.evidenceMatches,
    missingEvidence: fit.missingEvidence,
  };
}

/** The owner's contract-value limit from Settings → Company (default 3M DKK). */
async function ownerContractLimitDkk(client: Prisma.TransactionClient, ownerId: string) {
  try {
    const owner = await client.user.findUnique({ where: { id: ownerId }, select: { companyProfile: true } });
    return companyProfile(owner?.companyProfile).maxContractValueDkk;
  } catch {
    return DEFAULT_CAPACITY_DKK;
  }
}

export async function persistCandidate(
  ownerId: string,
  missionId: string | null,
  lane: {
    id: string;
    slug: string;
    name: string;
    queryTemplates: string[];
    positiveKeywords: string[];
    negativeKeywords: string[];
    evidenceRequirements: string[];
  },
  candidate: DiscoveryCandidateDto,
  workspace: Workspace,
  leaseToken?: string,
) {
  const persist = async (client: Prisma.TransactionClient) => {
  const fit = laneFit(lane, candidate);
  const matchScore = clampScore((candidate.matchScore ?? 50) + fit.delta);
  const confidence = clampScore(
    confidenceScore({
      hasUrl: Boolean(candidate.url),
      hasDeadline: Boolean(candidate.deadline),
      hasBudget: candidate.budgetMin != null || candidate.budgetMax != null,
      hasOrganization: Boolean(candidate.organization),
      evidenceCount:
        candidate.provenance?.status === "read"
          ? 1 + fit.evidenceMatches.length
          : 0,
      sourceKind: candidate.sourceKind,
    }) +
      fit.confidenceBonus -
      (fit.blockedKeywords.length ? 8 : 0),
  );
  const supplier = supplierFit(candidate, await ownerContractLimitDkk(client, ownerId));
  const adjusted = applySupplierFit(
    {
      matchScore,
      pursuitScore: pursuitScore({
        matchScore,
        confidenceScore: confidence,
        deadline: candidate.deadline,
        priority: fit.priority,
      }),
    },
    supplier,
  );
  const pursuit = adjusted.pursuitScore;
  const deadline = dateOrUndefined(candidate.deadline);
  const dedupeKey = discoveryCandidateDedupeKey(lane, candidate, deadline);
  const scoreBreakdown = {
    ...(candidate.scoreBreakdown as unknown as Record<string, unknown>),
    total: adjusted.matchScore,
    originalTotal: candidate.matchScore,
    laneFit: laneFitMetadata(fit),
    supplierFit: supplier,
    qualification: qualifyCandidate(candidate),
  };
  const reasons = [
    ...new Set([...supplier.reasons, ...fit.reasons, ...candidate.reasons]),
  ].slice(0, 8);
  const signals = [
    ...new Set([...candidate.signals, ...fit.signals, ...supplier.signals]),
  ].slice(0, 14);
  const existing = await client.discoveryCandidate.findFirst({
    where: discoveryCandidateDedupeWhere(
      ownerId,
      lane,
      candidate,
      deadline,
      dedupeKey,
    ),
    include: { evidence: true, lane: true },
  });

  const data = {
    laneId: lane.id,
    missionId,
    title: candidate.title,
    description: candidate.description,
    rawContent: candidate.rawContent,
    url: candidate.url || undefined,
    organization: candidate.organization,
    workspace,
    sourceName: candidate.sourceName,
    sourceKind: candidate.sourceKind,
    provider: candidate.provider,
    query: candidate.query,
    category: candidate.category,
    budgetMin: candidate.budgetMin,
    budgetMax: candidate.budgetMax,
    currency: candidate.currency ?? "DKK",
    deadline,
    applicationRoute: candidate.applicationRoute,
    matchScore: adjusted.matchScore,
    confidenceScore: confidence,
    pursuitScore: pursuit,
    scoreBreakdown: scoreBreakdown as unknown as Prisma.InputJsonValue,
    reasons,
    signals,
    dedupeKey,
  };

  const sameMission = Boolean(existing);
  const saved =
    existing && sameMission
      ? await client.discoveryCandidate.update({
          where: { id: existing.id },
          // A lead found again by another lane keeps its lane and scores; the new
          // sighting is still recorded as evidence below.
          data:
            existing.status === "NEW" && (!existing.laneId || existing.laneId === lane.id)
              ? { ...data, missionId: existing.missionId ?? missionId }
              : {},
          include: { evidence: true, lane: true },
        })
      : await client.discoveryCandidate.create({
          data: {
            ownerId,
            ...data,
            status: existing ? "DUPLICATE" : "NEW",
            reasons: existing
              ? [
                  ...new Set([
                    "Rediscovered in this mission; matching candidate already exists.",
                    ...reasons,
                  ]),
                ].slice(0, 8)
              : reasons,
          },
          include: { evidence: true, lane: true },
        });

  if (!saved.evidence.some((e) => (e.url ?? "") === (candidate.url ?? "") && e.snippet === (candidate.rawContent || candidate.description || candidate.title).slice(0, 2000))) {
    await client.evidence.create({
      data: {
        ownerId,
        candidateId: saved.id,
        kind: candidate.url ? "WEB_RESULT" : "SOURCE_SNIPPET",
        url: candidate.url || undefined,
        title: candidate.title,
        snippet: (
          candidate.rawContent ||
          candidate.description ||
          candidate.title
        ).slice(0, 2000),
        sourceName: candidate.sourceName,
        provider: candidate.provider,
        confidence,
        metadata: {
          provenance: candidate.provenance ?? {
            status: "snippet",
            retrievedAt: new Date().toISOString(),
          },
          fieldCitations: citeCandidateFields(candidate),
          contacts: candidate.contacts,
          attachments: candidate.attachments,
          sourceKind: candidate.sourceKind,
          query: candidate.query,
          laneSlug: lane.slug,
          laneName: lane.name,
          signals,
          reasons,
          laneFit: laneFitMetadata(fit),
        },
      },
    });
  }
  return { ...saved, ingestedNew: !existing };
  };
  if (process.env.NODE_ENV === "test") return persist(db);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ingest:${ownerId}`}))`;
    if (leaseToken && missionId) {
      const current = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "DiscoveryMission" WHERE id = ${missionId} AND "ownerId" = ${ownerId} AND "leaseToken" = ${leaseToken} AND status = 'RUNNING' AND "leaseUntil" > NOW() FOR UPDATE`;
      if (!current.length) throw new Error("Worker lease lost or mission canceled");
    }
    return persist(tx);
  });
}

export async function saveCandidateAsDeal(
  ownerId: string,
  candidateId: string,
) {
  const candidate = await db.discoveryCandidate.findFirst({
    where: { id: candidateId, ownerId },
    include: { lane: true, evidence: true, deal: true },
  });
  if (!candidate) throw new HttpError(404, "Candidate not found");
  if (candidate.deal) return { deal: candidate.deal, created: false };
  if (candidate.lane) {
    const gate = laneCandidateGate(candidate.lane, candidate);
    if (!gate.allowed) {
      throw new HttpError(
        409,
        `Candidate is no longer a valid ${candidate.lane.name} lead: ${gate.reason ?? "off-lane result"}`,
      );
    }
  }

  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ownerId}))`;
      const current = await tx.discoveryCandidate.findFirst({
        where: { id: candidateId, ownerId },
        include: { deal: true },
      });
      if (!current) throw new HttpError(404, "Candidate not found");
      if (current.deal) return { deal: current.deal, created: false };
      if (current.status === "DISMISSED" || current.status === "DUPLICATE")
        throw new HttpError(409, "Only active review candidates can be saved.");
      const existingDeal = candidate.url
        ? await tx.deal.findFirst({ where: { ownerId, url: candidate.url } })
        : null;
      if (existingDeal) {
        await tx.discoveryCandidate.update({
          where: { id: candidateId },
          data: {
            status: "SAVED",
            dealId: existingDeal.id,
            accountId: existingDeal.accountId,
          },
        });
        return { deal: existingDeal, created: false };
      }
      const account = await ensureAccount(
        ownerId,
        {
          name:
            candidate.organization ||
            candidate.sourceName ||
            host(candidate.url) ||
            candidate.title,
          website: candidate.url,
          workspace: candidate.workspace as Workspace,
          type: accountTypeFrom({
            organization: candidate.organization,
            category: candidate.category,
            sourceKind: candidate.sourceKind,
            laneSlug: candidate.lane?.slug,
          }),
          source: candidate.sourceName,
          fitScore: candidate.pursuitScore ?? candidate.matchScore,
        },
        tx,
      );

      const deal = await tx.deal.create({
        data: {
          ownerId,
          accountId: account.id,
          laneId: candidate.laneId,
          title: candidate.title,
          summary: candidate.description,
          rawContent: candidate.rawContent,
          valueMin: candidate.budgetMin,
          valueMax: candidate.budgetMax,
          currency: candidate.currency ?? "DKK",
          deadline: candidate.deadline,
          status: "QUALIFYING",
          workspace: candidate.workspace,
          category: candidate.category,
          applicationRoute: candidate.applicationRoute,
          url: candidate.url,
          matchScore: candidate.matchScore,
          confidenceScore: candidate.confidenceScore,
          pursuitScore: candidate.pursuitScore,
          qualification: {
            candidateId: candidate.id,
            reasons: candidate.reasons,
            signals: candidate.signals,
            lane: candidate.lane?.slug,
          },
          nextAction: "Qualify buyer, budget and decision process.",
        },
      });

      await tx.discoveryCandidate.update({
        where: { id: candidate.id },
        data: { status: "SAVED", accountId: account.id, dealId: deal.id },
      });

      for (const evidence of candidate.evidence) {
        await tx.evidence.create({
          data: {
            ownerId,
            accountId: account.id,
            dealId: deal.id,
            kind: evidence.kind,
            url: evidence.url,
            title: evidence.title,
            snippet: evidence.snippet,
            sourceName: evidence.sourceName,
            provider: evidence.provider,
            confidence: evidence.confidence,
            metadata: evidence.metadata as Prisma.InputJsonValue,
          },
        });
      }

      await tx.task.create({
        data: {
          ownerId,
          accountId: account.id,
          dealId: deal.id,
          title: "Qualify buyer, budget and next step",
          description: candidate.lane?.conversionGuidance,
          dueAt: candidate.deadline
            ? new Date(
                Math.min(
                  candidate.deadline.getTime(),
                  Date.now() + 3 * 86400000,
                ),
              )
            : new Date(Date.now() + 3 * 86400000),
          priority: (candidate.pursuitScore ?? 0) >= 80 ? "HIGH" : "MEDIUM",
        },
      });

      for (const evidence of candidate.evidence) {
        const metadata = evidence.metadata as {
          contacts?: { name?: string; email?: string; role?: string }[];
        } | null;
        for (const contact of metadata?.contacts ?? []) {
          if (
            !contact.email ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email)
          )
            continue;
          const existing = await tx.person.findFirst({
            where: { ownerId, accountId: account.id, email: contact.email },
          });
          const person =
            existing ??
            (await tx.person.create({
              data: {
                ownerId,
                accountId: account.id,
                name: contact.name,
                email: contact.email,
                role: contact.role,
              },
            }));
          await tx.dealPerson.upsert({
            where: {
              dealId_personId: { dealId: deal.id, personId: person.id },
            },
            update: {},
            create: {
              dealId: deal.id,
              personId: person.id,
              role: contact.role,
            },
          });
        }
      }
      const linkedDeal = await linkOpportunityForDeal(ownerId, deal.id, tx);
      return { deal: linkedDeal, account, created: true };
    },
    { timeout: 15000 },
  );
}

/**
 * Turn text the owner brought from elsewhere (a ChatGPT answer, a document) into
 * a finished discovery mission. The leads are scored, deduplicated against
 * everything already found, and land in the same review queue as search results.
 * The lane's relevance guard is deliberately skipped: the owner chose these.
 */
export async function importPastedDiscovery(
  ownerId: string,
  input: { laneId: string; workspace?: Workspace; text: string },
) {
  await ensureDefaultDiscoveryLanes(ownerId);
  const lane = await db.discoveryLane.findFirst({
    where: { id: input.laneId, ownerId },
  });
  if (!lane) throw new HttpError(404, "Discovery lane not found");
  const user = await db.user.findUnique({
    where: { id: ownerId },
    select: { aiKeys: true, budgetMaxDkk: true },
  });
  const workspace = input.workspace ?? (lane.workspace as Workspace);
  const label = "Pasted research";

  const { leads, usedAi } = await extractPastedLeads(input.text, {
    aiKeys: user?.aiKeys,
    accountId: ownerId,
  });
  if (leads.length === 0) {
    throw new HttpError(
      422,
      "Could not find any leads in that text. Paste a list with one lead per paragraph or bullet.",
    );
  }

  const mission = await db.discoveryMission.create({
    data: {
      ownerId,
      laneId: lane.id,
      query: label,
      input: { source: "paste", textLength: input.text.length },
      workspace,
      provider: "pasted",
      status: "RUNNING",
      log: [
        discoveryLogEntry(
          `Importing leads from pasted text (${usedAi ? "AI extraction" : "line-based extraction, no AI connected"}).`,
        ),
      ],
    },
  });

  let created = 0;
  let duplicates = 0;
  for (const [index, lead] of leads.entries()) {
    const saved = await persistCandidate(
      ownerId,
      mission.id,
      lane as MissionLane,
      pastedLeadToCandidate(lead, index, {
        workspace,
        budgetMaxDkk: user?.budgetMaxDkk ?? undefined,
        label,
      }),
      workspace,
    );
    if (!saved.ingestedNew) duplicates++;
    else created++;
  }

  await db.discoveryMission.update({
    where: { id: mission.id },
    data: {
      status: "SUCCESS",
      finishedAt: new Date(),
      log: {
        push: discoveryLogEntry(
          `Imported ${discoveryCountLabel(created, "new lead")}${duplicates ? `; ${duplicates} already in your queue` : ""}.`,
        ),
      },
    },
  });
  return { missionId: mission.id, found: leads.length, created, duplicates, usedAi };
}
