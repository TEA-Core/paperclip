import { and, eq, inArray } from "drizzle-orm";
import { statusCards, statusCardUpdates, type Db } from "@paperclipai/db";

/**
 * A status-card compile or rebuild/update task may close without a repository
 * tier declaration only when the server has recorded that task's summary write
 * and the card is no longer claiming the task.
 *
 * Both facts are written by the status-card service, not by the close request:
 * `status_card_updates` is inserted or finished by the query/summary writers,
 * and `status_cards.generating_issue_id` is set when the server creates the
 * task and cleared in the same transaction as a successful summary write.
 * A title, an origin field, or any other close-request value is not consulted.
 */
export async function statusCardGenerationDeliverableWritten(
  db: Pick<Db, "select">,
  issue: { id: string; companyId: string },
): Promise<boolean> {
  const updates = await db
    .select({
      cardId: statusCardUpdates.cardId,
      kind: statusCardUpdates.kind,
      status: statusCardUpdates.status,
      finishedAt: statusCardUpdates.finishedAt,
    })
    .from(statusCardUpdates)
    .where(eq(statusCardUpdates.generationIssueId, issue.id));
  const contentWrites = updates.filter((row) =>
    (row.kind === "full" || row.kind === "incremental") && row.status === "ok" && row.finishedAt !== null,
  );
  if (contentWrites.length === 0) return false;

  const cardIds = [...new Set(contentWrites.map((row) => row.cardId))];
  const cards = await db
    .select({
      id: statusCards.id,
      generatingIssueId: statusCards.generatingIssueId,
    })
    .from(statusCards)
    .where(and(
      eq(statusCards.companyId, issue.companyId),
      inArray(statusCards.id, cardIds),
    ));
  if (cards.length === 0) return false;
  if (cards.some((card) => card.generatingIssueId === issue.id)) return false;
  const owned = new Set(cards.map((card) => card.id));
  return contentWrites.some((row) => owned.has(row.cardId));
}
