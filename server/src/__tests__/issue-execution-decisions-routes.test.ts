import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi, type AsymmetricMatchersContaining } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  heartbeatRunEvents,
  heartbeatRuns,
  issueChildCarrierAttributions,
  issueExecutionDecisions,
  issueWorkProducts,
  issues,
  projects,
  executionWorkspaces,
  externalObjects,
  externalObjectMentions,
  activityLog,
  companyMemberships,
  agentWakeupRequests,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issueDeliveryReceipts,
  issueDeliveryReceiptLinks,
  summarySlots,
} from "@paperclipai/db";
import { REDACTED_EVENT_VALUE } from "../redaction.js";
import type { IssueDeliveryRequirement } from "@paperclipai/shared";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { runApprovalStatusReconcilerTick } from "../services/approval-status-reconciler.js";
import { heartbeatService } from "../services/heartbeat.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import type * as GitHubFetch from "../services/github-fetch.js";
import type * as GitHubCredential from "../services/github-credential.js";
import * as childCarrierAttribution from "../services/child-carrier-attribution.js";
import { carrierOwnerChildAttributionBlock, childCarrierCommits } from "../services/child-carrier-attribution.js";

const github = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("../services/github-fetch.js", async (original) => ({
  ...await original<typeof GitHubFetch>(),
  // SUP-21902: the done-transition guard resolves the declared probe head and the
  // delivery default branch tip through the commits API; the mocked remote serves
  // the same head for both, so the fixtures' named probe heads match the merge head.
  ghFetch: (url: string, init?: RequestInit) =>
    typeof url === "string" && /\/commits\/[^/?]+$/.test(url)
      ? Promise.resolve({ ok: true, status: 200, json: async () => ({ sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" }) } as unknown as Response)
      : github(url, init),
}));
vi.mock("../services/github-credential.js", async (original) => {
  const actual = await original<typeof GitHubCredential>();
  const credential = { token: "sandbox-token", scope: "company", secretName: "sandbox" };
  return {
    ...actual,
    resolveGitHubToken: async () => credential,
    resolveGitHubTokenForRepo: async () => credential,
    resolveGitHubTokenCandidatesForRepo: async () => [credential],
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres execution-decisions route tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

type Db = ReturnType<typeof createDb>;
type CompanyRow = typeof companies.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

const CONTRACT_FIELDS = [
  "id",
  "issueId",
  "stageId",
  "stageType",
  "actorAgentId",
  "actorUserId",
  "outcome",
  "body",
  "createdByRunId",
  "createdAt",
] as const;

function createApp(db: Db, actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", issueRoutes(db, {} as any));
  app.use(errorHandler);
  return app;
}

function boardActor(company: CompanyRow): Express.Request["actor"] {
  return {
    type: "board",
    userId: "board-user",
    companyIds: [company.id],
    memberships: [{ companyId: company.id, membershipRole: "operator", status: "active" }],
    isInstanceAdmin: true,
    source: "local_implicit",
  };
}

function agentActor(company: CompanyRow, agent: AgentRow, runId: string): Express.Request["actor"] {
  return {
    type: "agent",
    agentId: agent.id,
    companyId: company.id,
    runId,
    source: "agent_jwt",
  };
}

async function seedCompany(db: Db, label = "Decisions", issuePrefix?: string) {
  const nonce = randomUUID().slice(0, 8);
  const [company] = await db.insert(companies).values({
    name: `${label} ${nonce}`,
    issuePrefix: issuePrefix ?? `DC${nonce.toUpperCase()}`,
    defaultResponsibleUserId: "board-user",
  }).returning();
  return company!;
}

async function seedAgent(db: Db, companyId: string, permissions: Record<string, unknown> = {}) {
  const [agent] = await db.insert(agents).values({
    companyId,
    name: `Agent ${randomUUID().slice(0, 6)}`,
    role: "engineer",
    adapterType: "process",
    adapterConfig: {},
    runtimeConfig: {},
    permissions,
  }).returning();
  return agent!;
}

// The done-transition guard writes its audit rows fire-and-forget (`void writeAuditLog`),
// so a refused request can return before its activity_log insert commits. That insert
// can land between the activity_log delete and the companies delete in teardown and
// block it with activity_log_company_id_companies_id_fk. Re-clear the log and retry.
// Once the company is gone a still-late insert fails the same FK and is swallowed.
function causedByActivityLogCompanyFk(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 6; depth += 1) {
    if ((current as { constraint_name?: unknown }).constraint_name === "activity_log_company_id_companies_id_fk") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

async function deleteCompaniesAfterLateAuditWrites(db: Db) {
  for (let attempt = 0; ; attempt += 1) {
    await db.delete(activityLog);
    try {
      await db.delete(companies);
      return;
    } catch (error) {
      if (attempt >= 4 || !causedByActivityLogCompanyFk(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function seedProject(db: Db, companyId: string, name: string) {
  const [project] = await db.insert(projects).values({
    companyId,
    name,
    status: "in_progress",
  }).returning();
  return project!;
}

async function seedIssue(db: Db, input: {
  companyId: string;
  projectId?: string | null;
  title: string;
  status?: string;
  executionPolicy?: Record<string, unknown>;
  deliveryRequirement?: IssueDeliveryRequirement;
  assigneeAgentId?: string | null;
}) {
  const [issue] = await db.insert(issues).values({
    companyId: input.companyId,
    projectId: input.projectId ?? null,
    parentId: null,
    title: input.title,
    status: input.status ?? "todo",
    priority: "medium",
    assigneeAgentId: input.assigneeAgentId ?? null,
    responsibleUserId: "board-user",
    deliveryRequirement: input.deliveryRequirement,
    executionPolicy: input.executionPolicy ?? null,
  }).returning();
  return issue!;
}

async function seedDecision(db: Db, input: {
  companyId: string;
  issueId: string;
  stageId: string;
  stageType: string;
  actorAgentId?: string | null;
  actorUserId?: string | null;
  outcome: string;
  body: string;
  createdAt: Date;
  deliveredHeadSha?: string | null;
}) {
  const [row] = await db.insert(issueExecutionDecisions).values({
    companyId: input.companyId,
    issueId: input.issueId,
    stageId: input.stageId,
    stageType: input.stageType,
    actorAgentId: input.actorAgentId ?? null,
    actorUserId: input.actorUserId ?? null,
    outcome: input.outcome,
    body: input.body,
    createdByRunId: null,
    createdAt: input.createdAt,
    deliveredHeadSha: input.deliveredHeadSha ?? null,
  }).returning();
  return row!;
}

describeEmbeddedPostgres("issue execution-decisions read route (ADR-073 D4)", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  // SUP-24409: the statement recorder is the postgres.js `debug` hook of the suite's client: every
  // statement the client builds, on any of its connections (transaction scopes included), with its
  // parameter-free text. It records nothing until `start()`, and stops by itself at the first
  // statement that matches `stopWhen`.
  const recorder = {
    seen: [] as { text: string; at: number }[],
    active: false,
    stopWhen: null as ((text: string) => boolean) | null,
    start(stopWhen: (text: string) => boolean = () => false) {
      this.seen = []; this.stopWhen = stopWhen; this.active = true;
    },
    stop() { this.active = false; return this.seen; },
  };
  const previousKeyFile = process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
  const previousAllowKeyGeneration = process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION;
  const previousSchedulingSuppression = process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
  const secretsTmpDir = path.join(os.tmpdir(), `paperclip-exec-decisions-redaction-${randomUUID()}`);

  beforeAll(async () => {
    process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = "true";
    mkdirSync(secretsTmpDir, { recursive: true });
    process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = path.join(secretsTmpDir, "master.key");
    process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION = "1";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-execution-decisions-");
    db = createDb(tempDb.connectionString);
    (db as unknown as { $client: { options: { debug?: unknown } } }).$client.options.debug = (_id: unknown, text: string) => {
      if (!recorder.active) return;
      recorder.seen.push({ text, at: performance.now() });
      if (recorder.stopWhen?.(text)) recorder.active = false;
    };
  }, 20_000);

  afterEach(async () => {
    github.mockReset();
    // The routes enqueue stage wakes fire-and-forget (`void enqueueExecutionStageWakeup(...)`
    // in the board stage-decision route), so a wake can still be running after the
    // response. Its agent_wakeup_requests insert can then commit between the
    // agentWakeupRequests and agents deletes below and fail the agents delete with
    // agent_wakeup_requests_agent_id_agents_id_fk. Await every in-flight wake first.
    await heartbeatService(db).drainActiveRunExecutions();
    await db.delete(issueDeliveryReceiptLinks);
    await db.delete(issueDeliveryReceipts);
    await db.delete(activityLog);
    await db.delete(companyMemberships);
    await db.delete(externalObjectMentions);
    await db.delete(externalObjects);
    await db.delete(issueThreadInteractions);
    await db.delete(issueRecoveryActions);
    await db.delete(issueComments);
    await db.delete(issueExecutionDecisions);
    await db.delete(summarySlots);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agents);
    await db.delete(executionWorkspaces);
    await db.delete(projects);
    await deleteCompaniesAfterLateAuditWrites(db);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
    if (previousKeyFile === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE;
    else process.env.PAPERCLIP_SECRETS_MASTER_KEY_FILE = previousKeyFile;
    if (previousAllowKeyGeneration === undefined) delete process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION;
    else process.env.PAPERCLIP_SECRETS_ALLOW_KEY_GENERATION = previousAllowKeyGeneration;
    if (previousSchedulingSuppression === undefined) delete process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS;
    else process.env.PAPERCLIP_DATABASE_RESTORE_IN_PROGRESS = previousSchedulingSuppression;
    rmSync(secretsTmpDir, { recursive: true, force: true });
  });

  async function pendingDelivery({
    draft = false,
    missing = false,
    mid = false,
    repo = true,
    unmentioned = false,
    holdPull = false,
    mergeArmingEnabled = false,
    issuePrefix,
    deliveryRequirement,
    assigneeAgentId = null,
    mentionState,
    openListLink,
    openListEntries,
    adr072 = false,
    atStage = 0,
    laterStages,
    projectionGap = false,
    foreignMergedMention = false,
  }: {
    draft?: boolean;
    missing?: boolean;
    mid?: boolean;
    repo?: boolean;
    unmentioned?: boolean;
    holdPull?: boolean;
    mergeArmingEnabled?: boolean;
    issuePrefix?: string;
    deliveryRequirement?: IssueDeliveryRequirement;
    assigneeAgentId?: string | null;
    /** SUP-22346: cache the mentioned PR as merged/closed out-of-band ("merged" | "ambiguous") or closed-unmerged. */
    mentionState?: "merged" | "ambiguous" | "closed-unmerged" | "stale-draft-merged";
    /**
     * SUP-24033: only with mentionState "stale-draft-merged". The cached mention
     * is a stale open draft of the delivery PR that has since merged; the live
     * open-PR list is a SHORT page of unrelated PRs, optionally with this Link header.
     */
    openListLink?: string;
    /** SUP-24033: replaces the 50 unrelated well-formed entries of the open-PR list (malformed-entry cells). */
    openListEntries?: unknown[];
    /** SUP-24085: an ADR-072 close ladder — review (pre_merge), review (post_merge), approval (post_merge). */
    adr072?: boolean;
    /** Index of the pending stage; every earlier stage is completed. */
    atStage?: number;
    /** Record every stage after `atStage` as completed, as completed and skipped, or (legacy shape) skipped only. */
    laterStages?: "completed" | "skipped" | "skipped-only";
    /** Drop the stage before `atStage` from `completedStageIds` while its approved decision row stays (a lost projection). */
    projectionGap?: boolean;
    /**
     * SUP-24825: mention a live-merged PR in another repository (the card cites a
     * deliverable that landed elsewhere). It is the card's only merged mention.
     */
    foreignMergedMention?: boolean;
  } = {}) {
    const company = await seedCompany(db, "Decisions", issuePrefix);
    if (mergeArmingEnabled) {
      await db.update(companies).set({ mergeArmingEnabled: true }).where(eq(companies.id, company.id));
    }
    await db.insert(companyMemberships).values({
      companyId: company.id, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner",
    });
    const author = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Delivery");
    const stageId = randomUUID();
    const participants = [{ type: "user", userId: "board-user" }];
    const stages: Array<{ id: string; type: string; phase?: string; participants: typeof participants }> = adr072
      ? [
          { id: stageId, type: "review", phase: "pre_merge", participants },
          { id: randomUUID(), type: "review", phase: "post_merge", participants },
          { id: randomUUID(), type: "approval", phase: "post_merge", participants },
        ]
      : [{ id: stageId, type: "review", participants }];
    if (mid) stages.push({ id: randomUUID(), type: "approval", participants });
    const stageIds = stages.map((stage) => stage.id);
    const laterStageIds = laterStages ? stageIds.slice(atStage + 1) : [];
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Final delivery",
      status: "in_review",
      executionPolicy: { mode: "normal", stages },
      deliveryRequirement,
      assigneeAgentId,
    });
    const identifier = `${company.issuePrefix}-1`;
    const branch = `${identifier}-delivery`;
    let workspaceId: string | null = null;
    if (repo) {
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId: company.id, projectId: project.id, sourceIssueId: issue.id,
        mode: "isolated_workspace", strategyType: "git_worktree", name: branch,
        status: "active", cwd: "/tmp/as02-no-local-repo", repoUrl: "https://github.com/TEA-Core/paperclip",
        baseRef: "main", branchName: branch, providerType: "git_worktree",
      }).returning();
      workspaceId = workspace!.id;
    }
    await db.update(issues).set({
      identifier, issueNumber: 1, createdByAgentId: author.id, assigneeUserId: "board-user",
      executionWorkspaceId: workspaceId,
      executionState: {
        status: "pending", currentStageId: stageIds[atStage], currentStageIndex: atStage,
        currentStageType: stages[atStage]!.type, currentParticipant: { type: "user", userId: "board-user" },
        returnAssignee: { type: "agent", agentId: author.id },
        completedStageIds: [
          ...stageIds.slice(0, atStage).filter((id) => !(projectionGap && id === stageIds[atStage - 1])),
          ...(laterStages === "skipped-only" ? [] : laterStageIds),
        ],
        skippedStageIds: laterStages === "skipped" || laterStages === "skipped-only" ? laterStageIds : [],
        lastDecisionId: null, lastDecisionOutcome: null,
      },
    }).where(eq(issues.id, issue.id));
    // Completed stages carry their approved decision rows, as a real ladder does,
    // each made on the delivered head (the fixture PR head below).
    const decidedStageIds = [...stageIds.slice(0, atStage), ...(laterStages === "completed" ? laterStageIds : [])];
    for (const [index, decidedStageId] of decidedStageIds.entries()) {
      await seedDecision(db, {
        companyId: company.id, issueId: issue.id, stageId: decidedStageId,
        stageType: stages.find((stage) => stage.id === decidedStageId)!.type, actorUserId: "board-user",
        outcome: "approved", body: "Earlier stage approved.", createdAt: new Date(Date.now() - 120_000 + index * 1_000),
        deliveredHeadSha: "a".repeat(40),
      });
    }
    // SUP-22346: mentionState models the out-of-band-merged carrier — the
    // cached mention is closed, so every open-PR resolver sees nothing and the
    // live open-PR list is empty.
    const mergedMention = mentionState === "merged" || mentionState === "ambiguous" || mentionState === "stale-draft-merged";
    const pr = {
      number: 42, state: "open", draft, merged: false, node_id: "sandbox-pr",
      title: identifier, head: { ref: branch, sha: "a".repeat(40), repo: { full_name: "TEA-Core/paperclip" } },
      ...(mentionState
        ? {
            state: "closed" as const,
            merged: mergedMention,
            ...(mergedMention ? { merge_commit_sha: "c".repeat(40), base: { ref: "main" } } : {}),
          }
        : {}),
    };
    if (repo && !missing) {
      const [object] = await db.insert(externalObjects).values({
        companyId: company.id, providerKey: "github", objectType: "pull_request",
        externalId: "TEA-Core/paperclip#pull/42", displayKey: "42", displayTitle: identifier,
        sanitizedCanonicalUrl: "https://github.com/TEA-Core/paperclip/pull/42",
        canonicalIdentityHash: randomUUID(),
        data: mentionState === "stale-draft-merged" ? { ...pr, state: "open", draft: true, merged: false } : pr,
      }).returning();
      if (!unmentioned) {
        await db.insert(externalObjectMentions).values({
          companyId: company.id, sourceIssueId: issue.id, sourceKind: "description",
          objectId: object!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
          matchedTextRedacted: "delivery", sanitizedDisplayUrl: object!.sanitizedCanonicalUrl,
          canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
        });
      }
      if (mentionState === "ambiguous") {
        const [object43] = await db.insert(externalObjects).values({
          companyId: company.id, providerKey: "github", objectType: "pull_request",
          externalId: "TEA-Core/paperclip#pull/43", displayKey: "43", displayTitle: identifier,
          sanitizedCanonicalUrl: "https://github.com/TEA-Core/paperclip/pull/43",
          canonicalIdentityHash: randomUUID(), data: { ...pr, number: 43 },
        }).returning();
        await db.insert(externalObjectMentions).values({
          companyId: company.id, sourceIssueId: issue.id, sourceKind: "description",
          objectId: object43!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
          matchedTextRedacted: "delivery", sanitizedDisplayUrl: object43!.sanitizedCanonicalUrl,
          canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
        });
      }
      await db.insert(issueDeliveryReceipts).values({
        companyId: company.id, sourceIssueId: issue.id, provider: "github",
        owner: "tea-core", repo: "paperclip", pullRequestNumber: pr.number,
        headSha: pr.head.sha, branchName: branch, sourceDeliveryRecord: { fixture: true },
        recoveryReason: "authorized test publication", authorizedByActorType: "user",
        authorizedByActorId: "board-user", idempotencyKey: `fixture-${issue.id}-${pr.head.sha}`, state: "ready",
      });
      const [receipt] = await db.select({ id: issueDeliveryReceipts.id })
        .from(issueDeliveryReceipts)
        .where(eq(issueDeliveryReceipts.sourceIssueId, issue.id));
      await db.insert(issueDeliveryReceiptLinks).values({
        companyId: company.id, receiptId: receipt!.id, sourceIssueId: issue.id,
        externalObjectId: object!.id, provider: "github", owner: "tea-core", repo: "paperclip",
        pullRequestNumber: pr.number, headSha: pr.head.sha,
      });
    }
    // SUP-24825: the cited foreign PR is merged and its merge commit is on its own
    // base branch; nothing about it is this card's delivery.
    const foreignPr = {
      number: 525, state: "closed", draft: false, merged: true, node_id: "foreign-pr", title: "Foreign deliverable",
      head: { ref: "foreign-note", sha: "f".repeat(40), repo: { full_name: "TEA-Core/foreign-vault" } },
      merge_commit_sha: "e".repeat(40), base: { ref: "main" },
    };
    const foreignCompareReads: string[] = [];
    if (foreignMergedMention) {
      const [object] = await db.insert(externalObjects).values({
        companyId: company.id, providerKey: "github", objectType: "pull_request",
        externalId: "TEA-Core/foreign-vault#pull/525", displayKey: "525", displayTitle: foreignPr.title,
        sanitizedCanonicalUrl: "https://github.com/TEA-Core/foreign-vault/pull/525",
        canonicalIdentityHash: randomUUID(), data: foreignPr,
      }).returning();
      await db.insert(externalObjectMentions).values({
        companyId: company.id, sourceIssueId: issue.id, sourceKind: "description",
        objectId: object!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
        matchedTextRedacted: "evidence", sanitizedDisplayUrl: object!.sanitizedCanonicalUrl,
        canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
      });
    }
    const writes: Array<{ url: string; body: unknown }> = [];
    const armCalls: string[] = [];
    let prAfterPreflight: Partial<Omit<typeof pr, "state"> & { state: string | null }> | undefined;
    let releasePull!: () => void;
    let pullHeld!: () => void;
    const pullGate = new Promise<void>((resolve) => { releasePull = resolve; });
    const pullReached = new Promise<void>((resolve) => { pullHeld = resolve; });
    let pullHolds = holdPull;
    github.mockImplementation(async (input, init) => {
      const url = String(input);
      if (pullHolds && url.includes("/pulls/42")) {
        pullHolds = false;
        pullHeld();
        await pullGate;
      }
      if (init?.method === "POST" && url.endsWith("/graphql")) {
        if (String(init.body).includes("enablePullRequestAutoMerge")) {
          armCalls.push(String(init.body));
        }
        return Response.json({ data: { repository: { pullRequest: { reviewDecision: "APPROVED" } } } });
      }
      if (init?.method === "POST") {
        writes.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({ id: 1 });
      }
      if (url.includes("/repos/TEA-Core/foreign-vault/pulls/525")) return Response.json(foreignPr);
      if (url.includes("/repos/TEA-Core/foreign-vault/compare/")) {
        foreignCompareReads.push(url);
        return Response.json({ status: "behind", ahead_by: 0 });
      }
      if (url.includes("/pulls/43")) {
        return Response.json({ ...pr, number: 43 });
      }
      if (url.includes("/pulls/42")) {
        const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
        return Response.json(stored!.executionState?.lastDecisionOutcome === "approved"
          ? { ...pr, ...prAfterPreflight } : pr);
      }
      if (url.includes("/pulls?")) {
        if (mentionState === "stale-draft-merged") {
          const unrelated = openListEntries ?? Array.from({ length: 50 }, (_, i) => ({
            number: 1000 + i, draft: false, title: `Unrelated ${i}`, body: null, head: { ref: `unrelated-${i}` },
          }));
          return Response.json(unrelated, openListLink ? { headers: { link: openListLink } } : undefined);
        }
        return Response.json(mentionState ? [] : missing ? [] : [pr]);
      }
      if (url.includes("/issues/42/comments?")) return Response.json([]);
      if (url.includes("/compare/")) {
        return Response.json(mergedMention ? { status: "behind", ahead_by: 0 } : { ahead_by: 1 });
      }
      if (url.includes("/git/ref/")) return Response.json({ object: { sha: pr.head.sha } });
      throw new Error(`Unexpected sandbox request: ${url}`);
    });
    return {
      company, issue, stageId, stageIds, writes, armCalls, pr, foreignCompareReads,
      pullReached, releasePull,
      moveHead: (sha = "b".repeat(40)) => { prAfterPreflight = { head: { ...pr.head, sha } }; },
      approve: (extra: Record<string, unknown> = {}) => request(createApp(db, boardActor(company))).patch(`/api/issues/${issue.id}`)
        .send({ status: "done", comment: "Independent final review approved.", ...extra }),
      read: async () => (await db.select().from(issues).where(eq(issues.id, issue.id)))[0]!,
    };
  }
  async function raceAtDecisionTransaction(
    fixture: { pullReached: Promise<void>; releasePull: () => void },
    response: Promise<request.Response>,
    mutate: () => Promise<unknown>,
  ) {
    await fixture.pullReached;
    const transact = db.transaction.bind(db);
    let raced = false;
    const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof db.transaction>) => {
      // Upstream writes each pool-side issue activity row in its own short
      // transaction (delivery-work notification). The guard's preflight audit
      // rows open those before the decision transaction; they are not it.
      const activityWrite = new Error().stack?.includes("persistActivity") ?? false;
      if (!raced && !activityWrite) {
        raced = true;
        await mutate();
      }
      return transact(...args);
    }) as typeof db.transaction);
    try {
      fixture.releasePull();
      const result = await response;
      expect(raced).toBe(true);
      return result;
    } finally {
      fixture.releasePull();
      spy.mockRestore();
    }
  }

  it("allows a project summary generation issue to finish without a delivery PR", async () => {
    const fixture = await pendingDelivery({ missing: true });
    await db.insert(summarySlots).values({
      companyId: fixture.company.id,
      scopeKind: "project",
      scopeId: fixture.issue.projectId,
      slotKey: "header",
      generatingIssueId: fixture.issue.id,
      status: "generating",
    });

    const response = await fixture.approve();

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await fixture.read()).status).toBe("done");
  });

  it("records a record-only final approval without requiring an open delivery PR", async () => {
    const fixture = await pendingDelivery({ deliveryRequirement: "record_only", missing: true });
    const response = await fixture.approve();

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.deliveryRequirement).toBe("record_only");
    expect(fixture.writes).toEqual([]);
  });

  it("refuses final draft delivery without completing or recording an approval", async () => {
    const fixture = await pendingDelivery({ draft: true });
    const response = await fixture.approve();
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ details: { code: "approval_final_delivery_preflight", reason: expect.stringContaining("head_draft") } });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("refuses a summary exemption when its slot binding is cleared during preflight", async () => {
    const fixture = await pendingDelivery({ missing: true });
    await db.insert(summarySlots).values({
      companyId: fixture.company.id,
      scopeKind: "project",
      scopeId: fixture.issue.projectId,
      slotKey: "header",
      generatingIssueId: fixture.issue.id,
      status: "generating",
    });
    const transact = db.transaction.bind(db);
    let raced = false;
    const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof db.transaction>) => {
      // Same as raceAtDecisionTransaction: skip upstream's per-row activity
      // transactions so the slot is cleared after the preflight read.
      if (!raced && !(new Error().stack?.includes("persistActivity") ?? false)) {
        raced = true;
        await db.delete(summarySlots).where(eq(summarySlots.generatingIssueId, fixture.issue.id));
      }
      return transact(...args);
    }) as typeof db.transaction);
    try {
      const response = await fixture.approve();
      expect(response.status).toBe(409);
      expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("names the delivery owner and leaves missing delivery pending", async () => {
    const fixture = await pendingDelivery({ missing: true });
    const response = await fixture.approve();
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ deliveryOwnerIssueId: fixture.issue.id });
    expect(response.body.details.remedy).toContain(fixture.issue.id);
    expect((await fixture.read()).executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("publishes the independently approved ready delivery head", async () => {
    const fixture = await pendingDelivery();
    expect((await fixture.approve()).status).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved",
      approvalStatus: { approvedHeadSha: fixture.pr.head.sha, publishedHeadSha: fixture.pr.head.sha },
    });
    expect(fixture.writes).toEqual([{
      url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
      body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
    }]);
  });

  it("does not hold the issue row while the final delivery preflight awaits GitHub", async () => {
    const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    try {
      const fixture = await pendingDelivery({ holdPull: true });
      const app = createApp(db, boardActor(fixture.company));
      const decision = request(app)
        .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "Independent final approval.", displacementReason: "Board decides the final stage for the pending reviewer." })
        .then((response) => response);
      await fixture.pullReached;
      const concurrent = await Promise.race([
        request(app).patch(`/api/issues/${fixture.issue.id}`).send({ title: "Renamed while preflight awaits" }),
        new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 5_000)),
      ]);
      expect(concurrent).not.toBe("blocked");
      expect((concurrent as { status: number }).status).toBe(200);
      fixture.releasePull();
      const response = await decision;
      expect(response.status).toBe(409);
      expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
      const stored = await fixture.read();
      expect(stored.title).toBe("Renamed while preflight awaits");
      expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [] });
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
    }
  });

  it("refuses a PATCH final verdict when updatedAt changes after external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const approval = fixture.approve().then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(issues).set({ updatedAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, fixture.issue.id));
    });
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it("keeps repository delivery fail-closed by default", async () => {
    const fixture = await pendingDelivery({ missing: true });
    expect((await fixture.read()).deliveryRequirement).toBe("repository_delivery");
    const response = await fixture.approve();

    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight" });
  });

  it("accepts the final approval whose only resolvable carrier is one verified merged mentioned PR (SUP-22346)", async () => {
    const fixture = await pendingDelivery({ mentionState: "merged" });
    const response = await fixture.approve();

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved",
      approvalStatus: { approvedHeadSha: fixture.pr.head.sha },
    });
    // Publication stays open-PR-only: a merged carrier gets no status write.
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  // SUP-24033 R4L: the cached mention is a stale open draft of the delivery PR
  // (merged since). The open-PR list read is a SHORT page, but it advertises a
  // next page, so an owned live draft could sit there unseen. Every terminal
  // door must keep the base head_draft refusal; a short page with no next page is
  // a complete scan and the verified merged carrier is accepted as before.
  describe("stale cached draft with a merged live carrier and a short open-PR page (SUP-24033)", () => {
    // The open-PR list request the scan issues, and its page-1 self link.
    const REQ = "https://api.github.com/repos/TEA-Core/paperclip/pulls?state=open&per_page=100";
    const U = `<${REQ}>`;
    type Door = "PATCH final verdict" | "board stage-decision" | "approval comment";
    const DOORS: Door[] = ["PATCH final verdict", "board stage-decision", "approval comment"];
    const expectHeadDraftRefusal = (response: request.Response) => {
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body).toMatchObject({
        details: { code: "approval_final_delivery_preflight", reason: expect.stringMatching(/^head_draft:/) },
      });
    };
    type Fixture = Awaited<ReturnType<typeof pendingDelivery>>;
    async function attempt(door: Door, fixture: Fixture): Promise<request.Response> {
      if (door === "PATCH final verdict") return fixture.approve();
      if (door === "approval comment") {
        return request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/comments`)
          .send({ body: "## Review: APPROVED\n\nIndependent final review." });
      }
      const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
      try {
        return await request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
          .send({ decision: "approved", comment: "Independent final approval.", displacementReason: "Board decides the final stage for the pending reviewer." });
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
        else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
      }
    }
    async function expectRefusedAtEveryDoor(options: { openListLink?: string; openListEntries?: unknown[] }) {
      for (const door of DOORS) {
        const fixture = await pendingDelivery({ mentionState: "stale-draft-merged", ...options });
        expectHeadDraftRefusal(await attempt(door, fixture));
        expect((await fixture.read()).status, door).toBe("in_review");
        expect(await db.select().from(issueExecutionDecisions), door).toEqual([]);
        expect(await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.issue.id)), door).toEqual([]);
        expect(fixture.writes, door).toEqual([]);
      }
    }

    // A short page whose Link header is anything but absent or self-only is not a
    // proven complete list: the owned live draft that may sit past it was never read.
    it.each([
      ["rel=next", `${U}; rel="next"`],
      ["rel=next and rel=last", `${U}; rel="next", ${U}; rel="last"`],
      ["a link-value with no rel", U],
      ["only title=", `${U}; title="t"`],
      ["no rel in the second link-value after rel=self", `<https://api.github.com/x?page=1>; rel="self", ${U}`],
      ["rel=last alone", `${U}; rel="last"`],
      ["rel=prev alone", `${U}; rel="prev"`],
      ["rel=first alone", `${U}; rel="first"`],
      ["rel=previous alone", `${U}; rel="previous"`],
      ["single-quoted rel='next'", `${U}; rel='next'`],
      ["a trailing comma after rel=next", `${U}; rel="next",`],
      ["an unterminated quote", `${U}; rel="next`],
      ["an escaped rel value", `${U}; rel="\\next"`],
      ["a rel* extended parameter", `${U}; rel*=UTF-8''next`],
    ])("every door refuses head_draft when the Link header is %s", async (_label, openListLink) => {
      await expectRefusedAtEveryDoor({ openListLink });
    });

    // A rel=self link must name page 1 of THIS request; any other self target
    // describes some other list.
    it.each([
      ["page 2", `<${REQ}&page=2>`],
      ["a relative target", "</repos/TEA-Core/paperclip/pulls?state=open&per_page=100>"],
      ["an empty target", "<>"],
      ["another host", "<https://example.test/repos/TEA-Core/paperclip/pulls?state=open&per_page=100>"],
      ["another repository", "<https://api.github.com/repos/TEA-Core/other/pulls?state=open&per_page=100>"],
    ])("every door refuses head_draft when the rel=self target is %s", async (_label, target) => {
      await expectRefusedAtEveryDoor({ openListLink: `${target}; rel="self"` });
    });

    // Owner ruling (fail closed) and the allow-list rule: every field of a list entry
    // that a consumer reads (number, head.ref, title, draft) is validated, so an entry
    // the code cannot read may have been an owned live draft and the list is not complete.
    const OWNED = { number: 50, draft: true, head: { ref: "R-delivery" }, title: "Owned draft", body: null };
    it.each([
      ["a number as a string", [{ ...OWNED, number: "50" }]],
      ["a null number", [{ ...OWNED, number: null }]],
      ["an absent number", [{ draft: true, head: { ref: "R-delivery" }, title: "Owned draft" }]],
      ["a null title", [{ number: 50, draft: true, head: { ref: "unrelated" }, title: null }]],
      ["a numeric title", [{ number: 50, draft: true, head: { ref: "unrelated" }, title: 7 }]],
      ["an array title", [{ number: 50, draft: true, head: { ref: "unrelated" }, title: ["x"] }]],
      ["an object title", [{ number: 50, draft: true, head: { ref: "unrelated" }, title: { a: 1 } }]],
      ["an absent title", [{ number: 50, draft: true, head: { ref: "unrelated" } }]],
      ["a string draft flag", [{ number: 50, draft: "true", head: { ref: "unrelated" }, title: "t" }]],
      ["an entry that is a JSON string", ["50"]],
      ["a null entry", [null]],
      ["an entry that is an array", [[OWNED]]],
      ["99 malformed entries", Array.from({ length: 99 }, () => null)],
    ])("every door refuses head_draft when the open-PR list holds %s", async (_label, openListEntries) => {
      await expectRefusedAtEveryDoor({ openListEntries });
    });

    it.each([
      ["no Link header", undefined],
      ["Link rel=self to page 1 of this request", `${U}; rel="self"`],
    ])("PATCH final verdict accepts the verified merged carrier on a short page with %s", async (_label, openListLink) => {
      const fixture = await pendingDelivery({ mentionState: "stale-draft-merged", openListLink });
      const response = await fixture.approve();
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await fixture.read()).status).toBe("done");
      expect(fixture.writes).toEqual([]);
    });
  });

  it("keeps the merged-carrier gate fail-closed when the mentioned PR is closed but NOT merged (SUP-22346)", async () => {
    const fixture = await pendingDelivery({ mentionState: "closed-unmerged" });
    const response = await fixture.approve();

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      details: { code: "approval_final_delivery_preflight", reason: expect.stringContaining("no-pr") },
    });
    expect((await fixture.read()).status).toBe("in_review");
    expect(fixture.writes).toEqual([]);
  });

  it("keeps the merged-carrier gate fail-closed when two mentioned PRs are live-merged (SUP-22346)", async () => {
    const fixture = await pendingDelivery({ mentionState: "ambiguous" });
    const response = await fixture.approve();

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({
      details: { code: "approval_final_delivery_preflight", reason: expect.stringContaining("ambiguous: multiple merged mentioned PRs (2)") },
    });
    expect((await fixture.read()).status).toBe("in_review");
    expect(fixture.writes).toEqual([]);
  });

  describe("merged-first landing: every PR work product merged before the final verdict (SUP-25478)", () => {
    const MERGE_SHA = "5248066639ab65daa2883012ae82d181a0b6430b";
    const OTHER_MERGE_SHA = "e".repeat(40);
    const HEAD_SHA = "d".repeat(40);
    type Product = {
      number: number; status: string; isPrimary: boolean; metadata: Record<string, unknown>;
      /** The recorded externalId; null records none, so only metadata names the pull request. */
      externalId?: string | null;
      title?: string;
    };
    const REPO_ID = 4242;
    // SUP-24409: a review stage before the pending one that nobody decided.
    const undecidedStageId = "00000000-0000-4000-8000-00000000f1a5";
    const MERGED_AT = "2026-11-27T16:16:00Z";
    // The control plane recorded the reviewed head before the merge.
    const REVIEWED_AT = "2026-11-27T16:10:00.000Z";
    // GitHub's live view of the delivery PRs: each one merged from TEA-Core/paperclip
    // into its main branch, before the verdict, with the merge commit its work product records.
    const livePull = (number: number, mergeCommit: string) => ({
      number, state: "closed", draft: false, merged: true, merge_commit_sha: mergeCommit, merged_at: MERGED_AT,
      title: `Delivery ${number}`,
      head: { ref: `delivery-${number}`, sha: HEAD_SHA, repo: { full_name: "TEA-Core/paperclip" } },
      base: { ref: "main", repo: { id: REPO_ID, node_id: "R_paperclip", full_name: "TEA-Core/paperclip" } },
    });

    // An agent reviewer holds the final stage and closes with a structured Tier 1
    // landedAtTip declaration, so the real tier guard runs before the preflight.
    async function mergedFirstReview(
      fixture: Awaited<ReturnType<typeof pendingDelivery>>,
      products: Product[],
      { pulls = {}, boardWritten = true, reviewedHeadSha = HEAD_SHA, reviewedAt = REVIEWED_AT, mention, afterProofRead, pullOverride, compare, undecidedEarlierStage, reviewerAgentId }: {
        /**
         * Live GitHub answers per PR number; a PR absent here reads as merged with its recorded
         * merge commit. An Error is thrown by the fetch (a network failure or timeout).
         */
        pulls?: Record<number, Response | Error | Record<string, unknown>>;
        /** Record each work product as written by the board user (the landing proof's tie to the card). */
        boardWritten?: boolean;
        /** The reviewed head the control plane certified (executionState.approvalStatus.approvedHeadSha); null records none. */
        reviewedHeadSha?: string | null;
        /** When the control plane recorded that head (approvalStatus.approvedAt); null records none. */
        reviewedAt?: string | null;
        /**
         * Also mention this PR on the card, cached as merged. Its live head branch (delivery-N) is not the
         * card's recorded delivery branch, so the merged-mention carrier refuses it as not_delivered.
         */
        mention?: number;
        /**
         * Runs on each repository identity read of the board landing proof (1-based index). Each such
         * read follows the preflight's read of the card's work products and precedes the verdict's
         * write transaction.
         */
        afterProofRead?: (readIndex: number) => Promise<unknown>;
        /**
         * SUP-24409: consulted before `pulls` on every live read of a delivery PR. Returns the
         * answer to serve (its 1-based read index is passed), or undefined to fall through.
         */
        pullOverride?: (readIndex: number) => Record<string, unknown> | undefined;
        /** SUP-24409: the answer to every GitHub compare read; undefined keeps "behind, ahead by 0". */
        compare?: () => Record<string, unknown> | undefined;
        /** SUP-24409: prepend a review stage nobody decided, so the pending stage is not the ladder's first stage. */
        undecidedEarlierStage?: boolean;
        /** SUP-24409: seat this existing agent (for example the card's author) as the reviewer instead of a new one. */
        reviewerAgentId?: string;
      } = {},
    ) {
      const reviewer = reviewerAgentId
        ? (await db.select().from(agents).where(eq(agents.id, reviewerAgentId)))[0]!
        : await seedAgent(db, fixture.company.id);
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: fixture.company.id, agentId: reviewer.id, status: "running",
        contextSnapshot: { issueId: fixture.issue.id },
      }).returning();
      const initial = await fixture.read();
      const participant = { type: "agent", agentId: reviewer.id, userId: null };
      await db.update(issues).set({
        assigneeAgentId: reviewer.id, assigneeUserId: null,
        executionPolicy: {
          mode: "normal", commentRequired: true,
          stages: [
            ...(undecidedEarlierStage
              ? [{ id: undecidedStageId, type: "review", approvalsNeeded: 1, participants: [{ type: "user", userId: "board-user", agentId: null }] }]
              : []),
            { id: fixture.stageId, type: "review", approvalsNeeded: 1, participants: [participant] },
          ],
        },
        executionState: {
          ...initial.executionState,
          currentParticipant: participant,
          ...(reviewedHeadSha
            ? {
                approvalStatus: {
                  ...(initial.executionState as Record<string, any>)?.approvalStatus,
                  approvedHeadSha: reviewedHeadSha,
                  ...(reviewedAt ? { approvedAt: reviewedAt } : {}),
                },
              }
            : {}),
        },
      }).where(eq(issues.id, fixture.issue.id));
      for (const product of products) {
        const [row] = await db.insert(issueWorkProducts).values({
          companyId: fixture.company.id, issueId: fixture.issue.id, type: "pull_request", provider: "github",
          externalId: product.externalId === undefined ? `TEA-Core/paperclip#${product.number}` : product.externalId,
          title: product.title ?? `PR #${product.number} TEA-Core/paperclip`,
          url: `https://github.com/TEA-Core/paperclip/pull/${product.number}`, status: product.status,
          reviewState: "none", isPrimary: product.isPrimary, healthStatus: "unknown", metadata: product.metadata,
        }).returning();
        await db.insert(activityLog).values({
          companyId: fixture.company.id,
          actorType: boardWritten ? "user" : "agent",
          actorId: boardWritten ? "board-user" : reviewer.id,
          action: "issue.work_product_created", entityType: "issue", entityId: fixture.issue.id,
          details: { workProductId: row!.id },
        });
      }
      if (mention !== undefined) {
        const [object] = await db.insert(externalObjects).values({
          companyId: fixture.company.id, providerKey: "github", objectType: "pull_request",
          externalId: `TEA-Core/paperclip#pull/${mention}`, displayKey: String(mention), displayTitle: `Delivery ${mention}`,
          sanitizedCanonicalUrl: `https://github.com/TEA-Core/paperclip/pull/${mention}`,
          canonicalIdentityHash: randomUUID(), data: { ...livePull(mention, MERGE_SHA) },
        }).returning();
        await db.insert(externalObjectMentions).values({
          companyId: fixture.company.id, sourceIssueId: fixture.issue.id, sourceKind: "description",
          objectId: object!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
          matchedTextRedacted: "delivery", sanitizedDisplayUrl: object!.sanitizedCanonicalUrl,
          canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
        });
      }
      // Every named commit is on the base branch; GitHub serves the live PRs and the repository identity.
      const served = github.getMockImplementation()!;
      let identityReads = 0;
      let pullReads = 0;
      github.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes("/compare/")) return Response.json(compare?.() ?? { status: "behind", ahead_by: 0 });
        if (url.endsWith("/repos/TEA-Core/paperclip")) {
          identityReads += 1;
          await afterProofRead?.(identityReads);
          return Response.json({ id: REPO_ID, node_id: "R_paperclip", full_name: "TEA-Core/paperclip" });
        }
        const pull = url.match(/\/repos\/TEA-Core\/paperclip\/pulls\/(\d+)$/);
        const number = pull ? Number(pull[1]) : null;
        const product = number === null ? undefined : products.find((candidate) => candidate.number === number);
        const overridden = number === null ? undefined : (pullReads += 1, pullOverride?.(pullReads));
        // A PR named only in `pulls` (for example one added after the merge proof) is served from there.
        const live = number === null ? undefined : overridden ?? pulls[number]
          ?? (product ? livePull(product.number, String(product.metadata.mergeCommitSha ?? OTHER_MERGE_SHA)) : undefined);
        if (live !== undefined) {
          if (live instanceof Error) throw live;
          return live instanceof Response ? live.clone() : Response.json(live);
        }
        return served(input, init);
      });
      const body = (mergeCommit: string) => ({
        status: "done",
        comment: "Final review approved: every delivery PR is merged and CI is green at tip.",
        doneTier: {
          tier: "tier1",
          reason: "Delivery merged before this review stage armed; landing verified at the base tip.",
          landing: { mode: "landedAtTip", mergeCommit },
        },
      });
      const app = createApp(db, agentActor(fixture.company, reviewer, run!.id));
      const comment = "Final review approved: every delivery PR is merged and CI is green at tip.";
      return {
        reviewerId: reviewer.id,
        runId: run!.id,
        approve: (mergeCommit: string) => request(app).patch(`/api/issues/${fixture.issue.id}`).send(body(mergeCommit)),
        /** The same verdict with no Tier declaration. */
        approveWithoutTier: () => request(app).patch(`/api/issues/${fixture.issue.id}`).send({ status: "done", comment }),
        /** The seated reviewer's approval comment, carrying the same Tier 1 declaration. */
        approveByComment: (mergeCommit: string) => request(app).post(`/api/issues/${fixture.issue.id}/comments`)
          .send({ body: `## Review: APPROVED\n\n${comment}`, doneTier: body(mergeCommit).doneTier }),
        /** The same final verdict from the board user, who is not the seated participant. */
        approveAsBoard: () => request(createApp(db, boardActor(fixture.company)))
          .patch(`/api/issues/${fixture.issue.id}`).send({ status: "done", comment }),
        /** The board decides the pending stage for the seated reviewer (displacement override). */
        approveByBoardDecision: async () => {
          const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
          process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
          try {
            return await request(createApp(db, boardActor(fixture.company)))
              .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
              .send({ decision: "approved", comment, displacementReason: "Board decides the final stage for the pending reviewer." });
          } finally {
            if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
            else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
          }
        },
        /** How many times the board landing proof read the repository identity. */
        identityReads: () => identityReads,
        /** The same final verdict from an agent that is not the stage participant. */
        approveAsOutsider: async (mergeCommit: string) => {
          const outsider = await seedAgent(db, fixture.company.id);
          const [outsiderRun] = await db.insert(heartbeatRuns).values({
            companyId: fixture.company.id, agentId: outsider.id, status: "running",
            contextSnapshot: { issueId: fixture.issue.id },
          }).returning();
          return request(createApp(db, agentActor(fixture.company, outsider, outsiderRun!.id)))
            .patch(`/api/issues/${fixture.issue.id}`).send(body(mergeCommit));
        },
      };
    }

    const merged = (number: number, isPrimary: boolean, metadata: Record<string, unknown>): Product =>
      ({ number, status: "merged", isPrimary, metadata: { mergedAt: MERGED_AT, ...metadata } });

    // A refused merged-first verdict leaves the stage pending: no decision, no completion, no stamp.
    async function expectRefused(
      fixture: Awaited<ReturnType<typeof pendingDelivery>>,
      response: request.Response,
      details: Record<string, unknown>,
    ) {
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight",
        reason: expect.stringContaining("no-pr"),
        ...details,
      });
      expect(response.body.details.remedy).not.toContain("provide one OPEN");
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    }

    it("refuses when a secondary work product recorded as merged is still open on GitHub", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: { ...livePull(4413, OTHER_MERGE_SHA), state: "open", merged: false, merged_at: null } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_pr_not_merged", reason: expect.stringContaining("still open") },
      });
    });

    it("refuses when a secondary work product recorded as merged was closed without merging", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, {}),
      ], { pulls: { 4413: { ...livePull(4413, OTHER_MERGE_SHA), merged: false, merged_at: null } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_pr_not_merged", reason: expect.stringContaining("closed without merging") },
      });
    });

    it("refuses when a secondary work product names another repository", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        { ...merged(4413, false, {}), externalId: "TEA-Core/paperclip-evil#4413" },
      ]);

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_wrong_repository" },
      });
    });

    it("live-checks a secondary named with the card repository in another letter case", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        { ...merged(4413, false, {}), externalId: "tea-core/PAPERCLIP#4413" },
      ], { pulls: { 4413: { ...livePull(4413, OTHER_MERGE_SHA), state: "open", merged: false, merged_at: null } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_pr_not_merged" },
      });
    });

    it("refuses when a secondary pull request was merged from a fork", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const live = livePull(4413, OTHER_MERGE_SHA);
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: { ...live, head: { ...live.head, repo: { full_name: "Someone/paperclip" } } } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_fork_head" },
      });
    });

    // The board landing proof refuses the same heads (landing_proof_repo_identity_mismatch).
    it.each([
      ["from a fork", { full_name: "Someone/paperclip" }],
      ["with no readable head repository (a deleted fork)", null],
    ])("refuses when the primary pull request was merged %s", async (_label, headRepo) => {
      const fixture = await pendingDelivery({ missing: true });
      const live = livePull(4412, MERGE_SHA);
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
      ], { pulls: { 4412: { ...live, head: { ...live.head, repo: headRepo } } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_fork_head" },
      });
    });

    it("refuses a stale secondary record whose mergeCommitSha is not the live merge commit", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: livePull(4413, "f".repeat(40)) } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_stale_record" },
      });
    });

    it("refuses when a pull request merged into another base branch than the card's", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const live = livePull(4413, OTHER_MERGE_SHA);
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: { ...live, base: { ...live.base, ref: "release" } } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_wrong_base", reason: expect.stringContaining("release") },
      });
    });

    it("refuses when a pull request merged after the decision row's timestamp", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: { ...livePull(4413, OTHER_MERGE_SHA), merged_at: new Date(Date.now() + 3_600_000).toISOString() } } });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_merged_after_verdict" },
        deterministic: false,
      });
    });

    // The board stage-decision reconcile reuses the stage's durable approval row
    // instead of inserting one, so the verdict time is that row's createdAt.
    async function reconcileDurableApproval(decisionRecordedAt: string) {
      const fixture = await pendingDelivery({ missing: true });
      await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })]);
      const roundStartedAt = "2026-11-27T16:05:00.000Z";
      const current = await fixture.read();
      await db.update(issues).set({
        executionState: { ...current.executionState, deliveredHeadSha: HEAD_SHA, pendingSince: roundStartedAt },
      }).where(eq(issues.id, fixture.issue.id));
      const durableDecisionId = randomUUID();
      await db.insert(issueExecutionDecisions).values({
        id: durableDecisionId, companyId: fixture.company.id, issueId: fixture.issue.id,
        stageId: fixture.stageId, stageType: "review", actorAgentId: null, actorUserId: "board-user",
        outcome: "approved", body: "Approved before the stage completed.", createdByRunId: null,
        createdAt: new Date(decisionRecordedAt), deliveredHeadSha: HEAD_SHA, reviewRoundStartedAt: new Date(roundStartedAt),
      });
      const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
      try {
        const response = await request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
          .send({ decision: "approved", comment: "board: reconcile the recorded approval" });
        return { fixture, response, durableDecisionId };
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
        else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
      }
    }

    it("refuses a board reconcile whose durable approval row was recorded before the pull request merged", async () => {
      const { fixture, response, durableDecisionId } = await reconcileDurableApproval("2026-11-27T16:15:00.000Z");

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight",
        reason: expect.stringContaining("no-pr"),
        landingProofRefusal: {
          code: "merged_first_merged_after_verdict",
          reason: "the pull request merged at 2026-11-27T16:16:00.000Z, after this final verdict recorded at 2026-11-27T16:15:00.000Z",
        },
        deterministic: true,
      });
      const { remedy } = response.body.details;
      expect(remedy).toContain(`this verdict reuses decision row ${durableDecisionId}`);
      expect(remedy).toContain("have the stage participant submit a fresh final verdict, which records a new decision row");
      expect(remedy).toContain("have a board user close the card with an accepted doneTransitionOverride");
      expect(remedy).toContain("This refusal is deterministic for this delivery");
      const stored = await fixture.read();
      expect(stored.status).toBe("in_review");
      expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
      expect((await db.select().from(issueExecutionDecisions)).map((row) => row.id)).toEqual([durableDecisionId]);
      expect(fixture.writes).toEqual([]);
    });

    it("accepts a board reconcile whose durable approval row was recorded after the pull request merged", async () => {
      const { fixture, response, durableDecisionId } = await reconcileDurableApproval("2026-11-27T16:20:00.000Z");

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body).toMatchObject({ decisionId: durableDecisionId, reconciled: true });
      const stored = await fixture.read();
      expect(stored.executionState).toMatchObject({
        completedStageIds: [fixture.stageId],
        lastDecisionId: durableDecisionId,
        approvalStatus: { finalDeliveryUncertified: { decisionId: durableDecisionId, mergeCommitSha: MERGE_SHA } },
      });
      expect((await db.select().from(issueExecutionDecisions)).map((row) => row.id)).toEqual([durableDecisionId]);
    });

    it("refuses when the primary merged at a head other than the recorded reviewed head, whatever metadata.headSha says", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const live = livePull(4412, MERGE_SHA);
      const mergedHead = "b".repeat(40);
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA, headSha: mergedHead })], {
        pulls: { 4412: { ...live, head: { ...live.head, sha: mergedHead } } },
      });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_head_not_reviewed", reason: expect.stringContaining(HEAD_SHA) },
      });
    });

    // A merge-first delivery whose PR merged before the review stage armed: the merged PR is linked,
    // so a refusal for an actor that is not the seated participant names the merged-first gate and the
    // board close, never a missing PR. (SUP-24409: the seated participant's own verdict is now admitted;
    // see "first verdict on a merged-first landing" below.)
    it("names the merged-first gate, not no-pr, when the board decides a stage whose only linked PR is merged and no reviewed head was recorded", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        reviewedHeadSha: null,
      });

      const response = await review.approveByBoardDecision();

      await expectRefused(fixture, response, {
        reason: expect.stringMatching(/^merged_first_reviewed_head_unrecorded: the linked pull request TEA-Core\/paperclip#4412 is MERGED/),
        landingProofRefusal: { code: "merged_first_reviewed_head_unrecorded", reason: expect.stringContaining("TEA-Core/paperclip#4412") },
        deterministic: true,
        remedy: expect.stringContaining(
          "have a board user close the card with an accepted doneTransitionOverride (disposition merged-elsewhere)",
        ),
      });
      expect(response.body.details.reason).not.toContain("no-pr");
      expect(response.body.details.remedy).not.toContain("no-pr");
    });

    // The metadata form (repository + prNumber, no externalId) is a supported PR identity; the refusal names that
    // canonical owner/repo#N, never the work product's free-text title.
    it("names a metadata-only linked PR by its canonical identity, not the work-product title", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [{
        ...merged(4412, true, { mergeCommitSha: MERGE_SHA, repository: "TEA-Core/paperclip", prNumber: 4412 }),
        externalId: null,
        title: "Delivery note",
      }], { reviewedHeadSha: null });

      const response = await review.approveByBoardDecision();

      await expectRefused(fixture, response, {
        reason: expect.stringMatching(/^merged_first_reviewed_head_unrecorded: the linked pull request TEA-Core\/paperclip#4412 is MERGED/),
        landingProofRefusal: { code: "merged_first_reviewed_head_unrecorded", reason: expect.stringContaining("TEA-Core/paperclip#4412") },
        deterministic: true,
      });
      expect(response.body.details.reason).not.toContain("Delivery note");
      expect(response.body.details.landingProofRefusal.reason).not.toContain("Delivery note");
    });

    it("refuses when the reviewed head was recorded after the primary pull request merged", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        reviewedAt: "2026-11-27T16:17:00.000Z",
      });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: {
          code: "merged_first_reviewed_head_after_merge",
          reason: expect.stringContaining("2026-11-27T16:17:00.000Z"),
        },
      });
    });

    // A reviewed head without an approval time is not a usable record, so the card has none: the board's
    // decision is refused as an unrecorded head, and the refusal names the missing approval time.
    it("names a recorded reviewed head without an approval time as no record when the board decides the stage", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        reviewedAt: null,
      });

      await expectRefused(fixture, await review.approveByBoardDecision(), {
        reason: expect.stringMatching(/^merged_first_reviewed_head_unrecorded: /),
        landingProofRefusal: { code: "merged_first_reviewed_head_unrecorded", reason: expect.stringContaining("approvedAt") },
      });
    });

    // GitHub's merged_at is second-granular, so a record in the same second as the merge is accepted.
    it.each([
      ["in the same second as the merge", "2026-11-27T16:16:00.400Z"],
      ["exactly at the merge", "2026-11-27T16:16:00.000Z"],
      ["before the merge", "2026-11-27T16:15:59.000Z"],
    ])("accepts a reviewed head recorded %s", async (_label, reviewedAt) => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], { reviewedAt });

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await fixture.read()).status).toBe("done");
    });

    it.each([
      ["HTTP 404", () => Response.json({ message: "Not Found" }, { status: 404 }), "HTTP 404"],
      ["a rate limit (HTTP 429)", () => Response.json({ message: "slow down" }, { status: 429 }), "rate limited"],
      ["a rate limit (HTTP 403)", () => Response.json({ message: "API rate limit exceeded for installation" }, { status: 403 }), "rate limited"],
      ["a timeout", () => new DOMException("The operation was aborted due to timeout", "TimeoutError"), "network error or timeout"],
    ])("refuses when the secondary pull request read fails with %s", async (_label, answer, reason) => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { pulls: { 4413: answer() } });

      const response = await review.approve(MERGE_SHA);
      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "merged_first_pr_unreadable", reason: expect.stringContaining(reason) },
        deterministic: false,
      });
      // A GitHub read failure may clear, so the remedy allows one retry and names the dispositions after it.
      expect(response.body.details.remedy).toContain("This refusal is not deterministic for this delivery");
      expect(response.body.details.remedy).toContain("may be submitted again once");
      expect(response.body.details.remedy).toContain("Do not turn it into a changes_requested decision");
      expect(response.body.details.remedy).toContain("park the card blocked with an unblock descriptor");
      expect(response.body.details.remedy).toContain("close the card through the board route");
      expect(response.body.details.remedy).toContain("re-issue the final verdict after");
    });

    it("admits the merged primary when the merged-mention carrier refuses it as not_delivered", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], { mention: 4412 });

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      const state = stored.executionState as Record<string, any>;
      expect(state.approvalStatus.finalDeliveryUncertified).toMatchObject({
        decisionId: state.lastDecisionId,
        reason: expect.stringMatching(/^merged-before-verdict: /),
        mergeCommitSha: MERGE_SHA,
      });
      expect(state.approvalStatus.finalDelivery).toBeUndefined();
      expect(fixture.writes).toEqual([]);
      expect(fixture.armCalls).toEqual([]);
    });

    it("keeps the not_delivered refusal when the refused carrier is not the primary work product", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ], { mention: 4413 });

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight",
        reason: "not_delivered: live PR is not the owner's recorded repo delivery",
        deterministic: true,
      });
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });

    it("keeps the not_delivered refusal with the merged-first remedy when the carrier's live check refuses", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        mention: 4412, boardWritten: false,
      });

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        reason: "not_delivered: live PR is not the owner's recorded repo delivery",
        landingProofRefusal: { code: "landing_proof_not_card_delivery" },
        remedy: expect.stringContaining("writing a pull_request work product"),
      });
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    });

    // This PATCH door (an assigned agent closing its own card) takes the merge proof twice: before
    // its run stop and again after it. The work product below is added after the last proof, so only
    // the recheck inside the verdict's write transaction can see it.
    const PROOF_READS = 2;
    async function verdictWithWorkProductAddedAfterProof(
      added: { status: string; metadata: Record<string, unknown> },
      pulls: Record<number, Response | Error | Record<string, unknown>> = {},
    ) {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        pulls,
        afterProofRead: async (readIndex: number) => {
          if (readIndex !== PROOF_READS) return;
          await db.insert(issueWorkProducts).values({
            companyId: fixture.company.id, issueId: fixture.issue.id, type: "pull_request", provider: "github",
            externalId: "TEA-Core/paperclip#4499", title: "PR #4499 TEA-Core/paperclip",
            url: "https://github.com/TEA-Core/paperclip/pull/4499", status: added.status,
            reviewState: "none", isPrimary: false, healthStatus: "unknown", metadata: added.metadata,
          });
        },
      });
      const response = await review.approve(MERGE_SHA);
      expect(review.identityReads()).toBe(PROOF_READS);
      return { fixture, response };
    }

    async function expectNotDone(fixture: Awaited<ReturnType<typeof pendingDelivery>>) {
      const stored = await fixture.read();
      expect(stored.completedAt).toBeNull();
      expect((stored.executionState as Record<string, any>).approvalStatus?.finalDeliveryUncertified).toBeUndefined();
    }

    it("refuses the verdict when an open pull_request work product is added after the merge proof", async () => {
      const { fixture, response } = await verdictWithWorkProductAddedAfterProof({ status: "open", metadata: {} });

      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "merged_first_work_product_unmerged", reason: expect.stringContaining("TEA-Core/paperclip#4499 (status open)") },
        deterministic: true,
      });
      expect(response.body.details.remedy).toContain("This refusal is deterministic for this delivery");
      await expectNotDone(fixture);
    });

    it("refuses a work product added after the proof whose row claims merged with a fake merge commit", async () => {
      // The row says merged with a merge commit; GitHub merged the PR at a different commit.
      const { fixture, response } = await verdictWithWorkProductAddedAfterProof(
        { status: "merged", metadata: { mergeCommitSha: "f".repeat(40), mergedAt: MERGED_AT } },
        { 4499: livePull(4499, OTHER_MERGE_SHA) },
      );

      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "merged_first_stale_record", reason: expect.stringContaining("TEA-Core/paperclip#4499") },
        deterministic: true,
      });
      await expectNotDone(fixture);
    });

    it("refuses a work product added after the proof whose row claims merged while GitHub has it open", async () => {
      const { fixture, response } = await verdictWithWorkProductAddedAfterProof(
        { status: "merged", metadata: { mergeCommitSha: OTHER_MERGE_SHA } },
        { 4499: { ...livePull(4499, OTHER_MERGE_SHA), state: "open", merged: false, merged_at: null } },
      );

      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "merged_first_pr_not_merged" },
        deterministic: true,
      });
      await expectNotDone(fixture);
    });

    it("refuses (fails closed) when GitHub cannot be read for a work product added after the proof", async () => {
      const { fixture, response } = await verdictWithWorkProductAddedAfterProof(
        { status: "merged", metadata: { mergeCommitSha: OTHER_MERGE_SHA } },
        { 4499: Response.json({ message: "Not Found" }, { status: 404 }) },
      );

      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "merged_first_pr_unreadable", reason: expect.stringContaining("HTTP 404") },
        deterministic: false,
      });
      expect(response.body.details.remedy).toContain("This refusal is not deterministic for this delivery");
      await expectNotDone(fixture);
    });

    it("admits the verdict when a work product added after the proof is verified merged live", async () => {
      const { fixture, response } = await verdictWithWorkProductAddedAfterProof(
        { status: "merged", metadata: { mergeCommitSha: OTHER_MERGE_SHA } },
        { 4499: livePull(4499, OTHER_MERGE_SHA) },
      );

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await fixture.read()).status).toBe("done");
    });

    it("records nothing when an agent that is not the stage participant submits the merged-first verdict", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })]);
      const before = await fixture.read();

      const response = await review.approveAsOutsider(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });

    it("records the final verdict and skips the arm when every PR work product merged at the recorded reviewed head before the verdict", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA }),
      ]);

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      const state = stored.executionState as Record<string, any>;
      expect(state).toMatchObject({ completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved" });
      expect(state.approvalStatus.finalDeliveryUncertified).toEqual({
        decisionId: state.lastDecisionId,
        reason: expect.stringMatching(new RegExp(`^merged-before-verdict: .*${MERGE_SHA}.*TEA-Core/paperclip#4412.*main`)),
        mergeCommitSha: MERGE_SHA,
      });
      expect(state.approvalStatus.approvedHeadSha).toBe(HEAD_SHA);
      expect(state.approvalStatus.finalDelivery).toBeUndefined();
      const [decision] = await db.select().from(issueExecutionDecisions);
      expect(decision!.id).toBe(state.lastDecisionId);
      expect(Date.parse(MERGED_AT)).toBeLessThanOrEqual(decision!.createdAt.getTime());
      expect(state.approvalStatus.publishSkipped).toMatchObject({
        reason: expect.stringContaining(`status:skipped:merged-before-verdict: `),
        headSha: null,
      });
      expect(state.approvalStatus.publishSkipped.reason).toContain(MERGE_SHA);
      expect(fixture.writes).toEqual([]);
      expect(fixture.armCalls).toEqual([]);
    });

    it("refuses a forged mergeCommitSha that names the base tip rather than the PR's merge commit", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        pulls: { 4412: livePull(4412, OTHER_MERGE_SHA) },
      });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_stale_record" },
        remedy: expect.stringContaining("merged_first_stale_record"),
      });
    });

    it("refuses a merged PR that targets another repository than the card's delivery repository", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const live = livePull(4412, MERGE_SHA);
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        pulls: { 4412: { ...live, base: { ref: "main", repo: { id: 9999, full_name: "Someone/fork" } } } },
      });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_wrong_repository" },
      });
    });

    it("refuses when GitHub cannot serve the live pull request", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        pulls: { 4412: Response.json({ message: "Validation Failed" }, { status: 422 }) },
      });

      await expectRefused(fixture, await review.approve(MERGE_SHA), {
        landingProofRefusal: { code: "merged_first_pr_unreadable", reason: expect.stringContaining("HTTP 422") },
      });
    });

    it("refuses when only agent-written records tie the merged PR to the card", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })], {
        boardWritten: false,
      });

      const response = await review.approve(MERGE_SHA);

      await expectRefused(fixture, response, {
        landingProofRefusal: { code: "landing_proof_not_card_delivery" },
      });
      // The remedy names only the board action that unlocks this path: a board comment does not.
      expect(response.body.details.remedy).toContain("writing a pull_request work product");
      expect(response.body.details.remedy).not.toContain("board comment");
    });

    it("still refuses when the merged primary carries no recorded mergeCommitSha", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [merged(4412, true, { headSha: HEAD_SHA })]);

      const response = await review.approve(HEAD_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight",
        reason: expect.stringContaining("no-pr"),
        remedy: expect.stringContaining("has no recorded metadata.mergeCommitSha"),
      });
      expect(response.body.details.remedy).not.toContain("provide one OPEN");
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });

    it("keeps the normal certified arm path when an open PR resolves", async () => {
      const fixture = await pendingDelivery();
      const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA })]);

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      const approvalStatus = (stored.executionState as Record<string, any>).approvalStatus;
      expect(approvalStatus.finalDeliveryUncertified).toBeUndefined();
      expect(approvalStatus.finalDelivery).toMatchObject({ number: 42, headSha: fixture.pr.head.sha });
      expect(fixture.writes).toHaveLength(1);
    });

    it("keeps refusing when open and merged PR work products are mixed", async () => {
      const fixture = await pendingDelivery({ missing: true });
      const review = await mergedFirstReview(fixture, [
        merged(4412, true, { mergeCommitSha: MERGE_SHA }),
        { number: 4413, status: "open", isPrimary: false, metadata: { headSha: HEAD_SHA } },
      ]);

      const response = await review.approve(MERGE_SHA);

      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight",
        reason: expect.stringContaining("no-pr"),
        remedy: expect.stringContaining("provide one OPEN, non-draft owned PR"),
        deterministic: true,
      });
      // The same verdict refuses again for this delivery, so the remedy says so and names the lawful dispositions.
      const { remedy } = response.body.details;
      expect(remedy).toContain("This refusal is deterministic for this delivery");
      expect(remedy).toContain("do not retry it unchanged and do not turn it into a changes_requested decision or a wake loop");
      expect(remedy).toContain("park the card blocked with an unblock descriptor that names this refusal");
      expect(remedy).toContain("close the card through the board route");
      expect(remedy).toContain("re-issue the final verdict after a server fix for this refusal deploys");
      expect((await fixture.read()).status).toBe("in_review");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });

    // SUP-24409: the card recorded no reviewed head (no stage was ever approved over a live head), so
    // the verdict that arrives is a first formal verdict. It is actor-bound: only the agent seated on
    // the pending stage may have its own verdict bound to the live-verified landed head of exactly one
    // merged, board-bound pull request, and the record is written with the ordinary close in one
    // transaction. Everything else refuses and leaves the stage and the approval record untouched.
    describe("first verdict on a merged-first landing: no reviewed head was ever recorded (SUP-24409)", () => {
      type Fixture = Awaited<ReturnType<typeof pendingDelivery>>;
      type Review = Awaited<ReturnType<typeof mergedFirstReview>>;
      type ReviewOptions = Omit<Parameters<typeof mergedFirstReview>[2], "reviewedHeadSha">;
      type IssueRow = Awaited<ReturnType<Fixture["read"]>>;
      const OTHER_HEAD = "b".repeat(40);
      const live = livePull(4412, MERGE_SHA);
      const single = () => [merged(4412, true, { mergeCommitSha: MERGE_SHA })];
      const unrecorded = { reviewedHeadSha: null } as const;
      const PR = "TEA-Core/paperclip#4412";
      // The stored jsonb execution state, and any record inside it, for field assertions.
      const stateOf = (row: IssueRow) => (row.executionState ?? {}) as Record<string, unknown>;
      const record = (value: unknown): Record<string, unknown> =>
        value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

      // A refusal leaves the stage and the approval record exactly as it found them, and writes nothing.
      async function expectUntouched(fixture: Fixture, before: IssueRow) {
        const stored = await fixture.read();
        const { approvalStatus: _approval, ...stage } = stateOf(before);
        const { approvalStatus: storedApproval, ...storedStage } = stateOf(stored);
        expect(stored.status).toBe("in_review");
        expect(stored.completedAt).toBeNull();
        expect(storedStage).toEqual(stage);
        expect(storedApproval).toEqual(stateOf(before).approvalStatus);
        expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
        expect(fixture.writes).toEqual([]);
        expect(fixture.armCalls).toEqual([]);
      }

      async function expectRefused(
        fixture: Fixture,
        before: IssueRow,
        response: request.Response,
        expected: { code: string; reason?: string | RegExp; deterministic?: boolean; remedy?: string[] },
      ) {
        expect(response.status, JSON.stringify(response.body)).toBe(409);
        expect(response.body.details).toMatchObject({
          code: "approval_final_delivery_preflight",
          deliveryOwnerIssueId: fixture.issue.id,
          landingProofRefusal: { code: expected.code, ...(expected.reason !== undefined ? { reason: expected.reason } : {}) },
          ...(expected.deterministic === undefined ? {} : { deterministic: expected.deterministic }),
        });
        for (const text of expected.remedy ?? []) expect(response.body.details.remedy).toContain(text);
        expect(response.body.details.remedy).not.toContain("provide one OPEN");
        await expectUntouched(fixture, before);
      }

      // The recorded first verdict: one new decision row by the seated agent, bound to the live landed
      // head, and an uncertified tag for that decision naming the same head and the merge commit.
      async function expectRecorded(
        fixture: Fixture,
        review: Review,
        response: request.Response,
        {
          status = 200,
          /** The post-commit record's reason; the default is the ordinary merged-before-verdict skip. */
          skippedReason = expect.stringContaining("status:skipped:merged-before-verdict:first-verdict: "),
          /** Earlier decision rows of this card that must stay exactly as they are. */
          earlier = [] as Array<Awaited<ReturnType<typeof seedDecision>>>,
        }: { status?: number;           skippedReason?: string | AsymmetricMatchersContaining; earlier?: Array<Awaited<ReturnType<typeof seedDecision>>> } = {},
      ) {
        expect(response.status, JSON.stringify(response.body)).toBe(status);
        const stored = await fixture.read();
        expect(stored.status).toBe("done");
        expect(stored.deliveryRequirement).toBe("repository_delivery");
        const state = stateOf(stored);
        const approval = record(state.approvalStatus);
        expect(state).toMatchObject({ completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved" });
        expect(approval.finalDeliveryUncertified).toEqual({
          decisionId: state.lastDecisionId,
          reason: expect.stringMatching(
            new RegExp(`^merged-before-verdict:first-verdict: the seated stage participant's first verdict is bound to the landed head ${HEAD_SHA}; merge commit ${MERGE_SHA} recorded on ${PR} is on base branch main$`),
          ),
          mergeCommitSha: MERGE_SHA,
          headSha: HEAD_SHA,
        });
        expect(approval.publishSkipped).toMatchObject({ reason: skippedReason, headSha: null });
        const rows = await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, fixture.issue.id));
        const decisions = rows.filter((row) => !earlier.some((stale) => stale.id === row.id));
        expect(decisions).toHaveLength(1);
        expect(decisions[0]).toMatchObject({
          id: state.lastDecisionId, stageId: fixture.stageId, outcome: "approved",
          actorAgentId: review.reviewerId, actorUserId: null, createdByRunId: review.runId,
          deliveredHeadSha: HEAD_SHA,
        });
        // Nothing is published and nothing is armed: the head already landed.
        expect(fixture.writes).toEqual([]);
        expect(fixture.armCalls).toEqual([]);
        return { stored, approval, decision: decisions[0]! };
      }

      // Every refusal of the delivery half. Each row is one condition of the landing proof, and the
      // oracle is the refusal code plus "stage and approval record untouched".
      type RefusalRow = {
        label: string;
        products?: Product[];
        setup?: ReviewOptions | ((fixture: Fixture) => ReviewOptions);
        expect: { code: string; reason?: string | RegExp; deterministic?: boolean; remedy?: string[] };
      };
      const refusalRows: RefusalRow[] = [
        {
          label: "two pull_request work products are linked, so one landed head is ambiguous",
          products: [merged(4412, true, { mergeCommitSha: MERGE_SHA }), merged(4413, false, { mergeCommitSha: OTHER_MERGE_SHA })],
          expect: {
            code: "merged_first_verdict_ambiguous_delivery",
            reason: expect.stringContaining(`2 pull_request work products are linked (${PR}, TEA-Core/paperclip#4413)`),
            deterministic: true,
            remedy: ["exactly one linked pull_request work product", "accepted doneTransitionOverride (disposition merged-elsewhere)"],
          },
        },
        {
          label: "the live head is not a full 40-hex SHA, so no exact head can be bound",
          setup: { pullOverride: () => ({ ...live, head: { ...live.head, sha: "abc1234" } }) },
          expect: { code: "merged_first_verdict_head_unbound", reason: expect.stringContaining('"abc1234"'), deterministic: true },
        },
        {
          label: "the head differs between the proof's two live reads of the pull request",
          setup: { pullOverride: (read: number) => read % 2 === 0 ? { ...live, head: { ...live.head, sha: OTHER_HEAD } } : undefined },
          expect: { code: "landing_proof_sha_mismatch", deterministic: true },
        },
        {
          label: "the landed head moves between the merge proof and the verdict's lock",
          setup: () => {
            let moved = false;
            return {
              pullOverride: () => moved ? { ...live, head: { ...live.head, sha: OTHER_HEAD } } : undefined,
              afterProofRead: async (readIndex: number) => { if (readIndex === PROOF_READS) moved = true; },
            };
          },
          expect: { code: "merged_first_verdict_head_moved", reason: expect.stringContaining(OTHER_HEAD), deterministic: false },
        },
        {
          label: "the pull request is no longer merged at the verdict's lock",
          setup: () => {
            let reopened = false;
            return {
              pullOverride: () => reopened ? { ...live, state: "open", merged: false, merged_at: null } : undefined,
              afterProofRead: async (readIndex: number) => { if (readIndex === PROOF_READS) reopened = true; },
            };
          },
          expect: { code: "merged_first_pr_not_merged", deterministic: true },
        },
        {
          label: "the pull request is still open on GitHub",
          setup: { pulls: { 4412: { ...live, state: "open", merged: false, merged_at: null } } },
          expect: { code: "merged_first_pr_not_merged", deterministic: true },
        },
        {
          label: "the pull request was closed without merging",
          setup: { pulls: { 4412: { ...live, merged: false, merged_at: null } } },
          expect: { code: "merged_first_pr_not_merged", deterministic: true },
        },
        {
          label: "the pull request was merged into another base branch",
          setup: { pulls: { 4412: { ...live, base: { ...live.base, ref: "release" } } } },
          expect: { code: "merged_first_wrong_base", deterministic: true },
        },
        {
          label: "the pull request was merged from a fork",
          setup: { pulls: { 4412: { ...live, head: { ...live.head, repo: { full_name: "Someone/paperclip" } } } } },
          expect: { code: "merged_first_fork_head", deterministic: true },
        },
        {
          label: "the pull request targets another repository",
          setup: { pulls: { 4412: { ...live, base: { ...live.base, repo: { id: 9999, full_name: "Someone/fork" } } } } },
          expect: { code: "merged_first_wrong_repository", deterministic: true },
        },
        {
          label: "the recorded merge commit is not the live one",
          setup: { pulls: { 4412: livePull(4412, OTHER_MERGE_SHA) } },
          expect: { code: "merged_first_stale_record", deterministic: true },
        },
        {
          // The guard's own compare reads (its landing and Tier 1 ancestry checks) come first; every
          // later one belongs to the landing proof.
          label: "the merge commit is not on the card's base branch",
          setup: () => { let reads = 0; return { compare: () => (++reads > 2 ? { status: "ahead", ahead_by: 1 } : undefined) }; },
          expect: { code: "merged_first_not_on_base", deterministic: true },
        },
        {
          label: "GitHub cannot read the pull request",
          setup: { pulls: { 4412: Response.json({ message: "Not Found" }, { status: 404 }) } },
          expect: { code: "merged_first_pr_unreadable", reason: expect.stringContaining("HTTP 404"), deterministic: false },
        },
        {
          label: "only agent-written records tie the merged pull request to the card",
          setup: { boardWritten: false },
          expect: { code: "landing_proof_not_card_delivery", remedy: ["writing a pull_request work product"], deterministic: true },
        },
        {
          label: "a second work product is added after the merge proof",
          setup: (fixture) => ({
            afterProofRead: async (readIndex: number) => {
              if (readIndex !== PROOF_READS) return;
              await db.insert(issueWorkProducts).values({
                companyId: fixture.company.id, issueId: fixture.issue.id, type: "pull_request", provider: "github",
                externalId: "TEA-Core/paperclip#4499", title: "PR #4499 TEA-Core/paperclip",
                url: "https://github.com/TEA-Core/paperclip/pull/4499", status: "merged",
                reviewState: "none", isPrimary: false, healthStatus: "unknown", metadata: { mergeCommitSha: OTHER_MERGE_SHA },
              });
            },
          }),
          expect: { code: "merged_first_verdict_ambiguous_delivery", reason: expect.stringContaining("TEA-Core/paperclip#4499"), deterministic: true },
        },
        {
          label: "the linked work product is changed to another merge commit after the merge proof",
          setup: (fixture) => ({
            afterProofRead: async (readIndex: number) => {
              if (readIndex !== PROOF_READS) return;
              const [row] = await db.select({ id: issueWorkProducts.id, metadata: issueWorkProducts.metadata })
                .from(issueWorkProducts).where(eq(issueWorkProducts.issueId, fixture.issue.id));
              await db.update(issueWorkProducts)
                .set({ metadata: { ...(row!.metadata ?? {}), mergeCommitSha: OTHER_MERGE_SHA } })
                .where(eq(issueWorkProducts.id, row!.id));
            },
          }),
          expect: { code: "merged_first_verdict_delivery_changed", reason: expect.stringContaining(PR), deterministic: false },
        },
      ];

      it.each(refusalRows)("refuses a first verdict when $label, and records nothing", async (row) => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, row.products ?? single(), {
          ...unrecorded, ...(typeof row.setup === "function" ? row.setup(fixture) : row.setup),
        });
        const before = await fixture.read();

        await expectRefused(fixture, before, await review.approve(MERGE_SHA), row.expect);
      });

      it("records the seated participant's first verdict bound to the live landed head, atomically with the close", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, single(), unrecorded);
        const roundStartedAt = "2026-11-27T16:05:00.000Z";
        await db.update(issues).set({ executionState: { ...stateOf(await fixture.read()), pendingSince: roundStartedAt } })
          .where(eq(issues.id, fixture.issue.id));

        const { approval, decision } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA));

        expect(decision.reviewRoundStartedAt).toEqual(new Date(roundStartedAt));
        expect(Date.parse(MERGED_AT)).toBeLessThanOrEqual(decision.createdAt.getTime());
        // The pre-merge review record stays unwritten: this verdict follows the merge, so nothing is
        // certified for publication and no approval time is claimed.
        expect(approval.approvedHeadSha).toBeUndefined();
        expect(approval.approvedAt).toBeUndefined();
        expect(approval.finalDelivery).toBeUndefined();
        expect(approval.publishedHeadSha).toBeUndefined();
      });

      it.each([
        ["named in the work product's externalId", undefined],
        ["named only by metadata.repository and metadata.prNumber", { externalId: null, metadata: { mergeCommitSha: MERGE_SHA, repository: "TEA-Core/paperclip", prNumber: 4412 }, title: "Delivery note" }],
      ])("records it for a linked pull request %s", async (_label, shape) => {
        const fixture = await pendingDelivery({ missing: true });
        const base = merged(4412, true, { mergeCommitSha: MERGE_SHA });
        const product: Product = shape ? { ...base, ...shape, metadata: { ...base.metadata, ...shape.metadata } } : base;
        const review = await mergedFirstReview(fixture, [product], unrecorded);

        await expectRecorded(fixture, review, await review.approve(MERGE_SHA));
      });

      it("binds the verdict to the live landed head, never to an agent-written metadata.headSha", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, [merged(4412, true, { mergeCommitSha: MERGE_SHA, headSha: OTHER_HEAD })], unrecorded);

        const { stored, approval, decision } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA));

        expect(record(approval.finalDeliveryUncertified).headSha).toBe(HEAD_SHA);
        expect(decision.deliveredHeadSha).toBe(HEAD_SHA);
        expect(JSON.stringify(stateOf(stored))).not.toContain(OTHER_HEAD);
      });

      it("treats a reviewed head recorded without an approval time as no record", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, single(), { reviewedHeadSha: HEAD_SHA, reviewedAt: null });

        const { approval } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA));

        // The unusable record is left as it was; it is not completed into a review record.
        expect(approval.approvedHeadSha).toBe(HEAD_SHA);
        expect(approval.approvedAt).toBeUndefined();
      });

      it("records the first verdict submitted as the seated participant's approval comment", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, single(), unrecorded);

        await expectRecorded(fixture, review, await review.approveByComment(MERGE_SHA), { status: 201 });
      });

      it("records the first verdict when the merged primary is also the card's merged mention", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, single(), { ...unrecorded, mention: 4412 });

        await expectRecorded(fixture, review, await review.approve(MERGE_SHA));
      });

      it("refuses when another merged pull request is mentioned beside the linked one", async () => {
        const fixture = await pendingDelivery({ missing: true });
        const review = await mergedFirstReview(fixture, single(), { ...unrecorded, mention: 4413 });
        const before = await fixture.read();

        const response = await review.approve(MERGE_SHA);

        expect(response.status, JSON.stringify(response.body)).toBe(409);
        expect(response.body.details.code).toBe("approval_final_delivery_preflight");
        await expectUntouched(fixture, before);
      });

      describe("the verdict is actor-bound", () => {
        it("records nothing for a request with no authenticated actor", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();
          const anonymous = express();
          anonymous.use(express.json());
          anonymous.use((req, _res, next) => { req.actor = { type: "none", source: "none" }; next(); });
          anonymous.use("/api", issueRoutes(db, {} as any));
          anonymous.use(errorHandler);

          const response = await request(anonymous).patch(`/api/issues/${fixture.issue.id}`)
            .send({ status: "done", comment: "Final review approved.", doneTier: {
              tier: "tier1", reason: "Delivery merged before this review stage armed.",
              landing: { mode: "landedAtTip", mergeCommit: MERGE_SHA },
            } });

          // An unauthenticated caller is refused before any route logic: the issue is not even disclosed.
          expect(response.status).toBe(404);
          await expectUntouched(fixture, before);
        });

        it("refuses the board's stage decision for the seated reviewer and names the unrecorded-head gate", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();

          const response = await review.approveByBoardDecision();

          await expectRefused(fixture, before, response, {
            code: "merged_first_reviewed_head_unrecorded",
            reason: expect.stringContaining(PR),
            deterministic: true,
            remedy: [
              "current participant of the pending stage",
              "have a board user close the card with an accepted doneTransitionOverride (disposition merged-elsewhere)",
            ],
          });
          expect(response.body.details.reason).toMatch(/^merged_first_reviewed_head_unrecorded: the linked pull request TEA-Core\/paperclip#4412 is MERGED/);
          expect(response.body.details.reason).not.toContain("no-pr");
          expect(response.body.details.remedy).not.toContain("no-pr");
        });

        it("refuses the board user's own done, which is not the seated participant's verdict", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();

          const response = await review.approveAsBoard();

          expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
          expect(response.status).toBeLessThan(500);
          await expectUntouched(fixture, before);
        });

        it("refuses even the seated board user: a first verdict is an agent participant's own verdict", async () => {
          const fixture = await pendingDelivery({ missing: true });
          await mergedFirstReview(fixture, single(), unrecorded);
          const seated = { type: "user", userId: "board-user", agentId: null };
          await db.update(issues).set({
            assigneeAgentId: null, assigneeUserId: "board-user",
            executionPolicy: { mode: "normal", commentRequired: true, stages: [{ id: fixture.stageId, type: "review", approvalsNeeded: 1, participants: [seated] }] },
            executionState: { ...stateOf(await fixture.read()), currentParticipant: seated },
          }).where(eq(issues.id, fixture.issue.id));
          const before = await fixture.read();

          const response = await request(createApp(db, boardActor(fixture.company)))
            .patch(`/api/issues/${fixture.issue.id}`).send({ status: "done", comment: "Independent final review approved." });

          await expectRefused(fixture, before, response, { code: "merged_first_reviewed_head_unrecorded", deterministic: true });
        });

        it("records nothing when an agent that is not the stage participant submits the first verdict", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();

          const response = await review.approveAsOutsider(MERGE_SHA);

          expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
          expect(response.status).toBeLessThan(500);
          await expectUntouched(fixture, before);
        });
      });

      describe("stage drift after the merge proof refuses", () => {
        const drift = [
          ["another agent is seated on the stage", "review_stall_policy_changed"],
          ["the seated participant's id is rewritten in another letter case", "merged_first_verdict_stage_drift"],
          ["the ladder is no longer pending", "merged_first_verdict_stage_drift"],
        ] as const;
        it.each(drift)("when %s, and records nothing", async (mutation, code) => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), {
            ...unrecorded,
            afterProofRead: async (readIndex: number) => {
              if (readIndex !== PROOF_READS) return;
              const state = stateOf(await fixture.read());
              const seated = record(state.currentParticipant);
              const participant = mutation === "another agent is seated on the stage"
                ? { type: "agent", agentId: randomUUID(), userId: null }
                : mutation === "the seated participant's id is rewritten in another letter case"
                  ? { ...seated, agentId: String(seated.agentId).toUpperCase() }
                  : state.currentParticipant;
              await db.update(issues).set({
                executionState: { ...state, currentParticipant: participant, ...(mutation === "the ladder is no longer pending" ? { status: "completed" } : {}) },
              }).where(eq(issues.id, fixture.issue.id));
            },
          });
          // The mutation is the drift itself, so compare against the state just before the request minus it.
          const before = await fixture.read();
          const response = await review.approve(MERGE_SHA);

          expect(response.status, JSON.stringify(response.body)).toBe(409);
          expect(code === "review_stall_policy_changed" ? response.body.code : response.body.details.landingProofRefusal.code).toBe(code);
          const stored = await fixture.read();
          expect(stored.status).toBe("in_review");
          expect(stored.completedAt).toBeNull();
          expect(stateOf(stored).approvalStatus).toBeUndefined();
          expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
          expect(fixture.writes).toEqual([]);
          expect(fixture.armCalls).toEqual([]);
        });
      });

      describe("the ordinary close guards still run first", () => {
        it("refuses a close with no Tier declaration", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();

          const response = await review.approveWithoutTier();

          expect(response.status, JSON.stringify(response.body)).toBe(422);
          await expectUntouched(fixture, before);
        });

        it("refuses on an unsatisfied review ladder", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), { ...unrecorded, undecidedEarlierStage: true });
          const before = await fixture.read();

          const response = await review.approve(MERGE_SHA);

          expect(response.status, JSON.stringify(response.body)).toBe(409);
          expect(response.body.code).toBe("done_transition_missing_delivery");
          expect(response.body.details.mechanism).toBe("C");
          await expectUntouched(fixture, before);
        });
      });

      describe("a replay of the recorded first verdict", () => {
        it.each([["status PATCH", "patch"], ["approval comment", "comment"]] as const)(
          "%s: changes nothing, keeps the binding and records no second decision",
          async (_label, door) => {
            const fixture = await pendingDelivery({ missing: true });
            const review = await mergedFirstReview(fixture, single(), unrecorded);
            const submit = () => door === "patch" ? review.approve(MERGE_SHA) : review.approveByComment(MERGE_SHA);
            const { decision } = await expectRecorded(fixture, review, await submit(), { status: door === "patch" ? 200 : 201 });
            const recorded = stateOf(await fixture.read());

            const replay = await submit();

            if (door === "patch") {
              // The card is done: the same status verdict is refused as already done.
              expect(replay.status, JSON.stringify(replay.body)).toBe(409);
              expect(replay.body).toMatchObject({
                code: "done_transition_already_done",
                details: { code: "done_transition_already_done", actorId: review.reviewerId, stage: "request" },
              });
            } else {
              // A comment on the closed card is stored as a comment. It is not a verdict.
              expect(replay.status, JSON.stringify(replay.body)).toBe(201);
              expect(await db.select().from(issueComments).where(eq(issueComments.id, replay.body.id))).toHaveLength(1);
            }
            const stored = await fixture.read();
            expect(stored.status).toBe("done");
            expect(stateOf(stored)).toEqual(recorded);
            expect(await db.select().from(issueExecutionDecisions)).toEqual([decision]);
            expect(fixture.writes).toEqual([]);
            expect(fixture.armCalls).toEqual([]);
          },
        );
      });

      describe("the reviewer and the author are separate identities", () => {
        it("records the seated reviewer's verdict when other identities authored and merged the pull request", async () => {
          const fixture = await pendingDelivery({ missing: true });
          // GitHub names the pull request's author and its merger. Neither is the seated reviewer.
          const review = await mergedFirstReview(fixture, single(), {
            ...unrecorded,
            pulls: { 4412: { ...live, user: { login: "delivery-author" }, merged_by: { login: "release-merger" } } },
          });

          const { approval, decision } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA));

          const recorded = JSON.stringify([decision, approval]);
          expect(recorded).not.toContain("delivery-author");
          expect(recorded).not.toContain("release-merger");
        });

        it("refuses to hand the card to the author while the author is the only participant of the incomplete review stage, and records nothing", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const author = (await fixture.read()).createdByAgentId!;
          await mergedFirstReview(fixture, single(), { ...unrecorded, reviewerAgentId: author });
          // The board user holds the card. The author is seated as the stage's only participant.
          await db.update(issues).set({ assigneeAgentId: null, assigneeUserId: "board-user" }).where(eq(issues.id, fixture.issue.id));
          const before = await fixture.read();

          const response = await request(createApp(db, boardActor(fixture.company)))
            .patch(`/api/issues/${fixture.issue.id}`).send({ assigneeAgentId: author, assigneeUserId: null });

          // The independence gate of the assignee write: it would let the author satisfy its own review.
          expect(response.status, JSON.stringify(response.body)).toBe(422);
          expect(response.body.details).toMatchObject({
            guard: "assignee_review_gate", issueStageId: fixture.stageId, assigneeAgentId: author,
            participantsExcludingAssignee: 0, approvalsNeeded: 1,
          });
          await expectUntouched(fixture, before);
        });

        it("records nothing when the seated participant is the author: the self-approval guard refuses the verdict itself (SUP-28683)", async () => {
          const fixture = await pendingDelivery({ missing: true });
          // The card's author (its creator and return assignee) is seated as the reviewer of its own delivery.
          const author = (await fixture.read()).createdByAgentId!;
          const review = await mergedFirstReview(fixture, single(), { ...unrecorded, reviewerAgentId: author });

          // SUP-28683 supersedes the record-but-do-not-stamp posture for a
          // self verdict: the delivery author cannot record the approving
          // verdict at all, so no decision row exists for any publisher to
          // stamp from. Another reviewer must record the approval instead.
          const response = await review.approve(MERGE_SHA);
          expect(response.status, JSON.stringify(response.body)).toBe(422);
          expect(JSON.stringify(response.body)).toMatch(/own delivery|another reviewer/i);
          expect(await db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, fixture.issue.id))).toEqual([]);
          const stored = await fixture.read();
          expect(stored.status).not.toBe("done");
          const approval = (stored.executionState?.approvalStatus ?? {}) as Record<string, unknown>;
          expect(approval.approvedHeadSha).toBeUndefined();
          expect(approval.publishedHeadSha).toBeUndefined();
        });
      });

      describe("the delivery evidence and the binding belong to one company and one card", () => {
        const verdict = (mergeCommit: string) => ({
          status: "done", comment: "Final review approved.",
          doneTier: { tier: "tier1", reason: "Delivery merged before this review stage armed.", landing: { mode: "landedAtTip", mergeCommit } },
        });
        const cardRows = (issueId: string) =>
          db.select().from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, issueId));

        it("refuses the first verdict of an agent of another company, and records nothing in either company", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const before = await fixture.read();
          const other = await seedCompany(db, "Decisions other");
          const outsider = await seedAgent(db, other.id);
          const [run] = await db.insert(heartbeatRuns).values({
            companyId: other.id, agentId: outsider.id, status: "running", contextSnapshot: { issueId: fixture.issue.id },
          }).returning();

          const response = await request(createApp(db, agentActor(other, outsider, run!.id)))
            .patch(`/api/issues/${fixture.issue.id}`).send(verdict(MERGE_SHA));

          expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
          expect(response.status, JSON.stringify(response.body)).toBeLessThan(500);
          await expectUntouched(fixture, before);
        });

        it("does not take another company's record of the same merged pull request as this card's delivery", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, [], unrecorded);
          const before = await fixture.read();
          const other = await seedCompany(db, "Decisions other");
          const otherIssue = await seedIssue(db, { companyId: other.id, title: "Other delivery", status: "done" });
          const otherDecision = await seedDecision(db, {
            companyId: other.id, issueId: otherIssue.id, stageId: randomUUID(), stageType: "review", actorUserId: "board-user",
            outcome: "approved", body: "The other company's first verdict.", createdAt: new Date("2026-11-27T16:20:00.000Z"),
            deliveredHeadSha: HEAD_SHA,
          });
          await db.insert(issueWorkProducts).values({
            companyId: other.id, issueId: otherIssue.id, type: "pull_request", provider: "github", externalId: PR,
            title: "PR #4412 TEA-Core/paperclip", url: "https://github.com/TEA-Core/paperclip/pull/4412", status: "merged",
            reviewState: "none", isPrimary: true, healthStatus: "unknown", metadata: { mergeCommitSha: MERGE_SHA, mergedAt: MERGED_AT },
          });
          const otherBefore = await db.select().from(issues).where(eq(issues.id, otherIssue.id));

          const response = await review.approve(MERGE_SHA);

          // This card links no pull request, so its verdict refuses as no-pr. The other company's row
          // is not this card's delivery, and nothing of either company moves.
          expect(response.status, JSON.stringify(response.body)).toBe(409);
          expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight", deliveryOwnerIssueId: fixture.issue.id });
          expect(response.body.details.reason).toContain("no-pr");
          const stored = await fixture.read();
          expect(stored.status).toBe("in_review");
          expect(stored.completedAt).toBeNull();
          expect(stateOf(stored)).toEqual(stateOf(before));
          expect(await cardRows(fixture.issue.id)).toEqual([]);
          expect(await db.select().from(issues).where(eq(issues.id, otherIssue.id))).toEqual(otherBefore);
          expect(await cardRows(otherIssue.id)).toEqual([otherDecision]);
          expect(fixture.writes).toEqual([]);
          expect(fixture.armCalls).toEqual([]);
        });

        it("binds to this card's live landed head, not to another card's recorded binding of the same pull request", async () => {
          const fixture = await pendingDelivery({ missing: true });
          // Another card of the same company recorded its first verdict on the same pull request, at another head.
          const otherIssue = await seedIssue(db, { companyId: fixture.company.id, title: "Other delivery", status: "done" });
          const otherDecision = await seedDecision(db, {
            companyId: fixture.company.id, issueId: otherIssue.id, stageId: randomUUID(), stageType: "review", actorUserId: "board-user",
            outcome: "approved", body: "The other card's first verdict.", createdAt: new Date("2026-11-27T16:20:00.000Z"),
            deliveredHeadSha: OTHER_HEAD,
          });
          await db.update(issues).set({
            executionState: {
              status: "completed", completedStageIds: [otherDecision.stageId], lastDecisionId: otherDecision.id, lastDecisionOutcome: "approved",
              approvalStatus: {
                finalDeliveryUncertified: {
                  decisionId: otherDecision.id, reason: "merged-before-verdict:first-verdict: the other card's record",
                  mergeCommitSha: OTHER_MERGE_SHA, headSha: OTHER_HEAD,
                },
              },
            },
          }).where(eq(issues.id, otherIssue.id));
          const otherBefore = await db.select().from(issues).where(eq(issues.id, otherIssue.id));
          const review = await mergedFirstReview(fixture, single(), unrecorded);

          const { decision } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA));

          expect(decision.deliveredHeadSha).toBe(HEAD_SHA);
          expect(await db.select().from(issues).where(eq(issues.id, otherIssue.id))).toEqual(otherBefore);
          expect(await cardRows(otherIssue.id)).toEqual([otherDecision]);
        });

        it("binds a new first verdict to its own tag, not to a stale tag of an earlier round of the same card", async () => {
          const fixture = await pendingDelivery({ missing: true });
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          // An earlier round of this card recorded a first verdict at another head. Its row and its tag are stale.
          const stale = await seedDecision(db, {
            companyId: fixture.company.id, issueId: fixture.issue.id, stageId: fixture.stageId, stageType: "review",
            actorAgentId: review.reviewerId, outcome: "approved", body: "The earlier round's first verdict.",
            createdAt: new Date("2026-11-27T16:20:00.000Z"), deliveredHeadSha: OTHER_HEAD,
          });
          await db.update(issues).set({
            executionState: {
              ...stateOf(await fixture.read()),
              approvalStatus: {
                finalDeliveryUncertified: {
                  decisionId: stale.id, reason: "merged-before-verdict:first-verdict: the earlier round",
                  mergeCommitSha: OTHER_MERGE_SHA, headSha: OTHER_HEAD,
                },
              },
            },
          }).where(eq(issues.id, fixture.issue.id));

          const { approval, decision } = await expectRecorded(fixture, review, await review.approve(MERGE_SHA), { earlier: [stale] });

          expect(decision.id).not.toBe(stale.id);
          expect(record(approval.finalDeliveryUncertified)).toMatchObject({ decisionId: decision.id, headSha: HEAD_SHA });
          const rows = await cardRows(fixture.issue.id);
          expect(rows.map((row) => row.id).sort()).toEqual([stale.id, decision.id].sort());
          expect(rows.find((row) => row.id === stale.id)).toEqual(stale);
        });
      });

      describe("statement count of one first verdict", () => {
        const fingerprint = (text: string) => text.replace(/\s+/g, " ").trim();
        // Reads whose count does not follow the operation: the driver's array-type fetch (once per new
        // connection) and the cached instance-settings read (its count follows the cache's age).
        const notOfTheOperation = ["pg_catalog.pg_type", 'from "instance_settings"'];
        const productRead = (columns: string, suffix = "") =>
          `select ${columns} from "issue_work_products" where ("issue_work_products"."company_id" = $1 and "issue_work_products"."issue_id" = $2 and "issue_work_products"."type" = $3)${suffix}`;
        const preflightProductReads = [
          productRead('"id", "updated_at", "title", "external_id", "status", "is_primary", "metadata"'),
          productRead('"id", "external_id", "url", "metadata"'),
        ];
        const verdictTime = [
          'select extract(epoch from "created_at") * 1000 from "issue_execution_decisions" where ("issue_execution_decisions"."company_id" = $1 and "issue_execution_decisions"."id" = $2)',
          'select extract(epoch from now()) * 1000 from "issues" where ("issues"."company_id" = $1 and "issues"."id" = $2)',
        ];
        type Measured = { total: number; groups: Record<string, number> };
        type Door = {
          door: "approve" | "approveByComment";
          /** Statements of the operation, as measured on this fixture. */
          measuredTotal: number;
          /** How many times the preflight's unlocked call read the work products. */
          preflightReads: number;
          /** Reads of the card's decision rows. */
          decisionReads: number;
        };

        // A fresh card with one merged delivery, as every success row. The recorder starts after the
        // fixture exists: no fixture or verification read is counted.
        async function measure(door: Door["door"], crowd: boolean): Promise<Measured> {
          const fixture = await pendingDelivery({ missing: true });
          if (crowd) {
            // Unrelated rows of the same company: 40 other cards with three work products each.
            const cards = [];
            for (let index = 0; index < 40; index += 1) {
              cards.push(await seedIssue(db, { companyId: fixture.company.id, projectId: fixture.issue.projectId, title: `Unrelated card ${index}` }));
            }
            await db.insert(issueWorkProducts).values(cards.flatMap((card, index) => ["merged", "open", "closed"].map((status, n) => {
              const number = 5000 + index * 3 + n;
              return {
                companyId: fixture.company.id, issueId: card.id, type: "pull_request", provider: "github",
                externalId: `TEA-Core/paperclip#${number}`, title: `PR #${number} TEA-Core/paperclip`,
                url: `https://github.com/TEA-Core/paperclip/pull/${number}`, status, reviewState: "none",
                isPrimary: n === 0, healthStatus: "unknown", metadata: { mergeCommitSha: OTHER_MERGE_SHA },
              };
            })));
          }
          const review = await mergedFirstReview(fixture, single(), unrecorded);
          const submit = () => door === "approve" ? review.approve(MERGE_SHA) : review.approveByComment(MERGE_SHA);
          // The window ends at the commit of the verdict's transaction. Every statement up to it is
          // issued in order on the request's own chain. The notification and settlement work that
          // follows the commit is fire-and-forget, so its place against the response is not fixed,
          // and it is not part of the admission.
          let decisionInserted = false;
          recorder.start((text) => {
            if (text.startsWith('insert into "issue_execution_decisions"')) decisionInserted = true;
            return decisionInserted && text === "commit";
          });
          const response = await submit();
          const texts = recorder.stop().map((statement) => fingerprint(statement.text));
          expect(response.status, JSON.stringify(response.body)).toBe(door === "approve" ? 200 : 201);
          const groups: Record<string, number> = {};
          for (const text of texts) {
            if (notOfTheOperation.some((read) => text.includes(read))) continue;
            groups[text] = (groups[text] ?? 0) + 1;
          }
          return { total: Object.values(groups).reduce((sum, calls) => sum + calls, 0), groups };
        }
        const callsWhere = (groups: Record<string, number>, needle: string) =>
          Object.entries(groups).filter(([text]) => text.includes(needle)).reduce((sum, [, calls]) => sum + calls, 0);
        const expectMeasured = (door: Door, label: string, { total, groups }: Measured) => {
          // Every read of the card's work products is one set-based company + issue + type read, never one
          // per product; the last one runs under the issue row lock.
          expect(Object.fromEntries(Object.entries(groups).filter(([text]) => text.includes('from "issue_work_products"'))), label).toEqual({
            [productRead('"status", "metadata", "is_primary", "updated_at"')]: 1,
            [productRead('"id", "metadata"')]: 1,
            [preflightProductReads[0]!]: door.preflightReads,
            [preflightProductReads[1]!]: door.preflightReads,
            [productRead('"id", "updated_at", "external_id", "title", "status", "metadata"', " for update")]: 1,
          });
          expect(callsWhere(groups, 'from "issue_execution_decisions"'), label).toBe(door.decisionReads);
          expect(callsWhere(groups, 'into "issue_execution_decisions"'), label).toBe(1);
          // The verdict time: the decision row by id (not written yet at that point), then the transaction time.
          expect(verdictTime.map((text) => groups[text]), label).toEqual([1, 1]);
          expect(total, label).toBe(door.measuredTotal);
        };

        it.each([
          // Measured on this fixture, from the request to the commit of the verdict's transaction.
          // The preflight runs unlocked twice on the status PATCH and once on the approval comment.
          ["status PATCH", "approve", 223, 2, 4],
          ["approval comment", "approveByComment", 140, 1, 3],
        ] as const)("%s: reads its delivery evidence a fixed number of times, with or without unrelated rows", async (_label, door, measuredTotal, preflightReads, decisionReads) => {
          const measured: Door = { door, measuredTotal, preflightReads, decisionReads };
          const alone = await measure(door, false);
          const crowded = await measure(door, true);

          expectMeasured(measured, "without unrelated rows", alone);
          expectMeasured(measured, "with 40 unrelated cards and 120 work products", crowded);
          expect(crowded.groups, "the unrelated rows change no read").toEqual(alone.groups);
        });
      });
    });
  });

  it("allows a final approval with an accepted merged-elsewhere override when no linked PR resolves (SUP-21498)", async () => {
    const fixture = await pendingDelivery({ missing: true, deliveryRequirement: "repository_delivery" });
    const response = await fixture.approve({
      doneTransitionOverride: {
        disposition: "merged-elsewhere",
        reason: "Deliverable merged elsewhere; this card has no deliverable head of its own.",
      },
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved",
    });
    const overrideRows = await db.select().from(activityLog)
      .where(eq(activityLog.entityId, fixture.issue.id));
    expect(overrideRows.map((row) => row.action)).toContain("issue.done_transition_override");
    expect(fixture.writes).toEqual([]);
  });

  it("still refuses the same final approval shape without an override (SUP-21498 negative control)", async () => {
    const fixture = await pendingDelivery({ missing: true, deliveryRequirement: "repository_delivery" });
    const response = await fixture.approve();

    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({
      code: "approval_final_delivery_preflight",
      reason: expect.stringContaining("no-pr"),
    });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("allows a deferred final approval with an accepted merged-elsewhere override when no linked PR resolves (SUP-21498 deferred)", async () => {
    // Assigned + terminalizing (in_review -> done) sets deferFinalDeliveryPrefetch,
    // so the preflight re-runs at the deferred call site (issues.ts ~19291)
    // instead of only the pre-lock / in-transaction sites. Without an assignee
    // the deferred branch never fires (previous positive case).
    const fixture = await pendingDelivery({ missing: true, deliveryRequirement: "repository_delivery" });
    const authorId = (await fixture.read()).createdByAgentId!;
    await db.update(issues).set({ assigneeAgentId: authorId, assigneeUserId: null })
      .where(eq(issues.id, fixture.issue.id));
    const response = await fixture.approve({
      doneTransitionOverride: {
        disposition: "merged-elsewhere",
        reason: "Deliverable merged elsewhere; this card has no deliverable head of its own.",
      },
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved",
    });
    const overrideRows = await db.select().from(activityLog)
      .where(eq(activityLog.entityId, fixture.issue.id));
    expect(overrideRows.map((row) => row.action)).toContain("issue.done_transition_override");
    expect(fixture.writes).toEqual([]);
  });

  it("still refuses the deferred final approval shape without an override (SUP-21498 deferred negative control)", async () => {
    const fixture = await pendingDelivery({ missing: true, deliveryRequirement: "repository_delivery" });
    const authorId = (await fixture.read()).createdByAgentId!;
    await db.update(issues).set({ assigneeAgentId: authorId, assigneeUserId: null })
      .where(eq(issues.id, fixture.issue.id));
    const response = await fixture.approve();

    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({
      code: "approval_final_delivery_preflight",
      reason: expect.stringContaining("no-pr"),
    });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("refuses a deferred accepted override when the delivery binding moves after its final-delivery snapshot", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const authorId = (await fixture.read()).createdByAgentId!;
    await db.update(issues).set({ assigneeAgentId: authorId, assigneeUserId: null })
      .where(eq(issues.id, fixture.issue.id));
    const approval = fixture.approve({
      doneTransitionOverride: {
        disposition: "merged-elsewhere",
        reason: "Deliverable merged elsewhere; this card has no deliverable head of its own.",
      },
    }).then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(executionWorkspaces).set({ branchName: "SUP-1-rebound-delivery" })
        .where(eq(executionWorkspaces.id, (await fixture.read()).executionWorkspaceId!));
    });

    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({
      code: "approval_final_delivery_preflight_stale",
      reason: expect.stringContaining("head_moved"),
    });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("refuses a PATCH final verdict when the assignee changes after external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const other = await seedAgent(db, fixture.company.id);
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const approval = fixture.approve().then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(issues).set({ assigneeAgentId: other.id, assigneeUserId: null })
        .where(eq(issues.id, fixture.issue.id));
    });
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.assigneeAgentId).toBe(other.id);
    expect(stored.assigneeUserId).toBeNull();
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it("refuses a PATCH final verdict when the execution policy changes after external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const initial = await fixture.read();
    const racedPolicy = {
      ...(initial.executionPolicy as Record<string, unknown>),
      commentRequired: true,
    };
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const approval = fixture.approve().then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(issues).set({ executionPolicy: racedPolicy })
        .where(eq(issues.id, fixture.issue.id));
    });
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionPolicy).toEqual(racedPolicy);
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it.each(["assignee", "execution policy"] as const)(
    "does not reject a record-only final approval when the %s changes after external preflight",
    async (change) => {
      const fixture = await pendingDelivery({ deliveryRequirement: "record_only", holdPull: true });
      const initial = await fixture.read();
      const other = await seedAgent(db, fixture.company.id);
      const racedPolicy = {
        ...(initial.executionPolicy as Record<string, unknown>),
        commentRequired: true,
      };
      const approval = fixture.approve().then((response) => response);
      const response = await raceAtDecisionTransaction(fixture, approval, async () => {
        await db.update(issues)
          .set(change === "assignee"
            ? { assigneeAgentId: other.id, assigneeUserId: null }
            : { executionPolicy: racedPolicy })
          .where(eq(issues.id, fixture.issue.id));
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect(response.body.details).toBeUndefined();
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      expect(stored.deliveryRequirement).toBe("record_only");
      expect(stored.executionState).toMatchObject({
        completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved",
      });
      expect(
        (stored.executionState?.approvalStatus as Record<string, unknown> | undefined)?.finalDelivery,
      ).toBeUndefined();
      expect(await db.select({ outcome: issueExecutionDecisions.outcome }).from(issueExecutionDecisions)
        .where(eq(issueExecutionDecisions.issueId, fixture.issue.id))).toEqual([{ outcome: "approved" }]);
    },
  );

  it("refuses a final board verdict when the delivery binding changes during the preflight without touching the issue row", async () => {
    const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    try {
      const fixture = await pendingDelivery({ holdPull: true });
      const before = await fixture.read();
      const decision = request(createApp(db, boardActor(fixture.company)))
        .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "Independent final approval.", displacementReason: "Board decides the final stage for the pending reviewer." })
        .then((response) => response);
      await fixture.pullReached;
      await db.update(executionWorkspaces)
        .set({ branchName: "SUP-1-rebound-delivery" })
        .where(eq(executionWorkspaces.id, before.executionWorkspaceId!));
      fixture.releasePull();
      const response = await decision;
      expect(response.status).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight_stale", reason: expect.stringContaining("head_moved"),
      });
      const stored = await fixture.read();
      expect(stored.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
    }
  });

  it.each([{ draft: true }, { missing: true }])("keeps a pending approval comment unrecorded on a refused final delivery: %j", async (options) => {
    const fixture = await pendingDelivery(options);
    const comment = (body: string) => request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/comments`).send({ body });
    const refused = await comment("## Review: APPROVED\n\nIndependent final review.");
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ code: "approval_final_delivery_preflight" });
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.issue.id))).toEqual([]);
    expect((await fixture.read()).executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("stamps the certified head when the approval comment lands on a ready final delivery", async () => {
    const fixture = await pendingDelivery();
    const response = await request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/comments`)
      .send({ body: "## Review: APPROVED\n\nIndependent final review." });
    expect(response.status).toBe(201);
    expect((await fixture.read()).status).toBe("done");
    expect(fixture.writes).toEqual([{
      url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
      body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
    }]);
  });

  it("closes a final approval comment after its requested run interruption", async () => {
    const fixture = await pendingDelivery({ mergeArmingEnabled: true });
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: fixture.company.id,
      agentId: (await fixture.read()).createdByAgentId!,
      status: "running",
      contextSnapshot: { issueId: fixture.issue.id },
    }).returning();
    const beforeInterrupt = new Date(Date.now() - 60_000);
    await db.update(issues).set({
      executionRunId: run!.id,
      checkoutRunId: run!.id,
      executionLockedAt: beforeInterrupt,
      updatedAt: beforeInterrupt,
    }).where(eq(issues.id, fixture.issue.id));

    let response!: request.Response;
    await withIssueTrigger(
      "comment_interrupt_updated_at",
      "OLD.execution_run_id IS NOT NULL AND NEW.execution_run_id IS NULL",
      "NEW.updated_at := clock_timestamp() + interval '1 minute'; return NEW;",
      async () => {
        response = await request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/comments`)
          .send({ body: "## Review: APPROVED\n\nIndependent final review.", interrupt: true });
      },
    );

    expect(response.status, JSON.stringify(response.body)).toBe(201);
    const stored = await fixture.read();
    expect(stored.updatedAt.getTime()).toBeGreaterThan(beforeInterrupt.getTime());
    expect(stored.status).toBe("done");
    expect(stored.executionRunId).toBeNull();
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id)))[0]?.status).toBe("cancelled");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([
      expect.objectContaining({ issueId: fixture.issue.id, outcome: "approved" }),
    ]);
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.issue.id))).toEqual(
      expect.arrayContaining([expect.objectContaining({ body: "## Review: APPROVED\n\nIndependent final review." })]),
    );
    expect(fixture.writes).toEqual([{
      url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
      body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
    }]);
  });

  it("refuses a final approval comment when the delivery branch changes after external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const before = await fixture.read();
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const approval = request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/comments`)
      .send({ body: "## Review: APPROVED\n\nIndependent final review." })
      .then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(executionWorkspaces).set({ branchName: "SUP-1-rebound-delivery" })
        .where(eq(executionWorkspaces.id, before.executionWorkspaceId!));
    });
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    expect(await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.issue.id))).toEqual([]);
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  async function seedEscalation(fixture: Awaited<ReturnType<typeof pendingDelivery>>) {
    const [interaction] = await db.insert(issueThreadInteractions).values({
      companyId: fixture.company.id, issueId: fixture.issue.id, kind: "request_confirmation", status: "pending",
      createdByUserId: "board-user", addresseeUserId: "board-user", continuationPolicy: "wake_assignee",
      requestedResolverPolicy: "human_only", effectiveResolverPolicy: "human_only",
      idempotencyKey: `review-escalation:${fixture.issue.id}:${fixture.stageId}:3:0123456789abcdef`,
      payload: { version: 1, prompt: "Approve this review, or request further changes (round cap reached)." },
    }).returning();
    return interaction!;
  }

  for (const door of ["PATCH", "comment", "escalation"] as const) {
    it.each([
      "status", "updatedAt", "delivery binding", "delivery classification", "delivery owner", "recorded PR identity",
      "stage transition", "updatedAt during external preflight",
    ] as const)(
      `keeps ${door} final approval pending after a %s mutation`,
      async (change) => {
        const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
        const interaction = door === "escalation" ? await seedEscalation(fixture) : null;
        if (change === "recorded PR identity") {
          const initial = await fixture.read();
          await db.update(issues).set({
            executionState: {
              ...initial.executionState,
              delivery: {
                branch: `${initial.identifier}-delivery`, headSha: fixture.pr.head.sha,
                prNumber: 42, prUrl: "https://github.com/TEA-Core/paperclip/pull/42",
                repo: { owner: "TEA-Core", repo: "paperclip" },
              },
            },
          }).where(eq(issues.id, fixture.issue.id));
        }
        const receiptsBefore = await db.select().from(issueDeliveryReceipts)
          .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
        const events: Array<{ payload: Record<string, unknown> }> = [];
        const unsubscribe = subscribeCompanyLiveEvents(fixture.company.id, (event) => events.push(event));
        const app = createApp(db, boardActor(fixture.company));
        const approval = (
          door === "PATCH"
            ? fixture.approve()
            : door === "comment"
              ? request(app).post(`/api/issues/${fixture.issue.id}/comments`)
                .send({ body: "## Review: APPROVED\n\nIndependent final review." })
              : request(app).post(`/api/issues/${fixture.issue.id}/interactions/${interaction!.id}/accept`)
                .send({})
        ).then((result) => result);
        const mutate = async () => {
          if (change === "status") {
            await db.update(issues).set({ status: "blocked", updatedAt: new Date(Date.now() + 60_000) })
              .where(eq(issues.id, fixture.issue.id));
          } else if (change === "updatedAt" || change === "updatedAt during external preflight") {
            await db.update(issues).set({ updatedAt: new Date(Date.now() + 60_000) })
              .where(eq(issues.id, fixture.issue.id));
          } else if (change === "delivery owner") {
            const unrelated = await seedIssue(db, {
              companyId: fixture.company.id, title: "Unrelated delivery owner",
            });
            const stored = await fixture.read();
            await db.update(executionWorkspaces).set({ sourceIssueId: unrelated.id })
              .where(eq(executionWorkspaces.id, stored.executionWorkspaceId!));
          } else if (change === "delivery binding") {
            const stored = await fixture.read();
            await db.update(executionWorkspaces).set({ branchName: "rebound-delivery" })
              .where(eq(executionWorkspaces.id, stored.executionWorkspaceId!));
          } else if (change === "delivery classification") {
            await db.update(issues).set({ deliveryRequirement: "record_only" })
              .where(eq(issues.id, fixture.issue.id));
          } else {
            const stored = await fixture.read();
            await db.update(issues).set({
              executionState: {
                ...(stored.executionState ?? {}),
                ...(change === "recorded PR identity"
                  ? { delivery: { ...(stored.executionState?.delivery as Record<string, unknown>), prNumber: 43 } }
                  : { currentStageId: randomUUID() }),
              },
              updatedAt: new Date(Date.now() + 60_000),
            }).where(eq(issues.id, fixture.issue.id));
          }
        };
        let response: request.Response;
        try {
          if (change === "updatedAt during external preflight") {
            await fixture.pullReached;
            await mutate();
            fixture.releasePull();
            response = await approval;
          } else {
            response = await raceAtDecisionTransaction(fixture, approval, mutate);
          }
        } finally {
          fixture.releasePull();
          unsubscribe();
        }
        expect(response.status, JSON.stringify(response.body)).toBe(409);
        // A recorded PR number, issue status, or review stage that moved since the read is a
        // snapshot change: PATCH and comment lock the row and refuse it with the snapshot guard
        // before the final delivery preflight runs. The escalation door runs that preflight first.
        expect(response.body.details).toMatchObject({
          code: (change === "recorded PR identity" || change === "status" || change === "stage transition") && door !== "escalation"
            ? "review_stall_policy_changed"
            : "approval_final_delivery_preflight_stale",
        });
        const stored = await fixture.read();
        expect(stored.status).toBe(change === "status" ? "blocked" : "in_review");
        expect(stored.executionState).toMatchObject({
          status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
        });
        expect(stored.executionState?.approvalStatus).toBeUndefined();
        expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
        if (door === "comment") {
          expect(await db.select().from(issueComments).where(eq(issueComments.issueId, fixture.issue.id))).toEqual([]);
        }
        if (interaction) {
          const [pending] = await db.select().from(issueThreadInteractions)
            .where(eq(issueThreadInteractions.id, interaction.id));
          expect(pending?.status).toBe("pending");
        }
        expect(await db.select().from(issueDeliveryReceipts)
          .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receiptsBefore);
        expect(events.filter((event) => {
          const action = event.payload.action;
          return typeof action === "string" &&
            (action === "issue.updated" || (action.startsWith("issue.done_") && !action.endsWith("_skipped")));
        })).toEqual([]);
        expect(fixture.writes).toEqual([]);
        expect(fixture.armCalls).toEqual([]);
      },
    );
  }

  it.each([{ draft: true }, { missing: true }])("leaves an escalation confirmation pending on a refused final delivery: %j", async (options) => {
    const fixture = await pendingDelivery(options);
    const interaction = await seedEscalation(fixture);
    const response = await request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight" });
    const [stored] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction.id));
    expect(stored!.status).toBe("pending");
    expect((await fixture.read()).executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("closes an escalation accept on a ready final delivery and stamps the certified head", async () => {
    const fixture = await pendingDelivery();
    const interaction = await seedEscalation(fixture);
    const response = await request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
    expect(response.status).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    const state = stored.executionState as Record<string, unknown>;
    expect((state.approvalStatus as Record<string, unknown>).finalDelivery).toMatchObject({
      owner: "TEA-Core",
      repo: "paperclip",
      number: fixture.pr.number,
      headSha: fixture.pr.head.sha,
      decisionId: state.lastDecisionId,
    });
    expect(fixture.writes).toEqual([{
      url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
      body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
    }]);
  });

  it("binds an escalation accept to the head the preflight certifies when the head moved", async () => {
    const fixture = await pendingDelivery();
    const interaction = await seedEscalation(fixture);
    const recordedHead = "a1".repeat(20);
    const round = "2026-11-20T10:00:00.000Z";
    expect(fixture.pr.head.sha).not.toBe(recordedHead);
    const initial = await fixture.read();
    await db.update(issues).set({
      executionState: { ...initial.executionState, deliveredHeadSha: recordedHead, pendingSince: round },
    }).where(eq(issues.id, fixture.issue.id));

    const response = await request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
    expect(response.status, JSON.stringify(response.body)).toBe(200);

    const decisions = await db.select().from(issueExecutionDecisions)
      .where(eq(issueExecutionDecisions.issueId, fixture.issue.id));
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({
      outcome: "approved",
      deliveredHeadSha: fixture.pr.head.sha,
      reviewRoundStartedAt: new Date(round),
    });
    const state = (await fixture.read()).executionState as Record<string, unknown>;
    expect((state.approvalStatus as Record<string, unknown>).finalDelivery).toMatchObject({
      headSha: fixture.pr.head.sha,
      decisionId: decisions[0]!.id,
    });
  });

  it("keeps a final review escalation pending when status changes after external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const interaction = await seedEscalation(fixture);
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const approval = request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`)
      .send({}).then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      await db.update(issues).set({ status: "blocked", updatedAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, fixture.issue.id));
    });
    expect(response.status).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("blocked");
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    const [pending] = await db.select().from(issueThreadInteractions)
      .where(eq(issueThreadInteractions.id, interaction.id));
    expect(pending?.status).toBe("pending");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it.each([
    { from: "record_only", to: "repository_delivery" },
    { from: "repository_delivery", to: "record_only" },
  ] as const)("keeps a final review escalation pending when classification changes from $from to $to before acceptance", async ({ from, to }) => {
    const fixture = await pendingDelivery({
      deliveryRequirement: from,
      repo: from === "repository_delivery",
    });
    const interaction = await seedEscalation(fixture);
    let raced = false;
    const transact = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (...args) => {
      // Same as raceAtDecisionTransaction: skip upstream's per-row activity transactions.
      if (!raced && !(new Error().stack?.includes("persistActivity") ?? false)) {
        raced = true;
        await db.update(issues).set({ deliveryRequirement: to })
          .where(eq(issues.id, fixture.issue.id));
      }
      return transact(...args);
    }) as typeof db.transaction);

    try {
      const response = await request(createApp(db, boardActor(fixture.company)))
        .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`)
        .send({});

      expect(raced).toBe(true);
      expect(response.status).toBe(409);
      expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
      const stored = await fixture.read();
      expect(stored.deliveryRequirement).toBe(to);
      expect(stored.status).toBe("in_review");
      expect(stored.executionState).toMatchObject({
        status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
      });
      const [pending] = await db.select().from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interaction.id));
      expect(pending?.status).toBe("pending");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  it.each([
    { from: "record_only", to: "repository_delivery" },
    { from: "repository_delivery", to: "record_only" },
  ] as const)("refuses a final review escalation when classification flips from $from to $to together with an execution policy change", async ({ from, to }) => {
    const fixture = await pendingDelivery({
      deliveryRequirement: from,
      repo: from === "repository_delivery",
    });
    const interaction = await seedEscalation(fixture);
    const initial = await fixture.read();
    const initialPolicy = initial.executionPolicy as { stages: Array<Record<string, unknown>> };
    let raced = false;
    const transact = db.transaction.bind(db);
    const transactionSpy = vi.spyOn(db, "transaction").mockImplementation((async (...args) => {
      // Same as raceAtDecisionTransaction: skip upstream's per-row activity transactions.
      if (!raced && !(new Error().stack?.includes("persistActivity") ?? false)) {
        raced = true;
        // The appended stage is incomplete, so the ladder no longer reads as terminally approved under
        // the locked policy and the locked preflight would otherwise skip its binding check entirely.
        await db.update(issues).set({
          deliveryRequirement: to,
          executionPolicy: {
            ...initialPolicy,
            stages: [
              ...initialPolicy.stages,
              { id: randomUUID(), type: "approval", participants: [{ type: "user", userId: "board-user" }] },
            ],
          },
        }).where(eq(issues.id, fixture.issue.id));
      }
      return transact(...args);
    }) as typeof db.transaction);

    try {
      const response = await request(createApp(db, boardActor(fixture.company)))
        .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`)
        .send({});

      expect(raced).toBe(true);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({
        code: "approval_final_delivery_preflight_stale",
        reason: expect.stringContaining("delivery classification changed"),
      });
      const stored = await fixture.read();
      expect(stored.deliveryRequirement).toBe(to);
      expect(stored.status).toBe("in_review");
      expect(stored.executionState).toEqual(initial.executionState);
      const [pending] = await db.select().from(issueThreadInteractions)
        .where(eq(issueThreadInteractions.id, interaction.id));
      expect(pending?.status).toBe("pending");
      expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
      expect(fixture.writes).toEqual([]);
      expect(fixture.armCalls).toEqual([]);
    } finally {
      transactionSpy.mockRestore();
    }
  });

  async function withIssueTrigger(name: string, when: string, body: string, run: () => Promise<void>) {
    await db.execute(sql.raw(`create or replace function ${name}() returns trigger language plpgsql as $$ begin ${body} end $$`));
    await db.execute(sql.raw(`create trigger ${name} before update on issues for each row when (${when}) execute function ${name}()`));
    try {
      await run();
    } finally {
      await db.execute(sql.raw(`drop trigger if exists ${name} on issues`));
      await db.execute(sql.raw(`drop function if exists ${name}()`));
    }
  }

  async function holdAgentRun(fixture: Awaited<ReturnType<typeof pendingDelivery>>) {
    const agentId = (await fixture.read()).createdByAgentId!;
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: fixture.company.id, agentId, status: "running",
      contextSnapshot: { issueId: fixture.issue.id },
    }).returning();
    await db.update(issues).set({
      assigneeAgentId: agentId, assigneeUserId: null, executionRunId: run!.id, executionLockedAt: new Date(),
    }).where(eq(issues.id, fixture.issue.id));
    return run!;
  }

  async function staleRunFinalReview(fixture: Awaited<ReturnType<typeof pendingDelivery>>) {
    const authorId = (await fixture.read()).createdByAgentId!;
    const other = await seedAgent(db, fixture.company.id);
    // SUP-28683: the seated reviewer is a separate agent from the delivery
    // author (the card's creator and return assignee); the author may no
    // longer record the approving verdict on its own delivery.
    const reviewer = other;
    const [actorRun, staleCheckout, staleExecution] = await db.insert(heartbeatRuns).values([
      { companyId: fixture.company.id, agentId: reviewer.id, status: "running", contextSnapshot: { issueId: fixture.issue.id } },
      { companyId: fixture.company.id, agentId: authorId, status: "succeeded", contextSnapshot: { issueId: fixture.issue.id }, startedAt: new Date(), finishedAt: new Date() },
      { companyId: fixture.company.id, agentId: authorId, status: "succeeded", contextSnapshot: { issueId: fixture.issue.id }, startedAt: new Date(), finishedAt: new Date() },
    ]).returning();
    const initial = await fixture.read();
    await db.update(issues).set({
      status: "in_progress", assigneeAgentId: reviewer.id, assigneeUserId: null,
      checkoutRunId: staleCheckout!.id, executionRunId: staleExecution!.id,
      executionPolicy: {
        mode: "normal", commentRequired: true, returnAssigneeAgentId: authorId,
        stages: [{ id: fixture.stageId, type: "review", approvalsNeeded: 1,
          participants: [{ type: "agent", agentId: reviewer.id, userId: null }] }],
      },
      executionState: {
        ...initial.executionState,
        currentParticipant: { type: "agent", agentId: reviewer.id, userId: null },
        returnAssignee: { type: "agent", agentId: authorId, userId: null },
      },
    }).where(eq(issues.id, fixture.issue.id));
    // SUP-21902: recorded delivery merge commit for the Tier 2 origin guard.
    await db.insert(issueWorkProducts).values({
      companyId: fixture.company.id, issueId: fixture.issue.id, type: "pull_request", provider: "github",
      externalId: "TEA-Core/paperclip#404", title: "PR #404 TEA-Core/paperclip",
      url: "https://github.com/TEA-Core/paperclip/pull/404", status: "merged",
      reviewState: "none", isPrimary: true, healthStatus: "unknown",
      metadata: { prNumber: 404, repository: "TEA-Core/paperclip", mergedAt: "2026-08-29T00:11:06Z", mergeCommitSha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19" },
    });
    return {
      app: createApp(db, agentActor(fixture.company, reviewer, actorRun!.id)),
      actorRun: actorRun!,
      comment: "Looks good.\n\nkind: review\ndecision: approved\n\nClosed at Tier 2 (live): probe `curl -sf https://tea-core.example/healthz` head 7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19 post-merge: the stage participant re-ran the close against the armed card and the delivery ref is unchanged.",
    };
  }

  const reassignToBoardUser = { assigneeAgentId: null, assigneeUserId: "board-user" };

  it("approves a final PATCH whose own run cancellation bumps updatedAt", async () => {
    const fixture = await pendingDelivery();
    const run = await holdAgentRun(fixture);
    const response = await fixture.approve(reassignToBoardUser);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionRunId).toBeNull();
    const [cancelled] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(cancelled?.status).toBe("cancelled");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([expect.objectContaining({ outcome: "approved" })]);
    expect(fixture.writes).toHaveLength(1);
  });

  it("approves a final PATCH after returning an idle agent assignment", async () => {
    const fixture = await pendingDelivery();
    const agentId = (await fixture.read()).createdByAgentId!;
    await db.update(issues).set({ assigneeAgentId: agentId, assigneeUserId: null })
      .where(eq(issues.id, fixture.issue.id));
    const response = await fixture.approve(reassignToBoardUser);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await fixture.read()).status).toBe("done");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([expect.objectContaining({ outcome: "approved" })]);
    expect(fixture.writes).toHaveLength(1);
  });

  it("approves a final PATCH after its own stale checkout adoption without a recovery action", async () => {
    const fixture = await pendingDelivery();
    const { app, comment } = await staleRunFinalReview(fixture);
    const response = await request(app).patch(`/api/issues/${fixture.issue.id}`)
      .send({ status: "done", comment });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      lastDecisionOutcome: "approved", completedStageIds: [fixture.stageId],
    });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([
      expect.objectContaining({ outcome: "approved", stageId: fixture.stageId }),
    ]);
  });

  it("refuses an outside timestamp change after its own stale checkout adoption", async () => {
    const fixture = await pendingDelivery({ holdPull: true, mergeArmingEnabled: true });
    const { app, comment, actorRun } = await staleRunFinalReview(fixture);
    const receipts = await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    const pending = request(app).patch(`/api/issues/${fixture.issue.id}`)
      .send({ status: "done", comment }).then((response) => response);
    let response: request.Response;
    try {
      await fixture.pullReached;
      expect((await fixture.read()).checkoutRunId).toBe(actorRun.id);
      await db.update(issues).set({ updatedAt: new Date(Date.now() + 60_000) })
        .where(eq(issues.id, fixture.issue.id));
      fixture.releasePull();
      response = await pending;
    } finally {
      fixture.releasePull();
    }
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "approval_final_delivery_preflight_stale" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_progress");
    expect(stored.executionState).toMatchObject({
      status: "pending", completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
    });
    expect(stored.executionState?.approvalStatus).toBeUndefined();
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(await db.select().from(issueDeliveryReceipts)
      .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id))).toEqual(receipts);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  async function recaseAgentSeat(fixture: Awaited<ReturnType<typeof pendingDelivery>>, change: { seat?: boolean; policyAgentId?: (agentId: string) => string }) {
    const row = await fixture.read();
    const policy = structuredClone(row.executionPolicy) as { stages: Array<{ participants: Array<{ agentId?: string }> }> };
    const state = structuredClone(row.executionState) as { currentParticipant: { agentId: string } };
    const participant = policy.stages[0]!.participants[0]!;
    const original = participant.agentId!;
    if (change.policyAgentId) participant.agentId = change.policyAgentId(original);
    if (change.seat) state.currentParticipant.agentId = state.currentParticipant.agentId.toUpperCase();
    expect(change.seat ? state.currentParticipant.agentId : participant.agentId).not.toBe(original);
    await db.update(issues).set({ executionPolicy: policy, executionState: state }).where(eq(issues.id, fixture.issue.id));
  }

  it("approves a final PATCH when only the letter case of the seated agent id and the policy participant agent id changes after the external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true });
    const { app, comment } = await staleRunFinalReview(fixture);
    const pending = request(app).patch(`/api/issues/${fixture.issue.id}`)
      .send({ status: "done", comment }).then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, pending, () =>
      recaseAgentSeat(fixture, { seat: true, policyAgentId: (agentId) => agentId.toUpperCase() }));

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({ lastDecisionOutcome: "approved", completedStageIds: [fixture.stageId] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([
      expect.objectContaining({ outcome: "approved", stageId: fixture.stageId }),
    ]);
  });

  it("approves a final PATCH when only the letter case of a policy participant agent id changes between the external preflight and the lock", async () => {
    const fixture = await pendingDelivery({ holdPull: true });
    const authorId = (await fixture.read()).createdByAgentId!;
    const seated = await fixture.read();
    const seededPolicy = structuredClone(seated.executionPolicy) as { stages: Array<{ participants: Array<Record<string, unknown>> }> };
    seededPolicy.stages[0]!.participants.push({ type: "agent", agentId: authorId, userId: null });
    await db.update(issues).set({ executionPolicy: seededPolicy }).where(eq(issues.id, fixture.issue.id));
    const approval = fixture.approve().then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      const row = await fixture.read();
      const policy = structuredClone(row.executionPolicy) as { stages: Array<{ participants: Array<{ type: string; agentId?: string }> }> };
      const agent = policy.stages[0]!.participants.find((participant) => participant.type === "agent")!;
      expect(agent.agentId).toBe(authorId);
      agent.agentId = authorId.toUpperCase();
      expect(agent.agentId).not.toBe(authorId);
      await db.update(issues).set({ executionPolicy: policy }).where(eq(issues.id, fixture.issue.id));
    });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect((await fixture.read()).status).toBe("done");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([expect.objectContaining({ outcome: "approved" })]);
  });

  it("refuses a final PATCH when the policy participant changes to a different agent after the external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true });
    const { app, comment } = await staleRunFinalReview(fixture);
    const other = await seedAgent(db, fixture.company.id);
    const pending = request(app).patch(`/api/issues/${fixture.issue.id}`)
      .send({ status: "done", comment }).then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, pending, () =>
      recaseAgentSeat(fixture, { policyAgentId: () => other.id }));

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "review_stall_policy_changed" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_progress");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
  });

  it("refuses a final PATCH when only the letter case of a policy participant user id changes after the external preflight", async () => {
    const fixture = await pendingDelivery({ holdPull: true });
    const approval = fixture.approve().then((response) => response);
    const response = await raceAtDecisionTransaction(fixture, approval, async () => {
      const row = await fixture.read();
      const policy = structuredClone(row.executionPolicy) as { stages: Array<{ participants: Array<{ userId?: string }> }> };
      const participant = policy.stages[0]!.participants[0]!;
      expect(participant.userId).toBe("board-user");
      participant.userId = "BOARD-USER";
      await db.update(issues).set({ executionPolicy: policy }).where(eq(issues.id, fixture.issue.id));
    });

    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.details).toMatchObject({ code: "review_stall_policy_changed" });
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it.each([
    ["title", "NEW.title := 'Renamed while the run was cancelled';"],
    ["execution policy", `NEW.execution_policy := NEW.execution_policy || '{"commentRequired": true}'::jsonb;`],
    ["execution state", `NEW.execution_state := NEW.execution_state || '{"lastDecisionOutcome": "changes_requested"}'::jsonb;`],
  ])("approves a final PATCH whose own run release carries a concurrent %s change", async (_label, mutation) => {
    const fixture = await pendingDelivery({ mergeArmingEnabled: true });
    await holdAgentRun(fixture);
    let response!: request.Response;
    await withIssueTrigger(
      "sup20467_concurrent_change",
      "OLD.execution_run_id is not null and NEW.execution_run_id is null",
      `${mutation} return NEW;`,
      async () => { response = await fixture.approve(reassignToBoardUser); },
    );
    // SUP-23801: the reassignment stop is deferred past the commit, so the
    // final PATCH no longer opens a pre-commit cancellation window. The
    // decision commits and the carried change rides the same row write.
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([expect.objectContaining({ outcome: "approved" })]);
    if (_label === "title") {
      expect(stored.title).toBe("Renamed while the run was cancelled");
    } else if (_label === "execution policy") {
      expect((stored.executionPolicy as Record<string, unknown>).commentRequired).toBe(true);
    } else {
      expect((stored.executionState as Record<string, unknown>).lastDecisionOutcome).toBe("changes_requested");
    }
  });

  it("publishes nothing and keeps the escalation pending when the accept transaction fails after the decision", async () => {
    const fixture = await pendingDelivery({ mergeArmingEnabled: true });
    const interaction = await seedEscalation(fixture);
    const events: unknown[] = [];
    const unsubscribe = subscribeCompanyLiveEvents(fixture.company.id, (event) => events.push(event));
    let response!: request.Response;
    try {
      await withIssueTrigger(
        "sup20467_fail_after_decision",
        "OLD.status = 'done' and NEW.status = 'done'",
        "raise exception 'forced failure after the escalation decision';",
        async () => {
          response = await request(createApp(db, boardActor(fixture.company)))
            .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
        },
      );
    } finally {
      unsubscribe();
    }
    expect(response.status).toBe(500);
    const stored = await fixture.read();
    expect(stored.status).toBe("in_review");
    expect(stored.executionState).toMatchObject({ status: "pending", completedStageIds: [], lastDecisionId: null });
    const [pending] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction.id));
    expect(pending?.status).toBe("pending");
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(events.filter((event) => {
      const action = (event as { payload?: { action?: string } }).payload?.action ?? "";
      return !action.startsWith("issue.done_");
    })).toEqual([]);
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it("preserves the reviewed anchor and stamps nothing when an escalation accept races a content push", async () => {
    const fixture = await pendingDelivery();
    const interaction = await seedEscalation(fixture);
    fixture.moveHead();
    const response = await request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
    expect(response.status).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe("done");
    expect(stored.executionState).toMatchObject({
      approvalStatus: {
        approvedHeadSha: fixture.pr.head.sha,
        publishSkipped: expect.objectContaining({ reason: expect.stringContaining("head_moved") }),
      },
    });
    expect(fixture.writes).toEqual([]);
  });

  it("answers an escalation accept from a non-participant without a server error", async () => {
    const fixture = await pendingDelivery({ draft: true });
    const interaction = await seedEscalation(fixture);
    const outsider = { ...boardActor(fixture.company), userId: "other-board-user", isInstanceAdmin: false };
    const response = await request(createApp(db, outsider as Express.Request["actor"]))
      .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
    expect(response.status).toBeLessThan(500);
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  async function recoverFinalReview(fixture: Awaited<ReturnType<typeof pendingDelivery>>) {
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId: fixture.company.id, sourceIssueId: fixture.issue.id, kind: "stranded_assigned_issue",
      status: "active", ownerType: "board", cause: "stranded_assigned_issue", fingerprint: "recovery:final-review",
      nextAction: "Complete the final review.",
    }).returning();
    return request(createApp(db, boardActor(fixture.company)))
      .post(`/api/issues/${fixture.issue.id}/recovery-actions/resolve`)
      .send({ actionId: action!.id, outcome: "restored", sourceIssueStatus: "done", resolutionNote: "Final review approved." });
  }

  it.each(["recovery", "escalation"] as const)("refuses self-approval through %s without changing the workflow", async (door) => {
    const fixture = await pendingDelivery();
    const before = await fixture.read();
    await db.update(issues).set({
      executionState: {
        ...before.executionState,
        deliveryAuthor: { type: "user", userId: "board-user" },
      },
    }).where(eq(issues.id, fixture.issue.id));
    const pending = await fixture.read();
    const interaction = door === "escalation" ? await seedEscalation(fixture) : null;
    const response = interaction
      ? await request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({})
      : await recoverFinalReview(fixture);

    expect(response.status, JSON.stringify(response.body)).toBe(422);
    expect(response.body.details).toMatchObject({ code: "self_approval" });
    expect(await fixture.read()).toEqual(pending);
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    if (interaction) {
      expect(await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, interaction.id)))
        .toEqual([interaction]);
    } else {
      expect(await db.select({ status: issueRecoveryActions.status }).from(issueRecoveryActions)
        .where(eq(issueRecoveryActions.sourceIssueId, fixture.issue.id))).toEqual([{ status: "active" }]);
    }
    expect(fixture.writes).toEqual([]);
    expect(fixture.armCalls).toEqual([]);
  });

  it.each([{ draft: true }, { missing: true }])("refuses a recovery-resolution approval on a refused final delivery: %j", async (options) => {
    const fixture = await pendingDelivery(options);
    const response = await recoverFinalReview(fixture);
    expect(response.status).toBe(409);
    expect(response.body.details ?? response.body).toMatchObject({ code: "approval_final_delivery_preflight" });
    expect((await fixture.read()).status).toBe("in_review");
    expect((await fixture.read()).executionState).toMatchObject({ status: "pending", completedStageIds: [] });
    expect(await db.select().from(issueExecutionDecisions)).toEqual([]);
    expect(fixture.writes).toEqual([]);
  });

  it("stamps the certified head when a recovery resolution approves a ready final delivery", async () => {
    const fixture = await pendingDelivery();
    const response = await recoverFinalReview(fixture);
    expect(response.status).toBe(200);
    expect((await fixture.read()).status).toBe("done");
    expect(fixture.writes).toEqual([{
      url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
      body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
    }]);
  });

  it("preserves the reviewed anchor and refuses a content push after preflight", async () => {
    const fixture = await pendingDelivery();
    fixture.moveHead();
    expect((await fixture.approve()).status).toBe(200);
    expect((await fixture.read()).executionState).toMatchObject({
      approvalStatus: {
        approvedHeadSha: fixture.pr.head.sha,
        publishSkipped: expect.objectContaining({ reason: expect.stringContaining("head_moved") }),
      },
    });
    expect(fixture.writes).toEqual([]);
  });

  it.each([{ mid: true, draft: true }, { repo: false }])("keeps lawful earlier-stage and non-repo approvals: %j", async (options) => {
    const fixture = await pendingDelivery(options);
    expect((await fixture.approve()).status).toBe(200);
    const stored = await fixture.read();
    expect(stored.status).toBe(options.mid ? "in_review" : "done");
    expect(stored.executionState).toMatchObject({ completedStageIds: [fixture.stageId], lastDecisionOutcome: "approved" });
    expect(fixture.writes).toEqual([]);
  });

  it("publishes a terminal board verdict for an uncached ready owner PR", async () => {
    const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
    process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
    try {
      const fixture = await pendingDelivery({ unmentioned: true });
      const response = await request(createApp(db, boardActor(fixture.company)))
        .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
        .send({ decision: "approved", comment: "Independent final approval.", displacementReason: "Board decides the final stage for the pending reviewer." });
      expect(response.status).toBe(200);
      expect((await fixture.read()).executionState).toMatchObject({
        lastDecisionOutcome: "approved",
        approvalStatus: { approvedHeadSha: fixture.pr.head.sha, publishedHeadSha: fixture.pr.head.sha },
      });
      expect(fixture.writes).toEqual([{
        url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
        body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
      }]);
    } finally {
      if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
    }
  });

  describe("SUP-24085: an ADR-072 close ladder refuses on its delivery verdict only when the approval completes the card", () => {
    const stageDoors = ["PATCH", "comment", "board"] as const;
    const allDoors = [...stageDoors, "escalation", "recovery"] as const;
    type Door = (typeof allDoors)[number];
    type Fixture = Awaited<ReturnType<typeof pendingDelivery>>;
    const accepted: Record<Door, number> = { PATCH: 200, comment: 201, board: 200, escalation: 200, recovery: 200 };

    async function approveAtDoor(fixture: Fixture, door: Door): Promise<request.Response> {
      const app = createApp(db, boardActor(fixture.company));
      if (door === "PATCH") return fixture.approve();
      if (door === "comment") {
        return request(app).post(`/api/issues/${fixture.issue.id}/comments`)
          .send({ body: "## Review: APPROVED\n\nIndependent stage review." });
      }
      if (door === "escalation") {
        const interaction = await seedEscalation(fixture);
        return request(app).post(`/api/issues/${fixture.issue.id}/interactions/${interaction.id}/accept`).send({});
      }
      if (door === "recovery") return recoverFinalReview(fixture);
      return boardDecision(fixture, "approved");
    }

    async function boardDecision(fixture: Fixture, decision: "approved" | "changes_requested") {
      const previous = process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
      process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = "true";
      try {
        return await request(createApp(db, boardActor(fixture.company)))
          .post(`/api/issues/${fixture.issue.id}/execution-stage/board-decision`)
          .send({ decision, comment: "Independent stage decision.", displacementReason: "Board decides the stage for the pending reviewer." });
      } finally {
        if (previous === undefined) delete process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE;
        else process.env.PAPERCLIP_BOARD_STAGE_OVERRIDE = previous;
      }
    }

    async function decisionsOf(fixture: Fixture) {
      return db.select({ stageId: issueExecutionDecisions.stageId, outcome: issueExecutionDecisions.outcome })
        .from(issueExecutionDecisions).where(eq(issueExecutionDecisions.issueId, fixture.issue.id));
    }

    async function receiptsOf(fixture: Fixture) {
      return db.select({ id: issueDeliveryReceipts.id, state: issueDeliveryReceipts.state, headSha: issueDeliveryReceipts.headSha })
        .from(issueDeliveryReceipts).where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
    }

    function approvalStatusOf(stored: { executionState: unknown }) {
      return ((stored.executionState ?? {}) as { approvalStatus?: Record<string, unknown> }).approvalStatus ?? {};
    }

    async function expectAdvanced(fixture: Fixture, response: request.Response, door: Door, from: number) {
      expect(response.status, JSON.stringify(response.body)).toBe(accepted[door]);
      const stored = await fixture.read();
      expect(stored.status).toBe("in_review");
      expect(stored.executionState).toMatchObject({
        status: "pending",
        currentStageId: fixture.stageIds[from + 1],
        completedStageIds: fixture.stageIds.slice(0, from + 1),
        lastDecisionOutcome: "approved",
      });
      const approvedStageIds = (await decisionsOf(fixture)).filter((row) => row.outcome === "approved").map((row) => row.stageId);
      expect(approvedStageIds.sort()).toEqual(fixture.stageIds.slice(0, from + 1).sort());
      return stored;
    }

    async function expectRefusedUnchanged(
      fixture: Fixture,
      response: request.Response,
      before: typeof issues.$inferSelect,
      code: "approval_final_delivery_preflight" | "approval_final_delivery_preflight_stale",
      reason: string,
    ) {
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details ?? response.body).toMatchObject({ code, reason: expect.stringContaining(reason) });
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect((await decisionsOf(fixture)).filter((row) => row.stageId === before.executionState?.currentStageId)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    }

    // Links a ready owned PR, with its board delivery receipt, the moment the stage
    // decision commits: after the final-delivery preflight, before the post-commit hook.
    function linkReadyPrAfterDecisionCommit(fixture: Fixture) {
      const transact = db.transaction.bind(db);
      let linked = false;
      const spy = vi.spyOn(db, "transaction").mockImplementation((async (...args: Parameters<typeof db.transaction>) => {
        const result = await transact(...args);
        if (!linked && (await fixture.read()).executionState?.lastDecisionOutcome === "approved") {
          linked = true;
          const [object] = await db.insert(externalObjects).values({
            companyId: fixture.company.id, providerKey: "github", objectType: "pull_request",
            externalId: "TEA-Core/paperclip#pull/42", displayKey: "42", displayTitle: fixture.pr.title,
            sanitizedCanonicalUrl: "https://github.com/TEA-Core/paperclip/pull/42",
            canonicalIdentityHash: randomUUID(), data: fixture.pr,
          }).returning();
          await db.insert(externalObjectMentions).values({
            companyId: fixture.company.id, sourceIssueId: fixture.issue.id, sourceKind: "description",
            objectId: object!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
            matchedTextRedacted: "delivery", sanitizedDisplayUrl: object!.sanitizedCanonicalUrl,
            canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
          });
          const [receipt] = await db.insert(issueDeliveryReceipts).values({
            companyId: fixture.company.id, sourceIssueId: fixture.issue.id, provider: "github",
            owner: "tea-core", repo: "paperclip", pullRequestNumber: fixture.pr.number,
            headSha: fixture.pr.head.sha, branchName: fixture.pr.head.ref, sourceDeliveryRecord: { fixture: true },
            recoveryReason: "authorized test publication", authorizedByActorType: "user",
            authorizedByActorId: "board-user", idempotencyKey: `late-${fixture.issue.id}`, state: "ready",
          }).returning();
          await db.insert(issueDeliveryReceiptLinks).values({
            companyId: fixture.company.id, receiptId: receipt!.id, sourceIssueId: fixture.issue.id,
            externalObjectId: object!.id, provider: "github", owner: "tea-core", repo: "paperclip",
            pullRequestNumber: fixture.pr.number, headSha: fixture.pr.head.sha,
          });
        }
        return result;
      }) as typeof db.transaction);
      return { restore: () => spy.mockRestore(), linked: () => linked };
    }

    // Serves the delivery PR's first head read at the fixture head and every later
    // read at a new head, so the preflight's live check sees the head move.
    function moveHeadDuringPreflight(fixture: Fixture) {
      const served = github.getMockImplementation()!;
      let pullReads = 0;
      github.mockImplementation(async (input, init) => {
        if (/\/pulls\/42$/.test(String(input)) && (pullReads += 1) > 1) {
          return Response.json({ ...fixture.pr, head: { ...fixture.pr.head, sha: "b".repeat(40) } });
        }
        return served(input, init);
      });
    }

    // Base refuses each of these with 409 approval_final_delivery_preflight; the
    // approval leaves later stages undecided, so it does not complete the card.
    it.each(stageDoors)("%s: records a stage-1 approve over a card with no own PR and advances to the post_merge stage", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      const approvalStatus = approvalStatusOf(stored);
      expect(approvalStatus.finalDelivery).toBeUndefined();
      expect(approvalStatus.approvedHeadSha).toBeUndefined();
      // No delivery-branch certification: a stage approval is not a closing transition.
      expect(approvalStatus.pendingCandidates).toBeUndefined();
      // The decision certified no head, so the post-commit hook stamps nothing.
      expect(approvalStatus.publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified"), headSha: null });
      expect(fixture.writes).toEqual([]);
    });

    it.each(stageDoors)("%s: never stamps a PR linked between a no-pr preflight and the post-commit hook", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, mergeArmingEnabled: true });
      const late = linkReadyPrAfterDecisionCommit(fixture);
      let response: request.Response;
      try {
        response = await approveAtDoor(fixture, door);
      } finally {
        late.restore();
      }
      expect(late.linked()).toBe(true);
      const stored = await expectAdvanced(fixture, response, door, 0);
      expect(fixture.writes).toEqual([]);
      expect(fixture.armCalls).toEqual([]);
      expect((await receiptsOf(fixture)).map((receipt) => receipt.state)).toEqual(["ready"]);
      const approvalStatus = approvalStatusOf(stored);
      expect(approvalStatus.approvedHeadSha).toBeUndefined();
      expect(approvalStatus.publishedHeadSha).toBeUndefined();
      expect(approvalStatus.publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified"), headSha: null });
    });

    // Unchanged from base: the escalation door already projects card completion
    // (approvingCurrentStageCompletesLadder) and runs no preflight mid-ladder.
    it("escalation: records a stage-1 accept over a card with no own PR and advances to the post_merge stage", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, "escalation"), "escalation", 0);
      expect(approvalStatusOf(stored).finalDelivery).toBeUndefined();
      expect(fixture.writes).toEqual([]);
    });

    // Unchanged from base: the hook's head_uncertified skip belongs to the decision
    // that wrote the tag; a later decision stamps its live head as before.
    it("escalation: an uncertified tag left by an earlier decision does not block the stage-1 stamp", async () => {
      const fixture = await pendingDelivery({ adr072: true });
      const seeded = await fixture.read();
      await db.update(issues).set({
        executionState: {
          ...(seeded.executionState as Record<string, unknown>),
          approvalStatus: {
            finalDeliveryUncertified: { decisionId: randomUUID(), reason: "no-pr: no open linked PR resolvable at decision time" },
          },
        } as typeof seeded.executionState,
      }).where(eq(issues.id, fixture.issue.id));
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, "escalation"), "escalation", 0);
      expect(approvalStatusOf(stored)).toMatchObject({ approvedHeadSha: fixture.pr.head.sha, publishedHeadSha: fixture.pr.head.sha });
      expect(fixture.writes).toEqual([{
        url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
        body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
      }]);
    });

    // Unchanged from base: a recovery restore to `done` mid-ladder is a close, and
    // done-guard mechanism C refuses it before any delivery verdict.
    it("recovery: refuses a stage-1 restore to done on the unsatisfied ladder before any delivery verdict", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      const before = await fixture.read();
      const response = await approveAtDoor(fixture, "recovery");
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details ?? response.body).toMatchObject({ mechanism: "C" });
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect(await decisionsOf(fixture)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });

    it.each(stageDoors)("%s: records a stage-2 (post_merge) approve over a card with no own PR and advances to the final stage", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, atStage: 1 });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 1);
      expect(approvalStatusOf(stored).finalDelivery).toBeUndefined();
      expect(fixture.writes).toEqual([]);
    });

    it.each(stageDoors)("%s: still refuses a stage-1 approve over a draft delivery", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, draft: true });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "head_draft");
      expect(fixture.armCalls).toEqual([]);
    });

    // Pinned (SUP-24085): an own PR closed unmerged resolves as `no-pr`, so a
    // stage approval that does not complete the card is admitted and tagged
    // uncertified, exactly like a card with no PR at all. Nothing is stamped.
    // The final approval still refuses (see the closed-unmerged final test).
    it.each(stageDoors)("%s: records a stage-1 approve when the own PR is closed unmerged (pinned no-pr)", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, mentionState: "closed-unmerged" });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      const approvalStatus = approvalStatusOf(stored);
      expect(approvalStatus.finalDelivery).toBeUndefined();
      expect(approvalStatus.approvedHeadSha).toBeUndefined();
      expect(approvalStatus.publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified"), headSha: null });
      expect(fixture.writes).toEqual([]);
      expect((await receiptsOf(fixture)).map((receipt) => receipt.state)).toEqual(["ready"]);
    });

    // SUP-24556 N9: tagging an uncertified decision must keep the card's prior
    // approvalStatus (anchors, candidates, the auto-merge take-back record).
    // Dropping `...prior` in the tag write erases them and passes every
    // committed test, because no committed fixture starts a tagged approve
    // with an existing approvalStatus.
    it.each(stageDoors)("%s: keeps a prior approvalStatus when tagging an uncertified no-pr decision (SUP-24556 N9)", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      const seeded = await fixture.read();
      const priorApprovalStatus = {
        publishedHeadSha: "a".repeat(40),
        approvedHeadSha: "a".repeat(40),
        pendingCandidates: [{
          owner: "TEA-Core",
          repo: "paperclip",
          branch: "some-branch-name",
          headSha: "b".repeat(40),
          certifiedAt: new Date().toISOString(),
          source: "no-pr-branch",
        }],
        // The pending auto-merge take-back record: retryPendingAutoMergeDisarms
        // selects cards on its presence and a release refuses while it is
        // unsettled, so erasing it is consumer-visible, not cosmetic.
        autoMergeDisarm: {
          owner: "TEA-Core",
          repo: "paperclip",
          number: 42,
          nodeId: "sandbox-pr",
          headSha: "a".repeat(40),
          reason: "authority changed",
          since: new Date().toISOString(),
          attempts: 1,
          lastError: null,
          lastAttemptAt: null,
          state: "pending",
        },
      };
      await db.update(issues).set({
        executionState: {
          ...(seeded.executionState as Record<string, unknown>),
          approvalStatus: priorApprovalStatus,
        },
      }).where(eq(issues.id, fixture.issue.id));
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      const approvalStatus = approvalStatusOf(stored);
      expect(approvalStatus.publishedHeadSha).toBe("a".repeat(40));
      expect(approvalStatus.approvedHeadSha).toBe("a".repeat(40));
      expect(approvalStatus.pendingCandidates).toEqual(priorApprovalStatus.pendingCandidates);
      expect(approvalStatus.autoMergeDisarm).toEqual(priorApprovalStatus.autoMergeDisarm);
      expect(approvalStatus.finalDeliveryUncertified).toMatchObject({
        decisionId: (stored.executionState as { lastDecisionId: string }).lastDecisionId,
        reason: expect.stringContaining("no-pr"),
      });
      expect(approvalStatus.publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified"), headSha: null });
      expect(fixture.writes).toEqual([]);
    });

    // SUP-24556 M16: a mid-ladder approve whose ladder is not terminally
    // approved takes no delivery verdict at all — even over a draft delivery.
    // Dropping the `!ladderIsTerminallyApproved` early return runs the
    // preflight there and newly refuses with head_draft, while every committed
    // SUP-24085 test uses a terminal ladder.
    it.each(stageDoors)("%s: admits a mid-ladder approve over a draft delivery without a delivery verdict (SUP-24556 M16)", async (door) => {
      const fixture = await pendingDelivery({ mid: true, draft: true });
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(accepted[door]);
      const stored = await fixture.read();
      expect(stored.executionState).toMatchObject({
        completedStageIds: [fixture.stageId],
        lastDecisionOutcome: "approved",
      });
      expect(fixture.writes).toEqual([]);
    });

    // End to end (RA round-3 T1'): the tag is produced by a real door's
    // preflight, not seeded, then PR #42 is linked with a ready receipt, then
    // the two later writers run. Neither may stamp the head the preflight
    // never certified, and the receipt stays ready. Stamp eligibility ignores
    // the pending post_merge stages, so this card is terminally approved and
    // both writers reach their head_uncertified guard.
    it.each(stageDoors)("%s: end to end, a later-linked ready PR is stamped by neither republish nor a reconciler tick (SUP-24814)", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, mergeArmingEnabled: true });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      const decisionId = stored.executionState?.lastDecisionId;
      expect(decisionId).toEqual(expect.any(String));
      expect(approvalStatusOf(stored).finalDeliveryUncertified).toMatchObject({
        decisionId, reason: expect.stringContaining("no-pr:"),
      });
      expect(fixture.writes).toEqual([]);

      const [object] = await db.insert(externalObjects).values({
        companyId: fixture.company.id, providerKey: "github", objectType: "pull_request",
        externalId: "TEA-Core/paperclip#pull/42", displayKey: "42", displayTitle: fixture.pr.title,
        sanitizedCanonicalUrl: "https://github.com/TEA-Core/paperclip/pull/42",
        canonicalIdentityHash: randomUUID(), data: fixture.pr,
      }).returning();
      await db.insert(externalObjectMentions).values({
        companyId: fixture.company.id, sourceIssueId: fixture.issue.id, sourceKind: "description",
        objectId: object!.id, providerKey: "github", detectorKey: "github_pr", objectType: "pull_request",
        matchedTextRedacted: "delivery", sanitizedDisplayUrl: object!.sanitizedCanonicalUrl,
        canonicalIdentityHash: randomUUID(), canonicalIdentity: {},
      });
      const [receipt] = await db.insert(issueDeliveryReceipts).values({
        companyId: fixture.company.id, sourceIssueId: fixture.issue.id, provider: "github",
        owner: "tea-core", repo: "paperclip", pullRequestNumber: fixture.pr.number,
        headSha: fixture.pr.head.sha, branchName: fixture.pr.head.ref, sourceDeliveryRecord: { fixture: true },
        recoveryReason: "authorized test publication", authorizedByActorType: "user",
        authorizedByActorId: "board-user", idempotencyKey: `e2e-${fixture.issue.id}`, state: "ready",
      }).returning();
      await db.insert(issueDeliveryReceiptLinks).values({
        companyId: fixture.company.id, receiptId: receipt!.id, sourceIssueId: fixture.issue.id,
        externalObjectId: object!.id, provider: "github", owner: "tea-core", repo: "paperclip",
        pullRequestNumber: fixture.pr.number, headSha: fixture.pr.head.sha,
      });

      // Every precondition the republish guard reads, read back before the call.
      const before = await fixture.read();
      expect(before.executionState).toMatchObject({ lastDecisionOutcome: "approved", lastDecisionId: decisionId });
      expect(approvalStatusOf(before).approvedHeadSha).toBeUndefined();
      expect(approvalStatusOf(before).publishedHeadSha).toBeUndefined();
      const readyReceipts = await receiptsOf(fixture);
      expect(readyReceipts).toEqual([{ id: receipt!.id, headSha: fixture.pr.head.sha, state: "ready" }]);

      const res = await request(createApp(db, boardActor(fixture.company)))
        .post(`/api/issues/${fixture.issue.id}/merge-arming/republish`);
      expect(fixture.writes).toEqual([]);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body).toMatchObject({ outcome: "rejected", reason: "head_uncertified" });

      const served = github.getMockImplementation()!;
      github.mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.includes("/issues/42/timeline")) {
          return Response.json([{
            event: "head_ref_force_pushed",
            commit_id: fixture.pr.head.sha,
            created_at: new Date(before.updatedAt.getTime() - 3_600_000).toISOString(),
          }]);
        }
        if (url.endsWith(`/commits/${fixture.pr.head.sha}/status`)) return Response.json({ statuses: [] });
        return served(input, init);
      });

      const summary = await runApprovalStatusReconcilerTick(db);
      expect(fixture.writes).toHaveLength(0);
      expect(summary.republished).toBe(0);
      expect(summary.skipped["head_uncertified"]).toBe(1);
      expect(await receiptsOf(fixture)).toEqual(readyReceipts);
      expect(approvalStatusOf(await fixture.read()).publishedHeadSha).toBeUndefined();
    });

    it.each(stageDoors)("%s: still refuses the final-stage approve when the own PR is closed unmerged", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, mentionState: "closed-unmerged", atStage: 2 });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
    });

    it.each(stageDoors)("%s: still refuses a stage-1 approve whose delivery head moves during the preflight and keeps its ready receipt", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, mergeArmingEnabled: true });
      moveHeadDuringPreflight(fixture);
      const receiptsBefore = await receiptsOf(fixture);
      expect(receiptsBefore.map((receipt) => receipt.state)).toEqual(["ready"]);
      const before = await fixture.read();
      const response = await approveAtDoor(fixture, door);
      // A non-certifying approve must not re-resolve the moved head and invalidate the ready receipt.
      expect(await receiptsOf(fixture)).toEqual(receiptsBefore);
      await expectRefusedUnchanged(fixture, response, before, "approval_final_delivery_preflight", "head_moved");
      expect(fixture.armCalls).toEqual([]);
    });

    it.each(["PATCH", "board"] as const)("%s: records a stage-1 approve when a later stage's latest decision is changes_requested", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      await seedDecision(db, {
        companyId: fixture.company.id, issueId: fixture.issue.id, stageId: fixture.stageIds[1]!, stageType: "review",
        actorUserId: "board-user", outcome: "changes_requested", body: "Earlier cycle: changes requested.",
        createdAt: new Date(Date.now() - 60_000),
      });
      await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      expect(fixture.writes).toEqual([]);
    });

    // Unchanged from base: the final approve completes the card and keeps the probe and its refusal.
    it.each(stageDoors)("%s: still refuses the final-stage approve over a card with no own PR", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, atStage: 2 });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
    });

    it.each(stageDoors)("%s: still refuses the final-stage approve over a draft delivery", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, draft: true, atStage: 2 });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "head_draft");
    });

    it.each(["open", "merged during preflight", "attachment exception"] as const)("certifies only an open forked child contribution without carrier publication (%s)", async (scenario) => {
      const mergeDuringPreflight = scenario === "merged during preflight";
      const fixture = await pendingDelivery({ adr072: true, atStage: 2, mergeArmingEnabled: true, missing: true });
      const child = await fixture.read();
      const ownerId = randomUUID();
      const carrierBranch = `${fixture.company.issuePrefix}-2-carrier`;
      await db.insert(issues).values({
        id: ownerId, companyId: fixture.company.id, projectId: child.projectId,
        identifier: `${fixture.company.issuePrefix}-2`, issueNumber: 2, title: "Carrier owner", status: "in_progress", priority: "medium",
      });
      const [workspace] = await db.insert(executionWorkspaces).values({
        companyId: fixture.company.id, projectId: child.projectId!, sourceIssueId: ownerId,
        mode: "isolated_workspace", strategyType: "git_worktree", name: carrierBranch, status: "active",
        cwd: "/tmp/as02-no-local-repo", repoUrl: "https://github.com/TEA-Core/paperclip", baseRef: "main", branchName: carrierBranch,
      }).returning();
      await db.update(issues).set({ executionWorkspaceId: workspace!.id }).where(eq(issues.id, ownerId));
      await db.update(issues).set({
        parentId: ownerId,
        executionState: { ...child.executionState, childCarrierClaim: { prNumber: 42, prUrl: "https://github.com/TEA-Core/paperclip/pull/42", headSha: fixture.pr.head.sha } },
      }).where(eq(issues.id, child.id));
      fixture.pr.head.ref = carrierBranch;
      const before = await fixture.read();
      const originalEnumeration = childCarrierCommits.enumerate;
      const transport = github.getMockImplementation()!;
      github.mockImplementation(async (input, init) => {
        if (mergeDuringPreflight && String(input).includes("/compare/")) {
          return Response.json({ status: "identical", ahead_by: 0, behind_by: 0 });
        }
        return transport(input, init);
      });
      const attachmentFault = scenario === "attachment exception"
        ? vi.spyOn(childCarrierAttribution, "recordChildCarrierDecision")
          .mockRejectedValueOnce(new Error("Injected post-commit attachment failure"))
        : null;
      try {
        childCarrierCommits.enumerate = async () => {
          if (mergeDuringPreflight) Object.assign(fixture.pr, {
            state: "closed", merged: true, merge_commit_sha: "7d3f9c1e0a25b864d7f2c9e6a18b40c3d5e72f19", base: { ref: "main" },
          });
          return { ok: true, shas: ["c".repeat(40)] };
        };
        const response = await fixture.approve();
        if (mergeDuringPreflight) {
          await expectRefusedUnchanged(fixture, response, before, "approval_final_delivery_preflight", "head_not_open");
        } else {
          expect(response.status, JSON.stringify(response.body)).toBe(200);
          const stored = await fixture.read();
          const [proof] = await db.select().from(issueChildCarrierAttributions).where(eq(issueChildCarrierAttributions.childIssueId, child.id));
          expect(stored.status).toBe("done");
          expect(stored.executionWorkspaceId).toBe(child.executionWorkspaceId);
          expect(approvalStatusOf(stored).finalDelivery).toMatchObject({
            decisionId: stored.executionState?.lastDecisionId, headSha: fixture.pr.head.sha,
            childCarrierProof: {
              attributionId: proof!.id, ancestorIssueId: ownerId, branchName: carrierBranch, commitShas: ["c".repeat(40)],
            },
          });
          const block = await carrierOwnerChildAttributionBlock(db, fixture.company.id, ownerId, {
            owner: "TEA-Core", repo: "paperclip", number: 42, headSha: fixture.pr.head.sha, headRef: carrierBranch,
          });
          if (scenario === "attachment exception") {
            expect(proof?.childDecisionId).toBeNull();
            expect(block).toContain("child-carrier-owner-gate");
          } else {
            expect(proof?.childDecisionId).toBe(stored.executionState?.lastDecisionId);
            expect(block).toBeNull();
          }
        }
        expect(fixture.writes).toEqual([]);
        expect(fixture.armCalls).toEqual([]);
      } finally {
        attachmentFault?.mockRestore();
        childCarrierCommits.enumerate = originalEnumeration;
      }
    });

    it.each(stageDoors)("%s: certifies and stamps the exact delivery head on the final-stage approve", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, atStage: 2 });
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(accepted[door]);
      const stored = await fixture.read();
      expect(stored.status).toBe(door === "board" ? "in_progress" : "done");
      expect(stored.executionState).toMatchObject({ completedStageIds: fixture.stageIds, lastDecisionOutcome: "approved" });
      expect(approvalStatusOf(stored).finalDelivery).toMatchObject({
        owner: "TEA-Core", repo: "paperclip", number: fixture.pr.number, headSha: fixture.pr.head.sha,
        decisionId: (stored.executionState as Record<string, unknown>).lastDecisionId,
      });
      expect(fixture.writes).toEqual([{
        url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${fixture.pr.head.sha}`,
        body: expect.objectContaining({ state: "success", context: "paperclip/approved" }),
      }]);
    });

    // SUP-24233 (captain decision, option C): after the merge the delivery branch
    // is deleted (the ref read answers 404). The card's merged delivery is
    // recorded in the database: the pr-delivery merge record of PR 42 and the
    // board's consumed delivery receipt at the fixture head. That recorded head is the
    // proof the post-merge ladder closes on; no GitHub read stands in for it.
    async function recordMergeAndDeleteBranch(
      fixture: Fixture,
      metadataHeadSha?: string,
      receiptState: "consumed" | "ready" = "consumed",
    ) {
      await db.update(issueDeliveryReceipts)
        .set(receiptState === "consumed" ? { state: "consumed", consumedAt: new Date() } : { state: receiptState })
        .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
      const [product] = await db.insert(issueWorkProducts).values({
        companyId: fixture.company.id, issueId: fixture.issue.id, type: "pull_request", provider: "github",
        externalId: "TEA-Core/paperclip#42", title: "PR #42 TEA-Core/paperclip",
        url: "https://github.com/TEA-Core/paperclip/pull/42", status: "merged", reviewState: "none",
        isPrimary: true, healthStatus: "unknown",
        metadata: {
          prNumber: 42, repository: "TEA-Core/paperclip", mergedAt: "2026-11-30T12:00:00Z",
          ...(metadataHeadSha ? { headSha: metadataHeadSha } : {}),
        },
      }).returning();
      for (const status of ["ready_for_review", "merged"]) {
        await db.insert(activityLog).values({
          companyId: fixture.company.id, actorType: "system", actorId: "pr-delivery",
          action: status === "merged" ? "issue.work_product_updated" : "issue.work_product_created",
          entityType: "issue", entityId: fixture.issue.id,
          details: { workProductId: product!.id, type: "pull_request", status },
        });
      }
      const served = github.getMockImplementation()!;
      github.mockImplementation(async (input, init) =>
        String(input).includes("/git/ref/") ? new Response("{}", { status: 404 }) : served(input, init));
    }

    it.each(["PATCH", "comment"] as const)("%s: closes a post-merge ladder on the recorded merge head when the delivery branch is deleted", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, atStage: 2, mentionState: "merged" });
      await recordMergeAndDeleteBranch(fixture);
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(accepted[door]);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      expect(stored.executionState).toMatchObject({ completedStageIds: fixture.stageIds, lastDecisionOutcome: "approved" });
    });

    it.each(["PATCH", "comment"] as const)("%s: refuses that close when one relied-on approval names another head", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, atStage: 2, mentionState: "merged" });
      await recordMergeAndDeleteBranch(fixture);
      await db.update(issueExecutionDecisions).set({ deliveredHeadSha: "b".repeat(40) })
        .where(eq(issueExecutionDecisions.stageId, fixture.stageIds[1]!));
      const before = await fixture.read();
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toEqual({
        code: "durable_approval_head_mismatch",
        closingHeadSha: "a".repeat(40),
        unboundStages: [{ stageId: fixture.stageIds[1], deliveredHeadSha: "b".repeat(40) }],
      });
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect((await decisionsOf(fixture)).filter((row) => row.stageId === fixture.stageIds[2])).toEqual([]);
    });

    // A ready receipt records the head the pull request was open at when the
    // board recovered it; nothing ties it to the head that merged.
    it.each(["PATCH", "comment"] as const)("%s: refuses that close when a ready receipt is the only recorded head", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, atStage: 2, mentionState: "merged" });
      await recordMergeAndDeleteBranch(fixture, undefined, "ready");
      const before = await fixture.read();
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({ code: "durable_approval_head_unproven" });
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect((await decisionsOf(fixture)).filter((row) => row.stageId === fixture.stageIds[2])).toEqual([]);
    });

    // The merged pull request's own metadata head is the head it was posted at,
    // not the head it merged at, so it never proves the closing head.
    it.each(["PATCH", "comment"] as const)("%s: refuses that close when the merge record's metadata head is the only recorded head", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, atStage: 2, mentionState: "merged" });
      await recordMergeAndDeleteBranch(fixture, "a".repeat(40));
      await db.update(issueDeliveryReceipts).set({ state: "invalidated", invalidatedAt: new Date() })
        .where(eq(issueDeliveryReceipts.sourceIssueId, fixture.issue.id));
      const before = await fixture.read();
      const response = await approveAtDoor(fixture, door);
      expect(response.status, JSON.stringify(response.body)).toBe(409);
      expect(response.body.details).toMatchObject({ code: "durable_approval_head_unproven" });
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect((await decisionsOf(fixture)).filter((row) => row.stageId === fixture.stageIds[2])).toEqual([]);
    });

    it("certifies the no-pr delivery branch head on a closing final-stage approve with an accepted override", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, atStage: 2 });
      const response = await fixture.approve({
        doneTransitionOverride: {
          disposition: "merged-elsewhere",
          reason: "Deliverable merged elsewhere; this card has no deliverable head of its own.",
        },
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      expect(approvalStatusOf(stored).pendingCandidates).toEqual([
        expect.objectContaining({ source: "no-pr-branch", headSha: fixture.pr.head.sha }),
      ]);
      expect(fixture.writes).toEqual([]);
    });

    // SUP-24825: a merged PR in another repository is a citation, not this card's
    // delivery. It leaves the verdict `no-pr`, so a stage approval that does not
    // complete the card is admitted uncertified, as if the citation were absent.
    it.each(stageDoors)("%s: records a stage-1 approve over a card whose only merged mention is in another repository", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, foreignMergedMention: true, mergeArmingEnabled: true });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      const approvalStatus = approvalStatusOf(stored);
      expect(approvalStatus.finalDelivery).toBeUndefined();
      expect(approvalStatus.approvedHeadSha).toBeUndefined();
      expect(approvalStatus.publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified"), headSha: null });
      // The foreign PR gets no merge-containment probe and no status write.
      expect(fixture.foreignCompareReads).toEqual([]);
      expect(fixture.writes).toEqual([]);
      expect(fixture.armCalls).toEqual([]);
    });

    it("records the same stage-1 PATCH approve without consulting a merged-elsewhere override", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, foreignMergedMention: true });
      const response = await fixture.approve({
        doneTransitionOverride: { disposition: "merged-elsewhere", reason: "Deliverable merged in another repository." },
      });
      const stored = await expectAdvanced(fixture, response, "PATCH", 0);
      expect(approvalStatusOf(stored).publishSkipped).toMatchObject({ reason: expect.stringContaining("head_uncertified") });
      // A stage approval that leaves a later stage pending is not a close: the
      // done-transition guard never runs, so no override is accepted or audited.
      const actions = (await db.select({ action: activityLog.action }).from(activityLog)
        .where(eq(activityLog.entityId, fixture.issue.id))).map((row) => row.action);
      expect(actions).not.toContain("issue.done_transition_override");
      expect(fixture.writes).toEqual([]);
    });

    it.each(stageDoors)("%s: still refuses the final-stage approve whose only merged mention is in another repository", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, foreignMergedMention: true, atStage: 2 });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
    });

    it("closes the final-stage approve over a foreign merged mention only with an accepted merged-elsewhere override", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, foreignMergedMention: true, atStage: 2 });
      const response = await fixture.approve({
        doneTransitionOverride: { disposition: "merged-elsewhere", reason: "Deliverable merged in another repository." },
      });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      const stored = await fixture.read();
      expect(stored.status).toBe("done");
      expect(stored.executionState).toMatchObject({ completedStageIds: fixture.stageIds, lastDecisionOutcome: "approved" });
      expect(approvalStatusOf(stored).finalDelivery).toBeUndefined();
      const actions = (await db.select({ action: activityLog.action }).from(activityLog)
        .where(eq(activityLog.entityId, fixture.issue.id))).map((row) => row.action);
      expect(actions).toContain("issue.done_transition_override");
      expect(fixture.writes).toEqual([]);
    });

    // The citation rule is repository-scoped: a merged carrier in the card's own
    // repository on another branch still fails ownership and refuses mid-ladder.
    it("still refuses a stage-1 approve whose merged mention is in the card's repository on another branch", async () => {
      const fixture = await pendingDelivery({ adr072: true, mentionState: "merged" });
      const served = github.getMockImplementation()!;
      github.mockImplementation(async (input, init) => {
        if (/\/pulls\/42$/.test(String(input))) {
          return Response.json({ ...fixture.pr, head: { ...fixture.pr.head, ref: "SUP-99-other-branch" } });
        }
        return served(input, init);
      });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await fixture.approve(), before, "approval_final_delivery_preflight", "not_delivered");
    });

    it.each(["completed", "skipped"] as const)("still refuses a stage-1 approve that completes the card because later stages are %s", async (laterStages) => {
      for (const door of stageDoors) {
        const fixture = await pendingDelivery({ adr072: true, missing: true, laterStages });
        const before = await fixture.read();
        await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
      }
    });

    it.each(stageDoors)("%s: still refuses a stage-1 approve that re-pends a later stage recorded skipped but not completed", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, laterStages: "skipped-only" });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
    });

    // A final approve that closes the ladder while an earlier post_merge stage is
    // missing from completedStageIds (its approved decision row survives) completes
    // the card: the gate reads the pending pointer, not every policy stage, so it
    // keeps the base refusal.
    it.each(stageDoors)("%s: still refuses a final-stage approve whose earlier post_merge stage is missing from the projection", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, atStage: 2, projectionGap: true });
      const before = await fixture.read();
      expect(before.executionState?.completedStageIds).toEqual([fixture.stageIds[0]]);
      await expectRefusedUnchanged(fixture, await approveAtDoor(fixture, door), before, "approval_final_delivery_preflight", "no-pr");
    });

    const publicationHeads = [
      ["exact match", (sha: string) => sha],
      ["last character differs", (sha: string) => `${sha.slice(0, -1)}b`],
      ["first character differs", (sha: string) => `b${sha.slice(1)}`],
      ["upper case", (sha: string) => sha.toUpperCase()],
      ["leading whitespace", (sha: string) => ` ${sha}`],
      ["trailing whitespace", (sha: string) => `${sha} `],
      ["prefix only", (sha: string) => sha.slice(0, -1)],
      ["longer", (sha: string) => `${sha}b`],
      ["empty", () => ""],
    ] as const;

    describe.each(stageDoors)("%s: certified head identity at first publish", (door) => {
      it.each(publicationHeads)("%s", async (scenario, liveHead) => {
        const fixture = await pendingDelivery({ adr072: true, mergeArmingEnabled: true, issuePrefix: "SUP" });
        const reviewedHead = fixture.pr.head.sha;
        const receiptsBefore = await receiptsOf(fixture);
        expect(receiptsBefore).toEqual([{ id: expect.any(String), state: "ready", headSha: reviewedHead }]);

        fixture.moveHead(liveHead(reviewedHead));
        const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
        const approval = approvalStatusOf(stored);

        if (scenario === "exact match") {
          expect(fixture.writes.filter(({ body }) =>
            body && typeof body === "object" && "context" in body && body.context === "paperclip/approved"
          )).toEqual([{
            url: `https://api.github.com/repos/TEA-Core/paperclip/statuses/${reviewedHead}`,
            body: expect.objectContaining({ state: "success" }),
          }]);
          expect(fixture.armCalls).toEqual([expect.stringContaining(`expectedHeadOid: \\"${reviewedHead}\\"`)]);
          expect(approval.publishedHeadSha).toBe(reviewedHead);
          expect(await receiptsOf(fixture)).toEqual(receiptsBefore.map((receipt) => ({ ...receipt, state: "consumed" })));
        } else {
          expect(fixture.writes).toEqual([]);
          expect(fixture.armCalls).toEqual([]);
          expect(await receiptsOf(fixture)).toEqual(receiptsBefore);
          expect(approval.publishedHeadSha).toBeUndefined();
          if (scenario === "empty") {
            expect(approval.publishFailure).toMatchObject({
              reason: expect.stringContaining("head.sha missing from response"), headSha: reviewedHead,
            });
          } else {
            expect(approval.publishSkipped).toMatchObject({
              reason: expect.stringContaining("head_moved"), headSha: reviewedHead,
            });
          }
        }

        expect(approval.finalDeliveryUncertified).toBeUndefined();
        expect(approval).toMatchObject({
          approvedHeadSha: reviewedHead,
          finalDelivery: {
            owner: "TEA-Core", repo: "paperclip", number: fixture.pr.number, headSha: reviewedHead,
            decisionId: stored.executionState?.lastDecisionId,
          },
        });
      });
    });

    it("still refuses a stage-1 board approve when the delivery binding changes during the preflight", async () => {
      const fixture = await pendingDelivery({ adr072: true, holdPull: true });
      const before = await fixture.read();
      const decision = boardDecision(fixture, "approved");
      await fixture.pullReached;
      await db.update(executionWorkspaces).set({ branchName: "SUP-1-rebound-delivery" })
        .where(eq(executionWorkspaces.id, before.executionWorkspaceId!));
      fixture.releasePull();
      await expectRefusedUnchanged(fixture, await decision, before, "approval_final_delivery_preflight_stale", "head_moved");
    });

    it.each(stageDoors)("%s: advances an all-pre_merge ladder's stage-1 approve over a card with no own PR", async (door) => {
      const fixture = await pendingDelivery({ mid: true, missing: true });
      const stored = await expectAdvanced(fixture, await approveAtDoor(fixture, door), door, 0);
      expect(approvalStatusOf(stored).finalDelivery).toBeUndefined();
      expect(fixture.writes).toEqual([]);
    });

    it("still refuses an all-pre_merge ladder's final-stage approve over a card with no own PR", async () => {
      const fixture = await pendingDelivery({ mid: true, missing: true, atStage: 1 });
      const before = await fixture.read();
      await expectRefusedUnchanged(fixture, await fixture.approve(), before, "approval_final_delivery_preflight", "no-pr");
    });

    it.each(["PATCH", "board"] as const)("%s: records a changes_requested decision on the post_merge stage without a delivery verdict", async (door) => {
      const fixture = await pendingDelivery({ adr072: true, missing: true, atStage: 1 });
      const response = door === "PATCH"
        ? await request(createApp(db, boardActor(fixture.company))).patch(`/api/issues/${fixture.issue.id}`)
          .send({ status: "in_progress", comment: "Post-merge check failed; changes requested." })
        : await boardDecision(fixture, "changes_requested");
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      expect((await decisionsOf(fixture)).filter((row) => row.outcome === "changes_requested"))
        .toEqual([{ stageId: fixture.stageIds[1], outcome: "changes_requested" }]);
      expect((await fixture.read()).executionState).toMatchObject({
        status: "changes_requested", currentStageId: fixture.stageIds[1], lastDecisionOutcome: "changes_requested",
      });
      expect(fixture.writes).toEqual([]);
    });

    it("records nothing when an agent that is not the current participant approves stage 1", async () => {
      const fixture = await pendingDelivery({ adr072: true, missing: true });
      const outsider = await seedAgent(db, fixture.company.id);
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: fixture.company.id, agentId: outsider.id, status: "running", contextSnapshot: { issueId: fixture.issue.id },
      }).returning();
      const before = await fixture.read();
      const response = await request(createApp(db, agentActor(fixture.company, outsider, run!.id)))
        .patch(`/api/issues/${fixture.issue.id}`)
        .send({ status: "done", comment: "Approved.\n\nkind: review\ndecision: approved" });
      expect(response.status, JSON.stringify(response.body)).toBeGreaterThanOrEqual(400);
      expect(response.status).toBeLessThan(500);
      expect(response.body.details?.code).not.toBe("approval_final_delivery_preflight");
      const stored = await fixture.read();
      expect(stored.status).toBe(before.status);
      expect(stored.executionState).toEqual(before.executionState);
      expect(await decisionsOf(fixture)).toEqual([]);
      expect(fixture.writes).toEqual([]);
    });
  });

  it("returns every decision for a 3-stage ladder, ordered createdAt ascending, with the ten contract fields", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Ladder parent",
      status: "done",
    });

    const stageIds = [randomUUID(), randomUUID(), randomUUID()];
    const t1 = new Date("2026-08-20T10:00:00Z");
    const t2 = new Date("2026-08-20T11:00:00Z");
    const t3 = new Date("2026-08-20T12:00:00Z");
    // Insert out of chronological order to prove ordering comes from the query.
    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: stageIds[2],
      stageType: "approval",
      actorUserId: "board-user",
      outcome: "approved",
      body: "stage-3-verdict",
      createdAt: t3,
    });
    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: stageIds[0],
      stageType: "review",
      actorAgentId: agent.id,
      outcome: "approved",
      body: "stage-1-verdict",
      createdAt: t1,
    });
    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: stageIds[1],
      stageType: "review",
      actorAgentId: agent.id,
      outcome: "changes_requested",
      body: "stage-2-verdict",
      createdAt: t2,
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/execution-decisions`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body).toHaveLength(3);
    for (const row of res.body) {
      expect(Object.keys(row)).toEqual([...CONTRACT_FIELDS]);
    }
    expect(res.body.map((row: { stageId: string; stageType: string; outcome: string; body: string; createdAt: string }) => [row.stageId, row.stageType, row.outcome, row.body])).toEqual([
      [stageIds[0], "review", "approved", "stage-1-verdict"],
      [stageIds[1], "review", "changes_requested", "stage-2-verdict"],
      [stageIds[2], "approval", "approved", "stage-3-verdict"],
    ]);
    expect(res.body[0].issueId).toBe(issue.id);
    expect(res.body[0].actorAgentId).toBe(agent.id);
    expect(res.body[0].actorUserId).toBeNull();
    expect(res.body[2].actorAgentId).toBeNull();
    expect(res.body[2].actorUserId).toBe("board-user");
    expect(res.body[0].createdByRunId).toBeNull();
    expect(res.body[0].createdAt).toBe(t1.toISOString());
    expect(res.body[1].createdAt).toBe(t2.toISOString());
    expect(res.body[2].createdAt).toBe(t3.toISOString());
  });

  it("refuses an unauthorized caller with the same outcome as GET /api/issues/:id", async () => {
    const companyA = await seedCompany(db, "Company A");
    const companyB = await seedCompany(db, "Company B");
    const agentB = await seedAgent(db, companyB.id);
    const projectA = await seedProject(db, companyA.id, "A");
    const issueA = await seedIssue(db, {
      companyId: companyA.id,
      projectId: projectA.id,
      title: "Company A issue",
      status: "done",
    });
    await seedDecision(db, {
      companyId: companyA.id,
      issueId: issueA.id,
      stageId: randomUUID(),
      stageType: "review",
      outcome: "approved",
      body: "company-a-verdict",
      createdAt: new Date("2026-08-20T10:00:00Z"),
    });

    const app = createApp(db, agentActor(companyB, agentB, randomUUID()));

    const decisionsRes = await request(app).get(`/api/issues/${issueA.id}/execution-decisions`);
    const issueRes = await request(app).get(`/api/issues/${issueA.id}`);

    expect(decisionsRes.status).toBe(404);
    expect(decisionsRes.body.error).toBe("Issue not found");
    // Same authorization scope as the issue read itself.
    expect(decisionsRes.status).toBe(issueRes.status);
    expect(JSON.stringify(decisionsRes.body)).not.toContain("company-a-verdict");
  });

  it("returns 200 with an empty array for an issue that has no decisions", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "No decisions yet",
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/execution-decisions`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("returns a decision row whose stageId is no longer in executionPolicy.stages (orphaned completed stage)", async () => {
    const company = await seedCompany(db);
    const project = await seedProject(db, company.id, "Core");
    const currentStageId = randomUUID();
    const orphanStageId = randomUUID();
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Policy rewritten after stage completion",
      status: "done",
      // Only one stage in the live policy; the orphan row's stageId is not in it.
      executionPolicy: {
        mode: "normal",
        stages: [{ id: currentStageId, type: "review", participants: [], approvalsNeeded: 1 }],
        commentRequired: true,
      },
    });

    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: orphanStageId,
      stageType: "review",
      actorUserId: "board-user",
      outcome: "approved",
      body: "orphan-stage-verdict",
      createdAt: new Date("2026-08-19T09:00:00Z"),
    });
    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: currentStageId,
      stageType: "review",
      actorUserId: "board-user",
      outcome: "approved",
      body: "current-stage-verdict",
      createdAt: new Date("2026-08-19T10:00:00Z"),
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/execution-decisions`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(2);
    expect(res.body.map((row: { stageId: string; body: string }) => [row.stageId, row.body])).toEqual([
      [orphanStageId, "orphan-stage-verdict"],
      [currentStageId, "current-stage-verdict"],
    ]);
  });

  it("redacts registered run secrets inside decision bodies (mirrors the comment read surface)", async () => {
    const company = await seedCompany(db);
    const agent = await seedAgent(db, company.id);
    const project = await seedProject(db, company.id, "Core");
    const issue = await seedIssue(db, {
      companyId: company.id,
      projectId: project.id,
      title: "Secret-laden decision",
      status: "done",
    });
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId: company.id,
      agentId: agent.id,
      status: "running",
      contextSnapshot: { issueId: issue.id },
    });
    const secret = "exec-decisions-redaction-secret-value";
    await createRunSecretRedactionRegistry(db).register(company.id, runId, secret);
    await seedDecision(db, {
      companyId: company.id,
      issueId: issue.id,
      stageId: randomUUID(),
      stageType: "review",
      actorAgentId: agent.id,
      outcome: "approved",
      body: `agent pasted ${secret} in the verdict`,
      createdAt: new Date("2026-08-20T10:00:00Z"),
    });

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${issue.id}/execution-decisions`);

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(Object.keys(res.body[0])).toEqual([...CONTRACT_FIELDS]);
    expect(res.body[0].body).toBe(`agent pasted ${REDACTED_EVENT_VALUE} in the verdict`);
    expect(JSON.stringify(res.body)).not.toContain(secret);
  });

  it("returns 404 for a missing issue id", async () => {
    const company = await seedCompany(db);

    const res = await request(createApp(db, boardActor(company)))
      .get(`/api/issues/${randomUUID()}/execution-decisions`);

    expect(res.status, JSON.stringify(res.body)).toBe(404);
    expect(res.body.error).toBe("Issue not found");
  });
});
