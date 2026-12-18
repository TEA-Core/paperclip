import { describe, expect, it } from "vitest";
import {
  issueExecutionWorkspaceSettingsSchema,
  projectExecutionWorkspacePolicySchema,
} from "@paperclipai/shared";
import {
  applyDefaultIsolatedExecutionWorkspacePolicy,
  buildExecutionWorkspaceAdapterConfig,
  defaultIssueExecutionWorkspaceSettingsForProject,
  defaultRecordOnlyIssueExecutionWorkspaceSettings,
  gateProjectExecutionWorkspacePolicy,
  isUnrunnableWorktreeCombo,
  issueExecutionWorkspaceModeForPersistedWorkspace,
  parseIssueExecutionWorkspaceSettings,
  parseIssueAssigneeAdapterOverrides,
  parseProjectExecutionWorkspacePolicy,
  ManagedSandboxUnavailableError,
  resolveEffectiveWorkspaceStrategyType,
  resolveExecutionWorkspaceEnvironmentId,
  resolvePinnedIssueWorkspaceStrategyType,
  resolveExecutionWorkspaceMode,
  resolveSharedWorkspaceConcurrency,
  selectEnvironmentExecutionWorkspaceSettings,
  canAgentSatisfyIssueWorkspaceSettings,
  isProtectedDeliveryBranch,
} from "../services/execution-workspace-policy.ts";

