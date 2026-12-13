import { randomUUID } from "node:crypto";
import { execSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  environments,
  executionWorkspaces,
  externalObjectMentions,
  externalObjects,
  heartbeatRuns,
  issues,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "../__tests__/helpers/embedded-postgres.js";
import { instanceSettingsService } from "./instance-settings.js";
import { issueService } from "./issues.js";
import { logger } from "../middleware/logger.js";
import {
  provisionIssueExecutionWorkspace,
  type ProvisionIssueExecutionWorkspaceResult,
} from "./execution-workspace-provisioning.js";
import { narrowToDelivered, publishApprovalStatus, resolveApprovalDecisionHead } from "./merge-arming.js";
import type { Environment, ProjectExecutionWorkspacePolicy } from "@paperclipai/shared";
import type { TrustPresetResolution } from "./trust-preset-resolver.js";
import type {
  ExecutionWorkspaceProvisioningIssueRef,
  ResolvedWorkspaceForRun,
} from "./execution-workspace-provisioning.js";
import {
  EFFECTIVE_RUN_CONFIG_FINGERPRINT_VERSION,
  EFFECTIVE_RUN_CONFIG_FINGERPRINT_ALGORITHM,
  EFFECTIVE_RUN_CONFIG_FINGERPRINT_CATEGORIES,
} from "./effective-run-config-fingerprints.js";
import type { EffectiveRunConfigFingerprint } from "./effective-run-config-fingerprints.js";
import {
  buildEffectiveRunSessionConfigMetadata,
  buildSessionWorkspaceConfigCategoryValue,
  projectExecutionWorkspaceForSessionCategory,
} from "./heartbeat.js";
import {
  executionWorkspaceBranchNamesAnyIssueIdentifier,
  executionWorkspaceBranchNamesDifferentIssue,
  inheritedExecutionWorkspaceBranchDeclined,
  inheritedExecutionWorkspaceBranchExempt,
} from "./execution-workspace-policy.js";
import { PROVISIONED_GIT_ADMIN_IDENTITY_KEY } from "./worktree-git-admin-identity.js";

type SessionConfigMetadata = Awaited<ReturnType<typeof buildEffectiveRunSessionConfigMetadata>>;

function buildTestSessionConfigMetadata(): SessionConfigMetadata {
  const dummyFingerprint = `v${EFFECTIVE_RUN_CONFIG_FINGERPRINT_VERSION}:${EFFECTIVE_RUN_CONFIG_FINGERPRINT_ALGORITHM}:0000000000000000000000000000000000000000000000000000000000000000`;
  const sessionCategories = [
    "adapter",
    "adapterConfig",
    "agentRuntimeConfig",
    "instructions",
    "issueOverrides",
    "workspaceConfig",
    "environment",
    "envBindings",
    "secrets",
    "runtimeSkills",
  ] as const;
  const categoryFingerprints = Object.fromEntries(
    sessionCategories.map((cat) => [cat, dummyFingerprint]),
  ) as Record<typeof sessionCategories[number], string>;
  const makeFingerprint = (category: "session" | "workspace" | "lease"): EffectiveRunConfigFingerprint => ({
    version: EFFECTIVE_RUN_CONFIG_FINGERPRINT_VERSION,
    category,
    algorithm: EFFECTIVE_RUN_CONFIG_FINGERPRINT_ALGORITHM,
    fingerprint: dummyFingerprint,
    canonicalJson: "{}",
  });
  return {
    version: EFFECTIVE_RUN_CONFIG_FINGERPRINT_VERSION,
    fingerprint: dummyFingerprint,
    categories: [...sessionCategories],
    categoryFingerprints,
    fingerprints: {
      version: EFFECTIVE_RUN_CONFIG_FINGERPRINT_VERSION,
      categories: [...EFFECTIVE_RUN_CONFIG_FINGERPRINT_CATEGORIES],
      sessionFingerprint: makeFingerprint("session"),
      workspaceFingerprint: makeFingerprint("workspace"),
      leaseFingerprint: makeFingerprint("lease"),
    },
  };
}

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping execution-workspace-provisioning tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

type Db = ReturnType<typeof createDb>;

function standardTrustResolution(): TrustPresetResolution {
  return {
    kind: "standard",
    preset: "standard",
    boundary: null,
    sourcePresets: {},
  };
}

// `git commit` refuses to run without an author, and a bare CI runner has no
// global identity configured — only developer machines do, which is why this
// only ever failed off-laptop. Pin the identity locally in the throwaway repo
// rather than inheriting whatever the host happens to have, matching the
// idiom in workspace-runtime.test.ts and the heartbeat-workspace-* suites.
function initTempGitRepo(cwd: string) {
  execSync("git init --initial-branch=paperclip-fixture-base", { cwd, stdio: "pipe" });
  execSync("git config user.email paperclip-test@example.com", { cwd, stdio: "pipe" });
  execSync("git config user.name 'Paperclip Test'", { cwd, stdio: "pipe" });
  execSync("git commit --allow-empty -m init", { cwd, stdio: "pipe" });
}

function buildResolvedWorkspace(overrides: Partial<ResolvedWorkspaceForRun> = {}): ResolvedWorkspaceForRun {
  return {
    cwd: "/tmp/project",
    source: "project_primary",
    projectId: "project-1",
    workspaceId: "workspace-1",
    repoUrl: null,
    repoRef: null,
    workspaceHints: [],
    warnings: [],
    baseCwdFallback: false,
    materializationFailures: [],
    additionalWorkspaces: [],
    referencedProjectFailures: [],
    ...overrides,
  };
}

describeEmbeddedPostgres("provisionIssueExecutionWorkspace", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: Db;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-provisioning-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(heartbeatRuns);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  it("provisions a fresh execution workspace for an issue with no existing workspace", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;
    const now = new Date("2026-07-07T00:00:00.000Z");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-provisioning-test-"));
    tempRoots.push(tempRoot);
    initTempGitRepo(tempRoot);


    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Provisioning test",
      status: "active",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "HEAD",
          branchTemplate: "{{issue.identifier}}",
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "ProvisioningAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
      },
      responsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Provisioning test issue",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "provisioningagent",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
      id: issueId,
      identifier: issueIdentifier,
      title: "Provisioning test issue",
      status: "in_progress",
      priority: "medium",
      workMode: "standard",
      description: null,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: null,
       executionWorkspacePreference: null,
     };

     const run = await db.query.heartbeatRuns.findFirst({
      where: eq(heartbeatRuns.id, runId),
    });
    expect(run).toBeDefined();

    const agent = await db.query.agents.findFirst({
      where: eq(agents.id, agentId),
    });
    expect(agent).toBeDefined();

    const result = await provisionIssueExecutionWorkspace({
      db,
      run: run!,
      agent: agent!,
      issueId,
      issueRef,
      runId,
      previousSessionParams: null,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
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
        defaultMode: "isolated_workspace",
        allowIssueOverride: true,
        workspaceStrategy: {
          type: "git_worktree",
          provisionCommand: "echo provision",
        },
      },
      issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
      executionProjectId: projectId,
      resolvedInstanceSettings: {
        experimental: {
          enableWorkspaceBranchReconcileForward: false,
          enableWorkspaceDirtyQuarantineRepair: false,
        },
      },
      mergedConfig: {},
      executionPolicy: { executionMode: "standard" },
      context: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      resolveWorkspace: async () =>
        buildResolvedWorkspace({
          cwd: tempRoot,
          source: "project_primary",
          projectId,
          workspaceId: projectWorkspaceId,
          repoUrl: null,
          repoRef: null,
        }),
      resolveSessionConfig: async (_input) => ({
        previousSessionParams: null,
        resetTaskSession: true,
        sessionResetReason: null,
        sessionConfigFreshness: {
          reset: true,
          reasons: ["initial"],
          changedCategories: [],
          nextFingerprint: null,
          storedFingerprint: null,
        },
        sessionConfigMetadata: buildTestSessionConfigMetadata(),
      }),
      runLifecycle: {
        onExecutionWorkspaceOccupied: async () => {
          throw new Error("should not be called for fresh provisioning");
        },
      },
    });

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    expect(result.executionWorkspace).toMatchObject({
      cwd: expect.any(String),
      source: expect.any(String),
      strategy: expect.any(String),
      warnings: expect.any(Array),
      created: expect.any(Boolean),
    });

    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.id).toEqual(expect.any(String));
    expect(result.persistedExecutionWorkspace!.status).toBe("active");
    expect(result.persistedExecutionWorkspace!.mode).toBe("isolated_workspace");
    expect(result.persistedExecutionWorkspace!.strategyType).toBe("git_worktree");
    expect(result.persistedExecutionWorkspace!.companyId).toBe(companyId);
    expect(result.persistedExecutionWorkspace!.projectId).toBe(projectId);
    expect(result.persistedExecutionWorkspace!.sourceIssueId).toBe(issueId);

    const persistedRows = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]!.status).toBe("active");
    const adminPath = await realpath(execSync("git rev-parse --absolute-git-dir", {
      cwd: result.executionWorkspace.cwd, encoding: "utf8",
    }).trim());
    const admin = await lstat(adminPath, { bigint: true });
    expect(persistedRows[0]!.metadata?.[PROVISIONED_GIT_ADMIN_IDENTITY_KEY]).toEqual({
      path: adminPath, device: admin.dev.toString(), inode: admin.ino.toString(),
    });

    const issueRows = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, issueId));
    expect(issueRows).toHaveLength(1);
    expect(issueRows[0]!.executionWorkspaceId).toBe(result.persistedExecutionWorkspace!.id);
  });

  interface PriorExecutionWorkspaceRow {
    owner: "self" | "unrelated" | "sourceless";
    branchName: string | null;
    repoUrl?: string;
    status?: string;
    mode?: string;
    metadata?: Record<string, unknown>;
    company?: "other";
  }

  async function provisionWithRecordedDeliveryBranch(
    recordedBranchFor: (issueIdentifier: string, ancestorIdentifier: string) => string,
    opts: {
      boundToDeadAncestorCarrier?: boolean;
      boundToSourcelessForeignRow?: boolean;
      reuseOwnBranchlessRow?: boolean;
      reuseAncestorBranchlessRow?: boolean;
      issueStatus?: string;
      withoutRecordedDelivery?: boolean;
      repoUrl?: string;
      projectDefaultRef?: string;
      priorRows?: PriorExecutionWorkspaceRow[];
      reuseNewestPriorRow?: boolean;
      checkoutBranch?: string;
      detachCheckout?: boolean;
      bareCheckoutBranch?: string;
      environmentDriver?: Environment["driver"];
    } = {},
  ) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;
    const now = new Date("2026-07-07T00:00:00.000Z");
    const ancestorIdentifier = `${issuePrefix}-2`;
    const RECORDED_BRANCH = recordedBranchFor(issueIdentifier, ancestorIdentifier);
    const ancestorIssueId = randomUUID();
    const carrierWorkspaceId = randomUUID();

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-provisioning-carry-"));
    tempRoots.push(tempRoot);
    if (opts.bareCheckoutBranch) {
      execSync(`git init -q --bare --initial-branch='${opts.bareCheckoutBranch}'`, { cwd: tempRoot, stdio: "pipe" });
    } else {
      initTempGitRepo(tempRoot);
    }
    if (opts.checkoutBranch) {
      execSync(`git checkout -q -b '${opts.checkoutBranch}'`, { cwd: tempRoot, stdio: "pipe" });
    }
    if (opts.detachCheckout) {
      execSync("git checkout -q --detach", { cwd: tempRoot, stdio: "pipe" });
    }

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Provisioning carry test",
      status: "active",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: { type: "project_primary" },
      },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      repoUrl: opts.repoUrl ?? null,
      ...(opts.projectDefaultRef ? { defaultRef: opts.projectDefaultRef } : {}),
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CarryAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
      },
      responsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    if (opts.boundToDeadAncestorCarrier) {
      await db.insert(issues).values({
        id: ancestorIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Dead ancestor carrier owner",
        status: "done",
        priority: "medium",
        issueNumber: 2,
        identifier: ancestorIdentifier,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(executionWorkspaces).values({
        id: carrierWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: ancestorIssueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: RECORDED_BRANCH,
        status: "active",
        cwd: tempRoot,
        branchName: RECORDED_BRANCH,
        providerType: "local_fs",
        providerRef: tempRoot,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (opts.reuseAncestorBranchlessRow) {
      await db.insert(issues).values({
        id: ancestorIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Live ancestor carrier owner",
        status: "in_review",
        priority: "medium",
        issueNumber: 2,
        identifier: ancestorIdentifier,
        createdAt: now,
        updatedAt: now,
      });
      await db.insert(executionWorkspaces).values({
        id: carrierWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: ancestorIssueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "reused-ancestor-workspace",
        status: "active",
        cwd: tempRoot,
        branchName: null,
        providerType: "local_fs",
        providerRef: tempRoot,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (opts.boundToSourcelessForeignRow || opts.reuseOwnBranchlessRow) {
      await db.insert(executionWorkspaces).values({
        id: carrierWorkspaceId,
        companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: null as never,
        mode: "isolated_workspace",
        strategyType: "project_primary",
        name: opts.reuseOwnBranchlessRow ? "reused-workspace" : RECORDED_BRANCH,
        status: "active",
        cwd: tempRoot,
        branchName: opts.reuseOwnBranchlessRow ? null : RECORDED_BRANCH,
        providerType: "local_fs",
        providerRef: tempRoot,
        createdAt: now,
        updatedAt: now,
      });
    }

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      ...(opts.boundToDeadAncestorCarrier || opts.reuseAncestorBranchlessRow ? { parentId: ancestorIssueId } : {}),
      title: "Provisioning carry test issue",
      status: opts.issueStatus ?? "in_review",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "carryagent",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceId:
        opts.boundToDeadAncestorCarrier || opts.boundToSourcelessForeignRow || opts.reuseOwnBranchlessRow || opts.reuseAncestorBranchlessRow
          ? carrierWorkspaceId
          : null,
      executionWorkspacePreference: opts.reuseOwnBranchlessRow || opts.reuseAncestorBranchlessRow ? "reuse_existing" : null,
      executionWorkspaceSettings: {
        mode: "isolated_workspace",
      },
      ...(opts.withoutRecordedDelivery
        ? {}
        : {
            executionState: {
              delivery: {
                repo: { owner: "TEA-Core", repo: "paperclip" },
                branch: RECORDED_BRANCH,
                headSha: "approved00000000000000000000000000000000001",
              },
            },
          }),
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const unrelatedIssueId = randomUUID();
    if (opts.priorRows?.some((row) => row.owner === "unrelated")) {
      await db.insert(issues).values({
        id: unrelatedIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Unrelated card",
        status: "in_review",
        priority: "medium",
        issueNumber: 3,
        identifier: `${issuePrefix}-3`,
        createdAt: now,
        updatedAt: now,
      });
    }
    const otherCompanyId = randomUUID();
    if (opts.priorRows?.some((row) => row.company === "other")) {
      await db.insert(companies).values({
        id: otherCompanyId,
        name: "Other",
        issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
    }
    for (const [index, row] of (opts.priorRows ?? []).entries()) {
      const createdAt = new Date(now.getTime() - (index + 1) * 60_000);
      await db.insert(executionWorkspaces).values({
        id: opts.reuseNewestPriorRow && index === 0 ? carrierWorkspaceId : randomUUID(),
        companyId: row.company === "other" ? otherCompanyId : companyId,
        projectId,
        projectWorkspaceId,
        sourceIssueId: row.owner === "self" ? issueId : row.owner === "unrelated" ? unrelatedIssueId : null,
        mode: row.mode ?? "shared_workspace",
        strategyType: "project_primary",
        name: row.branchName ?? "branchless",
        status: row.status ?? "active",
        cwd: tempRoot,
        repoUrl: row.repoUrl ?? opts.repoUrl ?? null,
        baseRef: "main",
        branchName: row.branchName,
        providerType: "local_fs",
        metadata: row.metadata ?? null,
        createdAt,
        updatedAt: createdAt,
      });
    }
    if (opts.reuseNewestPriorRow) {
      await db
        .update(issues)
        .set({ executionWorkspaceId: carrierWorkspaceId, executionWorkspacePreference: "reuse_existing" })
        .where(eq(issues.id, issueId));
    }

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
      id: issueId,
      identifier: issueIdentifier,
      title: "Provisioning carry test issue",
      status: opts.issueStatus ?? "in_review",
      priority: "medium",
      workMode: "standard",
      description: null,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId:
        opts.boundToDeadAncestorCarrier || opts.boundToSourcelessForeignRow || opts.reuseOwnBranchlessRow || opts.reuseAncestorBranchlessRow || opts.reuseNewestPriorRow
          ? carrierWorkspaceId
          : null,
      executionWorkspacePreference:
        opts.reuseOwnBranchlessRow || opts.reuseAncestorBranchlessRow || opts.reuseNewestPriorRow ? "reuse_existing" : null,
    };

    const run = await db.query.heartbeatRuns.findFirst({
      where: eq(heartbeatRuns.id, runId),
    });
    expect(run).toBeDefined();

    const agent = await db.query.agents.findFirst({
      where: eq(agents.id, agentId),
    });
    expect(agent).toBeDefined();

    const result = await provisionIssueExecutionWorkspace({
      db,
      run: run!,
      agent: agent!,
      issueId,
      issueRef,
      runId,
      previousSessionParams: null,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
      trustPreset: standardTrustResolution(),
      isolatedWorkspacesEnabled: true,
      selectedEnvironmentId: null,
      selectedEnvironmentForConfig: opts.environmentDriver
        ? { ...localEnvironment, driver: opts.environmentDriver }
        : null,
      localEnvironment,
      environmentSelectionSource: "local",
      configSnapshot: null,
      secretManifest: [],
      projectExecutionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        allowIssueOverride: true,
        workspaceStrategy: {
          type: "project_primary",
        },
      },
      issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
      executionProjectId: projectId,
      resolvedInstanceSettings: {
        experimental: {
          enableWorkspaceBranchReconcileForward: false,
          enableWorkspaceDirtyQuarantineRepair: false,
        },
      },
      mergedConfig: {},
      executionPolicy: { executionMode: "standard" },
      context: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      resolveWorkspace: async () =>
        buildResolvedWorkspace({
          cwd: tempRoot,
          source: "project_primary",
          projectId,
          workspaceId: projectWorkspaceId,
          repoUrl: opts.repoUrl ?? null,
          repoRef: null,
        }),
      resolveSessionConfig: async (_input) => ({
        previousSessionParams: null,
        resetTaskSession: true,
        sessionResetReason: null,
        sessionConfigFreshness: {
          reset: true,
          reasons: ["initial"],
          changedCategories: [],
          nextFingerprint: null,
          storedFingerprint: null,
        },
        sessionConfigMetadata: buildTestSessionConfigMetadata(),
      }),
      runLifecycle: {
        onExecutionWorkspaceOccupied: async () => {
          throw new Error("should not be called for fresh provisioning");
        },
      },
    });

    return { result, recordedBranch: RECORDED_BRANCH, carrierWorkspaceId, issueId, issueIdentifier, companyId };
  }

  it("carries the recorded delivery branch onto a fresh project_primary workspace", async () => {
    const { result, recordedBranch } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-delivered`,
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.branchName).toBe(recordedBranch);

    const persistedRows = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]!.branchName).toBe(recordedBranch);
  });

  it.each(["100%", "fix-50%-cpu"])(
    "carries a recorded delivery branch with a lone percent sign (%s) onto a fresh workspace",
    async (suffix) => {
      const { result, recordedBranch } = await provisionWithRecordedDeliveryBranch(
        (issueIdentifier) => `${issueIdentifier}-${suffix}`,
      );

      expect(result.kind).toBe("provisioned");
      if (result.kind !== "provisioned") return;
      expect(result.persistedExecutionWorkspace!.branchName).toBe(recordedBranch);
    },
  );

  it("does not carry a percent-encoded traversal recorded delivery branch onto a fresh workspace", async () => {
    const { result } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-%2F..`,
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();
  });

  it("does not carry a git-invalid recorded delivery branch onto a fresh workspace", async () => {
    const { result } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-../x`,
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();
  });

  it("does not carry the recorded delivery branch onto a fresh row once the card left in_review (bounced redo wake)", async () => {
    const { result, recordedBranch } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-delivered`,
      { issueStatus: "in_progress" },
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.branchName).not.toBe(recordedBranch);
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();

    const persistedRows = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]!.branchName).toBeNull();
  });

  it("does not carry the recorded delivery branch onto a restored ancestor-owned shared row", async () => {
    const { result, carrierWorkspaceId } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-delivered`,
      { reuseAncestorBranchlessRow: true },
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace!.id).toBe(carrierWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();

    const [row] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, carrierWorkspaceId));
    expect(row!.branchName).toBeNull();
  });

  it("carries the recorded delivery branch onto a restored branchless row while the card is in_review", async () => {
    const { result, recordedBranch, carrierWorkspaceId } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-delivered`,
      { reuseOwnBranchlessRow: true },
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace!.id).toBe(carrierWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBe(recordedBranch);
  });

  it("does not carry the recorded delivery branch onto a restored branchless row once the card left in_review", async () => {
    const { result, carrierWorkspaceId } = await provisionWithRecordedDeliveryBranch(
      (issueIdentifier) => `${issueIdentifier}-delivered`,
      { reuseOwnBranchlessRow: true, issueStatus: "in_progress" },
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace!.id).toBe(carrierWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();

    const [row] = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, carrierWorkspaceId));
    expect(row!.branchName).toBeNull();
  });

  it("does not carry a foreign branch name even when the bound sourceless row carries it", async () => {
    const { result } = await provisionWithRecordedDeliveryBranch(() => "SUP-9999-foreign", {
      boundToSourcelessForeignRow: true,
    });

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.branchName).not.toBe("SUP-9999-foreign");
    expect(result.persistedExecutionWorkspace!.branchName).toBeNull();
  });

  it("does not carry a recorded delivery branch that belongs to an unrelated card", async () => {
    const { result } = await provisionWithRecordedDeliveryBranch(() => "OTHERCARD-9-delivered");

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.branchName).not.toBe("OTHERCARD-9-delivered");

    const persistedRows = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
    expect(persistedRows).toHaveLength(1);
    expect(persistedRows[0]!.branchName).not.toBe("OTHERCARD-9-delivered");
  });

  it("does not carry a dead ancestor's carrier branch onto a fresh row for a child bound to that carrier", async () => {
    const { result, recordedBranch, carrierWorkspaceId, issueId } = await provisionWithRecordedDeliveryBranch(
      (_issueIdentifier, ancestorIdentifier) => `${ancestorIdentifier}-carrier`,
      { boundToDeadAncestorCarrier: true },
    );

    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;
    expect(result.persistedExecutionWorkspace).not.toBeNull();
    expect(result.persistedExecutionWorkspace!.branchName).not.toBe(recordedBranch);

    const carrierRows = await db
      .select()
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, carrierWorkspaceId));
    expect(carrierRows).toHaveLength(1);
    expect(carrierRows[0]!.branchName).toBe(recordedBranch);

    const childWorkspaceRows = await db
      .select({ branchName: executionWorkspaces.branchName })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.sourceIssueId, issueId));
    expect(childWorkspaceRows.every((row) => row.branchName !== recordedBranch)).toBe(true);
  });

  describe("the delivery branch recorded on the card's own earlier row is not carried", () => {
    const AGENT_TOOLS_REPO_URL = "https://github.com/TEA-Core/paperclip-agent-tools";
    const DELIVERY_BRANCH = "fm/registry-grokbot-qae";
    const GENERIC_REASON =
      "delivery_identity_unresolved: no delivery branch recorded on this card's execution workspace; refusing to stamp a PR this card cannot be proven to have delivered (ADR-091 D4, fail closed)";

    interface PriorRowsProvisionOptions {
      issueStatus?: string;
      projectDefaultRef?: string;
      checkoutBranch?: string;
      detachCheckout?: boolean;
      bareCheckoutBranch?: string;
      reuseNewestPriorRow?: boolean;
      environmentDriver?: Environment["driver"];
    }

    function provisionAfterPriorRows(priorRows: PriorExecutionWorkspaceRow[], opts: PriorRowsProvisionOptions = {}) {
      return provisionWithRecordedDeliveryBranch(() => "unused", {
        ...opts,
        checkoutBranch:
          opts.detachCheckout || opts.bareCheckoutBranch ? undefined : (opts.checkoutBranch ?? DELIVERY_BRANCH),
        withoutRecordedDelivery: true,
        repoUrl: AGENT_TOOLS_REPO_URL,
        priorRows,
      });
    }

    function pr727(headRefName: string) {
      return {
        number: 727,
        owner: "TEA-Core",
        repo: "paperclip-agent-tools",
        headRefName,
        displayName: "TEA-Core/paperclip-agent-tools#727",
      };
    }

    async function persistedBranch(result: ProvisionIssueExecutionWorkspaceResult) {
      expect(result.kind).toBe("provisioned");
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      const [row] = await db
        .select({ branchName: executionWorkspaces.branchName })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
      expect(result.persistedExecutionWorkspace!.branchName).toBe(row!.branchName);
      return row!.branchName;
    }

    async function persistedNote(result: ProvisionIssueExecutionWorkspaceResult) {
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      const [row] = await db
        .select({ metadata: executionWorkspaces.metadata })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
      return row!.metadata?.deliveryBranchCarryRefusal;
    }

    async function expectNotCarried(provisioned: {
      result: ProvisionIssueExecutionWorkspaceResult;
      companyId: string;
      issueId: string;
    }) {
      expect(await persistedBranch(provisioned.result)).toBeNull();
      const narrowed = await narrowToDelivered(db, provisioned.companyId, provisioned.issueId, [pr727(DELIVERY_BRANCH)]);
      expect(narrowed).toMatchObject({ outcome: "identity-unresolved", branch: null });
      return narrowed;
    }

    async function mentionPullRequest(companyId: string, issueId: string, data: Record<string, unknown>) {
      const [pullRequest] = await db
        .insert(externalObjects)
        .values({
          companyId,
          providerKey: "github",
          objectType: "pull_request",
          externalId: "TEA-Core/paperclip-agent-tools#pull/727",
          data,
        })
        .returning();
      await db.insert(externalObjectMentions).values({
        companyId,
        sourceIssueId: issueId,
        sourceKind: "comment",
        objectId: pullRequest!.id,
        objectType: "pull_request",
        providerKey: "github",
      });
    }

    function failDiagnosticRead(field: "baseRef" | "metadata", failure: Error) {
      const select = db.select.bind(db);
      return vi.spyOn(db, "select").mockImplementation(((selection?: Record<string, unknown>) => {
        if (
          selection?.[field] === executionWorkspaces[field] &&
          (field !== "metadata" || Object.keys(selection).length === 1)
        ) {
          throw failure;
        }
        return select(selection as never);
      }) as typeof db.select);
    }

    it("keeps provisioning branchless and bound when the diagnostic read throws", async () => {
      const failure = new Error("injected prior-row diagnostic read failure");
      const read = failDiagnosticRead("baseRef", failure);
      const warn = vi.spyOn(logger, "warn");
      try {
        const provisioned = await provisionAfterPriorRows([{ owner: "self", branchName: DELIVERY_BRANCH }]);
        read.mockRestore();

        await expectNotCarried(provisioned);
        expect(await persistedNote(provisioned.result)).toBeUndefined();
        if (provisioned.result.kind !== "provisioned") throw new Error("not provisioned");
        const [issue] = await db.select({ executionWorkspaceId: issues.executionWorkspaceId })
          .from(issues).where(eq(issues.id, provisioned.issueId));
        expect(issue!.executionWorkspaceId).toBe(provisioned.result.persistedExecutionWorkspace!.id);
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ issueId: provisioned.issueId, error: failure }),
          "Could not read prior delivery branch for refusal guidance",
        );
      } finally {
        read.mockRestore();
        warn.mockRestore();
      }
    });

    it.each([
      ["an open linked PR", { state: "open" }],
      ["no linked PR", undefined],
    ])("keeps refusal outcomes when the diagnostic read throws with %s", async (_label, mention) => {
      const { issueId, issueIdentifier, companyId } = await provisionAfterPriorRows([
        { owner: "self", branchName: DELIVERY_BRANCH },
      ]);
      if (mention) await mentionPullRequest(companyId, issueId, mention);
      const failure = new Error("injected refusal-note diagnostic read failure");
      const read = failDiagnosticRead("metadata", failure);
      const warn = vi.spyOn(logger, "warn");
      try {
        const decision = await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false);
        expect(decision).toMatchObject({
          kind: "unresolvable",
          reason: mention ? GENERIC_REASON : expect.stringMatching(/^no-pr: /),
        });
        if (mention) {
          const published = await publishApprovalStatus(db, companyId, issueId, issueIdentifier, {
            enforceDeliveryIdentity: true,
          });
          expect(published).toMatchObject({
            kind: "skipped",
            message: `status:skipped:${GENERIC_REASON}`,
          });
        }
        expect(warn).toHaveBeenCalledWith(
          expect.objectContaining({ companyId, issueId, error: failure }),
          "Could not read delivery branch refusal guidance",
        );
      } finally {
        read.mockRestore();
        warn.mockRestore();
      }
    });

    it("does not carry the branch from the card's newest own row even with the checkout on it, and notes it", async () => {
      const provisioned = await provisionAfterPriorRows([
        { owner: "self", branchName: DELIVERY_BRANCH },
        { owner: "self", branchName: "fm/older-attempt" },
      ]);

      const narrowed = await expectNotCarried(provisioned);
      expect(await persistedNote(provisioned.result)).toMatchObject({
        recordedBranch: DELIVERY_BRANCH,
        checkoutBranch: DELIVERY_BRANCH,
        at: expect.any(String),
      });
      expect(narrowed).toMatchObject({ carryRefusalNote: expect.stringContaining(`'${DELIVERY_BRANCH}'`) });
    });

    const noNoteCases: Array<[string, PriorExecutionWorkspaceRow[], PriorRowsProvisionOptions]> = [
      ["no own row recorded a branch", [] as PriorExecutionWorkspaceRow[], {}],
      ["only another card's row records it", [{ owner: "unrelated", branchName: DELIVERY_BRANCH }] as PriorExecutionWorkspaceRow[], {}],
      [
        "the own row is for a different repository",
        [{ owner: "self", branchName: DELIVERY_BRANCH, repoUrl: "https://github.com/TEA-Core/paperclip" }] as PriorExecutionWorkspaceRow[],
        {},
      ],
      ["the own row is in another company", [{ owner: "self", branchName: DELIVERY_BRANCH, company: "other" }] as PriorExecutionWorkspaceRow[], {}],
      ["the own row is archived", [{ owner: "self", branchName: DELIVERY_BRANCH, status: "archived" }] as PriorExecutionWorkspaceRow[], {}],
      ["the card left in_review", [{ owner: "self", branchName: DELIVERY_BRANCH }] as PriorExecutionWorkspaceRow[], { issueStatus: "in_progress" }],
      ["the checkout is remote", [{ owner: "self", branchName: DELIVERY_BRANCH }], { environmentDriver: "ssh" }],
      [
        "a newer own row is branchless",
        [{ owner: "self", branchName: null }, { owner: "self", branchName: DELIVERY_BRANCH }] as PriorExecutionWorkspaceRow[],
        {},
      ],
      [
        "the newest branched own row is refused (no fallback to an older row)",
        [
          { owner: "self", branchName: DELIVERY_BRANCH, mode: "project_primary" },
          { owner: "self", branchName: DELIVERY_BRANCH },
        ] as PriorExecutionWorkspaceRow[],
        {},
      ],
      ["the own row has mode project_primary", [{ owner: "self", branchName: DELIVERY_BRANCH, mode: "project_primary" }] as PriorExecutionWorkspaceRow[], {}],
      ["the own row has an unknown mode", [{ owner: "self", branchName: DELIVERY_BRANCH, mode: "legacy_mode" }] as PriorExecutionWorkspaceRow[], {}],
      ["the own row records a full ref", [{ owner: "self", branchName: `refs/heads/${DELIVERY_BRANCH}` }] as PriorExecutionWorkspaceRow[], {}],
      ["the branch is fold-sync", [{ owner: "self", branchName: "fold-sync/2026.11" }] as PriorExecutionWorkspaceRow[], { checkoutBranch: "fold-sync/2026.11" }],
      [
        "the branch is the project's default branch",
        [{ owner: "self", branchName: "develop" }] as PriorExecutionWorkspaceRow[],
        { checkoutBranch: "develop", projectDefaultRef: "develop" },
      ],
      ["the branch name is refused by the validator", [{ owner: "self", branchName: "fix-%2e%2e" }] as PriorExecutionWorkspaceRow[], { checkoutBranch: "fix-%2e%2e" }],
      ...(
        [
          ["another card's row", "unrelated", DELIVERY_BRANCH],
          ["another card's row in a different letter case", "unrelated", DELIVERY_BRANCH.toUpperCase()],
          ["another card's row as a full ref", "unrelated", `refs/heads/${DELIVERY_BRANCH}`],
          ["a sourceless row", "sourceless", DELIVERY_BRANCH],
        ] as const
      ).map(([label, owner, foreignBranch]): [string, PriorExecutionWorkspaceRow[], PriorRowsProvisionOptions] => [
        `${label} also records the branch`,
        [
          { owner: "self", branchName: DELIVERY_BRANCH },
          { owner, branchName: foreignBranch, status: "archived" },
        ],
        {},
      ]),
    ];
    it.each(noNoteCases)("saves no note and stays unresolved when %s", async (_label, priorRows, opts) => {
      const warn = vi.spyOn(logger, "warn");
      try {
        const provisioned = await provisionAfterPriorRows(priorRows, opts);

        await expectNotCarried(provisioned);
        expect(await persistedNote(provisioned.result)).toBeUndefined();
        expect(warn).not.toHaveBeenCalledWith(
          expect.anything(),
          "Could not read prior delivery branch for refusal guidance",
        );
      } finally {
        warn.mockRestore();
      }
    });

    it.each(["isolated_workspace", "operator_branch", "adapter_managed", "cloud_sandbox"])(
      "notes an earlier own row with mode %s without granting a delivery branch",
      async (mode) => {
        const provisioned = await provisionAfterPriorRows([{ owner: "self", branchName: DELIVERY_BRANCH, mode }]);
        const narrowed = await expectNotCarried(provisioned);
        expect(narrowed).toMatchObject({ carryRefusalNote: expect.stringContaining(DELIVERY_BRANCH) });
      },
    );

    it.each([
      ["another company records the same branch", { owner: "unrelated", branchName: DELIVERY_BRANCH, company: "other" }],
      ["another card records a different branch", { owner: "unrelated", branchName: "fm/other-card-work" }],
    ] as const)("still notes the card's own branch when %s (negative control)", async (_label, otherRow) => {
      const provisioned = await provisionAfterPriorRows([{ owner: "self", branchName: DELIVERY_BRANCH }, { ...otherRow }]);

      await expectNotCarried(provisioned);
      expect(await persistedNote(provisioned.result)).toMatchObject({ recordedBranch: DELIVERY_BRANCH });
    });

    it("does not add a note when a recorded delivery already supplies the branch", async () => {
      const { result, recordedBranch } = await provisionWithRecordedDeliveryBranch(
        (identifier) => `${identifier}-delivered`,
        { priorRows: [{ owner: "self", branchName: DELIVERY_BRANCH }], repoUrl: AGENT_TOOLS_REPO_URL },
      );
      expect(await persistedBranch(result)).toBe(recordedBranch);
      expect(await persistedNote(result)).toBeUndefined();
    });

    it("does not add an own-row note to a restored ancestor workspace", async () => {
      const { result, carrierWorkspaceId } = await provisionWithRecordedDeliveryBranch(() => "unused", {
        withoutRecordedDelivery: true,
        reuseAncestorBranchlessRow: true,
        priorRows: [{ owner: "self", branchName: DELIVERY_BRANCH }],
        repoUrl: AGENT_TOOLS_REPO_URL,
      });
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      expect(result.persistedExecutionWorkspace!.id).toBe(carrierWorkspaceId);
      expect(await persistedNote(result)).toBeUndefined();
    });

    it.each([
      [
        "on a different branch",
        { checkoutBranch: "fm/something-else" },
        "was observed on 'fm/something-else' during re-provisioning",
      ],
      ["on the recorded branch", {}, `was observed on '${DELIVERY_BRANCH}' during re-provisioning`],
      ["detached", { detachCheckout: true }, "was observed as detached, bare or unreadable during re-provisioning"],
      ["bare", { bareCheckoutBranch: DELIVERY_BRANCH }, "was observed as detached, bare or unreadable during re-provisioning"],
    ])("explains the final-approve and publish refusals when the checkout is %s", async (_label, opts, checkoutState) => {
      const { issueId, issueIdentifier, companyId } = await provisionAfterPriorRows(
        [{ owner: "self", branchName: DELIVERY_BRANCH }],
        opts,
      );
      await mentionPullRequest(companyId, issueId, { state: "open" });

      const decision = await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false);
      const published = await publishApprovalStatus(db, companyId, issueId, issueIdentifier, {
        enforceDeliveryIdentity: true,
      });

      if (decision.kind !== "unresolvable") throw new Error("resolved");
      expect(decision.reason).toMatch(/^delivery_identity_unresolved: /);
      expect(published.kind).toBe("skipped");
      expect(published.message).toMatch(/^status:skipped:delivery_identity_unresolved: /);
      for (const text of [decision.reason, published.message]) {
        expect(text).toContain(`'${DELIVERY_BRANCH}'`);
        expect(text).toContain(checkoutState);
        expect(text).toContain(`record '${DELIVERY_BRANCH}' on the card's current execution workspace row`);
        expect(text).toContain("without a further reviewer wake");
      }
    });

    it.each([
      ["no linked PR", undefined, "no-pr: "],
      ["only a draft linked PR", { state: "open", draft: true }, "head_draft: "],
    ])("leaves the verdict of a card with a note and %s unchanged", async (_label, mention, prefix) => {
      const { result, issueId, issueIdentifier, companyId } = await provisionAfterPriorRows([
        { owner: "self", branchName: DELIVERY_BRANCH },
      ]);
      expect(await persistedNote(result)).toBeDefined();
      if (mention) await mentionPullRequest(companyId, issueId, mention);

      const decision = await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false);

      if (decision.kind !== "unresolvable") throw new Error("resolved");
      expect(decision.reason.startsWith(prefix)).toBe(true);
    });

    it("keeps the existing refusal text for a branchless row with no note", async () => {
      const warn = vi.spyOn(logger, "warn");
      try {
        const { result, issueId, issueIdentifier, companyId } = await provisionAfterPriorRows([]);
        expect(await persistedNote(result)).toBeUndefined();
        await mentionPullRequest(companyId, issueId, { state: "open" });

        const decision = await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false);

        expect(decision).toMatchObject({ kind: "unresolvable", reason: GENERIC_REASON });
        expect(warn).not.toHaveBeenCalledWith(
          expect.anything(),
          "Could not read delivery branch refusal guidance",
        );
      } finally {
        warn.mockRestore();
      }
    });

    it.each([
      ["a newline in the recorded branch", { recordedBranch: `${DELIVERY_BRANCH}\ninjected`, checkoutBranch: null }],
      ["a path-like checkout branch", { recordedBranch: DELIVERY_BRANCH, checkoutBranch: "/home/user/.ssh/id_ed25519" }],
      ["a newline in the checkout branch", { recordedBranch: DELIVERY_BRANCH, checkoutBranch: "main\nforged" }],
      ["a recorded branch no own row records", { recordedBranch: "fm/never-recorded", checkoutBranch: null }],
      ["a full ref in the recorded branch", { recordedBranch: `refs/heads/${DELIVERY_BRANCH}`, checkoutBranch: null }],
      ["a full ref in the checkout branch", { recordedBranch: DELIVERY_BRANCH, checkoutBranch: "refs/heads/main" }],
      ["an oversized recorded branch", { recordedBranch: "x".repeat(256), checkoutBranch: null }],
      ["an oversized checkout branch", { recordedBranch: DELIVERY_BRANCH, checkoutBranch: "x".repeat(256) }],
      ["an empty checkout branch", { recordedBranch: DELIVERY_BRANCH, checkoutBranch: "" }],
    ])("does not echo a forged note with %s", async (_label, forgedNote) => {
      const { result, issueId, issueIdentifier, companyId } = await provisionAfterPriorRows([]);
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      await db.insert(executionWorkspaces).values({
        companyId,
        projectId: result.persistedExecutionWorkspace!.projectId!,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        name: "older-own-row",
        status: "active",
        branchName: forgedNote.recordedBranch === "fm/never-recorded" ? DELIVERY_BRANCH : forgedNote.recordedBranch,
        providerType: "local_fs",
        createdAt: new Date("2026-01-01T00:00:00.000Z"),
      });
      await db
        .update(executionWorkspaces)
        .set({ metadata: { deliveryBranchCarryRefusal: forgedNote } })
        .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
      await mentionPullRequest(companyId, issueId, { state: "open" });

      const decision = await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false);

      expect(decision).toMatchObject({ kind: "unresolvable", reason: GENERIC_REASON });
    });

    it.each([
      ["another issue", { owner: "unrelated" }],
      ["another company", { owner: "self", company: "other" }],
    ] as const)("does not echo a note whose branch evidence belongs to %s", async (_label, evidence) => {
      const { result, companyId, issueId, issueIdentifier } = await provisionAfterPriorRows([
        { ...evidence, branchName: DELIVERY_BRANCH },
      ]);
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      await db.update(executionWorkspaces)
        .set({ metadata: { deliveryBranchCarryRefusal: { recordedBranch: DELIVERY_BRANCH, checkoutBranch: null } } })
        .where(eq(executionWorkspaces.id, result.persistedExecutionWorkspace!.id));
      await mentionPullRequest(companyId, issueId, { state: "open" });

      expect(await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false))
        .toMatchObject({ kind: "unresolvable", reason: GENERIC_REASON });
    });

    it("does not read a note from a bound workspace in another company", async () => {
      const { result, companyId, issueId, issueIdentifier } = await provisionAfterPriorRows([
        { owner: "self", branchName: DELIVERY_BRANCH },
        { owner: "self", branchName: "fm/other-company", company: "other" },
      ]);
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      const [foreignRow] = await db.select().from(executionWorkspaces)
        .where(eq(executionWorkspaces.branchName, "fm/other-company"));
      await db.update(executionWorkspaces)
        .set({ metadata: { deliveryBranchCarryRefusal: { recordedBranch: DELIVERY_BRANCH, checkoutBranch: null } } })
        .where(eq(executionWorkspaces.id, foreignRow!.id));
      await db.update(issues).set({ executionWorkspaceId: foreignRow!.id }).where(eq(issues.id, issueId));
      await db.update(executionWorkspaces).set({ branchName: null }).where(eq(executionWorkspaces.id, foreignRow!.id));
      await mentionPullRequest(companyId, issueId, { state: "open" });

      expect(await resolveApprovalDecisionHead(db, companyId, issueId, issueIdentifier, false))
        .toMatchObject({ kind: "unresolvable", reason: GENERIC_REASON });
    });

    it("treats a restored branchless newest row as authoritative and drops its stale note", async () => {
      const { result, carrierWorkspaceId } = await provisionAfterPriorRows(
        [
          {
            owner: "self",
            branchName: null,
            metadata: {
              deliveryBranchCarryRefusal: { recordedBranch: DELIVERY_BRANCH, checkoutBranch: null },
            },
          },
          { owner: "self", branchName: DELIVERY_BRANCH },
        ],
        { reuseNewestPriorRow: true },
      );

      expect(await persistedBranch(result)).toBeNull();
      if (result.kind !== "provisioned") throw new Error("not provisioned");
      expect(result.persistedExecutionWorkspace!.id).toBe(carrierWorkspaceId);
      expect(await persistedNote(result)).toBeUndefined();
    });
  });

  it("returns a deferred result when the workspace is occupied by another run", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;
    const otherRunId = randomUUID();
    const otherIssueId = randomUUID();
    const otherIssueIdentifier = `${issuePrefix}-2`;
    const executionWorkspaceId = randomUUID();
    const now = new Date("2026-07-07T00:00:00.000Z");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-provisioning-deferred-"));
    tempRoots.push(tempRoot);
    initTempGitRepo(tempRoot);


    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Deferred test",
      status: "active",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "HEAD",
          branchTemplate: "{{issue.identifier}}",
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "DeferredAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: null as never,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: "master",
      status: "active",
      cwd: tempRoot,
      repoUrl: null,
      baseRef: "HEAD",
      branchName: "master",
      providerType: "git_worktree",
      providerRef: tempRoot,
      lastUsedAt: now,
      openedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {
        issueId,
        taskId: issueId,
        wakeReason: "issue_assigned",
      },
      responsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: otherRunId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: {
        issueId: otherIssueId,
        taskId: otherIssueId,
        wakeReason: "issue_assigned",
      },
      responsibleUserId: "responsible-user",
      createdAt: new Date(now.getTime() - 1000),
      updatedAt: new Date(now.getTime() - 1000),
    });

    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Deferred test issue",
        status: "in_progress",
        workMode: "standard",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: runId,
        executionRunId: runId,
        executionAgentNameKey: "deferredagent",
        executionLockedAt: now,
        responsibleUserId: "responsible-user",
        issueNumber: 1,
        identifier: issueIdentifier,
        executionWorkspaceId: executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
        },
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: otherIssueId,
        companyId,
        projectId,
        projectWorkspaceId,
        title: "Other issue (occupying workspace)",
        status: "in_progress",
        workMode: "standard",
        priority: "medium",
        assigneeAgentId: agentId,
        checkoutRunId: otherRunId,
        executionRunId: otherRunId,
        executionAgentNameKey: "deferredagent",
        executionLockedAt: now,
        responsibleUserId: "responsible-user",
        issueNumber: 2,
        identifier: otherIssueIdentifier,
        executionWorkspaceId: executionWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: {
          mode: "isolated_workspace",
        },
        startedAt: now,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
      id: issueId,
      identifier: issueIdentifier,
      title: "Deferred test issue",
      status: "in_progress",
      priority: "medium",
      workMode: "standard",
      description: null,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: executionWorkspaceId,
       executionWorkspacePreference: "reuse_existing",
     };

     const run = await db.query.heartbeatRuns.findFirst({
      where: eq(heartbeatRuns.id, runId),
    });
    expect(run).toBeDefined();

    const agent = await db.query.agents.findFirst({
      where: eq(agents.id, agentId),
    });
    expect(agent).toBeDefined();

    let lifecycleCalled = false;
    const result = await provisionIssueExecutionWorkspace({
      db,
      run: run!,
      agent: agent!,
      issueId,
      issueRef,
      runId,
      previousSessionParams: null,
      effectiveExecutionWorkspaceMode: "isolated_workspace",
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
        defaultMode: "isolated_workspace",
        allowIssueOverride: true,
        workspaceStrategy: {
          type: "git_worktree",
          provisionCommand: "echo provision",
        },
      },
      issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
      executionProjectId: projectId,
      resolvedInstanceSettings: {
        experimental: {
          enableWorkspaceBranchReconcileForward: false,
          enableWorkspaceDirtyQuarantineRepair: false,
        },
      },
      mergedConfig: {},
      executionPolicy: { executionMode: "standard" },
      context: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
      resolveWorkspace: async () =>
        buildResolvedWorkspace({
          cwd: tempRoot,
          source: "project_primary",
          projectId,
          workspaceId: projectWorkspaceId,
          repoUrl: null,
          repoRef: null,
        }),
      resolveSessionConfig: async (_input) => ({
        previousSessionParams: null,
        resetTaskSession: true,
        sessionResetReason: null,
        sessionConfigFreshness: {
          reset: true,
          reasons: ["initial"],
          changedCategories: [],
          nextFingerprint: null,
          storedFingerprint: null,
        },
        sessionConfigMetadata: buildTestSessionConfigMetadata(),
      }),
      runLifecycle: {
        onExecutionWorkspaceOccupied: async () => {
          lifecycleCalled = true;
        },
      },
    });

    expect(result.kind).toBe("deferred");
    expect(lifecycleCalled).toBe(true);
  });

  // SUP-13585 acceptance 2 / SUP-13733: the session's `workspaceConfig` subcategory must be
  // computed from the POST-attach state (attached issue fields + the persisted workspace
  // row), not from the pre-decision snapshot. Only then does what run N stores equal what
  // run N+1 computes, so the session evaluator stops resetting every time the
  // attach/persist decision itself changed the fields being hashed.
  it("keeps the session workspaceConfig subcategory stable across consecutive runs that reuse the same workspace row", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const issueIdentifier = `${issuePrefix}-1`;
    const now = new Date("2026-07-07T00:00:00.000Z");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-provisioning-session-stability-"));
    tempRoots.push(tempRoot);
    initTempGitRepo(tempRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    const projectPolicy = {
      enabled: true,
      defaultMode: "isolated_workspace",
      allowIssueOverride: true,
      workspaceStrategy: {
        type: "git_worktree",
        provisionCommand: "echo provision",
      },
    } satisfies ProjectExecutionWorkspacePolicy;

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Session stability test",
      status: "active",
      executionWorkspacePolicy: projectPolicy,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SessionStabilityAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Session stability test issue",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: issueIdentifier,
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: { mode: "isolated_workspace" },
      createdAt: now,
      updatedAt: now,
    });

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    };

    const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });

    // Captured at the start of each run (before provisioning mutates the issue row); the
    // post-attach computation below mirrors heartbeat.ts' resolveSessionConfig exactly:
    // pre-attach issue state + postAttachIssuePatch + the post-persist workspace row —
    // i.e. the state the NEXT run will read from the database.
    let preAttachIssueState: {
      projectWorkspaceId: string | null;
      executionWorkspacePreference: string | null;
      executionWorkspaceSettings: Record<string, unknown> | null;
    } | null = null;

    async function provisionOnce(runId: string) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
        responsibleUserId: "responsible-user",
        createdAt: now,
        updatedAt: now,
      });
      const run = await db.query.heartbeatRuns.findFirst({ where: eq(heartbeatRuns.id, runId) });
      const preAttachRow = await db
        .select({
          projectWorkspaceId: issues.projectWorkspaceId,
          executionWorkspaceId: issues.executionWorkspaceId,
          executionWorkspacePreference: issues.executionWorkspacePreference,
          executionWorkspaceSettings: issues.executionWorkspaceSettings,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]!);
      preAttachIssueState = {
        projectWorkspaceId: preAttachRow.projectWorkspaceId,
        executionWorkspacePreference: preAttachRow.executionWorkspacePreference,
        executionWorkspaceSettings: preAttachRow.executionWorkspaceSettings,
      };
      const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
        id: issueId,
        identifier: issueIdentifier,
        title: "Session stability test issue",
        status: "in_progress",
        priority: "medium",
        workMode: "standard",
        description: null,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: preAttachRow.executionWorkspaceId,
        executionWorkspacePreference: preAttachRow.executionWorkspacePreference,
      };
      return provisionIssueExecutionWorkspace({
        db,
        run: run!,
        agent: agent!,
        issueId,
        issueRef,
        runId,
        previousSessionParams: null,
        effectiveExecutionWorkspaceMode: "isolated_workspace",
        trustPreset: standardTrustResolution(),
        isolatedWorkspacesEnabled: true,
        selectedEnvironmentId: null,
        selectedEnvironmentForConfig: null,
        localEnvironment,
        environmentSelectionSource: "local",
        configSnapshot: null,
        secretManifest: [],
        projectExecutionWorkspacePolicy: projectPolicy,
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
        executionProjectId: projectId,
        resolvedInstanceSettings: {
          experimental: {
            enableWorkspaceBranchReconcileForward: false,
            enableWorkspaceDirtyQuarantineRepair: false,
          },
        },
        mergedConfig: {},
        executionPolicy: { executionMode: "standard" },
        context: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
        resolveWorkspace: async () =>
          buildResolvedWorkspace({
            cwd: tempRoot,
            source: "project_primary",
            projectId,
            workspaceId: projectWorkspaceId,
            repoUrl: null,
            repoRef: null,
          }),
        resolveSessionConfig: async ({ persistedExecutionWorkspace, postAttachIssuePatch }) => {
          const postAttachIssueContext = preAttachIssueState
            ? {
                projectId,
                projectWorkspaceId:
                  postAttachIssuePatch?.projectWorkspaceId ?? preAttachIssueState.projectWorkspaceId,
                executionWorkspacePreference:
                  postAttachIssuePatch?.executionWorkspacePreference ??
                  preAttachIssueState.executionWorkspacePreference,
                executionWorkspaceSettings:
                  postAttachIssuePatch?.executionWorkspaceSettings ??
                  preAttachIssueState.executionWorkspaceSettings,
              }
            : null;
          const postAttachIssueSettings = postAttachIssuePatch?.executionWorkspaceSettings
            ? postAttachIssuePatch.executionWorkspaceSettings
            : { mode: "isolated_workspace" };
          const sessionConfigMetadata = await buildEffectiveRunSessionConfigMetadata({
            adapterType: "codex_local",
            effectiveAdapterConfig: {},
            agentRuntimeConfig: agent?.runtimeConfig ?? null,
            issueOverrides: null,
            workspaceConfig: buildSessionWorkspaceConfigCategoryValue({
              requestedMode: "isolated_workspace",
              effectiveMode: "isolated_workspace",
              issueContext: postAttachIssueContext,
              projectContext: { id: projectId, executionWorkspacePolicy: projectPolicy },
              projectPolicy,
              issueSettings: postAttachIssueSettings,
              existingExecutionWorkspace:
                projectExecutionWorkspaceForSessionCategory(persistedExecutionWorkspace),
            }),
            environment: null,
            environmentEnv: null,
            projectEnv: null,
            routineEnv: null,
            secretManifest: [],
            runtimeSkills: null,
            agentConfigRevision: null,
          });
          return {
            previousSessionParams: null,
            resetTaskSession: false,
            sessionResetReason: null,
            sessionConfigFreshness: {
              reset: false,
              reasons: [],
              changedCategories: [],
              nextFingerprint: null,
              storedFingerprint: null,
            },
            sessionConfigMetadata,
          };
        },
        runLifecycle: { onExecutionWorkspaceOccupied: async () => undefined },
      });
    }

    const first = await provisionOnce(randomUUID());
    expect(first.kind).toBe("provisioned");
    if (first.kind !== "provisioned") return;
    expect(first.persistedExecutionWorkspace).not.toBeNull();
    const workspaceRowId = first.persistedExecutionWorkspace!.id;
    const firstWorkspaceConfigFingerprint =
      first.sessionConfigMetadata.categoryFingerprints.workspaceConfig;

    const second = await provisionOnce(randomUUID());
    expect(second.kind).toBe("provisioned");
    if (second.kind !== "provisioned") return;
    // Run 2 is the "workspace evaluator reports reuse" arm: the row is restored, not
    // re-provisioned, and nothing config-relevant changed.
    expect(second.reusedExecutionWorkspace).not.toBeNull();
    expect(second.persistedExecutionWorkspace?.id).toBe(workspaceRowId);
    expect(second.workspaceConfigFreshness.action).toBe("reuse");
    expect(second.workspaceConfigFreshness.changedCategories).toEqual([]);
    // The invariant: what run 1 stores for the session must equal what run 2 computes —
    // otherwise the session evaluator resets on every reuse.
    expect(second.sessionConfigMetadata.categoryFingerprints.workspaceConfig).toBe(
      firstWorkspaceConfigFingerprint,
    );
  }, 60_000);
});

