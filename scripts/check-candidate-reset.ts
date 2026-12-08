// Run only against an explicitly disposable localhost database and web server
// sharing that database. Creates fictional accounts and uses their own tokens.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { db } from "../src/lib/db";
import { createApiToken } from "../src/lib/auth/api-tokens";

async function main() {
  const database = new URL(process.env.DATABASE_URL ?? "");
  const base = new URL(process.env.LEADER_RESET_TEST_URL ?? "http://127.0.0.1:35439");
  if (process.env.LEADER_OAUTH_TEST_DB !== "true" || !["localhost", "127.0.0.1"].includes(database.hostname) ||
    !["localhost", "127.0.0.1"].includes(base.hostname)) throw new Error("Explicitly disposable localhost DB and server required");
  const suffix = randomUUID();
  const owner = await db.user.create({ data: { email: `reset-owner-${suffix}@example.invalid`, aiKeys: { provider: "gemini-subscription" } } });
  const other = await db.user.create({ data: { email: `reset-other-${suffix}@example.invalid` } });
  try {
    const token = (await createApiToken(owner.id, { name: "Disposable reset integration" })).token;
    const request = (path: string, body?: unknown) => fetch(new URL(path, base), {
      method: body === undefined ? "GET" : "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const overview = await request("/api/ops/overview");
    assert.equal(overview.status, 200, await overview.clone().text());
    const state = await overview.json();
    assert.equal(state.providers.search.searchConfigured, true);
    assert.equal(state.providers.search.searchReady, false);
    assert.equal(state.providers.ai, false);
    // The actual server refuses both missing-Google paths before queue creation.
    const lanes = await request("/api/discovery/lanes");
    assert.equal(lanes.status, 200);
    const lane = await db.discoveryLane.findFirstOrThrow({ where: { ownerId: owner.id, slug: "funded-work" } });
    for (const useAiPlanner of [true, false]) {
      const response = await request("/api/discovery/runs", { laneId: lane.id, workspace: "GLOBAL", query: "software", provider: "auto", includeWeb: true, includeSources: true, useAiPlanner });
      assert.equal(response.status, 409, await response.clone().text());
      assert.match(JSON.stringify(await response.json()), /No Antigravity subscription connected/);
    }
    assert.equal(await db.discoveryMission.count({ where: { ownerId: owner.id } }), 0);
    assert.equal(await db.providerUsage.count({ where: { ownerId: owner.id } }), 0);

    const deal = await db.deal.create({ data: { ownerId: owner.id, title: "Saved deal" } });
    const unrelatedDeal = await db.deal.create({ data: { ownerId: owner.id, title: "Unrelated deal" } });
    const otherDeal = await db.deal.create({ data: { ownerId: other.id, title: "Other owner's deal" } });
    const makeCandidate = (ownerId: string, dealId?: string) => db.discoveryCandidate.create({ data: { ownerId, title: "Test candidate", dealId, status: dealId ? "SAVED" : "DISMISSED" } });
    const linked = await makeCandidate(owner.id, deal.id);
    await makeCandidate(owner.id);
    await makeCandidate(other.id, otherDeal.id);
    await db.discoveryFeedback.create({ data: { ownerId: owner.id, candidateId: linked.id, title: "Test candidate", feedback: "NON_LEAD" } });
    const evidence = await db.evidence.create({ data: { ownerId: owner.id, candidateId: linked.id, dealId: deal.id, kind: "USER_NOTE", snippet: "Shared deal evidence" } });
    const preview = await (await request("/api/discovery/candidates/reset")).json();
    assert.equal(preview.candidates, 2);
    assert.equal(preview.linkedDeals, 1);
    assert.equal(preview.feedback, 1);
    const counts = { expectedCandidates: preview.candidates, expectedLinkedDeals: preview.linkedDeals, expectedFeedback: preview.feedback };
    assert.equal((await request("/api/discovery/candidates/reset", { ...counts, savedDeals: "delete-linked", confirmation: "CLEAR CANDIDATES" })).status, 400);
    assert.equal((await request("/api/discovery/candidates/reset", { ...counts, savedDeals: "keep", confirmation: "CLEAR CANDIDATES" })).status, 200);
    assert.equal(await db.discoveryCandidate.count({ where: { ownerId: owner.id } }), 0);
    assert.equal(await db.discoveryFeedback.count({ where: { ownerId: owner.id } }), 0);
    assert.equal(await db.deal.count({ where: { ownerId: owner.id } }), 2);
    assert.equal((await db.evidence.findUniqueOrThrow({ where: { id: evidence.id } })).candidateId, null);
    assert.equal(await db.discoveryCandidate.count({ where: { ownerId: other.id } }), 1);

    const opportunity = await db.opportunity.create({ data: { ownerId: owner.id, title: "Linked opportunity" } });
    await db.deal.update({ where: { id: deal.id }, data: { legacyOpportunityId: opportunity.id } });
    await makeCandidate(owner.id, deal.id);
    const response = await request("/api/discovery/candidates/reset", { expectedCandidates: 1, expectedLinkedDeals: 1, expectedFeedback: 0, savedDeals: "delete-linked", confirmation: "CLEAR CANDIDATES AND LINKED DEALS" });
    assert.equal(response.status, 200, await response.clone().text());
    assert.equal(await db.deal.findUnique({ where: { id: deal.id } }), null);
    assert.equal(await db.opportunity.findUnique({ where: { id: opportunity.id } }), null);
    assert.ok(await db.deal.findUnique({ where: { id: unrelatedDeal.id } }));
    assert.ok(await db.deal.findUnique({ where: { id: otherDeal.id } }));
    assert.equal(await db.discoveryCandidate.count({ where: { ownerId: other.id } }), 1);
    console.log("PASS: both disconnected Google modes rejected with zero missions/reservations; confirmed reset preserves saved deals by default and deletes only owner-linked deals on separate confirmation.");
  } finally {
    await db.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } });
  }
}
void main().catch(error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }).finally(() => db.$disconnect());
