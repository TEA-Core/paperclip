import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  activityLog,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";

// The disarm route is the one supported undo of a merge arm. These tests pin
// its HTTP contract: board-only, company owner/admin, 200 only for a completed
// disarm, 409 when nothing was undone, 502 when GitHub refused.
const mockUndoMergeArm = vi.hoisted(() => vi.fn());
vi.mock("../services/merge-arming.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../services/merge-arming.js")>();
  return { ...orig, undoMergeArm: mockUndoMergeArm };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping merge-arming disarm route tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("merge-arming disarm route", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let currentActor!: Record<string, unknown>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-merge-arming-disarm-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    mockUndoMergeArm.mockReset();
  });

  function app() {
    const testApp = express();
    testApp.use(express.json());
    testApp.use((req, _res, next) => {
      (req as unknown as { actor: Record<string, unknown> }).actor = currentActor;
      next();
    });
    testApp.use("/api", issueRoutes(db, {} as never));
    testApp.use(errorHandler);
    return testApp;
  }

  async function seed(role: string | null) {
    const companyId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${randomUUID().slice(0, 8)}`;
    await db.insert(companies).values({
      id: companyId, name: "Disarm Co", issuePrefix: `D${randomUUID().slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(authUsers).values({
      id: userId, name: "Operator", email: `${randomUUID()}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    });
    if (role) {
      await db.insert(companyMemberships).values({
        companyId, principalType: "user", principalId: userId, status: "active", membershipRole: role,
      });
    }
    await db.insert(issues).values({
      id: issueId, companyId, title: "Armed card", status: "done", priority: "medium",
    });
    return { companyId, issueId, userId };
  }

  const boardActor = (seeded: Awaited<ReturnType<typeof seed>>) => ({
    type: "board", source: "session", userId: seeded.userId,
    companyIds: [seeded.companyId],
    memberships: [{ companyId: seeded.companyId, status: "active", membershipRole: "owner" }],
    isInstanceAdmin: false,
  });

  it("rejects a non-board actor", async () => {
    const seeded = await seed("owner");
    currentActor = { type: "agent", agentId: randomUUID(), companyId: seeded.companyId, source: "agent_key", runId: randomUUID() };
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(403);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });

  it("rejects a board member who is not a company owner or admin", async () => {
    const seeded = await seed("member");
    currentActor = boardActor(seeded);
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(403);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });

  it("rejects a caller whose own user has no membership even when another user owns the company", async () => {
    const seeded = await seed(null);
    await db.insert(companyMemberships).values({
      companyId: seeded.companyId, principalType: "user", principalId: "user-other-owner", status: "active", membershipRole: "owner",
    });
    currentActor = boardActor(seeded);
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(403);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });

  it("records the real outcome in the activity row when the undo fails", async () => {
    const seeded = await seed("owner");
    currentActor = boardActor(seeded);
    mockUndoMergeArm.mockResolvedValue({ kind: "failed", message: "failed:node_id_missing: no id" });
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(502);
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, seeded.issueId));
    const row = activity.find((entry) => entry.action === "issue.merge_arming_disarmed");
    expect((row?.details as Record<string, unknown>)?.outcome).toBe("failed");
  });

  it("rejects a suspended company owner", async () => {
    const seeded = await seed(null);
    await db.insert(companyMemberships).values({
      companyId: seeded.companyId, principalType: "user", principalId: seeded.userId, status: "suspended", membershipRole: "owner",
    });
    currentActor = boardActor(seeded);
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(403);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });

  it("rejects an owner of another company", async () => {
    const seeded = await seed(null);
    const otherCompanyId = randomUUID();
    await db.insert(companies).values({
      id: otherCompanyId, name: "Other Co", issuePrefix: `X${randomUUID().slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({
      companyId: otherCompanyId, principalType: "user", principalId: seeded.userId, status: "active", membershipRole: "owner",
    });
    currentActor = boardActor(seeded);
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(403);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });

  it("returns 200 for a completed disarm and records a comment and activity", async () => {
    const seeded = await seed("owner");
    currentActor = boardActor(seeded);
    mockUndoMergeArm.mockResolvedValue({
      kind: "disarmed",
      message: "disarmed: Auto-merge disabled and TEA-Core/paperclip#1 removed from the merge queue",
    });
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe("disarmed");
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, seeded.issueId));
    expect(comments.some((row) => row.body.includes("[Merge-arming] disarmed:"))).toBe(true);
    const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, seeded.issueId));
    expect(activity.some((row) => row.action === "issue.merge_arming_disarmed")).toBe(true);
  });

  it("returns 200 for an admin", async () => {
    const seeded = await seed("admin");
    currentActor = boardActor(seeded);
    mockUndoMergeArm.mockResolvedValue({
      kind: "disarmed",
      message: "disarmed: Auto-merge disabled and TEA-Core/paperclip#1 removed from the merge queue",
    });
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(200);
  });

  it("returns 409 when the undo skipped because there was no arm to undo", async () => {
    const seeded = await seed("owner");
    currentActor = boardActor(seeded);
    mockUndoMergeArm.mockResolvedValue({
      kind: "skipped",
      message: "skipped:no-pr: No linked pull request found; nothing to undo",
    });
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(409);
  });

  it("returns 502 when the disarm failed at GitHub", async () => {
    const seeded = await seed("owner");
    currentActor = boardActor(seeded);
    mockUndoMergeArm.mockResolvedValue({
      kind: "failed",
      message: "failed:disarm-incomplete: TEA-Core/paperclip#1 — merge-queue removal failed (HTTP 502)",
    });
    const res = await request(app()).post(`/api/issues/${seeded.issueId}/merge-arming/disarm`).send({});
    expect(res.status).toBe(502);
  });

  it("returns 404 for an unknown issue", async () => {
    const seeded = await seed("owner");
    currentActor = boardActor(seeded);
    const res = await request(app()).post(`/api/issues/${randomUUID()}/merge-arming/disarm`).send({});
    expect(res.status).toBe(404);
    expect(mockUndoMergeArm).not.toHaveBeenCalled();
  });
});
