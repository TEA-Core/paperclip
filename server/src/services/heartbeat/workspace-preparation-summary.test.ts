import express from "express";
import request from "supertest";
import { execFile as execFileCallback } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { executionWorkspaces, heartbeatRuns, issues, summarySlots } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { executionWorkspaceRoutes } from "../../routes/execution-workspaces.js";
import { errorHandler } from "../../middleware/index.js";
import { bindDedicatedNonGitSummaryWorkspace, restoreArchivedProjectSummaryWorkspace } from "../summary-slot-workspace.js";
import { issueService } from "../issues.js";
import { reclaimRuntimeCreatedSummaryWorkspace } from "../workspace-runtime.js";
import { deleteReclaimedSummaryWorkspaceRow } from "../summary-non-git-path.js";
import { bumpExecutionWorkspaceLifecycleGeneration, executionWorkspaceService, toExecutionWorkspace } from "../execution-workspaces.js";
import { environmentService } from "../environments.js";
import { instanceSettingsService } from "../instance-settings.js";
import { selectHeartbeatEnvironment } from "./environment-selection.js";
import { prepareHeartbeatWorkspace } from "./workspace-preparation.js";
import { withExecutionWorkspaceLifecycleLock } from "../execution-workspace-lifecycle-lock.js";
import {
  db,
  externalDatabaseUrl,
  fixture,
  support,
  useWorkspacePreparationHarness,
} from "./__tests__/workspace-preparation-harness.js";

const execFile = promisify(execFileCallback);

