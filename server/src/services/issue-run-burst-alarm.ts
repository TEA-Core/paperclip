import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { logActivityInTransaction, publishActivity, type ActivityPublication } from "./activity-log.js";

/**
 * A storm on one card used to surface only when a coach sweep counted runs
 * hours later. More than ISSUE_RUN_BURST_ALARM_THRESHOLD runs on one issue
 * inside the window, by any agents, raises one alarm row per issue per window,
 * whatever re-armed them.
 */
export const ISSUE_RUN_BURST_ALARM_THRESHOLD = 20;
export const ISSUE_RUN_BURST_ALARM_WINDOW_MS = 60 * 60 * 1000;
export const ISSUE_RUN_BURST_ALARM_ACTION = "issue.run_burst_alarm";

/** Runs on one issue, across all agents, created since `since`. */
export async function countRecentIssueRuns(
  db: Db,
  input: { companyId: string; issueId: string; since: Date },
): Promise<number> {
  return db
    .select({ count: sql<number>`count(*)::int` })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, input.companyId),
        sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${input.issueId}`,
        gte(heartbeatRuns.createdAt, input.since),
      ),
    )
    .then((rows) => Number(rows[0]?.count ?? 0));
}

export async function hasRecentIssueRunBurstAlarm(
  db: Db,
  input: { companyId: string; issueId: string; since: Date },
): Promise<boolean> {
  return db
    .select({ id: activityLog.id })
    .from(activityLog)
    .where(
      and(
        eq(activityLog.companyId, input.companyId),
        eq(activityLog.entityType, "issue"),
        eq(activityLog.entityId, input.issueId),
        eq(activityLog.action, ISSUE_RUN_BURST_ALARM_ACTION),
        gte(activityLog.createdAt, input.since),
      ),
    )
    .limit(1)
    .then((rows) => rows.length > 0);
}

/**
 * Count, dedup check and alarm insert run under one transaction-scoped
 * advisory lock per card. Without it, two finalizations that both cross the
 * threshold read "no alarm yet" before either insert commits and each raise
 * one. Waiters re-read the alarm after the holder commits, so a card raises
 * one alarm per window however many finalizations race.
 *
 * The count uses the (company_id, context_snapshot ->> 'issueId', created_at)
 * index heartbeat_runs_company_ctx_issue_created_idx. A lookup or write
 * failure propagates; the caller decides whether it is fatal.
 */
export async function raiseIssueRunBurstAlarmOnce(
  db: Db,
  run: { id: string; companyId: string; agentId: string },
  issueId: string,
  now: Date = new Date(),
): Promise<boolean> {
  const since = new Date(now.getTime() - ISSUE_RUN_BURST_ALARM_WINDOW_MS);
  const scope = { companyId: run.companyId, issueId, since };
  const publications: ActivityPublication[] = [];
  const raisedRunCount = await db.transaction(async (tx) => {
    const txDb = tx as unknown as Db;
    await txDb.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`issue-run-burst-alarm:${run.companyId}:${issueId}`}, 0))`,
    );
    const runCount = await countRecentIssueRuns(txDb, scope);
    if (runCount <= ISSUE_RUN_BURST_ALARM_THRESHOLD) return null;
    if (await hasRecentIssueRunBurstAlarm(txDb, scope)) return null;
    await logActivityInTransaction(
      txDb,
      {
        companyId: run.companyId,
        actorType: "system",
        actorId: "heartbeat",
        agentId: run.agentId,
        runId: run.id,
        action: ISSUE_RUN_BURST_ALARM_ACTION,
        entityType: "issue",
        entityId: issueId,
        details: {
          runCount,
          threshold: ISSUE_RUN_BURST_ALARM_THRESHOLD,
          windowMs: ISSUE_RUN_BURST_ALARM_WINDOW_MS,
        },
      },
      publications,
    );
    return runCount;
  });
  if (raisedRunCount === null) return false;
  for (const publication of publications) publishActivity(publication);
  logger.warn(
    { companyId: run.companyId, agentId: run.agentId, issueId, runId: run.id, runCount: raisedRunCount },
    "issue run burst: runs on one issue exceeded the alarm threshold",
  );
  return true;
}
