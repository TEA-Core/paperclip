import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDb, heartbeatRunEvents, heartbeatRuns, agents, companies } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { appendHeartbeatRunEvent, appendHeartbeatRunEventBatch } from "../services/heartbeat-run-events.js";
import {
  boundHeartbeatRunEventPayloadForStorage,
  buildRunEventInsertValues,
  runEventErrorText,
} from "../services/heartbeat.ts";

// SUP-15309: the underlying Postgres/driver error must survive intact on
// heartbeat_run_events. The `error` field is never truncated (only secret-shaped tokens
// and current-user identity are redacted) and is intentionally NOT passed through the payload bounder,
// whose 16KB string bound is what truncated the error away during SUP-15254.
//
// The pure block below always runs (no DB) and exercises the exact insert-values
// builder that appendRunEvent persists. The embedded-Postgres block proves the
// 0245 migration applied and that a real recorded row retains a >16KB error.

const NOOP_REDACTION = { enabled: false } as const;
// 16 * 1024 is the payload string bound (MAX_RUN_EVENT_PAYLOAD_STRING_CHARS).
const PAYLOAD_STRING_BOUND = 16 * 1024;

describe("heartbeat_run_events error retention (appendRunEvent insert values)", () => {
  const run = {
    companyId: randomUUID(),
    id: randomUUID(),
    agentId: randomUUID(),
  };
  const bigDriverError = `driver-error:Failed query: INSERT INTO "heartbeat_run_events" ${"z".repeat(
    PAYLOAD_STRING_BOUND + 512,
  )}`;
  const bigPromptValue = "p".repeat(PAYLOAD_STRING_BOUND + 512);

  it("writes the error verbatim (no 16KB bound) while the payload is bounded", () => {
    const values = buildRunEventInsertValues({
      run,
      seq: 7,
      event: {
        eventType: "error",
        stream: "system",
        level: "error",
        message: "adapter execution failed",
        error: bigDriverError,
        payload: { prompt: bigPromptValue },
      },
      currentUserRedactionOptions: NOOP_REDACTION,
    });

    // The error is the full string, intact, with no truncation marker.
    expect(values.error).toBe(bigDriverError);
    expect(values.error!.length).toBeGreaterThan(PAYLOAD_STRING_BOUND);
    expect(values.error!.includes("[truncated")).toBe(false);

    // The same-length value in the payload IS bounded by the bounder.
    const boundedPayload = boundHeartbeatRunEventPayloadForStorage({ prompt: bigPromptValue });
    expect(typeof (boundedPayload as { prompt?: string }).prompt).toBe("string");
    expect((boundedPayload as { prompt: string }).prompt.length).toBeLessThan(bigPromptValue.length);
    expect(String((boundedPayload as { prompt: string }).prompt).includes("[truncated")).toBe(true);

    // The bounded payload is what lands in the `payload` field, not the error.
    expect((values.payload as { prompt: string }).prompt.length).toBeLessThan(bigPromptValue.length);

    // Non-error fields are preserved as before.
    expect(values.seq).toBe(7);
    expect(values.eventType).toBe("error");
    expect(values.message).toBe("adapter execution failed");
    expect(values.runId).toBe(run.id);
  });

  it("keeps a sub-16KB error intact and leaves error undefined when absent", () => {
    const small = buildRunEventInsertValues({
      run,
      seq: 1,
      event: { eventType: "error", level: "error", error: "connection refused: 127.0.0.1:5432" },
      currentUserRedactionOptions: NOOP_REDACTION,
    });
    expect(small.error).toBe("connection refused: 127.0.0.1:5432");

    const absent = buildRunEventInsertValues({
      run,
      seq: 2,
      event: { eventType: "lifecycle", level: "info", message: "run started" },
      currentUserRedactionOptions: NOOP_REDACTION,
    });
    expect(absent.error).toBeUndefined();
  });

  it("still redacts the current user's identity from the error, but does not truncate it", () => {
    const withUser = `driver-error: query failed as ${"paperclip-test-user"} ${"y".repeat(
      PAYLOAD_STRING_BOUND + 256,
    )}`;
    const values = buildRunEventInsertValues({
      run,
      seq: 3,
      event: { eventType: "error", level: "error", error: withUser },
      currentUserRedactionOptions: { enabled: true, userNames: ["paperclip-test-user"] },
    });
    expect(values.error!.includes("paperclip-test-user")).toBe(false);
    // Redaction swaps the username for a mask; length stays > the 16KB bound.
    expect(values.error!.length).toBeGreaterThan(PAYLOAD_STRING_BOUND);
  });

  it("redacts secret-shaped tokens from the message and the error (upstream #12721)", () => {
    const githubToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const values = buildRunEventInsertValues({
      run,
      seq: 4,
      event: {
        eventType: "error",
        level: "error",
        message: `remote authentication failed: GITHUB_TOKEN=${githubToken}`,
        error: `fatal: Authentication failed with ${githubToken} ${"w".repeat(PAYLOAD_STRING_BOUND + 256)}`,
      },
      currentUserRedactionOptions: NOOP_REDACTION,
    });
    expect(values.message).not.toContain(githubToken);
    expect(values.error).not.toContain(githubToken);
    // Only the token is masked; the error is still retained past the 16KB bound.
    expect(values.error!.length).toBeGreaterThan(PAYLOAD_STRING_BOUND);
  });
});

