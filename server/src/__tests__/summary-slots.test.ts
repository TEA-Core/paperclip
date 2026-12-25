import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readdir, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  documentRevisions,
  documents,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueRecoveryActions,
  issues, issueComments,
  projectWorkspaces,
  projects,
  summarySlots,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { writeSummarySlotSchema, type WriteSummarySlotResponse } from "@paperclipai/shared";
import {
  assertSummaryGenerationTokenMinted,
  GENERATION_ISSUE_ID_PLACEHOLDER,
  resolveSummaryGenerationReturnAssignee,
  summarySlotService,
  type SummarySlotSelectorInput,
} from "../services/summary-slots.ts";
import {
  applyIssueExecutionPolicyTransition,
  normalizeIssueExecutionPolicy,
} from "../services/issue-execution-policy.ts";
import { withBuiltInAgentMarker } from "../lib/built-in-agent-metadata.ts";
import { issueService } from "../services/issues.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import { cwdIsGitRepo, isProjectSummaryWorkspaceReuse, provisionNonGitSummaryDirectory, restoreArchivedProjectSummaryWorkspace } from "../services/summary-slot-workspace.ts";
import { executionWorkspaceService } from "../services/execution-workspaces.ts";
import { cleanupExecutionWorkspaceArtifacts } from "../services/workspace-runtime.ts";
import { deleteReclaimedSummaryWorkspaceRow, SUMMARY_NONGIT_METADATA_KEY, summaryNonGitDirectory, summaryNonGitRoot } from "../services/summary-non-git-path.ts";

const execFileAsync = promisify(execFile);

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function issuePrefix(id: string) {
  return `T${id.replace(/-/g, "").slice(0, 6).toUpperCase()}`;
}

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres summary-slot tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describe("assertSummaryGenerationTokenMinted (SUP-17156 fail-closed mint guard)", () => {
  const issueId = "3f0c1a2e-5b6d-4e7f-8a9b-0c1d2e3f4a5b";

  function tokenDescription(generationIssueId: unknown): string {
    return [
      "Generate the project summary.",
      "",
      "```json",
      JSON.stringify({ scopeKind: "project", scopeId: "scope", slotKey: "header", generationIssueId }, null, 2),
      "```",
    ].join("\n");
  }

  it("accepts a token block carrying the issue's own UUID", () => {
    expect(() => assertSummaryGenerationTokenMinted(tokenDescription(issueId), issueId)).not.toThrow();
  });

  it("rejects a description that still contains the NEW-ISSUE-ID-PLACEHOLDER literal", () => {
    expect(() =>
      assertSummaryGenerationTokenMinted(
        tokenDescription(GENERATION_ISSUE_ID_PLACEHOLDER),
        issueId,
      ),
    ).toThrow("still contains the NEW-ISSUE-ID-PLACEHOLDER literal");
  });

  it("rejects a non-UUID generationIssueId at mint time instead of creating an assignable issue", () => {
    expect(() => assertSummaryGenerationTokenMinted(tokenDescription("not-a-uuid"), issueId)).toThrow(
      "must carry the real generation issue UUID",
    );
  });

  it("rejects a UUID that does not match the issued issue id", () => {
    const otherId = "9e8d7c6b-5a4f-4321-89ab-cdef01234567";
    expect(() => assertSummaryGenerationTokenMinted(tokenDescription(otherId), issueId)).toThrow(
      "must carry the real generation issue UUID",
    );
  });

  it("rejects a null or missing generationIssueId in the token", () => {
    expect(() => assertSummaryGenerationTokenMinted(tokenDescription(null), issueId)).toThrow(
      "must carry the real generation issue UUID",
    );
    expect(() =>
      assertSummaryGenerationTokenMinted("no token block at all", issueId),
    ).toThrow("must carry the real generation issue UUID");
  });
});

