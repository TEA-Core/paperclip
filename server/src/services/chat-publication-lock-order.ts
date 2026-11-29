import { and, asc, eq, type SQL } from "drizzle-orm";
import {
  chatConversations,
  chatEndpoints,
  chatPublications,
  type Db,
} from "@paperclipai/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The one row-lock order for chat publication writers: the endpoint, then the
 * conversation, then the publications in ascending id order.
 *
 * Every transaction that locks or writes a publication and also locks or
 * writes its endpoint or conversation (including foreign-key checks from
 * message-link inserts) calls this before any of those row locks, and passes
 * every publication it will lock or write, including siblings that a task
 * control cancels. Later re-reads of the same rows in that transaction then
 * cannot change the order.
 *
 * Two writers that take these rows in different orders deadlock. Postgres
 * then aborts one of them; when that is the commit of a message the provider
 * already accepted, Paperclip records a delivered message as
 * delivery_unknown.
 *
 * The endpoint takes FOR NO KEY UPDATE, the strength the publication writers
 * already take on it. `conversationLock` is the strength the caller needs on
 * the conversation for the rest of its transaction. The publications take
 * FOR UPDATE. Returns the ids of the locked publications in lock order.
 */
export async function lockPublicationScope(
  tx: Tx,
  scope: { endpointId: string; conversationId: string },
  conversationLock: "key share" | "no key update" | "update",
  publications: SQL | undefined,
  options: { noWait?: boolean } = {},
): Promise<string[]> {
  const wait = options.noWait ? { noWait: true as const } : undefined;
  await tx
    .select({ id: chatEndpoints.id })
    .from(chatEndpoints)
    .where(eq(chatEndpoints.id, scope.endpointId))
    .for("no key update", wait);
  await tx
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(eq(chatConversations.id, scope.conversationId))
    .for(conversationLock, wait);
  const locked = await tx
    .select({ id: chatPublications.id })
    .from(chatPublications)
    .where(
      and(
        eq(chatPublications.endpointId, scope.endpointId),
        eq(chatPublications.conversationId, scope.conversationId),
        publications,
      ),
    )
    .orderBy(asc(chatPublications.id))
    .for("update", wait);
  return locked.map((row) => row.id);
}