/**
 * SUP-13058: `executionWorkspacePolicy.allowIssueOverride` was parsed, persisted and
 * rendered but never read, so setting it to `false` enforced nothing.
 *
 * Enforcement lives at the issue write boundary (`issueService.create` / `.update`),
 * which is the only place an operator-supplied override is distinguishable from the
 * binding `provisionIssueExecutionWorkspace` persists on its own after every run.
 * The re-run test below is the negative control for that distinction: a guard that
 * reads the issue's persisted state instead of the supplied fields passes every other
 * test here and still rejects the second run of every issue.
 */
describeEmbeddedPostgres("allowIssueOverride enforcement (SUP-13058)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: Db;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-allow-issue-override-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  async function seed(allowIssueOverride: boolean | undefined) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const issuePrefix = `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const now = new Date("2026-08-16T00:00:00.000Z");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-allow-override-test-"));
    tempRoots.push(tempRoot);
    initTempGitRepo(tempRoot);

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "allowIssueOverride test",
      status: "active",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        // `undefined` exercises the "field absent" arm: the default stays `true`.
        ...(allowIssueOverride === undefined ? {} : { allowIssueOverride }),
        workspaceStrategy: {
          type: "git_worktree",
          provisionCommand: "echo provision",
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "OverrideAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    const existingWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: existingWorkspaceId,
      companyId,
      projectId,
      sourceIssueId: null,
      name: "Pre-existing workspace",
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      status: "idle",
      cwd: tempRoot,
      createdAt: now,
      updatedAt: now,
    });

    return { companyId, projectId, projectWorkspaceId, agentId, existingWorkspaceId, tempRoot, now };
  }

  // Acceptance 1: the false arm is rejected, and the error names the project setting.
  it("rejects an operator-supplied issue workspace override when allowIssueOverride is false", async () => {
    const { companyId, projectId, existingWorkspaceId } = await seed(false);
    const svc = issueService(db);

    await expect(
      svc.create(companyId, {
        title: "Override attempt",
        status: "todo",
        priority: "medium",
        workMode: "standard",
        projectId,
        executionWorkspaceId: existingWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      } as Parameters<typeof svc.create>[1]),
    ).rejects.toThrow(/allowIssueOverride/);
  });

  it("names the project setting in the rejection payload", async () => {
    const { companyId, projectId, existingWorkspaceId } = await seed(false);
    const svc = issueService(db);

    const err = await svc.create(companyId, {
      title: "Override attempt",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
      executionWorkspaceId: existingWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    } as Parameters<typeof svc.create>[1]).then(
      () => null,
      (e: unknown) => e as { message?: string; details?: Record<string, unknown> },
    );

    expect(err).not.toBeNull();
    expect(err!.message).toContain("executionWorkspacePolicy.allowIssueOverride");
    expect(err!.details).toMatchObject({
      code: "workspace_issue_override_disallowed",
      field: "executionWorkspacePolicy.allowIssueOverride",
    });
  });

  // Acceptance 2: true and absent behave exactly as they do today.
  it.each([
    ["true", true],
    ["absent", undefined],
  ] as const)("honours an issue workspace override when allowIssueOverride is %s", async (_label, flag) => {
    const { companyId, projectId, existingWorkspaceId } = await seed(flag);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "Override allowed",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
      executionWorkspaceId: existingWorkspaceId,
      executionWorkspacePreference: "reuse_existing",
    } as Parameters<typeof svc.create>[1]);

    expect(created.executionWorkspaceId).toBe(existingWorkspaceId);
    expect(created.executionWorkspacePreference).toBe("reuse_existing");
  });

  it("allows an issue with no workspace override under allowIssueOverride: false", async () => {
    const { companyId, projectId } = await seed(false);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "No override",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
    } as Parameters<typeof svc.create>[1]);

    expect(created.id).toEqual(expect.any(String));
    expect(created.executionWorkspaceId).toBeNull();
  });

  /**
   * `dispatchRoutineRun` (routines.ts) and pipeline stage-entry automations
   * normalize with `?? null`, so these keys are PRESENT and null on every
   * routine-created issue even when nothing was configured. Keying the guard on
   * key-presence alone would reject all of them under `allowIssueOverride: false`.
   */
  it("accepts present-but-null workspace fields under allowIssueOverride: false", async () => {
    const { companyId, projectId } = await seed(false);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "Routine-shaped create",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: null,
    } as Parameters<typeof svc.create>[1]);

    expect(created.executionWorkspaceId).toBeNull();
  });

  it("accepts clearing an override under allowIssueOverride: false", async () => {
    const { companyId, projectId } = await seed(false);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "Clearable",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
    } as Parameters<typeof svc.create>[1]);

    // Clearing is not itself an override — refusing it would trap the issue in
    // exactly the state the project forbids.
    const cleared = await svc.update(created.id, {
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
    });
    expect(cleared!.executionWorkspaceId).toBeNull();
  });

  it("rejects an override supplied through update when allowIssueOverride is false", async () => {
    const { companyId, projectId, existingWorkspaceId } = await seed(false);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "Update override",
      status: "todo",
      priority: "medium",
      workMode: "standard",
      projectId,
    } as Parameters<typeof svc.create>[1]);

    await expect(
      svc.update(created.id, {
        executionWorkspaceId: existingWorkspaceId,
        executionWorkspacePreference: "reuse_existing",
      }),
    ).rejects.toThrow(/allowIssueOverride/);

    // A non-workspace update on the same issue is untouched by the guard.
    const renamed = await svc.update(created.id, { title: "Renamed" });
    expect(renamed!.title).toBe("Renamed");
  });

  /**
   * The regression the first implementation failed: `provisionIssueExecutionWorkspace`
   * writes `executionWorkspaceId` (and `executionWorkspacePreference: "reuse_existing"`
   * for isolated/operator_branch) back onto the issue after every run. A guard keyed on
   * the issue's persisted state therefore rejects the SECOND run of every issue in an
   * `allowIssueOverride: false` project, even though the project's own defaultMode
   * produced that binding and no operator supplied anything.
   */
  it("provisions the same issue twice under allowIssueOverride: false (system binding is not an override)", async () => {
    const { companyId, projectId, projectWorkspaceId, agentId, tempRoot, now } = await seed(false);
    const svc = issueService(db);

    const created = await svc.create(companyId, {
      title: "Re-run issue",
      status: "in_progress",
      priority: "medium",
      workMode: "standard",
      projectId,
      projectWorkspaceId,
      assigneeAgentId: agentId,
    } as Parameters<typeof svc.create>[1]);
    const issueId = created.id;

    // The issue starts unbound — no operator ever supplied a workspace.
    expect(created.executionWorkspaceId).toBeNull();

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as Environment;

    const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });

    async function provisionOnce(runId: string) {
      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        contextSnapshot: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
        responsibleUserId: "responsible-user",
        createdAt: now,
        updatedAt: now,
      });
      const run = await db.query.heartbeatRuns.findFirst({ where: eq(heartbeatRuns.id, runId) });

      // issueRef mirrors heartbeat.ts:14524-14525 — it carries whatever the issue row
      // currently holds, which after run 1 includes the system-persisted binding.
      const row = await db
        .select({
          executionWorkspaceId: issues.executionWorkspaceId,
          executionWorkspacePreference: issues.executionWorkspacePreference,
          identifier: issues.identifier,
        })
        .from(issues)
        .where(eq(issues.id, issueId))
        .then((rows) => rows[0]!);

      const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
        id: issueId,
        identifier: row.identifier!,
        title: "Re-run issue",
        status: "in_progress",
        priority: "medium",
        workMode: "standard",
        description: null,
        projectId,
        projectWorkspaceId,
        executionWorkspaceId: row.executionWorkspaceId,
        executionWorkspacePreference: row.executionWorkspacePreference,
      };

      return provisionIssueExecutionWorkspace({
        db,
        run: run!,
        agent: agent!,
        issueId,
        issueRef,
        runId,
        effectiveExecutionWorkspaceMode: "isolated_workspace",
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
          defaultMode: "isolated_workspace",
          allowIssueOverride: false,
          workspaceStrategy: { type: "git_worktree", provisionCommand: "echo provision" },
        },
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
        executionProjectId: projectId,
        resolvedInstanceSettings: {
          experimental: {
            enableWorkspaceBranchReconcileForward: false,
            enableWorkspaceDirtyQuarantineRepair: false,
          },
        },
        mergedConfig: {},
        executionPolicy: { executionMode: "standard" },
        context: { issueId, taskId: issueId, wakeReason: "issue_assigned" },
        resolveWorkspace: async () =>
          buildResolvedWorkspace({
            cwd: tempRoot,
            source: "project_primary",
            projectId,
            workspaceId: projectWorkspaceId,
            repoUrl: null,
            repoRef: null,
          }),
        resolveSessionConfig: async (_input: {
          persistedExecutionWorkspace: unknown;
          postAttachIssuePatch: unknown;
        }) => ({
          previousSessionParams: null,
          resetTaskSession: true,
          sessionResetReason: null,
          sessionConfigFreshness: {
            reset: true,
            reasons: ["initial"],
            changedCategories: [],
            nextFingerprint: null,
            storedFingerprint: null,
          },
          sessionConfigMetadata: buildTestSessionConfigMetadata(),
        }),
        runLifecycle: { onExecutionWorkspaceOccupied: async () => undefined },
      } as unknown as Parameters<typeof provisionIssueExecutionWorkspace>[0]);
    }

    const first = await provisionOnce(randomUUID());
    expect(first.kind).toBe("provisioned");

    // Run 1 persisted the binding that a state-based guard would misread as an override.
    const afterFirst = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      })
      .from(issues)
      .where(eq(issues.id, issueId))
      .then((rows) => rows[0]!);
    expect(afterFirst.executionWorkspaceId).not.toBeNull();
    expect(afterFirst.executionWorkspacePreference).toBe("reuse_existing");

    // Run 2 must NOT be rejected. This is the arm the first implementation failed.
    const second = await provisionOnce(randomUUID());
    expect(second.kind).toBe("provisioned");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// SUP-15205: implicit execution-workspace inheritance must not restore a
