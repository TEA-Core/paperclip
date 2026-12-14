import type { Db } from "@paperclipai/db";
import { PROVIDER_QUOTA_MONITOR_SERVICE_NAME } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { scheduledIssueMonitorWait, verifyIssueMonitorWake } from "./issue-monitors.js";

const companyId = "11111111-1111-4111-8111-111111111111";
const issueId = "22222222-2222-4222-8222-222222222222";
const agentId = "33333333-3333-4333-8333-333333333333";
const nextCheckAt = "2026-04-11T12:30:00.000Z";
const issue = {
  assigneeAgentId: agentId,
  assigneeUserId: null,
  status: "blocked",
  monitorNextCheckAt: new Date(nextCheckAt),
  monitorWakeRequestedAt: new Date("2026-04-11T12:31:00.000Z"),
  executionPolicy: { monitor: { nextCheckAt } },
};
const contextSnapshot = { source: "issue.monitor", wakeReason: "issue_monitor_due", nextCheckAt };
const db = { select: () => { throw new Error("Claimed monitor verification unexpectedly queried the database"); } } as Pick<Db, "select">;

describe("verified monitor admission", () => {
  it.each(["in_progress", "in_review", "blocked"])("admits a claimed ordinary monitor on %s without widening settlement", async status => {
    const claimed = { ...issue, status };
    expect(await verifyIssueMonitorWake(db, { companyId, issueId, agentId, contextSnapshot, issue: claimed })).toBe(true);
    expect(scheduledIssueMonitorWait(claimed, agentId)).toBe(status === "blocked" ? null : nextCheckAt);
  });

  it.each([
    { name: "another owner", patch: { assigneeAgentId: "44444444-4444-4444-8444-444444444444" } },
    { name: "human ownership", patch: { assigneeAgentId: null, assigneeUserId: "board-user" } },
    { name: "missing claim", patch: { monitorWakeRequestedAt: null } },
    { name: "replaced schedule", patch: { monitorNextCheckAt: new Date("2026-04-11T13:30:00.000Z") } },
    { name: "cleared schedule", patch: { monitorNextCheckAt: null } },
    { name: "closed task", patch: { status: "done" } },
    { name: "todo task", patch: { status: "todo" } },
    { name: "missing policy", patch: { executionPolicy: null } },
    { name: "quota recovery", patch: { executionPolicy: { monitor: { nextCheckAt, serviceName: PROVIDER_QUOTA_MONITOR_SERVICE_NAME } } } },
  ])("refuses $name on a blocked monitor", async ({ patch }) => {
    expect(await verifyIssueMonitorWake(db, {
      companyId, issueId, agentId, contextSnapshot, issue: { ...issue, ...patch },
    })).toBe(false);
  });

  it.each([
    { ...contextSnapshot, source: "issue.assignment" },
    { ...contextSnapshot, wakeReason: "issue_assigned" },
    { ...contextSnapshot, nextCheckAt: "2026-04-11T13:30:00.000Z" },
  ])("refuses unrelated wake context %j", async context => {
    expect(await verifyIssueMonitorWake(db, { companyId, issueId, agentId, contextSnapshot: context, issue })).toBe(false);
  });
});