describe("execution workspace policy helpers", () => {
  it("ignores operator-owned homeMode in stored task overrides while retaining task settings", () => {
    expect(parseIssueAssigneeAdapterOverrides({ adapterConfig: { homeMode: "preconfigured", model: "task-model" } }))
      .toEqual({ adapterConfig: { model: "task-model" }, useProjectWorkspace: null });
  });
  it("defaults new issue settings from enabled project policy", () => {
    expect(
      defaultIssueExecutionWorkspaceSettingsForProject({
        enabled: true,
        defaultMode: "isolated_workspace",
      }),
    ).toEqual({ mode: "isolated_workspace" });
    expect(
      defaultIssueExecutionWorkspaceSettingsForProject({
        enabled: true,
        defaultMode: "shared_workspace",
      }),
    ).toEqual({ mode: "shared_workspace" });
    expect(defaultIssueExecutionWorkspaceSettingsForProject(null)).toBeNull();
    expect(defaultIssueExecutionWorkspaceSettingsForProject({ enabled: true })).toBeNull();
  });

  it.each(["shared_workspace", "operator_branch"] as const)("keeps declared provider strategy for %s", mode => {
    const config = buildExecutionWorkspaceAdapterConfig({ agentConfig: {}, issueSettings: null, mode, legacyUseProjectWorkspace: null,
      projectPolicy: { enabled: true, storageProviderPluginId: "10000000-0000-4000-8000-000000000001", defaultMode: mode,
        workspaceStrategy: { type: "git_worktree", baseRef: "release" } } });
    expect(config.workspaceStrategy).toEqual({ type: "git_worktree", baseRef: "release" });
    expect(resolveEffectiveWorkspaceStrategyType(mode, config)).toBe("git_worktree");
  });

  it.each(["shared_workspace", "operator_branch"] as const)("keeps the primary-source fallback for %s providers without a project strategy", mode => {
    const config = buildExecutionWorkspaceAdapterConfig({ agentConfig: { workspaceStrategy: { type: "git_worktree", baseRef: "agent-branch" } },
      issueSettings: null, mode, legacyUseProjectWorkspace: null,
      projectPolicy: { enabled: true, storageProviderPluginId: "10000000-0000-4000-8000-000000000001" } });
    expect(config.workspaceStrategy).toEqual({ type: "project_primary" });
    expect(resolveEffectiveWorkspaceStrategyType(mode, config)).toBe("project_primary");
  });

  describe("record_only create default (SUP-26008)", () => {
    const sharedPolicy = { enabled: true, defaultMode: "shared_workspace", allowIssueOverride: true } as const;
    const gitRepo = { sourceType: "git_repo", repoUrl: "https://github.com/acme/app" };

    it("gives a record_only card in a shared Git project its own isolated git worktree", () => {
      for (const projectWorkspace of [gitRepo, { sourceType: "local_path", repoUrl: "https://github.com/acme/app" }]) {
        expect(defaultRecordOnlyIssueExecutionWorkspaceSettings({
          deliveryRequirement: "record_only",
          projectPolicy: { ...sharedPolicy, workspaceStrategy: { type: "git_worktree", provisionCommand: "pnpm i" } },
          projectWorkspace,
        })).toEqual({ mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } });
      }
    });

    it.each([
      ["a repository_delivery card", { deliveryRequirement: "repository_delivery" }],
      ["a card without a delivery requirement", { deliveryRequirement: undefined }],
      ["a project without a policy", { projectPolicy: null }],
      ["a disabled project policy", { projectPolicy: { ...sharedPolicy, enabled: false } }],
      ["a project that forbids issue overrides", { projectPolicy: { ...sharedPolicy, allowIssueOverride: false } }],
      ["a project that already defaults to isolation", { projectPolicy: { ...sharedPolicy, defaultMode: "isolated_workspace" } }],
      ["a non-worktree project strategy", { projectPolicy: { ...sharedPolicy, workspaceStrategy: { type: "cloud_sandbox" } } }],
      ["no project workspace", { projectWorkspace: null }],
      ["a plain local path", { projectWorkspace: { sourceType: "local_path", repoUrl: null } }],
      ["a non-Git path", { projectWorkspace: { sourceType: "non_git_path", repoUrl: "https://github.com/acme/app" } }],
      ["a remote-managed workspace", { projectWorkspace: { sourceType: "remote_managed", repoUrl: "https://github.com/acme/app" } }],
    ] as const)("keeps the project default for %s", (_label, overrides) => {
      expect(defaultRecordOnlyIssueExecutionWorkspaceSettings({
        deliveryRequirement: "record_only",
        projectPolicy: sharedPolicy,
        projectWorkspace: gitRepo,
        ...overrides,
      })).toBeNull();
    });
  });

  it("prefers explicit issue mode over project policy and legacy overrides", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: { enabled: true, defaultMode: "shared_workspace" },
        issueSettings: { mode: "isolated_workspace" },
        legacyUseProjectWorkspace: false,
      }),
    ).toBe("isolated_workspace");
  });

  it("resolves shared-workspace concurrency from issue override, project policy, then auto", () => {
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: true, sharedWorkspaceConcurrency: "serialize" },
        issueSettings: { sharedWorkspaceConcurrency: "allow" },
      }),
    ).toBe("allow");
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: true, sharedWorkspaceConcurrency: "serialize" },
        issueSettings: null,
      }),
    ).toBe("serialize");
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: false, sharedWorkspaceConcurrency: "serialize" },
        issueSettings: null,
      }),
    ).toBe("auto");
    expect(resolveSharedWorkspaceConcurrency({ projectPolicy: null, issueSettings: null })).toBe("auto");
  });

  it("respects allowIssueOverride=false: project shared-workspace concurrency wins over the issue value", () => {
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: true, sharedWorkspaceConcurrency: "serialize", allowIssueOverride: false },
        issueSettings: { sharedWorkspaceConcurrency: "allow" },
      }),
    ).toBe("serialize");
    // A disabled project policy contributes no value, so the gated issue value falls through to "auto".
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: false, sharedWorkspaceConcurrency: "serialize", allowIssueOverride: false },
        issueSettings: { sharedWorkspaceConcurrency: "allow" },
      }),
    ).toBe("auto");
  });

  it("respects allowIssueOverride=true/omitted: issue shared-workspace concurrency still wins", () => {
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: true, sharedWorkspaceConcurrency: "serialize", allowIssueOverride: true },
        issueSettings: { sharedWorkspaceConcurrency: "allow" },
      }),
    ).toBe("allow");
    expect(
      resolveSharedWorkspaceConcurrency({
        projectPolicy: { enabled: true, sharedWorkspaceConcurrency: "serialize" },
        issueSettings: { sharedWorkspaceConcurrency: "allow" },
      }),
    ).toBe("allow");
  });

  it("validates the shared-workspace concurrency enum on project and issue settings", () => {
    expect(projectExecutionWorkspacePolicySchema.parse({
      enabled: true,
      sharedWorkspaceConcurrency: "auto",
    }).sharedWorkspaceConcurrency).toBe("auto");
    expect(issueExecutionWorkspaceSettingsSchema.parse({
      sharedWorkspaceConcurrency: "allow",
    }).sharedWorkspaceConcurrency).toBe("allow");
    expect(projectExecutionWorkspacePolicySchema.safeParse({
      enabled: true,
      sharedWorkspaceConcurrency: "parallel",
    }).success).toBe(false);
  });

  it("respects allowIssueOverride=false: project defaultMode wins over issue mode", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: { enabled: true, defaultMode: "shared_workspace", allowIssueOverride: false },
        issueSettings: { mode: "isolated_workspace" },
        legacyUseProjectWorkspace: null,
      }),
    ).toBe("shared_workspace");
  });

  it("respects allowIssueOverride=true: issue mode still wins", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: { enabled: true, defaultMode: "shared_workspace", allowIssueOverride: true },
        issueSettings: { mode: "isolated_workspace" },
        legacyUseProjectWorkspace: null,
      }),
    ).toBe("isolated_workspace");
  });

  it("respects allowIssueOverride omitted: issue mode still wins (byte-identical to today)", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: { enabled: true, defaultMode: "shared_workspace" },
        issueSettings: { mode: "isolated_workspace" },
        legacyUseProjectWorkspace: null,
      }),
    ).toBe("isolated_workspace");
  });

  it("accepts an existing-branch pin only with isolated mode and a git_worktree strategy", () => {
    expect(issueExecutionWorkspaceSettingsSchema.parse({
      mode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        existingBranch: "PAP-14380-salvage-pap-9514",
      },
    }).workspaceStrategy?.existingBranch).toBe("PAP-14380-salvage-pap-9514");

    // Fail closed at the contract layer: an exact-branch pin outside an
    // isolated git worktree could silently land in the shared checkout.
    expect(issueExecutionWorkspaceSettingsSchema.safeParse({
      workspaceStrategy: { type: "git_worktree", existingBranch: "some-branch" },
    }).success).toBe(false);
    expect(issueExecutionWorkspaceSettingsSchema.safeParse({
      mode: "shared_workspace",
      workspaceStrategy: { type: "git_worktree", existingBranch: "some-branch" },
    }).success).toBe(false);
    expect(issueExecutionWorkspaceSettingsSchema.safeParse({
      mode: "isolated_workspace",
      workspaceStrategy: { type: "project_primary", existingBranch: "some-branch" },
    }).success).toBe(false);
    expect(issueExecutionWorkspaceSettingsSchema.safeParse({
      mode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        existingBranch: "some-branch",
        branchTemplate: "{{issue.identifier}}-{{slug}}",
      },
    }).success).toBe(false);

    for (const invalidBranch of ["-leading-dash", "a..b", "has space", "ends/", "back\\slash", "a.lock", "../escape"]) {
      expect(issueExecutionWorkspaceSettingsSchema.safeParse({
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", existingBranch: invalidBranch },
      }).success).toBe(false);
    }
  });

  it("carries the existing-branch pin through issue settings parsing", () => {
    expect(
      parseIssueExecutionWorkspaceSettings({
        mode: "isolated_workspace",
        workspaceStrategy: { type: "git_worktree", existingBranch: " PAP-14754-run-redaction " },
      })?.workspaceStrategy,
    ).toEqual({ type: "git_worktree", existingBranch: "PAP-14754-run-redaction" });
  });

  it("admits a fresh isolated continuation of a projectless task whose binding the fallback cleared", () => {
    const issue = { projectId: null, projectWorkspaceId: null, executionWorkspaceId: null,
      executionWorkspacePreference: "reuse_existing" };
    expect(isUnrunnableWorktreeCombo({ issue, resolvedMode: "isolated_workspace", resolvedStrategy: "git_worktree" })).toBe(true);
    expect(isUnrunnableWorktreeCombo({ issue, resolvedMode: "isolated_workspace", resolvedStrategy: "git_worktree",
      freshIsolatedContinuation: true })).toBe(false);
  });

  it("centralizes unrunnable isolated worktree detection", () => {
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "isolated_workspace",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(true);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: "project-1",
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "isolated_workspace",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(false);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: "workspace-1",
          executionWorkspacePreference: "reuse_existing",
        },
        resolvedMode: "isolated_workspace",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(false);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "shared_workspace",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(false);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "agent_default",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(false);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "operator_branch",
        resolvedStrategy: "git_worktree",
      }),
    ).toBe(true);
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: "isolated_workspace",
        resolvedStrategy: "git_worktree",
        hasResolvablePriorSessionWorkspace: true,
      }),
    ).toBe(false);
  });

  it("canAgentSatisfyIssueWorkspaceSettings rejects isolated git_worktree with no project or reusable workspace", () => {
    // The exact live case from SUP-13078: isolated_workspace + git_worktree, no project,
    // no project workspace, no reusable execution workspace → agent_home fallback → refusal.
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } },
        projectPolicy: null,
      }),
    ).toBe(false);
  });

  it("canAgentSatisfyIssueWorkspaceSettings rejects isolated issue with project policy git_worktree but no project binding", () => {
    // The issue's executionWorkspaceSettings has mode: isolated_workspace but no workspaceStrategy.
    // The project policy specifies workspaceStrategy: { type: "git_worktree" }.
    // The issue has no projectId, so no project workspace is available → agent_home fallback → refusal.
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        projectPolicy: {
          enabled: true,
          defaultMode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree" },
          allowIssueOverride: true,
        },
      }),
    ).toBe(false);
  });

  it("canAgentSatisfyIssueWorkspaceSettings accepts isolated git_worktree when a project is bound", () => {
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: "project-1",
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } },
        projectPolicy: null,
      }),
    ).toBe(true);
  });

  it("canAgentSatisfyIssueWorkspaceSettings accepts isolated git_worktree when a reusable workspace is bound", () => {
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: "workspace-1",
          executionWorkspacePreference: "reuse_existing",
        },
        executionWorkspaceSettings: { mode: "isolated_workspace", workspaceStrategy: { type: "git_worktree" } },
        projectPolicy: null,
      }),
    ).toBe(true);
  });

  it("canAgentSatisfyIssueWorkspaceSettings accepts non-worktree modes unconditionally", () => {
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "shared_workspace" },
        projectPolicy: null,
      }),
    ).toBe(true);
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "agent_default" },
        projectPolicy: null,
      }),
    ).toBe(true);
  });

  it("canAgentSatisfyIssueWorkspaceSettings accepts operator_branch with no project when a prior session workspace is resolvable", () => {
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "operator_branch", workspaceStrategy: { type: "git_worktree" } },
        projectPolicy: null,
        hasResolvablePriorSessionWorkspace: true,
      }),
    ).toBe(true);
  });

  it("dispatch precedence resolves an isolated_workspace issue with no explicit strategy to git_worktree", () => {
    // Pins the fact that falsified SUP-13105's premise: buildExecutionWorkspaceAdapterConfig
    // supplies { type: "git_worktree" } as its final fallback whenever hasWorkspaceControl is
    // true, and `mode` alone sets issueHasWorkspaceOverrides. So the strategy the predicate
    // derives for SUP-12986's `{"mode":"isolated_workspace"}` is git_worktree — it was never
    // "blind to git_worktree", which is why sourcing the strategy from the bound workspace row
    // instead could not change any outcome.
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {},
      projectPolicy: null,
      issueSettings: { mode: "isolated_workspace" },
      mode: "isolated_workspace",
      legacyUseProjectWorkspace: null,
    });
    expect(resolveEffectiveWorkspaceStrategyType("isolated_workspace", config)).toBe("git_worktree");
    // The same input through resolvePinnedIssueWorkspaceStrategyType — the resolver the
    // predicate does NOT use — returns project_primary. That divergence is the trap.
    expect(
      resolvePinnedIssueWorkspaceStrategyType({
        mode: "isolated_workspace",
        issueSettings: { mode: "isolated_workspace" },
      }),
    ).toBe("project_primary");
  });

  it("with no bound workspace and no reusable binding, returns incapable when projectId/projectWorkspaceId are null (SUP-13100 AC3)", () => {
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        projectPolicy: null,
        hasResolvablePriorSessionWorkspace: false,
      }),
    ).toBe(false);
  });

  it("a bound reuse_existing binding alone makes the issue capable (SUP-13100 consume contract)", () => {
    // The derived strategy here IS git_worktree (see the dispatch-precedence test above) and
    // projectId/projectWorkspaceId are both null, so isUnrunnableWorktreeCombo reaches its
    // reusable-workspace check — and the binding short-circuits it to capable. That
    // short-circuit, not the strategy, is what decides every bound issue.
    expect(
      canAgentSatisfyIssueWorkspaceSettings({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: "workspace-1",
          executionWorkspacePreference: "reuse_existing",
        },
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        projectPolicy: null,
      }),
    ).toBe(true);
  });

  it("mirrors runtime default (project_primary) when pinned settings omit strategy type", () => {
    // Mode-only pin without explicit workspaceStrategy.type → same project_primary default as runtime.
    expect(
      resolvePinnedIssueWorkspaceStrategyType({
        mode: "isolated_workspace",
        issueSettings: { mode: "isolated_workspace" },
      }),
    ).toBe("project_primary");
    // Explicit strategy type is always respected.
    expect(
      resolvePinnedIssueWorkspaceStrategyType({
        mode: "isolated_workspace",
        issueSettings: {
          mode: "isolated_workspace",
          workspaceStrategy: { type: "git_worktree" },
        },
      }),
    ).toBe("git_worktree");
    expect(
      resolvePinnedIssueWorkspaceStrategyType({
        mode: "isolated_workspace",
        issueSettings: {
          mode: "isolated_workspace",
          workspaceStrategy: { type: "project_primary" },
        },
      }),
    ).toBe("project_primary");
  });

  it("falls back to project policy before legacy project-workspace compatibility flag", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: { enabled: true, defaultMode: "isolated_workspace" },
        issueSettings: null,
        legacyUseProjectWorkspace: false,
      }),
    ).toBe("isolated_workspace");
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: null,
        issueSettings: null,
        legacyUseProjectWorkspace: false,
      }),
    ).toBe("agent_default");
  });

  it("applies project policy strategy and runtime defaults when isolation is enabled", () => {
    const result = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        workspaceStrategy: { type: "project_primary" },
      },
      projectPolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/main",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
          runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        },
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
      issueSettings: null,
      mode: "isolated_workspace",
      legacyUseProjectWorkspace: null,
    });

    expect(result.workspaceStrategy).toEqual({
      type: "git_worktree",
      baseRef: "origin/main",
      provisionCommand: "bash ./scripts/provision-worktree.sh",
      runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
    });
    expect(result.workspaceRuntime).toEqual({
      services: [{ name: "web", command: "pnpm dev" }],
    });
  });

  it("respects allowIssueOverride=false: project strategy/runtime win over issue overrides", () => {
    const result = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        workspaceStrategy: { type: "project_primary" },
      },
      projectPolicy: {
        enabled: true,
        defaultMode: "isolated_workspace",
        allowIssueOverride: false,
        workspaceStrategy: {
          type: "git_worktree",
          baseRef: "origin/main",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
        },
        workspaceRuntime: {
          services: [{ name: "web", command: "pnpm dev" }],
        },
      },
      issueSettings: {
        mode: "isolated_workspace",
        workspaceStrategy: { type: "cloud_sandbox" },
        workspaceRuntime: { services: [{ name: "api", command: "pnpm start" }] },
      },
      mode: "isolated_workspace",
      legacyUseProjectWorkspace: null,
    });

    expect(result.workspaceStrategy).toEqual({
      type: "git_worktree",
      baseRef: "origin/main",
      provisionCommand: "bash ./scripts/provision-worktree.sh",
    });
    expect(result.workspaceRuntime).toEqual({
      services: [{ name: "web", command: "pnpm dev" }],
    });
  });

  it("merges issue-level adapter override env per key instead of replacing the agent env", () => {
    const result = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        env: {
          ZHIPU_API_KEY: { secret_ref: "zhipu-key" },
          PAPERCLIP_OPENCODE_SMALL_MODEL: "glm-4.6",
        },
      },
      adapterConfigOverrides: {
        env: { OPENCODE_CONFIG_CONTENT: "{}" },
        model: "task-model",
      },
      projectPolicy: null,
      issueSettings: null,
      mode: "agent_default",
      legacyUseProjectWorkspace: null,
    });

    expect(result.env).toEqual({
      ZHIPU_API_KEY: { secret_ref: "zhipu-key" },
      PAPERCLIP_OPENCODE_SMALL_MODEL: "glm-4.6",
      OPENCODE_CONFIG_CONTENT: "{}",
    });
    expect(result.model).toBe("task-model");
  });

  it("lets an issue-level adapter override env key win over the agent env", () => {
    const result = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        env: { SHARED_KEY: "agent-value", AGENT_ONLY: "kept" },
      },
      adapterConfigOverrides: {
        env: { SHARED_KEY: "override-value" },
      },
      projectPolicy: null,
      issueSettings: null,
      mode: "agent_default",
      legacyUseProjectWorkspace: null,
    });

    expect(result.env).toEqual({ SHARED_KEY: "override-value", AGENT_ONLY: "kept" });
  });

  it("keeps the agent env when the adapter override has no env", () => {
    const result = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {
        env: { ZHIPU_API_KEY: { secret_ref: "zhipu-key" } },
      },
      adapterConfigOverrides: { model: "task-model" },
      projectPolicy: null,
      issueSettings: null,
      mode: "agent_default",
      legacyUseProjectWorkspace: null,
    });

    expect(result.env).toEqual({ ZHIPU_API_KEY: { secret_ref: "zhipu-key" } });
    expect(result.model).toBe("task-model");
  });

  describe("partial issue workspace strategies", () => {
    const projectStrategy = {
      type: "git_worktree" as const,
      baseRef: "origin/main",
      branchTemplate: "{{issue.identifier}}-{{slug}}",
      worktreeParentDir: ".paperclip/worktrees",
      provisionCommand: "true",
      runtimeProvisionCommand: "npm run setup:runtime",
      teardownCommand: "npm run teardown",
    };

    function resolveStrategy(
      strategy: Record<string, unknown>,
      enabled = true,
    ) {
      return buildExecutionWorkspaceAdapterConfig({
        agentConfig: { workspaceStrategy: { type: "git_worktree", provisionCommand: "agent-setup" } },
        projectPolicy: parseProjectExecutionWorkspacePolicy({
          enabled,
          defaultMode: "isolated_workspace",
          workspaceStrategy: projectStrategy,
        }),
        issueSettings: parseIssueExecutionWorkspaceSettings({
          mode: "isolated_workspace",
          workspaceStrategy: strategy,
        }),
        mode: "isolated_workspace",
        legacyUseProjectWorkspace: null,
      }).workspaceStrategy;
    }

    it("retains project hooks when an issue changes only its base branch", () => {
      expect(resolveStrategy({ type: "git_worktree", baseRef: "origin/release" })).toEqual({
        ...projectStrategy,
        baseRef: "origin/release",
      });
    });

    it.each(["npm run issue-setup", "", null])("honors an explicit provisioning override of %j", (provisionCommand) => {
      expect(resolveStrategy({ type: "git_worktree", provisionCommand })).toEqual({
        ...projectStrategy,
        provisionCommand,
      });
    });

    it("preserves explicit null clears through persisted JSON parsing", () => {
      const strategy = {
        type: "git_worktree",
        baseRef: null,
        branchTemplate: null,
        worktreeParentDir: null,
        provisionCommand: null,
        runtimeProvisionCommand: null,
        teardownCommand: null,
      };
      expect(resolveStrategy(strategy)).toEqual(strategy);
    });

    it.each(["cloud_sandbox", "adapter_managed", "project_primary"])("does not carry project hooks into %s", (type) => {
      expect(resolveStrategy({ type })).toEqual({ type });
    });

    it("does not inherit a disabled project strategy", () => {
      expect(resolveStrategy({ type: "git_worktree", baseRef: "origin/release" }, false)).toEqual({
        type: "git_worktree",
        baseRef: "origin/release",
      });
      expect(resolveStrategy({}, false)).toEqual({
        type: "git_worktree",
        provisionCommand: "agent-setup",
      });
    });

    it("keeps project hooks for an exact branch pin without inheriting a branch template", () => {
      const resolved = resolveStrategy({ type: "git_worktree", existingBranch: "fix/existing" });
      expect(resolved).toEqual({
        ...projectStrategy,
        branchTemplate: undefined,
        existingBranch: "fix/existing",
      });
      expect(issueExecutionWorkspaceSettingsSchema.safeParse({
        mode: "isolated_workspace",
        workspaceStrategy: resolved,
      }).success).toBe(true);
    });

    it("does not mutate the project or issue strategy", () => {
      const issueStrategy = { type: "git_worktree" as const, baseRef: "origin/release" };
      const result = buildExecutionWorkspaceAdapterConfig({
        agentConfig: {},
        projectPolicy: { enabled: true, workspaceStrategy: Object.freeze({ ...projectStrategy }) },
        issueSettings: { workspaceStrategy: Object.freeze(issueStrategy) },
        mode: "isolated_workspace",
        legacyUseProjectWorkspace: null,
      });
      expect(result.workspaceStrategy).not.toBe(issueStrategy);
      expect(issueStrategy).toEqual({ type: "git_worktree", baseRef: "origin/release" });
      expect(projectStrategy.baseRef).toBe("origin/main");
    });
  });

  it("preserves project authorization policy for trust-preset resolution", () => {
    expect(parseProjectExecutionWorkspacePolicy({
      enabled: true,
      authorizationPolicy: {
        trustBoundary: {
          mode: "low_trust_review",
          projectIds: ["33333333-3333-4333-8333-333333333333"],
        },
      },
    })?.authorizationPolicy).toEqual({
      trustBoundary: {
        mode: "low_trust_review",
        projectIds: ["33333333-3333-4333-8333-333333333333"],
      },
    });
  });

  it("clears managed workspace strategy when issue opts out to project primary or agent default", () => {
    const baseConfig = {
      workspaceStrategy: { type: "git_worktree", branchTemplate: "{{issue.identifier}}" },
      workspaceRuntime: { services: [{ name: "web" }] },
    };

    expect(
      buildExecutionWorkspaceAdapterConfig({
        agentConfig: baseConfig,
        projectPolicy: { enabled: true, defaultMode: "isolated_workspace" },
        issueSettings: { mode: "shared_workspace" },
        mode: "shared_workspace",
        legacyUseProjectWorkspace: null,
      }).workspaceStrategy,
    ).toBeUndefined();

    const agentDefault = buildExecutionWorkspaceAdapterConfig({
      agentConfig: baseConfig,
      projectPolicy: null,
      issueSettings: { mode: "agent_default" },
      mode: "agent_default",
      legacyUseProjectWorkspace: null,
    });
    expect(agentDefault.workspaceStrategy).toBeUndefined();
    expect(agentDefault.workspaceRuntime).toBeUndefined();
  });

  it("parses persisted JSON payloads into typed project and issue workspace settings", () => {
    expect(
      parseProjectExecutionWorkspacePolicy({
        enabled: true,
        sharedWorkspaceConcurrency: "serialize",
        defaultMode: "isolated",
        workspaceStrategy: {
          type: "git_worktree",
          worktreeParentDir: ".paperclip/worktrees",
          provisionCommand: "bash ./scripts/provision-worktree.sh",
          runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
          teardownCommand: "bash ./scripts/teardown-worktree.sh",
        },
      }),
    ).toEqual({
      enabled: true,
      sharedWorkspaceConcurrency: "serialize",
      defaultMode: "isolated_workspace",
      workspaceStrategy: {
        type: "git_worktree",
        worktreeParentDir: ".paperclip/worktrees",
        provisionCommand: "bash ./scripts/provision-worktree.sh",
        runtimeProvisionCommand: "bash ./scripts/provision-runtime.sh",
        teardownCommand: "bash ./scripts/teardown-worktree.sh",
      },
    });
    expect(
      parseIssueExecutionWorkspaceSettings({
        mode: "project_primary",
        environmentId: "11111111-1111-4111-8111-111111111111",
      }),
    ).toEqual({
      mode: "shared_workspace",
    });
    expect(
      parseIssueExecutionWorkspaceSettings(
        {
          mode: "project_primary",
          environmentId: "11111111-1111-4111-8111-111111111111",
        },
        { includeEnvironmentId: true },
      ),
    ).toEqual({
      mode: "shared_workspace",
      environmentId: "11111111-1111-4111-8111-111111111111",
    });
    expect(
      parseIssueExecutionWorkspaceSettings({
        mode: "isolated_workspace",
        sharedWorkspaceConcurrency: "allow",
        networkEgress: {
          allowFqdns: ["github.com", "pypi.org"],
          allowCidrs: ["203.0.113.0/24"],
        },
      }),
    ).toEqual({
      mode: "isolated_workspace",
      sharedWorkspaceConcurrency: "allow",
      networkEgress: {
        allowFqdns: ["github.com", "pypi.org"],
        allowCidrs: ["203.0.113.0/24"],
      },
    });
  });

  it("keeps egress grants independent from isolated workspace mode", () => {
    const parsedSettings = {
      mode: "isolated_workspace" as const,
      workspaceRuntime: { image: "example/image" },
      networkEgress: {
        allowFqdns: ["github.com"],
        allowCidrs: ["203.0.113.0/24"],
      },
    };

    expect(selectEnvironmentExecutionWorkspaceSettings(parsedSettings, false)).toEqual({
      networkEgress: parsedSettings.networkEgress,
    });
    expect(selectEnvironmentExecutionWorkspaceSettings(parsedSettings, true)).toEqual(parsedSettings);
    expect(selectEnvironmentExecutionWorkspaceSettings({ mode: "isolated_workspace" }, false)).toBeNull();
  });

  it("prefers the agent default environment", () => {
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: "agent-env",
        instanceDefaultEnvironmentId: "instance-env",
        localDefaultEnvironmentId: "local-env",
      }),
    ).toEqual({
      environmentId: "agent-env",
      source: "agent",
    });
  });

  it("falls back to the instance default environment when the agent has none", () => {
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: "instance-env",
        localDefaultEnvironmentId: "local-env",
      }),
    ).toEqual({
      environmentId: "instance-env",
      source: "instance",
    });
  });

  it("falls back to the built-in local environment when neither agent nor instance selects one", () => {
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
      }),
    ).toEqual({
      environmentId: "local-env",
      source: "default",
    });
  });

  it("redirects local-landing selections to the managed sandbox under managed-sandbox-only", () => {
    // The default fallback and an explicit local selection both land on the
    // managed environment; a non-local selection stays untouched.
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toEqual({ environmentId: "managed-env", source: "managed" });
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: "local-env",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toEqual({ environmentId: "managed-env", source: "managed" });
    expect(
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: "ssh-env",
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: "managed-env",
      }),
    ).toEqual({ environmentId: "ssh-env", source: "agent" });
  });

  it("fails closed — never local — when managed-sandbox-only has no managed environment", () => {
    expect(() =>
      resolveExecutionWorkspaceEnvironmentId({
        agentDefaultEnvironmentId: null,
        instanceDefaultEnvironmentId: null,
        localDefaultEnvironmentId: "local-env",
        managedSandboxOnly: true,
        managedSandboxEnvironmentId: null,
      }),
    ).toThrow(ManagedSandboxUnavailableError);
  });

  it("maps persisted execution workspace modes back to issue settings", () => {
    expect(issueExecutionWorkspaceModeForPersistedWorkspace("isolated_workspace")).toBe("isolated_workspace");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace("operator_branch")).toBe("operator_branch");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace("shared_workspace")).toBe("shared_workspace");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace("adapter_managed")).toBe("agent_default");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace("cloud_sandbox")).toBe("agent_default");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace(null)).toBe("agent_default");
    expect(issueExecutionWorkspaceModeForPersistedWorkspace(undefined)).toBe("agent_default");
  });

  it("disables project execution workspace policy when the instance flag is off", () => {
    expect(
      gateProjectExecutionWorkspacePolicy(
        { enabled: true, defaultMode: "isolated_workspace" },
        false,
      ),
    ).toBeNull();
    expect(
      gateProjectExecutionWorkspacePolicy(
        { enabled: true, defaultMode: "isolated_workspace" },
        true,
      ),
    ).toEqual({ enabled: true, defaultMode: "isolated_workspace" });
  });
});

