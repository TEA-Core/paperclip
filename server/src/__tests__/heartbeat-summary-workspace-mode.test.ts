import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agentRuntimeState,
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  costEvents,
  companyMemberships,
  companySkills,
  createDb,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  projectWorkspaces,
  projects,
  summarySlots,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { registerServerAdapter, unregisterServerAdapter } from "../adapters/index.ts";
import { withBuiltInAgentMarker } from "../lib/built-in-agent-metadata.ts";
import { heartbeatService } from "../services/heartbeat.ts";
import { cwdIsGitRepo } from "../services/summary-slot-workspace.ts";
import { requestTaskRetry } from "../services/task-retry.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { summarySlotService } from "../services/summary-slots.ts";

const execFileAsync = promisify(execFile);
const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const ADAPTER = "summary_recording_adapter";
const executeCalls: unknown[] = [];

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat summary workspace tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function waitForRunToFinish(
  heartbeat: ReturnType<typeof heartbeatService>,
  runId: string,
  timeoutMs = 30_000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await heartbeat.getRun(runId);
    if (run && !["queued", "running"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return await heartbeat.getRun(runId);
}

describeEmbeddedPostgres("heartbeat project summary workspace mode", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-summary-workspace-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({
      id: "responsible-user", name: "Fixture owner", email: "owner@example.test",
      createdAt: new Date(), updatedAt: new Date(),
    });
    heartbeat = heartbeatService(db);
    registerServerAdapter({
      type: ADAPTER,
      execute: async (context: unknown) => {
        executeCalls.push(context);
        return {
          exitCode: 0,
          signal: null,
          timedOut: false,
          errorMessage: null,
          summary: "Summary run completed.",
          provider: "test",
          model: "test-model",
        };
      },
      testEnvironment: async () => ({
        adapterType: ADAPTER,
        status: "pass" as const,
        checks: [],
        testedAt: new Date().toISOString(),
      }),
    });
  }, 20_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    executeCalls.length = 0;
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(summarySlots);
    await db.delete(issues);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(companyMemberships);
    await db.delete(companies);
  });

  afterAll(async () => {
    unregisterServerAdapter(ADAPTER);
    await tempDb?.cleanup();
  });

  async function seedProjectSummary(policy: Record<string, unknown> | null) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: "responsible-user",
      status: "active", membershipRole: "member",
    });
    const projectId = randomUUID();
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Git-backed project",
      executionWorkspacePolicy: policy,
    });
    const checkout = await mkdtemp(path.join(tmpdir(), "summary-heartbeat-git-"));
    await execFileAsync("git", ["init", checkout]);
    await writeFile(path.join(checkout, "README.md"), "fixture\n");
    await execFileAsync("git", ["-C", checkout, "add", "."]);
    await execFileAsync("git", ["-C", checkout, "-c", "user.email=test@example.test", "-c", "user.name=Test", "commit", "-m", "init"]);
    const projectWorkspaceId = randomUUID();
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      sourceType: "git_repo",
      cwd: checkout,
      repoUrl: "https://example.invalid/summary-fixture.git",
    });
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Summarizer",
      role: "general",
      status: "idle",
      adapterType: ADAPTER,
      adapterConfig: { model: "test-model" },
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
      metadata: withBuiltInAgentMarker(null, { key: "summarizer", featureKeys: ["summarizer"] }),
    });
    return { companyId, projectId, projectWorkspaceId, agentId, checkout };
  }

  async function generateAndInvoke(
    seed: Awaited<ReturnType<typeof seedProjectSummary>>,
    policyAfterGenerate?: Record<string, unknown>,
  ) {
    const previousExperimental = await instanceSettingsService(db).getExperimental();
    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableIsolatedWorkspacesByDefault: true,
    });
    try {
      return await generateAndInvokeIsolated(seed, policyAfterGenerate);
    } finally {
      await instanceSettingsService(db).updateExperimental({
        enableIsolatedWorkspaces: previousExperimental.enableIsolatedWorkspaces,
        enableIsolatedWorkspacesByDefault: previousExperimental.enableIsolatedWorkspacesByDefault,
      });
    }
  }

  async function generateAndInvokeIsolated(
    seed: Awaited<ReturnType<typeof seedProjectSummary>>,
    policyAfterGenerate?: Record<string, unknown>,
  ) {
    const generated = await summarySlotService(db).generate(
      { companyId: seed.companyId, scopeKind: "project", slotKey: "header", scopeId: seed.projectId },
      { userId: "responsible-user" },
    );
    const issueId = generated.generatingIssue.id;
    const [bound] = await db.select().from(issues).where(eq(issues.id, issueId));
    expect(bound?.executionWorkspaceId).toBeTruthy();
    if (policyAfterGenerate) {
      await db.update(projects).set({ executionWorkspacePolicy: policyAfterGenerate })
        .where(eq(projects.id, seed.projectId));
    }
    const run = await heartbeat.invoke(seed.agentId, "on_demand", { issueId }, "manual");
    expect(run).not.toBeNull();
    const finished = await waitForRunToFinish(heartbeat, run!.id);
    return { issueId, boundWorkspaceId: bound!.executionWorkspaceId!, finished };
  }

  async function expectSummaryRunSucceeded(
    seed: Awaited<ReturnType<typeof seedProjectSummary>>,
    result: Awaited<ReturnType<typeof generateAndInvoke>>,
  ) {
    expect(result.finished?.status, result.finished?.error ?? undefined).toBe("succeeded");
    expect(executeCalls.length).toBeGreaterThan(0);
    const [boundWorkspace] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.boundWorkspaceId));
    const ranInDedicatedFolder = executeCalls.some((call) => {
      const context = (call as { context?: Record<string, unknown> }).context ?? {};
      const workspace = context.paperclipWorkspace as { cwd?: string; mode?: string } | undefined;
      return context.executionWorkspaceId === result.boundWorkspaceId
        && workspace?.cwd === boundWorkspace?.cwd;
    });
    expect(ranInDedicatedFolder).toBe(true);
    const requestedModes = executeCalls.map((call) => {
      const context = (call as { context?: Record<string, unknown> }).context ?? {};
      return (context.paperclipWorkspace as { mode?: string } | undefined)?.mode;
    });
    expect(requestedModes.length).toBeGreaterThan(0);
    expect(requestedModes.every((mode) => mode === "shared_workspace")).toBe(true);
    const [issue] = await db.select().from(issues).where(eq(issues.id, result.issueId));
    expect(issue?.executionWorkspaceId).toBe(result.boundWorkspaceId);
    const [workspace] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.boundWorkspaceId));
    expect(workspace).toMatchObject({
      mode: "shared_workspace",
      strategyType: "project_primary",
      providerType: "local_fs",
      sourceIssueId: result.issueId,
    });
    const worktrees = await db.select().from(executionWorkspaces).where(and(
      eq(executionWorkspaces.companyId, seed.companyId),
      eq(executionWorkspaces.strategyType, "git_worktree"),
    ));
    expect(worktrees).toEqual([]);
    await rm(seed.checkout, { recursive: true, force: true });
    if (workspace?.cwd) await rm(workspace.cwd, { recursive: true, force: true });
  }

  it("runs a project summary in its dedicated folder when isolated + override-forbidden is set before generate", async () => {
    const seed = await seedProjectSummary({
      enabled: true,
      defaultMode: "isolated_workspace",
      allowIssueOverride: false,
    });
    const result = await generateAndInvoke(seed);
    await expectSummaryRunSucceeded(seed, result);
  });

  it("still isolates a non-summary card in the same isolated + override-forbidden project", async () => {
    const seed = await seedProjectSummary({
      enabled: true,
      defaultMode: "isolated_workspace",
      allowIssueOverride: false,
    });
    const previousExperimental = await instanceSettingsService(db).getExperimental();
    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableIsolatedWorkspacesByDefault: true,
    });
    try {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId: seed.companyId,
        projectId: seed.projectId,
        projectWorkspaceId: seed.projectWorkspaceId,
        title: "Ordinary repository task",
        status: "todo",
        priority: "medium",
        deliveryRequirement: "repository_delivery",
        assigneeAgentId: seed.agentId,
        responsibleUserId: "responsible-user",
      });
      const run = await heartbeat.invoke(seed.agentId, "on_demand", { issueId }, "manual");
      expect(run).not.toBeNull();
      const finished = await waitForRunToFinish(heartbeat, run!.id);
      expect(finished?.status, finished?.error ?? undefined).toBe("succeeded");
      const worktrees = await db.select().from(executionWorkspaces).where(and(
        eq(executionWorkspaces.companyId, seed.companyId),
        eq(executionWorkspaces.strategyType, "git_worktree"),
      ));
      expect(worktrees.length).toBeGreaterThan(0);
    } finally {
      await instanceSettingsService(db).updateExperimental({
        enableIsolatedWorkspaces: previousExperimental.enableIsolatedWorkspaces,
        enableIsolatedWorkspacesByDefault: previousExperimental.enableIsolatedWorkspacesByDefault,
      });
      await rm(seed.checkout, { recursive: true, force: true });
    }
  });

  it("runs a project summary in shared mode when the project policy names a git_worktree strategy", async () => {
    const seed = await seedProjectSummary({
      enabled: true,
      defaultMode: "isolated_workspace",
      allowIssueOverride: true,
      workspaceStrategy: { type: "git_worktree" },
    });
    const result = await generateAndInvoke(seed);
    await expectSummaryRunSucceeded(seed, result);
  });

  it("starts a fresh Git attempt in shared mode when a summary run is retried after a setup failure", async () => {
    const seed = await seedProjectSummary({
      enabled: true,
      defaultMode: "shared_workspace",
      allowIssueOverride: true,
    });
    const first = await generateAndInvoke(seed);
    // Record the first run as failed in setup, then drive the real Retry flow.
    await db.update(heartbeatRuns).set({ status: "failed", errorCode: "setup_failed" })
      .where(eq(heartbeatRuns.id, first.finished!.id));
    await db.update(issues).set({ status: "todo" }).where(eq(issues.id, first.issueId));
    const receipt = await requestTaskRetry({
      db,
      companyId: seed.companyId,
      issueId: first.issueId,
      actorId: "responsible-user",
      actorSource: "local_implicit",
      observedRunId: first.finished!.id,
      idempotencyKey: randomUUID(),
    });
    expect(receipt.accepted).toBe(true);
    const previousExperimental = await instanceSettingsService(db).getExperimental();
    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableIsolatedWorkspacesByDefault: true,
    });
    try {
      await heartbeat.resumeTaskRetry(seed.companyId, receipt.requestId!);
      await heartbeat.drainActiveRunExecutions();
    } finally {
      await instanceSettingsService(db).updateExperimental({
        enableIsolatedWorkspaces: previousExperimental.enableIsolatedWorkspaces,
        enableIsolatedWorkspacesByDefault: previousExperimental.enableIsolatedWorkspacesByDefault,
      });
    }
    // The disclosed limit: the retry does not keep the dedicated folder. It
    // starts a fresh attempt in a Git clone, while the card's recorded
    // workspace mode stays shared_workspace.
    const [issue] = await db.select().from(issues).where(eq(issues.id, first.issueId));
    expect(issue?.executionWorkspaceId).toBeTruthy();
    expect(issue?.executionWorkspaceId).not.toBe(first.boundWorkspaceId);
    expect(issue?.executionWorkspaceSettings).toMatchObject({ mode: "shared_workspace" });
    const [fresh] = await db.select().from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, issue!.executionWorkspaceId!));
    expect(fresh?.cwd).toBeTruthy();
    expect(fresh?.cwd).not.toBe(
      (await db.select().from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, first.boundWorkspaceId)).then((rows) => rows[0]))?.cwd,
    );
    expect(await cwdIsGitRepo(fresh!.cwd!)).toBe(true);
    const retryCalls = executeCalls.filter((call) =>
      (call as { runId?: string }).runId !== undefined
      && (call as { runId?: string }).runId !== first.finished!.id);
    expect(retryCalls.length).toBeGreaterThan(0);
    await rm(seed.checkout, { recursive: true, force: true });
    if (fresh?.cwd) await rm(path.dirname(fresh.cwd), { recursive: true, force: true });
  });

  it("runs a project summary in its dedicated folder when isolated + override-forbidden is set after generate", async () => {
    const seed = await seedProjectSummary({
      enabled: true,
      defaultMode: "shared_workspace",
      allowIssueOverride: true,
    });
    const result = await generateAndInvoke(seed, {
      enabled: true,
      defaultMode: "isolated_workspace",
      allowIssueOverride: false,
    });
    await expectSummaryRunSucceeded(seed, result);
  });
});