describe("runEventErrorText cause-chain extraction (drizzle wrapper -> driver error)", () => {
  // Mirrors drizzle-orm 0.45.x DrizzleQueryError: the top error's `.message` is
  // the "Failed query: ..." top line and its own `.stack` never includes the
  // cause; the real Postgres/driver error rides only on `.cause` (the same
  // chain server/src/db-errors.ts walks). SUP-15309 finding 2 asserts the
  // underlying message lands in `error`, not the wrapper's redundant top line.
  it("retains the underlying driver error from a cause-wrapped failure", () => {
    const driverError = Object.assign(
      new Error(
        'duplicate key value violates unique constraint "heartbeat_run_events_run_source_event_uq"',
      ),
      {
        code: "23505",
        detail: "Key (source_event_id)=(deadbeefdeadbeefdeadbeef) already exists.",
        constraint: "heartbeat_run_events_run_source_event_uq",
      },
    );
    const wrapper = Object.assign(
      new Error('Failed query: update "heartbeat_runs" set "context_snapshot" = $1'),
      { cause: driverError },
    );

    const text = runEventErrorText(wrapper);
    expect(text).toBeDefined();
    expect(text).toContain('duplicate key value violates unique constraint');
    expect(text).toContain("heartbeat_run_events_run_source_event_uq");
    expect(text).toContain("code: 23505");
    expect(text).toContain("detail: Key (source_event_id)=(deadbeefdeadbeefdeadbeef) already exists.");
  });

  it("walks a multi-level cause chain to the deepest driver error", () => {
    const driverError = Object.assign(new Error('relation "heartbeat_runs" does not exist'), {
      code: "42P01",
    });
    const mid = Object.assign(new Error("query aborted: 57014"), { cause: driverError });
    const wrapper = Object.assign(
      new Error('Failed query: select * from "heartbeat_runs"'),
      { cause: mid },
    );

    const text = runEventErrorText(wrapper);
    expect(text).toContain('relation "heartbeat_runs" does not exist');
    expect(text).toContain("code: 42P01");
  });

  it("retains a large underlying driver error past the 16KB payload bound", () => {
    const driverError = Object.assign(
      new Error('relation "heartbeat_runs" does not exist'),
      { code: "42P01", detail: "d".repeat(PAYLOAD_STRING_BOUND + 2048) },
    );
    const wrapper = Object.assign(
      new Error('Failed query: update "heartbeat_runs" set "context_snapshot" = $1'),
      { cause: driverError },
    );

    const text = runEventErrorText(wrapper);
    expect(text!.length).toBeGreaterThan(PAYLOAD_STRING_BOUND);
    expect(text!.includes("[truncated")).toBe(false);
    expect(text).toContain("code: 42P01");
  });

  it("keeps a plain (unwrapped) driver error and yields nothing for null/undefined", () => {
    expect(runEventErrorText(new Error("ECONNREFUSED 127.0.0.1:5432"))).toContain(
      "ECONNREFUSED 127.0.0.1:5432",
    );
    expect(runEventErrorText(undefined)).toBeUndefined();
    expect(runEventErrorText(null)).toBeUndefined();
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat run-event error-retention tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

describeEmbeddedPostgres("heartbeat_run_events error column (embedded Postgres)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-run-event-error-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("applies the 0245 migration and adds a text error column", async () => {
    const columns = await db
      .select({ dataType: sql<string>`data_type` })
      .from(sql`information_schema.columns`)
      .where(
        and(
          eq(sql`table_name`, "heartbeat_run_events"),
          eq(sql`column_name`, "error"),
        ),
      );
    expect(columns.length).toBeGreaterThan(0);
    expect(columns.some((column) => column.dataType === "text")).toBe(true);
  });

  it("retains a >16KB error verbatim on a recorded event row", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const bigError = `driver-error:${"k".repeat(PAYLOAD_STRING_BOUND + 768)}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      livenessState: "advanced",
      livenessReason: "run produced action evidence",
      continuationAttempt: 1,
      lastUsefulActionAt: new Date("2026-04-18T12:00:00Z"),
      nextAction: "continue implementation",
      contextSnapshot: { issueId: randomUUID() },
    });

    await db.insert(heartbeatRunEvents).values({
      companyId,
      runId,
      agentId,
      seq: 1,
      eventType: "error",
      level: "error",
      message: "adapter execution failed",
      error: bigError,
      payload: { _truncated: true },
    });

    const [row] = await db
      .select({ error: heartbeatRunEvents.error })
      .from(heartbeatRunEvents)
      .where(eq(heartbeatRunEvents.runId, runId));
    expect(row?.error).toBe(bigError);
    expect(row?.error!.length).toBeGreaterThan(PAYLOAD_STRING_BOUND);
  });

  it("retains errors through ordinary, continued, new, and fallback native append paths", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Append paths", issuePrefix: "AP" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Append writer", adapterType: "process", status: "running" });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "running",
      contextSnapshot: { issueId: randomUUID() },
    });

    await appendHeartbeatRunEvent(db, {
      companyId, runId, agentId, eventType: "log", level: "info", message: "ordinary", error: "ordinary-error",
    });
    const nativeSource = (sourceSeq: number, error: string) => ({
      companyId, runId, agentId, eventType: "log", level: "info", message: `native-${sourceSeq}`, error,
      nativeSource: {
        sourceInstanceId: "native-source",
        sourceEventId: `event-${sourceSeq}`,
        sourceSeq,
        protocolSchemaVersion: 1,
        canonicalPayload: { sourceSeq },
      },
    });
    await appendHeartbeatRunEventBatch(db, [nativeSource(1, "native-first-error")]);
    await appendHeartbeatRunEvent(db, {
      companyId, runId, agentId, eventType: "lifecycle", message: "locked", error: "locked-error", runUpdate: { processPid: 4321 },
    });
    await db.update(heartbeatRuns).set({ nativeSourceCursors: { "native-source": 1 } }).where(eq(heartbeatRuns.id, runId));
    const fallbackDb = new Proxy(db, {
      get(target, property, receiver) {
        if (property === "$client") return { ...target.$client, unsafe: undefined };
        return Reflect.get(target, property, receiver);
      },
    });
    await appendHeartbeatRunEventBatch(fallbackDb, [nativeSource(2, "native-continued-error"), nativeSource(3, "native-contiguous-error")]);
    await appendHeartbeatRunEventBatch(db, [nativeSource(10, "native-gap-error")]);

    const rows = await db.select({ message: heartbeatRunEvents.message, error: heartbeatRunEvents.error })
      .from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId));
    expect(rows).toEqual(expect.arrayContaining([
      { message: "ordinary", error: "ordinary-error" },
      { message: "locked", error: "locked-error" },
      { message: "native-1", error: "native-first-error" },
      { message: "native-2", error: "native-continued-error" },
      { message: "native-3", error: "native-contiguous-error" },
      { message: "native-10", error: "native-gap-error" },
    ]));
  });
});