describe("operator default isolated execution workspaces", () => {
  const withDefault = (
    projectPolicy: Parameters<
      typeof applyDefaultIsolatedExecutionWorkspacePolicy
    >[0]["projectPolicy"],
    hasProjectWorkspace = true,
    defaultIsolatedWorkspacesEnabled = true,
  ) =>
    applyDefaultIsolatedExecutionWorkspacePolicy({
      projectPolicy,
      defaultIsolatedWorkspacesEnabled,
      hasProjectWorkspace,
    });

  it("substitutes an isolated policy for a project that stores none", () => {
    expect(withDefault(null)).toEqual({
      enabled: true,
      defaultMode: "isolated_workspace",
    });
  });

  it("leaves everything alone while the operator default is off", () => {
    expect(withDefault(null, true, false)).toBeNull();
  });

  it("keeps a task that has no project on its existing behavior", () => {
    // Isolation needs a repository to cut a worktree from. A project-less task
    // (agent chat, for example) must not be pulled into worktree mode.
    expect(withDefault(null, false)).toBeNull();
  });

  it("keeps a project without a configured workspace on its existing behavior", () => {
    const projectPolicy = withDefault(null, false);
    expect(projectPolicy).toBeNull();
    expect(resolveExecutionWorkspaceMode({
      projectPolicy,
      issueSettings: null,
      legacyUseProjectWorkspace: null,
    })).toBe("shared_workspace");
    expect(withDefault({ enabled: true, defaultMode: "isolated_workspace" }, false))
      .toEqual({ enabled: true, defaultMode: "isolated_workspace" });
  });

  it("never overrides a policy the project already stores", () => {
    expect(withDefault({ enabled: true, defaultMode: "shared_workspace" })).toEqual({
      enabled: true,
      defaultMode: "shared_workspace",
    });
    // `enabled: false` is a tenant decision to stay on the shared checkout,
    // not an absent policy to fill in.
    expect(withDefault({ enabled: false })).toEqual({ enabled: false });
  });

  it("resolves an unpolicied project's tasks to an isolated workspace", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: withDefault(null),
        issueSettings: null,
        legacyUseProjectWorkspace: null,
      }),
    ).toBe("isolated_workspace");
  });

  it("still lets an explicit issue setting win over the operator default", () => {
    expect(
      resolveExecutionWorkspaceMode({
        projectPolicy: withDefault(null),
        issueSettings: { mode: "shared_workspace" },
        legacyUseProjectWorkspace: null,
      }),
    ).toBe("shared_workspace");
  });

  it("keeps mode and strategy coherent for the substituted policy", () => {
    // Substituting a policy (rather than moving the terminal fallback) is what
    // makes `hasWorkspaceControl` true, so the default git_worktree strategy is
    // supplied instead of leaving isolated mode on a project_primary strategy.
    const projectPolicy = withDefault(null);
    const mode = resolveExecutionWorkspaceMode({
      projectPolicy,
      issueSettings: null,
      legacyUseProjectWorkspace: null,
    });
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {},
      projectPolicy,
      issueSettings: null,
      mode,
      legacyUseProjectWorkspace: null,
    });
    expect(resolveEffectiveWorkspaceStrategyType(mode, config)).toBe("git_worktree");
  });

  it("does not strand a project-less task as an unrunnable worktree", () => {
    const projectPolicy = withDefault(null, false);
    const mode = resolveExecutionWorkspaceMode({
      projectPolicy,
      issueSettings: null,
      legacyUseProjectWorkspace: null,
    });
    const config = buildExecutionWorkspaceAdapterConfig({
      agentConfig: {},
      projectPolicy,
      issueSettings: null,
      mode,
      legacyUseProjectWorkspace: null,
    });
    expect(
      isUnrunnableWorktreeCombo({
        issue: {
          projectId: null,
          projectWorkspaceId: null,
          executionWorkspaceId: null,
          executionWorkspacePreference: null,
        },
        resolvedMode: mode,
        resolvedStrategy: resolveEffectiveWorkspaceStrategyType(mode, config),
      }),
    ).toBe(false);
  });
});

