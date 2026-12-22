import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  issueWorkProducts,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { provisionIssueExecutionWorkspace } from "../services/execution-workspace-provisioning.js";
import type { ExecutionWorkspaceProvisioningIssueRef } from "../services/execution-workspace-provisioning.js";
import type { TrustPresetResolution } from "../services/trust-preset-resolver.js";
import type { Environment } from "@paperclipai/shared";
import { selectHeartbeatEnvironment } from "../services/heartbeat/environment-selection.js";
import type { HeartbeatEnvironmentSelectionInput } from "../services/heartbeat/environment-selection.js";
import { environmentService } from "../services/environments.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const AUDIT_REJECT_TRIGGER = "ra_reject_detach_audit";
const AUDIT_REJECT_FUNCTION = "ra_reject_detach_audit_fn";

async function installAuditRejectTrigger(db: ReturnType<typeof createDb>, entityId?: string) {
  const entityPredicate = entityId ? ` AND NEW.entity_id = '${entityId}'` : "";
  await db.execute(sql.raw(`
    CREATE OR REPLACE FUNCTION ${AUDIT_REJECT_FUNCTION}() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.action = 'issue.execution_workspace_detached'${entityPredicate} THEN
        RAISE EXCEPTION 'RA audit rejected';
      END IF;
      RETURN NEW;
    END $$;
    DROP TRIGGER IF EXISTS ${AUDIT_REJECT_TRIGGER} ON activity_log;
    CREATE TRIGGER ${AUDIT_REJECT_TRIGGER} BEFORE INSERT ON activity_log
    FOR EACH ROW EXECUTE FUNCTION ${AUDIT_REJECT_FUNCTION}();
  `));
}

async function dropAuditRejectTrigger(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${AUDIT_REJECT_TRIGGER} ON activity_log;`));
  await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${AUDIT_REJECT_FUNCTION}();`));
}

// A commit-time audit failure: the INSERT succeeds inline and the constraint
// fires at COMMIT, so the whole transaction — archive, pointer clear, queued
// publications — rolls back together. The deferred trigger reuses the same
// reject function; the inline trigger is dropped so only the commit-time path
// can fire.
const DEFERRED_AUDIT_REJECT_TRIGGER = "ra_deferred_reject_detach_audit";

async function installDeferredAuditRejectTrigger(db: ReturnType<typeof createDb>) {
  await installAuditRejectTrigger(db);
  await db.execute(sql.raw(`DROP TRIGGER ${AUDIT_REJECT_TRIGGER} ON activity_log;`));
  await db.execute(sql.raw(`
    CREATE CONSTRAINT TRIGGER ${DEFERRED_AUDIT_REJECT_TRIGGER} AFTER INSERT ON activity_log
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION ${AUDIT_REJECT_FUNCTION}();
  `));
}