// persisted workspace whose recorded branch names a different issue's
// delivery branch — the one-branch-one-issue invariant that
// scripts/deliver.sh enforces at delivery time.
// ---------------------------------------------------------------------------

describe("inheritedExecutionWorkspaceBranchDeclined (SUP-15205)", () => {
  it("stays out of scope for branches that name no deliverable sup id", () => {
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "feature/awesome-things",
      }),
    ).toBe(false);
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "main",
      }),
    ).toBe(false);
  });

  it("treats a branch naming the issue's own sup id as its own branch", () => {
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "SUP-2-resumed",
      }),
    ).toBe(false);
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "sup-2",
      }),
    ).toBe(false);
  });

  it("declines a branch that names a different issue's sup id", () => {
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "SUP-1-plan-deep-tools",
      }),
    ).toBe(true);
    // A branch naming BOTH ids is the issue's own as far as the gate is
    // concerned — deliver.sh's `sort -u` membership test passes.
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: "SUP-1-SUP-2-combined",
      }),
    ).toBe(false);
  });

  it("matches whole sup ids, not digit prefixes of longer ids", () => {
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-1510",
        workspaceBranchName: "SUP-15104",
      }),
    ).toBe(true);
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-15104",
        workspaceBranchName: "SUP-15104",
      }),
    ).toBe(false);
  });

  it("flags any branch carrying a deliverable sup id (create-time helper)", () => {
    // The create-path arm in issues.ts declines inheritance when the source
    // branch carries any `sup-<n>` token; at create time the new issue's number
    // is strictly greater than every existing one, so any such token names a
    // different issue's delivery branch.
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("SUP-1-plan-deep-tools")).toBe(true);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("sup-15099")).toBe(true);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("SUP-1-SUP-2-combined")).toBe(true);
    // A branch naming no deliverable sup id is out of the gate's scope (AC2).
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("feature/awesome-things")).toBe(false);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("release/2026.08")).toBe(false);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("main")).toBe(false);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier(null)).toBe(false);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("")).toBe(false);
    expect(executionWorkspaceBranchNamesAnyIssueIdentifier("   ")).toBe(false);
  });

  it("declines a cross-source binding onto a foreign sup branch regardless of workspace mode", () => {
    // workspaceMode is deliberately NOT a parameter: the discriminator is the
    // branch identity, and the live strands this card closes are shared
    // workspace rows sourced by their parent. The embedded acceptance-delta
    // test below proves the mode-specific end-to-end behavior.
    const base = {
      issueId: "child",
      issueIdentifier: "SUP-2",
      workspaceBranchName: "SUP-1-plan-deep-tools",
    };
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceSourceIssueId: "parent" }),
    ).toBe(true);
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceSourceIssueId: null }),
    ).toBe(false);
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceSourceIssueId: "" }),
    ).toBe(false);
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceSourceIssueId: "child" }),
    ).toBe(false);
  });

  it("returns false when the issue identifier is missing", () => {
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: null,
        workspaceSourceIssueId: "parent",
        workspaceBranchName: "SUP-1-plan-deep-tools",
      }),
    ).toBe(false);
  });
});

