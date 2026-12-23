import { CONVERSATION_CONTINUATION_POLICY, isConversationAdapter, runUsedConversationAdapter } from "./conversation-continuation.js";
import { issueComments } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { agents, companies, createDb, heartbeatRuns, issues, issueRecoveryActions, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { conversationRecoveryActionPredicate, getConversationOwnershipBlocker } from "./conversation-continuation.js";
import { runBoundToIssueId } from "./execution-identity.js";
import { deliverExecutionStatuses } from "./execution-status-delivery.js";
import { admitExplicitNativeContinuation } from "./explicit-native-continuation.js";
import { getExecutionBlocker } from "./execution-blocker.js";
import { legacyExecutionNeedsReconciliation } from "./legacy-execution-recovery.js";

const support = await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping execution identity regressions: ${support.reason}`);

type Fixture = { companyId: string; agentId: string; issueId: string; otherIssueId: string };

describePostgres("execution identity query contracts", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("execution-identity-");
    db = createDb(database.connectionString);
  }, 20_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function fixture(): Promise<Fixture> {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), otherIssueId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Identity", issuePrefix: `I${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "codex_local" });
    await db.insert(issues).values([{ id: issueId, companyId, title: "Target" }, { id: otherIssueId, companyId, title: "Other" }]);
    return { companyId, agentId, issueId, otherIssueId };
  }
  async function run(f: Fixture, context: Record<string, unknown> | null, nativeIssueId: string | null = null, pid: number | null = null) {
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.agentId, nativeIssueId, status: "interrupted", runtimeMode: "legacy",
      contextSnapshot: context, processPid: pid,
      runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
    }).returning();
    return row;
  }

  /** The predicate the card GET shipped with before it was split into indexable arms. */
  const legacyCoalesceForm = (issueId: string) =>
    sql`coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId') = ${issueId}`;

  async function idsMatching(f: Fixture, predicate: SQL) {
    const rows = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, f.companyId), predicate));
    return rows.map((row) => row.id).sort();
  }

  /** Captures the statement the service issues without executing it. */
  async function captureOwnershipQuery(f: Fixture, issueId: string) {
    let captured: { sql: string; params: unknown[] } | undefined;
    const stop = new Error("captured");
    const proxy = new Proxy(db, {
      get(target, key) {
        if (key !== "select") return Reflect.get(target, key);
        return (...fields: Parameters<Db["select"]>) => {
          const builder = target.select(...fields);
          const from = builder.from.bind(builder);
          builder.from = ((...args: Parameters<typeof from>) => {
            const selection = from(...args);
            selection.execute = async () => {
              captured = selection.toSQL();
              throw stop;
            };
            return selection;
          }) as typeof builder.from;
          return builder;
        };
      },
    });
    await getConversationOwnershipBlocker(proxy, f.companyId, issueId).catch((error) => {
      if (error !== stop) throw error;
    });
    expect(captured).toBeDefined();
    return captured!;
  }

  it("selects exactly the same runs as the old coalesce form for every identity case", async () => {
    const f = await fixture(), foreign = await fixture();
    const expected = {
      nativeAndContextMatch: await run(f, { issueId: f.issueId }, f.issueId),
      nativeMatchContextOther: await run(f, { issueId: f.otherIssueId }, f.issueId),
      nativeMatchNoContext: await run(f, null, f.issueId),
      nativeOtherContextMatch: await run(f, { issueId: f.issueId }, f.otherIssueId),
      nullNativeContextMatch: await run(f, { issueId: f.issueId }),
      nullNativeContextOther: await run(f, { issueId: f.otherIssueId }),
      nullNativeNoContext: await run(f, null),
      nullNativeEmptyContext: await run(f, {}),
      nullNativeUppercaseContext: await run(f, { issueId: f.issueId.toUpperCase() }),
      nullNativeMalformedContext: await run(f, { issueId: "bad" }),
      nullNativeEmptyStringContext: await run(f, { issueId: "" }),
      nullNativeNumericContext: await run(f, { issueId: 42 }),
      nullNativeArrayContext: await run(f, { issueId: [f.issueId] }),
      nullNativeBracedContext: await run(f, { issueId: `{${f.issueId}}` }),
      nullNativeUndashedContext: await run(f, { issueId: f.issueId.replaceAll("-", "") }),
      foreignCompanyRun: await run(foreign, { issueId: f.issueId }, f.issueId),
    };
    const probes = [
      f.issueId, f.otherIssueId, f.issueId.toUpperCase(), randomUUID(), "bad", "", " ", "42",
      `{${f.issueId}}`, f.issueId.replaceAll("-", ""), ` ${f.issueId}`, `${f.issueId}\n`,
    ];
    for (const probe of probes) {
      const before = await idsMatching(f, legacyCoalesceForm(probe));
      const after = await idsMatching(f, runBoundToIssueId(probe));
      expect(after, `probe ${JSON.stringify(probe)}`).toEqual(before);
    }
    // The probes above must not be vacuous: pin what each interesting case selects.
    const owned = await idsMatching(f, runBoundToIssueId(f.issueId));
    expect(owned).toEqual([
      expected.nativeAndContextMatch.id,
      expected.nativeMatchContextOther.id,
      expected.nativeMatchNoContext.id,
      expected.nullNativeContextMatch.id,
    ].sort());
    expect(await idsMatching(f, runBoundToIssueId("bad"))).toEqual([expected.nullNativeMalformedContext.id]);
    expect(await idsMatching(f, runBoundToIssueId(f.issueId.toUpperCase()))).toEqual([expected.nullNativeUppercaseContext.id]);
  });

  it("does not throw on a non-uuid issue id and keeps the legacy-context match", async () => {
    const f = await fixture();
    const malformed = await run(f, { issueId: "bad" }, null, process.pid);
    expect(await getConversationOwnershipBlocker(db, f.companyId, "bad")).toMatchObject({ runId: malformed.id });
    expect(await getConversationOwnershipBlocker(db, f.companyId, "")).toBeNull();
    expect(await getConversationOwnershipBlocker(db, f.companyId, "not-a-uuid-at-all")).toBeNull();
  });

  it("preserves native issue precedence and does not broaden legacy spellings", async () => {
    const f = await fixture();
    await run(f, { issueId: f.issueId }, f.otherIssueId, process.pid);
    const uppercase = await run(f, { issueId: f.issueId.toUpperCase() }, null, process.pid);
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toBeNull();
    const native = await run(f, { issueId: f.otherIssueId }, f.issueId, process.pid);
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toMatchObject({ runId: native.id, cause: "execution_owner_active" });
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId.toUpperCase())).toMatchObject({ runId: uppercase.id });
  });

  it("retains legacy ownership holds and releases only after ownership ends", async () => {
    const f = await fixture();
    const legacy = await run(f, { issueId: f.issueId }, null, process.pid);
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toMatchObject({ runId: legacy.id });
    await db.update(heartbeatRuns).set({ processPid: null }).where(eq(heartbeatRuns.id, legacy.id));
    expect(await getConversationOwnershipBlocker(db, f.companyId, f.issueId)).toBeNull();
  });

  describe("ownership statement shape", () => {
    it("pins the two-arm predicate and never rebuilds the coalesce expression", async () => {
      const rendered = new PgDialect().sqlToQuery(runBoundToIssueId("ISSUE"));
      expect(rendered.sql).toBe(
        `("heartbeat_runs"."native_issue_id" = case when $1::text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'\n` +
        `    then ($2::text)::uuid end or ("heartbeat_runs"."native_issue_id" is null and "heartbeat_runs"."context_snapshot"->>'issueId' = $3))`,
      );
    });

    it("issues the pinned predicate from getConversationOwnershipBlocker without selecting run payloads", async () => {
      const f = await fixture();
      const query = await captureOwnershipQuery(f, f.issueId);
      const text = query.sql.toLowerCase();
      expect(text).not.toContain("coalesce(");
      // One UNION ALL branch per arm of the old coalesce predicate: a plain
      // native-id equality and a null-native context equality.
      expect(text).toContain("union all");
      expect(text).toMatch(/"heartbeat_runs"\."native_issue_id" = \$\d+/);
      expect(text).toContain('"heartbeat_runs"."native_issue_id" is null and "heartbeat_runs"."context_snapshot"->>\'issueid\'');
      const selectList = query.sql.slice(0, query.sql.indexOf(' from "heartbeat_runs"'));
      expect(selectList).toContain('"heartbeat_runs"."native_issue_id"::text as "ownership_issue_id"');
      expect(selectList).not.toContain('"context_snapshot"');
      expect(selectList).toContain('"runner_profile_json"->\'adapterDispatch\'->>\'adapterType\' as "claimed_adapter_type"');
      // Ownership may project only these three recovery signals, never
      // the provider result itself or any additional fields from it.
      const signals = `case when "heartbeat_runs"."result_json" is null then null else jsonb_build_object(
  'conversationContinuation', "heartbeat_runs"."result_json"->'conversationContinuation',
  'workspaceRestoreFailure', "heartbeat_runs"."result_json"->'workspaceRestoreFailure',
  'workspaceRestoreRecovery', "heartbeat_runs"."result_json"->'workspaceRestoreRecovery') end as "ownership_result_json"`;
      expect(selectList).toContain(signals);
      expect(selectList.replace(signals, "")).not.toContain('"result_json"');
    });

    it("returns exactly the old coalesce candidate set on a branch fixture", async () => {
      const f = await fixture();
      const statuses = ["failed", "timed_out", "interrupted", "cancelled"] as const;
      const expected: string[] = [];
      for (const status of statuses) {
        const [nativeMatch] = await db.insert(heartbeatRuns).values({
          companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.issueId, status, runtimeMode: "legacy",
          contextSnapshot: { issueId: f.otherIssueId }, processPid: process.pid,
          runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
        }).returning();
        const [contextMatch] = await db.insert(heartbeatRuns).values({
          companyId: f.companyId, agentId: f.agentId, nativeIssueId: null, status, runtimeMode: "legacy",
          contextSnapshot: { issueId: f.issueId }, processPid: process.pid,
          runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
        }).returning();
        expected.push(nativeMatch!.id, contextMatch!.id);
      }
      // Excluded branches: native id wins over a matching context, neither
      // binding matches, native runtime mode, and a non-terminal status.
      await db.insert(heartbeatRuns).values([
        { companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.otherIssueId, status: "failed", runtimeMode: "legacy", contextSnapshot: { issueId: f.issueId }, processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } },
        { companyId: f.companyId, agentId: f.agentId, nativeIssueId: null, status: "failed", runtimeMode: "legacy", contextSnapshot: { issueId: f.otherIssueId }, processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } },
        { companyId: f.companyId, agentId: f.agentId, nativeIssueId: null, status: "failed", runtimeMode: "legacy", contextSnapshot: null, processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } },
        { companyId: f.companyId, agentId: f.agentId, nativeIssueId: null, status: "failed", runtimeMode: "native", contextSnapshot: { issueId: f.issueId }, processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } },
        { companyId: f.companyId, agentId: f.agentId, nativeIssueId: f.issueId, status: "succeeded", runtimeMode: "legacy", contextSnapshot: { issueId: f.issueId }, processPid: process.pid, runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } } },
      ]);
      const query = await captureOwnershipQuery(f, f.issueId);
      const newRows = await db.$client.unsafe(query.sql, query.params as never[]);
      const oldRows = await db.$client.unsafe(
        `select "id" from "heartbeat_runs" where "company_id" = $1 and "runtime_mode" = 'legacy'
          and coalesce("native_issue_id"::text, "context_snapshot"->>'issueId') = $2
          and "status" in ('failed', 'timed_out', 'interrupted', 'cancelled')
          and "process_pid" is not null
          and "runner_profile_json"->'adapterDispatch'->>'adapterType' in ('claude_local', 'codex_local', 'cursor', 'gemini_local', 'opencode_local', 'pi_local', 'grok_local', 'kimi_local', 'hermes_local')
          order by "created_at" desc, "id" desc`,
        [f.companyId, f.issueId] as never[],
      );
      expect(newRows.map((row) => String(row.id)).sort()).toEqual(expected.sort());
      expect(oldRows.map((row) => String(row.id)).sort()).toEqual(expected);
    });

    it("lets the planner use the existing native and context indexes", async () => {
      const f = await fixture();
      for (let i = 0; i < 40; i++) await run(f, { issueId: randomUUID() });
      await db.$client.unsafe("ANALYZE heartbeat_runs");
      const query = await captureOwnershipQuery(f, f.issueId);
      const plan = await db.$client.begin(async (tx) => {
        await tx.unsafe("SET LOCAL enable_seqscan = off");
        const rows = await tx.unsafe(`EXPLAIN ${query.sql}`, query.params as never[]);
        return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
      });
      expect(plan.toLowerCase()).not.toContain("coalesce(");
      expect(plan).toContain("Append");
      expect(plan).toContain("heartbeat_runs_company_native_issue_created_idx");
      expect(plan).toContain(`Index Cond: ((company_id = '${f.companyId}'::uuid) AND (native_issue_id = '${f.issueId}'::uuid))`);
      expect(plan).toContain("heartbeat_runs_company_ctx_issue_created_idx");
      expect(plan).toContain(`Index Cond: ((company_id = '${f.companyId}'::uuid) AND ((context_snapshot ->> 'issueId'::text) = '${f.issueId}'::text))`);
    });
  });

  it("matches only canonical evidence IDs and keeps source issue and company scope", async () => {
    const f = await fixture(), foreign = await fixture();
    const ours = await run(f, { issueId: f.issueId });
    const elsewhere = await run(f, { issueId: f.otherIssueId });
    const foreignRun = await run(foreign, { issueId: f.issueId });
    const nativeOnly = await run(f, { issueId: f.otherIssueId }, f.issueId);
    const ids: unknown[] = [
      ours.id, ours.id.toUpperCase(), ours.id.replaceAll("-", ""), `{${ours.id}}`, "bad", "", null, 42, {}, [ours.id],
      elsewhere.id, foreignRun.id, nativeOnly.id,
    ];
    const actions = await db.insert(issueRecoveryActions).values(ids.map((runId, index) => ({
      companyId: f.companyId, sourceIssueId: f.issueId, kind: "active_run_watchdog", status: "resolved", ownerType: "board",
      cause: "legacy_execution_requires_reconciliation", fingerprint: `fixture-${index}`, evidence: { runId }, nextAction: "Fixture",
    }))).returning();
    const matches = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, f.companyId), conversationRecoveryActionPredicate()));
    expect(matches.map((row) => row.id).sort()).toEqual([actions[0].id, actions[12].id].sort());
  });

  it("delivers canonical same-company task IDs and keeps malformed IDs private", async () => {
    const f = await fixture(), foreign = await fixture();
    const contexts: unknown[] = [f.issueId, f.issueId.toUpperCase(), "bad", `{${f.issueId}}`, f.issueId.replaceAll("-", ""), null, 42, {}, [f.issueId], foreign.issueId];
    const expected = new Map<string, string | null>();
    for (const [index, issueId] of contexts.entries()) {
      const row = await run(f, { issueId });
      await db.update(heartbeatRuns).set({ executionStatusDeliveryId: randomUUID() }).where(eq(heartbeatRuns.id, row.id));
      expected.set(row.id, index === 0 ? f.issueId : null);
    }
    const native = await run(f, { issueId: f.otherIssueId }, f.issueId);
    await db.update(heartbeatRuns).set({ executionStatusDeliveryId: randomUUID() }).where(eq(heartbeatRuns.id, native.id));
    expected.set(native.id, f.issueId);
    const seen = new Map<string, string | null>();
    const result = await deliverExecutionStatuses(db, {
      publish: (event) => {
        seen.set(event.payload!.runId as string, event.payload!.issueId as string | null);
        return { ...event, id: 0, payload: event.payload ?? {}, createdAt: new Date().toISOString() };
      },
    });
    expect(result.delivered).toBe(expected.size);
    expect(seen).toEqual(expected);
    expect(await deliverExecutionStatuses(db, { publish: () => { throw new Error("duplicate delivery"); } })).toEqual({ scanned: 0, delivered: 0 });
  });

  it("marks outbox status deliveries autoRetryScheduled only for actively recovering failed runs", async () => {
    const f = await fixture();
    const sameRunRetry = await run(f, { issueId: f.issueId }, f.issueId);
    const boundedRetry = await run(f, { issueId: f.issueId });
    const terminalFailure = await run(f, { issueId: f.issueId }, f.issueId);

    await db.update(heartbeatRuns).set({
      status: "failed",
      nativePhase: "retryable_failure",
      executionStatusDeliveryId: randomUUID(),
    }).where(eq(heartbeatRuns.id, sameRunRetry.id));

    await db.update(heartbeatRuns).set({
      status: "failed",
      resultJson: { autoRetryScheduled: true },
      executionStatusDeliveryId: randomUUID(),
    }).where(eq(heartbeatRuns.id, boundedRetry.id));

    await db.update(heartbeatRuns).set({
      status: "failed",
      nativePhase: "terminal_failure",
      executionStatusDeliveryId: randomUUID(),
    }).where(eq(heartbeatRuns.id, terminalFailure.id));

    const payloads = new Map<string, Record<string, unknown>>();
    await deliverExecutionStatuses(db, {
      publish: (event) => {
        payloads.set(event.payload!.runId as string, event.payload ?? {});
        return { ...event, id: 0, payload: event.payload ?? {}, createdAt: new Date().toISOString() };
      },
    });

    expect(payloads.get(sameRunRetry.id)).toMatchObject({ status: "failed", autoRetryScheduled: true });
    expect(payloads.get(boundedRetry.id)).toMatchObject({ status: "failed", autoRetryScheduled: true });
    expect(payloads.get(terminalFailure.id)).toMatchObject({ status: "failed" });
    expect(payloads.get(terminalFailure.id)).not.toHaveProperty("autoRetryScheduled");

    // Holds delivery while autoRetryDecisionPending is fresh, then delivers after crash grace window
    const pendingDecision = await run(f, { issueId: f.issueId });
    const crashedDecision = await run(f, { issueId: f.issueId });
    await db.update(heartbeatRuns).set({
      status: "failed",
      resultJson: { autoRetryDecisionPending: true },
      executionStatusDeliveryId: randomUUID(),
      updatedAt: new Date(),
    }).where(eq(heartbeatRuns.id, pendingDecision.id));
    await db.update(heartbeatRuns).set({
      status: "failed",
      resultJson: { autoRetryDecisionPending: true },
      executionStatusDeliveryId: randomUUID(),
      updatedAt: new Date(Date.now() - 65_000),
    }).where(eq(heartbeatRuns.id, crashedDecision.id));

    const pendingPayloads = new Map<string, Record<string, unknown>>();
    await deliverExecutionStatuses(db, {
      publish: (event) => {
        pendingPayloads.set(event.payload!.runId as string, event.payload ?? {});
        return { ...event, id: 0, payload: event.payload ?? {}, createdAt: new Date().toISOString() };
      },
    });
    expect(pendingPayloads.has(pendingDecision.id)).toBe(false);
    expect(pendingPayloads.get(crashedDecision.id)).toMatchObject({ status: "failed" });
    const [stillPending] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, pendingDecision.id));
    expect(stillPending?.executionStatusDeliveryId).toBeTruthy();
  });

  it("treats hermes_gateway as a conversation adapter and lets Retry and board comments clear timed-out or cancelled holds", async () => {
    expect(isConversationAdapter("hermes_gateway")).toBe(true);

    const f = await fixture();
    await db.update(agents).set({ adapterType: "hermes_gateway" }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ status: "blocked", assigneeAgentId: f.agentId }).where(eq(issues.id, f.issueId));

    const timedOutRunId = randomUUID();
    const finishedAt = new Date("2026-09-11T10:00:00Z");
    await db.insert(heartbeatRuns).values({
      id: timedOutRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.issueId,
      status: "timed_out",
      errorCode: "hermes_gateway_timeout",
      runtimeMode: "legacy",
      processPid: null,
      processGroupId: null,
      finishedAt,
      contextSnapshot: { issueId: f.issueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "hermes_gateway" } },
      resultJson: { run_id: "hermes-remote-1", status: "cancelled" },
    });
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId,
      sourceIssueId: f.issueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${timedOutRunId}`,
      evidence: { runId: timedOutRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
      nextAction: "Inspect the stopped run before continuing.",
    }).returning();

    // Hold is currently blocking until user Retry or board comment arrives.
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ recoveryActionId: hold!.id });

    // (a) Board Retry clears the timed-out hermes_gateway hold (no local PID exists for gateway runs).
    const retryBlocked: string[] = [];
    const retryAdmitted = await admitExplicitNativeContinuation({
      db,
      companyId: f.companyId,
      issueId: f.issueId,
      agentId: f.agentId,
      actorType: "user",
      actorId: "board",
      reason: "retry_failed_run",
      commentId: null,
      failedRunId: timedOutRunId,
      successorRunId: randomUUID(),
      dryRun: true,
      onBlocked: reason => retryBlocked.push(reason),
    });
    expect(retryBlocked).toEqual([]);
    expect(retryAdmitted).toMatchObject({ previousRunId: timedOutRunId, failedRunId: timedOutRunId });

    // (b) Board comment also clears the timed-out hermes_gateway hold.
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId,
      companyId: f.companyId,
      issueId: f.issueId,
      authorType: "user",
      authorUserId: "board",
      body: "Please continue with the remaining steps.",
      createdAt: new Date("2026-09-11T10:05:00Z"),
    });
    const commentBlocked: string[] = [];
    const commentAdmitted = await admitExplicitNativeContinuation({
      db,
      companyId: f.companyId,
      issueId: f.issueId,
      agentId: f.agentId,
      actorType: "user",
      actorId: "board",
      reason: "issue_commented",
      commentId,
      successorRunId: randomUUID(),
      onBlocked: reason => commentBlocked.push(reason),
    });
    expect(commentBlocked).toEqual([]);
    expect(commentAdmitted).toMatchObject({ previousRunId: timedOutRunId, commentId });
    expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();

    // (c) New hermes_gateway runs with conversationContinuation policy are retired by conversationRecoveryActionPredicate.
    const policyRunId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: policyRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: f.otherIssueId,
      status: "timed_out",
      errorCode: "hermes_gateway_timeout",
      runtimeMode: "legacy",
      finishedAt,
      contextSnapshot: { issueId: f.otherIssueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "hermes_gateway" } },
      resultJson: { status: "cancelled", conversationContinuation: CONVERSATION_CONTINUATION_POLICY },
    });
    const [policyHold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId,
      sourceIssueId: f.otherIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${policyRunId}`,
      evidence: { runId: policyRunId },
      nextAction: "Fixture",
    }).returning();
    const matched = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.id, policyHold!.id), conversationRecoveryActionPredicate()));
    expect(matched).toEqual([{ id: policyHold!.id }]);

    // (d) A cancelled hermes_gateway run (e.g. issue_reassigned) also unblocks on a new board comment.
    const cancelledIssueId = randomUUID();
    const cancelledRunId = randomUUID();
    await db.insert(issues).values({ id: cancelledIssueId, companyId: f.companyId, title: "Cancelled Hermes", status: "blocked", assigneeAgentId: f.agentId });
    await db.insert(heartbeatRuns).values({
      id: cancelledRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: cancelledIssueId,
      status: "cancelled",
      errorCode: "issue_reassigned",
      runtimeMode: "legacy",
      processPid: null,
      processGroupId: null,
      finishedAt,
      contextSnapshot: { issueId: cancelledIssueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "hermes_gateway" } },
      resultJson: { run_id: "hermes-remote-2", status: "cancelled" },
    });
    await db.insert(issueRecoveryActions).values({
      companyId: f.companyId,
      sourceIssueId: cancelledIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${cancelledRunId}`,
      evidence: { runId: cancelledRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
      nextAction: "Inspect the stopped run before continuing.",
    });
    const followUpCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: followUpCommentId,
      companyId: f.companyId,
      issueId: cancelledIssueId,
      authorType: "user",
      authorUserId: "board",
      body: "Reassigned back to you, please continue.",
      createdAt: new Date("2026-09-11T10:10:00Z"),
    });
    const cancelledBlocked: string[] = [];
    const cancelledAdmitted = await admitExplicitNativeContinuation({
      db,
      companyId: f.companyId,
      issueId: cancelledIssueId,
      agentId: f.agentId,
      actorType: "user",
      actorId: "board",
      reason: "issue_commented",
      commentId: followUpCommentId,
      successorRunId: randomUUID(),
      onBlocked: reason => cancelledBlocked.push(reason),
    });
    expect(cancelledBlocked).toEqual([]);
    expect(cancelledAdmitted).toMatchObject({ previousRunId: cancelledRunId, commentId: followUpCommentId });
    expect(await getExecutionBlocker(db, f.companyId, cancelledIssueId)).toBeNull();

    // (e) A timed-out hermes_gateway run whose remote stop was never confirmed (status: "timeout") fails closed
    // across reconciliation classification, conversation hold retirement, execution blocking, and explicit Retry.
    const unconfirmedIssueId = randomUUID();
    const unconfirmedRunId = randomUUID();
    await db.insert(issues).values({ id: unconfirmedIssueId, companyId: f.companyId, title: "Unconfirmed Hermes timeout", status: "blocked", assigneeAgentId: f.agentId });
    const [unconfirmedRun] = await db.insert(heartbeatRuns).values({
      id: unconfirmedRunId,
      companyId: f.companyId,
      agentId: f.agentId,
      issueId: unconfirmedIssueId,
      status: "timed_out",
      errorCode: "execution_reconciliation_required",
      runtimeMode: "legacy",
      processPid: null,
      processGroupId: null,
      finishedAt,
      contextSnapshot: { issueId: unconfirmedIssueId },
      runnerProfileJson: { adapterDispatch: { adapterType: "hermes_gateway" } },
      resultJson: { run_id: "hermes-remote-3", status: "timeout" },
    }).returning();
    expect(legacyExecutionNeedsReconciliation(unconfirmedRun!)).toBe(true);
    expect(await runUsedConversationAdapter(db, unconfirmedRun!)).toBe(false);
    const [unconfirmedHold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId,
      sourceIssueId: unconfirmedIssueId,
      kind: "active_run_watchdog",
      status: "resolved",
      outcome: "blocked",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: `legacy-execution:${unconfirmedRunId}`,
      evidence: { runId: unconfirmedRunId, automaticRecovery: { replay: "blocked", actionOutcome: "unknown" } },
      nextAction: "Inspect the stopped run before continuing.",
    }).returning();
    const unconfirmedRetired = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.id, unconfirmedHold!.id), conversationRecoveryActionPredicate()));
    expect(unconfirmedRetired).toEqual([]);
    const unconfirmedBlocked: string[] = [];
    const unconfirmedAdmitted = await admitExplicitNativeContinuation({
      db,
      companyId: f.companyId,
      issueId: unconfirmedIssueId,
      agentId: f.agentId,
      actorType: "user",
      actorId: "board",
      reason: "retry_failed_run",
      commentId: null,
      failedRunId: unconfirmedRunId,
      successorRunId: randomUUID(),
      dryRun: true,
      onBlocked: reason => unconfirmedBlocked.push(reason),
    });
    expect(unconfirmedAdmitted).toBeNull();
    expect(unconfirmedBlocked).toEqual(["process_identity_missing"]);
    expect(await getExecutionBlocker(db, f.companyId, unconfirmedIssueId)).toMatchObject({ recoveryActionId: unconfirmedHold!.id });
  });
});
