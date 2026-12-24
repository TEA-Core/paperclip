import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, isNull, max, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  documentRevisions,
  documents,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  issueComments,
  projectWorkspaces,
  projects,
  summarySlots,
} from "@paperclipai/db";
import {
  type GenerateSummarySlotResponse,
  type GetSummarySlotResponse,
  type IssueExecutionStagePrincipal,
  type IssueStatus,
  type ListSummarySlotRevisionsResponse,
  type SummarySlot,
  type SummarySlotDocument,
  type SummarySlotIssueRef,
  type SummarySlotRevision,
  type SummarySlotScopeKind,
  type SummarySlotScopeSelector,
  summarySlotScopeSelectorSchema,
  type WriteSummarySlotResponse,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { readBuiltInAgentMarker } from "../lib/built-in-agent-metadata.js";
import { builtInAgentService } from "./built-in-agents.js";
import { agentService } from "./agents.js";
import { issueService } from "./issues.js";
import { issueRecoveryActionService } from "./issue-recovery-actions.js";
import { includeHiddenIssueCondition } from "./issue-visibility.js";
import {
  generationWroteSlotSql,
  readGenerationToken,
  releaseSummarySlotBinding,
} from "./summary-slot-finalization.js";
import {
  bindDedicatedNonGitSummaryWorkspace,
  chooseProjectSummaryWorkspace,
} from "./summary-slot-workspace.js";

/** Built-in agent key for the Summarizer bundle (see PAP-13920). */
export const SUMMARIZER_BUILT_IN_KEY = "summarizer";

/** Generation issues in these statuses are no longer active and can be superseded. */
const TERMINAL_ISSUE_STATUSES = new Set<IssueStatus>(["done", "cancelled"]);

/**
 * How long a non-terminal generation issue with no live run and no active recovery
 * action may sit before its summary-slot binding is reclaimed (SUP-16945). This
 * clears the wedge where a generation issue loses its live path but is never
 * terminal, so the slot stops being permanently "generating". The value sits above
 * `IN_PROGRESS_SETTLE_WINDOW_MS` (5 min, issue-continuation-path) so a freshly
 * re-armed generation mid-flight is not reclaimed, and far below
 * `TODO_STRANDED_THRESHOLD_MS` (2h) so a dead wedge is cleared on the next read
 * without waiting for a human.
 */
const DEAD_GENERATION_GRACE_MS = 30 * 60 * 1_000;

const DEFAULT_SUMMARY_FORMAT = "markdown";
const SUMMARY_SLOT_REVISION_LIMIT = 20;
const SUMMARY_SNAPSHOT_GROUP_LIMIT = 12;
const SUMMARY_SNAPSHOT_INITIAL_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1_000;

/**
 * Template literal that must never reach a live generation-issue description
 * (SUP-17156). If it survives into the minted token block, the Summarizer is
 * handed an unsatisfiable task and loops 403s forever.
 */
export const GENERATION_ISSUE_ID_PLACEHOLDER = "NEW-ISSUE-ID-PLACEHOLDER";

const GENERATION_ISSUE_ID_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * SUP-17156: mint-time guard. The generation issue's description must carry the
 * issue's OWN UUID in the token block the write path parses back. If the
 * rendered description still contains the template placeholder, or the token's
 * `generationIssueId` does not parse as that issue's UUID, minting fails closed
 * instead of shipping an unsatisfiable, assignable task to the Summarizer.
 */
export function assertSummaryGenerationTokenMinted(
  description: string | null | undefined,
  generationIssueId: string,
): void {
  if (description?.includes(GENERATION_ISSUE_ID_PLACEHOLDER)) {
    throw unprocessable(
      "Summary generation description still contains the " +
        GENERATION_ISSUE_ID_PLACEHOLDER +
        " literal",
      { code: "summary_generation_placeholder_token", generationIssueId },
    );
  }
  const token = readGenerationToken(description);
  const tokenIssueId =
    token && typeof token.generationIssueId === "string"
      ? token.generationIssueId
      : null;
  if (
    !tokenIssueId ||
    !GENERATION_ISSUE_ID_UUID_PATTERN.test(tokenIssueId) ||
    tokenIssueId !== generationIssueId
  ) {
    throw unprocessable("Summary generation token must carry the real generation issue UUID", {
      code: "summary_generation_invalid_token",
      generationIssueId,
    });
  }
}

export interface SummarySlotSelectorInput {
  companyId: string;
  scopeKind: string;
  slotKey: string;
  scopeId?: string | null;
}

export interface SummaryGenerateActor {
  agentId?: string | null;
  userId?: string | null;
  runId?: string | null;
}

export interface SummaryWriteActor {
  agentId?: string | null;
  runId?: string | null;
}

type ResolvedSelector = SummarySlotScopeSelector & {
  companyId: string;
  scopeId: string | null;
};

type SummarySlotRow = typeof summarySlots.$inferSelect;

function mapSlot(row: SummarySlotRow): SummarySlot {
  return {
    id: row.id,
    companyId: row.companyId,
    scopeKind: row.scopeKind,
    scopeId: row.scopeId ?? null,
    slotKey: row.slotKey,
    documentId: row.documentId ?? null,
    status: row.status,
    failureReason: row.failureReason ?? null,
    generatingIssueId: row.generatingIssueId ?? null,
    lastGeneratedAt: row.lastGeneratedAt ?? null,
    lastGeneratedByAgentId: row.lastGeneratedByAgentId ?? null,
    lastModel: row.lastModel ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapDocument(row: typeof documents.$inferSelect): SummarySlotDocument {
  return {
    id: row.id,
    companyId: row.companyId,
    title: row.title ?? null,
    format: row.format as SummarySlotDocument["format"],
    body: row.latestBody,
    latestRevisionId: row.latestRevisionId ?? null,
    latestRevisionNumber: row.latestRevisionNumber,
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    updatedByAgentId: row.updatedByAgentId ?? null,
    updatedByUserId: row.updatedByUserId ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapRevision(row: typeof documentRevisions.$inferSelect): SummarySlotRevision {
  return {
    id: row.id,
    companyId: row.companyId,
    documentId: row.documentId,
    revisionNumber: row.revisionNumber,
    title: row.title ?? null,
    format: row.format as SummarySlotRevision["format"],
    body: row.body,
    changeSummary: row.changeSummary ?? null,
    createdByAgentId: row.createdByAgentId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    createdByRunId: row.createdByRunId ?? null,
    createdAt: row.createdAt,
  };
}

function scopeLabel(scopeKind: SummarySlotScopeKind): string {
  switch (scopeKind) {
    case "project":
      return "project";
    case "project_workspace":
      return "project workspace";
    case "execution_workspace":
      return "execution workspace";
    case "workspaces_overview":
      return "workspaces overview";
    default:
      return "target";
  }
}

/**
 * Summary-generation issues are the Summarizer's to own: they carry the
 * sentinel payload and only the Summarizer may write the slot (see
 * `assertSummarizerWriter`). A review-stage `changes_requested` bounce must
 * therefore always route back to the Summarizer agent, never to a
 * `returnAssigneeAgentId` that a policy may have been given. This returns the
 * Summarizer principal when the issue is an active (or terminal-cleared)
 * generation task for some slot in its company, and `null` otherwise so
 * non-summary issues keep their normal return-assignee routing.
 *
 * The Summarizer is routed on its `agentId` alone, not on built-in status: a
 * paused/`needs_setup` Summarizer is still the single writer of its slot, so a
 * bounce must land there rather than fall back to a policy `returnAssigneeAgentId`
 * that cannot write the slot (SUP-15768). The `agentId` is always present
 * whenever `generate()` created the generation issue, so the `!builtIn.agentId`
 * guard only covers the degenerate "Summarizer no longer provisioned" case,
 * which `generate()` does not produce.
 */
export async function resolveSummaryGenerationReturnAssignee(
  db: Db,
  issue: { id: string; companyId: string },
): Promise<IssueExecutionStagePrincipal | null> {
  const slot = await db
    .select({ id: summarySlots.id })
    .from(summarySlots)
    .where(
      and(
        eq(summarySlots.companyId, issue.companyId),
        eq(summarySlots.generatingIssueId, issue.id),
      ),
    )
    .then((rows) => rows[0] ?? null);
  if (!slot) return null;
  const builtIn = await builtInAgentService(db).get(issue.companyId, SUMMARIZER_BUILT_IN_KEY);
  if (!builtIn.agentId) return null;
  return { type: "agent", agentId: builtIn.agentId, userId: null };
}

export function summarySlotService(db: Db) {
  const builtIns = builtInAgentService(db);
  const agents = agentService(db);
  const issuesSvc = issueService(db);
  const recoveryActions = issueRecoveryActionService(db);

  function resolveSelector(input: SummarySlotSelectorInput): ResolvedSelector {
    const parsed = summarySlotScopeSelectorSchema.safeParse({
      scopeKind: input.scopeKind,
      slotKey: input.slotKey,
      scopeId: input.scopeId ?? undefined,
    });
    if (!parsed.success) {
      throw unprocessable("Invalid summary slot selector", parsed.error.issues);
    }
    return {
      ...parsed.data,
      companyId: input.companyId,
      scopeId: parsed.data.scopeId ?? null,
    };
  }

  /** Enforce that the scope target exists inside the company boundary. */
  async function assertTargetVisible(sel: ResolvedSelector): Promise<void> {
    if (sel.scopeKind === "workspaces_overview") return;
    if (!sel.scopeId) {
      // Guaranteed by the selector schema, but keep the invariant explicit.
      throw unprocessable(`${sel.scopeKind} summary slots require scopeId`);
    }
    if (sel.scopeKind === "project") {
      const row = await db
        .select({ id: projects.id })
        .from(projects)
        .where(and(eq(projects.id, sel.scopeId), eq(projects.companyId, sel.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Summary target not found");
      return;
    }
    if (sel.scopeKind === "project_workspace") {
      const row = await db
        .select({ id: projectWorkspaces.id })
        .from(projectWorkspaces)
        .where(and(eq(projectWorkspaces.id, sel.scopeId), eq(projectWorkspaces.companyId, sel.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Summary target not found");
      return;
    }
    if (sel.scopeKind === "execution_workspace") {
      const row = await db
        .select({ id: executionWorkspaces.id })
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, sel.scopeId), eq(executionWorkspaces.companyId, sel.companyId)))
        .then((rows) => rows[0] ?? null);
      if (!row) throw notFound("Summary target not found");
    }
  }

  function findSlotRow(sel: ResolvedSelector) {
    return db
      .select()
      .from(summarySlots)
      .where(
        and(
          eq(summarySlots.companyId, sel.companyId),
          eq(summarySlots.scopeKind, sel.scopeKind),
          eq(summarySlots.slotKey, sel.slotKey),
          sel.scopeId === null ? isNull(summarySlots.scopeId) : eq(summarySlots.scopeId, sel.scopeId),
        ),
      )
      .then((rows) => rows[0] ?? null);
  }

  async function loadDocument(companyId: string, documentId: string | null) {
    if (!documentId) return null;
    return db
      .select()
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
  }

  async function loadIssueRef(companyId: string, issueId: string | null): Promise<{
    ref: SummarySlotIssueRef | null;
    row: typeof issues.$inferSelect | null;
  }> {
    if (!issueId) return { ref: null, row: null };
    const row = await db
      .select()
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)))
      .then((rows) => rows[0] ?? null);
    if (!row) return { ref: null, row: null };
    return {
      row,
      ref: {
        id: row.id,
        identifier: row.identifier ?? null,
        title: row.title,
        status: row.status as IssueStatus,
        assigneeAgentId: row.assigneeAgentId ?? null,
      },
    };
  }

  function isIssueActive(row: typeof issues.$inferSelect | null): boolean {
    return !!row && !TERMINAL_ISSUE_STATUSES.has(row.status as IssueStatus);
  }

  /**
   * True when a slot's `generating_issue_id` binding is DEAD (SUP-16945). Three cases:
   *
   *   1. The bound generation issue is TERMINAL (done/cancelled). A terminal issue
   *      can never write a summary (the write guard refuses terminal writes), so its
   *      binding is definitively dead. `finalizeSummarySlotsForTerminalIssue`
   *      normally clears it on the terminal transition, but a legacy/orphan binding
   *      or an interrupted transition can leave a terminal issue still bound; this
   *      read path reclaims it. The release is idempotent (its WHERE clause only
   *      matches a still-armed slot) and shares the finalizer's idle/failed
   *      predicate, so it cannot double-release or diverge from the transition path.
   *
   *   2. The bound issue is non-terminal but has lost its live path — no live run
   *      (`executionRunId`/`checkoutRunId`), no in-flight recovery action (`active`
   *      or `escalated`) — and has sat armed for at least `DEAD_GENERATION_GRACE_MS`.
   *      Such a slot would otherwise stay wedged in `generating` forever.
   *
   *   3. Written-deliverable completion (SUP-23039): the bound issue is
   *      non-terminal, has lost its live path, no recovery ladder owns it, and
   *      THIS generation already wrote the slot's surviving revision (the same
   *      identity chain the release itself uses to pick `idle`). The binding is
   *      not merely dead — it is COMPLETE: the deliverable landed and no close
   *      form is required to prove it (a `record_only` generation card can never
   *      emit one), so it releases on the first read after the run terminates
   *      instead of aging out `DEAD_GENERATION_GRACE_MS` presenting a finished
   *      generation as in-flight on the board tile.
   *
   * Conservative on purpose for cases 2 and 3: a generation with a live run or
   * any in-flight recovery action is in flight and is NEVER reclaimed,
   * regardless of age or written state.
   *
   * Age is measured from the slot's arm time (`summary_slots.updated_at`) — the
   * moment `generate()` armed the slot to `generating` for this binding — the
   * authoritative binding timestamp. It deliberately is NOT the issue's
   * `created_at` (an indirection through the issue row) nor `last_generated_at`
   * (the PREVIOUS generation's write, which would make a freshly armed generation
   * look aged and get reclaimed out from under itself).
   */
  async function isDeadGenerationBinding(
    slotRow: SummarySlotRow,
    issueRow: typeof issues.$inferSelect | null,
    now: Date,
  ): Promise<boolean> {
    if (!slotRow || slotRow.status !== "generating" || !slotRow.generatingIssueId) return false;
    // Bound issue vanished (deleted / cross-company): the binding can never resolve,
    // so it is definitively dead.
    if (!issueRow) return true;
    // Case 1: a terminal binding is definitively dead. Reclaim on read even though
    // the terminal finalizer normally owns it — this is the safety net for a
    // terminal transition that did not clear the binding (legacy/orphan data or an
    // interrupted transition).
    if (TERMINAL_ISSUE_STATUSES.has(issueRow.status as IssueStatus)) return true;
    // Case 2, guard 1: a live run means the generation is actually in flight —
    // never reclaim, regardless of age or written state (the run may still be
    // finishing).
    if (issueRow.executionRunId || issueRow.checkoutRunId) return false;
    // Case 2, guard 2: an in-flight recovery action means the issue is being
    // recovered — never reclaim, regardless of age.
    const activeRecovery = await recoveryActions.getActiveForIssue(
      slotRow.companyId,
      slotRow.generatingIssueId,
    );
    if (activeRecovery) return false;
    // Case 3: the run is dead, no recovery ladder owns the issue, and this
    // generation wrote the surviving revision — the binding is complete.
    // Release immediately; the shared release below resolves it to `idle`
    // (the same identity probe decides), never `failed`.
    if (await generationWroteSurvivingRevision(slotRow)) return true;
    // Case 2, aged: armed for at least the grace window since the slot was armed.
    return now.getTime() - slotRow.updatedAt.getTime() >= DEAD_GENERATION_GRACE_MS;
  }

  /**
   * Identity probe for the written-deliverable completion case (SUP-23039):
   * true when THIS generation issue wrote the slot document's surviving (latest)
   * revision. This is the exact `generationWroteSlotSql` chain the binding
   * release itself uses to decide `idle`, evaluated before the release so a
   * provably completed generation (run dead, no recovery) can bypass
   * `DEAD_GENERATION_GRACE_MS`.
   */
  async function generationWroteSurvivingRevision(slotRow: SummarySlotRow): Promise<boolean> {
    if (!slotRow.generatingIssueId) return false;
    return db
      .select({
        wrote: sql<boolean>`${generationWroteSlotSql(slotRow.companyId, slotRow.generatingIssueId)}`,
      })
      .from(summarySlots)
      .where(eq(summarySlots.id, slotRow.id))
      .then((rows) => rows[0]?.wrote === true);
  }

  /**
   * Reclaims a slot's dead generation binding in place: clears
   * `generating_issue_id` and completes the slot to `idle` (this generation wrote
   * nothing surviving) or `failed` (so the refresh sweep regenerates), decided by
   * the same shared generation-identity predicate as terminal finalization.
   */
  async function releaseDeadGenerationBinding(
    slotRow: SummarySlotRow,
    issueRow: typeof issues.$inferSelect | null,
  ): Promise<typeof summarySlots.$inferSelect[]> {
    const label = issueRow
      ? issueRow.identifier
        ? `${issueRow.identifier}: ${issueRow.title}`
        : issueRow.title
      : null;
    const failureReason = label
      ? `Summary generation task ${label} stopped before writing a summary.`
      : "Summary generation task is no longer available to write a summary.";
    return releaseSummarySlotBinding(
      db,
      { id: slotRow.generatingIssueId!, companyId: slotRow.companyId },
      failureReason,
    );
  }

  async function getSlot(input: SummarySlotSelectorInput): Promise<GetSummarySlotResponse> {
    const sel = resolveSelector(input);
    await assertTargetVisible(sel);
    let slotRow = await findSlotRow(sel);
    if (!slotRow) return { slot: null, document: null, generatingIssue: null };
    let [documentRow, issueRef] = await Promise.all([
      loadDocument(sel.companyId, slotRow.documentId ?? null),
      loadIssueRef(sel.companyId, slotRow.generatingIssueId ?? null),
    ]);
    // Reclaim a dead generation binding on read (SUP-16945): a non-terminal
    // generation issue that lost its live path used to leave the slot wedged in
    // `generating` forever because only the terminal transition released it. The
    // release is idempotent (its WHERE clause only matches a still-armed slot),
    // so concurrent readers cannot double-release.
    if (await isDeadGenerationBinding(slotRow, issueRef.row, new Date())) {
      const released = await releaseDeadGenerationBinding(slotRow, issueRef.row);
      if (released.length > 0) {
        slotRow = released[0];
        issueRef = { ref: null, row: null };
      }
    }
    return {
      slot: mapSlot(slotRow),
      document: documentRow ? mapDocument(documentRow) : null,
      generatingIssue: issueRef.ref,
    };
  }

  async function listRevisions(input: SummarySlotSelectorInput): Promise<ListSummarySlotRevisionsResponse> {
    const sel = resolveSelector(input);
    await assertTargetVisible(sel);
    const slotRow = await findSlotRow(sel);
    if (!slotRow || !slotRow.documentId) {
      return { slot: slotRow ? mapSlot(slotRow) : null, revisions: [] };
    }
    const revisions = await db
      .select()
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.documentId, slotRow.documentId),
          eq(documentRevisions.companyId, sel.companyId),
        ),
      )
      .orderBy(desc(documentRevisions.revisionNumber))
      .limit(SUMMARY_SLOT_REVISION_LIMIT);
    return { slot: mapSlot(slotRow), revisions: revisions.map(mapRevision) };
  }

  async function upsertSlot(
    sel: ResolvedSelector,
    patch: Partial<typeof summarySlots.$inferInsert>,
  ): Promise<SummarySlotRow> {
    const now = new Date();
    const [slot] = await db
      .insert(summarySlots)
      .values({
        companyId: sel.companyId,
        scopeKind: sel.scopeKind,
        scopeId: sel.scopeId,
        slotKey: sel.slotKey,
        status: "idle",
        createdAt: now,
        updatedAt: now,
        ...patch,
      })
      .onConflictDoUpdate({
        target: [
          summarySlots.companyId,
          summarySlots.scopeKind,
          summarySlots.scopeId,
          summarySlots.slotKey,
        ],
        set: { ...patch, updatedAt: now },
      })
      .returning();
    return slot;
  }

  async function resolveGenerationTargetProject(sel: ResolvedSelector): Promise<{
    projectId: string | null;
    projectWorkspaceId: string | null;
    executionWorkspaceId: string | null;
  }> {
    if (sel.scopeKind === "project") {
      return { projectId: sel.scopeId, projectWorkspaceId: null, executionWorkspaceId: null };
    }
    if (sel.scopeKind === "project_workspace" && sel.scopeId) {
      const row = await db
        .select({ projectId: projectWorkspaces.projectId })
        .from(projectWorkspaces)
        .where(and(eq(projectWorkspaces.id, sel.scopeId), eq(projectWorkspaces.companyId, sel.companyId)))
        .then((rows) => rows[0] ?? null);
      return {
        projectId: row?.projectId ?? null,
        projectWorkspaceId: sel.scopeId,
        executionWorkspaceId: null,
      };
    }
    if (sel.scopeKind === "execution_workspace" && sel.scopeId) {
      const row = await db
        .select({
          projectId: executionWorkspaces.projectId,
          projectWorkspaceId: executionWorkspaces.projectWorkspaceId,
        })
        .from(executionWorkspaces)
        .where(and(eq(executionWorkspaces.id, sel.scopeId), eq(executionWorkspaces.companyId, sel.companyId)))
        .then((rows) => rows[0] ?? null);
      return {
        projectId: row?.projectId ?? null,
        projectWorkspaceId: row?.projectWorkspaceId ?? null,
        executionWorkspaceId: sel.scopeId,
      };
    }
    return { projectId: null, projectWorkspaceId: null, executionWorkspaceId: null };
  }

  function scopeIssueConditions(sel: ResolvedSelector) {
    if (sel.scopeKind === "project") return [eq(issues.projectId, sel.scopeId!)];
    if (sel.scopeKind === "project_workspace") return [eq(issues.projectWorkspaceId, sel.scopeId!)];
    if (sel.scopeKind === "execution_workspace") return [eq(issues.executionWorkspaceId, sel.scopeId!)];
    return [];
  }

  async function buildScopeSnapshot(sel: ResolvedSelector, previousGeneratedAt: Date | null): Promise<string> {
    const commonConditions = [
      eq(issues.companyId, sel.companyId),
      isNull(issues.hiddenAt),
      ...scopeIssueConditions(sel),
    ];
    const recentlyDoneSince = previousGeneratedAt
      ?? new Date(Date.now() - SUMMARY_SNAPSHOT_INITIAL_LOOKBACK_MS);
    const selectFields = {
      identifier: issues.identifier,
      title: issues.title,
      status: issues.status,
      priority: issues.priority,
      updatedAt: issues.updatedAt,
      lastCommentAt: max(issueComments.createdAt),
    };

    const [blocked, inReview, inProgress, recentlyDone, hiddenExcluded] = await Promise.all([
      db.select(selectFields).from(issues)
        .leftJoin(
          issueComments,
          and(
            eq(issueComments.issueId, issues.id),
            eq(issueComments.companyId, issues.companyId),
            isNull(issueComments.deletedAt),
          ),
        )
        .where(and(...commonConditions, eq(issues.status, "blocked")))
        .groupBy(issues.id)
        .orderBy(desc(issues.updatedAt)).limit(SUMMARY_SNAPSHOT_GROUP_LIMIT),
      db.select(selectFields).from(issues)
        .leftJoin(
          issueComments,
          and(
            eq(issueComments.issueId, issues.id),
            eq(issueComments.companyId, issues.companyId),
            isNull(issueComments.deletedAt),
          ),
        )
        .where(and(...commonConditions, eq(issues.status, "in_review")))
        .groupBy(issues.id)
        .orderBy(desc(issues.updatedAt)).limit(SUMMARY_SNAPSHOT_GROUP_LIMIT),
      db.select(selectFields).from(issues)
        .leftJoin(
          issueComments,
          and(
            eq(issueComments.issueId, issues.id),
            eq(issueComments.companyId, issues.companyId),
            isNull(issueComments.deletedAt),
          ),
        )
        .where(and(...commonConditions, eq(issues.status, "in_progress")))
        .groupBy(issues.id)
        .orderBy(desc(issues.updatedAt)).limit(SUMMARY_SNAPSHOT_GROUP_LIMIT),
      db.select(selectFields).from(issues)
        .leftJoin(
          issueComments,
          and(
            eq(issueComments.issueId, issues.id),
            eq(issueComments.companyId, issues.companyId),
            isNull(issueComments.deletedAt),
          ),
        )
        .where(and(
          ...commonConditions,
          inArray(issues.status, ["done"]),
          gte(issues.updatedAt, recentlyDoneSince),
        ))
        .groupBy(issues.id)
        .orderBy(desc(issues.updatedAt)).limit(SUMMARY_SNAPSHOT_GROUP_LIMIT),
      // Hidden cards the sections above leave out: same company/scope filters and the
      // same status/window predicates, restricted to the cards the `includeHidden=true`
      // issue list returns (the read the generation card points at), so the count and
      // that list describe the same population.
      db.select({ count: sql<number>`count(*)::int` }).from(issues)
        .where(and(
          eq(issues.companyId, sel.companyId),
          isNotNull(issues.hiddenAt),
          includeHiddenIssueCondition(),
          ...scopeIssueConditions(sel),
          or(
            inArray(issues.status, ["blocked", "in_review", "in_progress"]),
            and(inArray(issues.status, ["done"]), gte(issues.updatedAt, recentlyDoneSince)),
          ),
        ))
        .then((rows) => rows[0]?.count ?? 0),
    ]);

    const formatGroup = (
      heading: string,
      rows: Array<typeof blocked[number]>,
    ) => [
      `### ${heading}`,
      ...(rows.length > 0
        ? rows.map((row) => {
            const identifier = row.identifier ?? "Unnumbered issue";
            const companyPrefix = row.identifier?.split("-", 1)[0];
            const issueLink = companyPrefix
              ? `[${identifier}](/${companyPrefix}/issues/${identifier})`
              : identifier;
            const lastCommentAt = row.lastCommentAt?.toISOString() ?? "null";
            return `- ${issueLink} — ${row.title} (${row.priority}; updated ${row.updatedAt.toISOString()}; lastCommentAt ${lastCommentAt})`;
          })
        : ["- None."]),
    ];

    return [
      "## Prebuilt scope snapshot",
      "",
      `Snapshot generated at ${new Date().toISOString()}. Recently done means updated since ${recentlyDoneSince.toISOString()}.`,
      `Hidden cards excluded from the sections below: ${hiddenExcluded}.`,
       "This bounded, company-scoped snapshot is an index, not proof of what a card still owes. Do not call issue-list endpoints for listing.",
       "Before writing an action claim about a specific issue — including that it still owes work, never ran, nothing has been sent, or an equivalent claim — read that issue's thread: `GET /api/issues/{identifier}/comments`, substituting the issue's identifier exactly as a snapshot row prints it (for example `SUP-19312`); the issue's UUID also resolves.",
       "The issue description, the card body, and the previous slot body returned with `latestRevisionId` are unsafe sources for an action claim: descriptions can carry dated amendments, and a false revision becomes the next run's input. `lastCommentAt` makes staleness visible; it does not make a stale body safe.",
      "",
      ...formatGroup("Blocked", blocked),
      "",
      ...formatGroup("In review", inReview),
      "",
      ...formatGroup("In progress", inProgress),
      "",
      ...formatGroup("Recently done", recentlyDone),
    ].join("\n");
  }

  function generationIssueDescription(
    sel: ResolvedSelector,
    scopeSnapshot: string,
    generationIssueId: string | null = null,
  ): string {
    const target = sel.scopeId ? `\`${sel.scopeId}\`` : "the workspaces overview";
    const summarySlotPath = `/api/companies/${encodeURIComponent(sel.companyId)}/summary-slots/${encodeURIComponent(sel.scopeKind)}/${encodeURIComponent(sel.slotKey)}`;
    const scopeQuery = sel.scopeId ? `?scopeId=${encodeURIComponent(sel.scopeId)}` : "";
    const issueListScopeParam =
      sel.scopeKind === "project" ? "projectId"
        : sel.scopeKind === "project_workspace" ? "workspaceId"
          : sel.scopeKind === "execution_workspace" ? "executionWorkspaceId"
            : null;
    const issueListPath = `/api/companies/${encodeURIComponent(sel.companyId)}/issues?${
      issueListScopeParam && sel.scopeId ? `${issueListScopeParam}=${encodeURIComponent(sel.scopeId)}&` : ""
    }includeHidden=true`;
    return [
      `Generate the ${scopeLabel(sel.scopeKind)} summary for ${target}.`,
      "",
      "Call `/summarize-status`. Its API quick reference has the full request shapes; use these resolved routes for this generation:",
      "",
      `- Read current slot: \`GET ${summarySlotPath}${scopeQuery}\``,
      `- Write revision: \`PUT ${summarySlotPath}${scopeQuery}\``,
      "",
      "PUT request body — `markdown` is the only required field; unknown fields are rejected:",
      "",
      "- `markdown` (string, required) — the summary text",
      "- `scopeId` (string, optional) — resolved via the query string above",
      "- `title` (string, optional) — revision title",
      "- `changeSummary` (string, optional) — short change note",
      "- `baseRevisionId` (string, optional) — optimistic concurrency guard",
      "- `generationIssueId` (string, optional) — must match the token below",
      "- `model` (string, optional) — model identifier used",
      "",
      "The block below identifies this generation task. The server parses it back out of the issue description and cross-checks it against the slot — it is NOT the request body:",
      "",
      "```json",
      JSON.stringify(
        {
          scopeKind: sel.scopeKind,
          scopeId: sel.scopeId,
          slotKey: sel.slotKey,
          generationIssueId,
        },
        null,
        2,
      ),
      "```",
      "",
      "Write one short, colloquial Markdown summary that opens with the 1–3 specific, concrete, actionable items the reader should do right now to unblock this work — each saying what to do and why it's the thing holding up progress, with an inline link — followed by a brief plain-prose status of where things stand. Use your judgment: read whatever issues you need to understand the state, then focus on what's most important. Write for a reader who has not memorized issue ids or threads. If genuinely nothing needs the reader, say so plainly in one line and name the next thing worth watching. Never a trailing list of issue links or any link dump. Not a task list.",
       "The current-slot response includes the latest document body and `latestRevisionId`; carry its body forward only after checking the issue thread for every action claim.",
      "Follow the skill's streaming protocol: emit the first plain-text `STATUS:` line immediately — named from the first task in the snapshot, before any analysis — keep emitting `STATUS:` lines as you think, and emit the sentinel-wrapped summary draft before the authoritative summary-slot write.",
      "Pass the `generationIssueId` from the token block above, the previous revision id when present, and the model actually used to the summary-slot write API.",
      `For any claim about activity within a time window (what finished, started, or stalled), also read \`GET ${issueListPath}\` — the snapshot below and the default issue list omit hidden cards, including earlier summary-generation cards — and state in the summary when hidden cards were excluded.`,
      "",
      scopeSnapshot,
      "",
      "Close this task with a short comment once the summary revision is written.",
    ].join("\n");
  }

  function generationIssueTitle(sel: ResolvedSelector, createdAt = new Date()): string {
    const timestamp = createdAt.toISOString().replace("T", " ").replace(/:\d{2}\.\d{3}Z$/, " UTC");
    return `Summarize ${scopeLabel(sel.scopeKind)} on ${timestamp}`;
  }

  async function generate(
    input: SummarySlotSelectorInput,
    actor: SummaryGenerateActor,
  ): Promise<GenerateSummarySlotResponse> {
    const sel = resolveSelector(input);
    await assertTargetVisible(sel);

    const builtIn = await builtIns.get(sel.companyId, SUMMARIZER_BUILT_IN_KEY);
    if (builtIn.status !== "ready" || !builtIn.agentId) {
      throw unprocessable("Summarizer built-in agent is not configured", {
        code: "summarizer_not_configured",
        status: builtIn.status,
      });
    }
    const summarizerAgentId = builtIn.agentId;

    // Dedupe: if a generation is already active, return the in-flight state.
    const existing = await findSlotRow(sel);
    if (existing && existing.status === "generating" && existing.generatingIssueId) {
      const active = await loadIssueRef(sel.companyId, existing.generatingIssueId);
      if (isIssueActive(active.row)) {
        // SUP-16945: a non-terminal generation issue that has lost its live path
        // (no live run, no active recovery action, aged past the grace window) is
        // DEAD, not in flight. Fall through and re-arm so the slot can regenerate
        // instead of staying "generating" forever. `upsertSlot` below re-points
        // the binding to the fresh issue; the stale dead issue id becomes the new
        // generation's idempotency version, which makes concurrent re-arms
        // converge on a single new issue.
        if (!(await isDeadGenerationBinding(existing, active.row, new Date()))) {
          return {
            slot: mapSlot(existing),
            generatingIssue: active.ref!,
            alreadyGenerating: true,
          };
        }
      }
    }

    const { projectId, projectWorkspaceId, executionWorkspaceId } = await resolveGenerationTargetProject(sel);
    const scopeSnapshot = await buildScopeSnapshot(sel, existing?.lastGeneratedAt ?? null);
    const createdAt = new Date();
    const generationVersion = existing?.generatingIssueId ?? existing?.updatedAt.toISOString() ?? "initial";
    let issueDeduplicated = false;
    // SUP-17156: mint the issue's own UUID up front so the token block is correct
    // in the single insert. The previous create-with-null-then-backfill update
    // left the assigned issue briefly carrying an unsatisfiable token (and the
    // backfill's silent `?? created` fallback could ship it that way for good).
    const generationIssueId = randomUUID();
    const description = generationIssueDescription(sel, scopeSnapshot, generationIssueId);
    assertSummaryGenerationTokenMinted(description, generationIssueId);
    // Project scope only. Passing the null workspace ids is an explicit override
    // that skips the record-only git_worktree default; it does not by itself
    // leave the shared checkout. Choose a non-git cwd, and do not omit the keys.
    const projectSummaryChoice = sel.scopeKind === "project" && projectId
      ? await chooseProjectSummaryWorkspace(db, {
          companyId: sel.companyId,
          projectId,
          agentId: summarizerAgentId,
          issueId: generationIssueId,
        })
      : null;
    const created = await issuesSvc.create(sel.companyId, {
      id: generationIssueId,
      projectId,
      projectWorkspaceId,
      executionWorkspaceId,
      ...(projectSummaryChoice?.kind === "agent_default"
        ? {
            executionWorkspacePreference: "agent_default" as const,
            // The heartbeat mode resolver reads settings, not the preference:
            // without this the card resolves the project/operator isolated
            // default and gets its own git_worktree.
            executionWorkspaceSettings: { mode: "agent_default" as const },
          }
        : {}),
      title: generationIssueTitle(sel, createdAt),
      description,
      status: "todo",
      priority: "medium",
      deliveryRequirement: "record_only",
      assigneeAgentId: projectSummaryChoice?.kind === "dedicated_non_git"
        ? null
        : summarizerAgentId,
      createdByAgentId: actor.agentId ?? null,
      createdByUserId: actor.userId ?? null,
      hiddenAt: createdAt,
      idempotencyKey: [
        "summary-slot-generation",
        sel.scopeKind,
        sel.scopeId ?? "global",
        sel.slotKey,
        generationVersion,
      ].join(":"),
      onDeduplicated: (reason) => {
        issueDeduplicated = reason === "idempotency_key";
      },
      executionPolicySeatRules: "warn",
    });
    let generationIssue: NonNullable<Awaited<ReturnType<typeof issuesSvc.getById>>> = created;
    if (
      projectSummaryChoice?.kind === "dedicated_non_git" &&
      created.id === generationIssueId &&
      projectId
    ) {
      try {
        await bindDedicatedNonGitSummaryWorkspace(db, issuesSvc.update, {
          companyId: sel.companyId,
          projectId,
          issueId: created.id,
          assigneeAgentId: summarizerAgentId,
        });
        const persisted = await issuesSvc.getById(created.id);
        if (!persisted) {
          throw unprocessable("Provisioned summary generation card was not found", {
            code: "summary_generation_issue_missing",
            generationIssueId: created.id,
          });
        }
        generationIssue = persisted;
      } catch (error) {
        const persisted = await issuesSvc.getById(created.id);
        if (
          persisted?.assigneeAgentId === summarizerAgentId &&
          persisted.executionWorkspaceId
        ) {
          generationIssue = persisted;
        } else {
          await issuesSvc.remove(created.id);
          throw error;
        }
      }
    }
    if (created.id !== generationIssueId) {
      // Idempotency dedup returned a pre-existing issue; backfill its own id into
      // that issue's token block before it can be acted on.
      const backfilled = await issuesSvc.update(created.id, {
        description: generationIssueDescription(sel, scopeSnapshot, created.id),
      });
      if (!backfilled) {
        throw unprocessable("Summary generation token backfill did not land", {
          code: "summary_generation_backfill_failed",
          generationIssueId: created.id,
        });
      }
      assertSummaryGenerationTokenMinted(backfilled.description, backfilled.id);
    } else {
      assertSummaryGenerationTokenMinted(generationIssue.description, generationIssue.id);
    }

    const slotRow = await upsertSlot(sel, {
      status: "generating",
      failureReason: null,
      generatingIssueId: generationIssue.id,
    });

    return {
      slot: mapSlot(slotRow),
      generatingIssue: {
        id: generationIssue.id,
        identifier: generationIssue.identifier ?? null,
        title: generationIssue.title,
        status: generationIssue.status as IssueStatus,
        assigneeAgentId: generationIssue.assigneeAgentId ?? null,
      },
      alreadyGenerating: issueDeduplicated,
    };
  }

  async function assertSummarizerWriter(
    sel: ResolvedSelector,
    slotRow: SummarySlotRow | null,
    input: { generationIssueId?: string | null },
    actor: SummaryWriteActor,
  ): Promise<void> {
    if (!actor.agentId) {
      throw forbidden("Only the Summarizer built-in agent may write summaries");
    }
    const agent = await agents.getById(actor.agentId);
    if (!agent || agent.companyId !== sel.companyId) {
      throw forbidden("Only the Summarizer built-in agent may write summaries");
    }
    const marker = readBuiltInAgentMarker(agent.metadata);
    if (marker?.key !== SUMMARIZER_BUILT_IN_KEY) {
      throw forbidden("Only the Summarizer built-in agent may write summaries");
    }

    // The write must originate from the linked, in-flight generation task.
    const generationIssueId = input.generationIssueId ?? null;
    if (!generationIssueId) {
      throw forbidden("Summary writes must identify the active generation task");
    }
    if (!slotRow?.generatingIssueId) {
      throw forbidden("Summary write is unavailable; ask a board operator to re-generate the summary");
    }
    if (slotRow.generatingIssueId !== generationIssueId) {
      throw forbidden("Summary write does not match the active generation task");
    }
    const issueRef = await loadIssueRef(sel.companyId, generationIssueId);
    if (!issueRef.row) {
      throw forbidden("Linked generation task not found");
    }
    if (!isIssueActive(issueRef.row)) {
      throw forbidden("Summary write is not available from a terminal generation task");
    }
    const payloadMatch = issueRef.row.description?.match(/```json\n([\s\S]*?)\n```/);
    let payload: Record<string, unknown> | null = null;
    try {
      payload = payloadMatch ? (JSON.parse(payloadMatch[1]) as Record<string, unknown>) : null;
    } catch {
      payload = null;
    }
    if (
      payload?.generationIssueId !== generationIssueId ||
      payload.scopeKind !== sel.scopeKind ||
      (payload.scopeId ?? null) !== sel.scopeId ||
      payload.slotKey !== sel.slotKey
    ) {
      throw forbidden("Generation task does not target this summary slot");
    }
    const runId = actor.runId ?? null;
    if (!runId) {
      throw forbidden("Summary write must run from the linked generation task");
    }
    const ownedRun = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.id, runId),
          eq(heartbeatRuns.companyId, sel.companyId),
          eq(heartbeatRuns.agentId, actor.agentId),
        ),
      )
      .then((rows) => rows[0] ?? null);
    if (!ownedRun) {
      throw forbidden("Summary write must run from the linked generation task");
    }
    const runMatches = (issueRef.row.executionRunId ?? issueRef.row.checkoutRunId) === runId;
    if (!runMatches) {
      throw forbidden("Summary write must run from the linked generation task");
    }
  }

  async function write(
    input: SummarySlotSelectorInput & {
      markdown: string;
      title?: string | null;
      changeSummary?: string | null;
      baseRevisionId?: string | null;
      generationIssueId?: string | null;
      model?: string | null;
    },
    actor: SummaryWriteActor,
  ): Promise<WriteSummarySlotResponse> {
    const sel = resolveSelector(input);
    await assertTargetVisible(sel);
    const slotRow = await findSlotRow(sel);
    await assertSummarizerWriter(sel, slotRow, input, actor);

    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const currentGenerationIssue = await tx
        .select({ checkoutRunId: issues.checkoutRunId, executionRunId: issues.executionRunId })
        .from(issues)
        .where(and(eq(issues.id, input.generationIssueId!), eq(issues.companyId, sel.companyId)))
        .for("update")
        .then((rows) => rows[0] ?? null);

      // The linked slot row is the serialization boundary for document
      // revision allocation. Hold a row lock so concurrent writers for the
      // same slot queue up and re-read the latest document state only after
      // the lock is acquired; otherwise two writers both read the same
      // latestRevisionNumber, both compute the same next revision, and one's
      // insert leaks as an uncontrolled document_revisions_document_revision_uq
      // violation instead of a deterministic, serialized result.
      const currentSlot = slotRow
        ? await tx
            .select()
            .from(summarySlots)
            .where(eq(summarySlots.id, slotRow.id))
            .for("update")
            .then((rows) => rows[0] ?? null)
        : null;
      if (!currentSlot || currentSlot.generatingIssueId !== input.generationIssueId) {
        throw conflict("Summary generation was superseded by a newer task");
      }

      const runStillMatches =
        (currentGenerationIssue?.executionRunId ?? currentGenerationIssue?.checkoutRunId ?? null) === actor.runId;
      if (!runStillMatches) {
        throw forbidden("Summary write must run from the linked generation task");
      }

      let documentRow: typeof documents.$inferSelect;

      let revisionRow: typeof documentRevisions.$inferSelect;

      const existingDocument = currentSlot?.documentId
        ? await tx
            .select()
            .from(documents)
            .where(and(eq(documents.id, currentSlot.documentId), eq(documents.companyId, sel.companyId)))
            .then((rows) => rows[0] ?? null)
        : null;

      if (existingDocument) {
        if (input.baseRevisionId && input.baseRevisionId !== existingDocument.latestRevisionId) {
          throw conflict("Summary was updated by someone else", {
            currentRevisionId: existingDocument.latestRevisionId,
          });
        }
        const nextRevisionNumber = existingDocument.latestRevisionNumber + 1;
        [revisionRow] = await tx
          .insert(documentRevisions)
          .values({
            companyId: sel.companyId,
            documentId: existingDocument.id,
            revisionNumber: nextRevisionNumber,
            title: input.title ?? null,
            format: DEFAULT_SUMMARY_FORMAT,
            body: input.markdown,
            changeSummary: input.changeSummary ?? null,
            createdByAgentId: actor.agentId ?? null,
            createdByRunId: actor.runId ?? null,
            createdAt: now,
          })
          .returning();
        [documentRow] = await tx
          .update(documents)
          .set({
            title: input.title ?? null,
            format: DEFAULT_SUMMARY_FORMAT,
            latestBody: input.markdown,
            latestRevisionId: revisionRow.id,
            latestRevisionNumber: nextRevisionNumber,
            updatedByAgentId: actor.agentId ?? null,
            updatedAt: now,
          })
          .where(eq(documents.id, existingDocument.id))
          .returning();
      } else {
        [documentRow] = await tx
          .insert(documents)
          .values({
            companyId: sel.companyId,
            title: input.title ?? null,
            format: DEFAULT_SUMMARY_FORMAT,
            latestBody: input.markdown,
            latestRevisionId: null,
            latestRevisionNumber: 1,
            createdByAgentId: actor.agentId ?? null,
            updatedByAgentId: actor.agentId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        [revisionRow] = await tx
          .insert(documentRevisions)
          .values({
            companyId: sel.companyId,
            documentId: documentRow.id,
            revisionNumber: 1,
            title: input.title ?? null,
            format: DEFAULT_SUMMARY_FORMAT,
            body: input.markdown,
            changeSummary: input.changeSummary ?? null,
            createdByAgentId: actor.agentId ?? null,
            createdByRunId: actor.runId ?? null,
            createdAt: now,
          })
          .returning();
        [documentRow] = await tx
          .update(documents)
          .set({ latestRevisionId: revisionRow.id })
          .where(eq(documents.id, documentRow.id))
          .returning();
      }

      // The slot update keeps the generation link intact: the write's WHERE
      // clause pins it to the active generation task so a concurrent supersede
      // makes the update match 0 rows and fail closed.
      const slotPatch = {
        documentId: documentRow.id,
        status: "generating" as const,
        failureReason: null,
        lastGeneratedAt: now,
        lastGeneratedByAgentId: actor.agentId ?? null,
        lastModel: input.model ?? null,
        updatedAt: now,
      };

      const [nextSlot] = await tx
        .update(summarySlots)
        .set(slotPatch)
        .where(
          and(
            eq(summarySlots.id, currentSlot.id),
            eq(summarySlots.generatingIssueId, input.generationIssueId!),
          ),
        )
        .returning();
      if (!nextSlot) {
        throw conflict("Summary generation was superseded by a newer task");
      }

      return { slot: nextSlot, document: documentRow, revision: revisionRow };
    });

    return {
      slot: mapSlot(result.slot),
      document: mapDocument(result.document),
      revision: mapRevision(result.revision),
    };
  }

  return {
    getSlot,
    listRevisions,
    generate,
    write,
  };
}
