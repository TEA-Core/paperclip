import { desc, eq } from "drizzle-orm";
import { issueComments, type Db } from "@paperclipai/db";
import type { IssueComment, IssueDeliveryRequirement } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { logActivityInTransactionBestEffort, type ActivityPublication } from "./activity-log.js";
import { evaluateDoneTierDeclaration, type DoneTierDeclarationResult } from "./done-transition-guard.js";

// One observer for every service that commits a board actor's transition to
// done. It calls the agent tier evaluator and attempts the measurement on the
// caller's transaction. Evaluation and best-effort write failures are logged
// and swallowed: the close already decided, and observation must not change it.
export async function recordBoardCloseShadow(
  tx: Db,
  issue: {
    id: string;
    companyId: string;
    identifier: string | null;
    projectId?: string | null;
    projectWorkspaceId?: string | null;
    executionWorkspaceId?: string | null;
    deliveryRequirement?: IssueDeliveryRequirement | null;
  },
  input: {
    tierResult?: DoneTierDeclarationResult;
    commentBody?: string | null;
    runId?: string | null;
    decisionCarried?: boolean;
    allowTier0DecisionOnly?: boolean;
    zeroDeltaRecheckedAtWrite?: boolean;
  },
  postCommitPublications: ActivityPublication[],
): Promise<void> {
  try {
    const tierResult = input.tierResult ?? await tx.transaction((savepoint) => evaluateDoneTierDeclaration(
      savepoint as unknown as Db,
      issue,
      input.commentBody ?? null,
      input.runId ?? null,
      async (issueId) => {
        const rows = await savepoint.select({
          id: issueComments.id,
          body: issueComments.body,
          createdByRunId: issueComments.createdByRunId,
          derivedCreatedByRunId: issueComments.derivedCreatedByRunId,
        }).from(issueComments).where(eq(issueComments.issueId, issueId))
          .orderBy(desc(issueComments.createdAt)).limit(100);
        // The evaluator reads only body and the two run ids.
        return rows as IssueComment[];
      },
      null,
      null,
      {
        allowTier0DecisionOnly: input.allowTier0DecisionOnly === true,
        zeroDeltaRecheckedAtWrite: input.zeroDeltaRecheckedAtWrite === true,
        shadowNoCommentReviewDecision:
          issue.deliveryRequirement === "record_only" && input.decisionCarried === true,
      },
    ));
    const wouldAccept = tierResult.allowed && (
      tierResult.tier === "tier0" || tierResult.tier === "tier1" || tierResult.tier === "tier2" || tierResult.skipped
    );
    await logActivityInTransactionBestEffort(tx, {
      companyId: issue.companyId,
      actorType: "system",
      actorId: "done-transition-guard",
      agentId: null,
      runId: null,
      agentApiKeyId: null,
      action: "issue.board_close_shadow",
      entityType: "issue",
      entityId: issue.id,
      issueId: issue.id,
      details: {
        identifier: issue.identifier ?? null,
        outcome: wouldAccept ? "wouldAccept" : "wouldRefuse",
        refusalCode: wouldAccept ? null : (tierResult.code ?? "done_transition_missing_tier_declaration"),
        deliveryRequirement: issue.deliveryRequirement ?? null,
      },
    }, postCommitPublications);
  } catch (err) {
    logger.error(
      { err, issueId: issue.id, companyId: issue.companyId },
      "board close shadow observation failed; close proceeds unchanged",
    );
  }
}