describe.skipIf(!support.supported && !externalDatabaseUrl)("heartbeat summary workspace preparation boundary", () => {
  useWorkspacePreparationHarness();

  async function preparedSummaryWorkspace(f: Awaited<ReturnType<typeof fixture>>) {
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.insert(summarySlots).values({
      companyId,
      scopeKind: "project",
      scopeId: issue.projectId!,
      slotKey: "header",
      generatingIssueId: issue.id,
    });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issue.id));
    await bindDedicatedNonGitSummaryWorkspace(db, issueService(db).update, {
      companyId,
      projectId: issue.projectId!,
      issueId: issue.id,
      assigneeAgentId: f.input.agent.id,
    });
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issue.id));
    const [freshIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    const [bound] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, freshIssue!.executionWorkspaceId!));
    f.input.task.issueRef = freshIssue!;
    const boundWorkspace = toExecutionWorkspace(bound!);
    f.input.reuse = {
      ...f.input.reuse,
      requestedShouldReuseExisting: true,
      existingExecutionWorkspace: boundWorkspace,
      reusableExistingExecutionWorkspace: boundWorkspace,
    };
    const prepared = await prepareHeartbeatWorkspace(db, f.input);
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, freshIssue!.executionWorkspaceId!));
    return { companyId, issue: freshIssue!, workspace: workspace!, cwd: prepared.executionWorkspace.cwd };
  }

  function archiveApp(companyId: string) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, {
        actor: {
          type: "board",
          userId: "board-1",
          companyIds: [companyId],
          source: "local_implicit",
          isInstanceAdmin: true,
        },
      });
      next();
    });
    app.use("/api", executionWorkspaceRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function activeGeneratedSummary(f: Awaited<ReturnType<typeof fixture>>) {
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    const cwd = join(tmpdir(), "paperclip-summary-nongit", companyId, issue.id);
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "keep.txt"), "keep\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({
      status: "in_progress",
      checkoutRunId: null,
      executionRunId: null,
    }).where(eq(issues.id, issue.id));
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Active summary",
      status: "active",
      cwd,
      branchName: null,
      metadata: { createdByRuntime: true, paperclipSummaryNonGit: true },
    }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, issue.id));
    return { companyId, cwd, workspace: workspace! };
  }

  async function boundSummaryRow(f: Awaited<ReturnType<typeof fixture>>) {
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issue.id));
    await bindDedicatedNonGitSummaryWorkspace(db, issueService(db).update, {
      companyId,
      projectId: issue.projectId!,
      issueId: issue.id,
      assigneeAgentId: f.input.agent.id,
    });
    const [freshIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    const [workspace] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, freshIssue!.executionWorkspaceId!));
    return workspace!;
  }

  async function restoreArchivedSummary(f: Awaited<ReturnType<typeof fixture>>, metadata: Record<string, unknown>) {
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.insert(summarySlots).values({
      companyId,
      scopeKind: "project",
      scopeId: issue.projectId!,
      slotKey: "header",
      generatingIssueId: issue.id,
    });
    const cwd = join(tmpdir(), "paperclip-summary-nongit", companyId, issue.id);
    await mkdir(cwd, { recursive: true });
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Summary workspace",
      status: "archived",
      cwd,
      branchName: null,
      repoUrl: null,
      metadata,
    }).returning();
    await db.update(issues).set({
      executionWorkspaceId: workspace.id,
      executionWorkspacePreference: "reuse_existing",
      projectWorkspaceId: null,
      deliveryRequirement: "record_only",
    }).where(eq(issues.id, issue.id));
    const restored = await restoreArchivedProjectSummaryWorkspace(db, {
      companyId,
      issueId: issue.id,
      workspaceId: workspace.id,
    });
    expect(restored).toBe(true);
    const [row] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    return row!;
  }

  it("restores a fresh non-git directory when an archived project summary workspace is gone", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.insert(summarySlots).values({
      companyId,
      scopeKind: "project",
      scopeId: issue.projectId,
      slotKey: "header",
      generatingIssueId: issue.id,
    });
    const cwd = join(tmpdir(), "paperclip-summary-nongit", companyId, issue.id);
    await mkdir(cwd, { recursive: true });
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Summary workspace",
      status: "active",
      cwd,
      branchName: null,
      repoUrl: null,
      metadata: { createdByRuntime: true, paperclipSummaryNonGit: true, lifecycleGeneration: 4 },
    }).returning();
    await db.update(issues).set({
      executionWorkspaceId: workspace.id,
      executionWorkspacePreference: "reuse_existing",
      executionWorkspaceSettings: { mode: "shared_workspace" },
      projectWorkspaceId: null,
      deliveryRequirement: "record_only",
    }).where(eq(issues.id, issue.id));
    await db.update(executionWorkspaces).set({ status: "archived", cleanupReason: "directory removed" }).where(eq(executionWorkspaces.id, workspace.id));
    await rm(cwd, { recursive: true, force: true });
    const [freshIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    const selection = await selectHeartbeatEnvironment(db, {
      run: f.input.run,
      agent: f.input.agent,
      task: {
        issueRef: freshIssue,
        issueContext: freshIssue,
        issueId: freshIssue.id,
        context: f.input.task.context,
        executionProjectId: freshIssue.projectId,
        workspaceProjectContext: { hasWorkspace: true },
        boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: true,
        taskWorkspaceIntent: null,
        responsibleUserId: null,
        freshWorkspace: null,
      },
      policy: {
        trustPreset: f.input.policy.trustPreset,
        requestedExecutionWorkspaceMode: "shared_workspace",
        isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null,
        issueExecutionWorkspaceSettings: { mode: "shared_workspace" },
      },
      config: {
        config: {},
        sourceWorkspaceConfig: {},
        issueAssigneeOverrides: null,
      },
      services: {
        environmentsSvc: environmentService(db),
        executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db),
        findSharedWorkspaceHolder: async () => null,
        findExecutionWorkspaceHolder: async () => null,
      },
    });
    if (selection.deferred) throw new Error("summary recovery deferred");
    f.input.task.issueRef = freshIssue;
    f.input.reuse = {
      ...f.input.reuse,
      requestedShouldReuseExisting: selection.requestedShouldReuseExisting,
      existingExecutionWorkspace: selection.existingExecutionWorkspace,
      reusableExistingExecutionWorkspace: selection.reusableExistingExecutionWorkspace,
      workspaceReuseRequest: selection.workspaceReuseRequest,
      existingExecutionWorkspaceDirectoryExists: selection.existingExecutionWorkspaceDirectoryExists,
    };
    const prepared = await prepareHeartbeatWorkspace(db, f.input);
    expect(prepared.executionWorkspace.cwd).not.toBe(f.source);
    expect(prepared.executionWorkspace.cwd).not.toBe(cwd);
    expect(prepared.executionWorkspace.cwd.startsWith(`${f.source}/`)).toBe(false);
    await expect(execFile("git", ["-C", prepared.executionWorkspace.cwd, "rev-parse", "--git-dir"])).rejects.toThrow();
    const [after] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(after?.projectWorkspaceId).not.toBe(f.issue.projectWorkspaceId);
    const rows = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.sourceIssueId, issue.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(workspace.id);
    expect(rows[0]?.metadata?.lifecycleGeneration).toBe(5);
  });

  it("does not promote or reclaim an unowned marked summary path", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.insert(summarySlots).values({
      companyId,
      scopeKind: "project",
      scopeId: issue.projectId!,
      slotKey: "header",
      generatingIssueId: issue.id,
    });
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({ checkoutRunId: null, executionRunId: null }).where(eq(issues.id, issue.id));
    await bindDedicatedNonGitSummaryWorkspace(db, issueService(db).update, {
      companyId,
      projectId: issue.projectId!,
      issueId: issue.id,
      assigneeAgentId: f.input.agent.id,
    });
    const [freshIssue] = await db.select().from(issues).where(eq(issues.id, issue.id));
    await db.update(executionWorkspaces).set({
      metadata: { createdByRuntime: false, paperclipSummaryNonGit: true },
    }).where(eq(executionWorkspaces.id, freshIssue!.executionWorkspaceId!));
    const [unowned] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, freshIssue!.executionWorkspaceId!));
    f.input.task.issueRef = freshIssue!;
    const boundWorkspace = toExecutionWorkspace(unowned!);
    f.input.reuse = {
      ...f.input.reuse,
      requestedShouldReuseExisting: true,
      existingExecutionWorkspace: boundWorkspace,
      reusableExistingExecutionWorkspace: boundWorkspace,
    };

    await prepareHeartbeatWorkspace(db, f.input);

    const [prepared] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, unowned!.id));
    expect(prepared?.metadata?.createdByRuntime).toBe(false);
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, issue.id));
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date() }).where(eq(executionWorkspaces.id, unowned!.id));
    await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    await expect(stat(unowned!.cwd!)).resolves.toBeTruthy();
    const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, unowned!.id));
    expect(retained?.metadata?.createdByRuntime).toBe(false);
    await rm(unowned!.cwd!, { recursive: true, force: true });
  });

  it("reclaims a prepared summary workspace through the archive route", async () => {
    const f = await fixture();
    const prepared = await preparedSummaryWorkspace(f);
    expect(prepared.workspace.metadata?.createdByRuntime).toBe(true);
    await writeFile(join(prepared.workspace.cwd!, "note.txt"), "summary\n");
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    const res = await request(archiveApp(prepared.companyId))
      .patch(`/api/execution-workspaces/${prepared.workspace.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(prepared.workspace.cwd!)).rejects.toThrow();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared.workspace.id))).resolves.toEqual([]);
  });

  it("reclaims a cancelled summary through the archive route", async () => {
    const f = await fixture();
    const prepared = await preparedSummaryWorkspace(f);
    await writeFile(join(prepared.workspace.cwd!, "note.txt"), "summary\n");
    await db.update(issues).set({ status: "cancelled", cancelledAt: new Date() }).where(eq(issues.id, f.issue.id));
    const res = await request(archiveApp(prepared.companyId))
      .patch(`/api/execution-workspaces/${prepared.workspace.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(prepared.workspace.cwd!)).rejects.toThrow();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared.workspace.id))).resolves.toEqual([]);
  });

  it("keeps an active generated summary on the archive route", async () => {
    const f = await fixture();
    const { companyId, cwd, workspace } = await activeGeneratedSummary(f);
    const res = await request(archiveApp(companyId))
      .patch(`/api/execution-workspaces/${workspace.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    expect(retained?.status).toBe("archived");
    await rm(cwd, { recursive: true, force: true });
  });

  it("keeps an active generated summary when the reclaim helper is called directly", async () => {
    const f = await fixture();
    const { cwd, workspace } = await activeGeneratedSummary(f);
    const cleanup = await reclaimRuntimeCreatedSummaryWorkspace(db, { workspace });
    expect(cleanup.cleaned).toBe(false);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
    await rm(cwd, { recursive: true, force: true });
  });

  it("keeps an in-namespace directory that has the runtime flag but no summary marker", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    const cwd = join(tmpdir(), "paperclip-summary-nongit", companyId, issue.id);
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, "keep.txt"), "keep\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({
      status: "done",
      completedAt: new Date(),
      deliveryRequirement: "record_only",
      checkoutRunId: null,
      executionRunId: null,
    }).where(eq(issues.id, issue.id));
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Unmarked summary temp",
      status: "active",
      cwd,
      branchName: null,
      metadata: { createdByRuntime: true },
    }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, issue.id));
    const res = await request(archiveApp(companyId))
      .patch(`/api/execution-workspaces/${workspace!.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id));
    expect(retained).toBeTruthy();
    await rm(cwd, { recursive: true, force: true });
  });

  it("keeps a non-summary runtime-created local directory outside the summary namespace", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    const cwd = await mkdtemp(join(tmpdir(), "outside-summary-runtime-"));
    await writeFile(join(cwd, "keep.txt"), "keep\n");
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date() }).where(eq(heartbeatRuns.id, f.input.run.id));
    await db.update(issues).set({
      status: "done",
      completedAt: new Date(),
      deliveryRequirement: "record_only",
      checkoutRunId: null,
      executionRunId: null,
    }).where(eq(issues.id, issue.id));
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Outside runtime local",
      status: "active",
      cwd,
      branchName: null,
      metadata: { createdByRuntime: true },
    }).returning();
    await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, issue.id));
    const res = await request(archiveApp(companyId))
      .patch(`/api/execution-workspaces/${workspace!.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace!.id))).resolves.toHaveLength(1);
    await rm(cwd, { recursive: true, force: true });
  });

  it("reclaims an already-archived summary workspace through the sweep", async () => {
    const f = await fixture();
    const prepared = await preparedSummaryWorkspace(f);
    await writeFile(join(prepared.workspace.cwd!, "note.txt"), "summary\n");
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date() }).where(eq(executionWorkspaces.id, prepared.workspace.id));
    const swept = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    expect(swept.archived).toBeGreaterThan(0);
    await expect(stat(prepared.workspace.cwd!)).rejects.toThrow();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared.workspace.id))).resolves.toEqual([]);
  });

  it("does not reclaim an archived summary workspace restored before sweep cleanup", async () => {
    const f = await fixture();
    const prepared = await preparedSummaryWorkspace(f);
    await db.update(executionWorkspaces).set({ status: "archived", closedAt: new Date() }).where(eq(executionWorkspaces.id, prepared.workspace.id));
    const restoredCwd = await mkdtemp(join(tmpdir(), "paperclip-summary-restored-"));
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const restore = withExecutionWorkspaceLifecycleLock(db, prepared.workspace.id, async (tx) => {
      entered();
      await pending;
      await tx.update(executionWorkspaces).set({
        status: "active",
        cwd: restoredCwd,
        closedAt: null,
        metadata: bumpExecutionWorkspaceLifecycleGeneration(prepared.workspace.metadata),
      }).where(eq(executionWorkspaces.id, prepared.workspace.id));
    });
    await started;
    const sweep = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    try {
      await vi.waitFor(async () => {
        const rows = await db.execute(sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`);
        expect(rows[0].n).toBeGreaterThan(0);
      });
    } finally {
      release();
      await restore;
    }
    const swept = await sweep;
    expect(swept.skippedReopened).toBeGreaterThan(0);
    const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared.workspace.id));
    expect(retained?.status).toBe("active");
    expect(retained?.cwd).toBe(restoredCwd);
    await expect(stat(restoredCwd)).resolves.toBeTruthy();
    await rm(prepared.workspace.cwd!, { recursive: true, force: true });
    await rm(restoredCwd, { recursive: true, force: true });
  });

  it("reclaims an open non-git summary workspace through the record-only sweep path", async () => {
    const f = await fixture();
    const prepared = await preparedSummaryWorkspace(f);
    await writeFile(join(prepared.workspace.cwd!, "note.txt"), "summary\n");
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    const swept = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    expect(swept.archived).toBeGreaterThan(0);
    await expect(stat(prepared.workspace.cwd!)).rejects.toThrow();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, prepared.workspace.id))).resolves.toEqual([]);
  });

  it("does not reclaim a non-summary local directory", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "operator-local-"));
    await writeFile(join(cwd, "keep.txt"), "keep\n");
    const f = await fixture();
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId: f.input.agent.companyId,
      projectId: f.issue.projectId,
      sourceIssueId: f.issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Operator storage",
      status: "archived",
      cwd,
      branchName: null,
      repoUrl: null,
      metadata: { createdByRuntime: false },
    }).returning();
    const swept = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    expect(swept.checked).toBe(0);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
    await rm(cwd, { recursive: true, force: true });
  });

  it("refuses to reclaim a marked directory outside the summary temp namespace", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "outside-summary-"));
    await writeFile(join(cwd, "keep.txt"), "keep\n");
    const cleanup = await reclaimRuntimeCreatedSummaryWorkspace(db, {
      workspace: {
        id: randomUUID(),
        companyId: randomUUID(),
        cwd,
        providerType: "local_fs",
        providerRef: null,
        branchName: null,
        repoUrl: null,
        baseRef: null,
        projectId: null,
        projectWorkspaceId: null,
        sourceIssueId: null,
        metadata: { createdByRuntime: true, paperclipSummaryNonGit: true },
      },
    });
    expect(cleanup.cleaned).toBe(false);
    await expect(stat(join(cwd, "keep.txt"))).resolves.toBeTruthy();
    await rm(cwd, { recursive: true, force: true });
  });

  it("does not delete a marked in-namespace summary row when reclaim is not allowed", async () => {
    const f = await fixture();
    const workspace = await boundSummaryRow(f);
    await db.update(executionWorkspaces).set({ providerType: "git_worktree" }).where(eq(executionWorkspaces.id, workspace.id));
    const [disallowed] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    await deleteReclaimedSummaryWorkspaceRow(db, disallowed!);
    await expect(stat(disallowed!.cwd!)).resolves.toBeTruthy();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
    await rm(disallowed!.cwd!, { recursive: true, force: true });
  });

  it("restoring an archived unowned summary row keeps createdByRuntime false", async () => {
    const f = await fixture();
    const row = await restoreArchivedSummary(f, { createdByRuntime: false, paperclipSummaryNonGit: true });
    expect(row.metadata?.createdByRuntime).toBe(false);
    expect(row.cwd).toBeTruthy();
    await expect(execFile("git", ["-C", row.cwd!, "rev-parse", "--git-dir"])).rejects.toThrow();
    const res = await request(archiveApp(f.input.agent.companyId))
      .patch(`/api/execution-workspaces/${row.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(row.cwd!)).resolves.toBeTruthy();
    await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces(20);
    await expect(stat(row.cwd!)).resolves.toBeTruthy();
    const [retained] = await db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, row.id));
    expect(retained?.metadata?.createdByRuntime).toBe(false);
    await rm(row.cwd!, { recursive: true, force: true });
  });

  it("restoring an owned summary row keeps createdByRuntime true and reclaims through the archive route", async () => {
    const f = await fixture();
    const row = await restoreArchivedSummary(f, { createdByRuntime: true, paperclipSummaryNonGit: true });
    expect(row.metadata?.createdByRuntime).toBe(true);
    await writeFile(join(row.cwd!, "note.txt"), "summary\n");
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    const res = await request(archiveApp(f.input.agent.companyId))
      .patch(`/api/execution-workspaces/${row.id}`)
      .send({ status: "archived" });
    expect(res.status).toBe(200);
    await expect(stat(row.cwd!)).rejects.toThrow();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, row.id))).resolves.toEqual([]);
  });

  it("deletes a marked in-namespace summary row when reclaim is allowed", async () => {
    const f = await fixture();
    const workspace = await boundSummaryRow(f);
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, f.issue.id));
    await deleteReclaimedSummaryWorkspaceRow(db, workspace);
    await expect(stat(workspace.cwd!)).resolves.toBeTruthy();
    await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toEqual([]);
    await rm(workspace.cwd!, { recursive: true, force: true });
  });

  it("does not restore a project summary workspace deleted by lifecycle cleanup", async () => {
    const f = await fixture();
    const companyId = f.input.agent.companyId;
    const issue = f.issue;
    await db.insert(summarySlots).values({
      companyId,
      scopeKind: "project",
      scopeId: issue.projectId,
      slotKey: "header",
      generatingIssueId: issue.id,
    });
    const cwd = join(tmpdir(), "paperclip-summary-nongit", companyId, issue.id);
    await rm(cwd, { recursive: true, force: true });
    const [workspace] = await db.insert(executionWorkspaces).values({
      companyId,
      projectId: issue.projectId,
      sourceIssueId: issue.id,
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      name: "Summary workspace",
      status: "archived",
      cwd,
      branchName: null,
      repoUrl: null,
      metadata: { createdByRuntime: true, paperclipSummaryNonGit: true, lifecycleGeneration: 2 },
    }).returning();
    await db.update(issues).set({
      executionWorkspaceId: workspace.id,
      executionWorkspacePreference: "reuse_existing",
      projectWorkspaceId: null,
      deliveryRequirement: "record_only",
    }).where(eq(issues.id, issue.id));
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const cleanup = withExecutionWorkspaceLifecycleLock(db, workspace.id, async (tx) => {
      entered();
      await pending;
      await tx.delete(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id));
    });
    await started;
    const restore = restoreArchivedProjectSummaryWorkspace(db, {
      companyId,
      issueId: issue.id,
      workspaceId: workspace.id,
    });
    try {
      await vi.waitFor(async () => {
        const rows = await db.execute(sql`select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event='advisory'`);
        expect(rows[0].n).toBeGreaterThan(0);
      });
    } finally {
      release();
      await cleanup;
    }
    await expect(restore).resolves.toBe(false);
    await expect(access(cwd)).rejects.toThrow();
  });
});
