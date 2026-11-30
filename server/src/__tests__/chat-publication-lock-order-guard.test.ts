import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { findConversationBeforeIssueLocks } from "./helpers/chat-lock-order-scan.js";

const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function listServerSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__" && entry.name !== "node_modules") out.push(...listServerSources(full));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) out.push(full);
  }
  return out.sort();
}

/**
 * Writers that lock a conversation before an issue today, one entry per
 * violation. The guard found them when it was added; they are recorded as audit
 * finding F5 in doc/chat-publication-lock-order-audit-2026-11-29.md and are the
 * only ones allowed. A new writer is not added here: it takes the documented
 * order. Removing a writer's wrong order requires removing its entry (the
 * "stale" test).
 */
const KNOWN_WRONG_ORDER_WRITERS = [
  "services/chat-channels.ts handleDiscordNativeCommand",
  "services/chat-channels.ts stageSlackSessionStop",
];

const scan = (source: string) => findConversationBeforeIssueLocks("synthetic.ts", source);

describe("chat publication lock order: endpoint, issue, conversation", () => {
  const serverViolations = () =>
    listServerSources(srcRoot).flatMap((file) =>
      findConversationBeforeIssueLocks(path.relative(srcRoot, file), readFileSync(file, "utf8")),
    );

  it("finds no writer outside the known list that locks the conversation before the issue", () => {
    // A hit names the conversation lock and the issue lock that follows it.
    // Fix the writer: lock the endpoint, then the issue, then the conversation
    // (re-read it FOR SHARE after the issue, as processSlackSessionStop does).
    const allowed = [...KNOWN_WRONG_ORDER_WRITERS];
    const unexpected = serverViolations().filter((v) => {
      const at = allowed.indexOf(`${v.file} ${v.writer}`);
      if (at < 0) return true;
      allowed.splice(at, 1);
      return false;
    });
    expect(unexpected).toEqual([]);
  });

  it("keeps the known list stale-free: every entry still locks in the wrong order", () => {
    const found = serverViolations().map((v) => `${v.file} ${v.writer}`);
    expect(found.sort()).toEqual([...KNOWN_WRONG_ORDER_WRITERS].sort());
  });

  describe("flags a writer that locks the conversation before the issue", () => {
    it("through lockPublicationScope with a conversation id", () => {
      const violations = scan(`
        async function wrongOrder(db, scope, issueId) {
          await db.transaction(async (tx) => {
            await lockPublicationScope(tx, { endpointId: scope.endpointId, conversationId: scope.conversationId }, "no key update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          });
        }
      `);
      expect(violations).toHaveLength(1);
      expect(violations[0]!.conversationLine).toBeLessThan(violations[0]!.issueLine);
    });

    it("through lockPublicationScopes with conversation ids", () => {
      expect(
        scan(`
          async function wrongOrder(tx, ids, issueId) {
            await lockPublicationScopes(tx, { endpointIds: ids.endpoints, conversationIds: ids.conversations }, "share");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          }
        `),
      ).toHaveLength(1);
    });

    it("through a drizzle conversation lock", () => {
      expect(
        scan(`
          const settle = async (tx, conversationId, issueId) => {
            await tx.select().from(chatConversations).where(eq(chatConversations.id, conversationId)).for("update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          };
        `),
      ).toHaveLength(1);
    });

    it("through a local conversation query builder", () => {
      expect(
        scan(`
          async function wrongOrder(tx, conversationId, issueId) {
            const conversationQuery = () => tx.select().from(chatConversations).where(eq(chatConversations.id, conversationId));
            await conversationQuery().for("share");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          }
        `),
      ).toHaveLength(1);
    });

    it("through a raw SQL lock", () => {
      expect(
        scan(`
          async function wrongOrder(tx, conversationId, issueId) {
            await tx.execute(sql\`select id from chat_conversations where id = \${conversationId} for update\`);
            await tx.execute(sql\`select id from issues where id = \${issueId} for update\`);
          }
        `),
      ).toHaveLength(1);
    });

    it("names the writer", () => {
      const [violation] = scan(`
        async function stageSomething(tx, conversationId, issueId) {
          await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
          await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
        }
      `);
      expect(violation).toMatchObject({ file: "synthetic.ts", writer: "stageSomething" });
    });

    it("names the enclosing writer, not an earlier declared function", () => {
      const violations = scan(`
        async function stageSomething(tx) {
          return tx;
        }
        const settleLater = async (tx, conversationId, issueId): Promise<void> => {
          await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
          await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
        };
        const handlers = {
          stopLater(tx, conversationId, issueId) {
            return db.transaction(async (inner) => {
              await lockPublicationScope(inner, { endpointId: "e", conversationId }, "update");
              await inner.select().from(issues).where(eq(issues.id, issueId)).for("update");
            });
          },
        };
      `);
      expect(violations.map((v) => v.writer)).toEqual(["settleLater", "stopLater"]);
    });

    it("once per transaction callback in the same writer", () => {
      const violations = scan(`
        async function stageSomething(db, conversationId, issueId) {
          await db.transaction(async (tx) => {
            await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          });
          await db.transaction(async (tx) => {
            await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          });
        }
      `);
      expect(violations.map((v) => v.writer)).toEqual(["stageSomething", "stageSomething"]);
    });

    it("through an issue lock whose noWait option is not true", () => {
      expect(
        scan(`
          async function maybeWait(tx, conversationId, issueId, nonblocking) {
            await tx.select().from(chatConversations).where(eq(chatConversations.id, conversationId)).for("update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update", { noWait: nonblocking });
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update", { noWait: false });
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update", nonblocking ? { noWait: true } : undefined);
          }
        `),
      ).toHaveLength(1);
      expect(
        scan(`
          async function maybeWait(tx, conversationId, issueId, nonblocking) {
            await tx.select().from(chatConversations).where(eq(chatConversations.id, conversationId)).for("update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update", nonblocking ? { noWait: true } : undefined);
          }
        `),
      ).toHaveLength(1);
    });

    it("through a raw issue lock that mentions nowait outside its lock clause", () => {
      expect(
        scan(`
          async function rawWait(tx, conversationId, issueId) {
            await tx.execute(sql\`select id from chat_conversations where id = \${conversationId} for update\`);
            await tx.execute(sql\`select id, 'nowait' as note from issues where id = \${issueId} for update\`);
          }
        `),
      ).toHaveLength(1);
    });

    it("through a join that locks the conversation", () => {
      expect(
        scan(`
          async function wrongOrder(tx, issueId) {
            await tx.select().from(chatConversations).innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId)).for("update");
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
          }
        `),
      ).toHaveLength(1);
    });
  });

  describe("accepts the documented order", () => {
    it("endpoint through the helper, issue, then a FOR SHARE conversation re-read (processSlackSessionStop)", () => {
      expect(
        scan(`
          async function stop(db, current, issueId) {
            await db.transaction(async (tx) => {
              await lockPublicationScope(tx, { endpointId: current.endpointId, conversationId: null }, "no key update");
              const conversationQuery = () => tx.select().from(chatConversations).where(eq(chatConversations.id, current.conversationId));
              await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
              await conversationQuery().for("share");
            });
          }
        `),
      ).toEqual([]);
    });

    it("a join that locks only the endpoint, then the issue (settleSlackConversation)", () => {
      expect(
        scan(`
          async function settle(db, issueId) {
            await db.transaction(async (tx) => {
              await tx.select().from(chatConversations).innerJoin(chatEndpoints, eq(chatEndpoints.id, chatConversations.endpointId)).for("no key update", { of: chatEndpoints });
              await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
              await tx.update(chatConversations).set({ state: "completed" });
            });
          }
        `),
      ).toEqual([]);
    });

    it("an issue lock that never waits (noWait)", () => {
      expect(
        scan(`
          async function noWaitIssue(tx, conversationId, issueId) {
            await tx.select().from(chatConversations).where(eq(chatConversations.id, conversationId)).for("update", { noWait: true });
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("share", { noWait: true });
          }
        `),
      ).toEqual([]);
    });

    it("a conversation lock in a different transaction than the issue lock", () => {
      expect(
        scan(`
          async function twoTransactions(db, conversationId, issueId) {
            await db.transaction(async (tx) => {
              await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
            });
            await db.transaction(async (tx) => {
              await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
            });
          }
        `),
      ).toEqual([]);
    });

    it("an issue lock in a different statement scope than an `if` block", () => {
      expect(
        scan(`
          async function issueFirst(tx, conversationId, issueId) {
            await tx.select().from(issues).where(eq(issues.id, issueId)).for("update");
            if (conversationId) {
              await lockPublicationScope(tx, { endpointId: "e", conversationId }, "update");
            }
          }
        `),
      ).toEqual([]);
    });
  });

  it("throws rather than guesses when the lexer loses sync", () => {
    expect(() => scan("async function broken() { lockPublicationScope(tx, { conversationId: c }, 'update');")).toThrow(
      /unbalanced/,
    );
  });
});