async function dropDeferredAuditRejectTrigger(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${DEFERRED_AUDIT_REJECT_TRIGGER} ON activity_log;`));
  await dropAuditRejectTrigger(db);
}

// A direct archive must commit the archive, the pointer clear, and the
// per-card audit row in ONE transaction: an audit failure rolls the archive
// itself back, so no card is left bound to an archived row with no trail,
// and a retry re-enters the archive branch on the still-active row.
describeEmbeddedPostgres("direct archive detaches atomically (SUP-26233 class round)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-archive-atomicity-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await dropDeferredAuditRejectTrigger(db).catch(() => undefined);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedShared() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const workspaceId = randomUUID();
    const closedAt = new Date("2026-11-04T10:00:00.000Z");
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Archive", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Shared vehicle",
      status: "active",
      providerType: "git_worktree",
    });
    const cardIds: string[] = [];
    for (const [index, issueNumber] of [1, 2].entries()) {
      const id = randomUUID();
      await db.insert(issues).values({
        id,
        companyId,
        projectId,
        projectWorkspaceId,
        title: `Card ${issueNumber}`,
        status: "todo",
        priority: "medium",
        issueNumber,
        identifier: `T-${issueNumber}-${index}`,
        executionWorkspaceId: workspaceId,
        executionWorkspacePreference: "reuse_existing",
      });
      cardIds.push(id);
    }
    return { companyId, workspaceId, closedAt, cardIds };
  }

  async function detachRows(companyId: string) {
    return db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      actorType: activityLog.actorType,
      actorId: activityLog.actorId,
      responsibleUserId: activityLog.responsibleUserId,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
  }

  it("rolls the archive back when the audit insert fails, and the retry archives cleanly", async () => {
    const seeded = await seedShared();
    const svc = executionWorkspaceService(db);
    const detach = {
      companyId: seeded.companyId,
      detachOpenIssues: true,
      cleanupReason: "board_close",
      cause: "direct_archive" as const,
      archivedAt: seeded.closedAt,
      actor: { actorType: "user" as const, actorId: "board-user" },
    };

    await installAuditRejectTrigger(db);
    const failure = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.workspaceId,
      patch: {},
      closedAt: seeded.closedAt,
      detach,
    }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
      /RA audit rejected/,
    );

    const [stillActive] = await db.select({ status: executionWorkspaces.status })
      .from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.workspaceId));
    expect(stillActive?.status).toBe("active");
    for (const cardId of seeded.cardIds) {
      const [card] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, cardId));
      expect(card?.executionWorkspaceId).toBe(seeded.workspaceId);
      expect(card?.executionWorkspacePreference).toBe("reuse_existing");
    }
    expect(await detachRows(seeded.companyId)).toHaveLength(0);

    await dropAuditRejectTrigger(db);
    const result = await svc.archiveWorkspaceUnderLifecycleLock({
      id: seeded.workspaceId,
      patch: {},
      closedAt: seeded.closedAt,
      detach,
    });
    expect(result?.outcome).toBe("archived");

    const rows = await detachRows(seeded.companyId);
    expect(rows.map((row) => row.entityId).sort()).toEqual([...seeded.cardIds].sort());
    for (const row of rows) {
      expect(row).toMatchObject({
        actorType: "user",
        actorId: "board-user",
      });
      expect(row.createdAt.getTime()).toBe(seeded.closedAt.getTime());
      expect(row.details).toEqual({
        executionWorkspaceId: seeded.workspaceId,
        cleanupReason: "board_close",
        cause: "direct_archive",
        reason: "closed_execution_workspace",
      });
    }
  });

  it("rolls back a commit-time audit failure without publishing, and the retry emits one event per card", async () => {
    const seeded = await seedShared();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      await installDeferredAuditRejectTrigger(db);
      const failure = await executionWorkspaceService(db).archiveWorkspaceUnderLifecycleLock({
        id: seeded.workspaceId,
        patch: {},
        closedAt: seeded.closedAt,
        detach: {
          companyId: seeded.companyId,
          detachOpenIssues: true,
          cleanupReason: "board_close",
          cause: "direct_archive" as const,
          archivedAt: seeded.closedAt,
          actor: { actorType: "user" as const, actorId: "board-user" },
        },
      }).then(
        () => null,
        (err: unknown) => err,
      );
      await dropDeferredAuditRejectTrigger(db);
      expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
        /RA audit rejected/,
      );
      const [stillActive] = await db.select({ status: executionWorkspaces.status })
        .from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.workspaceId));
      expect(stillActive?.status).toBe("active");
      expect(await detachRows(seeded.companyId)).toHaveLength(0);
      // The deferred trigger rejects the detach row at COMMIT, so the whole
      // archive rolls back and the queued publications never drain: the feed
      // sees every event class, not only detach rows.
      expect(received).toEqual([]);

      const result = await executionWorkspaceService(db).archiveWorkspaceUnderLifecycleLock({
        id: seeded.workspaceId,
        patch: {},
        closedAt: seeded.closedAt,
        detach: {
          companyId: seeded.companyId,
          detachOpenIssues: true,
          cleanupReason: "board_close",
          cause: "direct_archive" as const,
          archivedAt: seeded.closedAt,
          actor: { actorType: "user" as const, actorId: "board-user" },
        },
      });
      expect(result?.outcome).toBe("archived");

      const rows = await detachRows(seeded.companyId);
      expect(rows.map((row) => row.entityId).sort()).toEqual([...seeded.cardIds].sort());
      for (const row of rows) {
        expect(row.details).toEqual({
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "board_close",
          cause: "direct_archive",
          reason: "closed_execution_workspace",
        });
      }
      // The retry drains one queued publication per detached card, so the
      // feed carries exactly one detach event per card with the board actor.
      // The queue order follows the detach loop, so both sides sort by card.
      const sortedEvents = [...received].sort((a, b) => String(a.entityId).localeCompare(String(b.entityId)));
      const sortedRows = [...rows].sort((a, b) => a.entityId.localeCompare(b.entityId));
      expect(sortedEvents).toEqual(sortedRows.map((row) => ({
        issueId: row.entityId,
        actorType: "user",
        actorId: "board-user",
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: row.entityId,
        agentId: null,
        runId: null,
        boardApiKeyId: null,
        responsibleUserId: row.responsibleUserId,
        details: row.details,
      })));
    } finally {
      unsubscribe();
    }
  });

  it("does not publish an earlier detach when a later audit insert rolls back", async () => {
    const seeded = await seedShared();
    const published: string[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged" && event.payload.action === "issue.execution_workspace_detached") {
        if (typeof event.payload.entityId === "string") published.push(event.payload.entityId);
      }
    });
    try {
      await installAuditRejectTrigger(db, seeded.cardIds[1]);
      const failure = await executionWorkspaceService(db).archiveWorkspaceUnderLifecycleLock({
        id: seeded.workspaceId,
        patch: {},
        closedAt: seeded.closedAt,
        detach: {
          companyId: seeded.companyId,
          detachOpenIssues: true,
          cleanupReason: "board_close",
          cause: "direct_archive",
          archivedAt: seeded.closedAt,
        },
      }).then(
        () => null,
        (err: unknown) => err,
      );
      expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(/RA audit rejected/);
      expect(published).toEqual([]);
    } finally {
      unsubscribe();
    }
  });
});

// A recovery provision that finds its card bound to an unrestorable archived
// workspace must clear the pointer and log the audit row in ONE transaction:
// a strict audit failure rolls the clear back, so the retry can detach and
// log instead of finding an already-cleared card with no trail.
describeEmbeddedPostgres("recovery provisioning detaches atomically (SUP-26233 class round)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await dropDeferredAuditRejectTrigger(db).catch(() => undefined);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function standardTrustResolution(): TrustPresetResolution {
    return { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} };
  }

  async function seedUnrestorableBinding() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const archivedId = randomUUID();
    const closedAt = new Date("2026-11-04T10:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-recovery-detach-"));
    tempRoots.push(tempRoot);
    execSync("git init --initial-branch=paperclip-fixture-base", { cwd: tempRoot, stdio: "pipe" });
    execSync("git config user.email paperclip-test@example.com", { cwd: tempRoot, stdio: "pipe" });
    execSync("git config user.name 'Paperclip Test'", { cwd: tempRoot, stdio: "pipe" });
    execSync("git commit --allow-empty -m init", { cwd: tempRoot, stdio: "pipe" });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Recovery", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "RecoveryAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      responsibleUserId: "responsible-user",
    });
    await db.insert(executionWorkspaces).values({
      id: archivedId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Removed vehicle",
      status: "archived",
      closedAt,
      cleanupReason: "issue_terminal",
      cwd: `/nonexistent/paperclip-recovery-${archivedId}`,
      providerType: "git_worktree",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Recovery card",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "recoveryagent",
      executionLockedAt: new Date(),
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionWorkspaceId: archivedId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "shared_workspace" },
    });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { companyId, issueId, archivedId, closedAt, tempRoot, projectId, run: run!, agent: agent!, issue: issue! };
  }

  function provisionInput(seeded: Awaited<ReturnType<typeof seedUnrestorableBinding>>) {
    const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
      id: seeded.issue.id,
      identifier: seeded.issue.identifier,
      title: seeded.issue.title,
      status: seeded.issue.status,
      priority: seeded.issue.priority,
      workMode: seeded.issue.workMode,
      description: null,
      projectId: seeded.projectId,
      projectWorkspaceId: seeded.issue.projectWorkspaceId,
      executionWorkspaceId: seeded.archivedId,
      executionWorkspacePreference: "reuse_existing",
    };
    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    return {
      db,
      run: seeded.run,
      agent: seeded.agent,
      issueId: seeded.issueId,
      issueRef,
      runId: seeded.run.id,
      previousSessionParams: null,
      effectiveExecutionWorkspaceMode: "shared_workspace" as const,
      trustPreset: standardTrustResolution(),
      isolatedWorkspacesEnabled: true,
      selectedEnvironmentId: null,
      selectedEnvironmentForConfig: null,
      localEnvironment,
      environmentSelectionSource: "local",
      configSnapshot: null,
      secretManifest: [],
      projectExecutionWorkspacePolicy: {
        enabled: true,
        defaultMode: "shared_workspace",
        allowIssueOverride: true,
        workspaceStrategy: { type: "project_primary" },
      },
      issueExecutionWorkspaceSettings: { mode: "shared_workspace" },
      executionProjectId: seeded.projectId,
      resolvedInstanceSettings: {
        experimental: {
          enableWorkspaceBranchReconcileForward: false,
          enableWorkspaceDirtyQuarantineRepair: false,
        },
      },
      mergedConfig: {},
      executionPolicy: { executionMode: "standard" },
      context: { issueId: seeded.issueId, taskId: seeded.issueId, wakeReason: "issue_assigned" },
      resolveWorkspace: async () => ({
        cwd: seeded.tempRoot,
        source: "project_primary",
        projectId: seeded.projectId,
        workspaceId: "workspace-1",
        repoUrl: null,
        repoRef: null,
        workspaceHints: [],
        warnings: [],
        baseCwdFallback: false,
        materializationFailures: [],
        additionalWorkspaces: [],
        referencedProjectFailures: [],
      }),
      resolveSessionConfig: async () => ({
        previousSessionParams: null,
        resetTaskSession: true,
        sessionResetReason: "stale",
        sessionConfigFreshness: {
          reset: true,
          reasons: ["initial"],
          changedCategories: [],
          nextFingerprint: null,
          storedFingerprint: null,
        },
        sessionConfigMetadata: {},
      }),
      runLifecycle: { onExecutionWorkspaceOccupied: async () => undefined },
    };
  }

  async function detachRows(companyId: string) {
    return db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      responsibleUserId: activityLog.responsibleUserId,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
  }

  it("rolls the pointer clear back when the audit insert fails, and the retry detaches cleanly", async () => {
    const seeded = await seedUnrestorableBinding();

    await installAuditRejectTrigger(db);
    const failure = await provisionIssueExecutionWorkspace(provisionInput(seeded) as never).then(
      () => null,
      (err: unknown) => err,
    );
    expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
      /RA audit rejected/,
    );
    const [stillBound] = await db.select({
      executionWorkspaceId: issues.executionWorkspaceId,
      executionWorkspacePreference: issues.executionWorkspacePreference,
    }).from(issues).where(eq(issues.id, seeded.issueId));
    expect(stillBound?.executionWorkspaceId).toBe(seeded.archivedId);
    expect(stillBound?.executionWorkspacePreference).toBe("reuse_existing");
    expect(await detachRows(seeded.companyId)).toHaveLength(0);

    await dropAuditRejectTrigger(db);
    await provisionIssueExecutionWorkspace(provisionInput(seeded) as never);

    const [after] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues).where(eq(issues.id, seeded.issueId));
    expect(after?.executionWorkspaceId).not.toBe(seeded.archivedId);
    const rows = await detachRows(seeded.companyId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityId: seeded.issueId });
    expect(rows[0]!.createdAt.getTime()).toBe(seeded.closedAt.getTime());
    expect(rows[0]!.details).toEqual({
      executionWorkspaceId: seeded.archivedId,
      cleanupReason: "issue_terminal",
      cause: "recovery_detach",
      reason: "closed_execution_workspace",
    });
  });

  it("rolls back a commit-time audit failure without publishing, and the retry emits the detach event", async () => {
    const seeded = await seedUnrestorableBinding();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      await installDeferredAuditRejectTrigger(db);
      const failure = await provisionIssueExecutionWorkspace(provisionInput(seeded) as never).then(
        () => null,
        (err: unknown) => err,
      );
      await dropDeferredAuditRejectTrigger(db);
      expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
        /RA audit rejected/,
      );
      const [stillBound] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(stillBound?.executionWorkspaceId).toBe(seeded.archivedId);
      expect(await detachRows(seeded.companyId)).toHaveLength(0);
      // The deferred trigger rejects the detach row at COMMIT, so the whole
      // provisioning transaction rolls back and the queued publication never
      // drains: the feed sees every event class, not only detach rows.
      expect(received).toEqual([]);

      await provisionIssueExecutionWorkspace(provisionInput(seeded) as never);

      const rows = await detachRows(seeded.companyId);
      expect(rows.map((row) => ({
        entityId: row.entityId,
        details: row.details,
        createdAt: row.createdAt.getTime(),
      }))).toEqual([{
        entityId: seeded.issueId,
        details: {
          executionWorkspaceId: seeded.archivedId,
          cleanupReason: "issue_terminal",
          cause: "recovery_detach",
          reason: "closed_execution_workspace",
        },
        createdAt: seeded.closedAt.getTime(),
      }]);
      // The retry drains the single queued detach publication, so the feed
      // carries exactly that event with the unattended system actor.
      expect(received).toEqual([{
        issueId: seeded.issueId,
        actorType: "system",
        actorId: "execution_workspace_detach",
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: seeded.issueId,
        agentId: null,
        runId: null,
        boardApiKeyId: null,
        responsibleUserId: rows[0]!.responsibleUserId,
        details: rows[0]!.details,
      }]);
    } finally {
      unsubscribe();
    }
  });
});

// Environment selection that finds its card bound to an unrestorable archived
// workspace must clear the pointer and log the audit row in ONE transaction:
// a strict audit failure rolls the clear back, so the retry can detach and
// log instead of finding an already-cleared card with no trail.
describeEmbeddedPostgres("environment selection detaches atomically (SUP-26233 class round)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-envsel-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await dropDeferredAuditRejectTrigger(db).catch(() => undefined);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedUnrestorableBinding() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const archivedId = randomUUID();
    const closedAt = new Date("2026-11-04T10:00:00.000Z");
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Selection", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      isPrimary: true,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SelectionAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      responsibleUserId: "responsible-user",
    });
    await db.insert(executionWorkspaces).values({
      id: archivedId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Removed vehicle",
      status: "archived",
      closedAt,
      cleanupReason: "issue_terminal",
      cwd: `/nonexistent/paperclip-envsel-${archivedId}`,
      providerType: "git_worktree",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Selection card",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      issueNumber: 1,
      identifier: `${issuePrefix}-1`,
      executionWorkspaceId: archivedId,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "shared_workspace" },
    });
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, issueId));
    return { companyId, issueId, archivedId, closedAt, projectId, run: run!, agent: agent!, issue: issue! };
  }

  function selectionInput(seeded: Awaited<ReturnType<typeof seedUnrestorableBinding>>): HeartbeatEnvironmentSelectionInput {
    return {
      run: seeded.run,
      agent: seeded.agent,
      task: {
        issueRef: { ...seeded.issue, executionWorkspaceId: seeded.archivedId, executionWorkspacePreference: "reuse_existing" },
        issueContext: seeded.issue,
        issueId: seeded.issueId,
        executionProjectId: seeded.projectId,
        workspaceProjectContext: { hasWorkspace: false },
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: false,
        taskWorkspaceIntent: null,
        responsibleUserId: "responsible-user",
        context: {},
        freshWorkspace: null,
      },
      policy: {
        trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace",
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null,
        issueExecutionWorkspaceSettings: { mode: "shared_workspace" },
      },
      config: {
        config: {},
        sourceWorkspaceConfig: { mode: "shared_workspace" },
        issueAssigneeOverrides: null,
      },
      services: {
        environmentsSvc: environmentService(db),
        executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db),
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    } as HeartbeatEnvironmentSelectionInput;
  }

  it("rolls the pointer clear back when the audit insert fails, and the retry detaches cleanly", async () => {
    const seeded = await seedUnrestorableBinding();

    await installAuditRejectTrigger(db);
    const failure = await selectHeartbeatEnvironment(db, selectionInput(seeded)).then(
      () => null,
      (err: unknown) => err,
    );
    expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
      /RA audit rejected/,
    );
    const [stillBound] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues).where(eq(issues.id, seeded.issueId));
    expect(stillBound?.executionWorkspaceId).toBe(seeded.archivedId);
    expect(await db.select({ entityId: activityLog.entityId }).from(activityLog).where(and(
      eq(activityLog.companyId, seeded.companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ))).toHaveLength(0);

    await dropAuditRejectTrigger(db);
    await selectHeartbeatEnvironment(db, selectionInput(seeded));

    const [after] = await db.select({
      executionWorkspaceId: issues.executionWorkspaceId,
      executionWorkspacePreference: issues.executionWorkspacePreference,
    }).from(issues).where(eq(issues.id, seeded.issueId));
    expect(after?.executionWorkspaceId).not.toBe(seeded.archivedId);
    const rows = await db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, seeded.companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entityId: seeded.issueId });
    expect(rows[0]!.createdAt.getTime()).toBe(seeded.closedAt.getTime());
    expect(rows[0]!.details).toEqual({
      executionWorkspaceId: seeded.archivedId,
      cleanupReason: "issue_terminal",
      cause: "recovery_detach",
      reason: "closed_execution_workspace",
    });
  });

  it("rolls back a commit-time audit failure without publishing, and the retry emits the detach event", async () => {
    const seeded = await seedUnrestorableBinding();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    const readRows = () => db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      responsibleUserId: activityLog.responsibleUserId,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, seeded.companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
    try {
      await installDeferredAuditRejectTrigger(db);
      const failure = await selectHeartbeatEnvironment(db, selectionInput(seeded)).then(
        () => null,
        (err: unknown) => err,
      );
      await dropDeferredAuditRejectTrigger(db);
      expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
        /RA audit rejected/,
      );
      const [stillBound] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId })
        .from(issues).where(eq(issues.id, seeded.issueId));
      expect(stillBound?.executionWorkspaceId).toBe(seeded.archivedId);
      expect(await readRows()).toHaveLength(0);
      // The deferred trigger rejects the detach row at COMMIT, so the whole
      // selection transaction rolls back and the queued publication never
      // drains: the feed sees every event class, not only detach rows.
      expect(received).toEqual([]);

      await selectHeartbeatEnvironment(db, selectionInput(seeded));

      const rows = await readRows();
      expect(rows.map((row) => ({
        entityId: row.entityId,
        details: row.details,
        createdAt: row.createdAt.getTime(),
      }))).toEqual([{
        entityId: seeded.issueId,
        details: {
          executionWorkspaceId: seeded.archivedId,
          cleanupReason: "issue_terminal",
          cause: "recovery_detach",
          reason: "closed_execution_workspace",
        },
        createdAt: seeded.closedAt.getTime(),
      }]);
      // The retry drains the single queued detach publication, so the feed
      // carries exactly that event with the unattended system actor.
      expect(received).toEqual([{
        issueId: seeded.issueId,
        actorType: "system",
        actorId: "execution_workspace_detach",
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: seeded.issueId,
        agentId: null,
        runId: null,
        boardApiKeyId: null,
        responsibleUserId: rows[0]!.responsibleUserId,
        details: rows[0]!.details,
      }]);
    } finally {
      unsubscribe();
    }
  });
});

// The terminal sweep archives an open shared workspace record-only and still
// detaches every bound card in the same transaction: a pointer at the freshly
// archived row is the half-state dispatch refuses (SUP-17621), even when the
// archive preserves files and branches.
describeEmbeddedPostgres("terminal sweep detaches atomically (SUP-26233 class round)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-sweep-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedSharedTerminalTree() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-sweep-detach-"));
    tempRoots.push(repoRoot);
    execSync("git init --initial-branch=main", { cwd: repoRoot, stdio: "pipe" });
    execSync("git config user.email paperclip-test@example.com", { cwd: repoRoot, stdio: "pipe" });
    execSync("git config user.name 'Paperclip Test'", { cwd: repoRoot, stdio: "pipe" });
    execSync("git commit --allow-empty -m init", { cwd: repoRoot, stdio: "pipe" });
    const branchName = "sweep-detach-worktree";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    execSync(`git worktree add -b ${branchName} ${worktreePath} main`, { cwd: repoRoot, stdio: "pipe" });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Sweep", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Shared vehicle",
      status: "active",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      baseRef: "main",
      branchName,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Finished card",
      status: "done",
      priority: "medium",
      issueNumber: 1,
      identifier: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}-1`,
      completedAt: new Date("2026-11-04T10:00:00.000Z"),
      executionWorkspaceId: workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: issueId })
      .where(eq(executionWorkspaces.id, workspaceId));
    return { companyId, issueId, workspaceId };
  }

  it("detaches the bound card with a terminal_cleanup row and event on the sweep archive", async () => {
    const seeded = await seedSharedTerminalTree();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      const svc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      await svc.sweepTerminalWorkspaces();

      const [card] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(card).toEqual({ executionWorkspaceId: null, executionWorkspacePreference: null });

      const [workspace] = await db.select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
      }).from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.workspaceId));
      expect(workspace?.status).toBe("archived");

      const rows = await db.select({
        entityId: activityLog.entityId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "issue.execution_workspace_detached"),
      ));
      expect(rows.map((row) => ({
        entityId: row.entityId,
        details: row.details,
        createdAt: row.createdAt.getTime(),
      }))).toEqual([{
        entityId: seeded.issueId,
        details: {
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "shared session record",
          cause: "terminal_cleanup",
          reason: "closed_execution_workspace",
        },
        createdAt: workspace?.closedAt?.getTime(),
      }]);

      const [archivedRow] = await db.select({
        entityId: activityLog.entityId,
        details: activityLog.details,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "execution_workspace.issue_terminal_archived"),
      ));
      // The sweep drains the terminal-cleanup queue after the fence commits:
      // the card-side detach first, then the workspace-side archive row. The
      // sweep runs unattended, so both rows record the system actor.
      expect(received).toEqual([
        {
          issueId: seeded.issueId,
          actorType: "system",
          actorId: "execution_workspace_detach",
          action: "issue.execution_workspace_detached",
          entityType: "issue",
          entityId: seeded.issueId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: rows[0]!.details,
        },
        {
          issueId: null,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_archived",
          entityType: "execution_workspace",
          entityId: seeded.workspaceId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: archivedRow!.details,
        },
      ]);
    } finally {
      unsubscribe();
    }
  }, 60_000);

  it("rolls the sweep archive back when the detach audit fails, publishing nothing", async () => {
    const seeded = await seedSharedTerminalTree();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      // A commit-time audit failure: the rows insert, the queued publications
      // wait, and COMMIT fires the deferred constraint, so the sweep archive
      // rolls back with nothing published. Dropping the sweep's queue would
      // publish inline before the failed commit.
      await installDeferredAuditRejectTrigger(db);
      const svc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      // The archive-phase detach failure propagates out of the sweep (only
      // cleanup-phase errors are contained), so the whole archive rolls back.
      const failure = await svc.sweepTerminalWorkspaces().then(
        () => null,
        (err: unknown) => err,
      );
      await dropDeferredAuditRejectTrigger(db);
      expect(String((failure as { cause?: unknown } | null)?.cause ?? failure)).toMatch(
        /RA audit rejected/,
      );

      const [card] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(card).toEqual({
        executionWorkspaceId: seeded.workspaceId,
        executionWorkspacePreference: "reuse_existing",
      });
      const rows = await db.select({ entityId: activityLog.entityId })
        .from(activityLog).where(and(
          eq(activityLog.companyId, seeded.companyId),
          eq(activityLog.action, "issue.execution_workspace_detached"),
        ));
      expect(rows).toHaveLength(0);
      expect(received).toEqual([]);

      // The retry reaps the still-active workspace: the archive, the pointer
      // clear, the audit row, and the queued publication commit together, so
      // the feed carries exactly one detach event for the bound card.
      const retrySvc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      await retrySvc.sweepTerminalWorkspaces();

      const [retriedCard] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(retriedCard).toEqual({ executionWorkspaceId: null, executionWorkspacePreference: null });

      const retryRows = await db.select({
        entityId: activityLog.entityId,
        details: activityLog.details,
        createdAt: activityLog.createdAt,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "issue.execution_workspace_detached"),
      ));
      expect(retryRows).toHaveLength(1);
      const [retryWorkspace] = await db.select({
        closedAt: executionWorkspaces.closedAt,
      }).from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.workspaceId));
      expect(retryRows.map((row) => ({
        entityId: row.entityId,
        details: row.details,
        createdAt: row.createdAt.getTime(),
      }))).toEqual([{
        entityId: seeded.issueId,
        details: {
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "shared session record",
          cause: "terminal_cleanup",
          reason: "closed_execution_workspace",
        },
        createdAt: retryWorkspace?.closedAt?.getTime(),
      }]);
      const [retryArchivedRow] = await db.select({
        entityId: activityLog.entityId,
        details: activityLog.details,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "execution_workspace.issue_terminal_archived"),
      ));
      expect(received).toEqual([
        {
          issueId: seeded.issueId,
          actorType: "system",
          actorId: "execution_workspace_detach",
          action: "issue.execution_workspace_detached",
          entityType: "issue",
          entityId: seeded.issueId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: retryRows[0]!.details,
        },
        {
          issueId: null,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_archived",
          entityType: "execution_workspace",
          entityId: seeded.workspaceId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: retryArchivedRow!.details,
        },
      ]);
    } finally {
      unsubscribe();
    }
  }, 60_000);
});

