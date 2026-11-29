import { eq } from "drizzle-orm";
import { chatConversations, chatEndpoints, type Db } from "@paperclipai/db";

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * The one row-lock order for chat publication writers: the publication row
 * first, then its endpoint, then its conversation.
 *
 * Every transaction that settles a publication and also locks or writes both
 * its endpoint and its conversation calls this after it holds the
 * publication row and before any other endpoint or conversation access,
 * including foreign-key checks from message-link inserts. Later re-reads of
 * the same rows in that transaction then cannot change the order.
 *
 * Two writers that take these rows in different orders deadlock. Postgres
 * then aborts one of them; when that is the commit of a message the provider
 * already accepted, Paperclip records a delivered message as
 * delivery_unknown.
 *
 * The endpoint takes FOR NO KEY UPDATE, the strength the publication writers
 * already take on it. `conversationLock` is the strength the caller needs on
 * the conversation for the rest of its transaction.
 */
export async function lockPublicationEndpointThenConversation(
  tx: Tx,
  scope: { endpointId: string; conversationId: string },
  conversationLock: "key share" | "no key update" | "update",
): Promise<void> {
  await tx
    .select({ id: chatEndpoints.id })
    .from(chatEndpoints)
    .where(eq(chatEndpoints.id, scope.endpointId))
    .for("no key update");
  await tx
    .select({ id: chatConversations.id })
    .from(chatConversations)
    .where(eq(chatConversations.id, scope.conversationId))
    .for(conversationLock);
}
