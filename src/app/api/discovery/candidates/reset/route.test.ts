import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const tx = {
    discoveryCandidate: { count: vi.fn(), deleteMany: vi.fn() },
    deal: { count: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    discoveryFeedback: { count: vi.fn(), deleteMany: vi.fn() },
    discoveryMission: { count: vi.fn() },
    workflowRun: { count: vi.fn() },
    evidence: { updateMany: vi.fn() },
    opportunity: { deleteMany: vi.fn() },
    $executeRaw: vi.fn(),
  };
  return { tx, db: { ...tx, $transaction: vi.fn() }, requireOwnerId: vi.fn() };
});
vi.mock("@/lib/db", () => ({ db: mocks.db }));
vi.mock("@/lib/auth", async importOriginal => ({ ...await importOriginal<typeof import("@/lib/auth")>(), requireOwnerId: mocks.requireOwnerId }));
import { GET, POST } from "./route";
const post = (body: unknown) => POST(new Request("http://localhost/api/discovery/candidates/reset", {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
}));
const keep = { savedDeals: "keep", confirmation: "CLEAR CANDIDATES", expectedCandidates: 4, expectedLinkedDeals: 1, expectedFeedback: 2 };

describe("confirmed candidate reset", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireOwnerId.mockResolvedValue("owner-1");
    mocks.db.$transaction.mockImplementation(fn => fn(mocks.tx));
    mocks.tx.discoveryCandidate.count.mockResolvedValue(4);
    mocks.tx.deal.count.mockResolvedValue(1);
    mocks.tx.discoveryFeedback.count.mockResolvedValue(2);
    mocks.tx.discoveryMission.count.mockResolvedValue(0);
    mocks.tx.workflowRun.count.mockResolvedValue(0);
    mocks.tx.discoveryCandidate.deleteMany.mockResolvedValue({ count: 4 });
    mocks.tx.discoveryFeedback.deleteMany.mockResolvedValue({ count: 2 });
    mocks.tx.deal.findMany.mockResolvedValue([{ id: "deal-1", legacyOpportunityId: "opp-1" }]);
    mocks.tx.deal.deleteMany.mockResolvedValue({ count: 1 });
    mocks.tx.opportunity.deleteMany.mockResolvedValue({ count: 1 });
  });
  it("previews only the authenticated owner's counts without mutations", async () => {
    expect(await (await GET()).json()).toMatchObject({ candidates: 4, linkedDeals: 1, feedback: 2 });
    expect(mocks.tx.discoveryCandidate.count).toHaveBeenCalledWith({ where: { ownerId: "owner-1" } });
    expect(mocks.tx.discoveryCandidate.deleteMany).not.toHaveBeenCalled();
  });
  it("requires explicit matching confirmation and preview counts", async () => {
    expect((await post({ ...keep, confirmation: "" })).status).toBe(400);
    expect((await post({ ...keep, expectedCandidates: 3 })).status).toBe(409);
    expect((await post({ ...keep, savedDeals: "delete-linked" })).status).toBe(400);
    expect(mocks.tx.discoveryCandidate.deleteMany).not.toHaveBeenCalled();
  });
  it("won't reset while active jobs may repopulate the queue", async () => {
    mocks.tx.discoveryMission.count.mockResolvedValue(1);
    expect((await post(keep)).status).toBe(409);
    expect(mocks.tx.discoveryCandidate.deleteMany).not.toHaveBeenCalled();
  });
  it("clears candidate and feedback history, preserving CRM evidence and deals by choice", async () => {
    expect(await (await post(keep)).json()).toMatchObject({ ok: true, deleted: { candidates: 4, feedback: 2, deals: 0 } });
    expect(mocks.tx.discoveryCandidate.deleteMany).toHaveBeenCalledWith({ where: { ownerId: "owner-1" } });
    expect(mocks.tx.discoveryFeedback.deleteMany).toHaveBeenCalledWith({ where: { ownerId: "owner-1" } });
    expect(mocks.tx.evidence.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ownerId: "owner-1" }), data: { candidateId: null } }));
    expect(mocks.tx.deal.deleteMany).not.toHaveBeenCalled();
    expect(mocks.tx.opportunity.deleteMany).not.toHaveBeenCalled();
  });
  it("only deletes owner-linked deals and opportunities after separate confirmation", async () => {
    expect((await post({ ...keep, savedDeals: "delete-linked", confirmation: "CLEAR CANDIDATES AND LINKED DEALS" })).status).toBe(200);
    expect(mocks.tx.deal.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { ownerId: "owner-1", candidates: { some: { ownerId: "owner-1" } } } }));
    expect(mocks.tx.deal.deleteMany).toHaveBeenCalledWith({ where: { ownerId: "owner-1", id: { in: ["deal-1"] } } });
    expect(mocks.tx.opportunity.deleteMany).toHaveBeenCalledWith({ where: { ownerId: "owner-1", id: { in: ["opp-1"] } } });
  });
});