// The physical terminal cleanup detaches through the storage-cleanup call
// site, not the archive call site. A shared vehicle whose earlier cleanup
// failed is retried with merged delivery recorded, so the archive is already
// terminal and the record-only path does not apply: the fence runs the
// worktree removal and the detach together, and the terminal-cleanup queue
// drains only after the fence commits.
describeEmbeddedPostgres("physical terminal cleanup detaches atomically (SUP-26233 class round)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-cleanup-detach-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(activityLog);
    await db.delete(issueWorkProducts);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedFailedCleanupSharedTree() {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const issueId = randomUUID();
    const workspaceId = randomUUID();
    const prefix = `C${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const repoRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-cleanup-detach-"));
    tempRoots.push(repoRoot);
    execSync("git init --initial-branch=main", { cwd: repoRoot, stdio: "pipe" });
    execSync("git config user.email paperclip-test@example.com", { cwd: repoRoot, stdio: "pipe" });
    execSync("git config user.name 'Paperclip Test'", { cwd: repoRoot, stdio: "pipe" });
    execSync("git commit --allow-empty -m init", { cwd: repoRoot, stdio: "pipe" });
    const branchName = "cleanup-detach-worktree";
    const worktreePath = path.join(repoRoot, ".paperclip", "worktrees", branchName);
    execSync(`git worktree add -b ${branchName} ${worktreePath} main`, { cwd: repoRoot, stdio: "pipe" });
    await writeFile(path.join(worktreePath, "delivered.txt"), "delivered\n", "utf8");
    execSync("git add delivered.txt", { cwd: worktreePath, stdio: "pipe" });
    execSync("git commit -m 'Delivered change'", { cwd: worktreePath, stdio: "pipe" });
    const remotePath = await mkdtemp(path.join(os.tmpdir(), "paperclip-cleanup-remote-"));
    tempRoots.push(remotePath);
    execSync("git init --bare", { cwd: remotePath, stdio: "pipe" });
    execSync(`git remote add origin ${remotePath}`, { cwd: repoRoot, stdio: "pipe" });
    // paperclip:allow-git-push: publish fixtures only to the repository-local bare remote above
    execSync("git push origin main", { cwd: repoRoot, stdio: "pipe" });
    // paperclip:allow-git-push: publish fixtures only to the repository-local bare remote above
    execSync(`git push -u origin ${branchName}`, { cwd: worktreePath, stdio: "pipe" });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: prefix,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Cleanup", status: "in_progress" });
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: repoRoot,
      isPrimary: true,
    });
    const closedAt = new Date("2026-11-04T10:00:00.000Z");
    await db.insert(executionWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "shared_workspace",
      strategyType: "git_worktree",
      name: "Shared vehicle",
      status: "cleanup_failed",
      closedAt,
      cleanupReason: "issue_terminal | simulated earlier failure",
      cwd: worktreePath,
      providerRef: worktreePath,
      providerType: "git_worktree",
      baseRef: "main",
      branchName,
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Finished card",
      status: "done",
      priority: "medium",
      issueNumber: 1,
      identifier: `${prefix}-1`,
      completedAt: new Date("2026-11-03T10:00:00.000Z"),
      executionWorkspaceId: workspaceId,
      executionWorkspacePreference: "reuse_existing",
    });
    await db
      .update(executionWorkspaces)
      .set({ sourceIssueId: issueId })
      .where(eq(executionWorkspaces.id, workspaceId));
    await db.insert(issueWorkProducts).values({
      companyId,
      issueId,
      executionWorkspaceId: workspaceId,
      type: "pull_request",
      provider: "github",
      title: "Delivered PR",
      url: "https://github.com/paperclipai/paperclip/pull/10623",
      status: "merged",
      metadata: { mergedAt: "2026-01-01T00:00:00Z" },
    });
    return { companyId, issueId, workspaceId, worktreePath, closedAt };
  }

  async function readDetachRows(companyId: string) {
    return db.select({
      entityId: activityLog.entityId,
      details: activityLog.details,
      createdAt: activityLog.createdAt,
    }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId),
      eq(activityLog.action, "issue.execution_workspace_detached"),
    ));
  }

  it("detaches the bound card with an issue_terminal row and event on the physical cleanup", async () => {
    const seeded = await seedFailedCleanupSharedTree();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      const svc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      const result = await svc.sweepTerminalWorkspaces();
      expect(result).toMatchObject({ archived: 1, cleanupFailed: 0 });

      const [card] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(card).toEqual({ executionWorkspaceId: null, executionWorkspacePreference: null });

      const rows = await readDetachRows(seeded.companyId);
      const [workspace] = await db.select({
        status: executionWorkspaces.status,
        closedAt: executionWorkspaces.closedAt,
      }).from(executionWorkspaces).where(eq(executionWorkspaces.id, seeded.workspaceId));
      expect(workspace?.status).toBe("archived");
      expect(rows.map((row) => ({
        entityId: row.entityId,
        details: row.details,
        createdAt: row.createdAt.getTime(),
      }))).toEqual([{
        entityId: seeded.issueId,
        details: {
          executionWorkspaceId: seeded.workspaceId,
          cleanupReason: "issue_terminal",
          cause: "terminal_cleanup",
          reason: "closed_execution_workspace",
        },
        createdAt: (workspace?.closedAt ?? seeded.closedAt).getTime(),
      }]);

      const [archivedRow] = await db.select({
        details: activityLog.details,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "execution_workspace.issue_terminal_archived"),
      ));
      expect(received).toEqual([
        {
          issueId: seeded.issueId,
          actorType: "system",
          actorId: "execution_workspace_detach",
          action: "issue.execution_workspace_detached",
          entityType: "issue",
          entityId: seeded.issueId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: rows[0]!.details,
        },
        {
          issueId: null,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_archived",
          entityType: "execution_workspace",
          entityId: seeded.workspaceId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: archivedRow!.details,
        },
      ]);
    } finally {
      unsubscribe();
    }
  }, 120_000);

  it("rolls the physical cleanup back on a commit-time audit failure without publishing, and the retry detaches cleanly", async () => {
    const seeded = await seedFailedCleanupSharedTree();
    const received: Array<Record<string, unknown>> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => {
      if (event.type === "activity.logged") received.push(event.payload as Record<string, unknown>);
    });
    try {
      // The deferred trigger rejects the detach row at COMMIT, after the
      // worktree is already removed from disk. The database writes roll back
      // together and the queued publication never drains; the contained
      // failure is recorded instead of propagating out of the sweep.
      await installDeferredAuditRejectTrigger(db);
      const svc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      const result = await svc.sweepTerminalWorkspaces();
      await dropDeferredAuditRejectTrigger(db);
      expect(result).toMatchObject({ archived: 0, cleanupFailed: 1 });

      const [card] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(card).toEqual({
        executionWorkspaceId: seeded.workspaceId,
        executionWorkspacePreference: "reuse_existing",
      });
      expect(await readDetachRows(seeded.companyId)).toHaveLength(0);
      const [failedRow] = await db.select({
        entityId: activityLog.entityId,
        details: activityLog.details,
      }).from(activityLog).where(and(
        eq(activityLog.companyId, seeded.companyId),
        eq(activityLog.action, "execution_workspace.issue_terminal_cleanup_failed"),
      ));
      expect(failedRow?.entityId).toBe(seeded.workspaceId);
      expect(received).toEqual([
        {
          issueId: null,
          actorType: "system",
          actorId: "workspace_terminality_reaper",
          action: "execution_workspace.issue_terminal_cleanup_failed",
          entityType: "execution_workspace",
          entityId: seeded.workspaceId,
          agentId: null,
          runId: null,
          boardApiKeyId: null,
          responsibleUserId: null,
          details: failedRow!.details,
        },
      ]);

      // The retry finds the checkout already gone, which the cleanup gate
      // accepts: the pointer clear, the audit row, and the queued publication
      // commit together, and the feed carries the detach exactly once. The
      // recorded failure carries a ten-minute backoff, so the retry moves the
      // row's clock past it the way a later sweep would see it.
      await db
        .update(executionWorkspaces)
        .set({ updatedAt: new Date("2026-11-04T10:00:00.000Z") })
        .where(eq(executionWorkspaces.id, seeded.workspaceId));
      const retrySvc = executionWorkspaceService(db, {
        workspaceReaperCooldownDays: 0,
        workspaceCompactionDelayMs: 0,
      });
      const retryResult = await retrySvc.sweepTerminalWorkspaces();
      expect(retryResult).toMatchObject({ archived: 1, cleanupFailed: 0 });

      const [retriedCard] = await db.select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      }).from(issues).where(eq(issues.id, seeded.issueId));
      expect(retriedCard).toEqual({ executionWorkspaceId: null, executionWorkspacePreference: null });

      const retryRows = await readDetachRows(seeded.companyId);
      expect(retryRows).toHaveLength(1);
      expect(retryRows[0]!.details).toEqual({
        executionWorkspaceId: seeded.workspaceId,
        cleanupReason: "issue_terminal",
        cause: "terminal_cleanup",
        reason: "closed_execution_workspace",
      });
      const detachEvents = received.filter(
        (payload) => payload.action === "issue.execution_workspace_detached",
      );
      expect(detachEvents).toHaveLength(1);
      expect(detachEvents[0]).toEqual({
        issueId: seeded.issueId,
        actorType: "system",
        actorId: "execution_workspace_detach",
        action: "issue.execution_workspace_detached",
        entityType: "issue",
        entityId: seeded.issueId,
        agentId: null,
        runId: null,
        boardApiKeyId: null,
        responsibleUserId: null,
        details: retryRows[0]!.details,
      });
    } finally {
      unsubscribe();
    }
  }, 120_000);
});