// SUP-24409 (RA round 2 on PR 1214): the branches no card may claim as its own delivery branch.
// The standard protected classes hold with NO configuration at all; configured default refs only add to them.
describe("isProtectedDeliveryBranch", () => {
  it.each([
    "main", "Main", "MASTER", "master", "refs/heads/main", " main ", "main/",
    "release/1.2", "release/2026.11", "release/1.2/", "releases/v1", "hotfix/urgent", "Hotfix/x",
    "fold/tea-patches-v2026.722.0", "fold/anything", "refs/heads/fold/x", "fold-sync/2026.11",
  ])("protects %s without any configuration", (branch) => {
    expect(isProtectedDeliveryBranch({ branch })).toBe(true);
    expect(isProtectedDeliveryBranch({ branch, defaultRefs: [] })).toBe(true);
  });

  it.each([
    "SUP-24405-own-work", "fm/paperclip-1067-residuals-followup", "feature/main", "mainline", "main-fix",
    "release", "releases", "hotfix", "folder/x", "fold-syncx/1", "my-fold/x", "develop",
  ])("leaves the feature branch %s alone", (branch) => {
    expect(isProtectedDeliveryBranch({ branch, defaultRefs: [null, undefined, ""] })).toBe(false);
  });

  it.each([
    ["trunk", "trunk"],
    ["trunk", "origin/trunk"],
    ["trunk", "upstream/trunk"],
    ["trunk", "refs/heads/trunk"],
    ["trunk", "refs/remotes/origin/trunk"],
    ["trunk", " Trunk "],
    ["Trunk", "trunk"],
    ["refs/heads/trunk", "trunk/"],
  ])("protects %s when the repo's default ref is stored as %j", (branch, ref) => {
    expect(isProtectedDeliveryBranch({ branch, defaultRefs: [null, ref] })).toBe(true);
    expect(isProtectedDeliveryBranch({ branch })).toBe(false);
  });

  it("protects every branch on a project_primary row, and only there", () => {
    expect(isProtectedDeliveryBranch({ branch: "SUP-1-own-work", workspaceMode: "project_primary" })).toBe(true);
    expect(isProtectedDeliveryBranch({ branch: "SUP-1-own-work", workspaceMode: "isolated_workspace" })).toBe(false);
    expect(isProtectedDeliveryBranch({ branch: "SUP-1-own-work", workspaceMode: null })).toBe(false);
  });

  it("reads a refs/heads/<x> ref as exactly the local branch x, not its last segment", () => {
    expect(isProtectedDeliveryBranch({ branch: "team/trunk", defaultRefs: ["refs/heads/team/trunk"] })).toBe(true);
    expect(isProtectedDeliveryBranch({ branch: "trunk", defaultRefs: ["refs/heads/team/trunk"] })).toBe(false);
    expect(isProtectedDeliveryBranch({ branch: "trunk", defaultRefs: ["refs/remotes/origin/team/trunk"] })).toBe(false);
    expect(isProtectedDeliveryBranch({ branch: "team/trunk", defaultRefs: ["refs/remotes/origin/team/trunk"] })).toBe(true);
    // A bare ref with a slash may be a remote-tracking name or a namespaced local branch: both read as protected.
    expect(isProtectedDeliveryBranch({ branch: "team/trunk", defaultRefs: ["team/trunk"] })).toBe(true);
  });
});

 describe("task-scoped low-trust environment", () => {
  it("uses the explicit phone-task sandbox while preserving ordinary agent defaults", () => {
    const defaults = {agentDefaultEnvironmentId: "agent-env", instanceDefaultEnvironmentId: "instance-env", localDefaultEnvironmentId: "local-env"};
    expect(resolveExecutionWorkspaceEnvironmentId({...defaults, lowTrustIssueEnvironmentId: "phone-sandbox"})).toEqual({environmentId: "phone-sandbox", source: "issue"});
    expect(resolveExecutionWorkspaceEnvironmentId(defaults)).toEqual({environmentId: "agent-env", source: "agent"});
  });
});
