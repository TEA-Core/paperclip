import { and, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, heartbeatRuns } from "@paperclipai/db";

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