describe("inheritedExecutionWorkspaceBranchExempt (SUP-15231, widened by SUP-15837)", () => {
  it("exempts an ancestor-sourced shared_workspace carrier", () => {
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "shared_workspace",
        workspaceSourceIssueId: "parent",
        sourceIssueIsAncestorOfBoundIssue: true,
      }),
    ).toBe(true);
  });

  it("does not exempt a shared_workspace row whose source is not an ancestor", () => {
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "shared_workspace",
        workspaceSourceIssueId: "sibling",
        sourceIssueIsAncestorOfBoundIssue: false,
      }),
    ).toBe(false);
  });

  it("exempts an ancestor-sourced isolated_workspace carrier anchored at the source (SUP-15794/SUP-15486)", () => {
    // The ADR-083 D11/D6 carrier shape, with the real card numbers from the
    // SUP-15832 trace: redo child SUP-15794 on parent SUP-15486's carrier
    // branch. Pre-widening this declined because the branch names SUP-15486.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child-15794",
        issueIdentifier: "SUP-15794",
        workspaceSourceIssueId: "parent-15486",
        workspaceSourceIssueIdentifier: "SUP-15486",
        workspaceBranchName: "SUP-15486-carrier-child-delivery",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        sourceIssueDepth: 1,
      }),
    ).toBe(false);
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "isolated_workspace",
        workspaceSourceIssueId: "parent-15486",
        sourceIssueIsAncestorOfBoundIssue: true,
        workspaceBranchName: "SUP-15486-carrier-child-delivery",
        workspaceSourceIssueIdentifier: "SUP-15486",
        sourceIssueDepth: 0,
      }),
    ).toBe(true);
  });

  it("does not exempt an isolated_workspace carrier sourced by a sibling (not an ancestor)", () => {
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: "SUP-2",
        workspaceSourceIssueId: "sibling",
        workspaceSourceIssueIdentifier: "SUP-1",
        workspaceBranchName: "SUP-1-plan-deep-tools",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: false,
        sourceIssueDepth: 1,
      }),
    ).toBe(true);
  });

  it("does not exempt an isolated_workspace carrier whose branch is not anchored at the source identifier", () => {
    // Naming the source's sup id anywhere but the start is not the D11 anchor.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: "SUP-2",
        workspaceSourceIssueId: "parent",
        workspaceSourceIssueIdentifier: "SUP-1",
        workspaceBranchName: "feature/SUP-1-plan-deep-tools",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        sourceIssueDepth: 1,
      }),
    ).toBe(true);
    // Anchored at a different sup id is a foreign carrier, not this source's.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: "SUP-2",
        workspaceSourceIssueId: "parent",
        workspaceSourceIssueIdentifier: "SUP-1",
        workspaceBranchName: "SUP-9-plan-deep-tools",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        sourceIssueDepth: 1,
      }),
    ).toBe(true);
  });

  it("does not exempt an isolated_workspace carrier whose source identifier is not a well-formed sup-<n> card id", () => {
    // A foreign prefix with the same number is not the D11 anchor: `ABC-15486`
    // is not anchored at the `SUP-15486-*` branch, so the exemption must not fire
    // on the shared number alone.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: "SUP-2",
        workspaceSourceIssueId: "parent",
        workspaceSourceIssueIdentifier: "ABC-15486",
        workspaceBranchName: "SUP-15486-carrier-child-delivery",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        sourceIssueDepth: 1,
      }),
    ).toBe(true);
    // And the exempt predicate rejects the foreign-prefix identifier directly.
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "isolated_workspace",
        workspaceSourceIssueId: "parent",
        sourceIssueIsAncestorOfBoundIssue: true,
        workspaceBranchName: "SUP-15486-carrier-child-delivery",
        workspaceSourceIssueIdentifier: "ABC-15486",
        sourceIssueDepth: 1,
      }),
    ).toBe(false);
  });

  it("does not exempt an isolated_workspace carrier sourced by an ancestor deeper than the D6 limit", () => {
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        issueId: "child",
        issueIdentifier: "SUP-2",
        workspaceSourceIssueId: "parent",
        workspaceSourceIssueIdentifier: "SUP-1",
        workspaceBranchName: "SUP-1-plan-deep-tools",
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        sourceIssueDepth: 3,
      }),
    ).toBe(true);
  });

  it("fails closed on the isolated arm when depth, source identifier, branch, or ancestry is absent", () => {
    const shaped = {
      workspaceMode: "isolated_workspace",
      workspaceSourceIssueId: "parent",
      sourceIssueIsAncestorOfBoundIssue: true,
      workspaceSourceIssueIdentifier: "SUP-1",
      workspaceBranchName: "SUP-1-plan-deep-tools",
      sourceIssueDepth: 1,
    };
    expect(inheritedExecutionWorkspaceBranchExempt(shaped)).toBe(true);
    expect(inheritedExecutionWorkspaceBranchExempt({ ...shaped, sourceIssueDepth: null })).toBe(false);
    expect(inheritedExecutionWorkspaceBranchExempt({ ...shaped, workspaceSourceIssueIdentifier: null })).toBe(false);
    expect(inheritedExecutionWorkspaceBranchExempt({ ...shaped, workspaceBranchName: null })).toBe(false);
    expect(inheritedExecutionWorkspaceBranchExempt({ ...shaped, sourceIssueIsAncestorOfBoundIssue: false })).toBe(false);
  });

  it("does not exempt an operator_branch ancestor carrier", () => {
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "operator_branch",
        workspaceSourceIssueId: "parent",
        sourceIssueIsAncestorOfBoundIssue: true,
        workspaceBranchName: "SUP-1-plan-deep-tools",
        workspaceSourceIssueIdentifier: "SUP-1",
        sourceIssueDepth: 1,
      }),
    ).toBe(false);
  });

  it("does not exempt a sourceless or empty-source shared_workspace row", () => {
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "shared_workspace",
        workspaceSourceIssueId: null,
        sourceIssueIsAncestorOfBoundIssue: true,
      }),
    ).toBe(false);
    expect(
      inheritedExecutionWorkspaceBranchExempt({
        workspaceMode: "shared_workspace",
        workspaceSourceIssueId: "   ",
        sourceIssueIsAncestorOfBoundIssue: true,
      }),
    ).toBe(false);
  });

  it("keeps the decline verdict for non-carrier inputs and threads mode + ancestor through the declined predicate", () => {
    const base = {
      issueId: "child",
      issueIdentifier: "SUP-2",
      workspaceBranchName: "SUP-1-plan-deep-tools",
      workspaceSourceIssueId: "parent",
    };
    // isolated sourced by an ancestor WITHOUT the carrier inputs still declines:
    // absent depth fails closed (the SUP-15205 defect preserved for every shape
    // that is not the exact D11/D6 carrier).
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceMode: "isolated_workspace", sourceIssueIsAncestorOfBoundIssue: true }),
    ).toBe(true);
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceMode: "operator_branch", sourceIssueIsAncestorOfBoundIssue: true }),
    ).toBe(true);
    // shared_workspace sourced by a non-ancestor still declines.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceMode: "shared_workspace", sourceIssueIsAncestorOfBoundIssue: false }),
    ).toBe(true);
    // shared_workspace sourced by an ancestor is exempt — restored, not declined.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({ ...base, workspaceMode: "shared_workspace", sourceIssueIsAncestorOfBoundIssue: true }),
    ).toBe(false);
    // isolated sourced by an ancestor that IS the anchored carrier is exempt.
    expect(
      inheritedExecutionWorkspaceBranchDeclined({
        ...base,
        workspaceMode: "isolated_workspace",
        sourceIssueIsAncestorOfBoundIssue: true,
        workspaceSourceIssueIdentifier: "SUP-1",
        sourceIssueDepth: 0,
      }),
    ).toBe(false);
    // no mode supplied (legacy shape) still declines a cross-source sup branch.
    expect(
      inheritedExecutionWorkspaceBranchDeclined(base),
    ).toBe(true);
  });
});