describeEmbeddedPostgres("summary slot service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-summary-slots-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(summarySlots);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issueRecoveryActions);
    await db.delete(executionWorkspaces);
    await db.delete(projectWorkspaces);
    await db.delete(projects);
    await db.delete(activityLog);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: issuePrefix(companyId),
      defaultResponsibleUserId: "responsible-user",
    });
    return companyId;
  }

  async function seedProject(companyId: string) {
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Paperclip App" });
    return projectId;
  }

  async function seedProjectWorkspace(companyId: string, projectId: string) {
    const projectWorkspaceId = randomUUID();
    await db.insert(projectWorkspaces).values({
      id: projectWorkspaceId,
      companyId,
      projectId,
      name: "Primary workspace",
    });
    return projectWorkspaceId;
  }

  async function seedExecutionWorkspace(
    companyId: string,
    projectId: string,
    projectWorkspaceId: string | null = null,
  ) {
    const executionWorkspaceId = randomUUID();
    await db.insert(executionWorkspaces).values({
      id: executionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId,
      mode: "isolated_workspace",
      strategyType: "git_worktree",
      name: `Execution workspace ${executionWorkspaceId}`,
    });
    return executionWorkspaceId;
  }

  async function seedSummarizer(companyId: string, ready = true) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Summarizer",
      role: "general",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: ready ? { model: "gpt-5.4" } : {},
      metadata: withBuiltInAgentMarker(null, { key: "summarizer", featureKeys: ["summarizer"] }),
    });
    return agentId;
  }

  async function seedPlainAgent(companyId: string) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Coder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: { model: "gpt-5.4" },
    });
    return agentId;
  }

  async function seedRun(companyId: string, agentId: string, issueId?: string) {
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      // Finalization attributes the slot's surviving revision back to the issue that
      // drove it via the writing run's context snapshot (see
      // summary-slot-finalization.ts). Name the driving issue so a real write is
      // correctly classified as this generation's own.
      contextSnapshot: issueId ? { issueId } : {},
    });
    return runId;
  }

  function projectSelector(companyId: string, projectId: string) {
    return { companyId, scopeKind: "project", slotKey: "header", scopeId: projectId };
  }

  function executionWorkspaceSelector(companyId: string, executionWorkspaceId: string) {
    return {
      companyId,
      scopeKind: "execution_workspace",
      slotKey: "header",
      scopeId: executionWorkspaceId,
    };
  }

  describe("reads and target visibility", () => {
    it("returns an empty slot state before any generation", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const svc = summarySlotService(db);
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result).toEqual({ slot: null, document: null, generatingIssue: null });
    });

    it("rejects targets that do not exist in the company", async () => {
      const companyId = await seedCompany();
      const svc = summarySlotService(db);
      await expect(svc.getSlot(projectSelector(companyId, randomUUID()))).rejects.toMatchObject({
        status: 404,
      });
    });

    it("rejects a project owned by another company (company scoping)", async () => {
      const companyId = await seedCompany();
      const otherCompanyId = await seedCompany();
      const foreignProjectId = await seedProject(otherCompanyId);
      const svc = summarySlotService(db);
      await expect(svc.getSlot(projectSelector(companyId, foreignProjectId))).rejects.toMatchObject({
        status: 404,
      });
    });

    it("rejects an execution workspace owned by another company", async () => {
      const companyId = await seedCompany();
      const otherCompanyId = await seedCompany();
      const otherProjectId = await seedProject(otherCompanyId);
      const foreignExecutionWorkspaceId = await seedExecutionWorkspace(otherCompanyId, otherProjectId);
      const svc = summarySlotService(db);

      await expect(
        svc.getSlot(executionWorkspaceSelector(companyId, foreignExecutionWorkspaceId)),
      ).rejects.toMatchObject({ status: 404 });
    });

    it("rejects a workspaces_overview selector that carries a scopeId", async () => {
      const companyId = await seedCompany();
      const svc = summarySlotService(db);
      await expect(
        svc.getSlot({ companyId, scopeKind: "workspaces_overview", slotKey: "header", scopeId: randomUUID() }),
      ).rejects.toMatchObject({ status: 422 });
    });
  });

  describe("generate", () => {
    it("fails when the Summarizer built-in is not configured", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const svc = summarySlotService(db);
      await expect(
        svc.generate(projectSelector(companyId, projectId), { userId: "board-user" }),
      ).rejects.toMatchObject({ status: 422, details: { code: "summarizer_not_configured" } });
    });

    it("creates a summarizer task, links it, and marks the slot generating", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const otherProjectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      await db.insert(issues).values([
        {
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-101`,
          issueNumber: 101,
          title: "Waiting on board approval",
          status: "blocked",
          priority: "high",
        },
        {
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-102`,
          issueNumber: 102,
          title: "Implement summary cards",
          status: "in_progress",
          priority: "medium",
        },
        {
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-103`,
          issueNumber: 103,
          title: "Ship the previous summary",
          status: "done",
          priority: "low",
        },
        {
          companyId,
          projectId: otherProjectId,
          identifier: `${issuePrefix(companyId)}-104`,
          issueNumber: 104,
          title: "Other project issue",
          status: "blocked",
          priority: "critical",
        },
      ]);

      const result = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      expect(result.alreadyGenerating).toBe(false);
      expect(result.slot.status).toBe("generating");
      expect(result.slot.generatingIssueId).toBe(result.generatingIssue.id);

      const issueRow = await db
        .select()
        .from(issues)
        .where(eq(issues.id, result.generatingIssue.id))
        .then((rows) => rows[0]!);
      expect(issueRow.assigneeAgentId).toBe(summarizerAgentId);
      expect(issueRow.companyId).toBe(companyId);
      expect(issueRow.title).toMatch(/^Summarize project on \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);
      expect(issueRow.hiddenAt).toBeInstanceOf(Date);
      expect(issueRow.description).toContain(
        '"generationIssueId": "' + result.generatingIssue.id + '"',
      );
      expect(issueRow.description).toContain("Call `/summarize-status`");
      expect(issueRow.description).not.toContain("Follow the Summarizer skill");
      expect(issueRow.description).toContain(
        `GET /api/companies/${companyId}/summary-slots/project/header?scopeId=${projectId}`,
      );
      expect(issueRow.description).not.toContain(
        "do not call the revisions or issues-list endpoints",
      );
      expect(issueRow.description).toContain(
        `PUT /api/companies/${companyId}/summary-slots/project/header`,
      );
      expect(issueRow.description).toContain(
        "opens with the 1–3 specific, concrete, actionable items",
      );
      expect(issueRow.description).toContain("unblock this work");
      expect(issueRow.description).toContain(
        "read whatever issues you need to understand the state",
      );
      expect(issueRow.description).toContain(
        "a reader who has not memorized issue ids or threads",
      );
      expect(issueRow.description).toContain(
        "a trailing list of issue links or any link dump",
      );
      expect(issueRow.description).toContain("Not a task list");
      expect(issueRow.description).toContain(
        "first plain-text `STATUS:` line immediately",
      );
      expect(issueRow.description).toContain("sentinel-wrapped summary draft");
      expect(issueRow.description).toContain("## Prebuilt scope snapshot");
      expect(issueRow.description).toContain("### Blocked");
      expect(issueRow.description).toContain("Waiting on board approval");
      expect(issueRow.description).toContain("### In progress");
      expect(issueRow.description).toContain("Implement summary cards");
      expect(issueRow.description).toContain("### Recently done");
      expect(issueRow.description).toContain("Ship the previous summary");
      expect(issueRow.description).toContain(`/${issuePrefix(companyId)}/issues/`);
      expect(issueRow.description).not.toContain("/PAP/issues/");
      expect(issueRow.description).not.toContain("Other project issue");
    });

    it("mints the token block with the issue's own UUID and no template placeholder (SUP-17156)", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const result = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      const issueRow = await db
        .select()
        .from(issues)
        .where(eq(issues.id, result.generatingIssue.id))
        .then((rows) => rows[0]!);
      expect(issueRow.description).not.toContain(GENERATION_ISSUE_ID_PLACEHOLDER);
      const tokenMatch = issueRow.description?.match(/```json\n([\s\S]*?)\n```/);
      expect(tokenMatch).not.toBeNull();
      const token = JSON.parse(tokenMatch![1]) as Record<string, unknown>;
      expect(token.scopeKind).toBe("project");
      expect(token.scopeId).toBe(projectId);
      expect(token.slotKey).toBe("header");
      expect(token.generationIssueId).toBe(issueRow.id);
      expect(result.slot.generatingIssueId).toBe(issueRow.id);
      expect(result.generatingIssue.id).toBe(issueRow.id);
    });

    it("does not label the token block as the PUT request body and documents the actual body shape", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const result = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const issueRow = await db
        .select()
        .from(issues)
        .where(eq(issues.id, result.generatingIssue.id))
        .then((rows) => rows[0]!);
      const description = issueRow.description!;

      // The token block must NOT be labelled as the write payload / request body.
      expect(description).not.toContain("Use this write payload:");
      // It IS explicitly labelled as not the request body.
      expect(description).toContain("NOT the request body");

      // The PUT body fields are documented with markdown as the only required one.
      expect(description).toContain("`markdown` (string, required)");
      expect(description).toContain("unknown fields are rejected");

      // The write route shows scopeId resolution (matching the read route discipline).
      expect(description).toContain(
        `PUT /api/companies/${companyId}/summary-slots/project/header?scopeId=${projectId}`,
      );

      // The token is still parseable by the same regex the server uses.
      const tokenMatch = description.match(/```json\n([\s\S]*?)\n```/);
      expect(tokenMatch).not.toBeNull();
      const token = JSON.parse(tokenMatch![1]);
      expect(token).toEqual({
        scopeKind: "project",
        scopeId: projectId,
        slotKey: "header",
        generationIssueId: result.generatingIssue.id,
      });

      // The documented body shape round-trips through writeSummarySlotSchema.
      const body = {
        markdown: "Test summary",
        generationIssueId: result.generatingIssue.id,
        baseRevisionId: null,
        model: "test-model",
      };
      expect(() => writeSummarySlotSchema.parse(body)).not.toThrow();

      // Unknown fields (the token keys sent as a body) are rejected.
      expect(() =>
        writeSummarySlotSchema.parse({ ...body, scopeKind: "project", slotKey: "header" }),
      ).toThrow();
    });

    it("keeps summaries and snapshots isolated between execution workspaces", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const projectWorkspaceId = await seedProjectWorkspace(companyId, projectId);
      const firstExecutionWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
      const secondExecutionWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      await db.insert(issues).values([
        {
          companyId,
          projectId,
          projectWorkspaceId,
          executionWorkspaceId: firstExecutionWorkspaceId,
          identifier: `${issuePrefix(companyId)}-201`,
          issueNumber: 201,
          title: "First workspace task",
          status: "in_progress",
          priority: "medium",
        },
        {
          companyId,
          projectId,
          projectWorkspaceId,
          executionWorkspaceId: secondExecutionWorkspaceId,
          identifier: `${issuePrefix(companyId)}-202`,
          issueNumber: 202,
          title: "Second workspace task",
          status: "blocked",
          priority: "high",
        },
      ]);

      const firstSelector = executionWorkspaceSelector(companyId, firstExecutionWorkspaceId);
      const secondSelector = executionWorkspaceSelector(companyId, secondExecutionWorkspaceId);
      const generated = await svc.generate(firstSelector, { userId: "board-user" });

      expect(generated.slot).toMatchObject({
        scopeKind: "execution_workspace",
        scopeId: firstExecutionWorkspaceId,
        status: "generating",
      });
      const generationIssue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generated.generatingIssue.id))
        .then((rows) => rows[0]!);
      expect(generationIssue.description).toContain("First workspace task");
      expect(generationIssue.description).not.toContain("Second workspace task");
      expect(generationIssue.description).toContain('"scopeKind": "execution_workspace"');
      expect(generationIssue.description).toContain(`"scopeId": "${firstExecutionWorkspaceId}"`);
      await expect(svc.getSlot(secondSelector)).resolves.toEqual({
        slot: null,
        document: null,
        generatingIssue: null,
      });
    });

    it("dedupes concurrent generate clicks without creating an orphan task", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const [first, second] = await Promise.all([
        svc.generate(projectSelector(companyId, projectId), { userId: "board-user" }),
        svc.generate(projectSelector(companyId, projectId), { userId: "board-user" }),
      ]);

      expect(second.generatingIssue.id).toBe(first.generatingIssue.id);
      expect([first.alreadyGenerating, second.alreadyGenerating].sort()).toEqual([false, true]);

      const issueRows = await db.select().from(issues).where(eq(issues.companyId, companyId));
      expect(issueRows).toHaveLength(1);

      // The surviving issue's token block must carry its own UUID after the
      // dedup-path backfill (SUP-17156).
      const surviving = issueRows[0]!;
      expect(surviving.description).not.toContain(GENERATION_ISSUE_ID_PLACEHOLDER);
      const tokenMatch = surviving.description?.match(/```json\n([\s\S]*?)\n```/);
      expect(tokenMatch).not.toBeNull();
      const token = JSON.parse(tokenMatch![1]) as Record<string, unknown>;
      expect(token.generationIssueId).toBe(surviving.id);
    });

    it("creates a fresh task once the previous generation task is terminal", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const first = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      await issueService(db).update(first.generatingIssue.id, { status: "done" });

      const failed = await svc.getSlot(projectSelector(companyId, projectId));
      expect(failed.slot).toMatchObject({
        status: "failed",
        generatingIssueId: null,
        failureReason: expect.stringContaining("finished without writing a summary"),
      });

      const second = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(second.alreadyGenerating).toBe(false);
      expect(second.generatingIssue.id).not.toBe(first.generatingIssue.id);
      expect(second.slot).toMatchObject({
        status: "generating",
        failureReason: null,
        generatingIssueId: second.generatingIssue.id,
      });

      const issueRows = await db.select().from(issues).where(eq(issues.companyId, companyId));
      expect(issueRows).toHaveLength(2);
    });

    it("marks the slot failed when its generation task is cancelled without a write", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      await issueService(db).update(generated.generatingIssue.id, { status: "cancelled" });

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot).toMatchObject({
        status: "failed",
        generatingIssueId: null,
        failureReason: expect.stringContaining("was cancelled before writing a summary"),
      });
    });

    it("classifies a new generation over an inherited document as failed when it never writes (stale-document regression)", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      // A PRIOR generation wrote and finished, leaving a document + last_generated_at
      // that survive across generations (upsertSlot never clears them).
      const priorDoc = await db
        .insert(documents)
        .values({
          companyId,
          format: "markdown",
          latestBody: "# Prior generation summary",
        })
        .returning()
        .then((rows) => rows[0]!);
      await db.insert(summarySlots).values({
        companyId,
        scopeKind: "project",
        slotKey: "header",
        scopeId: projectId,
        documentId: priorDoc.id,
        status: "idle",
        generatingIssueId: null,
        lastGeneratedAt: new Date("2020-01-01T00:00:00.000Z"),
      });

      // Arm a FRESH generation over the inherited slot, then cancel it without writing.
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const armed = await db
        .select()
        .from(summarySlots)
        .where(eq(summarySlots.companyId, companyId))
        .then((rows) => rows[0]!);
      // The new generation inherited the prior document + timestamp but is fresh.
      expect(armed.documentId).toBe(priorDoc.id);
      expect(armed.status).toBe("generating");

      await issueService(db).update(generated.generatingIssue.id, { status: "cancelled" });

      // A present document must NOT mark this never-written generation as `idle`.
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot).toMatchObject({
        status: "failed",
        generatingIssueId: null,
        failureReason: expect.stringContaining("was cancelled before writing a summary"),
      });
    });

    it("classifies an unwritten generation as failed when it inherits a prior generation's real write (identity regression)", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      // A PRIOR generation lands a REAL write: a document + revision + a writing run
      // whose context snapshot names that prior generation issue. This is the
      // surviving revision the next generation will inherit.
      const first = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const priorRunId = await seedRun(companyId, summarizerAgentId, first.generatingIssue.id);
      await db
        .update(issues)
        .set({ checkoutRunId: priorRunId })
        .where(eq(issues.id, first.generatingIssue.id));
      const priorWrite = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown: "# Prior generation summary",
          generationIssueId: first.generatingIssue.id,
        },
        { agentId: summarizerAgentId, runId: priorRunId },
      );
      expect(priorWrite.revision.revisionNumber).toBe(1);

      // The prior generation finished and DID write, so it finalizes to idle, leaving
      // the real revision + document that survive across generations.
      await issueService(db).update(first.generatingIssue.id, { status: "done" });
      const afterFirst = await svc.getSlot(projectSelector(companyId, projectId));
      expect(afterFirst.slot).toMatchObject({ status: "idle", documentId: afterFirst.document!.id });

      // Arm a FRESH generation over the inherited slot, then cancel it without writing.
      const second = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      // COLLISION SETUP: place the later generation's creation instant one millisecond
      // before the surviving revision's `last_generated_at`, in the prior write's
      // normalized millisecond. Under the rejected strict
      // `last_generated_at > created_at` discriminator that ordering reads as "this
      // generation wrote" and would classify it `idle`; only generation identity can
      // tell the inherited prior write from a current-generation write. The write
      // evidence (`last_generated_at`, stamped by `write()`) is NOT mutated — only the
      // later generation's creation boundary is arranged, the boundary a resubmit
      // race can produce. Setting it equal to the write (the prior review's mutated
      // setup) would make the strict `>` false and let the rejected heuristic also
      // pass, so the boundary must sit strictly before the write.
      const lastWrittenAt = afterFirst.slot!.lastGeneratedAt as Date;
      expect(lastWrittenAt).toBeInstanceOf(Date);
      await db
        .update(issues)
        .set({ createdAt: new Date(lastWrittenAt.getTime() - 1) })
        .where(eq(issues.id, second.generatingIssue.id));
      const laterGeneration = await db
        .select({ createdAt: issues.createdAt })
        .from(issues)
        .where(eq(issues.id, second.generatingIssue.id))
        .then((rows) => rows[0]!);
      // Read-back proves the normalized boundary is strictly before the write, i.e.
      // `last_generated_at > created_at` holds: the rejected strict heuristic would
      // classify this unwritten generation `idle` (wrong); identity classifies it
      // `failed` (right).
      expect(lastWrittenAt.getTime()).toBeGreaterThan(laterGeneration.createdAt.getTime());

      const armed = await db
        .select()
        .from(summarySlots)
        .where(eq(summarySlots.companyId, companyId))
        .then((rows) => rows[0]!);
      // The new generation inherited the prior document but wrote nothing.
      expect(armed.documentId).toBe(afterFirst.document!.id);
      expect(armed.status).toBe("generating");

      await issueService(db).update(second.generatingIssue.id, { status: "cancelled" });

      // The surviving revision was created by the PRIOR generation's run, not this
      // one. Identity must mark this never-written generation `failed`, not `idle` —
      // a timestamp in the same normalized millisecond as the inherited write cannot
      // tell the two apart, but the writing run's context snapshot can.
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot).toMatchObject({
        status: "failed",
        generatingIssueId: null,
        failureReason: expect.stringContaining("was cancelled before writing a summary"),
      });
    });
    it("renders per-issue lastCommentAt and the thread-check duty in the generation snapshot (SUP-23041)", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      await db.insert(issues).values([
        {
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-201`,
          issueNumber: 201,
          title: "Waiting on board approval",
          status: "blocked",
          priority: "high",
        },
        {
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-202`,
          issueNumber: 202,
          title: "Implement summary cards",
          status: "in_progress",
          priority: "medium",
        },
      ]);

      const commentedIssueId = await db
        .select({ id: issues.id })
        .from(issues)
        .where(eq(issues.identifier, `${issuePrefix(companyId)}-201`))
        .then((rows) => rows[0]!.id);
      await db.insert(issueComments).values([
        {
          companyId,
          issueId: commentedIssueId,
          authorType: "user",
          authorUserId: "board-user",
          body: "Approval is waiting.",
          createdAt: new Date("2026-11-05T12:00:00.000Z"),
        },
        {
          companyId,
          issueId: commentedIssueId,
          authorType: "user",
          authorUserId: "board-user",
          body: "Latest live update.",
          createdAt: new Date("2026-11-05T12:30:00.000Z"),
        },
        {
          companyId,
          issueId: commentedIssueId,
          authorType: "user",
          authorUserId: "board-user",
          body: "Deleted update.",
          createdAt: new Date("2026-11-05T13:00:00.000Z"),
          deletedAt: new Date("2026-11-05T14:00:00.000Z"),
        },
      ]);

      const result = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(result.alreadyGenerating).toBe(false);

      const issueRow = await db
        .select()
        .from(issues)
        .where(eq(issues.id, result.generatingIssue.id))
        .then((rows) => rows[0]!);
      expect(issueRow.description).toContain("## Prebuilt scope snapshot");
      expect(issueRow.description).toContain("lastCommentAt 2026-11-05T12:30:00.000Z");
      expect(issueRow.description).toContain("lastCommentAt null");
      expect(issueRow.description).toContain(
        "GET /api/issues/{identifier}/comments",
      );
      expect(issueRow.description).toContain(
        "substituting the issue's identifier exactly as a snapshot row prints it",
      );
      expect(issueRow.description).not.toContain(
        "GET /api/companies/{companyId}/issues/{ref}/comments",
      );
      expect(issueRow.description).toContain("snapshot is an index, not proof of what a card still owes");
      expect(issueRow.description).toContain("issue description, the card body, and the previous slot body");
      expect(issueRow.description).toContain("`lastCommentAt` makes staleness visible; it does not make a stale body safe");
      expect(issueRow.description).toContain("Do not call issue-list endpoints for listing");
      expect(issueRow.description).not.toContain("snapshot as the issue source of truth");
      expect(issueRow.description).toContain("Waiting on board approval");
      expect(issueRow.description).toContain("Implement summary cards");
    });

    describe("hidden-card annotation in the scope snapshot (SUP-24669)", () => {
      const HIDDEN_LINE = /Hidden cards excluded from the sections below: (\d+)\./;

      async function seedCard(
        companyId: string,
        projectId: string | null,
        issueNumber: number,
        overrides: Partial<typeof issues.$inferInsert> & { title: string; status: string },
      ) {
        await db.insert(issues).values({
          companyId,
          projectId,
          identifier: `${issuePrefix(companyId)}-${issueNumber}`,
          issueNumber,
          priority: "medium",
          ...overrides,
        });
      }

      async function generatedDescription(selector: SummarySlotSelectorInput) {
        const result = await summarySlotService(db).generate(selector, { userId: "board-user" });
        const row = await db
          .select()
          .from(issues)
          .where(eq(issues.id, result.generatingIssue.id))
          .then((rows) => rows[0]!);
        return row.description ?? "";
      }

      function sectionTitles(description: string, heading: string) {
        const lines = description.split("\n");
        const start = lines.indexOf(`### ${heading}`);
        const titles: string[] = [];
        for (const line of lines.slice(start + 1)) {
          if (line.trim() === "") break;
          titles.push(line.replace(/^- (?:\[[^\]]+\]\([^)]+\)|[^ ]+) — /, "").replace(/ \(.*\)$/, ""));
        }
        return titles;
      }

      it("counts exactly the hidden cards the sections exclude, and leaves section rows untouched", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        await seedSummarizer(companyId);

        const now = Date.now();
        const since = new Date(now - 2 * 3_600_000);
        const inWindow = new Date(now - 1 * 3_600_000);
        const beforeWindow = new Date(now - 3 * 3_600_000);
        await db.insert(summarySlots).values({
          companyId,
          scopeKind: "project",
          slotKey: "header",
          scopeId: projectId,
          status: "idle",
          lastGeneratedAt: since,
        });
        const hiddenAt = new Date(now - 4 * 3_600_000);

        await seedCard(companyId, projectId, 301, { title: "Visible blocked", status: "blocked" });
        await seedCard(companyId, projectId, 302, { title: "Visible progress", status: "in_progress" });
        await seedCard(companyId, projectId, 303, { title: "Visible done in window", status: "done", updatedAt: inWindow });
        await seedCard(companyId, projectId, 304, { title: "Visible done before window", status: "done", updatedAt: beforeWindow });
        // Hidden rows the sections would have listed: 2 blocked + 1 in_review + 3 in_progress + 2 done in window = 8.
        await seedCard(companyId, projectId, 311, { title: "Hidden blocked A", status: "blocked", hiddenAt });
        await seedCard(companyId, projectId, 312, { title: "Hidden blocked B", status: "blocked", hiddenAt });
        await seedCard(companyId, projectId, 313, { title: "Hidden review", status: "in_review", hiddenAt });
        await seedCard(companyId, projectId, 314, { title: "Hidden progress A", status: "in_progress", hiddenAt });
        await seedCard(companyId, projectId, 315, { title: "Hidden progress B", status: "in_progress", hiddenAt });
        await seedCard(companyId, projectId, 316, { title: "Hidden progress C", status: "in_progress", hiddenAt });
        await seedCard(companyId, projectId, 317, { title: "Hidden done A", status: "done", hiddenAt, updatedAt: inWindow });
        await seedCard(companyId, projectId, 318, { title: "Hidden done B", status: "done", hiddenAt, updatedAt: inWindow });
        // Hidden rows that no section would list: not counted.
        await seedCard(companyId, projectId, 321, { title: "Hidden done before window", status: "done", hiddenAt, updatedAt: beforeWindow });
        await seedCard(companyId, projectId, 322, { title: "Hidden todo", status: "todo", hiddenAt });
        await seedCard(companyId, projectId, 323, { title: "Hidden cancelled", status: "cancelled", hiddenAt });

        const description = await generatedDescription(projectSelector(companyId, projectId));

        expect(description.match(HIDDEN_LINE)?.[1]).toBe("8");
        expect(sectionTitles(description, "Blocked")).toEqual(["Visible blocked"]);
        expect(sectionTitles(description, "In review")).toEqual(["- None."]);
        expect(sectionTitles(description, "In progress")).toEqual(["Visible progress"]);
        expect(sectionTitles(description, "Recently done")).toEqual(["Visible done in window"]);
        expect(description).not.toMatch(/Hidden (blocked|review|progress|done|todo|cancelled)/);
      });

      it("says 0 explicitly when the scope has no hidden cards", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        await seedSummarizer(companyId);

        await seedCard(companyId, projectId, 331, { title: "Only visible", status: "in_progress" });

        const description = await generatedDescription(projectSelector(companyId, projectId));

        expect(description.match(HIDDEN_LINE)?.[1]).toBe("0");
        expect(sectionTitles(description, "In progress")).toEqual(["Only visible"]);
      });

      it("follows the project selector and the company boundary", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        const otherProjectId = await seedProject(companyId);
        const otherCompanyId = await seedCompany();
        const foreignProjectId = await seedProject(otherCompanyId);
        await seedSummarizer(companyId);

        const hiddenAt = new Date(Date.now() - 3_600_000);

        await seedCard(companyId, projectId, 341, { title: "Hidden in scope", status: "in_progress", hiddenAt });
        await seedCard(companyId, otherProjectId, 342, { title: "Hidden other project", status: "in_progress", hiddenAt });
        await seedCard(companyId, null, 343, { title: "Hidden no project", status: "blocked", hiddenAt });
        await seedCard(otherCompanyId, foreignProjectId, 344, { title: "Hidden other company", status: "blocked", hiddenAt });
        // Same project id, foreign company: the company filter alone must exclude it.
        await seedCard(otherCompanyId, projectId, 345, { title: "Hidden foreign company same project", status: "blocked", hiddenAt });

        const description = await generatedDescription(projectSelector(companyId, projectId));
        expect(description.match(HIDDEN_LINE)?.[1]).toBe("1");

        const overview = await generatedDescription({
          companyId,
          scopeKind: "workspaces_overview",
          slotKey: "header",
          scopeId: null,
        });
        // Whole company, but never the other company's rows.
        expect(overview.match(HIDDEN_LINE)?.[1]).toBe("3");
      });

      it("follows the execution-workspace selector", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        const projectWorkspaceId = await seedProjectWorkspace(companyId, projectId);
        const firstWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
        const secondWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
        await seedSummarizer(companyId);

        const hiddenAt = new Date(Date.now() - 3_600_000);

        await seedCard(companyId, projectId, 351, { title: "Hidden first", status: "in_progress", hiddenAt, projectWorkspaceId, executionWorkspaceId: firstWorkspaceId });
        await seedCard(companyId, projectId, 352, { title: "Hidden second", status: "in_progress", hiddenAt, projectWorkspaceId, executionWorkspaceId: secondWorkspaceId });

        const description = await generatedDescription(executionWorkspaceSelector(companyId, firstWorkspaceId));
        expect(description.match(HIDDEN_LINE)?.[1]).toBe("1");
      });

      it("counts only hidden cards the includeHidden=true issue list returns (harness cards are excluded)", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        await seedSummarizer(companyId);
        const hiddenAt = new Date(Date.now() - 3_600_000);

        await seedCard(companyId, projectId, 361, { title: "Hidden plain card", status: "in_progress", hiddenAt });
        await seedCard(companyId, projectId, 362, { title: "Hidden harness card", status: "in_progress", hiddenAt, harnessKind: "skill_test" });
        await seedCard(companyId, projectId, 363, { title: "Hidden harness done card", status: "done", hiddenAt, harnessKind: "skill_test" });

        const description = await generatedDescription(projectSelector(companyId, projectId));

        expect(description.match(HIDDEN_LINE)?.[1]).toBe("1");
      });

      it("tells the generator to use includeHidden=true for activity-window claims", async () => {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        await seedSummarizer(companyId);


        const description = await generatedDescription(projectSelector(companyId, projectId));

        expect(description).toContain(
          `GET /api/companies/${companyId}/issues?projectId=${projectId}&includeHidden=true`,
        );
        expect(description).toContain("state in the summary when hidden cards were excluded");
      });
    });
  });

  describe("dead generation binding reclaim (SUP-16945)", () => {
    const GRACE_MS = 30 * 60 * 1_000;

    async function ageSlotBinding(issueId: string, ageMs: number) {
      // The dead-binding age predicate measures from the slot's arm time
      // (summary_slots.updated_at), so backdate the SLOT to age the binding — not
      // the issue row.
      await db
        .update(summarySlots)
        .set({ updatedAt: new Date(Date.now() - ageMs) })
        .where(eq(summarySlots.generatingIssueId, issueId));
    }

    it("reclaims a dead non-terminal binding on generate and re-arms a fresh generation", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const first = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(first.alreadyGenerating).toBe(false);
      expect(first.slot.status).toBe("generating");

      // The generation task loses its live path but is never terminal: no run, no
      // recovery action, and aged past the reclaim grace. This is the wedge.
      await ageSlotBinding(first.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const second = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(second.alreadyGenerating).toBe(false);
      expect(second.generatingIssue.id).not.toBe(first.generatingIssue.id);
      expect(second.slot).toMatchObject({
        status: "generating",
        generatingIssueId: second.generatingIssue.id,
      });
    });

    it("reclaims a dead non-terminal binding on getSlot and clears the slot to an un-wedged state", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      await ageSlotBinding(generated.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      // The slot is no longer wedged: binding cleared and completed to failed (the
      // dead generation never wrote a surviving revision) so the refresh sweep can
      // regenerate.
      expect(result.slot!.status).toBe("failed");
      expect(result.slot!.generatingIssueId).toBeNull();
      expect(result.slot!.failureReason).toContain("stopped before writing a summary");
      expect(result.generatingIssue).toBeNull();

      // A subsequent generate re-arms a fresh task (the wedge is gone).
      const regenerated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(regenerated.alreadyGenerating).toBe(false);
      expect(regenerated.slot.status).toBe("generating");
      expect(regenerated.slot.generatingIssueId).toBe(regenerated.generatingIssue.id);
    });

    it("does NOT reclaim a healthy in-flight generation that holds a live run", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const runId = await seedRun(companyId, summarizerAgentId, generated.generatingIssue.id);
      // In flight: the generation task is bound to a live run.
      await db
        .update(issues)
        .set({ executionRunId: runId })
        .where(eq(issues.id, generated.generatingIssue.id));
      await ageSlotBinding(generated.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);
      expect(result.generatingIssue?.id).toBe(generated.generatingIssue.id);

      const again = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(again.alreadyGenerating).toBe(true);
      expect(again.generatingIssue.id).toBe(generated.generatingIssue.id);
    });

    it("does NOT reclaim a dead-looking generation that still has an active recovery action", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: generated.generatingIssue.id,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "agent",
        cause: "stuck_generation",
        fingerprint: randomUUID(),
        evidence: {},
        nextAction: "Recover the stalled summary generation.",
      });
      await ageSlotBinding(generated.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);
    });

    it("does NOT reclaim a freshly armed generation inside the grace window", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      // No run, no recovery, but only seconds old — inside the grace window.
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);

      const again = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(again.alreadyGenerating).toBe(true);
    });

    it("leaves idle slots untouched by the dead-binding reclaim", async () => {
      const companyId = await seedCompany();
      const projectA = await seedProject(companyId);
      const projectB = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      // Two genuinely-idle slots (idle status, no generating binding) with their own
      // documents — the reclaim must not touch them.
      const docA = await db
        .insert(documents)
        .values({ companyId, format: "markdown", latestBody: "# A" })
        .returning()
        .then((rows) => rows[0]!);
      const docB = await db
        .insert(documents)
        .values({ companyId, format: "markdown", latestBody: "# B" })
        .returning()
        .then((rows) => rows[0]!);
      await db.insert(summarySlots).values([
        {
          companyId,
          scopeKind: "project",
          slotKey: "header",
          scopeId: projectA,
          documentId: docA.id,
          status: "idle",
          generatingIssueId: null,
        },
        {
          companyId,
          scopeKind: "project",
          slotKey: "header",
          scopeId: projectB,
          documentId: docB.id,
          status: "idle",
          generatingIssueId: null,
        },
      ]);

      const [slotA, slotB] = await Promise.all([
        svc.getSlot(projectSelector(companyId, projectA)),
        svc.getSlot(projectSelector(companyId, projectB)),
      ]);
      expect(slotA.slot).toMatchObject({ status: "idle", generatingIssueId: null, documentId: docA.id });
      expect(slotB.slot).toMatchObject({ status: "idle", generatingIssueId: null, documentId: docB.id });
    });

    it("reclaims a terminal bound issue on getSlot when its terminal transition did not clear the binding", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      // Model an orphaned terminal binding: the generating issue is terminal but its
      // terminal transition did NOT clear the slot binding (legacy data or an
      // interrupted transition). A direct status write bypasses the normal
      // finalizeSummarySlotsForTerminalIssue release path, leaving the slot still
      // armed to a terminal issue.
      await db
        .update(issues)
        .set({ status: "cancelled" })
        .where(eq(issues.id, generated.generatingIssue.id));

      // The read path reclaims it: a terminal generation can never write a summary,
      // so the binding is dead without any age / live-run / recovery check.
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("failed");
      expect(result.slot!.generatingIssueId).toBeNull();
      expect(result.slot!.failureReason).toContain("stopped before writing a summary");
      expect(result.generatingIssue).toBeNull();

      // A subsequent generate re-arms a fresh task instead of the dead terminal one.
      const regenerated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(regenerated.alreadyGenerating).toBe(false);
      expect(regenerated.generatingIssue.id).not.toBe(generated.generatingIssue.id);
      expect(regenerated.slot.status).toBe("generating");
    });

    it("measures binding age from the slot arm time, not the issue creation time", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      // Make the ISSUE look old but keep the slot's arm time fresh (within the grace
      // window). If the age predicate read issue.createdAt this would be reclaimed;
      // it must NOT be, because the binding was just armed.
      await db
        .update(issues)
        .set({ createdAt: new Date(Date.now() - (GRACE_MS + 5 * 60 * 1_000)) })
        .where(eq(issues.id, generated.generatingIssue.id));

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);
    });
  });

  describe("written-deliverable completion release (SUP-23039)", () => {
    const GRACE_MS = 30 * 60 * 1_000;

    async function ageSlotBinding(issueId: string, ageMs: number) {
      await db
        .update(summarySlots)
        .set({ updatedAt: new Date(Date.now() - ageMs) })
        .where(eq(summarySlots.generatingIssueId, issueId));
    }

    /**
     * Arms a generation, binds a live run, and writes a real revision through
     * the service — the identity chain the completion probe follows: slot
     * document -> latest revision -> writing run's context snapshot issue id.
     */
    async function startWrittenGeneration(companyId: string, projectId: string, summarizerAgentId: string) {
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const runId = await seedRun(companyId, summarizerAgentId, generated.generatingIssue.id);
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, generated.generatingIssue.id));
      const written = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown: "# Delivered summary",
          generationIssueId: generated.generatingIssue.id,
        },
        { agentId: summarizerAgentId, runId },
      );
      return { svc, generated, written };
    }

    it("releases a completed written generation on the first read after its run dies — no grace window, resolved to idle", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generated, written } = await startWrittenGeneration(companyId, projectId, summarizerAgentId);

      // The record_only generation card cannot close: its run terminates
      // leaving the issue non-terminal (it parks blocked) with no live run and
      // no recovery ladder. The deliverable already landed.
      await db
        .update(issues)
        .set({ checkoutRunId: null, status: "blocked" })
        .where(eq(issues.id, generated.generatingIssue.id));

      // First read after the run terminates: released immediately, with no
      // 30-minute grace aging, and resolved to `idle` (this generation wrote
      // the surviving revision) — the tile stops presenting the finished
      // generation as in-flight.
      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot).toMatchObject({
        status: "idle",
        generatingIssueId: null,
        failureReason: null,
      });
      expect(result.slot!.lastGeneratedAt).not.toBeNull();
      expect(result.generatingIssue).toBeNull();
      // The written deliverable survives as the served revision.
      expect(result.document!.latestRevisionId).toBe(written.revision.id);
    });

    it("does not release a written generation while its run is still live, even past the grace window", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generated } = await startWrittenGeneration(companyId, projectId, summarizerAgentId);
      // The run is still live: the generation may still be finishing.
      await ageSlotBinding(generated.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);
      expect(result.generatingIssue?.id).toBe(generated.generatingIssue.id);
    });

    it("does not release a written generation while a recovery action owns the parked issue", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generated } = await startWrittenGeneration(companyId, projectId, summarizerAgentId);
      // Run dead, deliverable written — but a recovery ladder owns the issue's
      // next step, so the read path must not reclaim it.
      await db.update(issues).set({ checkoutRunId: null, status: "blocked" }).where(eq(issues.id, generated.generatingIssue.id));
      await db.insert(issueRecoveryActions).values({
        companyId,
        sourceIssueId: generated.generatingIssue.id,
        kind: "active_run_watchdog",
        status: "active",
        ownerType: "agent",
        cause: "stuck_generation",
        fingerprint: randomUUID(),
        evidence: {},
        nextAction: "Recover the stalled summary generation.",
      });
      await ageSlotBinding(generated.generatingIssue.id, GRACE_MS + 5 * 60 * 1_000);

      const result = await svc.getSlot(projectSelector(companyId, projectId));
      expect(result.slot!.status).toBe("generating");
      expect(result.slot!.generatingIssueId).toBe(generated.generatingIssue.id);
    });

    it("re-arms a fresh generation when generate is asked for over a completed-but-unreleased written binding", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generated } = await startWrittenGeneration(companyId, projectId, summarizerAgentId);
      // Run dead, deliverable written, binding not yet released (no read in
      // between). The dedupe must treat the completed binding as dead, not
      // in-flight, so a board regenerate mints a fresh generation.
      await db.update(issues).set({ checkoutRunId: null, status: "blocked" }).where(eq(issues.id, generated.generatingIssue.id));

      const second = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      expect(second.alreadyGenerating).toBe(false);
      expect(second.generatingIssue.id).not.toBe(generated.generatingIssue.id);
      expect(second.slot.status).toBe("generating");
      expect(second.slot.generatingIssueId).toBe(second.generatingIssue.id);
    });
  });

  describe("summarizer writes", () => {
    async function startGeneration(companyId: string, projectId: string, summarizerAgentId: string) {
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const runId = await seedRun(companyId, summarizerAgentId, generated.generatingIssue.id);
      // Simulate the summarizer run checking out its linked generation task.
      await db.update(issues).set({ checkoutRunId: runId }).where(eq(issues.id, generated.generatingIssue.id));
      return { svc, generationIssueId: generated.generatingIssue.id, runId };
    }

    it("writes a board-readable revision while keeping the generation task active and linked", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      const initial = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown:
            "Quiet scope — nothing is in flight and nothing is waiting on you. First summary for this scope.\n\n**Next:** nothing needs a decision from you right now; the next thing worth watching is the first issue landing here.",
          model: "cheap-model",
          generationIssueId,
        },
        { agentId: summarizerAgentId, runId },
      );

      // A successful matching write leaves the generation task active and the slot
      // linked so execution review can bounce the same task back for a revision.
      const firstTaskAfterWrite = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      expect(firstTaskAfterWrite.status).toBe("todo");
      expect(initial.slot.status).toBe("generating");
      expect(initial.slot.generatingIssueId).toBe(generationIssueId);
      expect(initial.slot.documentId).toBe(initial.document.id);
      expect(initial.slot.lastGeneratedByAgentId).toBe(summarizerAgentId);
      expect(initial.slot.lastModel).toBe("cheap-model");

      await issueService(db).update(generationIssueId, { status: "done" });
      const settledAfterFirst = await svc.getSlot(projectSelector(companyId, projectId));
      expect(settledAfterFirst.slot).toMatchObject({ status: "idle", generatingIssueId: null });

      const nextGeneration = await svc.generate(projectSelector(companyId, projectId), {
        userId: "board-user",
      });
      expect(nextGeneration.generatingIssue.id).not.toBe(generationIssueId);
      const nextRunId = await seedRun(companyId, summarizerAgentId, nextGeneration.generatingIssue.id);
      await db
        .update(issues)
        .set({ checkoutRunId: nextRunId })
        .where(eq(issues.id, nextGeneration.generatingIssue.id));
      const written = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown:
            "**Decide:**\n- The change is done and the review is sitting with you — [T-123](/T/issues/T-123). **I suggest:** approve it, the tests are green.\n\nNothing else moved since last time.",
          baseRevisionId: initial.revision.id,
          generationIssueId: nextGeneration.generatingIssue.id,
          model: "cheap-model",
        },
        { agentId: summarizerAgentId, runId: nextRunId },
      );

      expect(written.revision.revisionNumber).toBe(2);
      expect(written.document.body).toMatch(/^\*\*Decide:\*\*[\s\S]*\*\*I suggest:\*\*/m);
      expect(written.document.body).not.toMatch(/^Issues: /m);
      expect(written.slot.status).toBe("generating");
      expect(written.slot.generatingIssueId).toBe(nextGeneration.generatingIssue.id);
      expect(written.slot.documentId).toBe(written.document.id);
      await issueService(db).update(nextGeneration.generatingIssue.id, { status: "done" });
      const settledAfterSecond = await svc.getSlot(projectSelector(companyId, projectId));
      expect(settledAfterSecond.slot).toMatchObject({ status: "idle", generatingIssueId: null });
      expect(written.slot.lastGeneratedByAgentId).toBe(summarizerAgentId);
      expect(written.slot.lastModel).toBe("cheap-model");

      const revisions = await svc.listRevisions(projectSelector(companyId, projectId));
      expect(revisions.revisions).toHaveLength(2);
      expect(revisions.revisions[0]!.id).toBe(written.revision.id);
      expect(revisions.revisions[1]!.id).toBe(initial.revision.id);
      expect(revisions.revisions[1]!.body).toContain("First summary for this scope.");
    });

    it("rejects a write when the generation run changes while the write waits for the issue lock", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const otherAgentId = await seedPlainAgent(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);
      const otherRunId = await seedRun(companyId, otherAgentId, generationIssueId);
      let releaseIssueLock!: () => void;
      const issueLockReleased = new Promise<void>((resolve) => {
        releaseIssueLock = resolve;
      });
      let markIssueLockAcquired!: () => void;
      const issueLockAcquired = new Promise<void>((resolve) => {
        markIssueLockAcquired = resolve;
      });
      const issueLockTransaction = db.transaction(async (tx) => {
        await tx.select().from(issues).where(eq(issues.id, generationIssueId)).for("update");
        markIssueLockAcquired();
        await tx
          .update(issues)
          .set({ checkoutRunId: otherRunId })
          .where(eq(issues.id, generationIssueId));
        await issueLockReleased;
      });
      await issueLockAcquired;

      const writePromise = svc.write(
        { ...projectSelector(companyId, projectId), markdown: "# Stale write", generationIssueId },
        { agentId: summarizerAgentId, runId },
      );
      let writeWaitingForIssueLock = false;
      for (let i = 0; i < 100; i += 1) {
        const waiting = await db.execute(
          sql`select 1 from pg_stat_activity where cardinality(pg_blocking_pids(pid)) > 0 and query ilike '%for update%'`,
        );
        if (waiting.length > 0) {
          writeWaitingForIssueLock = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(writeWaitingForIssueLock).toBe(true);
      const writeRejection = expect(writePromise).rejects.toMatchObject({
        status: 403,
        message: "Summary write must run from the linked generation task",
      });
      releaseIssueLock();
      await issueLockTransaction;
      await writeRejection;
    });

    it("serializes concurrent writes for the same slot into sequential revisions instead of leaking a revision unique-index violation", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      // Pre-seed a document at revision 1 and point the still-generating slot at it so
      // both concurrent writers read the same latestRevisionNumber and both compute the
      // same next revision if they race (the document_revisions_document_revision_uq shape).
      const seedDocumentId = randomUUID();
      await db.insert(documents).values({
        id: seedDocumentId,
        companyId,
        latestBody: "# Seeded",
        latestRevisionNumber: 1,
      });
      await db.insert(documentRevisions).values({
        companyId,
        documentId: seedDocumentId,
        revisionNumber: 1,
        body: "# Seeded",
      });
      await db
        .update(summarySlots)
        .set({ documentId: seedDocumentId })
        .where(
          and(
            eq(summarySlots.companyId, companyId),
            eq(summarySlots.scopeKind, "project"),
            eq(summarySlots.scopeId, projectId),
            eq(summarySlots.slotKey, "header"),
          ),
        );

      const makeWrite = (markdown: string) =>
        svc.write(
          { ...projectSelector(companyId, projectId), markdown, generationIssueId },
          { agentId: summarizerAgentId, runId },
        );

      const settled = await Promise.allSettled([
        makeWrite("# Concurrent write A"),
        makeWrite("# Concurrent write B"),
      ]);

      const fulfilled = settled.filter(
        (r): r is PromiseFulfilledResult<WriteSummarySlotResponse> => r.status === "fulfilled",
      );
      const rejected = settled.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );

      // The slot row lock serializes the two writers into sequential revisions.
      // Keeping the generation link active allows both writes to complete, while
      // every write still computes its revision from the latest document state.
      expect(fulfilled).toHaveLength(2);
      expect(rejected).toHaveLength(0);

      const revisionNumbers = fulfilled.map((r) => r.value.revision.revisionNumber).sort((a, b) => a - b);
      expect(revisionNumbers).toEqual([2, 3]);

      // Every landed revision lands on the same (seeded) document.
      expect(new Set(fulfilled.map((r) => r.value.document.id)).size).toBe(1);
      expect(fulfilled[0]!.value.document.id).toBe(seedDocumentId);

      const revisions = await svc.listRevisions(projectSelector(companyId, projectId));
      expect(revisions.revisions).toHaveLength(1 + fulfilled.length);
      expect(revisions.revisions[0]!.revisionNumber).toBe(1 + fulfilled.length);
      expect(revisions.revisions.at(-1)!.revisionNumber).toBe(1);

      const taskAfter = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      expect(taskAfter.status).toBe("todo");
      const slotAfter = await svc.getSlot(projectSelector(companyId, projectId));
      expect(slotAfter.slot).toMatchObject({ status: "generating", generatingIssueId: generationIssueId });
    });

    it("keeps the generation binding through a changes_requested bounce and releases it on terminal finalization", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const reviewerAgentId = await seedPlainAgent(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      const armedReviewStageId = randomUUID();
      await db
        .update(issues)
        .set({
          assigneeAgentId: reviewerAgentId,
          executionPolicy: {
            mode: "normal",
            commentRequired: true,
            returnAssigneeAgentId: summarizerAgentId,
            stages: [
              {
                id: armedReviewStageId,
                type: "review",
                approvalsNeeded: 1,
                participants: [{ id: randomUUID(), type: "agent", agentId: reviewerAgentId }],
              },
            ],
          },
          status: "todo",
          executionState: {
            status: "pending",
            currentStageId: armedReviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: reviewerAgentId },
            returnAssignee: { type: "agent", agentId: summarizerAgentId },
            deliveryAuthor: { type: "agent", agentId: summarizerAgentId },
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        })
        .where(eq(issues.id, generationIssueId));

      const preWriteIssue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      expect(preWriteIssue.assigneeAgentId).toBe(reviewerAgentId);

      const first = await svc.write(
        { ...projectSelector(companyId, projectId), markdown: "# Summary v1", generationIssueId },
        { agentId: summarizerAgentId, runId },
      );
      expect(first.revision.revisionNumber).toBe(1);
      expect(first.slot.status).toBe("generating");
      expect(first.slot.generatingIssueId).toBe(generationIssueId);
      const taskAfterWrite = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      expect(taskAfterWrite.status).toBe("todo");

      // The summarizer submits the summary for review. Arm a single review stage
      // whose participant is a board reviewer and whose return assignee is the
      // summarizer — the agent that owns the slot write — so the bounce lands the
      // task back on the same principal that can write the slot.
      const reviewStageId = randomUUID();
      const reviewerUserId = "board-reviewer";
      await issueService(db).update(generationIssueId, {
        executionPolicy: {
          mode: "normal",
          commentRequired: true,
          returnAssigneeAgentId: summarizerAgentId,
          stages: [
            {
              id: reviewStageId,
              type: "review",
              approvalsNeeded: 1,
              participants: [{ id: randomUUID(), type: "user", userId: reviewerUserId }],
            },
          ],
        },
        status: "in_review",
        executionState: {
          status: "pending",
          currentStageId: reviewStageId,
          currentStageIndex: 0,
          currentStageType: "review",
          currentParticipant: { type: "user", userId: reviewerUserId },
          returnAssignee: { type: "agent", agentId: summarizerAgentId },
          deliveryAuthor: { type: "agent", agentId: summarizerAgentId },
          lastDecisionId: null,
          lastDecisionOutcome: null,
        },
      });

      // Drive the ACTUAL review-bounce through the execution engine: the reviewer
      // requests changes and the engine bounces the SAME generation task back to
      // the summarizer (executionState.status = "changes_requested", issue back
      // in_progress). Bounce routing to the slot owner (SUP-15768) is unaffected
      // by the write-time terminal disposition.
      const armedIssue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      const policy = normalizeIssueExecutionPolicy(armedIssue.executionPolicy ?? null);
      const bounce = applyIssueExecutionPolicyTransition({
        issue: armedIssue,
        policy,
        previousPolicy: policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { userId: reviewerUserId },
        commentBody: "Lead with the decision; the draft buries it.",
      });
      expect(bounce.decision?.outcome).toBe("changes_requested");
      await issueService(db).update(
        generationIssueId,
        bounce.patch,
      );
      const bouncedIssue = await db
        .select()
        .from(issues)
        .where(eq(issues.id, generationIssueId))
        .then((rows) => rows[0]!);
      expect(bouncedIssue.status).toBe("in_progress");
      expect(bouncedIssue.assigneeAgentId).toBe(summarizerAgentId);
      expect(bouncedIssue.executionState).toMatchObject({
        status: "changes_requested",
        lastDecisionOutcome: "changes_requested",
      });

      // The bounce hands the task back to the summarizer on a fresh run; the
      // execution engine re-checks out the task, re-stamping checkoutRunId.
      // Mirror that so the write guard's run-match holds.
      const resubmitRunId = await seedRun(companyId, summarizerAgentId, generationIssueId);
      await db
        .update(issues)
        .set({ checkoutRunId: resubmitRunId })
        .where(eq(issues.id, generationIssueId));

      const second = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown: "# Summary v2 (corrected)",
          baseRevisionId: first.revision.id,
          generationIssueId,
        },
        { agentId: summarizerAgentId, runId: resubmitRunId },
      );
      expect(second.revision.revisionNumber).toBe(2);
      expect(second.slot.status).toBe("generating");
      expect(second.slot.generatingIssueId).toBe(generationIssueId);

      await issueService(db).update(generationIssueId, { status: "done" });
      const settled = await svc.getSlot(projectSelector(companyId, projectId));
      expect(settled.slot).toMatchObject({ status: "idle", generatingIssueId: null });

      // SUP-20900 closed the reopen path at the issue-update funnel: a terminal
      // generation task cannot be re-armed by bouncing it back.
      await expect(
        issueService(db).update(generationIssueId, { status: "in_progress" }),
      ).rejects.toMatchObject({
        status: 409,
        details: { code: "summary_generation_reopen_forbidden" },
      });

      // Defend the same wedge for a legacy or directly-reopened row that bypasses
      // the funnel: the freed slot has no live binding, so the write must name the
      // actual remedy instead of failing with a generic mismatch forever.
      await db
        .update(issues)
        .set({ status: "in_progress", checkoutRunId: resubmitRunId })
        .where(eq(issues.id, generationIssueId));
      const reopened = await svc.getSlot(projectSelector(companyId, projectId));
      expect(reopened.slot).toMatchObject({
        status: "idle",
        generatingIssueId: null,
      });

      await expect(
        svc.write(
          {
            ...projectSelector(companyId, projectId),
            markdown: "# Summary v3 after reopen",
            baseRevisionId: second.revision.id,
            generationIssueId,
          },
          { agentId: summarizerAgentId, runId: resubmitRunId },
        ),
      ).rejects.toMatchObject({
        status: 403,
        message: "Summary write is unavailable; ask a board operator to re-generate the summary",
      });
    });

    it("returns only the 20 most recent summary revisions", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);
      const written = await svc.write(
        { ...projectSelector(companyId, projectId), markdown: "# Summary v1", generationIssueId },
        { agentId: summarizerAgentId, runId },
      );

      await db.insert(documentRevisions).values(
        Array.from({ length: 24 }, (_, index) => ({
          companyId,
          documentId: written.document.id,
          revisionNumber: index + 2,
          body: `# Summary v${index + 2}`,
        })),
      );

      const revisions = await svc.listRevisions(projectSelector(companyId, projectId));
      expect(revisions.revisions).toHaveLength(20);
      expect(revisions.revisions[0]!.revisionNumber).toBe(25);
      expect(revisions.revisions.at(-1)!.revisionNumber).toBe(6);
    });

    it("appends further revisions and enforces optimistic baseRevisionId", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      const first = await svc.write(
        { ...projectSelector(companyId, projectId), markdown: "# Summary v1", generationIssueId },
        { agentId: summarizerAgentId, runId },
      );

      // A stale baseRevisionId must be rejected.
      const second = await summarySlotService(db).generate(projectSelector(companyId, projectId), {
        userId: "board-user",
      });
      const runId2 = await seedRun(companyId, summarizerAgentId, second.generatingIssue.id);
      await db.update(issues).set({ checkoutRunId: runId2 }).where(eq(issues.id, second.generatingIssue.id));

      await expect(
        svc.write(
          {
            ...projectSelector(companyId, projectId),
            markdown: "# Summary v2",
            baseRevisionId: randomUUID(),
            generationIssueId: second.generatingIssue.id,
          },
          { agentId: summarizerAgentId, runId: runId2 },
        ),
      ).rejects.toMatchObject({ status: 409 });

      const ok = await svc.write(
        {
          ...projectSelector(companyId, projectId),
          markdown: "# Summary v2",
          baseRevisionId: first.revision.id,
          generationIssueId: second.generatingIssue.id,
        },
        { agentId: summarizerAgentId, runId: runId2 },
      );
      expect(ok.revision.revisionNumber).toBe(2);
    });

    it("rejects writes from a non-Summarizer agent", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const plainAgentId = await seedPlainAgent(companyId);
      const { svc, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      await expect(
        svc.write(
          { ...projectSelector(companyId, projectId), markdown: "# Sneaky" },
          { agentId: plainAgentId, runId },
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("rejects Summarizer writes that do not run from the linked generation task", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { generationIssueId } = await startGeneration(companyId, projectId, summarizerAgentId);
      const svc = summarySlotService(db);

      await expect(
        svc.write(
          { ...projectSelector(companyId, projectId), markdown: "# Wrong run", generationIssueId },
          { agentId: summarizerAgentId, runId: randomUUID() },
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("rejects a Summarizer write presenting another agent's run id even when that run is stamped on the generation issue", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const otherAgentId = await seedPlainAgent(companyId);
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const generationIssueId = generated.generatingIssue.id;
      const otherRunId = await seedRun(companyId, otherAgentId, generationIssueId);
      await db
        .update(issues)
        .set({ checkoutRunId: otherRunId })
        .where(eq(issues.id, generationIssueId));

      await expect(
        svc.write(
          { ...projectSelector(companyId, projectId), markdown: "# Stolen run", generationIssueId },
          { agentId: summarizerAgentId, runId: otherRunId },
        ),
      ).rejects.toMatchObject({ status: 403 });

      const ownRunId = await seedRun(companyId, summarizerAgentId, generationIssueId);
      await db
        .update(issues)
        .set({ checkoutRunId: ownRunId })
        .where(eq(issues.id, generationIssueId));
      await expect(
        svc.write(
          { ...projectSelector(companyId, projectId), markdown: "# Own run", generationIssueId },
          { agentId: summarizerAgentId, runId: ownRunId },
        ),
      ).resolves.toMatchObject({ slot: { generatingIssueId: generationIssueId } });
    });

    it("rejects using one generation task to write a different slot", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const otherProjectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const { svc, generationIssueId, runId } = await startGeneration(companyId, projectId, summarizerAgentId);

      await expect(
        svc.write(
          { ...projectSelector(companyId, otherProjectId), markdown: "# Wrong slot", generationIssueId },
          { agentId: summarizerAgentId, runId },
        ),
      ).rejects.toMatchObject({ status: 403 });
    });

    it("rejects writes when there is no active generation", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);

      await expect(
        svc.write(
          { ...projectSelector(companyId, projectId), markdown: "# No generation" },
          { agentId: summarizerAgentId, runId: randomUUID() },
        ),
      ).rejects.toMatchObject({ status: 403 });
    });
  });

  describe("summary-generation return assignee (SUP-15768)", () => {
    it("resolves the Summarizer as the forced return assignee for a generation issue", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      const forced = await resolveSummaryGenerationReturnAssignee(db, {
        id: generated.generatingIssue.id,
        companyId,
      });
      expect(forced).toEqual({ type: "agent", agentId: summarizerAgentId, userId: null });
    });

    it("routes to the Summarizer even when the built-in is needs_setup (agentId present, status not ready)", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });

      // Simulate the Summarizer losing its adapter config after the generation
      // task was created. The slot link and generation issue persist, and a
      // review bounce must still land on the Summarizer (the only writer of the
      // slot), not on a policy `returnAssigneeAgentId` (SUP-15768 round-2 finding A).
      await db
        .update(agents)
        .set({ adapterConfig: {} })
        .where(eq(agents.id, summarizerAgentId));

      const forced = await resolveSummaryGenerationReturnAssignee(db, {
        id: generated.generatingIssue.id,
        companyId,
      });
      expect(forced).toEqual({ type: "agent", agentId: summarizerAgentId, userId: null });
    });

    it("returns null for an issue that is not a linked generation task", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      await seedSummarizer(companyId);
      await seedPlainAgent(companyId);

      const forced = await resolveSummaryGenerationReturnAssignee(db, {
        id: randomUUID(),
        companyId,
      });
      expect(forced).toBeNull();
    });

    it("reproduces the SUP-15750 shape: one bounce lands on the Summarizer, not returnAssigneeAgentId", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const coderLeAgentId = await seedPlainAgent(companyId);
      const reviewerAgentId = await seedPlainAgent(companyId);
      const svc = summarySlotService(db);
      const generated = await svc.generate(projectSelector(companyId, projectId), { userId: "board-user" });
      const generationIssueId = generated.generatingIssue.id;

      const policy = normalizeIssueExecutionPolicy({
        returnAssigneeAgentId: coderLeAgentId,
        stages: [{ type: "review", participants: [{ type: "agent", agentId: reviewerAgentId }] }],
      })!;
      const reviewStageId = policy.stages[0].id;

      const forced = await resolveSummaryGenerationReturnAssignee(db, {
        id: generationIssueId,
        companyId,
      });
      expect(forced).toEqual({ type: "agent", agentId: summarizerAgentId, userId: null });

      const transition = applyIssueExecutionPolicyTransition({
        issue: {
          status: "in_review",
          assigneeAgentId: reviewerAgentId,
          assigneeUserId: null,
          executionPolicy: policy,
          executionState: {
            status: "pending",
            currentStageId: reviewStageId,
            currentStageIndex: 0,
            currentStageType: "review",
            currentParticipant: { type: "agent", agentId: reviewerAgentId },
            returnAssignee: { type: "agent", agentId: coderLeAgentId },
            completedStageIds: [],
            lastDecisionId: null,
            lastDecisionOutcome: null,
          },
        },
        policy,
        requestedStatus: "in_progress",
        requestedAssigneePatch: {},
        actor: { agentId: reviewerAgentId },
        commentBody: "Needs fixes",
        forcedReturnAssignee: forced,
      });

      expect(transition.patch.status).toBe("in_progress");
      expect(transition.patch.assigneeAgentId).toBe(summarizerAgentId);
      expect(transition.patch.executionState).toMatchObject({
        status: "changes_requested",
        returnAssignee: { type: "agent", agentId: summarizerAgentId },
      });
    });
  });

  describe("generate record-only delivery", () => {
    it("creates record-only generation issues for every supported scope", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const projectWorkspaceId = await seedProjectWorkspace(companyId, projectId);
      const executionWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
      await seedSummarizer(companyId);
      const svc = summarySlotService(db);
      const selectors = [
        {
          ...projectSelector(companyId, projectId),
          projectId,
          projectWorkspaceId,
        },
        {
          companyId,
          scopeKind: "workspaces_overview",
          slotKey: "header",
          scopeId: null,
          projectId: null,
          projectWorkspaceId: null,
        },
        {
          companyId,
          scopeKind: "project_workspace",
          slotKey: "header",
          scopeId: projectWorkspaceId,
          projectId,
          projectWorkspaceId,
        },
        {
          ...executionWorkspaceSelector(companyId, executionWorkspaceId),
          projectId,
          projectWorkspaceId,
        },
      ] as const;

      for (const selector of selectors) {
        const result = await svc.generate(selector, { userId: "board-user" });
        const issueRow = await db
          .select()
          .from(issues)
          .where(eq(issues.id, result.generatingIssue.id))
          .then((rows) => rows[0]!);

        expect(issueRow.deliveryRequirement, selector.scopeKind).toBe("record_only");
        expect(issueRow.projectId, selector.scopeKind).toBe(selector.projectId);
        if (selector.scopeKind === "project") {
          expect(issueRow.projectWorkspaceId, selector.scopeKind).toBeNull();
        } else {
          expect(issueRow.projectWorkspaceId, selector.scopeKind).toBe(selector.projectWorkspaceId);
        }
      }

      const issueRows = await db.select().from(issues).where(eq(issues.companyId, companyId));
      expect(issueRows).toHaveLength(4);
    });
  });

  describe("project summary execution workspace", () => {
    async function gitCheckout() {
      const cwd = await mkdtemp(path.join(tmpdir(), "summary-git-"));
      await execFileAsync("git", ["init", cwd]);
      return cwd;
    }

    async function seedGitProject(companyId: string, checkout: string) {
      const projectId = await seedProject(companyId);
      await db.update(projects).set({
        executionWorkspacePolicy: {
          enabled: true,
          defaultMode: "shared_workspace",
          allowIssueOverride: true,
        },
      }).where(eq(projects.id, projectId));
      const projectWorkspaceId = randomUUID();
      await db.insert(projectWorkspaces).values({
        id: projectWorkspaceId,
        companyId,
        projectId,
        name: "Shared checkout",
        sourceType: "git_repo",
        cwd: checkout,
        repoUrl: "https://example.invalid/summary-fixture.git",
      });
      return { projectId, projectWorkspaceId };
    }

    async function realizedSummaryCwd(issueId: string) {
      const issueRow = await db.select().from(issues).where(eq(issues.id, issueId)).then((rows) => rows[0]!);
      expect(issueRow.deliveryRequirement).toBe("record_only");
      expect(issueRow.executionWorkspaceId).toBeTruthy();
      expect(issueRow.projectWorkspaceId).toBeNull();
      const workspace = await db.select().from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
        .then((rows) => rows[0]!);
      expect(workspace.branchName).toBeNull();
      expect(workspace.strategyType).not.toBe("git_worktree");
      expect(workspace.providerType).not.toBe("git_worktree");
      expect(workspace.cwd).toBeTruthy();
      return { issueRow, cwd: workspace.cwd! };
    }

    it("realizes a non-git workspace for a project-scoped summary card", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId, projectWorkspaceId } = await seedGitProject(companyId, checkout);
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const { issueRow, cwd } = await realizedSummaryCwd(result.generatingIssue.id);
          expect(issueRow.projectWorkspaceId).not.toBe(projectWorkspaceId);
          expect(await cwdIsGitRepo(cwd)).toBe(false);
          expect(await cwdIsGitRepo(checkout)).toBe(true);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("provisions a dedicated non-git directory when the agent home is a git repo", async () => {
      const checkout = await gitCheckout();
      const previousHome = process.env.PAPERCLIP_HOME;
      process.env.PAPERCLIP_HOME = checkout;
      try {
        const companyId = await seedCompany();
        const { projectId, projectWorkspaceId } = await seedGitProject(companyId, checkout);
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const { issueRow, cwd } = await realizedSummaryCwd(result.generatingIssue.id);
          const workspace = await db.select().from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
            .then((rows) => rows[0]!);
          expect(issueRow.executionWorkspacePreference).toBe("reuse_existing");
          expect(issueRow.projectWorkspaceId).not.toBe(projectWorkspaceId);
          expect(workspace.sourceIssueId).toBe(issueRow.id);
          expect(workspace.mode).toBe("shared_workspace");
          expect(workspace.strategyType).toBe("project_primary");
          expect(workspace.providerType).toBe("local_fs");
          expect(workspace.branchName).toBeNull();
          expect(cwd === checkout || cwd.startsWith(`${checkout}${path.sep}`)).toBe(false);
          expect(await cwdIsGitRepo(cwd)).toBe(false);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
        else process.env.PAPERCLIP_HOME = previousHome;
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("cleans a failed generation card so dedicated workspace provisioning can retry", async () => {
      const checkout = await gitCheckout();
      const previousHome = process.env.PAPERCLIP_HOME;
      const previousTmpdir = process.env.TMPDIR;
      process.env.PAPERCLIP_HOME = checkout;
      process.env.TMPDIR = checkout;
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          await expect(
            summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" }),
          ).rejects.toMatchObject({ details: { code: "summary_workspace_git_cwd" } });
          const [issueRow] = await db.select().from(issues).where(and(
            eq(issues.companyId, companyId),
            eq(issues.projectId, projectId),
          ));
          expect(issueRow).toBeUndefined();
          if (previousTmpdir === undefined) delete process.env.TMPDIR;
          else process.env.TMPDIR = previousTmpdir;
          const retried = await summarySlotService(db).generate(
            projectSelector(companyId, projectId),
            { userId: "board-user" },
          );
          expect(retried.generatingIssue.assigneeAgentId).toBeTruthy();
          expect(await realizedSummaryCwd(retried.generatingIssue.id)).toMatchObject({
            issueRow: { executionWorkspacePreference: "reuse_existing" },
          });
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        if (previousHome === undefined) delete process.env.PAPERCLIP_HOME;
        else process.env.PAPERCLIP_HOME = previousHome;
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("keeps the dedicated non-git binding after workspace policy changes", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        await db.update(projects).set({
          executionWorkspacePolicy: {
            enabled: true,
            defaultMode: "isolated_workspace",
            allowIssueOverride: true,
          },
        }).where(eq(projects.id, projectId));
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const before = await realizedSummaryCwd(result.generatingIssue.id);
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
          await db.update(projects).set({
            executionWorkspacePolicy: {
              enabled: true,
              defaultMode: "shared_workspace",
              allowIssueOverride: false,
            },
          }).where(eq(projects.id, projectId));
          const after = await realizedSummaryCwd(result.generatingIssue.id);
          expect(after.issueRow.executionWorkspaceId).toBe(before.issueRow.executionWorkspaceId);
          expect(after.cwd).toBe(before.cwd);
          expect(await cwdIsGitRepo(after.cwd)).toBe(false);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("stays dedicated_non_git when the project disallows issue overrides", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        await db.update(projects).set({
          executionWorkspacePolicy: {
            enabled: true,
            defaultMode: "shared_workspace",
            allowIssueOverride: false,
          },
        }).where(eq(projects.id, projectId));
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
          expect(issueRow.executionWorkspacePreference).toBe("reuse_existing");
          expect(issueRow.executionWorkspaceSettings).toMatchObject({ mode: "shared_workspace" });
          const workspace = await db.select().from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
            .then((rows) => rows[0]!);
          expect(workspace).toMatchObject({
            mode: "shared_workspace",
            strategyType: "project_primary",
            providerType: "local_fs",
            sourceIssueId: issueRow.id,
          });
          expect(await cwdIsGitRepo(workspace.cwd!)).toBe(false);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("stays dedicated_non_git when isolated workspaces are off", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: false });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
          expect(issueRow.executionWorkspacePreference).toBe("reuse_existing");
          expect(issueRow.executionWorkspaceSettings).toMatchObject({ mode: "shared_workspace" });
          const workspace = await db.select().from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
            .then((rows) => rows[0]!);
          expect(workspace).toMatchObject({
            mode: "shared_workspace",
            strategyType: "project_primary",
            providerType: "local_fs",
            sourceIssueId: issueRow.id,
          });
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("assigns the Summarizer on a project-workspace scoped summary", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const projectWorkspaceId = await seedProjectWorkspace(companyId, projectId);
      const summarizerAgentId = await seedSummarizer(companyId);
      const result = await summarySlotService(db).generate(
        { companyId, scopeKind: "project_workspace", slotKey: "header", scopeId: projectWorkspaceId },
        { userId: "board-user" },
      );
      const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
      expect(issueRow.assigneeAgentId).toBe(summarizerAgentId);
      expect(result.generatingIssue.assigneeAgentId).toBe(summarizerAgentId);
    });

    it("keeps a project summary card unassigned until its dedicated workspace is bound", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        const summarizerAgentId = await seedSummarizer(companyId);
        await db.execute(sql`CREATE TABLE summary_insert_assignee_audit (issue_id uuid, assignee_agent_id uuid)`);
        await db.execute(sql`
          CREATE OR REPLACE FUNCTION record_summary_insert_assignee() RETURNS trigger AS $fn$
          BEGIN
            INSERT INTO summary_insert_assignee_audit (issue_id, assignee_agent_id)
            VALUES (NEW.id, NEW.assignee_agent_id);
            RETURN NEW;
          END;
          $fn$ LANGUAGE plpgsql
        `);
        await db.execute(sql`
          CREATE TRIGGER summary_insert_assignee_trigger
          AFTER INSERT ON issues
          FOR EACH ROW EXECUTE FUNCTION record_summary_insert_assignee()
        `);
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const audit = await db.execute(sql`
            SELECT assignee_agent_id FROM summary_insert_assignee_audit WHERE issue_id = ${result.generatingIssue.id}
          `);
          expect(audit).toHaveLength(1);
          expect((audit[0] as { assignee_agent_id: string | null }).assignee_agent_id).toBeNull();
          const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
          expect(issueRow.assigneeAgentId).toBe(summarizerAgentId);
          expect(issueRow.executionWorkspaceId).toBeTruthy();
        } finally {
          await db.execute(sql`DROP TRIGGER IF EXISTS summary_insert_assignee_trigger ON issues`);
          await db.execute(sql`DROP FUNCTION IF EXISTS record_summary_insert_assignee()`);
          await db.execute(sql`DROP TABLE IF EXISTS summary_insert_assignee_audit`);
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("binds a dedicated row for a policy-less Git project with isolation on", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const projectId = await seedProject(companyId);
        await db.insert(projectWorkspaces).values({
          id: randomUUID(), companyId, projectId, name: "Primary",
          sourceType: "git_repo", cwd: checkout,
          repoUrl: "https://example.invalid/summary-fixture.git",
        });
        await seedSummarizer(companyId);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
          expect(issueRow.executionWorkspacePreference).toBe("reuse_existing");
          const workspace = await db.select().from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
            .then((rows) => rows[0]!);
          expect(workspace).toMatchObject({
            mode: "shared_workspace",
            strategyType: "project_primary",
            providerType: "local_fs",
            sourceIssueId: issueRow.id,
          });
          expect(await cwdIsGitRepo(workspace.cwd!)).toBe(false);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("binds a dedicated row when the Summarizer has a configured cwd", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        const summarizerAgentId = await seedSummarizer(companyId);
        await db.update(agents).set({
          adapterConfig: { model: "gpt-5.4", cwd: checkout },
        }).where(eq(agents.id, summarizerAgentId));
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const result = await summarySlotService(db).generate(projectSelector(companyId, projectId), { userId: "board-user" });
          const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
          expect(issueRow.assigneeAgentId).toBe(summarizerAgentId);
          const workspace = await db.select().from(executionWorkspaces)
            .where(eq(executionWorkspaces.id, issueRow.executionWorkspaceId!))
            .then((rows) => rows[0]!);
          expect(workspace).toMatchObject({
            mode: "shared_workspace",
            strategyType: "project_primary",
            providerType: "local_fs",
            sourceIssueId: issueRow.id,
          });
          expect(workspace.cwd).not.toBe(checkout);
          expect(await cwdIsGitRepo(workspace.cwd!)).toBe(false);
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("recognizes summary workspace reuse only for the summary-marked row", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Summary reuse predicate",
        status: "todo",
        priority: "medium",
        deliveryRequirement: "record_only",
      });
      await db.insert(summarySlots).values({
        companyId,
        scopeKind: "project",
        scopeId: projectId,
        slotKey: "header",
        status: "generating",
        generatingIssueId: issueId,
      });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Summary workspace",
        status: "active",
        cwd: summaryNonGitDirectory(companyId, issueId),
        branchName: null,
        repoUrl: null,
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();
      await db.update(issues).set({ executionWorkspaceId: workspace.id }).where(eq(issues.id, issueId));
      const issue = { id: issueId, executionWorkspaceId: workspace.id };
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(true);
      // The row alone is the recognition: no slot needs to name the card yet.
      await db.delete(summarySlots).where(eq(summarySlots.generatingIssueId, issueId));
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(true);
      await db.update(executionWorkspaces).set({
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: false },
      }).where(eq(executionWorkspaces.id, workspace.id));
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(false);
      await db.update(executionWorkspaces).set({
        metadata: { createdByRuntime: false, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).where(eq(executionWorkspaces.id, workspace.id));
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(true);
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, { id: issueId, executionWorkspaceId: null })).resolves.toBe(false);
      // Each recognition check the predicate names, wrong one at a time.
      const otherIssueId = randomUUID();
      await db.insert(issues).values({
        id: otherIssueId,
        companyId,
        projectId,
        title: "Other card",
        status: "todo",
        priority: "medium",
        deliveryRequirement: "record_only",
      });
      const wrongFieldCases: Array<[string, Record<string, unknown>]> = [
        ["mode", { mode: "isolated_workspace" }],
        ["strategy", { strategyType: "git_worktree" }],
        ["provider", { providerType: "git_worktree" }],
        ["owner", { sourceIssueId: otherIssueId }],
        ["namespace", { cwd: path.join(tmpdir(), "outside-summary-namespace", issueId) }],
        ["folder", { cwd: null }],
        ["no owner", { sourceIssueId: null }],
        ["sibling namespace", { cwd: `${summaryNonGitRoot()}-old/${issueId}` }],
        ["parent escape", { cwd: `${summaryNonGitRoot()}/../${issueId}` }],
        ["elsewhere namespace", { cwd: `/srv/paperclip-summary-nongit/${issueId}` }],
        ["namespace root", { cwd: summaryNonGitRoot() }],
        ["root path elsewhere", { cwd: `/srv${summaryNonGitRoot()}/${issueId}` }],
        ["marker value 1", { metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: 1 } }],
      ];
      for (const [label, patch] of wrongFieldCases) {
        await db.update(executionWorkspaces).set({
          mode: "shared_workspace",
          strategyType: "project_primary",
          providerType: "local_fs",
          sourceIssueId: issueId,
          cwd: summaryNonGitDirectory(companyId, issueId),
          metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
          ...patch,
        }).where(eq(executionWorkspaces.id, workspace.id));
        await expect(
          isProjectSummaryWorkspaceReuse(db, companyId, issue),
          label,
        ).resolves.toBe(false);
      }
      await db.update(executionWorkspaces).set({
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        sourceIssueId: issueId,
        cwd: summaryNonGitDirectory(companyId, issueId),
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).where(eq(executionWorkspaces.id, workspace.id));
      await expect(isProjectSummaryWorkspaceReuse(db, randomUUID(), issue)).resolves.toBe(false);
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(true);
      // A folder directly under the namespace root is still inside it.
      await db.update(executionWorkspaces).set({
        cwd: `${summaryNonGitRoot()}/${issueId}`,
      }).where(eq(executionWorkspaces.id, workspace.id));
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, issue)).resolves.toBe(true);
      await db.update(executionWorkspaces).set({
        cwd: summaryNonGitDirectory(companyId, issueId),
      }).where(eq(executionWorkspaces.id, workspace.id));
      // Another card's row must not be recognized through this card's binding:
      // the card is bound to a plain row while a marked row exists alongside.
      const [plainRow] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Plain workspace",
        status: "active",
        cwd: summaryNonGitDirectory(companyId, issueId),
        branchName: null,
        repoUrl: null,
        metadata: {},
      }).returning();
      await expect(isProjectSummaryWorkspaceReuse(db, companyId, {
        id: issueId,
        executionWorkspaceId: plainRow.id,
      })).resolves.toBe(false);
    });

    it("provisions the summary folder with shared group ownership", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const cwd = await provisionNonGitSummaryDirectory(companyId, issueId, {
        sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
      });
      try {
        const info = await stat(cwd);
        expect(info.gid).toBe(gid);
        expect(info.mode & 0o7777).toBe(0o2770);
        const parentInfo = await stat(path.dirname(cwd));
        expect(parentInfo.gid).toBe(gid);
        // Parents grant traverse only: group execute, never group write.
        expect(parentInfo.mode & 0o0010).toBe(0o0010);
        expect(parentInfo.mode & 0o0020).toBe(0);
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    });

    it("does not change a symlinked summary parent's target mode", async () => {
      const companyId = randomUUID();
      const issueId = randomUUID();
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null || process.platform === "win32") return;
      const companyDir = path.dirname(summaryNonGitDirectory(companyId, issueId));
      const outside = await mkdtemp(path.join(tmpdir(), "paperclip-summary-outside-"));
      await chmod(outside, 0o700);
      await mkdir(path.dirname(companyDir), { recursive: true });
      await symlink(outside, companyDir, "dir");
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId, {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        expect((await stat(outside)).mode & 0o7777).toBe(0o700);
      } finally {
        await unlink(companyDir).catch(() => undefined);
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("repairs summary parents from a 0700 chain for a non-primary group", async () => {
      const egid = typeof process.getgid === "function" ? process.getgid() : null;
      if (egid == null) return;
      const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
      const otherGid = groups.find((group) => group !== egid) ?? egid;
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o700);
      await chmod(companyDir, 0o700);
      const cwd = await provisionNonGitSummaryDirectory(companyId, issueId, {
        sharedGroupOwnership: { resolveGid: async () => otherGid, warn: () => {} },
      });
      try {
        for (const dir of [summaryNonGitRoot(), companyDir]) {
          const info = await stat(dir);
          expect(info.gid).toBe(otherGid);
          expect(info.mode & 0o7777).toBe(0o2710);
        }
        const leaf = await stat(cwd);
        expect(leaf.gid).toBe(otherGid);
        expect(leaf.mode & 0o7777).toBe(0o2770);
      } finally {
        await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
      }
    });

    it("clears group write on summary parents created with mode 0775", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o775);
      const cwd = await provisionNonGitSummaryDirectory(companyId, issueId, {
        sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
      });
      try {
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2715);
        const leaf = await stat(cwd);
        expect(leaf.mode & 0o7777).toBe(0o2770);
      } finally {
        await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
      }
    });

    it("resolves the default agents group for summary parents", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\nif [ "$1" = "group" ] && [ "$2" = "agents" ]; then echo "agents:x:${gid}:"; exit 0; fi\nexit 2\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o700);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        const cwd = await provisionNonGitSummaryDirectory(companyId, issueId);
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2710);
        const leaf = await stat(cwd);
        expect(leaf.gid).toBe(gid);
        expect(leaf.mode & 0o7777).toBe(0o2770);
      } finally {
        process.env.PATH = previousPath;
        await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("provisions a unique summary folder with shared group ownership", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const companyId = randomUUID();
      const issueId = randomUUID();
      const cwd = await provisionNonGitSummaryDirectory(companyId, issueId, {
        unique: true,
        sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
      });
      try {
        const info = await stat(cwd);
        expect(info.gid).toBe(gid);
        expect(info.mode & 0o7777).toBe(0o2770);
        const parentInfo = await stat(path.join(summaryNonGitRoot(), companyId));
        expect(parentInfo.mode & 0o7777).toBe(0o2715);
      } finally {
        await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
      }
    });

    it("keeps summary parents at the exact repaired mode across two folders in one company", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      for (const issueId of [randomUUID(), randomUUID()]) {
        await provisionNonGitSummaryDirectory(companyId, issueId, {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2715);
      }
      await rm(companyDir, { recursive: true, force: true });
    });

    it("does not leak folder handles across ten provisions", async () => {
      if (process.platform !== "linux") return;
      const { readdir } = await import("node:fs/promises");
      const companyId = randomUUID();
      const issueId = randomUUID();
      await provisionNonGitSummaryDirectory(companyId, `${issueId}-warmup`, {
        sharedGroupOwnership: {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : 0),
          warn: () => {},
        },
      });
      const before = (await readdir("/proc/self/fd")).length;
      for (let index = 0; index < 10; index += 1) {
        await provisionNonGitSummaryDirectory(companyId, `${issueId}-${index}`, {
          sharedGroupOwnership: {
            resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : 0),
            warn: () => {},
          },
        });
      }
      const after = (await readdir("/proc/self/fd")).length;
      expect(after).toBe(before);
      await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
    });

    it("does not repair summary parents when the server uid does not own them", async () => {
      const realGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : null;
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (!realGetuid || gid == null) return;
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o755);
      (process as unknown as { getuid: () => number }).getuid = () => realGetuid() + 1;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId, {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        const parentInfo = await stat(companyDir);
        expect(parentInfo.mode & 0o7777).toBe(0o755);
      } finally {
        (process as unknown as { getuid: () => number }).getuid = realGetuid;
        await rm(companyDir, { recursive: true, force: true });
      }
    });

    it("does not repair summary parents when the group lookup fails", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-fail-"));
      await writeFile(path.join(binDir, "getent"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId);
        const parentInfo = await stat(companyDir);
        // A failed lookup must not become gid 0: no repair at all.
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o755);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("stops parent repair at the first folder the server does not own", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o755);
      const rootIno = (await stat(summaryNonGitRoot())).ino;
      const handle = await open(tmpdir(), "r");
      const prototype = Object.getPrototypeOf(handle) as {
        stat: (...args: unknown[]) => Promise<{ ino: number; uid: number }>;
      };
      await handle.close();
      const realStat = prototype.stat;
      const spy = vi.spyOn(prototype, "stat").mockImplementation(async function (
        this: unknown,
        ...args: unknown[]
      ) {
        const result = await realStat.apply(this, args);
        if (result.ino === rootIno) result.uid += 1;
        return result;
      });
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID(), {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        expect(spy).toHaveBeenCalled();
        const companyInfo = await stat(companyDir);
        expect(companyInfo.mode & 0o7777).toBe(0o755);
      } finally {
        vi.restoreAllMocks();
        await rm(companyDir, { recursive: true, force: true });
      }
    });

    it("keeps a refused folder's mode and group, with only the leaf chowned", async () => {
      await mkdir(summaryNonGitRoot(), { recursive: true });
      const rootModeBefore = (await stat(summaryNonGitRoot())).mode & 0o7777;
      await chmod(summaryNonGitRoot(), 0o755);
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      const handle = await open(tmpdir(), "r");
      const prototype = Object.getPrototypeOf(handle) as {
        chown: (...args: unknown[]) => Promise<void>;
      };
      await handle.close();
      const chownSpy = vi.spyOn(prototype, "chown");
      const realGetuid = process.getuid!.bind(process);
      (process as unknown as { getuid: () => number }).getuid = () => realGetuid() + 1;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID(), {
          sharedGroupOwnership: {
            resolveGid: async () => process.getgid!() + 1,
            warn: () => {},
          },
        });
        expect((await stat(summaryNonGitRoot())).mode & 0o7777).toBe(0o755);
        // The requested group differs from the folder group, so any request
        // before the owner check is visible: only the leaf may be chowned.
        expect(chownSpy).toHaveBeenCalledTimes(1);
      } finally {
        (process as unknown as { getuid: () => number }).getuid = realGetuid;
        vi.restoreAllMocks();
        await chmod(summaryNonGitRoot(), rootModeBefore);
        await rm(companyDir, { recursive: true, force: true });
      }
    });

    it("leaves no open handle after refused parent repairs", async () => {
      const realGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : null;
      if (!realGetuid || process.platform !== "linux") return;
      const companyId = randomUUID();
      const options = () => ({
        sharedGroupOwnership: {
          resolveGid: async () => (typeof process.getgid === "function" ? process.getgid() : 0),
          warn: () => {},
        },
      });
      (process as unknown as { getuid: () => number }).getuid = () => realGetuid() + 1;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID(), options());
        const before = (await readdir("/proc/self/fd")).length;
        for (let index = 0; index < 10; index += 1) {
          await provisionNonGitSummaryDirectory(companyId, randomUUID(), options());
        }
        expect((await readdir("/proc/self/fd")).length).toBe(before);
      } finally {
        (process as unknown as { getuid: () => number }).getuid = realGetuid;
        await rm(path.join(summaryNonGitRoot(), companyId), { recursive: true, force: true });
      }
    });

    it("repairs summary parents when the group lookup takes 800 ms", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-slow-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\nsleep 0.8\necho "agents:x:${gid}:"\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o700);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId);
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2710);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("repairs summary parents when the group has ten members", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const members = Array.from({ length: 10 }, (_, index) => `member0${index}`).join(",");
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-members-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\necho "agents:x:${gid}:${members}"\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o700);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId);
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2710);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("leaves parent folders unchanged when the group change is refused", async () => {
      await mkdir(summaryNonGitRoot(), { recursive: true });
      const rootModeBefore = (await stat(summaryNonGitRoot())).mode & 0o7777;
      await chmod(summaryNonGitRoot(), 0o755);
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o755);
      const handle = await open(tmpdir(), "r");
      const prototype = Object.getPrototypeOf(handle) as {
        chown: (...args: unknown[]) => Promise<void>;
      };
      await handle.close();
      vi.spyOn(prototype, "chown").mockRejectedValue(
        Object.assign(new Error("EPERM"), { code: "EPERM" }),
      );
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID(), {
          sharedGroupOwnership: {
            resolveGid: async () => process.getgid!() + 1,
            warn: () => {},
          },
        });
        for (const folder of [summaryNonGitRoot(), companyDir]) {
          expect((await stat(folder)).mode & 0o7777).toBe(0o755);
        }
      } finally {
        vi.restoreAllMocks();
        await chmod(summaryNonGitRoot(), rootModeBefore);
        await rm(companyDir, { recursive: true, force: true });
      }
    });

    it("does not wait for a group lookup that never answers", async () => {
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-hung-"));
      await writeFile(path.join(binDir, "getent"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o755);
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect((await stat(companyDir)).mode & 0o7777).toBe(0o755);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    }, 14_000);

    it("repairs summary parents when the group lookup takes 4 seconds", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-4s-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\nsleep 4\necho "agents:x:${gid}:"\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o755);
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect((await stat(companyDir)).mode & 0o7777).toBe(0o2715);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    }, 14_000);

    it("repairs summary parents when the group has 300 members", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const members = Array.from({ length: 300 }, (_, index) => `member${index}`).join(",");
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-300-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\necho "agents:x:${gid}:${members}"\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o755);
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect((await stat(companyDir)).mode & 0o7777).toBe(0o2715);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("repairs summary parents when the group lookup prints exactly 4,096 bytes", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const prefix = `agents:x:${gid}:`;
      const line = prefix + "a".repeat(4095 - prefix.length);
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-4096-"));
      await writeFile(path.join(binDir, "getent"), `#!/bin/sh\necho "${line}"\n`, { mode: 0o755 });
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o755);
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect((await stat(companyDir)).mode & 0o7777).toBe(0o2715);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("leaves summary parents when the group lookup prints 4,097 bytes", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const prefix = `agents:x:${gid}:`;
      const line = prefix + "a".repeat(4096 - prefix.length);
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-4097-"));
      await writeFile(path.join(binDir, "getent"), `#!/bin/sh\necho "${line}"\n`, { mode: 0o755 });
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(summaryNonGitRoot(), 0o755);
      await chmod(companyDir, 0o755);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect((await stat(companyDir)).mode & 0o7777).toBe(0o755);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("requests no group change when the group lookup fails", async () => {
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-fail-"));
      await writeFile(path.join(binDir, "getent"), "#!/bin/sh\nexit 2\n", { mode: 0o755 });
      const companyId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      const handle = await open(tmpdir(), "r");
      const prototype = Object.getPrototypeOf(handle) as {
        chown: (...args: unknown[]) => Promise<void>;
      };
      await handle.close();
      const chownSpy = vi.spyOn(prototype, "chown");
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, randomUUID());
        expect(chownSpy).not.toHaveBeenCalled();
      } finally {
        process.env.PATH = previousPath;
        vi.restoreAllMocks();
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("does not repair summary parents for a folder owned above the server uid", async () => {
      const realGetuid = typeof process.getuid === "function" ? process.getuid.bind(process) : null;
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (!realGetuid || gid == null || realGetuid() === 0) return;
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o755);
      (process as unknown as { getuid: () => number }).getuid = () => realGetuid() - 1;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId, {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        const parentInfo = await stat(companyDir);
        expect(parentInfo.mode & 0o7777).toBe(0o755);
      } finally {
        (process as unknown as { getuid: () => number }).getuid = realGetuid;
        await rm(companyDir, { recursive: true, force: true });
      }
    });

    it("repairs summary parents when the group lookup is slow", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null) return;
      const binDir = await mkdtemp(path.join(tmpdir(), "summary-getent-slow-"));
      await writeFile(
        path.join(binDir, "getent"),
        `#!/bin/sh\nsleep 0.2\nif [ "$1" = "group" ] && [ "$2" = "agents" ]; then echo "agents:x:${gid}:"; exit 0; fi\nexit 2\n`,
        { mode: 0o755 },
      );
      const companyId = randomUUID();
      const issueId = randomUUID();
      const companyDir = path.join(summaryNonGitRoot(), companyId);
      await mkdir(companyDir, { recursive: true });
      await chmod(companyDir, 0o700);
      const previousPath = process.env.PATH;
      process.env.PATH = `${binDir}:${previousPath ?? ""}`;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId);
        const parentInfo = await stat(companyDir);
        expect(parentInfo.gid).toBe(gid);
        expect(parentInfo.mode & 0o7777).toBe(0o2710);
      } finally {
        process.env.PATH = previousPath;
        await rm(companyDir, { recursive: true, force: true });
        await rm(binDir, { recursive: true, force: true });
      }
    });

    it("does not repair a company folder when the summary root itself is a symlink", async () => {
      const gid = typeof process.getgid === "function" ? process.getgid() : null;
      if (gid == null || process.platform === "win32") return;
      const tmpRoot = await mkdtemp(path.join(tmpdir(), "summary-link-root-"));
      const outside = await mkdtemp(path.join(tmpdir(), "summary-link-outside-"));
      await chmod(outside, 0o775);
      await symlink(outside, path.join(tmpRoot, "paperclip-summary-nongit"), "dir");
      const companyId = randomUUID();
      const issueId = randomUUID();
      const previousTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = tmpRoot;
      try {
        await provisionNonGitSummaryDirectory(companyId, issueId, {
          sharedGroupOwnership: { resolveGid: async () => gid, warn: () => {} },
        });
        // Root-first repair stops at the symlinked root: neither the outside
        // target nor the company folder created through it is chmodded.
        expect((await stat(outside)).mode & 0o7777).toBe(0o775);
        const companyInfo = await stat(path.join(outside, companyId));
        expect(companyInfo.mode & 0o2000).toBe(0);
        expect(companyInfo.gid).toBe(gid);
      } finally {
        if (previousTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = previousTmpdir;
        await rm(tmpRoot, { recursive: true, force: true });
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("cleanup of an archived runtime-created summary workspace removes the directory and the row", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Archived summary",
        status: "done",
        priority: "medium",
        deliveryRequirement: "record_only",
      });
      const cwd = path.join(tmpdir(), "paperclip-summary-nongit", companyId, issueId);
      await mkdir(cwd, { recursive: true });
      await writeFile(path.join(cwd, "note.txt"), "summary\n");
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Summary workspace",
        status: "archived",
        cwd,
        branchName: null,
        repoUrl: null,
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();
      const cleanup = await cleanupExecutionWorkspaceArtifacts({ db, workspace });
      expect(cleanup.cleaned).toBe(true);
      await expect(stat(cwd)).rejects.toThrow();
      await deleteReclaimedSummaryWorkspaceRow(db, workspace);
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toEqual([]);
    });

    it("keeps an archived runtime-created summary workspace while its run is active", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const agentId = await seedPlainAgent(companyId);
      const issueId = randomUUID();
      const runId = await seedRun(companyId, agentId, issueId);
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Cancelled summary with active run",
        status: "cancelled",
        priority: "medium",
        deliveryRequirement: "record_only",
        checkoutRunId: runId,
      });
      const cwd = path.join(tmpdir(), "paperclip-summary-nongit", companyId, issueId);
      await mkdir(cwd, { recursive: true });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Active summary workspace",
        status: "archived",
        cwd,
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();

      const sweep = await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces();

      expect(sweep).toMatchObject({ archived: 0, skippedActiveRun: 1 });
      await expect(stat(cwd)).resolves.toBeDefined();
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
    });

    it("restores an unowned archived summary without making archive cleanup own it", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Unowned archived summary",
        status: "done",
        priority: "medium",
        deliveryRequirement: "record_only",
      });
      await db.insert(summarySlots).values({
        companyId,
        scopeKind: "project",
        scopeId: projectId,
        slotKey: "header",
        status: "generating",
        generatingIssueId: issueId,
      });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Unowned summary workspace",
        status: "archived",
        cwd: path.join(tmpdir(), "discarded-summary-workspace", issueId),
        metadata: { createdByRuntime: false, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();

      await expect(restoreArchivedProjectSummaryWorkspace(db, {
        companyId,
        issueId,
        workspaceId: workspace.id,
      })).resolves.toBe(true);
      const restored = await db.select().from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id)).then((rows) => rows[0]!);
      expect(restored.metadata).toMatchObject({ createdByRuntime: false, [SUMMARY_NONGIT_METADATA_KEY]: true });
      expect(restored.cwd).not.toBeNull();

      const svc = executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 });
      await svc.sweepTerminalWorkspaces();
      await svc.sweepTerminalWorkspaces();

      await expect(stat(restored.cwd!)).resolves.toBeDefined();
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
      await rm(restored.cwd!, { recursive: true, force: true });
    });

    it("restores an owned archived summary and archive cleanup reclaims it", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        projectId,
        title: "Owned archived summary",
        status: "done",
        priority: "medium",
        deliveryRequirement: "record_only",
      });
      await db.insert(summarySlots).values({
        companyId,
        scopeKind: "project",
        scopeId: projectId,
        slotKey: "header",
        status: "generating",
        generatingIssueId: issueId,
      });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        sourceIssueId: issueId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Owned summary workspace",
        status: "archived",
        cwd: path.join(tmpdir(), "discarded-summary-workspace", issueId),
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();

      await expect(restoreArchivedProjectSummaryWorkspace(db, {
        companyId,
        issueId,
        workspaceId: workspace.id,
      })).resolves.toBe(true);
      const restored = await db.select().from(executionWorkspaces)
        .where(eq(executionWorkspaces.id, workspace.id)).then((rows) => rows[0]!);
      expect(restored.metadata).toMatchObject({ createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: true });
      expect(restored.cwd).not.toBeNull();

      await executionWorkspaceService(db, { workspaceReaperCooldownDays: 0 }).sweepTerminalWorkspaces();

      await expect(stat(restored.cwd!)).rejects.toThrow();
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toEqual([]);
    });

    it("row deletion rejects path-only and marker-missing ownership", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const issueId = randomUUID();
      const cwd = path.join(tmpdir(), "paperclip-summary-nongit", companyId, issueId);
      await mkdir(cwd, { recursive: true });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId,
        projectId,
        mode: "shared_workspace",
        strategyType: "project_primary",
        providerType: "local_fs",
        name: "Unowned summary path",
        status: "archived",
        cwd,
        metadata: { createdByRuntime: false, [SUMMARY_NONGIT_METADATA_KEY]: true },
      }).returning();

      await deleteReclaimedSummaryWorkspaceRow(db, workspace);
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);

      const [markerMissing] = await db.update(executionWorkspaces).set({
        metadata: { createdByRuntime: true, [SUMMARY_NONGIT_METADATA_KEY]: false },
      }).where(eq(executionWorkspaces.id, workspace.id)).returning();
      await deleteReclaimedSummaryWorkspaceRow(db, markerMissing!);
      await expect(db.select().from(executionWorkspaces).where(eq(executionWorkspaces.id, workspace.id))).resolves.toHaveLength(1);
      await rm(cwd, { recursive: true, force: true });
    });

    it("omitting workspace keys on a record-only create assigns git_worktree", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId } = await seedGitProject(companyId, checkout);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const created = await issueService(db).create(companyId, {
            projectId,
            title: "Omitted workspace keys",
            status: "todo",
            priority: "medium",
            deliveryRequirement: "record_only",
          });
          expect(created.executionWorkspaceSettings).toMatchObject({
            mode: "isolated_workspace",
            workspaceStrategy: { type: "git_worktree" },
          });
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("leaves repository_delivery creation on the project default", async () => {
      const checkout = await gitCheckout();
      try {
        const companyId = await seedCompany();
        const { projectId, projectWorkspaceId } = await seedGitProject(companyId, checkout);
        const previous = await instanceSettingsService(db).getExperimental();
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
        try {
          const created = await issueService(db).create(companyId, {
            projectId,
            title: "Repository delivery",
            status: "todo",
            priority: "medium",
            deliveryRequirement: "repository_delivery",
          });
          expect(created.deliveryRequirement).toBe("repository_delivery");
          expect(created.projectWorkspaceId).toBe(projectWorkspaceId);
          expect(created.executionWorkspaceSettings).not.toMatchObject({
            workspaceStrategy: { type: "git_worktree" },
          });
          expect(created.executionWorkspaceId).toBeNull();
        } finally {
          await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
        }
      } finally {
        await rm(checkout, { recursive: true, force: true });
      }
    });

    it("keeps an execution-workspace summary bound to the requested workspace", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const projectWorkspaceId = await seedProjectWorkspace(companyId, projectId);
      const executionWorkspaceId = await seedExecutionWorkspace(companyId, projectId, projectWorkspaceId);
      await seedSummarizer(companyId);
      const previous = await instanceSettingsService(db).getExperimental();
      await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: true });
      try {
        const result = await summarySlotService(db).generate(
          executionWorkspaceSelector(companyId, executionWorkspaceId),
          { userId: "board-user" },
        );
        const issueRow = await db.select().from(issues).where(eq(issues.id, result.generatingIssue.id)).then((rows) => rows[0]!);
        expect(issueRow.executionWorkspaceId).toBe(executionWorkspaceId);
        expect(issueRow.projectWorkspaceId).toBe(projectWorkspaceId);
        expect(issueRow.deliveryRequirement).toBe("record_only");
        if (issueRow.executionWorkspaceSettings && typeof issueRow.executionWorkspaceSettings === "object") {
          expect(issueRow.executionWorkspaceSettings).not.toMatchObject({
            workspaceStrategy: { type: "git_worktree" },
          });
          expect(issueRow.executionWorkspaceSettings).not.toMatchObject({
            mode: "agent_default",
          });
        }
      } finally {
        await instanceSettingsService(db).updateExperimental({ enableIsolatedWorkspaces: previous.enableIsolatedWorkspaces });
      }
    });
  });
});
