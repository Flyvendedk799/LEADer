import { NextResponse } from "next/server";
import { z } from "zod";
import { apiError, HttpError } from "@/lib/api";
import { requireOwnerId } from "@/lib/auth";
import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";

const resetSchema = z.object({
  savedDeals: z.enum(["keep", "delete-linked"]),
  confirmation: z.string(),
  expectedCandidates: z.number().int().nonnegative(),
  expectedLinkedDeals: z.number().int().nonnegative(),
  expectedFeedback: z.number().int().nonnegative(),
}).strict();

const linkedDealWhere = (ownerId: string): Prisma.DealWhereInput => ({
  ownerId, candidates: { some: { ownerId } },
});

async function preview(ownerId: string, tx: Prisma.TransactionClient) {
  const [candidates, linkedDeals, feedback, activeMissions, activeWorkflows] = await Promise.all([
    tx.discoveryCandidate.count({ where: { ownerId } }),
    tx.deal.count({ where: linkedDealWhere(ownerId) }),
    tx.discoveryFeedback.count({ where: { ownerId } }),
    tx.discoveryMission.count({ where: { ownerId, status: { in: ["QUEUED", "RUNNING"] } } }),
    tx.workflowRun.count({ where: { ownerId, status: { in: ["QUEUED", "RUNNING"] } } }),
  ]);
  return { candidates, linkedDeals, feedback, activeMissions, activeWorkflows };
}

export async function GET() {
  try {
    const ownerId = await requireOwnerId();
    return NextResponse.json({
      ...await preview(ownerId, db),
      confirmation: { keep: "CLEAR CANDIDATES", "delete-linked": "CLEAR CANDIDATES AND LINKED DEALS" },
      scope: "All discovery candidates and discovery feedback for the signed-in owner, both workspaces. Mission history, sources and unrelated deals are retained.",
      savedDeals: "Keep saved deals and their evidence by default; deleting linked deals also deletes their linked opportunity records and deal evidence. Related tasks/touchpoints are detached, not deleted.",
    });
  } catch (error) { return apiError(error); }
}

export async function POST(req: Request) {
  try {
    const ownerId = await requireOwnerId();
    const input = resetSchema.parse(await req.json().catch(() => ({})));
    const required = input.savedDeals === "keep" ? "CLEAR CANDIDATES" : "CLEAR CANDIDATES AND LINKED DEALS";
    if (input.confirmation !== required) throw new HttpError(400, "Explicit reset confirmation required. Preview the reset first.");
    const result = await db.$transaction(async tx => {
      // Match the ingest and save locks so neither can write a candidate during reset.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`ingest:${ownerId}`}))`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ownerId}))`;
      const current = await preview(ownerId, tx);
      if (current.activeMissions || current.activeWorkflows) throw new HttpError(409, "Wait for queued/running missions and workflows to finish before resetting candidates.");
      if (current.candidates !== input.expectedCandidates || current.linkedDeals !== input.expectedLinkedDeals || current.feedback !== input.expectedFeedback) throw new HttpError(409, "Discovery records changed since preview. Preview and confirm again.");
      const deals = input.savedDeals === "delete-linked"
        ? await tx.deal.findMany({ where: linkedDealWhere(ownerId), select: { id: true, legacyOpportunityId: true } })
        : [];
      // Candidate-specific evidence cascades; preserve evidence attached to saved
      // CRM records by detaching its candidate pointer before deleting candidates.
      await tx.evidence.updateMany({
        where: { ownerId, candidate: { ownerId }, OR: [{ dealId: { not: null } }, { accountId: { not: null } }] },
        data: { candidateId: null },
      });
      const deletedCandidates = await tx.discoveryCandidate.deleteMany({ where: { ownerId } });
      const deletedFeedback = await tx.discoveryFeedback.deleteMany({ where: { ownerId } });
      const deletedDeals = deals.length ? await tx.deal.deleteMany({ where: { ownerId, id: { in: deals.map(d => d.id) } } }) : { count: 0 };
      const opportunityIds = deals.flatMap(deal => deal.legacyOpportunityId ? [deal.legacyOpportunityId] : []);
      const deletedOpportunities = opportunityIds.length ? await tx.opportunity.deleteMany({ where: { ownerId, id: { in: opportunityIds } } }) : { count: 0 };
      return { candidates: deletedCandidates.count, feedback: deletedFeedback.count, deals: deletedDeals.count, opportunities: deletedOpportunities.count };
    }, { isolationLevel: "Serializable", timeout: 30_000 });
    return NextResponse.json({ ok: true, deleted: result, savedDeals: input.savedDeals });
  } catch (error) { return apiError(error); }
}