describeEmbeddedPostgres("inherited execution workspace branch-identity decline (SUP-15205)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: Db;
  let tempRoots: string[] = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-branch-identity-decline-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const root of tempRoots.splice(0)) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projectWorkspaces);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await db.delete(environments);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db.$client.end();
    await tempDb?.cleanup();
  }, 60_000);

  /**
   * Seeds the default-inheritance shape: a PARENT issue whose server-realized
   * workspace recorded a branch, and a CHILD issue bound to that workspace the
   * way default inheritance binds it (reuse_existing). The project renders
   * the issue identifier as the fresh branch name, and the parent's worktree
   * is a REAL git worktree checked out on the recorded branch so the restore
   * arm can actually restore onto it (the pre-fix behaviour under test).
   */
  async function seed(options: {
    workspaceBranchName: string;
    /** Which issue (if any) the persisted workspace row records as its source. */
    workspaceSource: "parent" | "none";
    childBound: boolean;
    /** The persisted workspace row's mode. Defaults to isolated_workspace. */
    workspaceMode?: "isolated_workspace" | "shared_workspace";
    /**
     * SUP-15231: link the child's parentId to the workspace's source issue so
     * the source is a strict ancestor of the child. Off by default — the
     * SUP-15205 tests seed the source WITHOUT a parent link, which is exactly
     * the "not an ancestor" shape that must still decline.
     */
    childParentedToSource?: boolean;
  }) {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const projectWorkspaceId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const parentId = randomUUID();
    const childId = randomUUID();
    const parentWorkspaceId = randomUUID();
    const now = new Date("2026-09-01T00:00:00.000Z");

    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-branch-decline-"));
    tempRoots.push(tempRoot);
    initTempGitRepo(tempRoot);
    const parentWorktreeDir = path.join(tempRoot, "parent-worktree");
    execSync(`git worktree add -b "${options.workspaceBranchName}" "${parentWorktreeDir}"`, {
      cwd: tempRoot,
      stdio: "pipe",
    });

    await instanceSettingsService(db).updateExperimental({
      enableIsolatedWorkspaces: true,
      enableWorkspaceBranchReconcileForward: false,
      enableWorkspaceDirtyQuarantineRepair: false,
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: "SUP",
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Branch identity test",
      status: "active",
      executionWorkspacePolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "HEAD",
          branchTemplate: "{{issue.identifier}}",
        },
      },
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: tempRoot,
      isPrimary: true,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "BranchIdentityAgent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "queued",
      contextSnapshot: { issueId: childId, taskId: childId, wakeReason: "issue_assigned" },
      responsibleUserId: "responsible-user",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: parentId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Plan parent",
      status: "in_progress",
      workMode: "standard",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      issueNumber: 1,
      identifier: "SUP-1",
      executionWorkspaceId: null,
      executionWorkspacePreference: null,
      executionWorkspaceSettings: { mode: "isolated_workspace" },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(executionWorkspaces).values({
      id: parentWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      sourceIssueId: options.workspaceSource === "parent" ? parentId : null,
      mode: options.workspaceMode ?? "isolated_workspace",
      strategyType: "git_worktree",
      name: options.workspaceBranchName,
      status: "active",
      cwd: parentWorktreeDir,
      baseRef: "HEAD",
      branchName: options.workspaceBranchName,
      providerType: "git_worktree",
      providerRef: parentWorktreeDir,
      metadata: null,
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(issues).values({
      id: childId,
      companyId,
      projectId,
      projectWorkspaceId,
      title: "Child card",
      status: "in_progress",
      workMode: "standard",
      priority: "high",
      assigneeAgentId: agentId,
      checkoutRunId: runId,
      executionRunId: runId,
      executionAgentNameKey: "branchidentityagent",
      executionLockedAt: now,
      responsibleUserId: "responsible-user",
      issueNumber: 2,
      identifier: "SUP-2",
      parentId: options.childParentedToSource ? parentId : null,
      executionWorkspaceId: options.childBound ? parentWorkspaceId : null,
      executionWorkspacePreference: options.childBound ? "reuse_existing" : null,
      executionWorkspaceSettings: { mode: "isolated_workspace" },
      startedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    const issueRef: ExecutionWorkspaceProvisioningIssueRef = {
      id: childId,
      identifier: "SUP-2",
      title: "Child card",
      status: "in_progress",
      priority: "high",
      workMode: "standard",
      description: null,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId: options.childBound ? parentWorkspaceId : null,
      executionWorkspacePreference: options.childBound ? "reuse_existing" : null,
    };

    const run = await db.query.heartbeatRuns.findFirst({ where: eq(heartbeatRuns.id, runId) });
    const agent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });

    const localEnvironment: Environment = {
      id: "local-env",
      name: "Local",
      description: null,
      driver: "local",
      status: "active",
      config: {},
      envVars: {},
      metadata: null,
      createdAt: now,
      updatedAt: now,
    } as unknown as Environment;

    async function provision() {
      return provisionIssueExecutionWorkspace({
        db,
        run: run!,
        agent: agent!,
        issueId: childId,
        issueRef,
        runId,
        previousSessionParams: null,
        effectiveExecutionWorkspaceMode: "isolated_workspace",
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
          defaultMode: "isolated_workspace",
          allowIssueOverride: true,
          workspaceStrategy: {
            type: "git_worktree",
            baseRef: "HEAD",
            branchTemplate: "{{issue.identifier}}",
            provisionCommand: "echo provision",
          },
        },
        issueExecutionWorkspaceSettings: { mode: "isolated_workspace" },
        executionProjectId: projectId,
        resolvedInstanceSettings: {
          experimental: {
            enableWorkspaceBranchReconcileForward: false,
            enableWorkspaceDirtyQuarantineRepair: false,
          },
        },
        mergedConfig: {},
        executionPolicy: { executionMode: "standard" },
        context: { issueId: childId, taskId: childId, wakeReason: "issue_assigned" },
        resolveWorkspace: async () =>
          buildResolvedWorkspace({
            cwd: tempRoot,
            source: "project_primary",
            projectId,
            workspaceId: projectWorkspaceId,
            repoUrl: null,
            repoRef: null,
          }),
        resolveSessionConfig: async (_input: {
          persistedExecutionWorkspace: unknown;
          postAttachIssuePatch: unknown;
        }) => ({
          previousSessionParams: null,
          resetTaskSession: true,
          sessionResetReason: null,
          sessionConfigFreshness: {
            reset: true,
            reasons: ["initial"],
            changedCategories: [],
            nextFingerprint: null,
            storedFingerprint: null,
          },
          sessionConfigMetadata: buildTestSessionConfigMetadata(),
        }),
        runLifecycle: {
          onExecutionWorkspaceOccupied: async () => {
            throw new Error("should not defer");
          },
        },
      } as unknown as Parameters<typeof provisionIssueExecutionWorkspace>[0]);
    }

    return {
      companyId,
      projectId,
      childId,
      parentWorkspaceId,
      provision,
    };
  }

  it("realizes the child's own workspace instead of restoring the parent's delivery branch", async () => {
    const { childId, parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "SUP-1-plan-deep-tools",
      workspaceSource: "parent",
      childBound: true,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    const persisted = result.persistedExecutionWorkspace!;
    expect(persisted.id).not.toBe(parentWorkspaceId);
    expect(persisted.branchName).toBe("SUP-2");
    expect(persisted.sourceIssueId).toBe(childId);
    expect(
      executionWorkspaceBranchNamesDifferentIssue({
        issueIdentifier: "SUP-2",
        workspaceBranchName: persisted.branchName,
      }),
    ).toBe(false);

    // The child's binding is re-pointed at its own workspace.
    const childRows = await db
      .select({
        executionWorkspaceId: issues.executionWorkspaceId,
        executionWorkspacePreference: issues.executionWorkspacePreference,
      })
      .from(issues)
      .where(eq(issues.id, childId));
    expect(childRows[0]!.executionWorkspaceId).toBe(persisted.id);

    // The parent's workspace is untouched: still on its own branch, still active.
    const parentRows = await db
      .select({
        branchName: executionWorkspaces.branchName,
        status: executionWorkspaces.status,
      })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.id, parentWorkspaceId));
    expect(parentRows[0]!.branchName).toBe("SUP-1-plan-deep-tools");
    expect(parentRows[0]!.status).toBe("active");
  }, 60_000);

  it("restores a sourceless binding onto a genuinely shared branch (no sup id) — AC2", async () => {
    // A branch that names no deliverable sup id is out of the gate's scope: the
    // operator opted the child onto a genuinely shared branch, so it is
    // restored verbatim. (The pre-fix test seeded "SUP-9-shared-feature", a
    // foreign per-card branch, which is itself the inheritance-reachable strand
    // this card closes — that shape now declines.)
    const { parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "feature/shared-deep-alerts",
      workspaceSource: "none",
      childBound: true,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    expect(result.persistedExecutionWorkspace!.id).toBe(parentWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBe("feature/shared-deep-alerts");
  }, 60_000);

  it(
    "acceptance-delta: a shared_workspace row sourced by the parent on a foreign sup branch realizes the child's own branch",
    async () => {
      // The production shape from TSP #3443 / #3446: a child bound to a
      // shared_workspace whose source row names the parent and whose recorded
      // branch is a foreign per-card delivery branch. The pre-fix guard exempted
      // shared_workspace rows, so it restored the child onto the parent's
      // branch — exactly the strand this card closes. Now the guard is
      // mode-agnostic, so this must realize the child's own branch.
      const { childId, parentWorkspaceId, provision } = await seed({
        workspaceBranchName: "SUP-1-plan-deep-tools",
        workspaceSource: "parent",
        childBound: true,
        workspaceMode: "shared_workspace",
      });

      const result = await provision();
      expect(result.kind).toBe("provisioned");
      if (result.kind !== "provisioned") return;

      const persisted = result.persistedExecutionWorkspace!;
      expect(persisted.id).not.toBe(parentWorkspaceId);
      expect(persisted.branchName).toBe("SUP-2");
      expect(persisted.sourceIssueId).toBe(childId);
      expect(
        executionWorkspaceBranchNamesDifferentIssue({
          issueIdentifier: "SUP-2",
          workspaceBranchName: persisted.branchName,
        }),
      ).toBe(false);

      const childRows = await db
        .select({
          executionWorkspaceId: issues.executionWorkspaceId,
        })
        .from(issues)
        .where(eq(issues.id, childId));
      expect(childRows[0]!.executionWorkspaceId).toBe(persisted.id);

      // The parent's shared workspace is untouched.
      const parentRows = await db
        .select({
          branchName: executionWorkspaces.branchName,
          status: executionWorkspaces.status,
        })
        .from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, parentWorkspaceId));
      expect(parentRows[0]!.branchName).toBe("SUP-1-plan-deep-tools");
      expect(parentRows[0]!.status).toBe("active");
    },
    60_000,
  );

  it("realizes a fresh branch for an unbound child (strategy_only regression guard)", async () => {
    const { childId, parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "SUP-1-plan-deep-tools",
      workspaceSource: "parent",
      childBound: false,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    const persisted = result.persistedExecutionWorkspace!;
    expect(persisted.id).not.toBe(parentWorkspaceId);
    expect(persisted.branchName).toBe("SUP-2");
    expect(persisted.sourceIssueId).toBe(childId);
  }, 60_000);

  it("restores a cross-source binding whose branch names the child's own sup id (resumption preserved)", async () => {
    const { parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "SUP-2-resumed",
      workspaceSource: "parent",
      childBound: true,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    expect(result.persistedExecutionWorkspace!.id).toBe(parentWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBe("SUP-2-resumed");
  }, 60_000);

  it("restores an ancestor-sourced shared_workspace plan carrier onto its carrier branch (SUP-15231 exemption)", async () => {
    // The sanctioned carrier shape: a shared_workspace row sourced by the plan
    // parent (SUP-1) on a deliverable per-card sup branch, with the child
    // (SUP-2) as a real descendant of that source. The SUP-15205 branch-identity
    // backstop must NOT decline: the child restores onto the carrier branch
    // verbatim instead of realizing its own.
    const { childId, parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "SUP-1-plan-deep-tools",
      workspaceSource: "parent",
      childBound: true,
      workspaceMode: "shared_workspace",
      childParentedToSource: true,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    expect(result.persistedExecutionWorkspace!.id).toBe(parentWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBe("SUP-1-plan-deep-tools");

    // The child stayed bound to the carrier workspace — no fresh SUP-2 workspace.
    const childRows = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, childId));
    expect(childRows[0]!.executionWorkspaceId).toBe(parentWorkspaceId);
  }, 60_000);

  it("restores an ancestor-sourced isolated_workspace ADR-083 carrier onto its carrier branch (SUP-15837 widening)", async () => {
    // The production shape from SUP-15794/SUP-15486: an isolated_workspace row
    // sourced by a real ancestor (SUP-1) on a branch anchored at that ancestor.
    // Pre-widening the branch-identity backstop declined it and the child
    // realized its own branch; now it is the sanctioned ADR-083 redo carrier
    // and restores verbatim. Binding the child to the parent's row (rather than
    // minting a second) is what keeps SUP-14139 path exclusivity satisfied.
    const { companyId, childId, parentWorkspaceId, provision } = await seed({
      workspaceBranchName: "SUP-1-plan-deep-tools",
      workspaceSource: "parent",
      childBound: true,
      workspaceMode: "isolated_workspace",
      childParentedToSource: true,
    });

    const result = await provision();
    expect(result.kind).toBe("provisioned");
    if (result.kind !== "provisioned") return;

    expect(result.persistedExecutionWorkspace!.id).toBe(parentWorkspaceId);
    expect(result.persistedExecutionWorkspace!.branchName).toBe("SUP-1-plan-deep-tools");

    // The child stayed bound to the carrier workspace — no fresh SUP-2 workspace.
    const childRows = await db
      .select({ executionWorkspaceId: issues.executionWorkspaceId })
      .from(issues)
      .where(eq(issues.id, childId));
    expect(childRows[0]!.executionWorkspaceId).toBe(parentWorkspaceId);

    // No second execution-workspace row was created: the SUP-14139
    // path-exclusivity assertion was never reached on this path.
    const workspaceRows = await db
      .select({ id: executionWorkspaces.id })
      .from(executionWorkspaces)
      .where(eq(executionWorkspaces.companyId, companyId));
    expect(workspaceRows.map((row) => row.id)).toEqual([parentWorkspaceId]);
  }, 60_000);
});
