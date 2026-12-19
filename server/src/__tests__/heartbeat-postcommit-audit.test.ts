import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  companySkills,
  companySkillTestRuns,
  companySkillVersions,
  createDb,
  heartbeatRuns,
  issueComments,
  issues,
} from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { evaluateAgentInvokabilityFromDb } from "../services/agent-invokability.js";
import { budgetService } from "../services/budgets.js";
import { companySkillService } from "../services/company-skills.js";
import { createHeartbeatLifecycle, type HeartbeatLifecycleDependencies } from "../services/heartbeat/run-lifecycle.js";
import { createHeartbeatRunPreparation } from "../services/heartbeat/run-preparation.js";
import { createHeartbeatRunState } from "../services/heartbeat/run-state.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";
import { issueService } from "../services/issues.js";
import { recoveryService } from "../services/recovery/service.js";
import { ISSUE_REVIEW_PATH_LOST_WAKE_REASON } from "../services/recovery/review-path-recovery.js";
import { FINISH_SUCCESSFUL_RUN_HANDOFF_REASON, SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY } from "../services/recovery/successful-run-handoff.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const supported = (await getEmbeddedPostgresTestSupport()).supported;

describe.skipIf(!supported)("heartbeat post-commit audits", () => {
  let db: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  const skillAudit = "company.skill_test_run_completed";
  const handoffAudit = "issue.successful_run_handoff_required";
  const reviewAudit = "issue.review_path_recovery_queued";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-postcommit-audit-");
    db = createDb(tempDb.connectionString);
    // NOT VALID still rejects new rows. Other activity and domain writes keep working.
    await db.execute(sql.raw(`alter table activity_log add constraint heartbeat_test_reject_postcommit_audit
      check (action not in ('${skillAudit}', '${handoffAudit}', '${reviewAudit}')) not valid`));
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  async function seed(status: "in_progress" | "in_review", runStatus: "succeeded" | "failed" = "succeeded") {
    const companyId = randomUUID();
    const issuePrefix = `AU${companyId.slice(0, 8).toUpperCase()}`;
    await db.insert(companies).values({ id: companyId, name: "Heartbeat audits", issuePrefix });
    const [agent] = await db.insert(agents).values({ companyId, name: "Owner", role: "engineer", status: "idle" }).returning();
    const [issue] = await db.insert(issues).values({
      companyId, title: "Finish the work", status, assigneeAgentId: agent!.id, issueNumber: 1, identifier: `${issuePrefix}-1`,
    }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId: agent!.id, status: runStatus, runtimeMode: "legacy",
      contextSnapshot: { issueId: issue!.id }, resultJson: runStatus === "succeeded" ? { summary: "Implemented the detector and saved the result." } : null,
    }).returning();
    const enqueueWakeup: HeartbeatLifecycleDependencies["enqueueWakeup"] = (agentId, opts = {}) => db.transaction(async (tx) => {
      // Admit the wake but leave it queued: there is no adapter process under test.
      const [queued] = await tx.insert(heartbeatRuns).values({
        companyId, agentId, status: "queued", contextSnapshot: opts.contextSnapshot,
      }).returning();
      await tx.insert(agentWakeupRequests).values({
        companyId, agentId, runId: queued!.id, source: opts.source ?? "automation",
        reason: opts.reason, idempotencyKey: opts.idempotencyKey, payload: opts.payload,
      });
      return queued!;
    });
    const lifecycle = createHeartbeatLifecycle(db, {
      ...createHeartbeatRunState(db),
      ...createHeartbeatRunPreparation(db),
      issuesSvc: issueService(db), recovery: recoveryService(db, { enqueueWakeup }), companySkills: companySkillService(db),
      budgets: budgetService(db), treeControlSvc: issueTreeControlService(db), enqueueWakeup,
      getAgentInvokability: (candidate) => evaluateAgentInvokabilityFromDb(db, candidate),
      getCurrentUserRedactionOptions: async () => ({}), budgetHooks: {}, emitTerminalAgentTaskRun: () => {},
    });
    return { agent: agent!, issue: issue!, run: run!, lifecycle };
  }

  async function expectLostAudit(action: string, runId: string, work: () => Promise<void>) {
    const error = vi.spyOn(logger, "error");
    try {
      await work();
      expect(error).toHaveBeenCalledWith(
        expect.objectContaining({ action, runId }),
        "activity log write failed; the audited mutation is unaffected",
      );
    } finally {
      error.mockRestore();
    }
  }

  it("returns the durable skill completion when its post-commit audit fails", async () => {
    const { agent, issue, run, lifecycle } = await seed("in_progress", "failed");
    const [skill] = await db.insert(companySkills).values({
      companyId: issue.companyId, name: "Detector", slug: "detector", key: "detector", markdown: "# Detector",
    }).returning();
    const [version] = await db.insert(companySkillVersions).values({
      companyId: issue.companyId, companySkillId: skill!.id, revisionNumber: 1,
    }).returning();
    const [testRun] = await db.insert(companySkillTestRuns).values({
      companyId: issue.companyId, issueId: issue.id, agentId: agent.id, skillId: skill!.id, skillVersionId: version!.id,
      inputSnapshot: "Test the detector", status: "running",
    }).returning();
    await expectLostAudit(skillAudit, run.id, async () => {
      const result = await lifecycle.completeSkillTestRunForHeartbeatOutcome({
        run, issueId: issue.id, issueWorkMode: "skill_test", outcome: "failed", error: "Harness failed",
      });
      expect(result).toMatchObject({ id: testRun!.id, status: "failed", error: "Harness failed" });
      await expect(db.select({ status: companySkillTestRuns.status, error: companySkillTestRuns.error }).from(companySkillTestRuns)
        .where(eq(companySkillTestRuns.id, testRun!.id))).resolves.toEqual([{ status: "failed", error: "Harness failed" }]);
    });
  });

  it("finishes a successful-run handoff when its post-commit audit fails", async () => {
    const { agent, issue, run, lifecycle } = await seed("in_progress");
    await expectLostAudit(handoffAudit, run.id, async () => {
      await lifecycle.handleSuccessfulRunHandoff(run, agent);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, issue.companyId)))
        .toMatchObject([{ agentId: agent.id, reason: FINISH_SUCCESSFUL_RUN_HANDOFF_REASON, payload: { issueId: issue.id } }]);
      const comments = await db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, issue.id));
      expect(comments).toEqual([expect.objectContaining({ body: expect.stringContaining(SUCCESSFUL_RUN_HANDOFF_REQUIRED_NOTICE_BODY) })]);
    });
  });

  it("finishes review-path recovery when its post-commit audit fails", async () => {
    const { agent, issue, run, lifecycle } = await seed("in_review");
    await expectLostAudit(reviewAudit, run.id, async () => {
      await lifecycle.handleIssueReviewPathDisposition(run);
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, issue.companyId)))
        .toMatchObject([{ agentId: agent.id, reason: ISSUE_REVIEW_PATH_LOST_WAKE_REASON,
          payload: { issueId: issue.id, sourceRunId: run.id, reviewPathRecoveryAttempt: 1 } }]);
    });
  });
});
