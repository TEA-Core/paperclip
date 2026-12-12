import { randomUUID } from "node:crypto";
import { authUsers, companyMemberships, type Db } from "@paperclipai/db";

/** Seed the identity and active company membership required by a real human addressee. */
export async function seedReachableUser(db: Db, companyId: string, userId: string) {
  const now = new Date();
  await db.insert(authUsers).values({
    id: userId,
    name: `Fixture user ${userId}`,
    email: `fixture-${randomUUID()}@example.test`,
    createdAt: now,
    updatedAt: now,
  }).onConflictDoNothing();
  await db.insert(companyMemberships).values({
    companyId,
    principalType: "user",
    principalId: userId,
    status: "active",
    membershipRole: "member",
  }).onConflictDoNothing();
}
