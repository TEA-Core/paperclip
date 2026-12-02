import { and, asc, eq, inArray, type SQL } from "drizzle-orm";
import {
  chatConversations,
  chatEndpoints,
  chatPublications,
  type Db,
} from "@paperclipai/db";

type Tx = Pick<Db, "select">;
type ConversationLock = "key share" | "no key update" | "update";

/**
 * The one row-lock order for chat writers: endpoints, then conversations,
 * then publications, each class in ascending id order.
 *
 * Every transaction that locks or writes more than one of these rows calls
 * this (or lockPublicationScope) before the first of them. That includes the
 * KEY SHARE locks that foreign-key checks take when the transaction inserts a
 * publication, message link, action, delivery, or lease, and siblings that a
 * task control cancels. The caller passes every existing publication it will
 * lock or write. Later re-reads of the same rows in that transaction then
 * cannot change the order.
 *
 * Two writers that take these rows in different orders deadlock. Postgres
 * then aborts one of them; when that is the commit of a message the provider
 * already accepted, Paperclip records a delivered message as
 * delivery_unknown.
 *
 * Endpoints take FOR NO KEY UPDATE, the strength the publication writers take
 * on them. A writer that already holds a lock that endpoint writers take after
 * the endpoint (an issue row, for example) omits its endpoints: it may then
 * touch an endpoint only through foreign-key KEY SHARE, which no publication
 * writer blocks. `conversationLock` is the strength the caller needs on the
 * conversations for the rest of its transaction. Publications take FOR
 * UPDATE; without `publications` the call locks none. Returns the ids of the
 * locked publications in lock order.
 */
export async function lockPublicationScopes(
  tx: Tx,
  scopes: { endpointIds: string[]; conversationIds: string[] },
  conversationLock: ConversationLock,
  publications?: SQL,
  options: { noWait?: boolean } = {},
): Promise<string[]> {
  const wait = options.noWait ? { noWait: true as const } : undefined;
  const endpointIds = [...new Set(scopes.endpointIds)];
  const conversationIds = [...new Set(scopes.conversationIds)];
  if (endpointIds.length > 0)
    await tx
      .select({ id: chatEndpoints.id })
      .from(chatEndpoints)
      .where(inArray(chatEndpoints.id, endpointIds))
      .orderBy(asc(chatEndpoints.id))
      .for("no key update", wait);
  if (conversationIds.length > 0)
    await tx
      .select({ id: chatConversations.id })
      .from(chatConversations)
      .where(inArray(chatConversations.id, conversationIds))
      .orderBy(asc(chatConversations.id))
      .for(conversationLock, wait);
  if (!publications) return [];
  const locked = await tx
    .select({ id: chatPublications.id })
    .from(chatPublications)
    .where(publications)
    .orderBy(asc(chatPublications.id))
    .for("update", wait);
  return locked.map((row) => row.id);
}

/**
 * lockPublicationScopes for one endpoint and conversation; `publications`
 * selects within that conversation. A null conversation locks only the
 * endpoint, for endpoint-wide writers.
 */
export async function lockPublicationScope(
  tx: Tx,
  scope: { endpointId: string; conversationId: string | null },
  conversationLock: ConversationLock,
  publications?: SQL,
  options: { noWait?: boolean } = {},
): Promise<string[]> {
  const { endpointId, conversationId } = scope;
  return lockPublicationScopes(
    tx,
    {
      endpointIds: [endpointId],
      conversationIds: conversationId === null ? [] : [conversationId],
    },
    conversationLock,
    conversationId === null || !publications
      ? undefined
      : and(
          eq(chatPublications.endpointId, endpointId),
          eq(chatPublications.conversationId, conversationId),
          publications,
        ),
    options,
  );
}
