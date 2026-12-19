import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "../../__tests__/helpers/external-test-database.js";
import {
  insertHistoricalRun,
  insertLiveRun,
  lockIssueForLiveRunInsert,
  resolveDurableScopeBinding,
  resolveLiveRunIssueBinding,
  withAlreadyHeldIssueGuard,
  statusCasGuard,
  updateIssueForSelfDeclaredLiveRun,
  unboundLiveRun,
  type LiveRunInsertValues,
  type IssueLockToken,
  type StatusCasProof,
} from "./live-run-insert.js";

const external = resolveExternalTestDatabaseUrl("PAPERCLIP_LIVE_RUN_INSERT_TEST_DATABASE_URL");
const support = external ? { supported: true as const } : await getEmbeddedPostgresTestSupport();
if (!support.supported) console.warn(`Skipping live-run insert guard tests: ${support.reason}`);

function defer() {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe.skipIf(!support.supported)("live run insert guard", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;

  beforeAll(async () => {
    if (!external) database = await startEmbeddedPostgresTestDatabase("paperclip-live-run-insert");
    db = createDb(external ?? database!.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await database?.cleanup();
  });

  beforeEach(async () => {
    await db.execute(sql`truncate table companies restart identity cascade`);
  });

  async function fixture() {
    const [company] = await db.insert(companies).values({ name: "Lock co", issuePrefix: "LK" }).returning();
    const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Lock agent" }).returning();
    const [issue] = await db.insert(issues).values({ companyId: company.id, title: "Locked task", status: "todo" }).returning();
    const [other] = await db.insert(issues).values({ companyId: company.id, title: "Other task", status: "todo" }).returning();
    return { company, agent, issue, other };
  }

  function values(
    companyId: string,
    agentId: string,
    patch: Partial<LiveRunInsertValues> = {},
  ): LiveRunInsertValues {
    return {
      companyId,
      agentId,
      invocationSource: "automation",
      triggerDetail: "system",
      status: "queued",
      ...patch,
    };
  }

  it("inserts a live run only with a lock token from the same transaction", async () => {
    const { company, agent, issue } = await fixture();
    const run = await db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, issue.id, (token) =>
      insertLiveRun(tx, { kind: "issue-lock", token }, values(company.id, agent.id, {
        scopeKind: "issue",
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
      })),
    ));
    const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    expect(stored?.status).toBe("queued");
    expect(stored?.issueId).toBe(issue.id);
  });

  it("accepts mixed-case UUID identities across the issue lock and binding", async () => {
    const { company, agent, issue } = await fixture();
    const run = await db.transaction((tx) => lockIssueForLiveRunInsert(
      tx,
      company.id,
      issue.id.toUpperCase(),
      (token) => insertLiveRun(tx, { kind: "issue-lock", token }, values(company.id, agent.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id.toUpperCase() },
      })),
    ));
    expect(run.issueId).toBe(issue.id);
  });

  it("refuses a forged token, a token from another transaction, and a token for another issue", async () => {
    const { company, agent, issue, other } = await fixture();
    const forged = {} as unknown as IssueLockToken;
    await expect(db.transaction(async (tx) => insertLiveRun(
      tx,
      { kind: "issue-lock", token: forged },
      values(company.id, agent.id, { issueId: issue.id, contextSnapshot: { issueId: issue.id } }),
    ))).rejects.toMatchObject({ name: "LiveRunInsertRefusedError", code: "forged_issue_lock" });

    const foreign = await db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, issue.id, async (token) => token));
    await expect(db.transaction(async (tx) => insertLiveRun(
      tx,
      { kind: "issue-lock", token: foreign },
      values(company.id, agent.id, { issueId: issue.id, contextSnapshot: { issueId: issue.id } }),
    ))).rejects.toMatchObject({ code: "forged_issue_lock" });

    await expect(db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, other.id, (token) =>
      insertLiveRun(tx, { kind: "issue-lock", token }, values(company.id, agent.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
      })),
    ))).rejects.toMatchObject({ code: "token_issue_mismatch" });
  });

  it("refuses a missing issue, a company mismatch, and an issue lock with no binding", async () => {
    const { company, agent, issue } = await fixture();
    await expect(db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, randomUUID(), async () => undefined)))
      .rejects.toMatchObject({ code: "issue_not_found" });
    await expect(db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, issue.id, (token) =>
      insertLiveRun(tx, { kind: "issue-lock", token }, values(company.id, agent.id)),
    ))).rejects.toMatchObject({ code: "issue_lock_without_binding" });
    const [otherCompany] = await db.insert(companies).values({ name: "Other co", issuePrefix: "OC" }).returning();
    await expect(db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, issue.id, (token) =>
      insertLiveRun(tx, { kind: "issue-lock", token }, values(otherCompany.id, agent.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
      })),
    ))).rejects.toMatchObject({ code: "token_company_mismatch" });
  });

  it("refuses an autocommit client before issuing a lock token", async () => {
    const { company, agent, issue } = await fixture();
    let callbackCalled = false;
    await expect(lockIssueForLiveRunInsert(db, company.id, issue.id, async (token) => {
      callbackCalled = true;
      return insertLiveRun(db, { kind: "issue-lock", token }, values(company.id, agent.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
      }));
    })).rejects.toMatchObject({ code: "transaction_required" });
    expect(callbackCalled).toBe(false);
    const stored = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, issue.id));
    expect(stored).toHaveLength(0);
  });

  it("refuses disagreeing UUID bindings and classifies non-UUID nested bindings", () => {
    const issueId = "11111111-1111-4111-8111-111111111111";
    const otherId = "22222222-2222-4222-8222-222222222222";
    expect(resolveLiveRunIssueBinding({
      issueId,
      contextSnapshot: { issueId, paperclipIssue: { id: otherId } },
    })).toEqual({ kind: "conflict" });
    expect(resolveLiveRunIssueBinding({
      contextSnapshot: { paperclipIssue: { id: "not-a-uuid" } },
    })).toEqual({ kind: "unsupported" });
    expect(resolveLiveRunIssueBinding({
      issueId,
      contextSnapshot: { paperclipIssue: { id: "not-a-uuid" } },
    })).toEqual({ kind: "conflict" });
    const mixedCaseId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    expect(resolveLiveRunIssueBinding({
      issueId: mixedCaseId,
      contextSnapshot: { issueId: mixedCaseId.toUpperCase() },
    })).toEqual({ kind: "issue", issueId: mixedCaseId });
    expect(resolveLiveRunIssueBinding({})).toEqual({ kind: "none" });
  });

  it("accepts each unbound exemption and refuses a mismatched reason", async () => {
    const { company, agent, issue } = await fixture();
    const unbound = await insertLiveRun(db, unboundLiveRun("no_issue_binding"), values(company.id, agent.id, {
      scopeKind: "company",
    }));
    expect(unbound.issueId).toBeNull();

    const nested = await insertLiveRun(db, unboundLiveRun("unsupported_nested_binding"), values(company.id, agent.id, {
      contextSnapshot: { paperclipIssue: { id: "task-key" } },
    }));
    expect(nested.contextSnapshot).toMatchObject({ paperclipIssue: { id: "task-key" } });

    await expect(insertLiveRun(db, unboundLiveRun("no_issue_binding"), values(company.id, agent.id, {
      contextSnapshot: { paperclipIssue: { id: "task-key" } },
    }))).rejects.toMatchObject({ code: "unbound_reason_mismatch" });
    await expect(insertLiveRun(db, unboundLiveRun("unsupported_nested_binding"), values(company.id, agent.id)))
      .rejects.toMatchObject({ code: "unbound_reason_mismatch" });
    await expect(insertLiveRun(db, unboundLiveRun("no_issue_binding"), values(company.id, agent.id, {
      issueId: issue.id,
      contextSnapshot: { issueId: issue.id },
    }))).rejects.toMatchObject({ code: "unbound_with_binding" });
  });

  it("accepts a status-cas proof for the updated issue and refuses a forged or foreign proof", async () => {
    const { company, agent, issue, other } = await fixture();
    const run = await db.transaction(async (tx) => {
      const cas = await updateIssueForSelfDeclaredLiveRun(tx, {
        companyId: company.id, issueId: issue.id, agentId: agent.id,
        allowedStatuses: ["todo"], now: new Date(),
      });
      return insertLiveRun(tx, statusCasGuard(cas!.proof), values(company.id, agent.id, {
        status: "running",
        contextSnapshot: { issueId: issue.id },
      }));
    });
    expect(run.status).toBe("running");

    const forged = { id: issue.id, companyId: company.id } as unknown as StatusCasProof;
    await expect(db.transaction(async (tx) => insertLiveRun(
      tx,
      { kind: "status-cas", proof: forged },
      values(company.id, agent.id, { contextSnapshot: { issueId: issue.id } }),
    ))).rejects.toMatchObject({ code: "forged_status_cas" });

    await expect(db.transaction(async (tx) => {
      const cas = await updateIssueForSelfDeclaredLiveRun(tx, {
        companyId: company.id, issueId: other.id, agentId: agent.id,
        allowedStatuses: ["todo"], now: new Date(),
      });
      return insertLiveRun(tx, statusCasGuard(cas!.proof), values(company.id, agent.id, {
        status: "running",
        contextSnapshot: { issueId: issue.id },
      }));
    })).rejects.toMatchObject({ code: "token_issue_mismatch" });
  });

  it("refuses status-cas minting and acceptance on an autocommit client", async () => {
    const { company, agent, issue } = await fixture();
    const params = {
      companyId: company.id,
      issueId: issue.id,
      agentId: agent.id,
      allowedStatuses: ["todo"] as const,
      now: new Date(),
    };
    await expect(updateIssueForSelfDeclaredLiveRun(db, params))
      .rejects.toMatchObject({ code: "transaction_required" });
    const [unchanged] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(unchanged?.status).toBe("todo");

    const cas = await db.transaction((tx) => updateIssueForSelfDeclaredLiveRun(tx, params));
    await expect(insertLiveRun(db, statusCasGuard(cas!.proof), values(company.id, agent.id, {
      status: "running",
      contextSnapshot: { issueId: issue.id },
    }))).rejects.toMatchObject({ code: "transaction_required" });
    const stored = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.issueId, issue.id));
    expect(stored).toHaveLength(0);
  });

  it("refuses a live status through the historical insert and a terminal status through the live insert", async () => {
    const { company, agent } = await fixture();
    const historical = await insertHistoricalRun(db, {
      ...values(company.id, agent.id),
      status: "succeeded",
    });
    expect(historical.status).toBe("succeeded");
    await expect(insertHistoricalRun(db, {
      ...values(company.id, agent.id),
      status: "queued" as unknown as "succeeded",
    })).rejects.toMatchObject({ code: "historical_status_required" });
    await expect(insertHistoricalRun(db, {
      ...values(company.id, agent.id),
      status: "not-a-terminal-status" as unknown as "succeeded",
    })).rejects.toMatchObject({ code: "historical_status_required" });
    await expect(insertLiveRun(db, unboundLiveRun("no_issue_binding"), {
      ...values(company.id, agent.id),
      status: "failed" as unknown as "queued",
    })).rejects.toMatchObject({ code: "live_status_required" });
  });

  it("keeps a legacy context issue id without promoting it into a lock binding", async () => {
    const { company, agent } = await fixture();
    const legacyIssueId = "33333333-3333-4333-8333-333333333333";
    const stored = {
      issueId: null,
      contextSnapshot: { issueId: legacyIssueId, wakeReason: "native_runner_process_exited" },
    };
    expect(resolveLiveRunIssueBinding(stored)).toEqual({ kind: "issue", issueId: legacyIssueId });
    expect(resolveDurableScopeBinding(stored)).toEqual({ kind: "none" });
    const run = await insertLiveRun(db, unboundLiveRun("no_issue_binding"), values(company.id, agent.id, {
      scopeKind: "company",
      ...stored,
    }), "durable-scope");
    expect(run.issueId).toBeNull();
    expect(run.contextSnapshot).toMatchObject({ issueId: legacyIssueId });
  });

  it("holds the issue row for a claimed-held guard until the transaction ends", async () => {
    const { company, agent, issue } = await fixture();
    const locked = defer();
    const release = defer();
    const holder = db.transaction(async (tx) => {
      await withAlreadyHeldIssueGuard(tx, company.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
      }, async (guard) => {
        await insertLiveRun(tx, guard, values(company.id, agent.id, {
          issueId: issue.id,
          contextSnapshot: { issueId: issue.id },
        }));
        locked.resolve();
        await release.promise;
      });
    });
    await locked.promise;
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '200ms'`);
      await tx.update(issues).set({ status: "blocked" }).where(eq(issues.id, issue.id));
    })).rejects.toMatchObject({ cause: { code: "55P03" } });
    release.resolve();
    await holder;
  });

  it("refuses a second live insert while another transaction holds the issue lock", async () => {
    const { company, agent, issue } = await fixture();
    // Real lock_timeout: the waiter must block on the row lock, which fake timers cannot advance.
    const locked = defer();
    const release = defer();
    const holder = db.transaction((tx) => lockIssueForLiveRunInsert(tx, company.id, issue.id, async () => {
      locked.resolve();
      await release.promise;
    }));
    await locked.promise;
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`set local lock_timeout = '200ms'`);
      return lockIssueForLiveRunInsert(tx, company.id, issue.id, (token) =>
        insertLiveRun(tx, { kind: "issue-lock", token }, values(company.id, agent.id, {
        issueId: issue.id,
        contextSnapshot: { issueId: issue.id },
        })),
      );
    })).rejects.toMatchObject({ cause: { code: "55P03" } });
    release.resolve();
    await holder;
  });

  it("rejects an object-literal token and a missing guard at compile time", () => {
    function typeProbe() {
      // @ts-expect-error live insert requires a typed guard
      void insertLiveRun(db, values("company", "agent"));
      // @ts-expect-error an object literal is not an IssueLockToken
      void insertLiveRun(db, { kind: "issue-lock", token: { issueId: "issue" } }, values("company", "agent"));
      // @ts-expect-error unbound reasons are a closed exemption enum
      void insertLiveRun(db, { kind: "unbound", reason: "silent" }, values("company", "agent"));
    }
    expect(typeProbe).toEqual(expect.any(Function));
  });
});
